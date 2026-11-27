/**
 * `buildPushText` 决定 critical 档到底推什么、以及汇总计数。
 * QA 审查里它的两个变异体都存活（critical 不过滤、计数 +1），因为它一直零测试。
 * 纯函数、零 I/O，测试成本几乎为零。
 */
import { describe, expect, test } from "bun:test";
import { buildPushText } from "../extensions/subagent/notify.ts";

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
