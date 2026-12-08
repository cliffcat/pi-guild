import { describe, expect, test } from "bun:test";
import { DUPLICATE_WINDOW_MS, recentDuplicateHint, tasksLookSame, type RunRecord } from "../extensions/subagent/runs.ts";

/**
 * 重复派活提示的判据。
 *
 * 这块失效是静默的：阈值定松了 = 每条派活都挂一段噪音（模型学会无视它）；
 * 定紧了 = 从不触发，等于没做。两种都不会报错，只能靠断言钉住。
 */
const NOW = 1_800_000_000_000;
const CWD = "/tmp/proj";

function rec(i: Partial<RunRecord> & { sessionId: string; task: string }): RunRecord {
	return {
		agent: "reviewer",
		cwd: CWD,
		status: "done",
		turns: 5,
		toolCalls: 5,
		startedAt: NOW - 60_000,
		updatedAt: NOW - 60_000,
		attempts: 1,
		failures: 0,
		...i,
	} as RunRecord;
}

const TASK =
	"盲比两份 SKILL.md，判断哪份作为 skill 文档更好。不要猜哪份更新，按 rubric 的 8 维度各打 1-10 分。";

describe("tasksLookSame — 同一条文的判定", () => {
	test("空白与标点差异不算不同", () => {
		expect(tasksLookSame(TASK, TASK.replace(/，/g, ", "))).toBe(true);
	});

	test("换了措辞但讲同一件事 → 相似度兜底命中", () => {
		const other = TASK.replace("判断哪份作为 skill 文档更好", "看哪份更适合当 skill 文档");
		expect(tasksLookSame(TASK, other)).toBe(true);
	});

	test("同角色不同任务不算重复", () => {
		expect(tasksLookSame(TASK, "审 git diff main...HEAD，只报 P0/P1，带文件行号。")).toBe(false);
	});

	test("短任务的模板句不算重复（reviewer 连着审三个文件是正常节奏）", () => {
		const a = "只读，不改任何文件。审 Sources/A.swift 的合并逻辑，报 P0/P1。";
		const b = "只读，不改任何文件。审 Sources/B.swift 的合并逻辑，报 P0/P1。";
		expect(tasksLookSame(a, b)).toBe(false);
	});

	// 前缀判据独立于相似度：同一段长指令后面接不同附件清单时，全文 jaccard 会被附件拉低，
	// 但开头逐字相同就是同一件事。没这条断言，M55 那种「前缀判据删掉」的变异会存活。
	test("前 120 字逐字相同、尾部不同 → 仍算同一件事", () => {
		const head =
			"只读审查。按下面给出的清单逐个打开文件，只报能定位到文件与行号的问题，不要泛泛而谈，也不要复述代码；逐条标出 P0、P1、P2 三级严重程度，并给出最短复现步骤与你的判断依据。不要修改任何文件，不要运行会改变仓库状态的命令。全部结论必须能在源码里指到行，指不到就写未确认。";
		const mk = (tag: string) =>
			`${head}\n\n清单：\n${Array.from({ length: 50 }, (_, i) => `${tag}${i}`).join(" ")}`;
		// 断言的前提要稳：头部归一后 ≥120 字（前缀才完整落在公共段内），
		// 尾部用互不重叠的不同词（同一字重复会让 3-gram 只剩一个，相似度假性偏高）。
		expect(tasksLookSame(mk("Alpha"), mk("Zulu"))).toBe(true);
	});

	test("空串不判重复（否则所有失败重派都会互相命中）", () => {
		expect(tasksLookSame("", "")).toBe(false);
		expect(tasksLookSame(TASK, "")).toBe(false);
	});

	// 台账是外部可写的 JSON：一条 task 不是字符串的记录会让这里抛 TypeError，
	// 一路冒到派活入口 —— 那条坏记录能让整个进程所有派活全挂。
	test("非字符串 task 不抛错（坏台账不能拖垮派活）", () => {
		expect(tasksLookSame(undefined as unknown as string, TASK)).toBe(false);
		expect(tasksLookSame(TASK, 42 as unknown as string)).toBe(false);
		expect(tasksLookSame(null as unknown as string, null as unknown as string)).toBe(false);
	});
});

describe("recentDuplicateHint — 何时提示", () => {
	const base = { cwd: CWD, agent: "reviewer", task: TASK, now: NOW };

	// 刀 0c（用户拍板）：minHits 2→1 —— 第二次就提示。
	// 原来这条写「只派过一次不提（第一次重复是正常复核）」，但用户现场
	// 「本来派 3 个，某个角色派了两遍起 4 个进程」恰恰是第二次重复 —— 永远不提示。
	// 盲审 / 盲比的例外由文案承担，不是靠「不提示」。
	test("只派过一次也提示（第二次重复就是用户报的形态）", () => {
		const hint = recentDuplicateHint([rec({ sessionId: "a", task: TASK, summary: "第一轮结论" })], base);
		expect(hint).not.toBeNull();
		expect(hint).toContain("已派过 1 次");
		// 例外出口仍在文案里，不靠沉默
		expect(hint).toContain("独立样本");
	});

	test("两次同类 → 提示，且带最近一次结论开头", () => {
		const hint = recentDuplicateHint(
			[
				rec({ sessionId: "a", task: TASK, summary: "第一轮结论", updatedAt: NOW - 3_600_000 }),
				rec({ sessionId: "b", task: TASK, summary: "B 在八个维度全面胜出" }),
			],
			base,
		)!;
		expect(hint).toContain("已派过 2 次");
		expect(hint).toContain("B 在八个维度全面胜出");
	});

	test("换了 cwd 不算重复", () => {
		expect(recentDuplicateHint([rec({ sessionId: "a", task: TASK }), rec({ sessionId: "b", task: TASK })], { ...base, cwd: "/tmp/other" })).toBeNull();
	});

	test("换了角色不算重复", () => {
		expect(recentDuplicateHint([rec({ sessionId: "a", task: TASK }), rec({ sessionId: "b", task: TASK })], { ...base, agent: "verifier" })).toBeNull();
	});

	test("超出窗口的旧记录不算（6 小时后同一件事可以重审）", () => {
		const old = NOW - DUPLICATE_WINDOW_MS - 60_000;
		expect(
			recentDuplicateHint(
				[rec({ sessionId: "a", task: TASK, updatedAt: old }), rec({ sessionId: "b", task: TASK, updatedAt: old })],
				base,
			),
		).toBeNull();
	});

	test("台账记规范 key（team/name）、调用方传裸名 —— 短名化后仍命中", () => {
		// 2026-11 起台账 `agent` 记 canonicalName。裸名调用方直接相等比较会永不命中
		// （那是本批修掉的静默失效），所以两侧都取短名再比。
		const keyed = [
			rec({ sessionId: "a", task: TASK, agent: "pi-dev-team/reviewer" }),
			rec({ sessionId: "b", task: TASK, agent: "pi-dev-team/reviewer" }),
		];
		expect(recentDuplicateHint(keyed, base)).not.toBeNull();
		// 反向：台账裸名（历史记录）、调用方传全名 —— 同样命中
		const legacy = [
			rec({ sessionId: "a", task: TASK, agent: "reviewer" }),
			rec({ sessionId: "b", task: TASK, agent: "reviewer" }),
		];
		expect(recentDuplicateHint(legacy, { ...base, agent: "pi-dev-team/reviewer" })).not.toBeNull();
	});

	test("跨团队同名角色仍算同角色（短名化语义与旧行为一致）", () => {
		// 这是**有意的**：旧行为 `r.agent === i.agent` 在裸名口径下本来就不分团队。
		// 若将来要区分，得连 cwd 一起看，不是这里的事。
		const mixed = [
			rec({ sessionId: "a", task: TASK, agent: "gstack/reviewer" }),
			rec({ sessionId: "b", task: TASK, agent: "pi-dev-team/reviewer" }),
		];
		expect(recentDuplicateHint(mixed, base)).not.toBeNull();
	});

	test("失败的不算（失败重派正是在修它）", () => {
		expect(
			recentDuplicateHint(
				[
					rec({ sessionId: "a", task: TASK, status: "failed" }),
					rec({ sessionId: "b", task: TASK, status: "failed" }),
				],
				base,
			),
		).toBeNull();
	});
});
