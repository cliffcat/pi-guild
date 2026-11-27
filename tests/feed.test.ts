/**
 * `feed.ts` 的行为契约。
 *
 * 测的是 append-only 时间线的四条**不变量**（评审 D 项）：
 *  - A 行完整性：每行都能 `JSON.parse`，行内不出现 `}{` 粘连
 *  - B 计数守恒：某 actor 写了 N 条，文件里该 actor 就有 N 行
 *  - C 追加不覆盖：文件里预置外来行，写完之后总数 = 原有 + 新增
 *  - D 机器可读字段齐备：每行都有 `timestamp`（number）—— 调度层按它筛时间窗，
 *    缺了那边会**静默读不到**（不报错，是最隐蔽的失败）
 *
 * 明确**不测**的（写了一定假红）：
 *  - 全局行序 / 时间戳严格递增 —— 毫秒精度下一次派活可以同毫秒写多条
 *  - 内容去重 —— 两条相似活动是合法的
 *  - 文件字节数 —— 没有行为含义
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { installPiMock, setAgentDir } from "./pi-mock.ts";

// RUN_DIR 是模块加载时求值的，`bun test` 全量跑时**先加载 runs.ts 的文件决定它** ——
// 所以这套测试**不依赖模块级 RUN_DIR**：所有读写都传显式路径。
// （`observability.test.ts` 靠「自己是第一个 import」绕过这个坑，这里不赌顺序。）
installPiMock();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feed-test-"));
setAgentDir(tmpRoot);
const runDir = path.join(tmpRoot, "subagent-runs");
const feedFile = path.join(runDir, "_feed.jsonl");
const readExec = () => readFeed(feedFile, "exec");

const { makeFeedEntry, normalizeEntry, mergeFeeds, appendFeed, readFeed, feedPath, FEED_SUMMARY_MAX, FEED_LINE_MAX } =
	await import("../extensions/subagent/feed.ts");

beforeEach(() => {
	fs.rmSync(runDir, { recursive: true, force: true });
	fs.mkdirSync(runDir, { recursive: true });
});

afterAll(() => {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("路径契约", () => {
	test("文件名带 `_` 前缀 + `.jsonl` 结尾 —— 否则 readRuns 会 parse 它、pruneRunFiles 会 24h 删它", () => {
		const p = feedPath();
		expect(p.endsWith("_feed.jsonl")).toBe(true);
		expect(p.endsWith(".json")).toBe(false);
	});
});

describe("不变量 A：行完整性", () => {
	test("写 N 条后每行都能 parse，且没有两条粘成一行", () => {
		for (let i = 0; i < 5; i++) {
			appendFeed(makeFeedEntry({ kind: "run.start", actor: "worker", target: `sa-${i}`, summary: `第 ${i} 条` }), feedFile);
		}
		const text = fs.readFileSync(feedFile, "utf8");
		// `}{` 粘连是「忘了换行」的典型症状
		expect(text.includes("}{")).toBe(false);
		const lines = text.split("\n").filter(Boolean);
		expect(lines.length).toBe(5);
		for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
	});

	test("summary 里的裸换行被压平，不会破掉行框", () => {
		appendFeed(makeFeedEntry({ kind: "run.end", actor: "w", target: "sa-1", summary: "第一行\n第二行\t带制表" }), feedFile);
		const lines = fs.readFileSync(feedFile, "utf8").split("\n").filter(Boolean);
		expect(lines.length).toBe(1);
		expect(JSON.parse(lines[0]!).summary).toBe("第一行 第二行 带制表");
	});

	test("单行不超过 4KB（多进程 append 的原子性前提）", () => {
		appendFeed(
			makeFeedEntry({ kind: "run.end", actor: "w".repeat(200), target: "x".repeat(200), summary: "长".repeat(2000) }),
			feedFile,
		);
		const line = fs.readFileSync(feedFile, "utf8").trim();
		expect(Buffer.byteLength(line)).toBeLessThanOrEqual(FEED_LINE_MAX);
		// summary 被截到 240 字（含省略号）
		expect(JSON.parse(line).summary.length).toBeLessThanOrEqual(FEED_SUMMARY_MAX);
	});
});

describe("不变量 B：计数守恒", () => {
	test("每个 actor 的行数等于它写过的条数", () => {
		for (let i = 0; i < 3; i++) appendFeed(makeFeedEntry({ kind: "run.start", actor: "worker", target: `a${i}`, summary: "" }), feedFile);
		for (let i = 0; i < 2; i++) appendFeed(makeFeedEntry({ kind: "run.start", actor: "reviewer", target: `b${i}`, summary: "" }), feedFile);
		const entries = readExec();
		expect(entries.filter((e) => e.actor === "worker").length).toBe(3);
		expect(entries.filter((e) => e.actor === "reviewer").length).toBe(2);
		expect(entries.length).toBe(5);
	});

	// B6：真并发，不是单进程 for 循环模拟。
	// 定位是**回归钉子**（APFS 本地 O_APPEND 短写本有原子性）——防止以后有人把
	// appendFileSync 换成非原子写、或把行体撑到 4KB 以上。
	test("两个真进程并发 append 各 100 条：行完整性 + 计数守恒", async () => {
		const concurrent = path.join(runDir, "_feed-concurrent.jsonl");
		const mod = path.resolve(import.meta.dir, "../extensions/subagent/feed.ts");
		const script = `
			const { appendFeed, makeFeedEntry } = await import(${JSON.stringify(mod)});
			const actor = "p" + process.pid;
			for (let i = 0; i < 100; i++) {
				appendFeed(makeFeedEntry({ kind: "run.start", actor, target: "sa-" + i, summary: "y".repeat(700) }), ${JSON.stringify(concurrent)});
			}
		`;
		const spawnOne = () =>
			Bun.spawn(["bun", "-e", script], {
				cwd: import.meta.dir,
				env: { ...process.env, PI_CODING_AGENT_DIR: tmpRoot },
				stdout: "ignore",
				stderr: "pipe",
				timeout: 30_000,
			});
		const [a, b] = [spawnOne(), spawnOne()];
		// stderr pipe 必须消费：子进程 stderr 满 64KB 会堵住不退（B6 审核修正）
		for (const p of [a, b]) {
			const reader = p.stderr.getReader();
			void (async () => {
				while (!(await reader.read()).done);
			})();
		}
		const [codeA, codeB] = await Promise.all([a.exited, b.exited]);
		expect(codeA).toBe(0);
		expect(codeB).toBe(0);
		const lines = fs.readFileSync(concurrent, "utf8").split("\n").filter(Boolean);
		expect(lines.length).toBe(200);
		for (const l of lines) {
			expect(() => JSON.parse(l)).not.toThrow();
			expect(Buffer.byteLength(l)).toBeLessThanOrEqual(FEED_LINE_MAX);
		}
	});
});

describe("不变量 C：追加不覆盖", () => {
	test("文件里已有外来行时，写完总数 = 原有 + 新增", () => {
		// 模拟「另一个进程已经在写」：预置两行合法记录
		const foreign = [
			{ ts: "2026-10-27T10:00:00+08:00", timestamp: 1793000000, kind: "goal.progress", actor: "scheduler", target: "g1", summary: "外来 1" },
			{ ts: "2026-10-27T10:00:01+08:00", timestamp: 1793000001, kind: "todo.done", actor: "scheduler", target: "t1", summary: "外来 2" },
		];
		fs.writeFileSync(feedFile, `${foreign.map((f) => JSON.stringify(f)).join("\n")}\n`);
		appendFeed(makeFeedEntry({ kind: "run.start", actor: "worker", target: "sa-1", summary: "新的" }), feedFile);
		const entries = readExec();
		expect(entries.length).toBe(3);
		expect(entries.filter((e) => e.actor === "scheduler").length).toBe(2); // 外来行还在
	});
});

describe("不变量 D：机器可读字段齐备", () => {
	test("每条都有 timestamp(number) 与 kind —— 缺 timestamp 调度层会静默读不到", () => {
		appendFeed(makeFeedEntry({ kind: "gate.reject", actor: "parent", target: "src/auth", summary: "冲突", runId: "sa-1" }), feedFile);
		const entries = readExec();
		// 没有这一句，删掉 timestamp 的行会被 readFeed 当坏行丢掉 → 下面的 for 空转 → 测试仍绿
		expect(entries.length).toBe(1);
		for (const e of entries) {
			expect(typeof e.timestamp).toBe("number");
			expect(typeof e.kind).toBe("string");
			expect(e.kind.length).toBeGreaterThan(0);
			expect(typeof e.ts).toBe("string");
		}
	});

	test("runId 省略而不是 null（读侧一条判据就够）", () => {
		const noRun = makeFeedEntry({ kind: "gate.reject", actor: "parent", target: "x", summary: "" });
		expect("runId" in noRun).toBe(false);
		const withRun = makeFeedEntry({ kind: "run.start", actor: "w", target: "x", summary: "", runId: "sa-9" });
		expect(withRun.runId).toBe("sa-9");
	});
});

describe("normalizeEntry — 两边的字段映射", () => {
	test("调度侧的 type+action 拼成 <domain>.<verb>，actor 缺省为 scheduler", () => {
		const e = normalizeEntry(
			{ ts: "2026-10-27 09:01:43", timestamp: 1793062903.61, type: "goal", action: "progress", target_id: "goal-x", title: "标题", summary: "摘要", cost_tokens: 12 },
			"dispatch",
		);
		expect(e).toMatchObject({ kind: "goal.progress", actor: "scheduler", target: "goal-x", summary: "摘要", costTokens: 12 });
		expect(e!.timestamp).toBeCloseTo(1793062903.61, 2);
	});

	test("执行侧的行原样保留 kind（不重拼）", () => {
		const e = normalizeEntry({ timestamp: 1, kind: "run.start", actor: "worker", target: "sa-1", summary: "s" }, "exec");
		expect(e!.kind).toBe("run.start");
	});

	test("未知 kind 保留不丢（跨端升级时新旧版本共存）", () => {
		expect(normalizeEntry({ timestamp: 1, kind: "future.thing" }, "exec")!.kind).toBe("future.thing");
	});

	test("不是对象 / 没有时间戳 → null（调用方跳过该行）", () => {
		expect(normalizeEntry("字符串", "exec")).toBeNull();
		expect(normalizeEntry(null, "exec")).toBeNull();
		expect(normalizeEntry({ kind: "run.start" }, "exec")).toBeNull(); // 没时间戳
		expect(normalizeEntry({ timestamp: "not-a-number" }, "exec")).toBeNull();
	});
});

describe("readFeed — 逐行容错", () => {
	test("尾部半行（另一个进程正在写）被跳过，不影响其余行", () => {
		fs.writeFileSync(
			feedFile,
			`${JSON.stringify({ timestamp: 1, kind: "run.start", actor: "w", target: "a", summary: "" })}\n{"timestamp":2,"kind":"run.e`,
		);
		const entries = readFeed(feedFile, "exec");
		expect(entries.length).toBe(1);
		expect(entries[0]!.kind).toBe("run.start");
	});

	test("文件不存在 → 空数组（第一次跑的正常路径）", () => {
		expect(readFeed(path.join(runDir, "nope.jsonl"), "exec")).toEqual([]);
	});
});

describe("mergeFeeds — 多源归并", () => {
	test("按 timestamp 升序；同毫秒保持传入顺序", () => {
		const mk = (t: number, kind: string) => makeFeedEntry({ kind, actor: "a", target: "t", summary: "", now: t * 1000 });
		const merged = mergeFeeds([mk(30, "run.end"), mk(10, "run.start"), mk(20, "gate.reject")]);
		expect(merged.map((e) => e.kind)).toEqual(["run.start", "gate.reject", "run.end"]);

		const same = mergeFeeds([mk(10, "run.start"), mk(10, "run.end")]);
		expect(same.map((e) => e.kind)).toEqual(["run.start", "run.end"]); // 稳定排序
	});

	test("不改原数组", () => {
		const src = [makeFeedEntry({ kind: "b", actor: "a", target: "t", summary: "", now: 2000 }), makeFeedEntry({ kind: "a", actor: "a", target: "t", summary: "", now: 1000 })];
		mergeFeeds(src);
		expect(src[0]!.kind).toBe("b");
	});
});

/**
 * 补的这几条是复检抓到的「空断言」：原来看起来覆盖了，其实一条变异都打不死
 * （读侧归一、永不 throw、秒/毫秒单位、截断由哪一层做，全部无人守）。
 */
describe("复检补的断言", () => {
	test("读侧真的走了归一：dispatch 行读出来已是 <domain>.<verb>，target_id 映射成 target", () => {
		fs.writeFileSync(
			feedFile,
			`${JSON.stringify({ timestamp: 2, type: "goal", action: "progress", target_id: "g1", title: "标题", cost_tokens: 5 })}\n`,
		);
		// 直接 push 原始对象的话 kind 会是 undefined —— 这条能打死「不调 normalizeEntry」
		expect(readFeed(feedFile, "dispatch")).toEqual([
			expect.objectContaining({ kind: "goal.progress", target: "g1", actor: "scheduler", summary: "标题", costTokens: 5 }),
		]);
	});

	test("写不进去**不抛**（feed 是旁路，不能弄坏 finally 的台账补写）", () => {
		// 父路径是个文件 → mkdirSync 报 ENOTDIR
		const blocker = path.join(tmpRoot, "not-a-dir");
		fs.writeFileSync(blocker, "x");
		expect(() =>
			appendFeed(makeFeedEntry({ kind: "run.end", actor: "a", target: "t", summary: "" }), path.join(blocker, "_feed.jsonl")),
		).not.toThrow();
	});

	test("目标是软链时拒绝写入（同 uid 可以把 feed 引到任意可写文件）", () => {
		const victim = path.join(tmpRoot, "victim.txt");
		fs.writeFileSync(victim, "原始内容\n");
		const link = path.join(tmpRoot, "linked.jsonl");
		fs.symlinkSync(victim, link);
		appendFeed(makeFeedEntry({ kind: "run.start", actor: "a", target: "t", summary: "" }), link);
		expect(fs.readFileSync(victim, "utf8")).toBe("原始内容\n"); // 目标没被追加
	});

	test("timestamp 是 unix **秒**，不是毫秒", () => {
		const now = 1_793_000_000_000;
		expect(makeFeedEntry({ kind: "run.start", actor: "a", target: "t", summary: "", now }).timestamp).toBeCloseTo(now / 1000, 3);
	});

	test("截断发生在 makeFeedEntry 本体，不靠 appendFeed 兜底", () => {
		const e = makeFeedEntry({ kind: "run.end", actor: "w".repeat(200), target: "x".repeat(400), summary: "长".repeat(2000) });
		expect([e.summary.length, e.actor.length, e.target.length]).toEqual([240, 64, 200]);
	});

	test("控制字符（含 ESC）被压平 —— 这些字段会被人类工具直接打印", () => {
		const e = makeFeedEntry({ kind: "run.start", actor: "a\u001b[2Jb", target: "t", summary: "x\u0007y\u009bc" });
		expect(e.actor).toBe("a [2Jb");
		expect(e.summary).toBe("x y c");
	});

	test("调度侧的行不能冒充 run.*（否则「某任务结束了」可以凭空成立）", () => {
		const e = normalizeEntry({ timestamp: 1, kind: "run.end", runId: "sa-x", summary: "" }, "dispatch");
		expect(e!.kind).toBe("foreign.run.end");
		// 执行侧自己的 run.end 不受影响
		expect(normalizeEntry({ timestamp: 1, kind: "run.end" }, "exec")!.kind).toBe("run.end");
	});
});

describe("时间格式（本仓约定：一律 +08:00，不用 UTC）", () => {
	test("注入 now 时 ts 与 timestamp 指向同一时刻", () => {
		const now = Date.UTC(2026, 9, 27, 2, 0, 0); // 无论本机时区，二者必须自洽
		const e = makeFeedEntry({ kind: "run.start", actor: "a", target: "t", summary: "", now });
		const fromTs = new Date(e.ts).getTime();
		expect(Math.abs(fromTs - now)).toBeLessThan(1000); // ts 精确到秒
		expect(e.ts.endsWith("+08:00") || /[+-]\d{2}:\d{2}$/.test(e.ts)).toBe(true);
	});

	test("调度侧行缺 ts 时补出来的是本地时区格式，不是 UTC 的 Z 结尾", () => {
		const e = normalizeEntry({ timestamp: 1793062903 }, "dispatch")!;
		expect(e.ts.endsWith("Z")).toBe(false);
		expect(/([+-]\d{2}:\d{2})$/.test(e.ts)).toBe(true);
	});
});
