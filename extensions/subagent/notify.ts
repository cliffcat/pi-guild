/**
 * 播报：桌面通知 / 提示音 / 跨端投递。
 *
 * 官方契约把「通知」与「工具行为」分开要求（非交互模式也要能用、渲染与行为
 * 解耦）。这里是纯旁路：通知失败永远不影响任务成败。
 */
import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type SingleResult, isFailedResult } from "./result.ts";
import { logMechanismError, peekMechanismErrors, redactForContext, takeDroppedCount, takeMechanismErrors } from "./errlog.ts";
import { appendFeed, makeFeedEntry } from "./feed.ts";
import { t } from "./lang.ts";

/** osascript / afplay 都是 macOS 专属。非 macOS 不发系统通知，但派活照常。 */
const CAN_NOTIFY = process.platform === "darwin";

// ===== 跨端播报 =====
// 能力给全，默认不吵：notify=off 时不推。终端是主场景，TUI 已经能看到实时进度。
// 集成点：默认在 pi 域内找 channel-sender.mjs（一个导出 sendToChannel 的 ESM 模块），
// 找不到就静默降级成「只发系统通知」。要指到别处就设 PI_CHANNEL_SENDER。
export const CHANNEL_SENDER_PATH =
	process.env.PI_CHANNEL_SENDER ?? path.join(os.homedir(), ".pi", "agent", "channel-sender.mjs");

export type ChannelSender = {
	sendToChannel: (opts: {
		from: string;
		to: string;
		target?: string;
		text: string;
		hops?: number;
		silent?: boolean;
		source?: string;
	}) => { ok: boolean; error?: string };
};

let channelSender: ChannelSender | null | undefined;

export async function getChannelSender(): Promise<ChannelSender | null> {
	if (channelSender !== undefined) return channelSender;
	try {
		channelSender = (await import(CHANNEL_SENDER_PATH)) as ChannelSender;
	} catch {
		channelSender = null;
	}
	return channelSender;
}

/** AppleScript 字符串转义：反斜杠与双引号。 */
export function escapeAppleScript(s: string): string {
	return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * macOS 通知中心。notifyChannel 默认走这里：终端是主场景，不依赖其它桥是否在跑。
 * detached + unref，通知发完就散，不拖住子任务返回。
 */
export type NotifyKind = "done" | "recovered" | "failed";

/** 三态三声：失败低沉、恢复轻快、一次成功清脆。听一耳朵就知道是哪档。 */
// 标题是 [简体, 繁體, english]：语言按调用点读，所以拆元组传给 `t()`，不能在模块级定成一个串。
export const NOTIFY_STYLE: Record<NotifyKind, { title: [string, string, string]; sound: string }> = {
	done: { title: ["pi 子任务 · 完成", "pi 子任務 · 完成", "pi subagent · done"], sound: "Glass" },
	recovered: { title: ["pi 子任务 · 续跑", "pi 子任務 · 續跑", "pi subagent · recovered"], sound: "Ping" },
	failed: { title: ["pi 子任务 · 失败", "pi 子任務 · 失敗", "pi subagent · failed"], sound: "Basso" },
};

export async function pushDesktopNotification(text: string, kind: NotifyKind): Promise<boolean> {
	if (!CAN_NOTIFY) return false;
	// 先截断再转义：反过来的话 slice 可能切在 `\\"` 中间，整句 AppleScript 语法错误。
	const body = escapeAppleScript(text.replace(/\s*\n\s*/g, " · ").slice(0, 240));
	const { title, sound } = NOTIFY_STYLE[kind];
	const heading = escapeAppleScript(t(...title));
	// 声音走 afplay 单独播，不挂在通知上：macOS 26 起 osascript 的 `sound name`
	// 经常被静默忽略（横幅出来但没声），而 afplay 与通知权限无关，一定响。
	playSound(sound);
	const script = `display notification "${body}" with title "${heading}"`;
	// 不用 detached：osascript 只需 0.12s，同步等它投递完再返回。
	// 扔到后台时会被系统延迟调度（Script Editor 冷启动），通知比状态栏还晚。
	return await new Promise<boolean>((resolve) => {
		const proc = spawn("osascript", ["-e", script], { stdio: "ignore" });
		// 看退出码：语法错 / 无权限时 osascript 也正常退出进程但 code != 0，
		// 旧实现无条件 resolve(true)，会把「没发出去」报成「发了」—— 而
		// `notify.attempt` 那条观察期判据就是靠这个布尔值答「播报送达没」。
		proc.on("close", (code) => resolve(code === 0));
		proc.on("error", () => resolve(false));
	});
}

/**
 * 播提示音。/System/Library/Sounds 下的系统音，不依赖通知中心。
 * detached + unref：afplay 不等播完就撒手，不拖住子任务返回。
 */
export function playSound(name: string): void {
	try {
		const proc = spawn("afplay", [`/System/Library/Sounds/${name}.aiff`], { stdio: "ignore", detached: true });
		proc.on("error", (err) => {
			// 这是「播报没响」最直接的原因（afplay 不在 / 声音文件缺）。
			// 播报本身不能因此失败，但必须留痕，否则只能靠人去猜。
			logMechanismError("playSound", err, { detail: { sound: name } });
		});
		proc.unref();
	} catch {
		/* ignore */
	}
}

/** ctx.ui 在 tool 返回后可能已经失效；播报失败不能牵连任务。 */
export function safeNotify(ui: ExtensionUIContext | null, text: string, level: "info" | "warning" | "error" = "warning"): void {
	try {
		ui?.notify(text, level);
	} catch (err) {
		// 以前这里是 `catch {}` —— 用户报「任务跑完了但我没收到通知」时四层里
		// 零证据。ctx.ui 在 tool 返回后失效是已知坑，必须留痕。
		logMechanismError("ui-notify", err, { detail: { level, chars: text.length } });
	}
}

/** 推一条到指定目的地。terminal = 系统通知，其余走跨端 spool。 */
export async function pushSummary(
	text: string,
	channel: string,
	ui: ExtensionUIContext | null,
	kind: NotifyKind,
	/**
	 * 本次播报涉及哪些 run。**必填** —— 观察期「告警送到没」的判据靠它与
	 * `run.stuck` 做 join（那条带 `runId`），没有就只能按时间窗瞎猜，并发批次无法归属。
	 */
	runIds: string[] = [],
): Promise<void> {
	if (channel === "terminal") {
		// 系统通知不经过 spool，即使当前就在终端也能发
		const ok = await pushDesktopNotification(text, kind);
		// 桌面渠道也要留痕：它是最常用的那一条（`notify` 默认就是它），
		// 只记失败的话「播报到底发出去没」在默认配置下仍然答不出。
		appendFeed(
			makeFeedEntry({
				kind: "notify.attempt",
				actor: "subagent",
				target: "terminal",
				summary: `channel=terminal from=desktop ok=${ok} chars=${text.length} runs=${runIds.slice(0, 3).join(",")}`,
				runId: runIds[0],
			}),
		);
		if (!ok) {
			logMechanismError("notify-terminal", new Error("osascript 不可用"), { detail: { chars: text.length } });
			safeNotify(ui, "子任务播报失败: osascript 不可用");
		}
		return;
	}
	const from = process.env.PI_CHANNEL || "terminal";
	if (from === channel) return; // spool 不允许发给自己
	const sender = await getChannelSender();
	const res = sender?.sendToChannel({ from, to: channel, target: "self", text, source: "subagent", silent: true });
	// **成功也要留痕**。观察期的「跳端播报」判据只能靠这一条：下面那个
	// `notify-channel` 只在失败时记，成功是静默路径 —— 而「播报到底有没有发出去」
	// 正是那条判据问的。失败情况记 `ok=false`，比“只有失败才有日志”能分辨的事多。
	appendFeed(
		makeFeedEntry({
			kind: "notify.attempt",
			actor: "subagent",
			target: channel,
			summary: `channel=${channel} from=${from} ok=${res?.ok === true} chars=${text.length} runs=${runIds.slice(0, 3).join(",")}`,
			// 关联字段：让这行能与 `run.stuck`（带 runId）join 回去
			runId: runIds[0],
		}),
	);
	if (!res?.ok) {
		logMechanismError("notify-channel", new Error(res?.error ?? "channel-send 不可用"), {
			detail: { channel, chars: text.length, from },
		});
		safeNotify(ui, `子任务播报未送达 ${channel}: ${res?.error ?? "channel-send 不可用"}`);
	}
}

/** 批次汇总文案。短，适合念出来。 */
export function buildPushText(results: SingleResult[], mode: "critical" | "all", drainMechanism = false): string {
	const total = results.length;
	const failed = results.filter(isFailedResult);
	const ok = total - failed.length;
	const rows = results.map((r) => {
		if (!isFailedResult(r))
			return t(`· ${r.agent} 完成，${r.usage.turns} 轮`, `· ${r.agent} 完成，${r.usage.turns} 輪`, `· ${r.agent} done after ${r.usage.turns} turn(s)`);
		const why =
			r.stopReason === "timeout"
				? t("超时", "逾時", "timed out")
				: r.stopReason === "aborted"
					? t("中断", "中斷", "aborted")
					: t("失败", "失敗", "failed");
		const step = r.lastTool ? ` @ ${r.lastTool}` : "";
		return t(`· ${r.agent} ${why}${step}，${r.usage.turns} 轮`, `· ${r.agent} ${why}${step}，${r.usage.turns} 輪`, `· ${r.agent} ${why}${step}, ${r.usage.turns} turn(s)`);
	});
	const head = failed.length
		? t(
				`子任务 ${ok}/${total} 完成，${failed.length} 个未完成`,
				`子任務 ${ok}/${total} 完成，${failed.length} 個未完成`,
				`subagents ${ok}/${total} done, ${failed.length} not done`,
			)
		: t(`子任务 ${ok}/${total} 全部完成`, `子任務 ${ok}/${total} 全部完成`, `subagents ${ok}/${total} done`);
	// critical 只报未完成的，all 报全部
	const body = mode === "critical" ? rows.filter((_, i) => isFailedResult(results[i])) : rows;
	// 配错（roleModels / modelBaseline）在成功的任务上也要看得见 —— 后台模式的回投
	// 只有这条路，不接的话配了不生效永远查不到。
	const notes = results.map((r) => mechanismNote(r, drainMechanism)).filter(Boolean).join("");
	return [head, ...body].join("\n") + notes;
}

export function mechanismNote(r: SingleResult, drain = true): string {
	// 无 sessionId 时**必须直接返回**：`takeMechanismErrors(undefined)` 会把缓冲区
	// 里全部可上报的错误取走并删除 —— 真正该看到它们的那个任务就永远看不到了。
	// 这是证据丢失，不只是噪音。
	if (!r.sessionId) return "";
	const errs = drain ? takeMechanismErrors(r.sessionId) : peekMechanismErrors(r.sessionId);
	// 环形缓冲溢出丢过条目（C2）：主 agent 要知道「这里不是全部」。
	const dropped = drain ? takeDroppedCount() : 0;
	if (errs.length === 0 && dropped === 0) return "";
	// 按 stage + message 合并：重试会产生两条内容完全相同的 child-startup
	// （首次 + 重试各一次），逐条列出来只是噪音，合成 `×2` 才看得出「试过一次」。
	type Group = { stage: string; message: string; count: number };
	const grouped = new Map<string, Group>();
	for (const e of errs) {
		const k = `${e.stage}\u0000${e.message}`;
		const g = grouped.get(k);
		if (g) g.count++;
		else grouped.set(k, { stage: e.stage, message: e.message, count: 1 });
	}
	const list = [...grouped.values()];
	// errs 为空但 dropped>0：只说丢弃事实，不印「0 条」的空标题
	const head = errs.length > 0 ? `\n\n[机制错误 ${errs.length} 条 · 详见 subagent-runs/_errors.log]` : "";
	const body = list
		.slice(0, 3)
		.map((g) => {
			const times = g.count > 1 ? ` ×${g.count}` : "";
			// 保尾不保头：机制报错的关键信息（行号、文件名、errno）几乎都在尾部，
			// 从头截 100 正好把它们削掉（「失败归因在传递链上被削薄」）。
			const msg = redactForContext(g.message).replace(/\s+/g, " ");
			return `\n· ${g.stage}${times}: ${msg.length > 100 ? `…${msg.slice(-97)}` : msg}`;
		})
		.join("");
	const more = list.length > 3 ? `\n· …还有 ${list.length - 3} 类` : "";
	const droppedNote = dropped > 0 ? `\n· （另有 ${dropped} 条在缓冲溢出时丢弃，见 _errors.log）` : "";
	return head + body + more + droppedNote;
}

/** 按 notify 开关决定是否推。fire-and-forget，不阻塞子任务返回。 */
export function maybeNotify(
	mode: "off" | "critical" | "all" | undefined,
	channel: string | undefined,
	results: SingleResult[],
	ui: ExtensionUIContext | null,
	/** 后台回投 = true（结果正文再没人拼了，机制注记只能靠通知带走）。前台必须 false。 */
	drainMechanism = false,
): void {
	const effective = mode ?? defaultNotifyMode();
	if (effective === "off" || results.length === 0) return;
	const failed = results.some(isFailedResult);
	if (effective === "critical" && !failed) return;
	// 三态三声：有恢复的就报恢复（Ping），否则失败 / 完成。
	const kind: NotifyKind = failed ? "failed" : results.some((r) => r.recovered) ? "recovered" : "done";
	void pushSummary(
		buildPushText(results, effective, drainMechanism),
		channel ?? "terminal",
		ui,
		kind,
		results.map((r) => r.sessionId),
	);
}

/**
 * 一行状态栏，只反映本批任务。
 * 状态从**台账文件**读而不是内存 liveRuns：续跑可能由另一个 pi 进程发起，
 * 内存里那条会永远停在 failed。文件是跨进程的真相。
 */
/**
 * 播报的默认档位按运行场景定，不是一刀切。
 *
 * - 有 TTY = 人坐在终端前 → 默认 all，干完响一声
 * - 无 TTY = 语音端（app 用管道读 JSON）或 voice-task 的后台 pi（输出落日志）
 *   → 默认 off，结果回给主 agent，由它整合后自己汇报（终端写字 / TTS 口播），
 *     子 agent 再播一遍就是重复
 *
 * 显式传 notify 永远覆盖这个默认。
 */
export function defaultNotifyMode(): "off" | "all" {
	if (!CAN_NOTIFY) return "off";
	return process.stdout.isTTY ? "all" : "off";
}
