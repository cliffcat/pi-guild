/**
 * 派活预检的**行为**测试（不是源码文本守卫）。
 *
 * 为什么需要这一层：`tests/wiring.test.ts` 只能数「有没有这行字符串」，实测把
 * cwd 判定整段删掉、把 chain 摊平的任一循环删掉、把两处 `isError: true` 摘掉，
 * 685 条测试**全绿** —— 那是空的断言，比没断言更坏。
 *
 * 这里打的是两个真函数：
 *  - `dispatchSlots`：槽位摊平（三处回退链必须与运行时逐字一致，否则误拒能跑的批）
 *  - `dispatchPrecheck`：名字 + cwd 判定（`isDir` 可注入，才能不打真实文件系统验 cwd 分支）
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installPiMock, setAgentDir } from "./pi-mock.ts";

installPiMock();

const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-precheck-agent-"));
setAgentDir(AGENT_DIR);

// `index.ts` 在没有可见角色时整族不注册 —— 放一个最小角色。
const roleDir = path.join(AGENT_DIR, "agents", "t");
fs.mkdirSync(roleDir, { recursive: true });
fs.writeFileSync(path.join(roleDir, "worker.md"), "---\nname: worker\ndescription: t\n---\n\nbody\n");
fs.writeFileSync(path.join(roleDir, "..", "index.json"), "{}");

const { dispatchSlots, dispatchPrecheck, precheckIdentity, shouldLogInternalError } = await import(
	"../extensions/subagent/index.ts",
);
const { unknownAgentReasons } = await import("../extensions/subagent/agents.ts");

type Agent = { name: string; team?: string; description: string; source: "user"; filePath: string };
const roster: Agent[] = [
	{ name: "worker", team: "t", description: "", source: "user", filePath: "" },
	{ name: "lead", team: "t", description: "", source: "user", filePath: "" },
	{ name: "lead", team: "other", description: "", source: "user", filePath: "" },
];
const agents = roster as unknown as Parameters<typeof unknownAgentReasons>[0];

/** 一律存在的目录 —— 只测名字分支时用，避免真实 fs 干扰。 */
const alwaysDir = () => true;
/** 一律不存在 —— 只测名字分支不被 cwd 干扰。 */
const neverDir = () => false;

const P = (over: Record<string, unknown>) => over as unknown as Parameters<typeof dispatchPrecheck>[1];

afterAll(() => fs.rmSync(AGENT_DIR, { recursive: true, force: true }));

describe("dispatchSlots —— 槽位摊平（必须与运行时的回退链逐字一致）", () => {
	test("tasks 带 label 与批级 team 回退", () => {
		const s = dispatchSlots({ tasks: [{ agent: "worker" }], team: "t" });
		expect(s).toEqual([{ label: "tasks[0]", agent: "worker", cwd: undefined, team: "t" }]);
	});

	test("chain 单角色步带 label", () => {
		const s = dispatchSlots({ chain: [{ agent: "worker", cwd: "/x", team: "t" }] });
		expect(s).toEqual([{ label: "chain[0]", agent: "worker", cwd: "/x", team: "t" }]);
	});

	test("chain 并行成员的 cwd 只取自己的，不回落 step.cwd（运行时并行步只传 t.cwd）", () => {
		// 这条打死「cwd: t.cwd ?? st.cwd」—— 那会把「step.cwd 坏、成员没写 cwd」
		// 这种运行时本来能跑完的批误拒（实测两个审查角色各自构造出这个反例）。
		const s = dispatchSlots({
			chain: [{ cwd: "/step-only", tasks: [{ agent: "worker" }] }],
		});
		expect(s).toHaveLength(1);
		expect(s[0].label).toBe("chain[0].tasks[0]");
		expect(s[0].cwd).toBeUndefined();
	});

	test("chain 步同时写 agent + tasks 时，agent 不进摊平（运行时走并行分支从不读它）", () => {
		// 这条打死「if (st.agent)」—— 会把合法派活误拒。
		const s = dispatchSlots({
			chain: [{ agent: "完全不存在的角色", tasks: [{ agent: "worker" }] }],
		});
		expect(s.map((x) => x.label)).toEqual(["chain[0].tasks[0]"]);
	});

	test("chain 成员的 team 链：成员 → 步 → 批", () => {
		const s = dispatchSlots({
			team: "batch",
			chain: [{ team: "step", tasks: [{ agent: "a" }, { agent: "b", team: "member" }] }],
		});
		expect(s.map((x) => x.team)).toEqual(["step", "member"]);
	});

	test("三模式混写时三类槽位都在（漏掉任一类 = 那类永远不预检）", () => {
		const s = dispatchSlots({
			tasks: [{ agent: "a" }],
			chain: [{ agent: "b" }, { tasks: [{ agent: "c" }] }],
		});
		expect(s.map((x) => x.label)).toEqual(["tasks[0]", "chain[0]", "chain[1].tasks[0]"]);
	});

	test("没有任何任务 → 空数组（single 模式）", () => {
		expect(dispatchSlots({})).toEqual([]);
		expect(dispatchSlots({ agent: "x" } as Record<string, unknown>)).toEqual([]);
	});
});

describe("dispatchPrecheck —— 名字 + cwd 判定", () => {
	test("全部合法 → null（放行）", () => {
		expect(dispatchPrecheck(agents, P({ tasks: [{ agent: "worker", team: "t" }] }), alwaysDir)).toBeNull();
	});

	test("未知名 → 拒绝文案带槽位 label 与候选", () => {
		const r = dispatchPrecheck(agents, P({ tasks: [{ agent: "nope", team: "t" }] }), alwaysDir);
		expect(r).toContain("派活预检失败");
		expect(r).toContain("tasks[0]");
		expect(r).toContain("nope");
		expect(r).toContain("worker");
	});

	test("cwd 不存在 → 拒绝（这条打死「cwd 判定整段删掉」，实测曾 685 条全绿）", () => {
		const r = dispatchPrecheck(agents, P({ tasks: [{ agent: "worker", team: "t", cwd: "/nope" }] }), neverDir);
		expect(r).toContain("工作目录不存在");
		expect(r).toContain("/nope");
	});

	test("cwd 是**文件**也拒（spawn 会 ENOTDIR，正是本批要消灭的 0ms 死）", () => {
		// 真造一个文件，用真 isDir（不注入）—— 证明 isDirectory 而不是 existsSync
		const f = path.join(AGENT_DIR, "a-file");
		fs.writeFileSync(f, "x");
		const r = dispatchPrecheck(agents, P({ tasks: [{ agent: "worker", team: "t", cwd: f }] }));
		expect(r).toContain("工作目录不存在");
	});

	test("真目录放行（不误拒）", () => {
		expect(dispatchPrecheck(agents, P({ tasks: [{ agent: "worker", team: "t", cwd: AGENT_DIR }] }))).toBeNull();
	});

	test("cwd 为 undefined 时不判（回落 ctx.cwd 是运行时的事）", () => {
		expect(dispatchPrecheck(agents, P({ tasks: [{ agent: "worker", team: "t" }] }), neverDir)).toBeNull();
	});

	test("名字与 cwd 同时坏 → 两条都报（不吞）", () => {
		const r = dispatchPrecheck(agents, P({ tasks: [{ agent: "nope", team: "t", cwd: "/nope" }] }), neverDir);
		expect(r).toContain("nope");
		expect(r).toContain("工作目录不存在");
	});

	test("single 模式（无 tasks/chain）一律放行 —— 走运行时 failEarly 三留痕", () => {
		expect(dispatchPrecheck(agents, P({ agent: "nope", task: "x" }), neverDir)).toBeNull();
	});
});

describe("precheckIdentity —— 落盘与折叠的身份行", () => {
	// 拒绝文案首行是常量；直接拿它当 ident 会让 _errors.log 里那条记录零识别信息，
	// 且 60 秒内**不同原因**的拒绝共用同一个折叠 key（改个错名重试看不到新条目）。
	test("取首个具体槽位行，不是标题行", () => {
		const r = dispatchPrecheck(agents, P({ tasks: [{ agent: "nope", team: "t" }] }), alwaysDir)!;
		const id = precheckIdentity(r);
		expect(id).toContain("tasks[0]");
		expect(id).toContain("nope");
		expect(id).not.toContain("派活预检失败");
		expect(id.startsWith("-")).toBe(false);
	});

	test("不同错名 → 不同 ident（折叠不会把不同原因塌成一条）", () => {
		const a = precheckIdentity(dispatchPrecheck(agents, P({ tasks: [{ agent: "nope-a", team: "t" }] }), alwaysDir)!);
		const b = precheckIdentity(dispatchPrecheck(agents, P({ tasks: [{ agent: "nope-b", team: "t" }] }), alwaysDir)!);
		expect(a).not.toBe(b);
	});

	test("超过 200 字截断（_errors.log 的 message 没有长度上限）", () => {
		// 预检的 ident 带候选清单，实测 200-400 字节。不截断会把日志行撑得很长。
		const long = `派活预检失败：\n  - tasks[0]：没有角色 "${"x".repeat(400)}"`;
		const id = precheckIdentity(long);
		expect(id.length).toBe(201); // 200 + 省略号
		expect(id.endsWith("…")).toBe(true);
		// 短的不截
		const short = precheckIdentity(`派活预检失败：\n  - tasks[0]：没有角色 "nope"`);
		expect(short).not.toContain("…");
		expect(short).toContain("nope");
	});

	test("只有 cwd 坏时也带槽位信息", () => {
		const r = dispatchPrecheck(agents, P({ tasks: [{ agent: "worker", team: "t", cwd: "/nope" }] }), neverDir)!;
		const id = precheckIdentity(r);
		expect(id).toContain("tasks[0]");
		expect(id).toContain("工作目录不存在");
	});
});

// 放这里而不是 observability.test.ts：那个文件从未 import 过 index.ts（加载它会注册工具族、
// 起监视轮询），precheck 已经安全加载过一次，为三个纯函数单开一个文件不值。
describe("shouldLogInternalError —— internal 落盘的两个豁免", () => {
	test("未落盘的真异常 → 落盘", () => {
		expect(shouldLogInternalError(false, new Error("boom"))).toBe(true);
	});

	test("终态已落盘之后炸的（UI 回调）→ 不落盘，不跟台账的 done 打脸", () => {
		expect(shouldLogInternalError(true, new Error("emitUpdate failed"))).toBe(false);
	});

	test("stale ctx 是契约内收尾 → 不落盘", () => {
		expect(
			shouldLogInternalError(false, new Error("This extension ctx is stale after session replacement or reload")),
		).toBe(false);
	});

	test("非 Error 值（throw 字符串）也判得出来", () => {
		expect(shouldLogInternalError(false, "string thrown")).toBe(true);
	});
});
