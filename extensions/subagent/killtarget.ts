/**
 * kill 目标判定：从台账的 running 记录里挑出「有 pid 且进程还活着」的。
 *
 * 独立成文件是因为它是纯函数 —— 现有 `killPreemptedBatches` 靠源码文本断言，
 * 行为无法单测。这里把「选谁杀」抽出来，接线层只负责按 pid 发信号。
 *
 * 不依赖 `preemptedBatches`：后台批次从没被抢占过，也必须能杀（用户报的现场）。
 */
import type { RunStatus } from "./runs.ts";

export interface KillTarget {
	sessionId: string;
	batchId?: string;
	agent: string;
	status: RunStatus;
	pid?: number;
	pgid?: number;
	background?: boolean;
}

/**
 * `alivePids` 由接线层给出（`process.kill(pid, 0)` 探活的结果）。
 * 传进来而不是在这里探活，是为了保持纯函数、可单测。
 */
export function killTargets(runs: readonly KillTarget[], alivePids: ReadonlySet<number>): KillTarget[] {
	return runs.filter(
		(r) => r.status === "running" && typeof r.pid === "number" && alivePids.has(r.pid),
	);
}

/**
 * 杀前校验：这个 pid 还是我们的吗？
 *
 * 台账里的 pid 是 spawn 那一刻的数字。进程死后内核会把号复用，而台账可能还停在
 * running（`close` 不触发的那一格：子进程退了、detached 组里还有孙进程）。
 * 此时 `process.kill(-pid, SIGTERM)` 打的是**一个无关进程的整组**。
 *
 * detached 的子进程自己是组长，`ps -o pgid=` 必须等于 pid。对不上 = 被复用 = 不杀。
 * `actualPgid` 由接线层 `ps` 拿到（这里不碰 I/O，保持纯函数）。
 */
export function pidLooksOurs(i: {
	pid: number;
	pgid?: number;
	actualPgid: number | undefined;
}): boolean {
	if (!Number.isInteger(i.pid) || i.pid <= 0) return false;
	// 进程已不存在
	if (i.actualPgid === undefined) return false;
	// 非 detached：没有组信息可校，退化为「pid 活着」（接线层已用 kill(pid,0) 验过）
	if (i.pgid === undefined) return true;
	// detached：pid 必须仍是自己那个组的组长
	return i.actualPgid === i.pgid;
}
