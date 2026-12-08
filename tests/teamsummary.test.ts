/**
 * subagent_list 摘要模式的渲染（角色名可见性的接缝）。
 *
 * 独立成纯函数：此前「结构在工具 execute 里」→ 零行为测试，而它正是
 * 「模型不知道有哪些角色」这条 60-70% 出错率的主因 —— 不带 team 只返回
 * 「25 个团队。要成员明细就传 team。」，模型不逐个调 25 次就查不到角色名。
 */
import { describe, expect, test } from "bun:test";
import { teamSummaryLine } from "../extensions/subagent/render.ts";

describe("teamSummaryLine：摘要模式必须带角色名", () => {
	// 全量 147 个角色约 883 tokens，按需付费（模型主动调才付），不每轮付。
	test("列出该团所有角色名", () => {
		const line = teamSummaryLine({
			team: "pi-dev-team",
			roles: ["reviewer", "verifier", "worker"],
			title: "PI 原生开发团队",
		});
		expect(line).toContain("pi-dev-team");
		expect(line).toContain("reviewer");
		expect(line).toContain("verifier");
		expect(line).toContain("worker");
	});

	test("没有 title 也能出（不许因为元数据缺失把角色名吞掉）", () => {
		const line = teamSummaryLine({ team: "x", roles: ["a", "b"] });
		expect(line).toContain("a");
		expect(line).toContain("b");
	});

	test("单团队不带「要成员明细就传 team」这类废话", () => {
		const line = teamSummaryLine({ team: "x", roles: ["a"] });
		expect(line).not.toContain("传 team");
	});
});
