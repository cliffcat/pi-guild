/**
 * 并发池：限流地跑完一组任务，一个任务炸了不丢兄弟的结论。
 *
 * 从 index.ts 抽出来（日志盲区收尾）：它是纯逻辑 + 两个注入点（错误记录、占位结果），
 * 抽成独立文件才能被单测直接调用 —— index.ts 是扩展入口，import 即注册工具，
 * 没法在单测里跑。行为契约见 tests/concurrency.test.ts。
 */
import { logMechanismError } from "./errlog.ts";
import { failureResult, type SingleResult } from "./result.ts";

export async function mapWithConcurrencyLimit<TIn, TOut extends SingleResult>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			// 异常不能抛给 Promise.all：一个任务炸了，其余 worker 会继续把剩下的
			// 全拉起来跑完，但 results 整个被丢弃 —— 兄弟任务的结论明明在
			// .out.json 里，模型手里却什么都没有，而且那些子进程还在烧 token。
			// 抛给调用方由它决定怎么呈现（这里只保证「不丢兄弟、不炸额度」）。
			results[current] = await fn(items[current], current).catch((err) => {
				// 带上归属（C9）：只记 index 的话，内部崩溃的机制错误无法归属到任何会话，
				// 而 feed 那条 run.end 写着「见 _errors.log」——两边对不上。
				const it = items[current] as { agent?: string; task?: string; cwd?: string };
				logMechanismError("mapWithConcurrencyLimit", err, {
					agent: it?.agent,
					task: it?.task,
					detail: { index: current, cwd: it?.cwd },
				});
				// **不 rethrow**。原来抛出去会让调用方整批 reject —— 兄弟任务的结论
				// 明明在 .out.json 里，模型手里却什么都没有。放一个占位错误结果，
				// 让「8 个里挂 1 个」表现为 `7/8 succeeded` + 一个带原因的失败块。
				return failureResult({
					agent: it?.agent ?? "?",
					agentSource: "unknown",
					task: it?.task ?? "",
					cwd: it?.cwd ?? ".",
					sessionId: "",
					stopReason: "crash",
					reason: err instanceof Error ? err.message : String(err),
				}) as TOut;
			});
		}
	});
	// allSettled：谁炸了不影响别人跑完，最后再把第一个错抛出去
	const settled = await Promise.allSettled(workers);
	const firstRejected = settled.find((r) => r.status === "rejected");
	if (firstRejected && firstRejected.status === "rejected") throw firstRejected.reason;
	return results;
}
