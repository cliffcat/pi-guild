import { readFileSync } from "node:fs";
import { join } from "node:path";
/**
 * agents.ts 的行为契约。
 *
 * 这组测试对应方案 4.0 的「第一组：挡 4.2（团队发现与合并）」——
 * 4.2 要给 discoverAgents 加第三层（包内），改坏了团队就不见了。
 *
 * 不测的实现细节（有意）：YAML 的边角、warn 文案、目录遍历顺序。
 * 测的是「合并后谁在、用了哪份定义、白名单有没有生效」。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { installPiMock, setAgentDir } from "./pi-mock.ts";

// 包内层从 import.meta.url 往上找包根，测试里会命中真实仓库的 agents/。
// 每个用例都该在临时目录里跑，所以这里关掉。
process.env.PI_DISABLE_PACKAGE_AGENTS = "1";

installPiMock();

const {
	discoverAgents,
	resolveAgent,
	loadAgentIndex,
	resolveChildTools,
	childExcludeTools,
	ChildSlots,
	childEnv,
	shouldRegisterTools,
	truncateDetailArg,
	buildChildArgs,
	stripDynamicProvider,
	validModelSpec,
	envReadOnly,
	parseToolsFrontmatter,
	parseRequiresFrontmatter,
	resolveModelThinking,
	roleModelsMode,
	splitResumeInputs,
	normalizeRoleModel,
	normalizeBaseline,
	applyRoleModels,
	tierToLevel,
	agentKey,
	unknownAgentReasons,
	hiddenAgentNote,
	hiddenTeamsNote,
	resolvePiInvocation,
	agentFixSuggestion,
} = await import("../extensions/subagent/agents.ts");

/** 只看候选区：reason 开头的错名回显本身含目标子串，直接 toContain 会假绿。 */
const candidatesOf = (reason: string): string => {
	const at = reason.indexOf("可用：");
	if (at < 0) throw new Error(`这条 reason 没有候选区（不是「未知名」分支？）：${reason.slice(0, 80)}`);
	return reason.slice(at);
};

describe("unknownAgentReasons —— 派活预检（spawn 之前的确定性早退）", () => {
	// 对应 2026-11-07 事故：3 成员批里 `gstack/macos-developer` 不存在，0ms 就死，
	// 但主 agent 干等 18 分钟整批结束才被告知。预检把这类确定性错误拦在 spawn 之前。
	const roster = [
		{ name: "lead", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "reviewer", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "lead", team: "gstack", description: "", source: "user" as const, filePath: "" },
		{ name: "qa-lead", team: "gstack", description: "", source: "user" as const, filePath: "" },
	];

	test("全部能解析 → 空数组（放行）", () => {
		expect(
			unknownAgentReasons(roster, [
				{ label: "tasks[0]", agent: "reviewer", team: "pi-dev-team" },
				{ label: "tasks[1]", agent: "pi-dev-team/reviewer" },
			]),
		).toEqual([]);
	});

	test("未知名 → 拒，且文案带槽位 label 与该团队的全部可用角色", () => {
		const r = unknownAgentReasons(roster, [{ label: "tasks[2]", agent: "macos-developer", team: "gstack" }]);
		expect(r).toHaveLength(1);
		expect(r[0].label).toBe("tasks[2]");
		expect(r[0].reason).toContain("macos-developer");
		// team 内候选全列（不封顶）：只有 2 个，两个都要在，且都是可直接拄的裸名
		expect(r[0].reason).toContain("可用：lead, qa-lead");
	});

	test("歧义名 → 拒，文案列出全部歧义候选并提示加 team", () => {
		const r = unknownAgentReasons(roster, [{ label: "chain[1]", agent: "lead" }]);
		expect(r).toHaveLength(1);
		expect(r[0].reason).toContain("歧义");
		expect(r[0].reason).toContain("pi-dev-team/lead");
		expect(r[0].reason).toContain("gstack/lead");
	});

	test("fallbackTeam 生效：槽位不写 team 时用批级 team 解析", () => {
		// 不带 fallback 时 lead 是歧义的；带了 gstack 就该放行
		expect(unknownAgentReasons(roster, [{ label: "tasks[0]", agent: "lead" }])).toHaveLength(1);
		expect(unknownAgentReasons(roster, [{ label: "tasks[0]", agent: "lead" }], "gstack")).toEqual([]);
	});

	test("槽位自带 team 覆盖批级 fallback", () => {
		expect(
			unknownAgentReasons(roster, [{ label: "tasks[0]", agent: "lead", team: "pi-dev-team" }], "gstack"),
		).toEqual([]);
	});

	test("多个坏槽位各报一条（不合并、不吞）", () => {
		const r = unknownAgentReasons(roster, [
			{ label: "tasks[0]", agent: "nope-a", team: "gstack" },
			{ label: "tasks[1]", agent: "nope-b", team: "gstack" },
		]);
		expect(r.map((x) => x.label)).toEqual(["tasks[0]", "tasks[1]"]);
	});

	test("全局候选超过上限时封顶 + 提示 subagent_list；不指定 team 才封顶", () => {
		// 规模贴近本机真实（145 角色），错名放在**字典序靠后**的位置 ——
		// 用靠前的名字（如 reviewer vs worker-*）会被 localeCompare 侥幸排进前 10，
		// 让「相似度排序」这条断言变成假绿（第三轮复检实测过：把整个排序表达式
		// 换成纯 localeCompare，旧版这条仍然绿）。
		const many = [
			...Array.from({ length: 146 }, (_, i) => ({
				name: `aaa-role-${String(i).padStart(3, "0")}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			{ name: "zzz-implementer", team: "big", description: "", source: "user" as const, filePath: "" },
		];
		const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "zzz-implementr" }]);
		expect(r).toHaveLength(1);
		expect(r[0].reason).toContain("subagent_list");
		expect(r[0].reason).toContain("共 147 个");
		// 相似度必须按**角色名部分**算：`zzz-implementer` 字典序在 146 个 aaa-* 之后，
		// 只有真按角色名相似度排序才可能进前 10。
		expect(r[0].reason.split("…")[0]).toContain("zzz-implementer");
	});

	test("错名带 team 前缀时也能按角色名部分匹配", () => {
		const many = [
			...Array.from({ length: 146 }, (_, i) => ({
				name: `aaa-role-${String(i).padStart(3, "0")}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			{ name: "zzz-implementer", team: "big", description: "", source: "user" as const, filePath: "" },
		];
		// 传 `big/zzz-implementr` 时 wanted 含斜杠，取最后一段比较
		const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "other/zzz-implementr" }]);
		expect(r[0].reason.split("…")[0]).toContain("zzz-implementer");
	});

	test("尾斜杠 / 多余尾段 / 空错名都不把候选列表弄废", () => {
		// 模型真实会吐这三种形态。裸 `split("/").pop()` 对尾斜杠返回 "" →
		// 全部候选同档 → 排序退化成纯字典序，正确答案根本不出现。
		const many = [
			...Array.from({ length: 146 }, (_, i) => ({
				name: `aaa-role-${String(i).padStart(3, "0")}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			{ name: "zzz-reviewer", team: "big", description: "", source: "user" as const, filePath: "" },
		];
		// **只看候选区**：reason 开头的错名回显本身就含目标子串（`没有角色 "big/zzz-reviewer/extra"`），
		// 直接 toContain 会假绿 —— 上一轮就是这么被骗过去的。
		// 覆盖四种真实形态：尾斜杠 / team+尾斜杠 / **`agents/<team>/<role>`**（README 与工具
		// schema 都这么写团队位置）/ 多余尾段。
		for (const bad of [
			"zzz-reviewer/",
			"big/zzz-reviewer/",
			"agents/big/zzz-reviewer",
			"big/zzz-reviewer/extra",
		]) {
			const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: bad }]);
			expect(candidatesOf(r[0].reason)).toContain("zzz-reviewer");
		}
	});

	test("多段都是真实角色名时取最长的那个（池裁判不是「第一个命中」）", () => {
		// `agents/big/reviewer` 里 `big` 也可能是某个角色名 —— 只看「第一个命中」
		// 会挑到短的那个，候选排序就跑偏。
		const many = [
			// 10 个 filler 的 key 以 `big` 开头 → 若错名挑成 `big`，它们全是 tier1 且挤满前 10
			...Array.from({ length: 10 }, (_, i) => ({
				name: `filler-${i}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			...Array.from({ length: 130 }, (_, i) => ({
				name: `zzz-role-${String(i).padStart(3, "0")}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			{ name: "big", team: "tiny", description: "", source: "user" as const, filePath: "" },
			{ name: "zzz-reviewer", team: "big", description: "", source: "user" as const, filePath: "" },
		];
		// `big` 在前、`zzz-reviewer` 在后且更长 → 应挑 `zzz-reviewer`。
		// 若只取「第一个命中」（= `big`），filler 全是 tier1 把前 10 挤满，正确答案出不来。
		const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "agents/big/zzz-reviewer" }]);
		expect(candidatesOf(r[0].reason)).toContain("zzz-reviewer");
	});

	test("空错名不崩、候选列表仍然给出（全同档 → 确定性字典序）", () => {
		// 标题里的「空错名」上一轮根本没测：删掉 `if (parts.length === 0) return "";`
		// 仍然 178 全绿，而空串真的会走进去并抛 `want.includes of undefined`。
		const many = [
			...Array.from({ length: 20 }, (_, i) => ({
				name: `role-${String(i).padStart(3, "0")}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
		];
		const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "" }]);
		expect(r).toHaveLength(1);
		expect(candidatesOf(r[0].reason)).toContain("共 20 个");
		// 确定性：同一输入两次调用输出一致
		const again = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "" }]);
		expect(again[0].reason).toBe(r[0].reason);
	});

	test("tier 1（角色名包含）单独生效：只有包含档能把远端名字拉进前 10", () => {
		// 前缀档进不去（`implementer` 不以 `plement` 开头、也不是反向前缀），
		// 只能靠「包含」档。删掉 tier 1 这条就红。
		const many = [
			...Array.from({ length: 146 }, (_, i) => ({
				name: `aaa-role-${String(i).padStart(3, "0")}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			{ name: "zzz-implementer", team: "big", description: "", source: "user" as const, filePath: "" },
		];
		const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "plement" }]);
		expect(r[0].reason.split("…")[0]).toContain("zzz-implementer");
	});

	test("tier 2（完整 key 前缀）：模型把 team 名当角色名写时也能排到前面", () => {
		// 场景：`gstack` 被当角色名传。它的角色名段（designer/investigator/…）都不以
		// `gstack` 开头，只有「完整 key 前缀」这一档能把该团队的角色抬起来。
		const many = [
			...Array.from({ length: 146 }, (_, i) => ({
				name: `aaa-role-${String(i).padStart(3, "0")}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			{ name: "zzz-designer", team: "gstack", description: "", source: "user" as const, filePath: "" },
		];
		const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "gstack" }]);
		// 147 个候选、封顶 10 —— 只有 tier 2 能让 gstack/zzz-designer 进来
		expect(r[0].reason.split("…")[0]).toContain("zzz-designer");
	});

	test("反向包含（want 含 role）：tier1 挤满 10 个时仍能进前 10", () => {
		// 错名 `qa-lead-xyz` 含角色名 `qa`。构造 10 个 **tier1**（完整 key 以错名开头的
		// 团队名）把前 10 位挤满 —— 只有 `want.includes(role)` 让 `qa` 留在 tier0，
		// 否则它掉 tier2 被挤出前 10。上一轮没有这个场景，断言靠 commonPrefix 侥幸通过。
		const many = [
			// 10 个 tier1：key 以 `qa-lead-xyz` 开头（team 名就是它）
			...Array.from({ length: 10 }, (_, i) => ({
				name: `filler-${i}`,
				team: "qa-lead-xyz-team",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			...Array.from({ length: 140 }, (_, i) => ({
				name: `zzz-role-${String(i).padStart(3, "0")}`,
				team: "big",
				description: "",
				source: "user" as const,
				filePath: "",
			})),
			{ name: "qa", team: "squad", description: "", source: "user" as const, filePath: "" },
		];
		const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "qa-lead-xyz" }]);
		// 唯一名现在渲染成裸名（可直接拄），不再写成 squad/qa —— tier0 仍然第一。
		expect(candidatesOf(r[0].reason).startsWith("可用：qa,")).toBe(true);
	});

	describe("候选列表的写法 —— 裸名 vs team/role", () => {
		test("可见池里唯一的角色给裸名", () => {
			// 清一色 team/role 会让模型以为只能那么写（实测它把 ACP 的裸 reviewer 当成本项目角色名，
			// 报 Unknown agent）。候选区必须展示「能直接抄的那份」。
			const pool = [
				{ name: "reviewer", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
				{ name: "verifier", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
			];
			const r = unknownAgentReasons(pool, [{ label: "tasks[0]", agent: "reviewr" }]);
			const cands = candidatesOf(r[0].reason);
			expect(cands).toContain("reviewer");
			expect(cands).not.toContain("pi-dev-team/");
		});

		test("重名的必须带 team 前缀（裸名会判歧义）", () => {
			const pool = [
				{ name: "qa", team: "design-team", description: "", source: "user" as const, filePath: "" },
				{ name: "qa", team: "media-team", description: "", source: "user" as const, filePath: "" },
			];
			const r = unknownAgentReasons(pool, [{ label: "tasks[0]", agent: "qa-lead" }]);
			const cands = candidatesOf(r[0].reason);
			expect(cands).toContain("design-team/qa");
			expect(cands).toContain("media-team/qa");
		});

		test("指定 team 时全给裸名（team 已经消歧义）", () => {
			const pool = [
				{ name: "reviewer", team: "gstack", description: "", source: "user" as const, filePath: "" },
				{ name: "qa", team: "squad", description: "", source: "user" as const, filePath: "" },
			];
			const r = unknownAgentReasons(pool, [{ label: "tasks[0]", agent: "reviewr", team: "gstack" }]);
			const cands = candidatesOf(r[0].reason);
			expect(cands).toContain("reviewer");
			expect(cands).not.toContain("gstack/");
		});
	});

	test("指定 team 时全列不封顶", () => {
		const many = Array.from({ length: 20 }, (_, i) => ({
			name: `role-${i}`,
			team: "big",
			description: "",
			source: "user" as const,
			filePath: "",
		}));
		const r = unknownAgentReasons(many, [{ label: "tasks[0]", agent: "nope", team: "big" }]);
		expect(r[0].reason).not.toContain("subagent_list");
		expect(r[0].reason).toContain("role-19");
	});

	test("名字属于本渠道隐藏的团队 → 说明「存在、只是不可见」，不是索引缺失", () => {
		// 语音端实测：pi-dev-team reviewer 被 channels 滤掉后，预检只说「没有角色」，
		// 模型据此编出「索引里没这个团队」。hidden 参数就是为了把这两件事分开。
		const hidden = [
			{ name: "reviewer", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		];
		const r = unknownAgentReasons(
			roster.filter((a) => a.team !== "pi-dev-team"),
			[{ label: "tasks[0]", agent: "reviewer" }],
			undefined,
			hidden,
		);
		expect(r).toHaveLength(1);
		expect(r[0].reason).toContain("pi-dev-team/reviewer");
		expect(r[0].reason).toContain("不可见");
		expect(r[0].reason).toContain("不是索引缺失");
	});

	test("指定 team 整团被隐藏 → 不能报「该团队没有任何角色」", () => {
		// 语音端传 team: "pi-dev-team" 时 pool 为空，旧文案会让人去怀疑 team 名写错
		// 或目录丢失。团队存在于 hidden 里就必须直说渠道问题。
		const hidden = [
			{ name: "worker", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		];
		const r = unknownAgentReasons([], [{ label: "tasks[0]", agent: "workr", team: "pi-dev-team" }], undefined, hidden);
		expect(r).toHaveLength(1);
		expect(r[0].reason).toContain("pi-dev-team");
		expect(r[0].reason).toContain("不可见");
	});
});

describe("hiddenAgentNote / hiddenTeamsNote —— 「存在但本渠道不可见」的说明", () => {
	const hidden = [
		{ name: "reviewer", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "lead", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "lead", team: "gstack", description: "", source: "user" as const, filePath: "" },
	];

	// 文案里的 origin 来自 currentOrigin()，默认是 terminal
	const SAVED = process.env.PI_TASK_ORIGIN;
	beforeEach(() => {
		process.env.PI_TASK_ORIGIN = "voice";
	});
	afterEach(() => {
		if (SAVED === undefined) delete process.env.PI_TASK_ORIGIN;
		else process.env.PI_TASK_ORIGIN = SAVED;
	});

	test("角色名命中隐藏池 → 给出 team/name 与 origin", () => {
		const n = hiddenAgentNote(hidden, "reviewer", "pi-dev-team");
		expect(n).toContain("pi-dev-team/reviewer");
		expect(n).toContain("voice");
	});

	test("同名跨团命中 → 列全部候选且说明都不可见（只报一个就是骗人）", () => {
		const n = hiddenAgentNote(hidden, "lead");
		expect(n).toContain("pi-dev-team/lead");
		expect(n).toContain("gstack/lead");
		expect(n).toContain("none of them visible");
	});

	test("角色名拼错但整团隐藏 → 说团存在（不能只剩 Unknown agent）", () => {
		const n = hiddenAgentNote(hidden, "reviewr", "gstack");
		expect(n).toContain('Team "gstack"');
		expect(n).toContain("isn't dispatchable");
	});

	test("隐藏池为空 / 无关错名 → 空串（不污染通用文案）", () => {
		expect(hiddenAgentNote([], "nope", "gstack")).toBe("");
		expect(hiddenAgentNote(hidden, "nope")).toBe("");
	});

	test("hiddenTeamsNote：按团分组计数，顶层角色单列，空池返回空串", () => {
		expect(hiddenTeamsNote([])).toBe("");
		const n = hiddenTeamsNote([
			...hidden,
			{ name: "solo", team: "", description: "", source: "user" as const, filePath: "" },
		]);
		expect(n).toContain("pi-dev-team（2 人）");
		expect(n).toContain("gstack（1 人）");
		expect(n).toContain("(顶层角色)（1 人）");
		expect(n).toContain("voice");
	});
});

describe("agentKey —— 台账 / roleModels / feed 共用的规范键", () => {
	test("带 team 的角色是 team/name，不带的是裸名", () => {
		expect(agentKey({ team: "pi-dev-team", name: "reviewer" })).toBe("pi-dev-team/reviewer");
		expect(agentKey({ name: "reviewer" })).toBe("reviewer");
		expect(agentKey({ team: "", name: "reviewer" })).toBe("reviewer");
	});
});
const { isFailedResult, describeErrorReason, decideTimeoutAction, EMPTY_USAGE, failureResult, classifyOutcome } =
	await import("../extensions/subagent/result.ts");

let tmp: string;
let userDir: string;
let projectDir: string;

/** 写一个角色 md。tools 传 undefined 表示不写这个字段。 */
function writeRole(file: string, name: string, description: string, tools?: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const lines = ["---", `name: ${name}`, `description: ${description}`];
	if (tools !== undefined) lines.push(`tools: ${tools}`);
	lines.push("---", "", `# ${name}`, "", "body");
	fs.writeFileSync(file, lines.join("\n"), "utf-8");
}

function writeIndex(dir: string, index: unknown): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify(index), "utf-8");
}

const ORIGIN = process.env.PI_TASK_ORIGIN;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-teams-test-"));
	userDir = path.join(tmp, "user");
	projectDir = path.join(tmp, "project");
	setAgentDir(userDir);
	fs.mkdirSync(path.join(projectDir, ".pi", "agents"), { recursive: true });
	// 大部分用例默认终端渠道；用例自己改这个变量
	process.env.PI_TASK_ORIGIN = "terminal";
	// filterByOrigin 每个团队只 warn 一次，进程内共享；测试里静默掉
	console.warn = () => {};
});

afterEach(() => {
	fs.rmSync(tmp, { recursive: true, force: true });
	if (ORIGIN === undefined) delete process.env.PI_TASK_ORIGIN;
	else process.env.PI_TASK_ORIGIN = ORIGIN;
});

describe("requires — 能力声明（视觉）", () => {
	const write = (file: string, extra: string[], name = "v") => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(
			file,
			["---", `name: ${name}`, "description: d", ...extra, "---", "", "body"].join("\n"),
			"utf-8",
		);
	};

	test("认识的保下来、不认识的攒成 requires-invalid", () => {
		write(path.join(userDir, "agents", "team-a", "v.md"), ["requires: vision, telepathy"]);
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].requires).toEqual(["vision"]);
		expect(agents[0].requiresIssues).toHaveLength(1);
		expect(agents[0].requiresIssues![0].stage).toBe("requires-invalid");
		expect(agents[0].requiresIssues![0].detail).toEqual({ role: "v", value: "telepathy" });
	});

	test("数组写法也认；全不认识时不带 requires、只留 issue", () => {
		write(path.join(userDir, "agents", "x.md"), ["requires: [telepathy, magic]"], "x");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].requires).toBeUndefined();
		expect(agents[0].requiresIssues?.map((i) => i.detail?.value)).toEqual(["telepathy", "magic"]);
	});

	test("非字符串值也报 issue（parseToolList 会静默丢掉它们）", () => {
		write(path.join(userDir, "agents", "y.md"), ["requires: true"], "y");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].requires).toBeUndefined();
		expect(agents[0].requiresIssues?.[0].stage).toBe("requires-invalid");
		expect(agents[0].requiresIssues?.[0].detail).toEqual({ role: "y", value: "true" });
	});

	test("parseRequiresFrontmatter 认五种合法写法（发布门与运行时同源）", () => {
		// 守的是 check-agents 那道门：手写正则会把这几种全判成错（或把 JSON 形态放过去）
		expect(parseRequiresFrontmatter("requires: vision")).toEqual(["vision"]);
		expect(parseRequiresFrontmatter("requires: [vision, telepathy]")).toEqual(["vision", "telepathy"]);
		expect(parseRequiresFrontmatter('requires: "vision"')).toEqual(["vision"]);
		expect(parseRequiresFrontmatter("requires:\n  - vision\n  - telepathy")).toEqual(["vision", "telepathy"]);
		expect(parseRequiresFrontmatter("requires: vision  # 注释")).toEqual(["vision"]);
		// 流式序列 + 行内注释：先剥括号再剥注释会剩下 `vision]`，发布门误杀
		expect(parseRequiresFrontmatter("requires: [vision]  # c")).toEqual(["vision"]);
		// 引号 key 是合法 YAML，运行时认它 —— 门不认就是静默放行
		expect(parseRequiresFrontmatter('"requires": telepathy')).toEqual(["telepathy"]);
		// CRLF 行尾：`.` 不吃 `\r`，块状列表会整段读成空
		expect(parseRequiresFrontmatter("requires:\r\n  - vision\r\n")).toEqual(["vision"]);
		// 块状列表项的行内注释由 clean() 剥，不走 raw 那条捷径
		expect(parseRequiresFrontmatter("requires:\n  - vision  # c")).toEqual(["vision"]);
		expect(parseRequiresFrontmatter("description: x")).toBeUndefined();
	});

	test("不写 requires 时两个字段都不出现（第三方的 md 不该被凭空加字段）", () => {
		writeRole(path.join(userDir, "agents", "solo.md"), "solo", "独立角色");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].requires).toBeUndefined();
		expect(agents[0].requiresIssues).toBeUndefined();
	});
});

describe("discoverAgents — 两层发现与合并", () => {
	test("user 层扫出团队成员，并带上 team 名", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色一");
		writeRole(path.join(userDir, "agents", "team-a", "a2.md"), "a2", "角色二");

		const { agents } = discoverAgents(projectDir, "user");
		expect(agents.map((a) => `${a.team}/${a.name}`).sort()).toEqual(["team-a/a1", "team-a/a2"]);
	});

	test("顶层扁平角色 team 为 undefined", () => {
		writeRole(path.join(userDir, "agents", "solo.md"), "solo", "独立角色");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents).toHaveLength(1);
		expect(agents[0].team).toBeUndefined();
	});

	test("项目层覆盖同名角色（键是 team/name，不是整团）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "user 版");
		writeRole(path.join(userDir, "agents", "team-a", "a2.md"), "a2", "user 版");
		writeRole(path.join(projectDir, ".pi", "agents", "team-a", "a1.md"), "a1", "project 版");

		const { agents } = discoverAgents(projectDir, "both");
		const byKey = Object.fromEntries(agents.map((a) => [`${a.team}/${a.name}`, a]));

		expect(agents).toHaveLength(2);
		expect(byKey["team-a/a1"].description).toBe("project 版");
		expect(byKey["team-a/a1"].source).toBe("project");
		// 没被覆盖的那个仍是 user 版 —— 这条挡的就是「拷 1 个角色以为整团冻住」
		expect(byKey["team-a/a2"].description).toBe("user 版");
		expect(byKey["team-a/a2"].source).toBe("user");
	});

	test("跨团队同名不互相覆盖（keyOf 必须带 team 前缀）", () => {
		// 这条挡的是 M01：keyOf 去掉 team 前缀后，两个团队的 reviewer 会塌成一个
		writeRole(path.join(userDir, "agents", "team-a", "reviewer.md"), "reviewer", "A 的 reviewer");
		writeRole(path.join(userDir, "agents", "team-b", "reviewer.md"), "reviewer", "B 的 reviewer");

		const { agents } = discoverAgents(projectDir, "user");
		const byTeam = Object.fromEntries(agents.map((a) => [a.team, a.description]));
		expect(agents).toHaveLength(2);
		expect(byTeam["team-a"]).toBe("A 的 reviewer");
		expect(byTeam["team-b"]).toBe("B 的 reviewer");
	});

	test("项目层同名角色只覆盖自己团队的那一份", () => {
		// 跨层 + 跨团队同时存在：project 的 team-b/reviewer 不该顶掉 user 的 team-a/reviewer
		writeRole(path.join(userDir, "agents", "team-a", "reviewer.md"), "reviewer", "user A");
		writeRole(path.join(userDir, "agents", "team-b", "reviewer.md"), "reviewer", "user B");
		writeRole(path.join(projectDir, ".pi", "agents", "team-b", "reviewer.md"), "reviewer", "project B");

		const { agents } = discoverAgents(projectDir, "both");
		const byTeam = Object.fromEntries(agents.map((a) => [a.team, a.description]));
		expect(agents).toHaveLength(2);
		expect(byTeam["team-a"]).toBe("user A");
		expect(byTeam["team-b"]).toBe("project B");
	});

	test("scope=user 时不读项目层", () => {
		writeRole(path.join(projectDir, ".pi", "agents", "team-b", "b1.md"), "b1", "只有项目有");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents).toHaveLength(0);
	});

	test("scope=project 时 user 层一个都不留", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "只有 user 有");
		const { agents } = discoverAgents(projectDir, "project");
		expect(agents).toHaveLength(0);
	});

	test("不是团队的子目录不下潜（references/ 之类）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "真角色");
		writeRole(path.join(userDir, "agents", "team-a", "references", "deep.md"), "deep", "不该被扫到");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents.map((a) => a.name)).toEqual(["a1"]);
	});

	test("缺 name 或 description 的文件直接跳过，不影响同目录其他角色", () => {
		writeRole(path.join(userDir, "agents", "team-a", "ok.md"), "ok", "正常");
		fs.writeFileSync(
			path.join(userDir, "agents", "team-a", "bad.md"),
			"---\nname: bad\n---\nbody",
			"utf-8",
		);
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents.map((a) => a.name)).toEqual(["ok"]);
	});
});

describe("roleTools 白名单生效", () => {
	test("索引里的 roleTools 覆盖 md 里的 tools", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色", "read,bash");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
			roleTools: { "team-a/a1": "read, grep" },
		});

		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].tools).toEqual(["read", "grep"]);
	});

	test("索引没写时退回 md 里的 tools", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色", "read,bash");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
		});

		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].tools).toEqual(["read", "bash"]);
	});

	test("两处都没有时 tools 为 undefined（走默认安全集）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].tools).toBeUndefined();
	});

	// 空值语义与直觉相反：`""` / `[]` 不是「清空白名单」，而是「没配置」→ 继承全部工具 + MCP。
	// 静默放宽权限是最坏的一种安静，所以运行时留痕（机制日志），发布门直接报错。
	test("空字符串 → 回退到继承（并写一条 roleTools-empty 机制日志）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色", "read");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
			roleTools: { "team-a/a1": "" },
		});
		const { agents } = discoverAgents(projectDir, "user");
		// 关键断言：绝不会变成「有白名单」的假象，也不会变成零工具
		expect(agents[0].tools).toBeUndefined();
		// 「变响」这件事本身也要断：没有这条，把留痕整块删掉测试照样全绿
		const log = fs.readFileSync(path.join(userDir, "subagent-runs", "_errors.log"), "utf-8");
		expect(log).toContain("roleTools-empty");
		expect(log).toContain("team-a/a1");
	});

	test("空数组 / null / 空白项 同样回退（别指望 [] 能清空，也别让 null 抛）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色", "read");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
			roleTools: { "team-a/a1": [] },
		});
		expect(discoverAgents(projectDir, "user").agents[0].tools).toBeUndefined();

		// null 曾经会直接 `null.split` 抛掉整个发现流程（扩展注册失败）
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
			roleTools: { "team-a/a1": null as unknown as string },
		});
		expect(discoverAgents(projectDir, "user").agents[0].tools).toBeUndefined();

		// 归一后为空：只写了一堆空白
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
			roleTools: { "team-a/a1": [" ", ""] },
		});
		expect(discoverAgents(projectDir, "user").agents[0].tools).toBeUndefined();
	});

	test("tools 逗号后有空格时逐项 trim（M08）", () => {
		// --tools 是逗号拼接，条目带空格会被切错成不存在的工具名
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色", "read, bash , grep");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].tools).toEqual(["read", "bash", "grep"]);
	});

	test("tools 数组写法也能读", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色", "[read, grep]");
		const { agents } = discoverAgents(projectDir, "user");
		expect(agents[0].tools).toEqual(["read", "grep"]);
	});
});

describe("mergeTeamMeta — channels 不被空值覆盖", () => {
	test("项目层给空数组时保留 user 层的 channels", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
		});
		writeIndex(path.join(projectDir, ".pi", "agents"), {
			version: 1,
			teams: { "team-a": { title: "A 覆盖标题", channels: [] } },
		});

		const { index } = discoverAgents(projectDir, "both");
		expect(index?.teams?.["team-a"].channels).toEqual(["terminal"]);
		// 其他字段照常被覆盖 —— 只保护 channels，不是整条不覆盖
		expect(index?.teams?.["team-a"].title).toBe("A 覆盖标题");
	});

	test("索引存在但没写 roleTools 时给空对象（applyRoleTools 靠它判断「有没有配」）", () => {
		writeIndex(path.join(userDir, "agents"), { version: 1, teams: {} });
		const { index } = discoverAgents(projectDir, "user");
		expect(index?.roleTools).toEqual({});
	});

	test("两层都没有索引时 index 为 null（不是空壳）", () => {
		const { index } = discoverAgents(projectDir, "user");
		expect(index).toBeNull();
	});

	test("同一个 roleTools 键两层都配时项目层赢（M03）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色", "read");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: {},
			roleTools: { "team-a/a1": "read, grep" },
		});
		writeIndex(path.join(projectDir, ".pi", "agents"), {
			version: 1,
			teams: {},
			roleTools: { "team-a/a1": "bash" },
		});

		const { index } = discoverAgents(projectDir, "both");
		expect(index?.roleTools?.["team-a/a1"]).toBe("bash");
	});

	test("两层的 roleTools 都保留", () => {
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: {},
			roleTools: { "team-a/a1": "read" },
		});
		writeIndex(path.join(projectDir, ".pi", "agents"), {
			version: 1,
			teams: {},
			roleTools: { "team-b/b1": "bash" },
		});

		const { index } = discoverAgents(projectDir, "both");
		expect(Object.keys(index?.roleTools ?? {}).sort()).toEqual(["team-a/a1", "team-b/b1"]);
	});
});

describe("filterByOrigin — 渠道可见性", () => {
	test("channels 声明 terminal 的团队在 voice 下消失", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
		});
		process.env.PI_TASK_ORIGIN = "voice";

		const { agents } = discoverAgents(projectDir, "user");
		expect(agents).toHaveLength(0);
	});

	test("channels 写明 voice 的团队在 voice 下可见", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["voice"] } },
		});
		process.env.PI_TASK_ORIGIN = "voice";

		const { agents } = discoverAgents(projectDir, "user");
		expect(agents).toHaveLength(1);
	});

	test("未声明 channels 的团队 fail-open（哪个渠道都能看见）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		writeIndex(path.join(userDir, "agents"), { version: 1, teams: { "team-a": { title: "A" } } });
		process.env.PI_TASK_ORIGIN = "voice";

		const { agents } = discoverAgents(projectDir, "user");
		expect(agents).toHaveLength(1);
	});

	test("ignoreOrigin=true 时不按渠道过滤（续跑场景）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
		});
		process.env.PI_TASK_ORIGIN = "voice";

		const { agents } = discoverAgents(projectDir, "user", { ignoreOrigin: true });
		expect(agents).toHaveLength(1);
	});

	test("被渠道隐藏的角色进 hiddenByOrigin —— 报错才有依据说「存在但不可见」", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
		});
		process.env.PI_TASK_ORIGIN = "voice";

		const { agents, hiddenByOrigin } = discoverAgents(projectDir, "user");
		expect(agents).toHaveLength(0);
		expect(hiddenByOrigin.map((a) => `${a.team}/${a.name}`)).toEqual(["team-a/a1"]);
	});

	test("ignoreOrigin 时 hiddenByOrigin 为空（续跑不按渠道过滤，也不该说「隐藏」）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		writeIndex(path.join(userDir, "agents"), {
			version: 1,
			teams: { "team-a": { title: "A", channels: ["terminal"] } },
		});
		process.env.PI_TASK_ORIGIN = "voice";

		const { agents, hiddenByOrigin } = discoverAgents(projectDir, "user", { ignoreOrigin: true });
		expect(agents).toHaveLength(1);
		expect(hiddenByOrigin).toEqual([]);
	});
});

describe("loadAgentIndex — 坏索引不能拖垮发现流程", () => {
	test("文件不存在返回 null", () => {
		expect(loadAgentIndex(path.join(tmp, "nope"))).toBeNull();
	});

	test("JSON 解析失败返回 null", () => {
		const dir = path.join(tmp, "broken");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "index.json"), "{not json", "utf-8");
		expect(loadAgentIndex(dir)).toBeNull();
	});

	test("坏索引下团队照常被发现（只是没有元数据）", () => {
		writeRole(path.join(userDir, "agents", "team-a", "a1.md"), "a1", "角色");
		fs.writeFileSync(path.join(userDir, "agents", "index.json"), "{not json", "utf-8");

		const { agents, index } = discoverAgents(projectDir, "user");
		expect(index).toBeNull();
		expect(agents).toHaveLength(1);
	});
});

describe("resolveAgent — 名字容错", () => {
	// 对应 2026-10-25 台账：9 次派活因「把 team 拼进名字」整个失败
	const roster = [
		{ name: "lead", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "reviewer", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "lead", team: "gstack", description: "", source: "user" as const, filePath: "" },
		{ name: "qa-lead", team: "gstack", description: "", source: "user" as const, filePath: "" },
	];

	test("精确名命中", () => {
		expect(resolveAgent(roster, "lead", "gstack").agent?.team).toBe("gstack");
	});

	test("不带 team 且同名跨团队 → ambiguous，不猜", () => {
		const r = resolveAgent(roster, "lead");
		expect(r.agent).toBeUndefined();
		expect(r.ambiguous).toHaveLength(2);
	});

	test("team/role 形式能拆开", () => {
		expect(resolveAgent(roster, "pi-dev-team/reviewer").agent?.name).toBe("reviewer");
	});

	test("team-role 形式按最长团队名匹配", () => {
		// gstack-qa-lead 应该落到 gstack/qa-lead，不是 gstack/lead 之外的东西
		expect(resolveAgent(roster, "gstack-qa-lead").agent?.name).toBe("qa-lead");
	});

	test("前缀匹配不回退：gstack-qa-reviewer 不该派给别的角色", () => {
		// gstack-qa 不是团队；回退到 gstack 会得到 name=qa-reviewer（不存在）→ 落到空
		const r = resolveAgent(roster, "gstack-qa-reviewer");
		expect(r.agent).toBeUndefined();
		expect(r.ambiguous).toBeUndefined();
	});

	test("长团队名匹配但角色不存在时，不回退到短团队名（M09）", () => {
		// 注释里的原话场景：gstack-qa-reviewer 意图是 gstack-qa/reviewer。
		// `gstack/qa-lead` 是诱饵：只有「回退到短团队名」的实现才会选中它。
		const withNested = [
			{ name: "reviewer", team: "gstack-qa", description: "", source: "user" as const, filePath: "" },
			{ name: "qa-lead", team: "gstack", description: "诱饵", source: "user" as const, filePath: "" },
		];
		// gstack-qa/lead 不存在 → 必须返回空。落到 gstack/qa-lead 就是静默派错团队
		const r = resolveAgent(withNested, "gstack-qa-lead");
		expect(r.agent).toBeUndefined();

		// 长名真能命中时照常命中
		expect(resolveAgent(withNested, "gstack-qa-reviewer").agent?.team).toBe("gstack-qa");
	});

	test("完全不认识的名字返回空对象", () => {
		expect(resolveAgent(roster, "nobody")).toEqual({});
	});
});


/**
 * 4.1 的子进程白名单 —— 方案 4.0「第二组」。
 * 这块失效最隐蔽：限制写了、恒真、没人发现。所以每条都要能被一个反例推翻。
 */
describe("resolveChildTools — 子进程白名单", () => {
	test("没配白名单 → null（不传 --tools，继承 pi 的 defaultTools + MCP）", () => {
		expect(resolveChildTools(undefined, 0, 2)).toBeNull();
		expect(resolveChildTools([], 0, 2)).toBeNull();
	});

	test("配了就用配的，不掺默认集", () => {
		expect(resolveChildTools(["read", "mcp__tavily"], 0, 2)).toEqual(["read", "mcp__tavily"]);
	});

	test("没到顶时保留 subagent*（队长要能派成员）", () => {
		expect(resolveChildTools(["read", "subagent", "subagent_collect"], 0, 2)).toContain("subagent");
	});

	test("到顶时摘掉 subagent*，其它工具保留", () => {
		expect(resolveChildTools(["read", "subagent", "subagent_continue", "bash"], 1, 2)).toEqual([
			"read",
			"bash",
		]);
	});

	test("到顶 + 只配了 subagent* → 退回继承，不给空 allowlist", () => {
		expect(resolveChildTools(["subagent", "subagent_continue"], 1, 2)).toBeNull();
	});

	test("maxDepth=1 时第一层就到顶（禁嵌套）", () => {
		expect(resolveChildTools(["read", "subagent"], 0, 1)).toEqual(["read"]);
	});

	test("逗号后带空格 / 空条目会被清掉", () => {
		expect(resolveChildTools([" read ", "", "  ", "bash "], 0, 2)).toEqual(["read", "bash"]);
	});
});

describe("childExcludeTools — 继承时的递归边界", () => {
	test("没到顶不排除（队长要能派活）", () => {
		expect(childExcludeTools(0, 2)).toBeNull();
	});

	test("到顶时排除 subagent 一族", () => {
		expect(childExcludeTools(1, 2)).toBe("subagent,subagent_*");
	});

	test("maxDepth=1 时第一层就排除", () => {
		expect(childExcludeTools(0, 1)).toBe("subagent,subagent_*");
	});

	// 只读派活：write / edit 必须被摘，bash 必须留着（reviewer / verifier 靠它 git diff、跑测试）
	test("readOnly 摘 write/edit，不摘 bash", () => {
		const excludes = childExcludeTools(0, 2, true)!;
		expect(excludes.split(",")).toEqual(["write", "edit"]);
		expect(excludes).not.toContain("bash");
	});

	test("readOnly 与到顶叠加，两组都排", () => {
		expect(childExcludeTools(1, 2, true)).toBe("subagent,subagent_*,write,edit");
	});

	test("readOnly=false 时与旧行为逐字一致", () => {
		expect(childExcludeTools(0, 2, false)).toBe(childExcludeTools(0, 2));
	});
});

describe("ChildSlots — 每进程宽度闸", () => {
	test("acquire 到上限后返回 false，且计数不再增长", () => {
		const s = new ChildSlots(2);
		expect(s.acquire()).toBe(true);
		expect(s.acquire()).toBe(true);
		expect(s.acquire()).toBe(false);
		expect(s.size).toBe(2);
	});

	test("release 后槽位回来（连续派活不会永久卡住）", () => {
		const s = new ChildSlots(1);
		expect(s.acquire()).toBe(true);
		expect(s.acquire()).toBe(false);
		s.release();
		expect(s.acquire()).toBe(true);
	});

	test("多轮 acquire/release 不漂移", () => {
		const s = new ChildSlots(3);
		for (let i = 0; i < 50; i++) {
			s.acquire();
			s.release();
		}
		expect(s.size).toBe(0);
	});

	test("多余的 release 不会把计数压成负数", () => {
		const s = new ChildSlots(1);
		s.release();
		s.release();
		expect(s.size).toBe(0);
		expect(s.acquire()).toBe(true);
	});
});

describe("childEnv — 子进程环境", () => {
	test("depth 逐层 +1", () => {
		expect(childEnv(0, {}).PI_SUBAGENT_DEPTH).toBe("1");
		expect(childEnv(1, {}).PI_SUBAGENT_DEPTH).toBe("2");
	});

	test("PI_CHANNEL 永远封成 terminal（不继承父进程的 voice/feishu）", () => {
		expect(childEnv(0, { PI_CHANNEL: "voice" }).PI_CHANNEL).toBe("terminal");
	});

	test("mobile 父进程派出的子 agent 也必须带 PI_TOOL_GUARD", () => {
		const env = childEnv(0, { PI_CHANNEL: "mobile" });
		expect(env.PI_CHANNEL).toBe("terminal");
		expect(env.PI_TOOL_GUARD).toBe("1");
	});

	test("PI_TASK_ORIGIN 也封成 terminal（否则子 agent 的团队集合与它的 CHANNEL 矛盾）", () => {
		expect(childEnv(0, { PI_TASK_ORIGIN: "voice" }).PI_TASK_ORIGIN).toBe("terminal");
	});

	test("其余环境变量照常继承", () => {
		expect(childEnv(0, { PI_CODING_AGENT_DIR: "/x" }).PI_CODING_AGENT_DIR).toBe("/x");
	});

	// 只读要沿子树传：子 agent 自己也能派孙子，孙子的 spawn 只看当次参数，
	// 不传下去 = 一句「worker，去改」就把只读绕了。
	test("readOnly 时带上 PI_SUBAGENT_READONLY=1", () => {
		expect(childEnv(0, {}, true).PI_SUBAGENT_READONLY).toBe("1");
	});

	test("不是只读时这个 key 根本不在（别传字面量 \"undefined\"）", () => {
		expect("PI_SUBAGENT_READONLY" in childEnv(0, {})).toBe(false);
		// 父进程残留的同名变量也不许透出来
		expect("PI_SUBAGENT_READONLY" in childEnv(0, { PI_SUBAGENT_READONLY: "1" })).toBe(false);
	});
});

describe("resolvePiInvocation — 用哪个可执行文件拉子进程", () => {
	const SCRIPT = "/opt/x/pi/dist/bundle/cli.js";
	const NODE_OLD = "/opt/node/26.3.0/bin/node";
	const NODE_NEW = "/opt/node/26.13.0/bin/node";
	const args = ["--mode", "json", "-p", "Task: hi"];

	test("脚本与解释器都在 → 解释器 + 脚本 + 参数", () => {
		expect(
			resolvePiInvocation({ currentScript: SCRIPT, execPath: NODE_NEW, exists: () => true, args }),
		).toEqual({ command: NODE_NEW, args: [SCRIPT, ...args] });
	});

	// 2026-11-08 实测：Homebrew 把 node 从 26.3.0 升到 26.13.0_2，旧目录被删，
	// 而活着的 pi 进程 execPath 仍指向旧路径 —— 旧版只验 currentScript，拼出
	// `spawn <已删除的解释器> ENOENT`，所有从那个进程派出的子 agent 全挂。
	test("解释器已被删（脚本还在）→ 退回 PATH 里的 pi，不拼死路径", () => {
		const r = resolvePiInvocation({
			currentScript: SCRIPT,
			execPath: NODE_OLD,
			exists: (p) => p === SCRIPT,
			args,
		});
		expect(r.command).toBe("pi");
		expect(r.args).toEqual(args);
		expect(r.args).not.toContain(NODE_OLD);
	});

	test("脚本也没了 → 退回 pi（不拿不存在的脚本去拼）", () => {
		const r = resolvePiInvocation({ currentScript: SCRIPT, execPath: NODE_NEW, exists: () => false, args });
		expect(r.command).toBe("pi");
		expect(r.args).toEqual(args);
	});

	test("bun 单文件可执行（argv[1] 是虚拟路径）→ 不拼脚本", () => {
		const r = resolvePiInvocation({
			currentScript: "/$bunfs/root/pi",
			execPath: NODE_NEW,
			exists: () => true,
			args,
		});
		expect(r).toEqual({ command: "pi", args });
	});

	// 复检实测（2026-11-09）：删掉 `currentScript &&` 守卫后 192 条全绿 ——
	// 五条分支里唯一没有任何断言的一条。而真实实现里 `fs.existsSync(undefined)`
	// 会抛 ERR_INVALID_ARG_TYPE，node -e / REPL 场景下直接崩。
	test("argv[1] 不存在（node -e / REPL）→ 不能拿 undefined 去 exists()", () => {
		const seen: (string | undefined)[] = [];
		const r = resolvePiInvocation({
			currentScript: undefined,
			execPath: NODE_NEW,
			exists: (p) => {
				seen.push(p);
				return true;
			},
			args,
		});
		expect(r).toEqual({ command: "pi", args });
		expect(seen).not.toContain(undefined);
	});

	test("解释器活着但不是 node/bun（pi 自己的可执行）→ 直接调它，不带脚本", () => {
		const PI_BIN = "/usr/local/bin/pi";
		const r = resolvePiInvocation({
			currentScript: SCRIPT,
			execPath: PI_BIN,
			exists: (p) => p === PI_BIN, // 脚本不在，但解释器在
			args,
		});
		expect(r).toEqual({ command: PI_BIN, args });
	});

	test("参数原样透传，一条都不能丢（丢 Task: 子进程就什么都不干）", () => {
		const r = resolvePiInvocation({ currentScript: SCRIPT, execPath: NODE_OLD, exists: () => false, args });
		expect(r.args).toEqual(args);
		expect(r.args[r.args.length - 1]).toStartWith("Task: ");
	});
});

describe("parseToolsFrontmatter — 发布门的 md 侧解析", () => {
	// 闸只认一种写法时，下一个人照 YAML 习惯写 `[a, b]` 或块状列表就会被判成
	// 「两处不一致」—— 假阳逼着人改本来正确的文件，比漏报更伤人。
	test("逗号串（最常见）", () => {
		expect(parseToolsFrontmatter("name: x\ntools: read, grep, bash\nmaxTurns: 80")).toEqual(["read", "grep", "bash"]);
	});

	test("流式序列 [a, b]（运行时也接受）", () => {
		expect(parseToolsFrontmatter("tools: [read, grep]")).toEqual(["read", "grep"]);
	});

	test("块状列表（运行时也接受；`\\s*` 会在这里吃掉换行，把 `- read` 当成值）", () => {
		expect(parseToolsFrontmatter("tools:\n  - read\n  - grep\n")).toEqual(["read", "grep"]);
	});

	test("没写 tools: → undefined（不是空数组：两者语义不同）", () => {
		expect(parseToolsFrontmatter("name: x")).toBeUndefined();
	});

	test("引号与空白被清掉", () => {
		expect(parseToolsFrontmatter('tools: ["read", \'grep\']')).toEqual(["read", "grep"]);
	});
});

describe("envReadOnly — 环境变量的只读标记", () => {
	// 只认 "1" 的后果是**静默放宽**：人手工 export 时写 `true`，子 agent 就拿回 write/edit。
	test("1 / true / yes / on 都算（大小写与空白无关）", () => {
		for (const v of ["1", "true", "TRUE", " True ", "yes", "on"]) expect(envReadOnly(v)).toBe(true);
	});

	test("0 / 空 / 未设 / 其他值都不算", () => {
		for (const v of ["0", "", "  ", "false", "2", undefined]) expect(envReadOnly(v)).toBe(false);
	});
});

describe("validModelSpec — 按次指定的模型值", () => {
	test("正常值原样返回（含 provider/model 与 :thinking 后缀）", () => {
		expect(validModelSpec("provider/group/flash-all")).toBe("provider/group/flash-all");
		expect(validModelSpec("  provider/cn:step-5-preview  ")).toBe("provider/cn:step-5-preview");
	});

	// 空串会让 buildChildArgs 的 `if (model)` 静默跳过 → 子进程回落到 pi 的
	// settings 默认模型（不是派活方的）—— 静默换档比报错难查。
	test("空串 / 纯空白 / 未传 → undefined（交给角色或派活方）", () => {
		expect(validModelSpec("")).toBeUndefined();
		expect(validModelSpec("   ")).toBeUndefined();
		expect(validModelSpec(undefined)).toBeUndefined();
	});

	test("带空格或奇怪字符的值不当模型传（免得变成额外 argv）", () => {
		expect(validModelSpec("--foo bar")).toBeUndefined();
		expect(validModelSpec("a b")).toBeUndefined();
		expect(validModelSpec("x;rm -rf /")).toBeUndefined();
	});
});

describe("shouldRegisterTools — 渠道闸", () => {
	test("本通道没有可见角色 → 不注册", () => {
		expect(shouldRegisterTools(0)).toBe(false);
	});

	test("有角色就注册（不按 origin 判断，voice 端有自己那 12 个团）", () => {
		expect(shouldRegisterTools(1)).toBe(true);
		expect(shouldRegisterTools(137)).toBe(true);
	});
});

describe("structural — 闸的释放位置", () => {
	const src = fs.readFileSync(path.join(import.meta.dir, "../extensions/subagent/index.ts"), "utf8");

	test("release 必须在 finally 里（exit/kill/超时/abort 四条路径共用出口）", () => {
		const finallyIdx = src.indexOf("} finally {");
		const releaseIdx = src.indexOf("childSlots.release(slotKind)");
		expect(finallyIdx).toBeGreaterThan(-1);
		expect(releaseIdx).toBeGreaterThan(finallyIdx);
		// 紧跟 finally 开头，别散落在别处。窗口放宽过一次：溢出槽归还需要
		// 先判 `usedOverflow` 再决定减哪一个（常驻槽 vs 溢出槽），分支变长了 ——
		// 判据是「仍在 finally 块内且靠前」，不是「正好几行」。
		expect(releaseIdx - finallyIdx).toBeLessThan(1500);
		// 溢出槽必须与常驻槽互斥（溢出那次 acquire 没成功，release 会多减）
		expect(src).toContain("if (usedOverflow) {");
	});

	test("acquire 必须在 try 之前（失败早退不占槽）", () => {
		// 之前这里取的是 `} finally {` 的位置，变量名叫 tryIdx 但拿的是 finally ——
		// 那条断言从写下的那天起就不可能失败（finally 永远在 try 之后）。
		const acquireIdx = src.indexOf("childSlots.acquire(slotKind)");
		expect(acquireIdx).toBeGreaterThan(-1);
		// 从 acquire 往后找**同一个函数里**的 try —— 文件里还有别处的 try
		const after = src.slice(acquireIdx);
		const tryRel = after.search(/\n\t+try \{/);
		const finallyRel = after.search(/\n\t+\} finally \{/);
		expect(tryRel).toBeGreaterThan(0); // acquire 后面有 try（说明 acquire 在 try 之前）
		expect(finallyRel).toBeGreaterThan(tryRel); // 且 finally 在 try 之后（方向校验）
	});
});

/**
 * 三层合并的顺序 —— 包内（最低）→ user → project（最高）。
 * 包内层默认在测试里关着（会命中真实仓库），这里显式造一个假包根。
 */
describe("discoverAgents — 包内层与三层顺序", () => {
	test("包内角色在，且 source 标为 package", () => {
		const pkg = path.join(tmp, "pkg");
		writeRole(path.join(pkg, "agents/t1/only-in-pkg.md"), "only-in-pkg", "包内角色", "read");
		setAgentDir(path.join(tmp, "user-empty"));
		fs.mkdirSync(path.join(tmp, "user-empty/agents"), { recursive: true });

		const r = discoverAgents(tmp, "user", { packageRoot: pkg });
		const hit = r.agents.find((a) => a.name === "only-in-pkg");
		expect(hit?.source).toBe("package");
	});

	test("user 层同名角色覆盖包内那个", () => {
		const pkg = path.join(tmp, "pkg");
		writeRole(path.join(pkg, "agents/t1/dup.md"), "dup", "包内版本", "read");
		writeRole(path.join(userDir, "agents/t1/dup.md"), "dup", "用户版本", "read");

		const r = discoverAgents(tmp, "user", { packageRoot: pkg });
		const hits = r.agents.filter((a) => a.name === "dup");
		expect(hits).toHaveLength(1);
		expect(hits[0].description).toBe("用户版本");
		expect(hits[0].source).toBe("user");
	});

	test("包内 index 的 roleTools 被 user 层覆盖", () => {
		const pkg = path.join(tmp, "pkg");
		writeRole(path.join(pkg, "agents/t1/r1.md"), "r1", "角色", undefined);
		fs.writeFileSync(
			path.join(pkg, "agents/index.json"),
			JSON.stringify({ version: 1, teams: {}, loose: {}, roleTools: { "t1/r1": "read" } }),
		);
		fs.mkdirSync(path.join(userDir, "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(userDir, "agents/index.json"),
			JSON.stringify({ version: 1, teams: {}, loose: {}, roleTools: { "t1/r1": "read,bash" } }),
		);

		const r = discoverAgents(tmp, "user", { packageRoot: pkg });
		expect(r.agents.find((a) => a.name === "r1")?.tools).toEqual(["read", "bash"]);
	});
});

describe("truncateDetailArg — 日志字段截断", () => {
	test("超长值被截断并标注原长度", () => {
		const long = "x".repeat(5000);
		const out = truncateDetailArg(long);
		expect(out.length).toBeLessThan(230);
		expect(out).toContain("(5000B)");
	});

	test("短值原样返回（不含长度标注）", () => {
		expect(truncateDetailArg("--mode")).toBe("--mode");
		expect(truncateDetailArg("x".repeat(200))).toBe("x".repeat(200));
	});

	test("正好超一位就截", () => {
		const out = truncateDetailArg("y".repeat(201));
		expect(out).toContain("(201B)");
		expect(out.startsWith("y".repeat(200))).toBe(true);
	});
});

/**
 * 索引拆两个文件后的合并语义：`index.json` 进包（只含包里真有的团队），
 * `index.local.json` 装本机私货、files 白名单不含它。
 * 三个用例覆盖「只有公共」「只有本地」「同键冲突」。
 */
describe("loadAgentIndex — 公共索引 + 本地索引", () => {
	const mkIdx = (dir: string, name: string, body: object) => {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, name), JSON.stringify(body));
	};

	test("只有 index.json → 读它", () => {
		const dir = path.join(tmp, "only-main");
		mkIdx(dir, "index.json", { version: 1, teams: { a: { title: "公共" } }, roleTools: { "a/x": "read" } });
		const idx = loadAgentIndex(dir);
		expect(idx?.teams?.a?.title).toBe("公共");
		expect(idx?.roleTools?.["a/x"]).toBe("read");
	});

	test("只有 index.local.json → 也读（别人 clone 下来只有公共那份）", () => {
		const dir = path.join(tmp, "only-local");
		mkIdx(dir, "index.local.json", { version: 1, teams: { b: { title: "本地" } } });
		expect(loadAgentIndex(dir)?.teams?.b?.title).toBe("本地");
	});

	test("两个都有 → 合并，local 覆盖同名键", () => {
		const dir = path.join(tmp, "both");
		mkIdx(dir, "index.json", {
			version: 1,
			teams: { a: { title: "公共A" }, c: { title: "公共C" } },
			roleTools: { "a/x": "read", "c/z": "read" },
		});
		mkIdx(dir, "index.local.json", {
			version: 1,
			teams: { a: { title: "本地A" }, b: { title: "本地B" } },
			roleTools: { "a/x": "read,bash" },
		});
		const idx = loadAgentIndex(dir);
		expect(idx?.teams?.a?.title).toBe("本地A"); // local 覆盖
		expect(idx?.teams?.c?.title).toBe("公共C"); // 保留
		expect(idx?.teams?.b?.title).toBe("本地B"); // 新增
		expect(idx?.roleTools?.["a/x"]).toBe("read,bash"); // local 覆盖
		expect(idx?.roleTools?.["c/z"]).toBe("read"); // 保留
	});

	test("roleModels / modelBaseline 与 roleTools 同口径合并（同样的坑：漏字段 = 配了完全不生效）", () => {
		const dir = path.join(tmp, "models-merge");
		mkIdx(dir, "index.json", {
			version: 1,
			roleModels: { "a/x": { tier: "light" } },
			modelBaseline: { "p/shared": "low" },
		});
		mkIdx(dir, "index.local.json", {
			version: 1,
			roleModels: { "a/x": { tier: "deep" }, "a/y": { level: "max" } },
			modelBaseline: { "p/shared": "high", "p/local": "medium" },
		});
		const idx = loadAgentIndex(dir);
		expect(idx?.roleModels?.["a/x"]).toEqual({ tier: "deep" }); // local 覆盖
		expect(idx?.roleModels?.["a/y"]).toEqual({ level: "max" }); // 新增
		expect(idx?.modelBaseline?.["p/shared"]).toBe("high"); // local 覆盖
		expect(idx?.modelBaseline?.["p/local"]).toBe("medium"); // 新增
	});

	test("两个都没有 → null", () => {
		expect(loadAgentIndex(path.join(tmp, "none"))).toBeNull();
	});
});

/**
 * 判定核心。规则比看上去绕，而且错了会让「给了答案却说失败」——
 * 这条以前只能靠真派活验，2026-10-23 就踩过一次。
 */
describe("isFailedResult — 成功/失败判定", () => {
	const msg = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as any;
	const base = { exitCode: 0, stopReason: "end", timedOut: false, messages: [] as any[] };

	test("exitCode -1 是占位结果，不算失败", () => {
		expect(isFailedResult({ ...base, exitCode: -1 })).toBe(false);
	});

	test("正常结束不算失败", () => {
		expect(isFailedResult(base)).toBe(false);
	});

	test("非零退出算失败", () => {
		expect(isFailedResult({ ...base, exitCode: 1 })).toBe(true);
	});

	test("stopReason error / aborted 都算失败", () => {
		expect(isFailedResult({ ...base, stopReason: "error" })).toBe(true);
		expect(isFailedResult({ ...base, stopReason: "aborted" })).toBe(true);
	});

	test("撞墙钟但有输出 → 算完成（宽限期救回的那种）", () => {
		expect(
			isFailedResult({ ...base, exitCode: 1, stopReason: "timeout", timedOut: true, messages: [msg("WRAPPED-UP")] }),
		).toBe(false);
	});

	test("撞墙钟且没有任何输出 → 算失败", () => {
		expect(isFailedResult({ ...base, exitCode: 1, stopReason: "timeout", timedOut: true })).toBe(true);
	});

	test("只有空白的输出当没有结论", () => {
		expect(
			isFailedResult({ ...base, exitCode: 1, stopReason: "timeout", timedOut: true, messages: [msg("   \n ")] }),
		).toBe(true);
	});
});

describe("describeErrorReason — 失败原因的人话化", () => {
	test("abort 家族全覆盖 —— 文案都是 pi 宿主 dist 与真实台账里抽的", () => {
		// 六个变体对应六个真实来源：APIUserAbortError（带句号）、undici AbortError、
		// DOMException、RetrySleepAbortError、pi 自己 throw 的、实测台账里的重试中止。
		for (const raw of [
			"This operation was aborted",
			"Operation aborted",
			"Request was aborted",
			"Request aborted",
			"Request was aborted.", // APIUserAbortError 默认值，带句号
			"The operation was aborted", // undici AbortError 默认值
			"The operation was aborted.", // DOMException
			"Aborted", // RetrySleepAbortError
			"Request aborted by user",
			"Request aborted by client",
			"Aborted after 1 retry attempt",
			"Aborted after 3 retry attempts",
		]) {
			expect(describeErrorReason(raw), raw).toBe("已中断");
		}
	});

	test("真原因原样透传 —— 这才是要知道的字", () => {
		// 2026-11-08 实测到的三个：provider 切换阻塞、模型不存在、连接断
		for (const raw of [
			"Request timed out.",
			'404: provider knows no model "group/opus-all"',
			"Connection error.",
		]) {
			expect(describeErrorReason(raw), raw).toBe(raw);
		}
	});

	test("只改整句，不误伤包含 abort 字样的真原因", () => {
		// 正则锚了整句，不是 includes —— 否则这两条真原因会被吞成「已中断」
		expect(describeErrorReason("tool aborted by peer")).toBe("tool aborted by peer");
		expect(describeErrorReason("Operation aborted unexpectedly mid-stream")).toBe(
			"Operation aborted unexpectedly mid-stream",
		);
	});

	test("非字符串不抛 —— 台账是外部可写的磁盘 JSON", () => {
		// readStoredOutput 只校验 sessionId；手改 / 旧版本写坏的 .out.json 里
		// errorMessage 可能是任何 JSON 值。旧版 `message?.trim` 会直接抛，
		// 而调用方在 subagent_collect 里 —— 一个坏文件能让整个 collect 挂掉。
		for (const bad of [404, null, undefined, {}, [], true, { message: "x" }]) {
			expect(() => describeErrorReason(bad as never), JSON.stringify(bad)).not.toThrow();
			expect(describeErrorReason(bad as never)).toBeUndefined();
		}
	});

	test("空 / 纯空白 → undefined（不占一行）", () => {
		expect(describeErrorReason(undefined)).toBeUndefined();
		expect(describeErrorReason("")).toBeUndefined();
		expect(describeErrorReason("  \n\t ")).toBeUndefined();
	});

	test("前后空白被剥掉，尾部句号不阻碍识别", () => {
		expect(describeErrorReason("  Request timed out.\n")).toBe("Request timed out.");
		expect(describeErrorReason("  Request was aborted.  ")).toBe("已中断");
	});
});



describe("normalizeRoleModel — 配置归一的唯一实现", () => {
	const stages = (raw: unknown) => normalizeRoleModel(raw).issues.map((i) => i.stage);

	test("合法 tier / level / model", () => {
		expect(normalizeRoleModel({ tier: "heavy" }).roleModel).toEqual({ tier: "heavy" });
		expect(normalizeRoleModel({ level: "xhigh" }).roleModel).toEqual({ level: "xhigh" });
		// 归一**不剥 `-hr`**：剥壳信息要留给 modelOriginal（子进程报 Model not found 时的证据）。
		// 剥壳发生在 `resolveModelThinking` 选型之后，baseline 查表用的是剥过的名字。
		expect(normalizeRoleModel({ model: "provider-hr/group/flash-all" }).roleModel).toEqual({
			model: "provider-hr/group/flash-all",
		});
	});

	test("枚举写错 → 丢弃并报 invalid（detail 带 field）", () => {
		const r = normalizeRoleModel({ tier: "audit", level: "aduit" });
		expect(r.roleModel).toBeNull();
		expect(stages({ tier: "audit" })).toContain("roleModels-invalid");
		expect(normalizeRoleModel({ level: "aduit" }).issues[0]?.detail?.field).toBe("level");
	});

	test("tier 与 level 同时写 → 取 level 并报 conflict", () => {
		const r = normalizeRoleModel({ tier: "deep", level: "low" });
		expect(r.roleModel).toEqual({ tier: "deep", level: "low" });
		expect(stages({ tier: "deep", level: "low" })).toContain("roleModels-conflict");
	});

	test("只配 model → 合法但要知道它不改档位", () => {
		expect(stages({ model: "p/r" })).toContain("roleModels-model-only");
	});

	test("空值与非法形状 → 按未配置处理", () => {
		expect(normalizeRoleModel(null).roleModel).toBeNull();
		expect(stages(null)).toContain("roleModels-empty");
		expect(normalizeRoleModel("heavy").roleModel).toBeNull();
		expect(stages("heavy")).toContain("roleModels-invalid");
	});
});

describe("normalizeBaseline — anchor / default 两值", () => {
	test("字符串简写 = anchor（default 缺省跟着 anchor）", () => {
		const { baseline } = normalizeBaseline({ "provider/group/flash-all": "high" });
		expect(baseline["provider/group/flash-all"]).toEqual({ anchor: "high" });
	});

	test("对象形态带 default；`-hr` 键剥壳后仍命中", () => {
		const { baseline, issues } = normalizeBaseline({
			"provider-hr/group/flash-all": { anchor: "high", default: "max" },
		});
		expect(baseline["provider/group/flash-all"]).toEqual({ anchor: "high", default: "max" });
		expect(issues).toEqual([]);
	});

	test("anchor 非法 → 整条丢弃并报 invalid", () => {
		const { baseline, issues } = normalizeBaseline({ "p/r": "highest" });
		expect(baseline["p/r"]).toBeUndefined();
		expect(issues[0]?.stage).toBe("modelBaseline-invalid");
	});

	test("default 非法 → 回落到 anchor", () => {
		const { baseline, issues } = normalizeBaseline({ "p/r": { anchor: "low", default: "nope" } });
		expect(baseline["p/r"]).toEqual({ anchor: "low" });
		expect(issues[0]?.detail?.field).toBe("default");
	});
});

describe("tierToLevel — 偏移必须饱和", () => {
	test("常规换算", () => {
		expect(tierToLevel("high", "deep")).toEqual({ level: "max", clamped: false });
		expect(tierToLevel("medium", "light")).toEqual({ level: "low", clamped: false });
	});

	test("越界饱和而不是算出七档之外的值（否则 clamp 会静默变成 off）", () => {
		expect(tierToLevel("max", "deep")).toEqual({ level: "max", clamped: true });
		expect(tierToLevel("off", "light")).toEqual({ level: "off", clamped: true });
	});
});


describe("tier × baseline 全矩阵（少一格就等于没测）", () => {
	// **这里断言的是「扩展算出来要传的值」，不是子进程 clamp 后的结果** —— clamp 在子进程内
	// （`agent-session.js:2134`），扩展看不到，台账记的也是请求值。两者的差写在每行注释里：
	// 拿 clamp 后的值来断言，等于让扩展假装知道它不知道的事。
	const rows: Array<[string, "high" | "medium", string[], string[]]> = [
		// flash-all 缺 low/minimal：子进程会把 light 的 medium 原样留下（它本来就有 medium）
		["flash-all", "high", ["medium", "high", "xhigh", "max"], ["medium", "high", "xhigh", "max"]],
		// deepseek 缺 xhigh：请求 xhigh、子进程前向到 max
		["deepseek", "high", ["medium", "high", "xhigh", "max"], ["medium", "high", "max", "max"]],
		// **方案 §1.3 要求补的向上 clamp 那一格**：anchor=medium 时 light 请求 low，
		// flash-all 没有 low → 子进程把它抬到 medium（= normal）。扩展侧只能断言「请求值」，
		// 抬升本身发生在子进程（agent-session.js:2134），这一列是文档化的实测结果。
		["flash-all(anchor=medium)", "medium", ["low", "medium", "high", "xhigh"], ["medium", "medium", "high", "xhigh"]],
		// 顶到 high 的两个：请求 xhigh、子进程压回 high
		["space-bunny", "medium", ["low", "medium", "high", "xhigh"], ["low", "medium", "high", "high"]],
		["step-5", "medium", ["low", "medium", "high", "xhigh"], ["low", "medium", "high", "high"]],
	];
	const tiers = ["light", "normal", "heavy", "deep"] as const;
	for (const [name, anchor, requested, clampedByChild] of rows) {
		test(`${name}：请求值 / 子进程 clamp 后`, () => {
			expect(tiers.map((t) => tierToLevel(anchor, t).level)).toEqual(requested);
			// 说明性格断言：这张表是「文档 §1.3 矩阵」的原始来源，别让它悄悄漂
			expect(clampedByChild.length).toBe(4);
		});
	}
});

describe("resolveModelThinking — tier / 默认档 / 能力", () => {
	const baseline = {
		"p/flash": { anchor: "high" as const, default: "max" as const },
		"p/pro": { anchor: "medium" as const },
	};
	const base = { mode: "on" as const, baseline, dispatchLevel: "low", dispatchModel: "p/other" };

	test("tier → baseline 锚点 + 偏移", () => {
		expect(
			resolveModelThinking({ ...base, paramsModel: "p/flash", roleModel: { tier: "deep" } }),
		).toMatchObject({ thinkingLevel: "max", source: "tier", tier: "deep" });
	});

	test("tier 但 baseline 缺这个模型 → missing 并落到默认档", () => {
		const r = resolveModelThinking({ ...base, paramsModel: "p/unknown", roleModel: { tier: "heavy" } });
		expect(r.issues.map((i) => i.stage)).toContain("modelBaseline-missing");
		expect(r.source).toBe("ctx");
	});

	test("未配 tier/level → 用 baseline 的 default（不是 anchor）", () => {
		expect(resolveModelThinking({ ...base, paramsModel: "p/flash" })).toMatchObject({
			thinkingLevel: "max",
			source: "default",
		});
		expect(resolveModelThinking({ ...base, paramsModel: "p/pro" })).toMatchObject({
			thinkingLevel: "medium",
			source: "default",
		});
	});

	test("模型不在 baseline：reasoning → high；查不到 → 回落 ctx 并留痕", () => {
		expect(
			resolveModelThinking({ ...base, paramsModel: "p/x", capability: () => "reasoning" }),
		).toMatchObject({ thinkingLevel: "high", source: "default" });
		const r = resolveModelThinking({ ...base, paramsModel: "p/x", capability: () => "none" });
		expect(r).toMatchObject({ thinkingLevel: "low", source: "ctx" });
		expect(r.issues.map((i) => i.stage)).toContain("thinking-default-unresolved");
	});

	test("no-default 只跳过默认档，tier 与 level 照常", () => {
		expect(
			resolveModelThinking({ ...base, mode: "no-default", paramsModel: "p/flash", roleModel: { tier: "light" } }),
		).toMatchObject({ source: "tier" });
		expect(resolveModelThinking({ ...base, mode: "no-default", paramsModel: "p/flash" })).toMatchObject({
			source: "ctx",
		});
	});

	test("续跑档位非法 → 重算并留痕（否则「回放失败」伪装成「配置决定」）", () => {
		const r = resolveModelThinking({ ...base, resumeLevel: "garbage" });
		expect(r.issues.map((i) => i.stage)).toContain("thinking-resume-invalid");
		expect(r.source).toBe("ctx");
	});

	test("饱和越界留痕", () => {
		const r = resolveModelThinking({
			...base,
			paramsModel: "p/flash",
			roleModel: { tier: "deep" },
			baseline: { "p/flash": { anchor: "max" as const } },
		});
		expect(r.issues.map((i) => i.stage)).toContain("thinking-clamped-range");
		expect(r.thinkingLevel).toBe("max");
	});
});


describe("配置错的可见性 —— 每条静默回落都要有 stage", () => {
	const base = { mode: "on" as const, dispatchLevel: "low", dispatchModel: "p/other" };

	test("默认档压掉派活方档位 → thinking-ctx-overridden", () => {
		const r = resolveModelThinking({
			...base,
			paramsModel: "p/flash",
			baseline: { "p/flash": { anchor: "high" as const, default: "max" as const } },
		});
		expect(r.issues.map((i) => i.stage)).toContain("thinking-ctx-overridden");
	});

	test("续跑沿用旧档但配置已变 → thinking-resume-sticky（记 old/new）", () => {
		const r = resolveModelThinking({
			...base,
			param: undefined,
			resumeLevel: "low",
			paramsModel: "p/flash",
			baseline: { "p/flash": { anchor: "high" as const, default: "max" as const } },
		} as never);
		expect(r.issues.map((i) => i.stage)).toContain("thinking-resume-sticky");
		const sticky = r.issues.find((i) => i.stage === "thinking-resume-sticky")!;
		expect(sticky.detail).toMatchObject({ old: "low", new: "max" });
	});

	test("参数档位非法 → thinking-invalid（schema 挡不住内部调用）", () => {
		const r = resolveModelThinking({ ...base, paramsLevel: "aduit" } as never);
		expect(r.issues.map((i) => i.stage)).toContain("thinking-invalid");
	});

	test("配了 tier 但模型既不在 baseline 也查不到 → model-unknown", () => {
		const r = resolveModelThinking({
			...base,
			paramsModel: "p/ghost",
			roleModel: { tier: "heavy" },
			capability: () => "unknown",
		});
		const stages = r.issues.map((i) => i.stage);
		expect(stages).toContain("model-unknown");
		expect(stages).toContain("modelBaseline-missing");
	});

	test("roleModels 里的未知字段（拼错）→ roleModels-invalid", () => {
		const { issues } = normalizeRoleModel({ tiers: "deep" });
		expect(issues.map((i) => i.stage)).toContain("roleModels-invalid");
		expect(issues.find((i) => i.stage === "roleModels-invalid")?.detail?.field).toBe("tiers");
	});
});

describe("applyRoleModels — 按未过滤全集归一", () => {
	const mk = (name: string, team?: string) => ({
		name,
		team,
		description: "",
		systemPrompt: "",
		source: "user" as const,
		filePath: "/x",
	});

	test("命中角色 → 挂 roleModel；tier 同步到 agent.tier", () => {
		const agents = [mk("a", "t1")];
		const unknown = applyRoleModels(agents, { roleModels: { "t1/a": { tier: "deep" } } });
		expect(unknown).toEqual([]);
		expect(agents[0]!.roleModel).toEqual({ tier: "deep" });
		expect(agents[0]!.tier).toBe("deep");
	});

	test("键不匹配 → unknown 列表，不静默吞掉", () => {
		const unknown = applyRoleModels([mk("a", "t1")], { roleModels: { "t1/b": { tier: "deep" } } });
		expect(unknown).toEqual(["t1/b"]);
	});

	test("非法值 → 不挂配置，问题留在 roleModelIssues（派活时上报）", () => {
		const agents = [mk("a", "t1")];
		applyRoleModels(agents, { roleModels: { "t1/a": { tier: "audit" } } });
		expect(agents[0]!.roleModel).toBeUndefined();
		expect(agents[0]!.roleModelIssues?.map((i) => i.stage)).toContain("roleModels-invalid");
	});
});

describe("resolveModelThinking — 模型与思考档的唯一解析点", () => {
	// 现状基线：改前是 `opts.thinkingLevel ?? (pinnedModel ? undefined : dispatch.thinkingLevel)`。
	// 钉了模型就丢档是既有 bug（本批修），所以「传了 model 也要继承 ctx 档」是**新**契约。
	const base = { mode: "on" as const, dispatchLevel: "high", dispatchModel: "ctx/model" };

	test("全空 → 不传 --thinking，来源 none", () => {
		expect(resolveModelThinking({ mode: "on" })).toMatchObject({ model: undefined, source: "none" });
		expect(resolveModelThinking({ mode: "on" }).issues.map((i) => i.stage)).toContain("thinking-none");
	});

	test("只有派活方档 → 继承（来源 ctx）", () => {
		expect(resolveModelThinking(base)).toMatchObject({ model: "ctx/model", thinkingLevel: "high", source: "ctx" });
	});

	test("参数档最高，来源记 param", () => {
		expect(resolveModelThinking({ ...base, paramsLevel: "low" })).toMatchObject({
			thinkingLevel: "low",
			source: "param",
		});
	});

	test("钉了模型的派活不再丢档（修 pinnedModel 那个 bug）", () => {
		expect(resolveModelThinking({ ...base, paramsModel: "provider/group/flash-all" })).toMatchObject({
			model: "provider/group/flash-all",
			thinkingLevel: "high",
			source: "ctx",
		});
	});

	test("续跑回放记 resume，不冒充用户参数", () => {
		expect(resolveModelThinking({ ...base, resumeLevel: "xhigh", resumeModel: "p/r" })).toMatchObject({
			model: "p/r",
			thinkingLevel: "xhigh",
			source: "resume",
		});
	});

	test("参数优先于续跑（用户显式改挡）", () => {
		expect(
			resolveModelThinking({ ...base, paramsLevel: "off", resumeLevel: "max" }),
		).toMatchObject({ thinkingLevel: "off", source: "param" });
	});

	test("角色 level 压过派活方，来源记 level", () => {
		expect(
			resolveModelThinking({ ...base, roleModel: { level: "minimal" } }),
		).toMatchObject({ thinkingLevel: "minimal", source: "level" });
	});

	test("开关 off：roleModel 整段不参与，退回 ctx", () => {
		expect(
			resolveModelThinking({ ...base, mode: "off", roleModel: { level: "minimal", model: "p/r" } }),
		).toMatchObject({ model: "ctx/model", thinkingLevel: "high", source: "ctx" });
	});

	test("坏档位被枚举挡掉（不会拼出 --thinking garbage）", () => {
		expect(
			resolveModelThinking({ ...base, roleModel: { level: "aduit" } }),
		).toMatchObject({ thinkingLevel: "high", source: "ctx" });
	});

	test("模型来源：参数 > 续跑 > roleModels.model > 角色 md > 派活方", () => {
		const input = {
			...base,
			paramsModel: "a/1",
			resumeModel: "b/2",
			agentModel: "c/3",
			roleModel: { model: "d/4" },
		};
		expect(resolveModelThinking(input).model).toBe("a/1");
		expect(resolveModelThinking({ ...input, paramsModel: undefined }).model).toBe("b/2");
		// roleModels.model 在角色 md 之前（它扒自索引，优先级高于 md 的兜底）
		expect(
			resolveModelThinking({ ...input, paramsModel: undefined, resumeModel: undefined }).model,
		).toBe("d/4");
		expect(
			resolveModelThinking({ ...input, paramsModel: undefined, resumeModel: undefined, roleModel: { level: "high" } })
				.model,
		).toBe("c/3");
	});

	test("`-hr` 动态 provider 在出口剥壳（子进程不认识它）", () => {
		expect(resolveModelThinking({ ...base, paramsModel: "provider-hr/group/flash-all" }).model).toBe(
			"provider/group/flash-all",
		);
	});

	test("形状非法的模型被丢弃并回落到下一层", () => {
		expect(
			resolveModelThinking({ ...base, paramsModel: "bad model!", agentModel: "p/ok" }).model,
		).toBe("p/ok");
	});
});


describe("splitResumeInputs — 续跑与参数必须分开", () => {
	// 守护 M143 那条变异：两个三元写反时链本身完全正常，只有 source 会错，
	// 所以这段必须有独立断言，不能只靠「跑一次看台账」。
	test("非续跑：值走 params，resume 侧为空", () => {
		expect(splitResumeInputs({ model: "p/r", thinkingLevel: "high" })).toEqual({
			paramsModel: "p/r",
			paramsLevel: "high",
			resumeModel: undefined,
			resumeLevel: undefined,
		});
	});

	test("续跑：值走 resume，params 侧为空（否则来源冒充用户参数）", () => {
		expect(splitResumeInputs({ resume: true, model: "p/r", thinkingLevel: "high" })).toEqual({
			paramsModel: undefined,
			paramsLevel: undefined,
			resumeModel: "p/r",
			resumeLevel: "high",
		});
	});

	test("resume 只认严格 true（台账里可能是字符串）", () => {
		expect(splitResumeInputs({ resume: "true" as unknown as boolean, model: "p/r" }).paramsModel).toBe("p/r");
	});
});

describe("roleModelsMode — 开关三态", () => {
	test("缺省 / full / 拼错 → 全开（fail-open）", () => {
		expect(roleModelsMode(undefined)).toBe("on");
		expect(roleModelsMode("")).toBe("on");
		expect(roleModelsMode("full")).toBe("on");
		expect(roleModelsMode("of")).toBe("on");
	});

	test("off 与 0 同义；no-default 只关默认规则", () => {
		expect(roleModelsMode("off")).toBe("off");
		expect(roleModelsMode("0")).toBe("off");
		expect(roleModelsMode(" NO-DEFAULT ")).toBe("no-default");
	});
});

describe("buildChildArgs — 子进程 argv", () => {
	const minimal = { sessionId: "sa-x", tools: null, excludes: null, task: "干活" };

	test("最小形态：只有 mode / session / Task", () => {
		expect(buildChildArgs(minimal)).toEqual([
			"--mode", "json", "-p", "--session-id", "sa-x", "Task: 干活",
		]);
	});

	test("全量形态的顺序", () => {
		const args = buildChildArgs({
			sessionId: "sa-y",
			model: "p/m",
			thinkingLevel: "max",
			tools: ["read", "bash"],
			excludes: "subagent,subagent_*",
			skillDir: "/team/skills",
			promptPath: "/tmp/p.md",
			task: "T",
		});
		expect(args).toEqual([
			"--mode", "json", "-p", "--session-id", "sa-y",
			"--model", "p/m",
			"--thinking", "max",
			"--tools", "read,bash",
			"--exclude-tools", "subagent,subagent_*",
			"--skill", "/team/skills",
			"--append-system-prompt", "/tmp/p.md",
			"Task: T",
		]);
	});

	test("tools 为 null 时不出现 --tools（继承 pi 配置）", () => {
		expect(buildChildArgs(minimal).includes("--tools")).toBe(false);
	});

	test("tools 为空数组时同样不传（否则 --tools \"\" 会把工具全关掉）", () => {
		expect(buildChildArgs({ ...minimal, tools: [] }).includes("--tools")).toBe(false);
	});

	test("Task 永远在最后一个参数", () => {
		const args = buildChildArgs({ ...minimal, task: "最后" });
		expect(args[args.length - 1]).toBe("Task: 最后");
	});
});

/**
 * `--model` 是唯一出口，剥 `*-hr` 只能在这里做 —— 2026-10-26 派活连续 9 次
 * `Model "provider-hr/..." not found`，runs 台账里 attempts=1、turns=0。
 */
describe("stripDynamicProvider — 动态注册的 *-hr 不能进 --model", () => {
	const modelArgOf = (model?: string): string | undefined => {
		const args = buildChildArgs({ sessionId: "sa-x", model, tools: null, excludes: null, task: "T" });
		const i = args.indexOf("--model");
		return i === -1 ? undefined : args[i + 1];
	};

	test("buildChildArgs 把 *-hr 剥回源 provider", () => {
		expect(modelArgOf("provider-hr/group/flash-all")).toBe("provider/group/flash-all");
	});

	test("非 -hr 的 provider 原样保留", () => {
		expect(modelArgOf("provider/group/flash-all")).toBe("provider/group/flash-all");
		expect(modelArgOf("openrouter/anthropic/claude")).toBe("openrouter/anthropic/claude");
	});

	test("幂等：调用方已经剥过再剥一层不变", () => {
		expect(stripDynamicProvider(stripDynamicProvider("provider-hr/x"))).toBe("provider/x");
	});

	test("没有 model 时不出现 --model（含空值不能抛）", () => {
		expect(modelArgOf(undefined)).toBeUndefined();
		expect(stripDynamicProvider(undefined)).toBeUndefined();
		expect(modelArgOf("")).toBeUndefined();
	});
});

/**
 * 4.1 的超时续命策略。以前只有一次真机测试（timeoutMs=6000 + sleep 8），
 * 三个边界全靠读代码：busy 必续、续满必收、idle 刚好到窗口走哪边。
 */
describe("decideTimeoutAction — 撞墙钟续命还是收尾", () => {
	const base = { busy: false, idleMs: 0, extensions: 0, maxExtensions: 3, idleJudge: 1000 };

	test("有工具在跑 → 一定续（长 bash 期间没有事件）", () => {
		expect(decideTimeoutAction({ ...base, busy: true, idleMs: 999999 })).toBe("extend");
	});

	test("最近有事件 → 续", () => {
		expect(decideTimeoutAction({ ...base, idleMs: 500 })).toBe("extend");
	});

	test("安静且无工具 → 收尾", () => {
		expect(decideTimeoutAction({ ...base, idleMs: 1000 })).toBe("grace");
		expect(decideTimeoutAction({ ...base, idleMs: 9999 })).toBe("grace");
	});

	test("idleMs 刚好等于窗口时走收尾（边界闭在 <）", () => {
		expect(decideTimeoutAction({ ...base, idleMs: 1000 })).toBe("grace");
		expect(decideTimeoutAction({ ...base, idleMs: 999 })).toBe("extend");
	});

	test("续满就收，哪怕还在跑", () => {
		expect(decideTimeoutAction({ ...base, busy: true, extensions: 3 })).toBe("grace");
		expect(decideTimeoutAction({ ...base, busy: true, extensions: 2 })).toBe("extend");
	});
});

/**
 * 收尾判定。三条规则以前只有真机能验：
 * spawn 错要连带 stopReason、撞墙钟但已收尾不算超时、失败过又成功要标 recovered。
 */
describe("classifyOutcome — 成功 / 失败 / 恢复", () => {
	const msg = (text: string, stopReason = "end") =>
		({ role: "assistant", content: [{ type: "text", text }], stopReason }) as any;
	const run = (over: any = {}) => ({
		agent: "worker", agentSource: "user" as const, task: "t", exitCode: 0,
		messages: [msg("OK")], stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
		sessionId: "sa-x", cwd: "/tmp", ...over,
	});
	const base = { timedOut: false, wasAborted: false, priorStatus: "done" as string | undefined };

	test("正常结束 → done，不写 stopReason", () => {
		const o = classifyOutcome({ ...base, result: run() as any });
		expect(o.status).toBe("done");
		expect(o.stopReason).toBeUndefined();
		expect(o.output).toBe("OK");
	});

	test("spawn 起不来 → failed + stopReason 跟着变 error（否则 describeFailure 仍说退出码 1）", () => {
		const o = classifyOutcome({ ...base, result: run({ exitCode: 1 }) as any, spawnError: new Error("ENOENT") });
		expect(o.status).toBe("failed");
		expect(o.patch.stopReason).toBe("error");
		expect(o.patch.errorMessage).toContain("ENOENT");
	});

	test("撞墙钟但最后一条 assistant 以 end 收尾 → 不算超时", () => {
		const o = classifyOutcome({ ...base, result: run({ exitCode: 1 }) as any, timedOut: true });
		expect(o.patch.stopReason).toBe("end");
		expect(o.status).toBe("done");
	});

	test("撞墙钟且没有输出 → failed，stopReason=timeout", () => {
		const o = classifyOutcome({ ...base, result: run({ exitCode: 1, messages: [] }) as any, timedOut: true });
		expect(o.patch.stopReason).toBe("timeout");
		expect(o.status).toBe("failed");
	});

	test("aborted → failed", () => {
		const o = classifyOutcome({ ...base, result: run({ exitCode: 1 }) as any, wasAborted: true });
		expect(o.patch.stopReason).toBe("aborted");
		expect(o.status).toBe("failed");
	});

	test("上一次失败、这次成功 → recovered，不混进 done", () => {
		const o = classifyOutcome({ ...base, result: run() as any, priorStatus: "failed" });
		expect(o.status).toBe("recovered");
		expect(o.patch.recovered).toBe(true);
	});

	test("上一次就成功、这次也成功 → done（不能因为累计失败过就报 recovered）", () => {
		const o = classifyOutcome({ ...base, result: run() as any, priorStatus: "done" });
		expect(o.status).toBe("done");
		expect(o.patch.recovered).toBe(false);
	});
});

/**
 * 两个由对抗审查抓出来的回归，都是「测试绕开了这条路径」：
 * 1) 子 agent 报 API 错但退出码 0 时，stopReason 必须是 error
 * 2) failureResult 的 usage 必须是拷贝，不能共享 EMPTY_USAGE 单例
 */
describe("classifyOutcome — 消息自带的 error", () => {
	test("退出码 0 但 assistant 带 errorMessage → stopReason=error", () => {
		const msg = { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "API 429" } as any;
		const o = classifyOutcome({
			timedOut: false,
			wasAborted: false,
			priorStatus: "done",
			result: {
				agent: "worker", agentSource: "user", task: "t", exitCode: 0,
				// 真实流程里 processLine 已经把 msg.errorMessage 写进 result.errorMessage，
				// 这里要照那样造，否则测的不是同一条路径
				errorMessage: "API 429",
				messages: [msg], stderr: "", usage: { ...EMPTY_USAGE }, sessionId: "s", cwd: "/tmp",
			} as any,
		});
		expect(o.stopReason).toBe("error");
	});
});

describe("failureResult — usage 隔离", () => {
	const mk = () =>
		failureResult({ agent: "a", agentSource: "user", task: "t", cwd: "/tmp", sessionId: "s", stopReason: "unknown-agent", reason: "x" });

	test("两次调用不共享 usage 对象", () => {
		expect(mk().usage).not.toBe(mk().usage);
	});

	test("改一个不污染另一个，也不污染 EMPTY_USAGE 单例", () => {
		const a = mk();
		a.usage.turns = 99;
		expect(mk().usage.turns).toBe(0);
		expect(EMPTY_USAGE.turns).toBe(0);
	});
});

/**
 * QA 审查发现的两处「变异存活」：一是 recovered 与 failed 的优先级没人锁，
 * 二是 buildPushText 完全没测（它决定 critical 只推失败、以及汇总计数）。
 */
describe("classifyOutcome — 优先级（QA 补）", () => {
	const mk = (over: any = {}) => ({
		agent: "w", agentSource: "user" as const, task: "t", exitCode: 0,
		messages: [{ role: "assistant", content: [{ type: "text", text: "OK" }], stopReason: "end" }] as any,
		stderr: "", usage: { ...EMPTY_USAGE }, sessionId: "s", cwd: "/tmp", ...over,
	});

	test("上次失败 + 这次也失败 → failed（不能因为 priorStatus 抢在前面就报 recovered）", () => {
		const o = classifyOutcome({ result: mk({ exitCode: 1 }) as any, timedOut: false, wasAborted: false, priorStatus: "failed" });
		expect(o.status).toBe("failed");
		expect(o.patch.recovered).toBe(false);
	});

	test("没有 priorStatus（第一次跑）+ 失败 → failed", () => {
		const o = classifyOutcome({ result: mk({ exitCode: 1 }) as any, timedOut: false, wasAborted: false });
		expect(o.status).toBe("failed");
	});
});

describe("错名修复建议（角色名 60-70% 出错率）", () => {
	// 用户现场：模型写 `oracle` / `architect` / `debugger` / `tester`，pi-dev-team 里
	// 实际叫 planner / architect-reviewer / worker / verifier。预检拦住了，但只说
	// 「可用：architect-reviewer, pi-dev-team-lead, ...」—— 模型得自己从 7 个里挑，
	// 于是重试 2-5 轮（实测 11-14 那天连试 5 次）。
	const roster = [
		{ name: "architect-reviewer", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "reviewer", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "verifier", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "worker", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
		{ name: "planner", team: "pi-dev-team", description: "", source: "user" as const, filePath: "" },
	];

	test("有高置信候选时给出可直接抄的改法", () => {
		const r = unknownAgentReasons(roster, [{ label: "tasks[0]", agent: "architect", team: "pi-dev-team" }]);
		expect(r).toHaveLength(1);
		// 必须点名「改成什么」，不是只丢一个候选列表
		expect(r[0]!.reason).toContain("改成");
		expect(r[0]!.reason).toContain("architect-reviewer");
	});

	test("没有相近候选时不许瞎猜（宁可不建议）", () => {
		const r = unknownAgentReasons(roster, [{ label: "tasks[0]", agent: "zzzzqqqq", team: "pi-dev-team" }]);
		expect(r[0]!.reason).not.toContain("改成");
	});

	test("团队名写成语义对得上时也要给出改法（tester → verifier 不算相似，不许硬凑）", () => {
		const r = unknownAgentReasons(roster, [{ label: "tasks[0]", agent: "tester", team: "pi-dev-team" }]);
		// tester 与任何现名都不前缀/包含匹配 → 不给「改成」
		expect(r[0]!.reason).not.toContain("改成");
	});
});

describe("bestGuess 唯一性（M238）", () => {
	// 多个候选都前缀/包含命中时必须**一个都不建议** —— 乱给一个等于把模型引到错角色。
	const roster = [
		{ name: "reviewer", team: "t", description: "", source: "user" as const, filePath: "" },
		{ name: "review", team: "t", description: "", source: "user" as const, filePath: "" },
	];

	test("两个候选都命中 → 不建议", () => {
		const r = unknownAgentReasons(roster, [{ label: "tasks[0]", agent: "revie", team: "t" }]);
		expect(r[0]!.reason).not.toContain("改成");
	});
});

describe("agentFixSuggestion —— 两条路径共用（single 与 batch 都得给改法）", () => {
	// 实测：single 模式派 `oracle`，报错只有 Available 列表，没有「改成 X」；
	// 而 batch 预检有。同一个坑两套文案 = 用户换个模式又踩一遍。
	const pool = [
		{ name: "architect-reviewer", team: "pi-dev-team" },
		{ name: "reviewer", team: "pi-dev-team" },
		{ name: "worker", team: "pi-dev-team" },
	];

	test("唯一高置信候选 → 给可抄的改法（带 team 前缀，single 要完整 key）", () => {
		const s = agentFixSuggestion(pool, "architect", "pi-dev-team");
		expect(s).toContain("改成");
		expect(s).toContain("architect-reviewer");
	});

	test("无候选 → 空串（不许瞎猜）", () => {
		expect(agentFixSuggestion(pool, "zzzqqq", "pi-dev-team")).toBe("");
	});

	test("多候选 → 空串", () => {
		expect(agentFixSuggestion([{ name: "review", team: "t" }, { name: "reviewer", team: "t" }], "revie", "t")).toBe("");
	});
});

describe("两条路径用同一个判据（不是各写一套）", () => {
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/agents.ts"), "utf8");
	const idx = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("batch 预检与 agentFixSuggestion 都调 bestGuess", () => {
		// 各写一套的概率就在「文案一样但判据不同」上 —— 用户换个模式又踩一遍。
		expect((src.match(/bestGuess\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
	});

	test("single 路径调 agentFixSuggestion（不是自己拼一句）", () => {
		expect(idx).toContain("agentFixSuggestion(agents, agentName, opts?.team)");
	});

	test("文案只有一个来源：不许在 index.ts 里手写「改成」", () => {
		expect(idx).not.toContain("把 agent 改成");
	});
});

/**
 * D5：后台单独一档上限，永远给前台留一格。
 *
 * 痛点是「工具把自己锁死」：`0.2.0` 之后 parallel >1 默认后台，派 4 个后台任务
 * 就占满全部 4 槽，此后任何前台/并行派活都被 children-limit 拒，最长 85 分钟
 *（`DEFAULT_TIMEOUT_MS` 20min × (1+3 续命) + 5min 宽限）。五个工具里**没有 kill**，
 * 主 agent 侧无出口，只能等人按快捷键。
 *
 * 定案（公子 2026-12-10）：选 B —— 后台上限 3（`MAX_CHILDREN - 1`），总预算不变；
 * 被抢占的前台批次**算同一批次**，不跨池转移（kind 在 acquire 那一刻定，之后不变）。
 */
describe("ChildSlots — 后台上限单独一档（D5）", () => {
	test("后台最多占 max-1，第 4 个后台被拒", () => {
		const s = new ChildSlots(4);
		expect(s.acquire("background")).toBe(true);
		expect(s.acquire("background")).toBe(true);
		expect(s.acquire("background")).toBe(true);
		expect(s.acquire("background")).toBe(false); // 第 4 个后台 → 拒
		expect(s.size).toBe(3);
	});

	test("3 个后台占满后，前台仍然拿得到槽（核心保证）", () => {
		const s = new ChildSlots(4);
		s.acquire("background");
		s.acquire("background");
		s.acquire("background");
		expect(s.acquire("foreground")).toBe(true);
		expect(s.size).toBe(4);
	});

	test("前台仍可占满 4 槽（前台没被削）", () => {
		const s = new ChildSlots(4);
		expect(s.acquire("foreground")).toBe(true);
		expect(s.acquire("foreground")).toBe(true);
		expect(s.acquire("foreground")).toBe(true);
		expect(s.acquire("foreground")).toBe(true);
		expect(s.acquire("foreground")).toBe(false);
		expect(s.size).toBe(4);
	});

	test("后台在前台占着时也受总上限约束（不会超发）", () => {
		const s = new ChildSlots(4);
		s.acquire("foreground");
		s.acquire("foreground");
		s.acquire("foreground");
		expect(s.acquire("background")).toBe(true); // 第 4 个槽
		expect(s.size).toBe(4);
		expect(s.acquire("background")).toBe(false); // 总量满了
	});

	test("默认 kind = foreground（老调用点行为不变）", () => {
		const s = new ChildSlots(2);
		expect(s.acquire()).toBe(true);
		expect(s.acquire()).toBe(true);
		expect(s.acquire()).toBe(false);
		expect(s.size).toBe(2);
	});

	test("释放后计数各自回落，后台额度跟着恢复", () => {
		const s = new ChildSlots(4);
		s.acquire("background");
		s.acquire("background");
		s.acquire("background");
		expect(s.acquire("background")).toBe(false);
		s.release("background");
		expect(s.acquire("background")).toBe(true);
		expect(s.size).toBe(3);
	});

	test("多余 release 不把两个计数压成负数", () => {
		const s = new ChildSlots(4);
		s.release("background");
		s.release("foreground");
		expect(s.size).toBe(0);
		expect(s.acquire("foreground")).toBe(true);
	});

	test("max=1 时后台一个都拿不到（上限 0），前台仍可用", () => {
		const s = new ChildSlots(1);
		expect(s.acquire("background")).toBe(false);
		expect(s.acquire("foreground")).toBe(true);
	});
});
