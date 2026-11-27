import { describe, expect, test } from "bun:test";
import { budgetNote, getFinalOutput } from "../extensions/subagent/result.ts";
import { validThinkingLevel } from "../extensions/subagent/agents.ts";

/**
 * 续命注记与台账回放校验。
 *
 * 这两条都是「文案/校验看起来对、真机上一用就废」的类型：
 * 分钟级四舍五入会把 4s 预算印成「0 分钟」，把默认 20 分钟续一轮印成两个相等的 20 分钟；
 * 台账回放不做枚举校验，一条坏记录就能让子进程 `--thinking garbage` 直接失败。
 */
describe("budgetNote — 声明预算 vs 实际用时", () => {
	test("没续过命就不出现（正常收尾不该有这段）", () => {
		expect(budgetNote({})).toBe("");
		expect(budgetNote({ extended: 0, declaredTimeoutMs: 1200000, elapsedMs: 600000 })).toBe("");
	});

	// 真机样本（`<run-id>`）：timeoutMs 4000、实跑 26s。按分钟四舍五入会变成
	// 「声明预算 0 分钟/轮，实际用时 0 分钟」—— 两个 0。
	test("秒级预算不塌成 0（探针派活的实际形状）", () => {
		const note = budgetNote({ extended: 3, declaredTimeoutMs: 4000, elapsedMs: 26178 });
		expect(note).toContain("声明预算 4s");
		expect(note).toContain("实际用时 26s");
		expect(note).not.toContain("0 分钟");
	});

	// 默认 20 分钟预算、续一轮后在 20:20 收尾 —— 两个数必须能看出差别。
	test("分钟级两个数不相等（默认预算续一轮的真实形状）", () => {
		const note = budgetNote({ extended: 1, declaredTimeoutMs: 1200000, elapsedMs: 1220000 });
		expect(note).toContain("声明预算 20m");
		expect(note).toContain("实际用时 20m20s");
	});

	test("小时级也能读（62 轮的长任务）", () => {
		expect(budgetNote({ extended: 2, declaredTimeoutMs: 1200000, elapsedMs: 3900000 })).toContain("实际用时 1h05m");
	});

	test("字段缺失时写明未记录，不编造数字", () => {
		expect(budgetNote({ extended: 1 })).toContain("未记录");
	});
});

describe("validThinkingLevel — 台账字符串回放", () => {
	test("合法档原样通过", () => {
		for (const l of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
			expect(validThinkingLevel(l)).toBe(l);
		}
	});

	test("垃圾值 / 空串 / 未传 → undefined（不把非法档传给子进程）", () => {
		expect(validThinkingLevel("garbage")).toBeUndefined();
		expect(validThinkingLevel("")).toBeUndefined();
		expect(validThinkingLevel(undefined)).toBeUndefined();
		expect(validThinkingLevel("HIGH")).toBeUndefined();
	});
});

describe("getFinalOutput — 结论提取", () => {
	const asst = (parts: { type: string; text?: string }[]) =>
		({ role: "assistant", content: parts }) as unknown as Parameters<typeof getFinalOutput>[0][number];

	test("多段文本必须拼起来，不能只留第一段", () => {
		// 一条 assistant 消息里 text 可以分多段（工具调用前后各一段）。
		// 只取第一段 = 把后面的结论静默丢掉，而 output 是主 agent 唯一能看到的东西。
		const msgs = [
			asst([
				{ type: "text", text: "先看结论：" },
				{ type: "text", text: "P0 三条。" },
			]),
		];
		expect(getFinalOutput(msgs)).toBe("先看结论：\n\nP0 三条。");
	});

	test("最后一条没有文本就往上找（不能返回空）", () => {
		const msgs = [
			asst([{ type: "text", text: "有结论" }]),
			asst([{ type: "toolCall" }]),
		];
		expect(getFinalOutput(msgs)).toBe("有结论");
	});

	test("一条文本都没有 → 空串", () => {
		expect(getFinalOutput([asst([{ type: "toolCall" }])])).toBe("");
	});
});
