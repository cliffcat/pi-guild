/**
 * 日志面（runs.ts / errlog.ts / feed.ts）的行为契约 —— 日志盲区方案 A1–A4 / B5 / B6 / C1–C5。
 *
 * 覆盖：
 *  - persistRun 落盘脱敏 + taskRedacted 计数（A4）
 *  - tasksLookSame 两侧脱敏对称（A4 审核修正 2）
 *  - readRuns 的 stale 回写：写回终态、不回写已完成的记录、独立 tmp（A2）
 *  - 转写索引 `_index.jsonl` 写入与查询（B2）
 *  - 台账 usage 三数落盘（A3）
 *  - errlog 轮转命名唯一 + 分片清扫（B5）
 *  - feed 全 kind 脱敏 + 超长行复检（A4 / C5）
 *  - 折叠计数 flush（C1）与缓冲丢弃计数（C2）
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { installPiMock, setAgentDir } from "./pi-mock.ts";

installPiMock();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-logging-test-"));
setAgentDir(tmpRoot);
const runDir = path.join(tmpRoot, "subagent-runs");

const { setRunDir, persistRun, readRuns, tasksLookSame, lookupTranscript, writeStoredOutput, STALE_RUNNING_MS, RUN_DIR, writeStaleTerminal, loadRun, readStoredOutput, outputPath } =
	await import("../extensions/subagent/runs.ts");
const { redactForDisk, logMechanismError, takeMechanismErrors, resetFoldState, resetRecentErrors, flushFoldState, takeDroppedCount, errLogPath, setFallbackLogFileForTest } =
	await import("../extensions/subagent/errlog.ts");
const { makeFeedEntry, appendFeed, FEED_LINE_MAX } = await import("../extensions/subagent/feed.ts");

// 本文件把 RUN_DIR / agentDir 指向自己的 tmp（模块级可变量）。
// **必须还原**：`bun test` 全量跑在同一个进程里，不还原的话后加载的 status.test.ts
// 会用到一个已被 afterAll 删掉的目录（实测：单独跑绿、全量跑红）。
const savedRunDir = RUN_DIR;
setRunDir(runDir);

const SECRET = "sk-test1234567890abcdefghij0123456789"; // 40 字符，命中 32+ 与 sk- 两条规则

function rec(over: Record<string, unknown> = {}) {
	return {
		sessionId: "sa-test-0001",
		agent: "worker",
		task: "普通任务",
		cwd: "/tmp",
		status: "running" as const,
		turns: 0,
		toolCalls: 0,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		attempts: 1,
		failures: 0,
		...over,
	};
}

beforeEach(() => {
	fs.rmSync(runDir, { recursive: true, force: true });
	fs.mkdirSync(runDir, { recursive: true });
	resetFoldState();
	resetRecentErrors();
});

afterAll(() => {
	setRunDir(savedRunDir);
	setAgentDir(path.dirname(savedRunDir));
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("redactForDisk", () => {
	test("密钥前缀 / Bearer / 长随机串都命中，计数正确", () => {
		const r = redactForDisk(`key=${SECRET} auth: Bearer abcdefghijklmnop1234 token=${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"}`);
		expect(r.count).toBe(3);
		expect(r.text).not.toContain(SECRET);
		expect(r.text).toContain("<redacted>");
	});

	test("路径不被误杀（与 redactForContext 的分工：盘上要留路径）", () => {
		const r = redactForDisk("cwd=/Users/someone/projects/demo/src");
		expect(r.count).toBe(0);
		expect(r.text).toContain("/Users/someone/projects/demo/src");
	});

	test("中文正文不误杀；幂等", () => {
		const r1 = redactForDisk("帮我审查一下这段代码，注意并发安全");
		expect(r1.count).toBe(0);
		const r2 = redactForDisk(`x ${SECRET}`);
		expect(redactForDisk(r2.text).count).toBe(0);
	});
});

describe("persistRun 落盘脱敏（A4）", () => {
	test("task 里的密钥被替换，且 taskRedacted 记了次数", () => {
		persistRun(rec({ task: `请用 ${SECRET} 调接口` }));
		const raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.task).not.toContain(SECRET);
		expect(raw.taskRedacted).toBe(1);
	});

	test("干净 task 不写 taskRedacted", () => {
		persistRun(rec({ task: "普通任务" }));
		const raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.taskRedacted).toBeUndefined();
	});

	// 刀 0：pid / pgid 随整条 RunRecord 落盘（kill 按 sessionId 精准定位的前提）。
	// 字段必须在类型层存在 —— 接线层 spawn 那一刻写 pid，Ctrl-C 打断时台账已有。
	test("pid / pgid 落盘后 readRuns 能读回（Ctrl-C 打断也不丢）", () => {
		persistRun(rec({ pid: 4242, pgid: 4242, detached: true }));
		const raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.pid).toBe(4242);
		expect(raw.pgid).toBe(4242);
		const back = readRuns().find((r) => r.sessionId === "sa-test-0001");
		expect(back?.pid).toBe(4242);
		expect(back?.pgid).toBe(4242);
	});
});

describe("tasksLookSame 两侧脱敏（A4 审核修正）", () => {
	test("一段已脱敏、一段原文，含密钥时仍判 same（否则去重永远漏报）", () => {
		const original = `用 ${SECRET} 跑一遍部署脚本并报告结果`;
		const redacted = redactForDisk(original).text;
		expect(tasksLookSame(redacted, original)).toBe(true);
	});

	test("不同密钥同一模板：脱敏后相似度上升，仍判 same（提示层可接受，钉住行为）", () => {
		expect(tasksLookSame(`用 sk-aaaaaaaaaaaaaaaa 跑部署`, `用 sk-bbbbbbbbbbbbbbbb 跑部署`)).toBe(true);
	});
});

describe("readRuns 的 stale 回写（A2）", () => {
	// 防手滑：验收判据里禁止为测试改这个常量（改了就是把假 stale 永久写进证据文件）。
	test("STALE_RUNNING_MS 锁死 90 分钟", () => {
		expect(STALE_RUNNING_MS).toBe(90 * 60_000);
	});

	test("超期 running 记录被回写成 failed/stale 并带 staleAt", () => {
		persistRun(rec({ updatedAt: Date.now() - STALE_RUNNING_MS - 60_000 }));
		readRuns();
		const raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.status).toBe("failed");
		expect(raw.stopReason).toBe("stale");
		expect(typeof raw.staleAt).toBe("number");
	});

	test("窗口内刚写完终态的记录不被覆盖（TOCTOU 防线）", () => {
		// 内存里读到的是超期 running，但盘上已经是 done —— 回写必须放弃
		persistRun(rec({ status: "done", updatedAt: Date.now() - STALE_RUNNING_MS - 60_000 }));
		const runs = readRuns();
		expect(runs.find((r) => r.sessionId === "sa-test-0001")?.status).toBe("done");
		const raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.status).toBe("done");
	});

	test("updatedAt 变了但仍是 running（属主刚写过周期台账）→ 回写放弃，不拆占位", () => {
		// ① 先盘上放一条**超期** running 并触发判定 → 回写 stale（同「回写成功」用例）
		const oldTs = Date.now() - STALE_RUNNING_MS - 60_000;
		persistRun(rec({ updatedAt: oldTs }));
		readRuns();
		let raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.status).toBe("failed");
		// ② 模拟属主续命：重置为新鲜 running（新的 updatedAt），再次触发判定
		persistRun(rec({ updatedAt: Date.now() }));
		readRuns();
		raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.status).toBe("running");
		// ③ 核心场景（TOCTOU）：判定手里的副本是旧的、盘上 updatedAt 已被属主刷新 ——
		// 等价于 readRuns 已解析旧副本、回写前属主写了新副本。直接拿旧副本调 writeStaleTerminal
		//（这个窗口无法从外部用确定性时序构造，故导出函数直测），必须放弃。
		persistRun(rec({ updatedAt: oldTs }));
		const staleCopy = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		// 模拟「属主在判定与回写之间写了新副本」：updatedAt 变新但仍是 running
		const freshTs = Date.now();
		persistRun(rec({ updatedAt: freshTs }));
		writeStaleTerminal(staleCopy);
		raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		// **必须断言 updatedAt 保持新值**：回写一条 running（updatedAt=旧）与「放弃」在
		// status 上无法区分（都是 running），能区分的只有 updatedAt —— 这正是
		// updatedAt 比对存在的意义（防「活任务被写回旧副本、占位凭空消失」）。
		expect(raw.status).toBe("running");
		expect(raw.updatedAt).toBe(freshTs);
		expect(raw.staleAt).toBeUndefined();
	});

	test("未超期的 running 不动", () => {
		persistRun(rec());
		readRuns();
		const raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.status).toBe("running");
	});

	test("回写用的 tmp 带 pid，且不残留", () => {
		persistRun(rec({ updatedAt: Date.now() - STALE_RUNNING_MS - 60_000 }));
		readRuns();
		const leftovers = fs.readdirSync(runDir).filter((f) => f.includes(".stale-"));
		expect(leftovers.length).toBe(0);
	});
});

describe("usage / batchId 落盘（A3 / C8）", () => {
	test("usage 三数与 batchId 原样进台账", () => {
		persistRun(rec({ usage: { input: 100, output: 200, cacheRead: 300 }, batchId: "sa-batch-1" }));
		const raw = JSON.parse(fs.readFileSync(path.join(runDir, "sa-test-0001.json"), "utf8"));
		expect(raw.usage).toEqual({ input: 100, output: 200, cacheRead: 300 });
		expect(raw.batchId).toBe("sa-batch-1");
	});
});

describe("转写索引（B2）", () => {
	test("writeStoredOutput 建索引，lookupTranscript 能查回；文件没了返回 exists=false", () => {
		const transcript = path.join(tmpRoot, "fake-transcript.jsonl");
		fs.writeFileSync(transcript, "{}\n");
		writeStoredOutput({
			sessionId: "sa-idx-0001",
			agent: "worker",
			cwd: "/tmp",
			status: "done",
			turns: 3,
			usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 3 },
			output: "ok",
			finishedAt: Date.now(),
			attempts: 1,
			transcriptPath: transcript,
		});
		const hit = lookupTranscript("sa-idx-0001");
		expect(hit?.entry.transcriptPath).toBe(transcript);
		expect(hit?.exists).toBe(true);
		fs.unlinkSync(transcript);
		expect(lookupTranscript("sa-idx-0001")?.exists).toBe(false);
	});

	test("查不到时返回 null 而不是抛", () => {
		expect(lookupTranscript("sa-nope")).toBeNull();
	});
});

describe("_errors.log 轮转（B5）与全字段脱敏", () => {
	// 复现安全复检 P1 时新发现：rec.stack 头三行含原始 Error message ——
	// message 干净了 stack 里还是明文。断言对象是**整个文件**不是单个字段。
	test("stack 里的原始 message 也脱敏（全文件不含密钥）", () => {
		const logPath = errLogPath();
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.rmSync(logPath, { force: true });
		logMechanismError("stack-test", new Error(`连接失败: ${SECRET}`));
		const raw = fs.readFileSync(logPath, "utf8");
		expect(raw).not.toContain(SECRET);
		const rec = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.stage === "stack-test");
		expect(rec.message).toContain("<redacted>");
		expect(rec.stack).toContain("<redacted>");
	});

	test("超 1MB 后轮转成唯一命名分片，主文件重建", () => {
		const logPath = errLogPath();
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.writeFileSync(logPath, "x".repeat(1024 * 1024 + 10));
		logMechanismError("test-stage", new Error("触发轮转"));
		expect(fs.existsSync(logPath)).toBe(true);
		expect(fs.statSync(logPath).size).toBeLessThan(1024);
		const shards = fs.readdirSync(path.dirname(logPath)).filter((f) => f.startsWith("_errors.log."));
		expect(shards.length).toBe(1);
		expect(shards[0]).toMatch(/_errors\.log\.\d+-\d+$/);
	});
});

describe("_errors.log 的 tmpdir 兜底（C6）", () => {
	test("主日志不可写时兜底副本也轮转", () => {
		// 兜底落点指到自己的 tmp（真实 /tmp 的 pi-subagent-errors.log 是共享文件，不能碰）
		const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fallback-"));
		const fallback = path.join(fallbackDir, "pi-subagent-errors.log");
		setFallbackLogFileForTest(fallback);
		try {
			// 主日志：lstat 会看它是不是软链 —— 用一个「是普通文件但不可写」的场景太平台相关，
			// 改用 errlog 的目标顺序：主日志存在且可写时永远先写主日志。要逼它走兜底，
			// 把主日志路径变成一个**目录**：appendFileSync 会 EISDIR 失败。
			const logPath = errLogPath();
			fs.rmSync(logPath, { force: true, recursive: true });
			fs.mkdirSync(logPath, { recursive: true }); // 主日志位置 = 目录 → append 失败
			fs.writeFileSync(fallback, "x".repeat(1024 * 1024 + 10));
			logMechanismError("fallback-test", new Error("触发兜底轮转"));
			// 兜底副本被轮转成分片，主位重建
			const shards = fs.readdirSync(fallbackDir).filter((f) => f.startsWith("pi-subagent-errors.log."));
			expect(shards.length).toBe(1);
			expect(shards[0]).toMatch(/pi-subagent-errors\.log\.\d+-\d+$/);
			const main = fs.readFileSync(fallback, "utf8");
			expect(main).toContain("fallback-test");
		} finally {
			setFallbackLogFileForTest(null);
			fs.rmSync(fallbackDir, { recursive: true, force: true });
		}
	});
});

describe("feed 脱敏与行长（A4 / C5）", () => {
	test("summary 里的密钥落盘前被替换，并留 redacted 计数", () => {
		const e = makeFeedEntry({ kind: "run.start", actor: "w", target: "sa-1", summary: `用 ${SECRET} 部署` });
		expect(e.summary).not.toContain(SECRET);
		expect(e.redacted).toBe(1);
	});

	test("其他 kind（gate.reject）也脱敏（有意行为）", () => {
		const e = makeFeedEntry({ kind: "gate.reject", actor: "parent", target: "x", summary: `路径含 ${SECRET}` });
		expect(e.summary).not.toContain(SECRET);
	});

	test("超长行截断后复检，最终不超 4KB", () => {
		const file = path.join(runDir, "_feed.jsonl");
		const e = makeFeedEntry({ kind: "run.end", actor: "a".repeat(300), target: "t".repeat(300), summary: "长".repeat(3000) });
		appendFeed(e, file);
		for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
			expect(Buffer.byteLength(line)).toBeLessThanOrEqual(FEED_LINE_MAX);
		}
	});
});

describe("折叠计数 flush 与丢弃计数（C1 / C2）", () => {
	// 安全复检抓到的 P1：折叠 key 存原始 message，flush 不过脱敏的话，
	// 「同类错误反复出现」（最常带敏感内容的场景）反而漏明文。
	test("flush 的 message 也过脱敏（folded 场景不漏明文）", () => {
		const logPath = errLogPath();
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.rmSync(logPath, { force: true });
		const err = new Error(`连接失败: ${SECRET}`);
		logMechanismError("test-fold-secret", err);
		logMechanismError("test-fold-secret", err); // 折叠进 key
		flushFoldState();
		const raw = fs.readFileSync(logPath, "utf8");
		expect(raw).not.toContain(SECRET);
		const flushed = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.flushed === true);
		expect(flushed?.message).toContain("<redacted>");
	});

	test("redactForDisk 命中 URL query token（安全复检补的漏网规则）", () => {
		const r = redactForDisk("GET https://api.example.com/v1?token=abc%2Fdef1234567890abcdefgh");
		expect(r.text).not.toContain("abc%2Fdef1234567890abcdefgh");
		expect(r.text).toContain("<redacted>");
		// 普通参数不受影响
		const r2 = redactForDisk("https://example.com/?page=2&q=测试");
		expect(r2.count).toBe(0);
	});

	test("窗口内重复折叠后 flush 落盘一行 folded 汇总", () => {
		const logPath = errLogPath();
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.rmSync(logPath, { force: true });
		const err = new Error("重复错误");
		logMechanismError("test-fold", err); // 第 1 条：落盘
		logMechanismError("test-fold", err); // 折叠
		logMechanismError("test-fold", err); // 折叠
		flushFoldState();
		const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
		const flushed = lines.find((l) => l.flushed === true);
		expect(flushed?.folded).toBe(2);
	});

	test("缓冲溢出丢弃计数可被取走", () => {
		for (let i = 0; i < 60; i++) logMechanismError("noise", new Error(`e${i}`));
		expect(takeDroppedCount()).toBeGreaterThan(0);
		expect(takeDroppedCount()).toBe(0);
		takeMechanismErrors();
	});
});

describe("sessionId 形状校验（安全复查 P3：口径统一）", () => {
	test("persistRun 拒写路径穿越 id，不写出台账目录", () => {
		const evil = "../../escape-proof";
		persistRun(rec({ sessionId: evil }));
		// 台账目录内没有它，目录外（tmp 根、上级）也没有
		expect(fs.existsSync(path.join(runDir, "../../escape-proof.json"))).toBe(false);
		expect(fs.existsSync(path.join(runDir, "escape-proof.json"))).toBe(false);
	});

	test("loadRun / readStoredOutput / outputPath 对非法 id 返回空 / 隔离路径", () => {
		const evil = "../evil";
		expect(loadRun(evil)).toBeUndefined();
		expect(readStoredOutput(evil)).toBeUndefined();
		// outputPath 隔离到 tmp，不在台账目录内
		const p = outputPath(evil, 1);
		expect(p.startsWith(runDir)).toBe(false);
	});

	test("writeStaleTerminal 对非法 id 直接放弃", () => {
		// 不写任何文件、不抛
		writeStaleTerminal(rec({ sessionId: "../../x" }));
		expect(fs.existsSync(path.join(runDir, "../../x.json"))).toBe(false);
	});
});

describe("stage 登记闸 —— 写了日志就必须登记", () => {
	test("源码里出现的每个 stage 都在 KNOWN_STAGES 里", async () => {
		const fs = await import("node:fs");
		const path = await import("node:path");
		const { KNOWN_STAGES } = await import("../extensions/subagent/errlog.ts");
		const dir = path.join(import.meta.dir, "..", "extensions", "subagent");
		const used = new Set<string>();
		for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
			const src = fs.readFileSync(path.join(dir, f), "utf-8");
			// 两种写法：直接 logMechanismError("x" 与在 issue 对象里 { stage: "x" }
			for (const m of src.matchAll(/logMechanismError\(\s*"([^"]+)"/g)) used.add(m[1]!);
			for (const m of src.matchAll(/stage:\s*"([^"]+)"/g)) used.add(m[1]!);
			// 第三种：`noteGateReject` 的 stage 是**第三参**。不扫它就等于给透传 stage
			// 留了个后门 —— `task-file` 就是这样漏掉登记的（verifier 实测发现）。
			for (const m of src.matchAll(/noteGateReject\(\s*"[^"]*",\s*[^,\n]+,\s*"([^"]+)"/g)) used.add(m[1]!);
		}
		const unregistered = [...used].filter((s) => !KNOWN_STAGES.has(s));
		expect(unregistered).toEqual([]);
		expect(used.size).toBeGreaterThan(20);
	});
});
