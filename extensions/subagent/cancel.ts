/**
 * 取消（cancelled）目标的纯选择逻辑。
 *
 * 只选本父会话里仍在跑的记录：旧 `/kill-subagents` 路径读全局台账 pid 全杀，
 * 模型可调的取消工具绝不能沿用那条（会把别的窗口/项目的任务一起杀掉）。
 */
import type { RunRecord } from "./runs.ts";

export interface CancelSelection {
	/** 明确点名的 sessionId（可空；靠 batchId 整批取消） */
	sessionIds?: readonly string[];
	/** 整批取消的批次号 */
	batchId?: string;
	/** 父会话作用域；undefined = 不限制（只给旧命令/测试用） */
	parentSessionId?: string;
}

/** 不给任何目标（既没 sessionIds 也没 batchId）时返回空 —— 不做「取消全部」的默认。 */
export function selectCancelTargets(runs: readonly RunRecord[], sel: CancelSelection): RunRecord[] {
	const ids = new Set(sel.sessionIds ?? []);
	if (ids.size === 0 && !sel.batchId) return [];
	return runs.filter(
		(r) =>
			r.status === "running" &&
			(sel.parentSessionId === undefined || r.parentSessionId === sel.parentSessionId) &&
			((sel.batchId !== undefined && r.batchId === sel.batchId) || ids.has(r.sessionId)),
	);
}
