/**
 * 刀 2：parallel 默认后台的判据（纯函数）。
 *
 * 接缝：`effectiveBackground(params, hasUI)`。
 * 抓得住：多成员 + 有 UI → 后台；单成员 / 无 UI / 显式 false → 保持同步。
 * 抓不住：真机回推时序（那是 queueWake 的事）。
 */
import { describe, expect, test } from "bun:test";
import { effectiveBackground } from "../extensions/subagent/dispatchmode.ts";

describe("effectiveBackground：parallel 默认后台（治得彻底 = >1）", () => {
	test("4 个成员 + 有 UI → 后台", () => {
		expect(effectiveBackground({ tasks: [{}, {}, {}, {}] }, true)).toBe(true);
	});

	test("2 个成员 + 有 UI → 后台（档 A，不是折中的 >2）", () => {
		expect(effectiveBackground({ tasks: [{}, {}] }, true)).toBe(true);
	});

	test("单成员（single 模式）→ 同步，保持抢占可用", () => {
		expect(effectiveBackground({ agent: "reviewer", task: "x" }, true)).toBe(false);
	});

	test("无 UI（pi -p / 桥）→ 同步，那里没有回推通道", () => {
		expect(effectiveBackground({ tasks: [{}, {}, {}] }, false)).toBe(false);
	});

	test("显式 background:false → 尊重，保持同步", () => {
		expect(effectiveBackground({ tasks: [{}, {}], background: false }, true)).toBe(false);
	});

	test("显式 background:true → 后台", () => {
		expect(effectiveBackground({ agent: "reviewer", task: "x", background: true }, true)).toBe(true);
	});

	test("chain 模式不默认后台（后台不支持 chain）", () => {
		// **必须带 tasks 才打得死**：只给 `{chain:[{},{}]}` 时 `tasks.length ?? 0 = 0`，
		// `0 > 1` 本来就 false，删掉 chain 分支照样绿（评审实测：7 pass / 0 fail）。
		// chain + tasks 同时传时，chain 先拦（false），删掉就变 true。
		expect(effectiveBackground({ chain: [{}, {}], tasks: [{}, {}] }, true)).toBe(false);
	});
});
