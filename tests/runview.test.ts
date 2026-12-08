/**
 * 状态栏的卡死判据必须与告警同源。
 *
 * 实测（2026-12-08 19:0x）：footer 显示「scout 卡 59s」，台账 `stuckAt=None`、
 * 告警一次没响 —— **界面说卡、告警不响**。根因是 `refreshStatusLineInner`
 * 优先读台账（`onDisk.get(id) ?? liveRuns.get(id)`），而台账是节流写的：
 * `lastTool` 会落后于内存。内存里工具还在跑（`toolBusy=true`，不判卡，告警不响是对的），
 * 台账里 `lastTool` 已被清掉（`stuckInfo` 算出卡，footer 误报）。
 *
 * 假警报比不显示更坏 —— 它会让人以为告警机制坏了。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { mergeRunView } from "../extensions/subagent/runs.ts";
import { stuckInfo } from "../extensions/subagent/stuck.ts";

const rec = (over: any = {}) => ({
	status: "running",
	agent: "scout",
	startedAt: Date.now() - 60_000,
	updatedAt: Date.now() - 60_000,
	lastEventTs: Date.now() - 60_000,
	lastTool: undefined as string | undefined,
	turns: 3,
	toolCalls: 3,
	idleWindowMs: 22_500,
	timeoutMs: 90_000,
	...over,
});

describe("mergeRunView：同进程的 run 以内存为准（台账是节流的）", () => {
	test("盘上丢了 lastTool、内存还在跑 → 合并不许判成卡", () => {
		const onDisk = rec({ lastTool: undefined, lastEventTs: Date.now() - 60_000 });
		const live = rec({ lastTool: "bash", lastEventTs: Date.now() - 2_000 });
		const merged = mergeRunView(onDisk as any, live as any)!;
		// 内存说工具刚动过 → 工具在跑、没超预算 → 不是卡
		expect(stuckInfo(merged as any).stuck).toBe(false);
	});

	test("status 仍以盘上为准（别的进程续跑会改它）", () => {
		const onDisk = rec({ status: "done" });
		const live = rec({ status: "running" });
		expect(mergeRunView(onDisk as any, live as any)!.status).toBe("done");
	});

	test("只有一边有时直接用那一边", () => {
		const live = rec({ status: "running" });
		expect(mergeRunView(undefined, live as any)).toBe(live);
		const disk = rec({ status: "done" });
		expect(mergeRunView(disk as any, undefined)).toBe(disk);
		expect(mergeRunView(undefined, undefined)).toBeUndefined();
	});

	test("两边都没有 lastTool、且静默超窗口 → 该判卡（不能为了修误报把真卡死也灭了）", () => {
		const merged = mergeRunView(
			rec({ lastTool: undefined, lastEventTs: Date.now() - 60_000 }) as any,
			rec({ lastTool: undefined, lastEventTs: Date.now() - 60_000 }) as any,
		)!;
		expect(stuckInfo(merged as any).stuck).toBe(true);
	});
});

describe("接线：footer 必须真的用它（纯函数对了但没接 = 白改）", () => {
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("refreshStatusLineInner 调 mergeRunView", () => {
		const at = src.indexOf("function refreshStatusLineInner");
		const body = src.slice(at, src.indexOf("\n}", at));
		expect(body).toContain("mergeRunView(onDisk.get(id), liveRuns.get(id))");
	});

	test("不许退回「优先读盘」那句（M248 的形态）", () => {
		expect(src).not.toContain("onDisk.get(id) ?? liveRuns.get(id)");
	});
});

describe("静默期也要把 lastTool 写出去（不然 footer 没东西可计时）", () => {
	// 探针实测（2026-12-08 12:56）：派 `sleep 12`，`tool_execution_start` 收到了
	// （toolName=bash），但之后 8 秒 `liveRuns` 里 `lastTool` 一直是空 ——
	// 因为 `syncRun` 有 2 秒写盘节流，而工具执行期间**一个事件都不发**，
	// 没有任何东西去触发下一次写入。footer 于是只能显示「思考中」。
	// 这与 2026-11-12「挂 82 分钟看不见」同源。
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("touch 支持 force 并把它传给 syncRun", () => {
		expect(src).toContain("const touch = (force = false) => {");
		expect(src).toContain("syncRun(undefined, force);");
	});

	test("tool_execution_start / end 都 force（起止那一刻界面必须立刻变）", () => {
		const at = src.indexOf('case "tool_execution_start"');
		const end = src.indexOf('case "tool_execution_end"');
		const afterEnd = src.indexOf("\n\t\t\t\t}", end);
		const startBlock = src.slice(at, end);
		const endBlock = src.slice(end, afterEnd > 0 ? afterEnd : end + 900);
		expect(startBlock).toContain("touch(true)");
		expect(endBlock).toContain("touch(true)");
	});
});
