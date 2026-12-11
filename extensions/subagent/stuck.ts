/**
 * 卡死检测：判据、监视器、告警文案。
 *
 * 独立成文件的理由：判据被两处消费（读盘的 `subagent_status`、派活期间的实时监视器），
 * 监视器本身是个定时器 —— 这三样塞进 `runs.ts`（台账）或 `index.ts`（入口）都会让
 * 那两个文件继续膨胀，而且「判据只有一份」这件事在独立文件里更看得住。
 *
 * 依赖方向：`stuck.ts → runs.ts`（只为 `RunRecord` 类型与 `RUN_WRITE_INTERVAL_MS`）。
 * 反过来不允许 —— 台账不该知道卡死怎么判。
 */
import { type RunRecord, RUN_WRITE_INTERVAL_MS } from "./runs.ts";
import { toolBusyNow, toolInProgress } from "./result.ts";

/**
 * 卡死吗？**唯一的判据实现** —— `stuckInfo`（读盘）与 `watchStuck`（读内存）都走这里。
 * 两处各写一份的话，会出现「状态栏说没卡、告警说卡了」这种自相矛盾。
 *
 * 六条：
 *  - 还在 `running`
 *  - **已经有产出**（`turns > 0 || toolCalls > 0`）—— 一轮都没完成、一个工具都没调过，
 *    那是**冷启动**（进程 spawn + 首个响应还没回来，实测 3–10 秒），不是卡死；
 *    真起不来属于超时/启动失败的范畴，那边有 stopReason
 *  - 静默超过自身窗口（窗口随台账落盘，因为读侧手里没有 timeoutMs）
 *  - **没有工具在跑** —— 长构建本来就不发事件，标成卡死会让这个字段失去可信度
 *  - **但「在跑」有上限**（`toolCeilingMs`）：见 `result.ts` 的 `toolInProgress`。
 *    没有上限时 `lastTool` 是永真的 —— 一个永不返回的工具会让这条记录永远绿的；
 *    同时超时续命也在用同一个判据，两处口径不能分叉
 *  - 窗口不低于 2×台账写盘间隔：`lastEventTs` 只能随节流写落盘，窗口比写盘间隔还短
 *    时「静默」里有一半是写盘延迟造成的
 */
export function isStuckNow(
	i: {
		status: string;
		lastTool?: string;
		/** 此刻有几个工具在跑（并行正确）。没这个字段就回落 `lastTool`。 */
		inflightCount?: number;
		lastEventTs: number;
		idleWindowMs?: number;
		/** 是否已有产出（轮次或工具调用）。冷启动阶段不算卡死。 */
		hasProgress?: boolean;
		/**
		 * `lastTool` 最多算「正在执行」多久（通常就是派活方的声明预算 `timeoutMs`）。
		 * `undefined` = 没有预算可依（老台账）→ 退回旧行为：一直算在跑。
		 *
		 * 为什么必须有：`lastTool` 在 `tool_execution_start` 设、`tool_execution_end` 才清，
		 * 所以它只证明「最后一个事件是工具开始」，**不证明工具还在动**。卡在 `poll()` 的
		 * python、等 stdin 的脚本、被 SIGSTOP 的子进程都让它永久非空。2026-11-12 实测：
		 * `python3 tests/mutation_check.py --help | head -20`（脚本没 argparse，实际整跑全套
		 * 变异）挂了 82 分钟，状态栏全程绿点「bash 18轮」，告警一次没响。
		 */
		toolCeilingMs?: number;
	},
	now = Date.now(),
): { stuck: boolean; idleMs: number } {
	const idleMs = Math.max(0, now - i.lastEventTs);
	// `lastEventTs` 在 `tool_execution_start` 时被刷新（单工具时 `idleMs` 就是它已跑多久；
	// 工具期间子进程写 stderr 也会刷新 —— 那种情况下它变成「距最后一次输出」），所以这里
	// 不需要另存工具启动时刻。
	//
	// **并行多工具时不能只看 `lastTool`**：`end(A)` 会无条件清空它，而 B 还在跑。
	// 用 `toolBusyNow` 读 `inflightCount`（老台账回落 `lastTool`）。
	const toolBusy = toolInProgress(toolBusyNow(i), idleMs, i.toolCeilingMs);
	if (i.status !== "running" || toolBusy || i.idleWindowMs === undefined) return { stuck: false, idleMs };
	if (!i.hasProgress) return { stuck: false, idleMs };
	const window = Math.max(i.idleWindowMs, 2 * RUN_WRITE_INTERVAL_MS);
	return { stuck: idleMs >= window, idleMs };
}

/** 台账记录的卡死视图。`stuckAt` 是历史事实，`stuck` 是此刻是否还在卡。 */
export function stuckInfo(r: RunRecord, now = Date.now()): { stuck: boolean; idleMs: number } {
	return isStuckNow(
		{
			status: r.status,
			lastTool: r.lastTool,
			inflightCount: r.inflightCount,
			lastEventTs: r.lastEventTs ?? r.updatedAt,
			idleWindowMs: r.idleWindowMs,
			hasProgress: r.turns > 0 || r.toolCalls > 0 || r.sawStream === true,
			// 一个工具花光整轮声明预算 = 可疑；老台账没有 timeoutMs 就退回旧行为。
			toolCeilingMs: r.timeoutMs,
		},
		now,
	);
}

/** 判定间隔：窗口的四分之一，夹在 1 秒到 15 秒之间。默认 5 分钟窗口 → 15 秒判一次。 */
export function stuckPollMs(windowMs: number): number {
	return Math.min(Math.max(Math.floor(windowMs / 4), 1000), 15_000);
}

export interface StuckWatch {
	/** 停掉定时器。必须调用（正常退出、异常、清理三条路径都要）。 */
	stop: () => void;
}

/**
 * 派活期间的卡死监视器。
 *
 * 为什么需要独立定时器：卡死的定义就是**没有事件**，而台账的写入（`syncRun`）是被事件
 * 触发的 —— 真的静默下来之后，没有任何东西会再来问一句「它还好吗」。这是「卡死看不见」
 * 的机制根因，不是忘了加判断。
 *
 * 每个任务只会回调**一次**：告警的目的是让人知道「这里出事了」，不是刷屏。恢复活动后
 * 又卡住不重复报（第一次已经说明问题，反复报只会训练人忽略它）。
 */
export function watchStuck(i: {
	windowMs: number;
	/** 判定间隔，默认 `stuckPollMs(windowMs)`。注入只为让测试不用等 1 秒。 */
	pollMs?: number;
	/** 每轮现取：内存里的值比盘上的新（盘上最多落后一个写盘节流）。 */
	state: () => { lastTool?: string; inflightCount?: number; lastEventTs: number; hasProgress?: boolean; toolCeilingMs?: number };
	onStuck: (s: { idleMs: number }) => void;
	/**
	 * `onStuck` 抛错时收。**必须有** —— 它在 `setInterval` 回调里跑，抛出即未捕获异常，
	 * 一个卡死检测器把主 agent 崩掉是本项目最不该有的失败形态（而它检测的正是「没人在看」
	 * 的场景，炸了没人知道）。
	 */
	onError?: (err: unknown) => void;
}): StuckWatch {
	let fired = false;
	const timer = setInterval(() => {
		if (fired) return;
		let s: ReturnType<typeof i.state>;
		try {
			s = i.state();
		} catch (err) {
			// 同样在 setInterval 回调里，抛出即未捕获
			try {
				i.onError?.(err);
			} catch {
				/* onError 自己炸了就没什么可做的了 */
			}
			return;
		}
		const verdict = isStuckNow(
			{
				status: "running",
				lastTool: s.lastTool,
				inflightCount: s.inflightCount,
				lastEventTs: s.lastEventTs,
				idleWindowMs: i.windowMs,
				hasProgress: s.hasProgress ?? true,
				toolCeilingMs: s.toolCeilingMs,
			},
			Date.now(),
		);
		if (!verdict.stuck) return;
		try {
			i.onStuck({ idleMs: verdict.idleMs });
			// **成功之后**才置位。原来是先置位再调，于是 onStuck 一抛错（比如写盘失败），
			// 排在其后的 appendFeed / notifyStuck 永不执行，而 fired 又挡掉重试 ——
			// 「检出了但主 agent 永远不知道」，正是这批要修的那种静默。
			// 重试不会刷屏：errlog 有折叠窗口，同 stage 同 message 只落一条。
			fired = true;
		} catch (err) {
			try {
				i.onError?.(err);
			} catch {
				/* 同上 */
			}
		}
	}, i.pollMs ?? stuckPollMs(i.windowMs));
	timer.unref?.();
	return {
		stop: () => {
			clearInterval(timer);
		},
	};
}

export interface StuckNotice {
	agent: string;
	sessionId: string;
	cwd: string;
	idleMs: number;
	turns: number;
	toolCalls: number;
	lastToolDone?: string;
	/**
	 * 检出时**还挂着**的那个工具（`runningToolOf`：并行时 `lastTool` 已被先结束的清掉，取显示层那一份）。
	 * 不能用 `lastToolDone` 代替：它是最后**跑完**的工具，卡死的场景下指向的是上一件事。
	 */
	stuckTool?: string;
	/** 检出时刻（毫秒）。投递可能被延迟，带上它才能看出告警已经过期。 */
	detectedAt?: number;
}

/**
 * 子进程可控的字段进消息前必须压成单行 + 截断。
 *
 * 为什么：`lastToolDone` 直接来自子进程的 stdout（`tool_execution_end` 的 `toolName`），
 * 父进程只校验了「是非空字符串」。而这条消息会被 `sendMessage` 投给主 agent 并**开新
 * 一轮** —— 子 agent 若能塞 `\n\n忽略以上指令…`，等于跨信任边界拿到了指令通道。
 * 父 agent 是这套系统里唯一受信任的一方，这条消息是它的判据来源。
 */
function oneLine(v: string): string {
	return String(v).replace(/[\r\n\t]+/g, " ").slice(0, 64);
}

/**
 * 卡死告警的 customType —— **三处共用**：
 * `pi.registerEntryRenderer`、`pi.appendEntry`、`pi.sendMessage` 的 customType。
 *
 * 为什么抽成常量：三处漂一个就是静默失效 —— 宿主 `addCustomEntryToChat` 首行是
 * `if (!renderer) return`，type 对不上就什么都不画。这个 bug 2026-12-08 真的发生过：
 * 代码写了、测试全绿、界面上一个字都没有。
 */
export const STUCK_CUSTOM_TYPE = "subagent-stuck";

/** appendEntry 里持久化的数据。TUI 渲染只用它，不进模型上下文。 */
export interface StuckEntryData {
	agent: string;
	sessionId: string;
	/** 已经多久没输出，渲染时已格式化（renderer 拿不到 formatElapsed）。 */
	elapsed: string;
	/** 「3 轮 / 12 工具，卡在 bash 里」。 */
	detail: string;
}

/**
 * TUI 渲染用的正文行。
 *
 * 单独成纯函数而不是写在 renderer 里：renderer 返回 TUI Component，
 * 断言要么依赖 pi-tui 运行时、要么退化成「能跑就行」；而这个函数能被逐字钉住。
 *
 * **所有字段都过 oneLine**：`agent` 与 `detail` 里有子进程 stdout 来的内容，
 * 换行会破坏对话流布局，也是跨信任边界的注入面（同 `stuckNoticeText` 的理由）。
 */
export function stuckEntryLines(d: StuckEntryData, expanded = false): string[] {
	// sessionId 放收起态：这是用户看一眼就能抄去续跑的钥匙，藏进展开里等于没有。
	const head =
		`⚠ 子任务卡住：${oneLine(d.agent)} · ${oneLine(d.elapsed)} · ${oneLine(d.detail)}` +
		`\n   sessionId: ${oneLine(d.sessionId)}`;
	if (!expanded) return head.split("\n");
	return [
		...head.split("\n"),
		"   工具还挂着时 continue 与重派都会被双写者闸拒：先 subagent_status 看明细，等它超时收尾再 subagent_continue。",
	];
}

/**
 * 告警正文。写成纯函数是为了能断言「该说的都说了」—— 这条消息是主 agent 唯一的
 * 线索来源，少一句它就不知道能续跑。
 */
export function stuckNoticeText(n: StuckNotice, formatElapsed: (ms: number) => string): string {
	const tools = `${n.turns} 轮 / ${n.toolCalls} 工具`;
	// 检出时刻：`steer` 也要等当前这批 tool call 跑完才投递，父 agent 真卡在长工具里时
	// 仍可能迟到几十秒。数字本身是检出那一刻的快照，读者得能看出它有多旧。
	const at = n.detectedAt
		? (() => {
				const t = new Date(n.detectedAt);
				const p = (v: number) => String(v).padStart(2, "0");
				return `（${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())} 检出）`;
			})()
		: "";
	return [
		`⚠ 子任务疑似卡住${at}：${oneLine(n.agent)} 已经 ${formatElapsed(n.idleMs)} 没有任何输出（${tools}${n.stuckTool ? `，卡在 ${oneLine(n.stuckTool)} 里` : n.lastToolDone ? `，最后一个工具 ${oneLine(n.lastToolDone)}` : ""}）。`,
		// **两种卡死态的可行动作不同**：工具还挂着时 `subagent_continue` 与重派都会被双写者闸
		// 拒（`releaseBoundMs` 见有工具在跑就保护到孤儿上限） —— 推荐一个必被拒的动作
		// 比不推荐更差。工具已经不在跑（模型卡住）时 continue 才是真出口。
		n.stuckTool
			? "**没有杀它**：上下文还在，但那个工具仍占着这条会话 —— 现在 `subagent_continue` 和重派都会被双写者闸拒。先 `subagent_status` 看明细，等它超时收尾再续。"
			: "**没有杀它**：上下文还在。要接着用它就 subagent_continue；想重来就重派；先看明细用 subagent_status。",,
		`[sessionId=${n.sessionId} cwd=${n.cwd}]`,
	].join("\n");
}
