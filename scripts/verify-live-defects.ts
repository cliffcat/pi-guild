#!/usr/bin/env bun
// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`verify-live-defects.ts —— 直调源码验证 D3a/D4/D5 的关键判据（只读，不改任何文件）\n用法：无参数。输出每条断言 ✓/✗，有 ✗ 时 exit 1。`);
	process.exit(0);
}

import { toolBusyNow, bumpInflight } from "../extensions/subagent/result.ts";
import { releaseBoundMs, ORPHAN_MAX_AGE_MS, IDLE_RELEASE_MS } from "../extensions/subagent/runs.ts";
import { stuckInfo } from "../extensions/subagent/stuck.ts";
import { ChildSlots } from "../extensions/subagent/agents.ts";
import { shouldOverflow } from "../extensions/subagent/overflow.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail = ""): void {
	if (cond) pass++;
	else fail++;
	console.log((cond ? "✓ " : "✗ ") + name + (detail ? " — " + detail : ""));
}

// D3a：并行下 end(A) 后仍算忙
ok("D3a 并行：inflight=1 + lastTool 已清 → 仍算忙", toolBusyNow({ inflightCount: 1, lastTool: undefined }) === true);
ok("D3a 归零：inflight=0 → 不算忙", toolBusyNow({ inflightCount: 0, lastTool: "bash" }) === false);
ok("D3a 老台账回落：无 inflightCount → 看 lastTool", toolBusyNow({ lastTool: "bash" }) === true);
ok(
	"D3a 占位：B 在跑 → 85 分钟宽限",
	releaseBoundMs({ inflightCount: 1, turns: 2 }) === ORPHAN_MAX_AGE_MS,
	"拿到 " + releaseBoundMs({ inflightCount: 1, turns: 2 }) / 60000 + " 分钟",
);
ok("D3a 占位：没工具在跑 → 10 分钟", releaseBoundMs({ inflightCount: 0, turns: 2 }) === IDLE_RELEASE_MS);
ok("D3a 计数：并行 2 → end 一个仍为 1", bumpInflight(bumpInflight(bumpInflight(undefined, 1), 1), -1) === 1);

// D4：sawStream 参与判卡
const mk = (o: any = {}) =>
	({
		status: "running",
		lastEventTs: 0,
		idleWindowMs: 60_000,
		startedAt: 0,
		updatedAt: 0,
		attempts: 1,
		failures: 0,
		sessionId: "s",
		agent: "w",
		task: "t",
		cwd: "/",
		turns: 0,
		toolCalls: 0,
		...o,
	}) as any;
ok("D4 冷启动（无 sawStream）→ 不判卡", stuckInfo(mk(), 10 * 60_000).stuck === false);
ok("D4 流式过 + 静默超窗 → 判卡", stuckInfo(mk({ sawStream: true }), 61_000).stuck === true);

// D5：后台上限
const s = new ChildSlots(4);
ok(
	"D5 后台第 4 个被拒",
	s.acquire("background") && s.acquire("background") && s.acquire("background") && !s.acquire("background"),
	"size=" + s.size + " bg=" + s.backgroundSize,
);
ok("D5 3 后台后前台仍可拿槽", s.acquire("foreground") === true);
ok(
	"D5 后台不借溢出槽",
	shouldOverflow({ slotsUsed: 4, maxChildren: 4, preemptedBatches: 1, overflowUsed: 0, limit: 4, kind: "background" }) === false,
);
ok(
	"D5 前台可借溢出槽",
	shouldOverflow({ slotsUsed: 4, maxChildren: 4, preemptedBatches: 1, overflowUsed: 0, limit: 4, kind: "foreground" }) === true,
);

console.log("\n" + pass + " pass / " + fail + " fail");
process.exit(fail === 0 ? 0 : 1);
