/**
 * `taskFile` 展开的**行为**测试（含 execute 层）。
 *
 * 为什么不能只做源码字符串断言：本仓原来只有「源码里有没有这行」的接线断言，
 * 于是 `task` + `taskFile` 互斥的拒绝在后台模式下静默消失了一整轮都没人发现 ——
 * 断言“函数里写了 error”拦不住“这个 error 有没有人收到”。
 *
 * 两个必须钉住的点：
 * 1. 分离 `expandTaskFiles` 是纯函数，能直接测三模式与幂等。
 * 2. `execute` 必须在**登记之前**拒绝：background 分支的 `runSubagentInvocation`
 *    不 await，它的 `isError` 结果会被 `void task.catch()` 丢掉 → 假回执。
 *    真机现场：4 个后台任务零台账零日志，主 agent 收到「已后台派出」。
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installPiMock, setAgentDir } from "./pi-mock.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-taskfile-"));
const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-taskfile-agent-"));
type Rec = Record<string, unknown>;
type Tool = {
	name: string;
	execute: (
		id: string,
		params: Rec,
		s?: unknown,
		u?: unknown,
		ctx?: Rec,
	) => Promise<{ content: { text: string }[]; isError?: boolean }>;
};

/** 假 pi：只接住 registerTool，其余一律 noop。 */
function fakePi(tools: Map<string, Tool>) {
	const noop = () => {};
	return new Proxy(
		{},
		{
			get: (_t, k) => {
				if (k === "registerTool") return (t: Tool) => tools.set(t.name, t);
				return noop;
			},
		},
	);
}

let dispatchTool: Tool;
let expandTaskFiles: (
	p: { agent?: string; task?: string; taskFile?: string; tasks?: Rec[]; chain?: Rec[] },
	cwd: string,
) => string | null;
const feedPath = () => path.join(TMP, "subagent-runs", "_feed.jsonl");
const errPath = () => path.join(AGENT_DIR, "subagent-runs", "_errors.log");

/** 后台派活的最小 ctx：走不到 spawn —— 拒绝发生在任何登记之前。 */
const bgCtx = { cwd: TMP, hasUI: true, mode: "tui", isIdle: () => true, sessionManager: { getSessionId: () => "sess-test" } };

beforeEach(async () => {
	installPiMock();
	setAgentDir(AGENT_DIR);
	const roleDir = path.join(AGENT_DIR, "agents", "t");
	fs.mkdirSync(roleDir, { recursive: true });
	fs.writeFileSync(path.join(roleDir, "worker.md"), "---\nname: worker\ndescription: t\n---\n\nbody\n");
	fs.writeFileSync(path.join(AGENT_DIR, "agents", "index.json"), "{}");

	const runs = await import("../extensions/subagent/runs.ts");
	runs.setRunDir(path.join(TMP, "subagent-runs"));
	fs.mkdirSync(runs.RUN_DIR, { recursive: true });

	const mod = await import("../extensions/subagent/index.ts");
	expandTaskFiles = mod.expandTaskFiles;
	if (!dispatchTool) {
		const tools = new Map<string, Tool>();
		(mod as unknown as { default: (p: unknown) => void }).default(fakePi(tools));
		dispatchTool = tools.get("subagent")!;
		if (!dispatchTool) throw new Error("subagent 未注册");
	}
});

afterAll(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
	fs.rmSync(AGENT_DIR, { recursive: true, force: true });
});

describe("expandTaskFiles：三模式展开与幂等", () => {
	test("task + taskFile 同时传 → 明确拒绝，不是猜一个", () => {
		const taskFile = path.join(TMP, "plan.md");
		fs.writeFileSync(taskFile, "长方案正文");
		const err = expandTaskFiles({ agent: "worker", task: "短指令", taskFile }, TMP);
		expect(err).toBeString();
		expect(err!).toContain("只能二选一");
	});

	test("展开成功后清掉 taskFile：再调一次是空操作（不误报互斥）", () => {
		const taskFile = path.join(TMP, "plan2.md");
		fs.writeFileSync(taskFile, "长方案正文");
		const params = { agent: "worker", taskFile };
		expect(expandTaskFiles(params, TMP)).toBeNull();
		expect(params).toMatchObject({ task: "长方案正文" });
		expect((params as { taskFile?: string }).taskFile).toBeUndefined();
		// 第二次：execute 层已展开，runSubagentInvocation 内层再调一次
		expect(expandTaskFiles(params, TMP)).toBeNull();
	});

	test("parallel 与 chain 槽位都覆盖，错误带槽位名", () => {
		const taskFile = path.join(TMP, "plan3.md");
		fs.writeFileSync(taskFile, "x");
		const err = expandTaskFiles(
			{ tasks: [{ agent: "a", task: "t" }, { agent: "b", task: "t", taskFile }] },
			TMP,
		);
		expect(err!).toContain("tasks[1] b");
		const err2 = expandTaskFiles({ chain: [{ tasks: [{ agent: "c", task: "t", taskFile }] }] }, TMP);
		expect(err2!).toContain("chain[0].tasks[0] c");
	});

	test("顶层多余 agent + tasks[] 不被单模式展开误拒（旧代码容忍这个写法）", () => {
		// 旧代码 hasSingle 看的是 `agent && task`，所以「agent 配 tasks[]」一直是按 parallel 跑的。
		// 单模式分支若不先判 tasks/chain 为空，这里会被拒成「single worker：任务正文是空的」。
		const err = expandTaskFiles({ agent: "worker", tasks: [{ agent: "a", task: "正文" }] }, TMP);
		expect(err).toBeNull();
	});

	test("空正文拒绝（派个什么都不做的任务比报错更坏）", () => {
		const empty = path.join(TMP, "empty.md");
		fs.writeFileSync(empty, "   \n");
		const err = expandTaskFiles({ agent: "worker", taskFile: empty }, TMP);
		expect(err!).toContain("任务正文是空的");
	});

	test("读不到 taskFile → 报错里带 cwd（相对路径按 ctx.cwd 解析）", () => {
		const err = expandTaskFiles({ agent: "worker", taskFile: "nope.md" }, TMP);
		expect(err!).toContain("读不到 taskFile");
		expect(err!).toContain(TMP);
	});
});

describe("execute：拒绝必须同步返回，且留痕", () => {
	test("后台 + task&taskFile → isError，且不是假回执「已后台派出」", async () => {
		const taskFile = path.join(TMP, "bg-plan.md");
		fs.writeFileSync(taskFile, "长方案");
		const r = await dispatchTool.execute(
			"tc",
			{ agent: "worker", task: "短指令", taskFile, background: true, confirmProjectAgents: false },
			undefined,
			undefined,
			bgCtx,
		);
		expect(r.isError).toBe(true);
		expect(r.content[0].text).toContain("只能二选一");
		// 这条是原缺陷的形状：旧代码返回的是「已后台派出 1 个任务」
		expect(r.content[0].text).not.toContain("已后台派出");
	});

	test("拒绝落进 feed 与 errlog（事后可 grep，不必回放会话）", async () => {
		const taskFile = path.join(TMP, "trace-plan.md");
		fs.writeFileSync(taskFile, "长方案");
		await dispatchTool.execute(
			"tc",
			{ agent: "worker", task: "短指令", taskFile, background: true, confirmProjectAgents: false },
			undefined,
			undefined,
			bgCtx,
		);
		const feed = fs.readFileSync(feedPath(), "utf8");
		expect(feed).toContain("gate.reject");
		expect(feed).toContain("只能二选一");
		const err = fs.readFileSync(errPath(), "utf8");
		expect(err).toContain('"stage":"task-file"');
	});
});
describe("background 批次登记之前的 return 不能留幽灵 running", () => {
	const src = () =>
		fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("项目 agent 确认（含 Canceled）早于 backgroundBatches.set", () => {
		const s = src();
		const confirm = s.indexOf('"Run project-local agents?"');
		const set = s.indexOf("backgroundBatches.set(batchId");
		expect(confirm).toBeGreaterThan(0);
		expect(set).toBeGreaterThan(0);
		// 确认框之后一个成员都不会跑 → 落在 set 之后就是永不释放的批次登记
		expect(confirm).toBeLessThan(set);
	});

	test("background 自己的三处入口拒绝也落痕，不只 isError", async () => {
		const call = (params: Rec, ctx = bgCtx) =>
			dispatchTool.execute(
				"tc",
				{ background: true, confirmProjectAgents: false, ...params },
				undefined,
				undefined,
				ctx,
			);
		// 无 UI（pi -p 一次性调用）
		expect((await call({ agent: "worker", task: "x" }, { ...bgCtx, hasUI: false })).isError).toBe(true);
		// 模式不唯一：agent+task 与 tasks[] 同时给
		expect(
			(await call({ agent: "worker", task: "x", tasks: [{ agent: "worker", task: "y" }] })).isError,
		).toBe(true);
		// 超并发上限
		const many = Array.from({ length: 9 }, () => ({ agent: "worker", task: "x" }));
		expect((await call({ tasks: many })).isError).toBe(true);

		// 一个成员都没派出去 = 必须能在 errlog 里 grep 到，否则只能在会话回放里找
		const err = fs.readFileSync(errPath(), "utf8");
		for (const st of ["background-no-ui", "background-mode", "background-too-many"]) {
			expect(err).toContain('"stage":"' + st + '"');
		}
	});

	test("Canceled 带 isError —— 用户拒绝不是成功（前台 + 后台两处都要）", () => {
		const s = src();
		const needle = "Canceled: project-local agents not approved.";
		let at = s.indexOf(needle);
		expect(at).toBeGreaterThan(0);
		let seen = 0;
		while (at !== -1) {
			seen++;
			// 不带 isError 时模型把它当成功态，继续等一个永远不会来的结论
			expect(s.slice(at, at + 400)).toContain("isError: true");
			at = s.indexOf(needle, at + 1);
		}
		// 少一处就是漏：runSubagentInvocation（前台）与 startBackgroundInvocation（后台）
		expect(seen).toBe(2);
	});
});
