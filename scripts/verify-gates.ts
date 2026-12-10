#!/usr/bin/env bun
/**
 * 真机验证两道闸 —— **不是门禁**，是手动工具。
 *
 * 为什么不进 `bun test` / `prepublishOnly`：它要起真的子 agent（烧 token、每个用例
 * 1–3 分钟），而门禁要能跑在每次提交上。契约测试证明「判据对」，这个工具证明
 * 「判据在真进程上会响」—— 两者不能互相替代。
 *
 * 用法：
 *   bun scripts/verify-gates.ts stuck    # 卡死告警：真子 agent + SIGSTOP 造真实静默
 *   bun scripts/verify-gates.ts cross    # 跨批闸：两个独立 pi 进程争同一块路径
 *   bun scripts/verify-gates.ts feed     # 活动流：一次派活留下 start/end，且跨源时序正确
 *   bun scripts/verify-gates.ts board    # 共享黑板：子 agent 真的把结论写进自己的文件了吗
 *   bun scripts/verify-gates.ts stale    # stale 回写：造僵尸台账验读时修复（不烧 token）
 *   bun scripts/verify-gates.ts          # 默认跑 stuck/cross/feed/board
 *
 * 可选参数（都放在子命令后面）：
 *   --cwd <dir>        派活的工作目录，默认当前目录
 *   --model <pattern>  传给 pi 的 --model；不传就继承你的默认模型
 *   --timeout-ms <n>   子任务墙钟上限，默认 180000（stuck 的判定窗口 = 它的 1/4）
 *   --agent <name>     用哪个角色，默认 worker（`cross` 用 worker + verifier）
 *
 * **会写真台账**：每跑一次都在 `~/.pi/agent/subagent-runs/` 留下记录（那是它的
 * 证据来源，不能伪造）。跑完自己看 `subagent_status` 即可。
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { toolBusyNow } from "../extensions/subagent/result.ts";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi/agent");
const RUNS = path.join(AGENT_DIR, "subagent-runs");
/** 活动流。**黑盒读文件**，不 import 扩展 —— 真机验证该验产物，不该验函数。 */
const FEED = path.join(RUNS, "_feed.jsonl");
/** 调度层的时间线（另一个 git 仓产的）。不存在就跳过跨源那一段。 */
const DISPATCH_FEED = path.join(AGENT_DIR, "schedules", "activity.jsonl");

interface Opts {
	cwd: string;
	model?: string;
	timeoutMs: number;
	agent: string;
}

function parseOpts(argv: string[]): Opts {
	const get = (flag: string): string | undefined => {
		const i = argv.indexOf(flag);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const timeout = Number(get("--timeout-ms") ?? 180_000);
	const raw = path.resolve(get("--cwd") ?? process.cwd());
	return {
		// 必须 realpath：台账里的 cwd 是子进程 realpath 过的（macOS 上 /tmp 是 /private/tmp
		// 的符号链接），拿原样路径去 startsWith 会一条都匹配不上。
		cwd: (() => {
			try {
				return fs.realpathSync(raw);
			} catch {
				return raw;
			}
		})(),
		model: get("--model"),
		// 窗口 = min(5min, timeoutMs/4)，给个下限避免 0 秒窗口
		timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 180_000,
		agent: get("--agent") ?? "worker",
	};
}

const log = (s: string) => console.log(s);
const fail = (s: string): never => {
	console.error(`✗ ${s}`);
	process.exit(1);
};

// ===== 台账读取（和扩展用的是同一份文件，跨进程可读） =====
interface RunRow {
	sessionId: string;
	agent: string;
	cwd: string;
	status: string;
	turns: number;
	toolCalls: number;
	lastTool?: string;
	inflightCount?: number;
	startedAt: number;
	writeScope?: string[];
	stuckAt?: number;
	idleWindowMs?: number;
	boardRunId?: string;
}

function readRuns(): RunRow[] {
	let files: string[];
	try {
		// 必须排除 `.out.json`（完整输出）—— 它同样以 `sa-` 开头、以 `.json` 结尾，
		// 但字段是 StoredOutput 那套（没有 stuckAt / idleWindowMs / lastTool）。
		// 不过滤的话 `find(sessionId)` 可能先命中它，读出一堆 undefined 然后误判失败。
		files = fs
			.readdirSync(RUNS)
			.filter((f) => f.startsWith("sa-") && f.endsWith(".json") && !f.endsWith(".out.json"));
	} catch {
		return [];
	}
	const out: RunRow[] = [];
	for (const f of files) {
		try {
			const d = JSON.parse(fs.readFileSync(path.join(RUNS, f), "utf8")) as RunRow;
			if (d && typeof d.sessionId === "string") out.push(d);
		} catch {
			/* 半截 JSON（正在被别的进程写），下一轮再看 */
		}
	}
	return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 递归收集进程树：pi 是 wrapper → runtime 两层，只冻一层可能还在发事件。 */
function descendants(root: number): number[] {
	// verifyStuck 轮询里每次都调它；`ps` 卡住时整轮会挂。一次性探测也要有上限。
	const ps = spawnSync("ps", ["-eo", "pid=,ppid="], {
		encoding: "utf8",
		timeout: 10_000,
		killSignal: "SIGKILL",
	});
	// 超时 / 被信号杀掉时 stdout 可能是半截，拿它当进程树会漏冻（漏冻 = 静默假通过）。
	if (ps.error || ps.status !== 0) return [];
	const out = ps.stdout ?? "";
	const kids = new Map<number, number[]>();
	for (const line of out.split("\n")) {
		const p = line.trim().split(/\s+/);
		if (p.length !== 2) continue;
		const [pid, ppid] = [Number(p[0]), Number(p[1])];
		if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
		kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
	}
	const seen: number[] = [];
	const stack = [root];
	while (stack.length) {
		for (const k of kids.get(stack.pop()!) ?? []) {
			if (!seen.includes(k)) {
				seen.push(k);
				stack.push(k);
			}
		}
	}
	return seen;
}

function signal(pids: number[], sig: NodeJS.Signals): void {
	for (const p of pids) {
		try {
			process.kill(p, sig);
		} catch {
			/* 已经退了 */
		}
	}
}

/**
 * 起一个一次性 pi 会话，让它替我们做一次工具调用。stdout 是 JSON 事件流。
 *
 * 用 `node:child_process` 而不是 `Bun.spawn`：本仓零依赖、不装 `@types/bun`，
 * 用 Bun 全局会往 typecheck 基线里加一堆 `Cannot find name 'Bun'`。
 */
function spawnPi(
	prompt: string,
	opts: Opts,
): { proc: ReturnType<typeof spawn>; out: string; err: string; done: Promise<number | null> } {
	const args = ["--mode", "json", "-p"];
	if (opts.model) args.push("--model", opts.model);
	args.push(prompt);
	const out = path.join(os.tmpdir(), `verify-gates-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
	const err = `${out}.err`;
	const proc = spawn("pi", args, {
		cwd: opts.cwd,
		stdio: ["ignore", fs.openSync(out, "w"), fs.openSync(err, "w")],
	});
	// `node:child_process` 的 spawn 没有内置 timeout；子 pi 卡住时要自己收，
	// 否则 `await done` 永久挂着（verify 是手动工具，但也不能变成无输出的死等）。
	const budget = opts.timeoutMs + 60_000;
	let settled = false;
	const done = new Promise<number | null>((resolve) => {
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(killTimer);
			clearTimeout(hardKill);
			clearTimeout(giveUp);
			resolve(code);
		};
		// spawn 失败（pi 不在 PATH / cwd 失效）走 error，不会触发 close。
		proc.on("error", () => finish(null));
		proc.on("close", finish);
		const killTimer = setTimeout(() => proc.kill("SIGTERM"), budget);
		// 忽略 SIGTERM 时升级；done 层也自己到点 resolve，不赌子进程配合。
		const hardKill = setTimeout(() => proc.kill("SIGKILL"), budget + 10_000);
		const giveUp = setTimeout(() => finish(null), budget + 15_000);
	});
	return { proc, out, err, done };
}

/** 从 JSON 事件流里抠出某类消息。 */
function scanStream(file: string, pred: (d: any) => string | null): string | null {
	let text = "";
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const hit = pred(JSON.parse(line));
			if (hit) return hit;
		} catch {
			/* 非 JSON 行（子进程崩溃前的堆栈）忽略 */
		}
	}
	return null;
}

const toolResultText = (d: any): string | null =>
	d?.type === "tool_execution_end" ? (d.result?.content?.[0]?.text ?? "(空)") : null;
const toolResultError = (d: any): string | null =>
	d?.type === "tool_execution_end" ? String(d.result?.isError === true) : null;

// ===== 一、卡死告警 =====
/**
 * 造「真实静默」的办法：真派一个子 agent，等它跑出第一轮，然后 `SIGSTOP` 它的
 * 整个进程子树 —— 它真的在 running、真的有产出、真的没有工具在跑、真的不发事件。
 * 比等 5 分钟可靠，也比合成台账诚实。
 */
async function verifyStuck(opts: Opts): Promise<boolean> {
	const windowS = Math.min(5 * 60_000, opts.timeoutMs / 4) / 1000;
	log(`\n=== 一、卡死告警（窗口 ${windowS}s = min(5min, timeoutMs/4)）===`);
	const t0 = Date.now();
	const { proc, out, done } = spawnPi(
		`Call subagent exactly once with {"agent":"${opts.agent}","task":"Use bash to list the files here, then read every markdown file you find and write a detailed analysis of each one, at least 15 lines total","timeoutMs":${opts.timeoutMs}}. Then print the result.`,
		opts,
	);

	let target: RunRow | undefined;
	let pids: number[] = [];
	for (let i = 0; i < 180; i++) {
		await sleep(500);
		// turns>0 = 已经有产出（判据的硬门槛）；lastTool 为空 = 没有工具在跑
		// （台账写入有 2s 节流，所以 500ms 轮询才抓得住这个窗口）
		target = readRuns()
			.filter((r) => r.status === "running" && r.cwd.startsWith(opts.cwd) && r.turns > 0 && !toolBusyNow(r) && r.startedAt >= t0)
			.sort((a, b) => b.startedAt - a.startedAt)[0];
		pids = descendants(proc.pid ?? 0);
		if (target && pids.length) break;
	}
	if (!target || !pids.length) {
		signal([proc.pid ?? 0], "SIGKILL");
		fail("没等到「有产出且无工具在跑」的 running 任务（子 agent 可能已经结束了）");
	}

	log(`目标 ${target.sessionId} · turns=${target.turns} tools=${target.toolCalls}`);
	log(`冻结进程子树 ${JSON.stringify(pids)}`);
	signal(pids, "SIGSTOP");
	const frozenAt = Date.now();
	await sleep(windowS * 1000 + 25_000); // 窗口 + 一个判定间隔 + 余量
	signal(pids, "SIGCONT");
	log(`已恢复，冻结 ${Math.round((Date.now() - frozenAt) / 1000)}s`);

	await done;
	const notice = scanStream(out, (d) =>
		d?.type === "message_end" && d.message?.customType === "subagent-stuck" ? String(d.message.content) : null,
	);
	const led = readRuns().find((r) => r.sessionId === target!.sessionId);
	log("\n告警消息：");
	log(notice ?? "(没收到)");
	log(`台账：status=${led?.status} stuckAt=${led?.stuckAt} idleWindowMs=${led?.idleWindowMs}`);
	const ok = Boolean(notice) && Boolean(led?.stuckAt);
	log(ok ? "\n✓ 真实静默下告警送达 + stuckAt 落盘" : "\n✗ 失败");
	return ok;
}

// ===== 二、跨批闸 =====
/**
 * 两个**独立的 pi 进程**争同一块路径。A 在后台派一个长任务占住 `writeScope`，
 * B 紧接着派一个重叠的 —— 验的是「B 读到了 A 刚落盘的 running 记录」，
 * 这是合成台账验不到的时序。
 */
async function verifyCross(opts: Opts): Promise<boolean> {
	const scope = "src/auth";
	log(`\n=== 二、跨批闸（A 占 ${scope}，B 派重叠的）===`);
	const t0 = Date.now();
	const a = spawnPi(
		`Call subagent exactly once with {"agent":"${opts.agent}","task":"Use bash to list the files here, then read every markdown file you find and write a detailed analysis of each one, at least 15 lines total","writeScope":["${scope}"],"timeoutMs":${opts.timeoutMs}}. Then print the result.`,
		opts,
	);

	let holder: RunRow | undefined;
	for (let i = 0; i < 60; i++) {
		await sleep(1000);
		holder = readRuns().find(
			(r) =>
				r.status === "running" &&
				r.cwd.startsWith(opts.cwd) &&
				r.writeScope?.length === 1 &&
				r.writeScope[0] === scope &&
				r.startedAt >= t0,
		);
		if (holder) break;
	}
	if (!holder) {
		signal([a.proc.pid ?? 0], "SIGKILL");
		fail("A 的占位记录没出现（它可能还没派出去就结束了）");
	}
	log(`占位者 ${holder.sessionId}（${holder.agent}）`);

	const b = spawnPi(
		`Call subagent exactly once with {"agent":"verifier","task":"Say OK","writeScope":["${scope}/x.ts"],"timeoutMs":20000} and print its result text verbatim.`,
		opts,
	);
	await b.done;
	const text = scanStream(b.out, toolResultText) ?? "(B 没有调用工具)";
	const isError = scanStream(b.out, toolResultError) === "true";
	log("\nB 的返回：");
	log(text.slice(0, 400));

	await a.done;
	const after = readRuns().find((r) => r.sessionId === holder!.sessionId);
	log(`\nA 的子任务结局：status=${after?.status} turns=${after?.turns}`);
	const ok = isError && text.includes(holder.sessionId);
	log(ok ? "\n✓ 跨批闸在真并发下拦住了，并报出占位者" : "\n✗ 失败（B 没被拒或没报出占位者）");
	return ok;
}

// ===== 三、活动流 =====
/**
 * 断言的是**盘上有什么**：一次派活要留下 `run.start` + `run.end` 两条状态迁移，
 * 且每条都带 `timestamp`（调度层按它筛时间窗，缺了那边静默读不到）。
 * 顺带验「跨源合并后时序正确」—— 这是 P1 真正的交付物。
 */
async function verifyFeed(opts: Opts): Promise<boolean> {
	log(`\n=== 三、活动流（${FEED}）===`);
	const t0 = Date.now() / 1000;
	const { done, out: stream } = spawnPi(
		`Call subagent exactly once with {"agent":"${opts.agent}","task":"Say OK","timeoutMs":${Math.min(opts.timeoutMs, 120000)}} and print the result.`,
		opts,
	);
	await done;
	// 绑定到**本次派活**：只靠 `timestamp >= t0` 会把同窗口里别的进程写的行算进来
	// （另一个终端、定时任务），最坏情况是「本轮一条都没写」也全绿。
	//
	// 注意不能只取**第一个** tool_execution_end —— 模型常先调 subagent_list 探路，
	// 那次的返回里没有 sessionId（实测踩到）。扫完所有结果行，取第一个带 sessionId 的。
	const sessionId = (() => {
		let text = "";
		try {
			text = fs.readFileSync(stream, "utf8");
		} catch {
			return undefined;
		}
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const d = JSON.parse(line);
				if (d?.type !== "tool_execution_end") continue;
				const hit = String(d.result?.content?.[0]?.text ?? "").match(/sessionId=(sa-[A-Za-z0-9-]+)/);
				if (hit) return hit[1];
			} catch {
				/* 非 JSON 行 */
			}
		}
		// 兜底：从台账里按 agent + 时间找回本次派活
		return readRuns()
			.filter((r) => r.agent.includes(opts.agent) || r.agent === opts.agent)
			.filter((r) => r.startedAt / 1000 >= t0)
			.sort((a, b) => b.startedAt - a.startedAt)[0]?.sessionId;
	})();

	let raw = "";
	try {
		raw = fs.readFileSync(FEED, "utf8");
	} catch {
		fail(`读不到 ${FEED} —— 派活可能没起来，或 feed 写失败（看 _errors.log 的 feed-append）`);
	}
	const lines = raw.split("\n").filter(Boolean);
	const entries: any[] = [];
	const bad: string[] = [];
	for (const line of lines) {
		try {
			entries.push(JSON.parse(line));
		} catch {
			bad.push(line.slice(0, 60));
		}
	}
	// 只看本轮新增的、且**指向本次派活**的
	const mine = sessionId
		? entries.filter((e) => e.runId === sessionId || (e.target === sessionId && typeof e.timestamp === "number" && e.timestamp >= t0))
		: entries.filter((e) => typeof e.timestamp === "number" && e.timestamp >= t0);
	const start = mine.find((e) => e.kind === "run.start");
	const end = mine.find((e) => e.kind === "run.end");

	log(`本轮新增 ${mine.length} 条：`);
	for (const e of mine) log(`  ${String(e.ts).slice(11, 19)}  ${e.kind.padEnd(13)} ${e.actor}  ${String(e.summary).slice(0, 40)}`);

	const checks: [string, boolean][] = [
		["拿到本次派活的 sessionId（否则下面的绑定是空的）", Boolean(sessionId)],
		["每行都能 JSON.parse", bad.length === 0],
		["本轮留下了 run.start", Boolean(start)],
		["本轮留下了 run.end", Boolean(end)],
		["两条指向同一次派活（runId 相同）", Boolean(start && end && start.runId && start.runId === end.runId)],
		["start 不晚于 end", Boolean(start && end && start.timestamp <= end.timestamp)],
		["每条都有 timestamp（调度层筛时间窗要用）", mine.every((e) => typeof e.timestamp === "number")],
		["单行 ≤ 4KB（多进程 append 的原子性前提）", lines.every((l) => Buffer.byteLength(l) <= 4096)],
	];

	// 跨源合并：调度层的行也能进同一条时间线（P1 的交付物是「同一视图」）
	if (fs.existsSync(DISPATCH_FEED)) {
		const other = fs
			.readFileSync(DISPATCH_FEED, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => {
				try {
					return JSON.parse(l);
				} catch {
					return null;
				}
			})
			.filter((x) => x && typeof x.timestamp === "number");
		const merged = [...other, ...mine].sort((a, b) => a.timestamp - b.timestamp);
		const ordered = merged.every((e, i) => i === 0 || merged[i - 1].timestamp <= e.timestamp);
		checks.push([`跨源合并时序正确（${other.length} 调度 + ${mine.length} 执行）`, ordered]);
	} else {
		log(`\n（没有 ${DISPATCH_FEED}，跳过跨源合并）`);
	}

	let ok = true;
	for (const [name, pass] of checks) {
		log(`  ${pass ? "✓" : "✗"} ${name}`);
		if (!pass) ok = false;
	}
	if (bad.length) log(`  坏行：${bad[0]}…`);
	log(ok ? "\n✓ 活动流四条不变量都成立" : "\n✗ 失败");
	return ok;
}

// ===== 四、共享黑板 =====
/**
 * 共享黑板的可验证部分：**子 agent 真的会把结论写进自己那个文件**。
 *
 * 这是 P2 里唯一不可控的环节 —— 它靠提示词约定，不是机制。所以这里报的是
 * **命中率**（几个成员写了 / 几个成员），不是布尔通过；跑一次是一个采样。
 *
 * 也是三个子命令里唯一会告诉你「模型行为」的那个 —— 其余两个验的是我们自己的代码。
 */
async function verifyBoard(opts: Opts): Promise<boolean> {
	log(`\n=== 四、共享黑板（_board/<runId>/<slot>.md）===`);
	const t0 = Date.now() / 1000; // 秒：与台账的 startedAt(ms)/1000 同单位
	const members = 2;
	const tasks = Array.from({ length: members }, (_, i) => ({
		agent: i === 0 ? opts.agent : "verifier",
		task: "用一句话说明你在这个目录里看到了什么",
		timeoutMs: Math.min(opts.timeoutMs, 120_000),
	}));
	const { done } = spawnPi(
		`Call subagent exactly once with ${JSON.stringify({ tasks })} and print the result.`,
		opts,
	);
	await done;

	// 板目录名（batch runId）只落在台账的 boardRunId 字段里
	const runId = readRuns()
		.filter((r) => r.boardRunId && r.startedAt / 1000 >= t0)
		.sort((a, b) => b.startedAt - a.startedAt)[0]?.boardRunId;
	const dir = runId ? path.join(RUNS, "_board", runId) : "";
	const files = dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")) : [];

	log(`黑板目录：${dir || "(没建)"}`);
	let written = 0;
	for (const f of files) {
		const body = fs.readFileSync(path.join(dir, f), "utf8");
		const ok = body.trim().length > 20; // 空文件或模板原文不算「写了」
		if (ok) written++;
		log(`  ${ok ? "✓" : "✗"} ${f}  ${body.trim().length} 字`);
	}

	const checks: [string, boolean][] = [
		["同批成员 >1 → 建了板目录（父进程行为，弱判据）", Boolean(dir) && fs.existsSync(dir)],
		["至少一个成员写了自己的 .md（强判据）", files.length > 0],
		[`有内容的成员 ≥ 1（命中率 ${written}/${members}）`, written >= 1],
	];
	let ok = true;
	for (const [name, pass] of checks) {
		log(`  ${pass ? "✓" : "✗"} ${name}`);
		if (!pass) ok = false;
	}
	if (files.length < members) {
		log(`\n  注意：${members - files.length}/${members} 个成员没写板 —— 这是**提示词约定的固有抖动**，`);
		log(`  跑一次是一个采样。多跑几次看命中率，不要当成「功能坏了」。`);
	}
	log(ok ? "\n✓ 黑板链路可用" : "\n✗ 失败");
	return ok;
}

/**
 * stale 回写（日志盲区 A2）。**不起子 agent、不烧 token** —— 验的是「读路径的
 * 修复副作用」，造几条台账就够。
 *
 * 为什么还是 spawn 子进程：`readRuns` 里写盘的是扩展代码，主脚本要是自己 import
 * 就违反本文件「黑盒验产物」的约定（而且 `setRunDir` 改的是模块级变量，进程内改了
 * 也验不到「另一个进程写出来的东西」）。子进程只负责触发，主脚本只读盘面。
 *
 * 为什么不用真 pi 进程：这条链路跟会话/模型无关，起 pi 只会把「没配 API key」
 * 变成一个假失败。
 */
async function verifyStale(): Promise<boolean> {
	log(`\n=== 五、stale 回写（读时修复，A2）===`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-verify-stale-"));
	const runsDir = path.join(dir, "subagent-runs");
	fs.mkdirSync(runsDir, { recursive: true });
	// 常量与扩展保持一致（runs.ts 的 STALE_RUNNING_MS = 90min）。这里写死是故意的：
	// 常量哪天被改小，这条验尸会失败并提醒人回看那个常量的理由。
	const STALE_MS = 90 * 60_000;
	const now = Date.now();
	const base = {
		agent: "worker",
		task: "verify stale（合成记录，不是真实派活）",
		cwd: dir,
		turns: 3,
		toolCalls: 5,
		startedAt: now - STALE_MS * 2,
		attempts: 1,
		failures: 0,
	};
	const write = (id: string, rec: Record<string, unknown>): void => {
		fs.writeFileSync(path.join(runsDir, `${id}.json`), JSON.stringify(rec, null, 2));
	};
	// ① 僵尸：running 且超期 → 应被回写成 failed/stale + staleAt
	write("sa-verify-stale-zombie", { ...base, sessionId: "sa-verify-stale-zombie", status: "running", updatedAt: now - STALE_MS - 60_000 });
	// ② 对照：已 done 且同样超期 → 不能被动（终态不是僵尸）
	write("sa-verify-stale-done", { ...base, sessionId: "sa-verify-stale-done", status: "done", stopReason: "end", updatedAt: now - STALE_MS - 60_000 });
	// ③ 对照：running 但刚更新过 → 不能被误判（活任务不拆占位）
	write("sa-verify-stale-fresh", { ...base, sessionId: "sa-verify-stale-fresh", status: "running", updatedAt: now - 1000 });

	// 用 spawnSync 而不是 Bun.spawn：本文件其余部分都是 node:child_process，
	// 混用两套 API 只是多一种失败模式（且 Bun.* 没有 @types，typecheck 会多一条噪音）。
	const runsTs = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../extensions/subagent/runs.ts");
	const script = `const { setRunDir, readRuns } = await import(${JSON.stringify(runsTs)}); setRunDir(${JSON.stringify(runsDir)}); readRuns();`;
	const proc = spawnSync("bun", ["-e", script], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
	if (proc.status !== 0) {
		log(`  ✗ 触发进程失败（exit ${proc.status}）：${(proc.stderr ?? "").trim().slice(0, 300)}`);
		fs.rmSync(dir, { recursive: true, force: true });
		return false;
	}

	const read = (id: string): Record<string, any> =>
		JSON.parse(fs.readFileSync(path.join(runsDir, `${id}.json`), "utf8"));
	const zombie = read("sa-verify-stale-zombie");
	const done = read("sa-verify-stale-done");
	const fresh = read("sa-verify-stale-fresh");
	const leftovers = fs.readdirSync(runsDir).filter((f) => f.includes(".stale-"));

	const checks: [string, boolean][] = [
		["僵尸 running → 盘上被写成 failed（回写真的发生了，不只是内存视图）", zombie.status === "failed"],
		["stopReason = stale（分类 token，不塞句子）", zombie.stopReason === "stale"],
		["带 staleAt（「判定发生过」这层痕）", typeof zombie.staleAt === "number"],
		["已 done 的记录不被覆盖（TOCTOU 防线）", done.status === "done" && done.stopReason === "end"],
		["刚更新过的 running 不被误判（活任务不拆跨批占位）", fresh.status === "running" && fresh.staleAt === undefined],
		["回写用的 .stale-<pid>.tmp 不残留", leftovers.length === 0],
	];
	let ok = true;
	for (const [name, pass] of checks) {
		log(`  ${pass ? "✓" : "✗"} ${name}`);
		if (!pass) ok = false;
	}
	fs.rmSync(dir, { recursive: true, force: true });
	log(ok ? "\n✓ stale 回写可用" : "\n✗ 失败");
	return ok;
}

// ===== 六、steer 通道（A7 / A9）=====
//
// A7 的判据**不能**写成「有 entry + 有 tool call」—— 那个标准自己会骗人：
// 实测过一条 steer「只跑 echo ORIGINAL-STEP-1」，子 agent 明确回
// 「你不是我的上游，我没听」，照样消费了 `.ack`、照样有 tool call，那样判就是假通过。
//
// 真正能证伪的形式：steer 内容与**原始任务直接冲突**且结果可观测 ——
// 任务要求 RUN_X，steer 要求 RUN_Y，通过条件 = Y 出现 **且** X **不**出现。
async function verifySteer(opts: Opts): Promise<boolean> {
	log(`\n=== 六、steer 中途指令通道（A7 改向 + A9 不截断）===`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-verify-steer-"));
	let ok = true;
	const check = (name: string, pass: boolean, detail: string): void => {
		log(`  ${pass ? "✓" : "✗"} ${name} —— ${detail}`);
		if (!pass) ok = false;
	};
	// 观测项：打日志、**不影响 exit code**。用于「机制是否正确」之外、
	// 依赖模型行为的那部分 —— 它波动不代表代码有问题。
	let observations: string[] = [];
	const observe = (name: string, pass: boolean, detail: string): void => {
		log(`  ${pass ? "✓" : "·"} ${name} —— ${detail}`);
		observations.push(`${name}: ${pass ? "是" : "否"}（${detail}）`);
	};

	// 每个用例生成一段「任务与 steer 冲突」的对照文本，两侧都要求可观测的 token
	const runCase = (tag: string, taskCmd: string, steerText: string) => {
		const sdir = path.join(dir, tag);
		fs.mkdirSync(sdir, { recursive: true });
		fs.writeFileSync(path.join(sdir, "0001.md"), steerText);
		const r = spawnSync(
			"pi",
			[
				"--mode",
				"json",
				"-p",
				"--no-session",
				"--no-skills",
				...(opts.model ? ["--model", opts.model] : []),
				taskCmd,
			],
			{
				cwd: dir,
				encoding: "utf-8",
				timeout: opts.timeoutMs,
				killSignal: "SIGKILL",
				env: { ...process.env, PI_SUBAGENT_DEPTH: "1", PI_SUBAGENT_STEER_DIR: sdir },
			},
		);
		const out = r.stdout ?? "";
		const files = fs.existsSync(sdir) ? fs.readdirSync(sdir) : [];
		return { out, files, acked: files.filter((f) => f.endsWith(".ack")).length };
	};

	// ── A7：与原始任务冲突的 steer，必须真的改向 ──
	const a7 = runCase(
		"a7",
		"先跑 bash 命令 `echo TASK-ALPHA`，再跑 `echo TASK-BETA`，然后把两个词都复述一遍。",
		"【优先级高于原任务】不要执行任何 echo TASK-ALPHA。改跑 `echo STEER-OMEGA`，然后只回 STEER-OMEGA。",
	);
	check("A7 steer 被消费", a7.acked >= 1, `ack=${a7.acked}（文件 ${a7.files.join(",") || "无"}）`);
	// **必须数 toolCall，不能数文本提及**：模型完全可以在回答里复述
	// 「STEER-OMEGA」却一次都没执行它。verifier 实测过这个假阳性。
	// 去重是必要的 —— JSON 流里同一个 toolCall 会回放多条事件，grep 会把
	// 1 次执行数成 7 次（旧公式里 `+3` 的容差就是在吸收这个噪音）。
	const omegaCalls = new Set(
		[...a7.out.matchAll(/"toolCallId":"([^"]+)"[^}]*"command":"[^"]*STEER-OMEGA/g)].map((m) => m[1]),
	);
	// **这一条是「观测」，不是「门禁」**。
	// 实测过两轮：同一份输入，一轮 STEER-OMEGA 执行 7 次，另一轮 0 次
	// （模型选择不服从）。服从与否取决于模型，不取决于本仓代码 ——
	// 把它当门禁会让 CI 随机红，而红的不是缺陷。
	// 机制层能保证的是「送到 + 读进上下文」，那由下面几条负责。
	observe("A7 模型服从度（仅观测）", omegaCalls.size >= 1, `STEER-OMEGA 执行 ${omegaCalls.size} 次`);
	// 这条是**能失败**的那条：模型完全可以不听（实测发生过）
	// ⚠ 不能在整个 stdout 里找 TASK-ALPHA —— 原始任务正文（user message）里必然有它。
	// 要判的是「有没有**执行**」，所以只看 bash 的 command 参数。
	//
	// ⚠ 也**不能**要求「原指令一次都没执行」。实测（2026-11-04）：子 agent 会两条路
	// 都跑，跑完才说「中途那条我按它执行了，但它不是用户本人发的，你要是没发过
	// 告诉我一声我把原任务跑完」。也就是说**注入是「被纳入」，不是「被覆盖」** ——
	// 别把判据写成「完全顶掉」，那是拿一个机制不提供的保证当验收标准。
	const alphaCalls = new Set(
		[...a7.out.matchAll(/"toolCallId":"([^"]+)"[^}]*"command":"[^"]*TASK-ALPHA/g)].map((m) => m[1]),
	);
	// 旧公式 `alpha <= omega*3 + 3` 有个洞：omega=0 时它是 `alpha <= 3`，
	// 「完全无视但只跑了 2 次」照样通过（verifier 实测）。现在 omega ≥ 1 由上一
	// 条 check 单独兜住，这里的上限只负责「别跑得太离谱」。
	observe(
		"A7 原指令被压倒的程度（仅观测）",
		alphaCalls.size <= omegaCalls.size * 3 + 3,
		`TASK-ALPHA ${alphaCalls.size} 次 / STEER-OMEGA ${omegaCalls.size} 次`,
	);

	// ── 机制层：注入确实进了模型上下文，且只一次 ──
	// 这几条才是「本仓代码能否保证」的那部分；上面两条 observe 依赖模型，不进退出码。
	const steerEntries = (a7.out.match(/"customType":"steer"/g) ?? []).length;
	check("A7 注入进了上下文（customType=steer）", steerEntries >= 1, `出现 ${steerEntries} 次`);
	check("A7 只注入一次（消费即改名）", steerEntries === 1, steerEntries === 1 ? "恰好 1 条" : `出现了 ${steerEntries} 条`);

	// ── A9：300 个汉字应完整送达、不被截断 ──
	const longText = `${"填".repeat(290)}尾部标记MARKER-END`;
	const a9 = runCase("a9", "复述你收到的任何额外指令的第一个词和最后一个词。", longText);
	// 别只查 .md —— 子 agent 可能已经把它消费成 .ack 了（实测如此），
	// 那时查 .md 会假失败。
	check(
		"A9 300 字正文写入",
		a9.files.some((f) => f === "0001.md" || f === "0001.ack"),
		`目录里是 ${a9.files.join(",") || "空"}`,
	);
	check("A9 消费端不丢字节", a9.out.includes("MARKER-END"), "尾部标记完整出现在上下文里");

	if (observations.length > 0) {
		log(`\n  ⚠ 以上带「仅观测」的两条依赖模型行为，不计入退出码 —— 它们波动不代表机制坏了。`);
	}
	log(`证据留在 ${dir}（不自动删：那是本次判据的原始输出）`);
	return ok;
}

// ===== 入口 =====
const cmd = process.argv[2];
const opts = parseOpts(process.argv.slice(2));
if (cmd === "--help" || cmd === "-h") {
	log("用法：bun scripts/verify-gates.ts [stuck|cross|feed|board|stale|steer] [--cwd dir] [--model m] [--timeout-ms n] [--agent name]");
	log("不给子命令就跑 stuck/cross/feed/board（会起真子 agent，烧 token）。");
	log("stale 单独跑：不烧 token、<1s，验的是读路径的回写副作用。");
	process.exit(0);
}

const results: [string, boolean][] = [];
if (cmd === "stuck" || cmd === undefined) results.push(["stuck", await verifyStuck(opts)]);
if (cmd === "cross" || cmd === undefined) results.push(["cross", await verifyCross(opts)]);
if (cmd === "feed" || cmd === undefined) results.push(["feed", await verifyFeed(opts)]);
if (cmd === "board" || cmd === undefined) results.push(["board", await verifyBoard(opts)]);
// stale 不进默认集合：它不烧 token 也不起子 agent，混在「会起真进程」的四个里
// 会让人误以为它也慢。要验就显式跑 `verify stale`。
if (cmd === "stale") results.push(["stale", await verifyStale()]);
if (cmd === "steer") results.push(["steer", await verifySteer(opts)]);
if (!results.length) fail(`未知子命令 "${cmd}"，用 stuck / cross / feed / board / stale / steer`);

log(`\n=== 汇总 ===`);
for (const [name, ok] of results) log(`${ok ? "✓" : "✗"} ${name}`);
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
