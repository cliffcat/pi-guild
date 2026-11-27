/**
 * 段 A：插话抢占。
 *
 * 问题：前台 `subagent` 是一个占满整个 turn 的 tool call。steering 只在
 * turn 边界投放（`pi-agent-core/dist/agent-loop.js` 的 drain 点全在边界上），
 * 所以用户插话要憋到整批跑完才被读到。
 *
 * 解法：不碰内层的结算者（`runSingleAgentOnce` 的 try/finally 是单个子进程
 * 的生命周期，动它会让真结束时终态不写 —— 第一版栽在这里），而是在
 * `execute` **外层** race 一个「抢占 promise」：
 *
 *   await Promise.race([ runSubagentInvocation(...), ho.preempted ])
 *
 * race 一旦被抢占分支赢走，tool 提前返回 → turn 结束 → pi 立刻 drain
 * 用户那句 steering → 主 agent 当轮就读到。子进程照常跑，内层 finally
 * 照常结算 —— 只是「等结果的人」换了。
 *
 * 这里的纯逻辑：批次登记、poller 的 tick 判定、部分结果的组装。
 * I/O 与 pi 交互留在 index.ts 的接线层。
 */
import type { SingleResult } from "./result.ts";

/** 30 秒内的小批不值得抢 —— 白绕一圈，主 agent 还收到个「已转后台」。 */
const DEFAULT_PREEMPT_AFTER_MS = 30_000;

/** 200ms 一拍。远小于子 agent 的 turn 时长（实测中位 8s），这个精度够。 */
export const PREEMPT_POLL_MS = 200;

export function preemptAfterMs(): number {
	const n = Number(process.env.PI_SUBAGENT_PREEMPT_AFTER_MS);
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_PREEMPT_AFTER_MS;
}

/**
 * 段 A 总开关。`=0` 关抢占；判据写 `!== "0"` —— `Boolean("0")` 是 true，
 * 会把「关」读成「开」（与 `PI_SUBAGENT_STEER` 同款坑）。
 *
 * **按调用点读**，不在模块级捕获 —— 模块级捕获后关开关要重启进程，
 * 与「≤1 分钟止血」直接冲突。
 */
export const preemptEnabled = (): boolean => process.env.PI_SUBAGENT_PREEMPT !== "0";

/** 一个被登记的前台批次。 */
export interface ForegroundBatch {
	/** 派活时的批次号（台账 / wake 共用） */
	batchId: string;
	startedAt: number;
	/**
	 * 开批那一刻的 pending 水位。**边沿触发的基线**。
	 *
	 * 不记基线的话，「开批前就排着的 followUp」会让第一拍就判成 true，
	 * 等门槛一到就无条件抢占 —— 那正是 `tick` 想防的 F6。
	 * 有了基线，只有「比基线高」才算这个批次的新插话。
	 */
	baselinePending: boolean;
	/**
	 * 边沿触发的记号：上一拍 `hasPendingMessages()` 的值。
	 * **判据是「false → true 翻变」，不是「现在是 true」** ——
	 * `hasPendingMessages` 是水位（steering + followUp 合计），
	 * 开批前就排着的 followUp 会让「判水位」的版本在 30 秒整无条件抢占。
	 */
	sawPending: boolean;
}

const batches = new Map<string, ForegroundBatch>();

export function foregroundBatches(): ReadonlyMap<string, ForegroundBatch> {
	return batches;
}

export function registerForeground(batchId: string, startedAt: number, pendingAtStart = false): void {
	// 基线为 true 时，sawPending 也置 true —— 开批前就排着的那条不算「这个批次的新边沿」。
	batches.set(batchId, { batchId, startedAt, baselinePending: pendingAtStart, sawPending: pendingAtStart });
}

export function unregisterForeground(batchId: string): void {
	batches.delete(batchId);
}

/** 全清（session_shutdown / /reload 时用）。 */
export function clearForegroundBatches(): void {
	batches.clear();
}

/** 还有前台批次在跑吗（poller 是否该活着）。 */
export function hasForeground(): boolean {
	return batches.size > 0;
}

export interface TickDecision {
	/** 该抢占的 batchId 列表 */
	preempt: string[];
}

/**
 * 一拍 tick 的判定（纯函数，可单测）。
 *
 * 只返回**该抢**的批次，不动登记表 —— 摘除由调用方在 execute 真正返回后做
 * （抢占 ≠ 批次结束：子进程还在跑，要等它自己的 close）。
 */
export function tick(
	pendingNow: boolean,
	now: number,
	preemptAfter = preemptAfterMs(),
): TickDecision {
	const preempt: string[] = [];
	if (!pendingNow) {
		// 水位为 0：重置所有「见过」记号 —— 下一句插话仍是一条新边沿。
		for (const b of batches.values()) b.sawPending = false;
		return { preempt };
	}
	for (const b of batches.values()) {
		// 用调用方传进来的 `now`，不另取 Date.now() —— 「纯函数，可单测」这句话
		// 只有在门槛判定也吃参数时才成立。
		if (now - b.startedAt < preemptAfter) continue;
		if (b.sawPending) continue; // 上一拍已经抢过了
		b.sawPending = true;
		preempt.push(b.batchId);
	}
	return { preempt };
}

/**
 * 抢占时返回给模型的部分结果 —— **必须说清「本批未完成」**。
 *
 * 漏了 status / running 清单，模型会把部分结果当整批完成直接向用户汇报 ——
 * 比不抢更坏。
 */
export interface PartialResultInput {
	batchId: string;
	done: SingleResult[];
	running: { sessionId?: string; agent: string; task: string; startedAt?: number }[];
	elapsedText: (ms: number) => string;
	now: number;
}

export function partialResultText(i: PartialResultInput): string {
	const head =
		`⚠ 用户插话，本批已转后台（抢占，非失败）。已完成 ${i.done.length} 个、在跑 ${i.running.length} 个。\n` +
		`结果完成时会自动回推；要现在取用 subagent_collect({ sessionIds: [...] })。\n`;
	const donePart =
		i.done.length > 0
			? `\n已完成：\n${i.done
					.map((r) => `### [${r.agent}] completed\n<正文略，完整见 .out.json；sessionId=${r.sessionId}>`)
					.join("\n\n")}`
			: "";
	const runPart =
		i.running.length > 0
			? `\n仍在跑（等待回推，**不要当成本批已完成**）：\n${i.running
					.map(
						(r) =>
							`- ${r.agent} sessionId=${r.sessionId}（已跑 ${i.elapsedText(i.now - (r.startedAt ?? i.now))}）`,
					)
					.join("\n")}`
			: "";
	return `${head}${donePart}${runPart}`;
}
