/**
 * `buildPushText` 决定 critical 档到底推什么、以及汇总计数。
 * QA 审查里它的两个变异体都存活（critical 不过滤、计数 +1），因为它一直零测试。
 * 纯函数、零 I/O，测试成本几乎为零。
 */
import { describe, expect, test } from "bun:test";
import { NOTIFY_STYLE, buildPushText } from "../extensions/subagent/notify.ts";
import { t } from "../extensions/subagent/lang.ts";

const mk = (agent: string, over: any = {}) => ({
	agent, agentSource: "user", task: "t", exitCode: 0,
	messages: [{ role: "assistant", content: [{ type: "text", text: "OK" }], stopReason: "end" }],
	stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 3 },
	sessionId: "s", cwd: "/tmp", ...over,
}) as any;

describe("buildPushText", () => {
	const ok = mk("worker");
	const bad = mk("verifier", { exitCode: 1, stopReason: "error" });

	test("critical 只列失败项，不列完成的", () => {
		const out = buildPushText([ok, bad], "critical");
		expect(out).toContain("verifier");
		expect(out).not.toContain("· worker 完成");
	});

	test("all 两项都列，头部计数正确", () => {
		const out = buildPushText([ok, bad], "all");
		expect(out).toContain("worker");
		expect(out).toContain("verifier");
		expect(out).toContain("1/2");
		expect(out).toContain("1 个未完成");
	});

	test("超时与中断用不同措辞", () => {
		expect(buildPushText([mk("a", { exitCode: 1, stopReason: "timeout" })], "all")).toContain("超时");
		expect(buildPushText([mk("b", { exitCode: 1, stopReason: "aborted" })], "all")).toContain("中断");
	});
});

describe("语言开关 —— 播报文案", () => {
	const withLang = <T>(v: string | undefined, fn: () => T): T => {
		const old = process.env.PI_SUBAGENT_LANG;
		if (v === undefined) delete process.env.PI_SUBAGENT_LANG;
		else process.env.PI_SUBAGENT_LANG = v;
		try {
			return fn();
		} finally {
			if (old === undefined) delete process.env.PI_SUBAGENT_LANG;
			else process.env.PI_SUBAGENT_LANG = old;
		}
	};

	test("EN：整段一个汉字都没有（批次头 + 每行 + 失败原因）", () => {
		const batch = [mk("a"), mk("b", { exitCode: 1, stopReason: "timeout" })];
		withLang("en", () => expect(buildPushText(batch, "all")).not.toMatch(/[\u4e00-\u9fa5]/));
		// 反例：默认中文必须还是中文，否则上一条在「全英文常量」下也绿
		withLang(undefined, () => expect(buildPushText(batch, "all")).toMatch(/[\u4e00-\u9fa5]/));
	});

	test("繁體：失败说「失敗」，不是「失败」", () => {
		withLang("zh-Hant", () => {
			const out = buildPushText([mk("a", { exitCode: 1, stopReason: "error" })], "all");
			expect(out).toContain("失敗");
		});
	});

	test("通知标题：三档在三语下都成立（标题是元组，不是写死的串）", () => {
		for (const kind of ["done", "recovered", "failed"] as const) {
			const tri = NOTIFY_STYLE[kind].title;
			withLang("en", () => expect(t(...tri)).not.toMatch(/[\u4e00-\u9fa5]/));
			withLang("zh-Hant", () => expect(t(...tri)).toBe(tri[1]));
			withLang(undefined, () => expect(t(...tri)).toBe(tri[0]));
		}
	});
});
