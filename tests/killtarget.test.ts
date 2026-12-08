/**
 * 刀 0：kill 目标的判定 —— 按台账里的 pid 精准定位。
 *
 * 接缝：`killTargets(runs, alivePids)` 是纯函数。
 * 抓得住：后台批次（不在 preemptedBatches）也能被杀；已退出的不入选。
 * 抓不住：信号真的发出（那是接线层的事）。
 */
import { describe, expect, test } from "bun:test";
import { killTargets, type KillTarget } from "../extensions/subagent/killtarget.ts";

const run = (o: Partial<KillTarget> & { sessionId: string }): KillTarget => ({
	agent: "pi-dev-team/reviewer",
	status: "running",
	pid: undefined,
	pgid: undefined,
	background: false,
	...o,
});

describe("killTargets：按台账 pid 找活着的进程", () => {
	test("后台批次（非抢占）有 pid 且活着 → 是目标", () => {
		const runs = [run({ sessionId: "s-bg", pid: 4242, pgid: 4242, background: true })];
		const targets = killTargets(runs, new Set([4242]));
		expect(targets).toHaveLength(1);
		expect(targets[0]!.sessionId).toBe("s-bg");
		expect(targets[0]!.pid).toBe(4242);
		// 杀的是进程组，不是单进程（detached 的孙进程也要跟着死）
		expect(targets[0]!.pgid).toBe(4242);
	});

	test("pid 在但进程已退 → 不是目标（不许对着死 pid 发信号）", () => {
		const runs = [run({ sessionId: "s-dead", pid: 9999, pgid: 9999, background: true })];
		expect(killTargets(runs, new Set())).toHaveLength(0);
	});

	test("无 pid 的老记录 → 不是目标（退化到内存表由接线层兜）", () => {
		const runs = [run({ sessionId: "s-old" })];
		expect(killTargets(runs, new Set([1234]))).toHaveLength(0);
	});

	test("status 非 running 的就算 pid 活着也不杀", () => {
		const runs = [run({ sessionId: "s-done", status: "done", pid: 42, pgid: 42 })];
		expect(killTargets(runs, new Set([42]))).toHaveLength(0);
	});

	test("多个活着的目标按 batchId 分组，一个都不漏", () => {
		const runs = [
			run({ sessionId: "s1", pid: 1, pgid: 10, batchId: "b1", background: true }),
			run({ sessionId: "s2", pid: 2, pgid: 10, batchId: "b1", background: true }),
			run({ sessionId: "s3", pid: 3, pgid: 30, batchId: "b2", background: true }),
		];
		const targets = killTargets(runs, new Set([1, 2, 3]));
		expect(targets).toHaveLength(3);
		expect(new Set(targets.map((t) => t.batchId))).toEqual(new Set(["b1", "b2"]));
	});
});
