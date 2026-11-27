/**
 * `subagent_status` 的 **execute 层**测试。
 *
 * 为什么需要这一层：`filterRunsForSession` 的纯函数测试**断不住调用点**。把
 * `index.ts` 里的 `params.all` 换成写死的 `false`，纯函数层 20 多条测试照样全绿，
 * 而 `all: true` 会静默变成无操作 —— 跨会话历史再没有出口。接线断言（数一数源码里
 * 有没有这行字符串）能拦住，但它拦不住「传了但传错变量」。
 *
 * 两条曾经挡住这件事的坑，现在都填了：
 * 1. `tests/pi-mock.ts` 替换了整个宿主包，导出面漏了 `withFileMutationQueue`，
 *    于是任何先 mock 再 import `index.ts` 的测试都在链接期炸，报错还指向宿主 dist。
 * 2. `RUN_DIR` 是模块加载时求值的，没法在测试里换目录 —— 现在它是 `export let`
 *    加 `setRunDir()`。
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installPiMock, setAgentDir } from "./pi-mock.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-status-exec-"));
/** 只放一个角色，够 `shouldRegisterTools` 放行即可。 */
const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-status-agent-"));
const MIN = 60_000;
type Rec = Record<string, unknown>;

const base = (over: Rec): Rec => ({
	agent: "worker",
	task: "任务",
	cwd: "/repo",
	status: "done",
	turns: 3,
	toolCalls: 5,
	startedAt: Date.now() - 5 * MIN,
	updatedAt: Date.now() - 5 * MIN,
	attempts: 1,
	failures: 0,
	...over,
});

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

type Tool = {
	name: string;
	execute: (id: string, params: Rec, s?: unknown, u?: unknown, ctx?: Rec) => Promise<{ content: { text: string }[] }>;
};

let statusTool: Tool;
let savedRunDir: string;

/**
 * 每个用例前重设 agentDir：`pi-mock.ts` 的 agentDir 是模块级单例，同进程里别的测试
 * 文件会在自己的 beforeEach 里改成它们的 tmp（实测撞过：`setRunDir()` 之后
 * RUN_DIR 指向了 observability 那批的目录）。只在 beforeAll 设一次是不可靠的。
 */
beforeEach(async () => {
	installPiMock();
	// `index.ts` 的 default 在没有可见角色时会**整族不注册**（`shouldRegisterTools`）。
	// 所以 agentDir 必须指向一个真有角色的目录，否则 `subagent_status` 根本不存在 ——
	// 而全量跑时别的测试会把 agentDir 换成空 tmp。
	setAgentDir(AGENT_DIR);
	// 用命名空间访问而不是解构：`const { RUN_DIR } = await import(...)` 拿的是**值拷贝**，
	// 里面 `setRunDir()` 改了模块变量也看不见。`runs.RUN_DIR` 才是 live binding。
	const runs = await import("../extensions/subagent/runs.ts");
	// 显式给目录，不走 `getAgentDir()` —— 那是模块级单例，bun test 并发跑文件时会被抢。
	// 保存原值，用例结束还原：`RUN_DIR` 是模块级可变量，不还原会污染同进程里
	// `observability.test.ts` 那批测 `pruneRunFiles` / `healRunDirPerms` 的用例。
	savedRunDir = runs.RUN_DIR;
	runs.setRunDir(path.join(TMP, "subagent-runs"));
	// 确认没写到生产目录 —— 这条断言失败意味着整批测试在动别人的真台账
	expect(runs.RUN_DIR).toBe(path.join(TMP, "subagent-runs"));
	// 最小角色：`shouldRegisterTools` 只要求「本渠道有可见角色」
	const roleDir = path.join(AGENT_DIR, "agents", "t");
	fs.mkdirSync(roleDir, { recursive: true });
	fs.writeFileSync(path.join(roleDir, "worker.md"), "---\nname: worker\ndescription: t\n---\n\nbody\n");
	fs.writeFileSync(path.join(roleDir, "..", "index.json"), "{}");

	fs.mkdirSync(runs.RUN_DIR, { recursive: true });
	fs.writeFileSync(path.join(runs.RUN_DIR, "a.json"), JSON.stringify(base({ sessionId: "sa-mine", parentSessionId: "sess-A" })));
	fs.writeFileSync(path.join(runs.RUN_DIR, "b.json"), JSON.stringify(base({ sessionId: "sa-other", parentSessionId: "sess-B" })));
	// 老记录：本批之前写的，没有归属字段
	fs.writeFileSync(path.join(runs.RUN_DIR, "c.json"), JSON.stringify(base({ sessionId: "sa-legacy" })));

	if (!statusTool) {
		const mod = await import("../extensions/subagent/index.ts");
		const tools = new Map<string, Tool>();
		(mod as unknown as { default: (p: unknown) => void }).default(fakePi(tools));
		statusTool = tools.get("subagent_status")!;
		if (!statusTool) throw new Error("subagent_status 未注册");
	}
});

afterEach(async () => {
	const runs = await import("../extensions/subagent/runs.ts");
	runs.setRunDir(savedRunDir);
});

afterAll(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
	fs.rmSync(AGENT_DIR, { recursive: true, force: true });
});

const ctxFor = (sessionId?: string) => ({
	cwd: TMP,
	sessionManager: sessionId ? { getSessionId: () => sessionId } : undefined,
});

const call = async (args: Rec, sessionId?: string) =>
	(await statusTool.execute("tc", args, undefined, undefined, ctxFor(sessionId))).content[0].text;

describe("subagent_status.execute：会话过滤真的接上了", () => {
	test("默认只显示本会话派出的", async () => {
		const text = await call({}, "sess-A");
		expect(text).toContain("sa-mine");
		expect(text).not.toContain("sa-other");
		// 老记录没有归属 → 被滤掉。这不是 bug，是免费的历史清理。
		expect(text).not.toContain("sa-legacy");
	});

	test("all: true 拿到全量 —— 这条打死「把 params.all 写死成 false」的变异", async () => {
		const text = await call({ all: true }, "sess-A");
		for (const id of ["sa-mine", "sa-other", "sa-legacy"]) expect(text).toContain(id);
	});

	test("拿不到 sessionManager 时全留（宁可多显示，也不能把活全藏了）", async () => {
		// 非交互运行没有 sessionManager。此时返回空会让用户以为派活失败了。
		const text = await call({}, undefined);
		for (const id of ["sa-mine", "sa-other", "sa-legacy"]) expect(text).toContain(id);
	});

	test("本会话 0 条但台账有别人的 → 说清有出口，不说「没有记录」", async () => {
		const text = await call({}, "sess-nobody");
		expect(text).toContain("本会话没有子 agent 任务记录");
		expect(text).toContain("另有 3 条");
		expect(text).toContain("all: true");
	});

	test("台账真的空的 → 才说「没有记录」", async () => {
		const runs = await import("../extensions/subagent/runs.ts");
		const moved = fs
			.readdirSync(runs.RUN_DIR)
			.filter((f) => f.endsWith(".json"))
			.map((f) => {
				const from = path.join(runs.RUN_DIR, f);
				const to = `${from}.stash`;
				fs.renameSync(from, to);
				return [from, to] as const;
			});
		expect(moved.length).toBeGreaterThan(0); // 前提：确实挪走了东西，否则这条测试是空的
		try {
			expect(await call({}, "sess-A")).toContain("没有子 agent 任务记录");
		} finally {
			for (const [from, to] of moved) fs.renameSync(to, from);
		}
	});

	test("status 过滤 + status 参数叠加：先按会话再按状态", async () => {
		// 本会话一条 done；other 一条 done。带 status:"failed" 应该两条都不剩。
		const text = await call({ status: "failed" }, "sess-A");
		// **不能说「本会话没有记录」**：那会让人得出「没派过 / 派了没落地」的结论
		// （2026-11-10 真机：2 个成员都已 done，查 running 时看到的就是这句话）。
		expect(text).not.toContain("本会话没有子 agent 任务记录");
		expect(text).toContain("本范围有 1 条记录");
		expect(text).toContain("完成 1");
	});
});
