/**
 * 批次登记的释放判据。
 *
 * 抽成独立文件不是为了「整洁」，是为了**能被单测真正跑到**。
 * 之前这段逻辑写在 `index.ts` 里（扩展入口，import 即注册工具，单测跑不起来），
 * 于是测试只能「在本地重新实现一遍同样的逻辑再断言它」—— 那种测试把产品代码
 * 换回有 bug 的旧实现也照样绿，是假绿（评审 C3 点名）。
 *
 * 两张表由调用方注入，本模块不碰全局。
 */

export interface ReleaseMaps {
	/** 批次 → 还没回来的成员 sessionId */
	backgroundBatches: Map<string, Set<string>>;
	/** 已被抢占、仍在后台跑的批次 */
	preemptedBatches: Set<string>;
}

/**
 * 这批还有没有人在跑。没有就从 `preemptedBatches` 摘掉。
 *
 * **判据是 `backgroundBatches`，不是 `liveRuns` 的 status**：
 * - `backgroundBatches` 是专门为「还有谁没回来」维护的集合 —— `firePreempt`
 *   登记全量、成员回来时摘一个，空了才是真的都回来了。
 * - `liveRuns` 的 `status` 是旁证：`persistRun` 在进程 close 时写终态，
 *   多个成员在同一个事件循环 tick 内 close 时，先跑的那个 `onTaskDone`
 *   看到的另外两个可能**已经是 done** —— 旁证提前变真，会误判「都回来了」。
 *
 * 但**旁证提前变真只会在同一个 tick 内**：不同 tick 的 close 之间微任务会先排干，
 * 那时后两个仍是 running。所以旧判据在大多数时序下是对的，只是有个窄窗口。
 * 这个窗口真实存在、值得堵，但**不要把它当成「某次丢结论」的根因** ——
 * 那次丢结论的真正原因没定位到（见 `docs/真机验收记录.md` §4.1 的更正）。
 */
export function releasePreemptedIfDrained(batchId: string, maps: ReleaseMaps): void {
	const pending = maps.backgroundBatches.get(batchId);
	if (pending && pending.size > 0) return;
	if (pending) maps.backgroundBatches.delete(batchId);
	maps.preemptedBatches.delete(batchId);
}

/**
 * 强制释放（批次收口时兜底）。
 *
 * 为什么需要它：`releasePreemptedIfDrained` 依赖 `backgroundBatches` 被正确摘空，
 * 而摘空发生在 `queueWake` 里 —— 那是**可选路径**：
 * - 成员 `fn` 抛错 → `mapWithConcurrencyLimit` 返回 `sessionId: ""` 的失败结果
 *   → 并行路径的 `onTaskDone` 根本不会被调 → 该成员永远留在登记表里
 * - `collect({waitMs})` 抢先交付 → `queueWake` 被 `deliveredSessions` 挡掉
 *   （虽然摘登记已经移到早退之前，但别的可选路径还在）
 *
 * 把「不变量」挂在「推送成功」这种可选路径的副作用上，等于没有不变量。
 * 所以批次 settle 时无条件调这个：那时全批必然已终态。
 */
export function forceReleaseBatch(batchId: string, maps: ReleaseMaps): void {
	maps.backgroundBatches.delete(batchId);
	maps.preemptedBatches.delete(batchId);
}
