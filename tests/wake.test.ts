/**
 * 后台回推的**行为**测试（不是源码形状）—— A5「collect 交付过的不再推」。
 *
 * 2026-11-10 真机踩的坑：成员完成 → 400ms debounce → followUp 入队 → 主 agent 在
 * 同一个 run 里 `subagent_collect` 拿到结论 → run 结束 followUp 才投进来，同一份
 * 结论喂两遍。两个判据缺一不可：
 *
 *   1. 投递那一刻按**盘上的键**复查 `deliveredSessions`（入队时查一次不够）；
 *   2. 父进程在跑时压住，等回合边界（turn_end 空 toolResults / agent_settled）再推。
 *
 * 每条用例都配反向对照（该推的时候必须真推出来），否则「永不推送」也能全绿 ——
 * 这正是 A5 验收时栽过的假绿形态。
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installPiMock, setAgentDir } from "./pi-mock.ts";

installPiMock();

// 没有可见角色时 index.ts 直接 early return（连事件都不注册），所以造一个 role。
const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-agents-"));
fs.mkdirSync(path.join(AGENT_DIR, "agents", "t"), { recursive: true });
fs.writeFileSync(path.join(AGENT_DIR, "agents", "t", "w.md"), "---\nname: w\ndescription: d\n---\n\nbody\n");
fs.writeFileSync(path.join(AGENT_DIR, "agents", "index.json"), "{}");
setAgentDir(AGENT_DIR);

const RUN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-runs-"));
const mod = await import("../extensions/subagent/index.ts");
const { queueWake } = mod as unknown as { queueWake: (pi: unknown, r: unknown, b?: string) => void };
const { setRunDir, writeStoredOutput } = await import("../extensions/subagent/runs.ts");
const { EMPTY_USAGE } = await import("../extensions/subagent/result.ts");
setRunDir(RUN_DIR);

/** `on` 记账、`sendMessage` 记账，其余一律 noop —— 只测我们关心的两条通路。 */
function fakePi() {
	const handlers = new Map<string, (e: Record<string, unknown>) => unknown>();
	const tools = new Map<string, { execute: (...a: unknown[]) => Promise<unknown> }>();
	const messages: { content: string }[] = [];
	const pi = new Proxy({} as Record<string, unknown>, {
		get: (_t, k) => {
			if (k === "on")
				return (ev: string, h: (e: Record<string, unknown>) => unknown) => {
					handlers.set(ev, h);
					return () => {};
				};
			if (k === "sendMessage") return (m: { content: string }) => void messages.push(m);
			if (k === "registerTool")
				return (t: { name: string } & { execute: (...a: unknown[]) => Promise<unknown> }) => void tools.set(t.name, t);
			if (k === "getActiveTools") return () => [];
			return () => undefined;
		},
	});
	return { pi, handlers, tools, messages };
}

const fake = fakePi();
void (mod as unknown as { default: (p: unknown) => void }).default(fake.pi);
const collect = fake.tools.get("subagent_collect")!;
expect(collect).toBeDefined();

afterAll(() => {
	fs.rmSync(AGENT_DIR, { recursive: true, force: true });
	fs.rmSync(RUN_DIR, { recursive: true, force: true });
});

/** 走真实的两条会话事件清干净：缓冲、标志、批次登记都在它们的清理范围里。 */
function reset(): void {
	fake.messages.length = 0;
	fake.handlers.get("session_shutdown")?.({});
	fake.handlers.get("session_start")?.({});
}

function stored(sessionId: string, finishedAt: number, output: string): void {
	writeStoredOutput({
		sessionId,
		agent: "t/w",
		cwd: process.cwd(),
		status: "done",
		stopReason: "stop",
		turns: 1,
		usage: { ...EMPTY_USAGE },
		output,
		attempts: 1,
		finishedAt,
	});
}

/** 内存结果：`finishedAt` 故意与盘上不同（早退 / 兜底路径的真实形态）。 */
function memResult(sessionId: string, finishedAt: number) {
	return {
		sessionId,
		agent: "t/w",
		task: "x",
		cwd: process.cwd(),
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { ...EMPTY_USAGE },
		finishedAt,
	};
}

describe("wake 投递时机：collect 交付过的不再推", () => {
	test("debounce 窗口里被 collect 取走 → flush 不再推（键取盘上 finishedAt）", async () => {
		reset();
		const sid = "sa-wake-t1";
		stored(sid, 1_700_000_000_001, "BODY-T1");
		queueWake(fake.pi, memResult(sid, 1_700_000_000_999), "b1");
		// 模型在同一个 run 里取走结果（collect 的键来自 .out.json）
		await collect.execute("c1", { sessionIds: [sid] }, undefined);
		await Bun.sleep(600);
		expect(fake.messages).toHaveLength(0);
	});

	test("父进程在跑时压住；回合边界（空 toolResults）才真推出来", async () => {
		reset();
		const sid = "sa-wake-t2";
		stored(sid, 1_700_000_000_002, "BODY-T2");
		fake.handlers.get("agent_start")?.({});
		queueWake(fake.pi, memResult(sid, 1_700_000_000_003), "b2");
		await Bun.sleep(600);
		expect(fake.messages).toHaveLength(0); // 空转窗口里不推
		fake.handlers.get("turn_end")?.({ outcome: "completed", toolResults: [{}] });
		expect(fake.messages).toHaveLength(0); // 还有 tool call = 会接着跑
		fake.handlers.get("turn_end")?.({ outcome: "completed", toolResults: [] });
		expect(fake.messages).toHaveLength(1); // 反向对照：真的推出去了
		expect(fake.messages[0].content).toContain("后台子任务回来 1 个");
	});

	test("在跑时被 collect 取走 → 边界 flush 也不推（不是「延后照推」）", async () => {
		reset();
		const sid = "sa-wake-t3";
		stored(sid, 1_700_000_000_004, "BODY-T3");
		fake.handlers.get("agent_start")?.({});
		queueWake(fake.pi, memResult(sid, 1_700_000_000_005), "b3");
		await collect.execute("c3", { sessionIds: [sid] }, undefined);
		fake.handlers.get("turn_end")?.({ outcome: "completed", toolResults: [] });
		expect(fake.messages).toHaveLength(0);
	});

	test("error / aborted 的 run 不推（Esc 之后不能自己把 agent 叫起来）", async () => {
		reset();
		const sid = "sa-wake-t4";
		stored(sid, 1_700_000_000_006, "BODY-T4");
		fake.handlers.get("agent_start")?.({});
		queueWake(fake.pi, memResult(sid, 1_700_000_000_007), "b4");
		fake.handlers.get("turn_end")?.({ outcome: "aborted", toolResults: [] });
		fake.handlers.get("agent_settled")?.({ aborted: true });
		// 等过 debounce：aborted 若只 return 不停定时器，400ms 一到它就会推（复检 Major 1）
		await Bun.sleep(600);
		expect(fake.messages).toHaveLength(0);
		// 没有 aborted 的 settle 才是兜底推：error 收尾没有那个空 toolResults 的 turn_end
		fake.handlers.get("agent_settled")?.({ aborted: false });
		expect(fake.messages).toHaveLength(1);
	});

	test("同一条结果在一条消息里只出现一遍（同键重复入队）", async () => {
		reset();
		const sid = "sa-wake-t5";
		stored(sid, 1_700_000_000_008, "BODY-T5");
		fake.handlers.get("agent_start")?.({});
		queueWake(fake.pi, memResult(sid, 1_700_000_000_009), "b5a");
		queueWake(fake.pi, memResult(sid, 1_700_000_000_009), "b5b");
		fake.handlers.get("turn_end")?.({ outcome: "completed", toolResults: [] });
		expect(fake.messages).toHaveLength(1);
		expect(fake.messages[0].content).toContain("后台子任务回来 1 个");
		expect(fake.messages[0].content).not.toContain("后台子任务回来 2 个");
	});
});
