/**
 * 注册闸的**行为**测试 —— `shouldRegisterTools` 本身在 `agents.test.ts` 里测过（纯函数，
 * `> 0`）。这里测的是它在 `index.ts` 里那个 early return 的**后果**：
 *
 * 1. 本渠道一个可见角色都没有 → **一个工具都不注册**。
 *    这不是「小气」：工具在手但团队全空，等于「入口看得见、点进去全是错」。
 * 2. 有角色 → 五个工具都在。**必须有这半**，否则「永远不注册」也能让用例 1 通过。
 * 3. `PI_TASK_ORIGIN` 写错时那条 `console.error` —— 它是唯一的排查线索。
 *    静默的话，用户看到的是「subagent 工具集体消失了」，无从下手
 *    （2026-10-25 真踩过：按 origin 早退把 voice 端那 12 个团一起关掉）。
 *
 * ⚠️ `setAgentDir` 是 `pi-mock.ts` 里的模块级单例，bun test 会并发跑文件，
 * 所以每个用例自己重设，不靠 beforeAll。
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installPiMock, setAgentDir } from "./pi-mock.ts";

const EMPTY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-reg-empty-"));
const ONE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-reg-one-"));

// 有角色的那套：一个团队、一个角色。`discoverAgents` 只要求 md 有 frontmatter。
fs.mkdirSync(path.join(ONE_DIR, "agents", "t"), { recursive: true });
fs.writeFileSync(
	path.join(ONE_DIR, "agents", "t", "worker.md"),
	"---\nname: worker\ndescription: 测试用角色\n---\n\nbody\n",
);
fs.writeFileSync(path.join(ONE_DIR, "agents", "index.json"), "{}");

afterAll(() => {
	fs.rmSync(EMPTY_DIR, { recursive: true, force: true });
	fs.rmSync(ONE_DIR, { recursive: true, force: true });
});

/** 记下 `registerTool` 被调了几次、都叫什么、都带了什么 schema。其余一律 noop。 */
function recordingPi() {
	const names: string[] = [];
	const tools: { name: string; parameters?: unknown }[] = [];
	const noop = () => {};
	return {
		names,
		tools,
		pi: new Proxy(
			{},
			{
				get: (_t, k) => {
					if (k === "registerTool")
						return (t: { name: string; parameters?: unknown }) => {
							names.push(t.name);
							tools.push(t);
						};
					return noop;
				},
			},
		),
	};
}

const ALL_TOOLS = ["subagent", "subagent_list", "subagent_status", "subagent_collect", "subagent_continue", "subagent_cancel"];

describe("枚举参数的 schema 形状（换成 EnumParam 只能改类型来源，不能改模型看到的选项）", () => {
	// 为什么钉这条：`EnumParam`（`Type.Unsafe`）只换类型来源，JSON Schema 必须还是
	// `{ type: "string", enum: [...] }`。顺手改成 `Type.Union([Type.Literal…])` 类型一样好看，
	// 输出却变成 `anyOf` —— 模型看到的枚举描述、provider 的约束采样都可能跟着变，而测试全绿。
	test("五个枚举参数仍是 {type:'string', enum:[...]}", async () => {
		const { tools } = await registerWith(ONE_DIR);
		const props = (name: string) => {
			const t = tools.find((x) => x.name === name);
			return ((t?.parameters as { properties?: Record<string, unknown> })?.properties ?? {}) as Record<
				string,
				Record<string, unknown>
			>;
		};

		const sub = props("subagent");
		expect(sub.thinking).toMatchObject({
			type: "string",
			enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		});
		// 契约文本跟实现同批改：删了 pinnedModel 分支之后，描述里不能再提「钉模型就不继承档位」，
		// 否则调用方模型会按旧契约推理归属。这条负断言守的就是「只改实现不改文案」。
		expect(JSON.stringify(sub.thinking)).not.toContain("pinned");
		expect(JSON.stringify(sub.model)).not.toContain("pinned");
		expect(sub.agentScope).toMatchObject({ type: "string", enum: ["user", "project", "both"], default: "user" });
		expect(sub.notify).toMatchObject({ type: "string", enum: ["off", "critical", "all"] });
		expect(sub.notifyChannel).toMatchObject({ type: "string", enum: ["terminal", "voice", "feishu", "wechat"] });
		expect(props("subagent_continue").notifyChannel).toMatchObject({ type: "string", enum: ["terminal", "voice", "feishu", "wechat"] });
		expect(props("subagent_status").status).toMatchObject({
			type: "string",
			enum: ["running", "done", "recovered", "failed", "cancelled"],
		});
	/* 不单钉 `anyOf`：`Type.Union` 的形态是 `{ anyOf: [{ const: … }] }`，既没 `type: "string"` 也没 `enum`，
	   上面五条 `toMatchObject` 已经会红。再加一条反而让人以为它单独防住了什么。 */
	});
});

async function registerWith(agentDir: string, env: Record<string, string> = {}) {
	installPiMock();
	setAgentDir(agentDir);
	const saved: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(env)) {
		saved[k] = process.env[k];
		process.env[k] = v;
	}
	const { names, tools, pi } = recordingPi();
	const mod = await import("../extensions/subagent/index.ts");
	(mod as unknown as { default: (p: unknown) => void }).default(pi);
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return { names, tools };
}

describe("注册闸：没有可见角色就一个工具都不注册", () => {
	test("空 agents 目录 + 屏蔽包内层 → registerTool 一次都没调", async () => {
		// 只把 agentDir 指向空目录是不够的：`discoverAgents` 还会往上找**包根**的
		// `agents/`（自用场景下本仓就是那个包根，137 个角色）。`PI_DISABLE_PACKAGE_AGENTS`
		// 就是为这个场景留的开关。
		const { names } = await registerWith(EMPTY_DIR, { PI_DISABLE_PACKAGE_AGENTS: "1" });
		expect(names).toEqual([]);
	});

	test("有一个角色 → 五个工具都在（反向对照：否则「永不注册」也能过上面那条）", async () => {
		const { names } = await registerWith(ONE_DIR);
		for (const t of ALL_TOOLS) expect(names).toContain(t);
	});

	test("PI_TASK_ORIGIN 写错 → console.error 指出是渠道名的问题", async () => {
		// 这条日志是用户唯一的线索：工具集体消失时，静默等于无从排查。
		const errors: string[] = [];
		const orig = console.error;
		console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
		try {
			await registerWith(EMPTY_DIR, { PI_TASK_ORIGIN: "tarminal", PI_DISABLE_PACKAGE_AGENTS: "1" });
		} finally {
			console.error = orig;
		}
		const hit = errors.find((e) => e.includes("不是已知渠道"));
		expect(hit).toBeDefined();
		expect(hit).toContain("tarminal"); // 必须把实际值打出来，否则不知道该改成什么
	});

	test("渠道名正常但确实没角色 → 不报那条错（否则正常场景天天刷日志）", async () => {
		const errors: string[] = [];
		const orig = console.error;
		console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
		try {
			await registerWith(EMPTY_DIR, { PI_TASK_ORIGIN: "terminal", PI_DISABLE_PACKAGE_AGENTS: "1" });
		} finally {
			console.error = orig;
		}
		expect(errors.find((e) => e.includes("不是已知渠道"))).toBeUndefined();
	});

	test("四个已知渠道名都认（voice / feishu / wechat 不能因为不是 terminal 就被判非法）", async () => {
		// 2026-10-25 踩过：按 origin 早退把 voice 端那 12 个团一起关掉。
		for (const origin of ["terminal", "voice", "feishu", "wechat", "VOICE"]) {
			const errors: string[] = [];
			const orig = console.error;
			console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
			try {
				await registerWith(EMPTY_DIR, { PI_TASK_ORIGIN: origin, PI_DISABLE_PACKAGE_AGENTS: "1" });
			} finally {
				console.error = orig;
			}
			expect(errors.find((e) => e.includes("不是已知渠道"))).toBeUndefined();
		}
	});
});
