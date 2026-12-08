/**
 * 刀 0c：批内同角色重复报警。
 *
 * 用户现场：本来派 3 个，某个角色写了两遍 → 起 4 个进程。
 * `recentDuplicateHint` 只查历史 done，查不到「同一批里的两个槽位」。
 * 这个纯函数补上那一格。
 */
import { describe, expect, test } from "bun:test";
import { batchDuplicateWarning } from "../extensions/subagent/batchdup.ts";

describe("batchDuplicateWarning：同批同角色出现多次", () => {
	test("3 个任务里 reviewer 出现两次 → 报出槽位号", () => {
		const w = batchDuplicateWarning([
			{ agent: "reviewer", task: "审 A" },
			{ agent: "verifier", task: "验 B" },
			{ agent: "pi-dev-team/reviewer", task: "审 C" },
		]);
		expect(w).not.toBeNull();
		expect(w).toContain("reviewer");
		expect(w).toContain("槽 1");
		expect(w).toContain("槽 3");
	});

	test("全部不同角色 → 不报", () => {
		expect(batchDuplicateWarning([
			{ agent: "reviewer", task: "a" },
			{ agent: "verifier", task: "b" },
			{ agent: "worker", task: "c" },
		])).toBeNull();
	});

	test("两个任务正文不同也算重复（按角色名，不按正文）", () => {
		expect(batchDuplicateWarning([
			{ agent: "reviewer", task: "审 diffus" },
			{ agent: "reviewer", task: "审 auth" },
		])).not.toBeNull();
	});

	test("单任务 / 空批 → 不报", () => {
		expect(batchDuplicateWarning([{ agent: "reviewer", task: "a" }])).toBeNull();
		expect(batchDuplicateWarning([])).toBeNull();
	});

	test("留独立样本出口（盲审/盲比不算错，只是提示）", () => {
		const w = batchDuplicateWarning([
			{ agent: "reviewer", task: "a" },
			{ agent: "reviewer", task: "b" },
		]);
		expect(w).toContain("有意");
	});
});
