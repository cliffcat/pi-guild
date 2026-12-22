/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { execFileSync, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type ExtensionUIContext,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	type Theme,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { t } from "./lang.ts";
import {
	defaultNotifyMode,
	maybeNotify,
	pushSummary,
	safeNotify, mechanismNote } from "./notify.ts";
import {
	filterRunsForSession,
	keepWatchingRuns,
	statusFocus,
	teamSummaryLine,
	renderStatusBlock,
	renderStatusHeader,
	renderRunHeadRow,
	renderSubagentCall,
	renderSubagentResult,
	shouldShowScope,
	sortRunsForDisplay,
	runningToolOf,
} from "./render.ts";
import {
	RUN_DIR,
	activeScopes,
	releaseBoundMs,
	RUN_WRITE_INTERVAL_MS,
	type RunRecord,
	type StoredOutput,
	describeRunState,
	formatElapsed,
	liveRuns,
	mergeRunView,
	parityMissing,
	loadRun,
	MAX_TIMEOUT_MS,
	PROMPT_TEMP_PREFIX,
	healRunDirPerms,
	sweepOrphanPromptDirs,
	outputPath,
	persistEarlyFailure,
	persistRun,
	markRunCancelled,
	readRunFromDisk,
	pruneRunFiles,
	readRuns,
	recentDuplicateHint,
	readStoredOutput,
	sessionExists,
	writeStoredOutput,
} from "./runs.ts";
import { flushFoldState, logMechanismError, redactForDisk } from "./errlog.ts";
import { mapWithConcurrencyLimit } from "./concurrency.ts";
import { killTargets, pidLooksOurs, type KillTarget } from "./killtarget.ts";
import { selectCancelTargets } from "./cancel.ts";
import { batchDuplicateWarning } from "./batchdup.ts";
import { effectiveBackground } from "./dispatchmode.ts";
import { boardDirective, ensureBoard, readBoard, relayPlan } from "./board.ts";
import {
	maxSteerTurns,
	nextInjection,
	planTell,
	steerCounts,
	steerDir,
	tellReport,
	undeliveredInRun,
	writeSteer,
	type TellTarget,
} from "./steer.ts";
import {
	PREEMPT_POLL_MS,
	clearForegroundBatches,
	hasForeground,
	partialResultText,
	preemptEnabled,
	registerForeground,
	tick,
	unregisterForeground,
} from "./preempt.ts";
import { overflowLimit, shouldOverflow, overflowExhaustedReason, capacityText } from "./overflow.ts";
import {
	releasePreemptedIfDrained as releaseBatch,
	forceReleaseBatch,
} from "./release.ts";
import { appendFeed, makeFeedEntry } from "./feed.ts";
import { batchScopeGate, collectScopedTasks, crossBatchGate, scopeList } from "./scope.ts";
import { STUCK_CUSTOM_TYPE, stuckEntryLines, stuckInfo, stuckNoticeText, watchStuck, type StuckNotice } from "./stuck.ts";
import { type AgentConfig, type AgentIndex, type BaselineEntry, type ConfigIssue, agentFixSuggestion, agentKey, buildChildArgs, type AgentScope, ChildSlots, childEnv, childExcludeTools, currentOrigin, discoverAgents, hiddenAgentNote, hiddenTeamsNote, normalizeBaseline, resolveAgent, resolveChildTools, resolveModelThinking, resolvePiInvocation, roleModelsMode, shouldRegisterTools, splitResumeInputs, stripDynamicProvider, truncateDetailArg, unknownAgentReasons, validModelSpec, validThinkingLevel, envReadOnly } from "./agents.ts";
import {
	budgetNote,
	decideTimeoutAction,
	EMPTY_USAGE,
	classifyOutcome,
	failureResult,
	getFinalOutput,
	describeErrorReason,
	idleWindowMs,
	isFailedResult,
	startupCause,
	shouldRetryModelRace,
	toolInProgress,
	type SingleResult,
	type SubagentDetails,
	type UsageStats,
	appendCapped,
	appendHead,
	bumpInflight,
	inflightOnStart,
	inflightOnEnd,
	toolBusyNow,
	appendLineCapped,
	pushMessageCapped,
	MESSAGES_CAP,
	STDERR_CAP,
	STDOUT_LINE_CAP,
} from "./result.ts";

/**
 * 七个工具的公共命名空间。官方契约给工具族的正规分组机制，codemode / tool_search
 * 能整组检索。提成常量是因为原来这段字面量在 5 个 registerTool 里逐字重复 ——
 * 改一句 instructions 要改 5 处，迟早漏一处。
 */
const SUBAGENT_NAMESPACE = {
	name: "subagent",
	description: "派活给隔离上下文的子智能体，并能查台账、续跑失败任务",
	instructions:
		"subagent 派活（single / parallel / chain）；subagent_status 读运行台账；subagent_collect 取后台结果；subagent_continue 在原会话里续跑失败任务。深度上限由 PI_SUBAGENT_MAX_DEPTH 控制，到顶时子进程不会拿到 subagent* 工具。",
} as const;

const MAX_PARALLEL_TASKS = 8;
/** 未送达对账最多列几行。上限是安全边界：目录可被伪造塞满。 */
const STEER_REPORT_MAX_LINES = 10;
/**
 * 同时跑几个子 agent。每个是完整 pi 进程，实测 RSS ≈ 300MB，
 * 默认只开 2 个（≈600MB）——机器上还跑着 MCP、编辑器、其他常驻服务，
 * 并发 4 曾把 load 推到 7+ 导致终端卡死。调用方可按需调，上限 4。
 */
const DEFAULT_CONCURRENCY = 2;

/**
 * 实际并发数 = 请求值夹在 `[1, min(MAX_CONCURRENCY_LIMIT, MAX_CHILDREN)]`。
 *
 * 抽成函数是因为**两个地方要用**：`runSubagentInvocation` 拿它调度，
 * `startBackgroundInvocation` 的回执要拿它说「几个在跑、几个等槽」。
 * 各写一份必然漂 —— 回执上的数与实际调度不一致，主 agent 就被骗了。
 */
function effectiveConcurrency(requested: number | undefined): number {
	return Math.max(1, Math.min(Math.floor(requested ?? DEFAULT_CONCURRENCY), MAX_CONCURRENCY_LIMIT, MAX_CHILDREN));
}

/**
 * 回执里那句「有几个在等槽」。
 *
 * 单独成纯函数是为了能断言 —— 它要解决的是一个具体的误判：主 agent 派 5 个，
 * 只看到「已派出 5 个」，把那 90 秒里还没起来的第 5 个当成失败。
 *
 * 任务数不超过并发时返回空串（没有等信息，不该占篇幅）。
 */
export function queuedSlotsNote(count: number, concurrency: number): string {
	if (count <= concurrency) return "";
	return `（并发上限 ${concurrency}，其余 ${count - concurrency} 个排队等槽 —— 它们会依次起来，不会失败）`;
}

/**
 * 后台派的额度说明。**与前台不同**：后台这一档的容量是 `MAX_CHILDREN - 1`
 * （给前台留一格），而 `concurrency` 只管「同时起几个」。两个数要分开说清：
 * 超并发 = 排队（不会失败），超后台额度 = **直接被拒**。
 *
 * 实测误判来源：派 4 个后台 + concurrency 4，旧文案返回空串、回执说「已派出 4 个」，
 * 实际第 4 个在 acquire 就被拒 —— 主 agent 以为 4 个都在跑。
 */
export function backgroundSlotsNote(count: number, concurrency: number, backgroundCap: number): string {
	const willReject = Math.max(0, count - backgroundCap);
	const willQueue = Math.max(0, count - Math.min(concurrency, backgroundCap));
	if (willReject > 0) {
		return (
			`（后台并发上限 ${backgroundCap}（总数里给前台留 1 格），` +
			`本次有 ${willReject} 个会被拒 —— 它们不会排队，减少后台任务数或改前台派）`
		);
	}
	if (willQueue > 0) {
		return `（并发上限 ${Math.min(concurrency, backgroundCap)}，其余 ${willQueue} 个排队等槽 —— 会依次起来，不会失败）`;
	}
	return "";
}
const MAX_CONCURRENCY_LIMIT = 4;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
/** 子 agent 默认墙钟上限。超过即 SIGTERM → 5s → SIGKILL，会话保留可续跑。 */
const DEFAULT_TIMEOUT_MS = 20 * 60_000;
/**
 * 撞墙钟后的宽限期：先不杀，让子 agent 自己收尾出结论。
 * 2026-10-23 实测：26 轮的 review 被砍掉后，续跑 2 轮就能收尾 —— 砍掉等于
 * 把前面所有阅读作废。给 5 分钟够它把「已确认 N 项 / 未看完 M 项」写出来，再大的 diff 也够收尾。
 */
const GRACE_PERIOD_MS = 5 * 60_000;
/**
 * 撞顶时如果还在干活，最多再续几轮；每轮长度 = 本次的 timeoutMs。
 * 2026-10-25 台账 77 条派活最长 9.1 分钟、0 次撞顶，但那是小任务的分布。
 * 大型长任务（全仓重构、完整回归）会在撞顶时被硬砍，而宽限期只能救回收尾、
 * 救不回“还得再跑一小时”。所以默认值维持 20 分钟不动，改成有进展就续命。
 */
const MAX_TIMEOUT_EXTENSIONS = 3;
/** 判“还有进展”的静默窗口：这时间内有事件、或有工具在跑，就不算静止。 */
const IDLE_JUDGE_MS = 5 * 60_000;

/**
 * env 里写 "abc" 会得到 NaN，而 `DEPTH >= MAX_DEPTH` 对 NaN 恒为 false —— 深度限制会静默失效。
 * 凡是数字型 env 一律过这道校验。
 */
const num = (v: string | undefined, d: number) => {
	const n = Number(v);
	// 必须是正整数：MAX_CHILDREN=0 会让每一次派活都返回 children-limit，
	// MAX_DEPTH=0.5 会让「到顶」恒真 —— 都是「配错了但看起来像坏了」的形态。
	return Number.isInteger(n) && n >= 0 ? n : d;
};
/**
 * 嵌套层数上限。默认 2 层。
 *
 * **最坏进程数要连溢出一起算**：每层 `MAX_CHILDREN + overflowLimit` = 4+4 = 8。
 *   depth 0 派 8 → 每个再派 8 = 8 + 64 = **72 个进程**
 *   （溢出落地前是 4 + 16 = 20，溢出把上界抬了 3.6 倍）
 * 按 200MB 中位 ≈ 14GB，按 635MB 跑满 ≈ 45GB —— 16GB 机器远不够。
 * **怕爆就设 `PI_SUBAGENT_MAX_DEPTH=1` 或把 `PI_SUBAGENT_OVERFLOW` 调小/设 0。**
 *
 * ⚠ `shouldOverflow` 不看 DEPTH：嵌套层里同样能借溢出槽，倍数被层层放大。
 * 这是有意的 —— 「能不能再加人」交给主 agent 按容量读数判断，
 * 机制只守住「只对槽满这一条闸放行」与「上限 8」两条硬线。
 */
const MAX_DEPTH = num(process.env.PI_SUBAGENT_MAX_DEPTH, 2);
/** 当前进程所在的层数，主 agent 是 0。spawn 时传给子进程 +1。 */
const DEPTH = num(process.env.PI_SUBAGENT_DEPTH, 0);

/**
 * 每进程并发上限——不是全局闸。子 agent 是独立进程，各有各的模块级计数器，
 * 本进程的计数只能约束「这一层的单次派发」，管不到孙 agent。
 */
const MAX_CHILDREN = num(process.env.PI_SUBAGENT_MAX_CHILDREN, 4);
/** 本进程的子进程槽位。依赖 try-finally 释放，exit / kill / 超时 / abort 都走同一条出口。 */
const childSlots = new ChildSlots(MAX_CHILDREN);

/**
 * 已经用掉的溢出槽。**加减点必须与 childSlots 同一处**：
 *  acquire 走溢出成功时 +1，对应 release 时 -1（同一个 finally）。
 *  漏了减法 → 溢出能力用一次就永久消失。
 *
 * 为什么不用 `childSlots.size - MAX_CHILDREN` 推导：抢占批次的槽由内层 try/finally
 * 释放，批次结束后差额归零，但只要还有抢占批次在跑就该继续放行 —— 两个量不同源。
 */
let overflowUsed = 0;

const FINISHED_STATUS_WINDOW_MS = 60_000;

/**
 * 派齐哨兵的等待时长：派出去这么多秒后还在 `backgroundBatches` 里、且台账查无此人
 * 的成员，判定为「从未启动」并报出来。需求原文要求「一分钟内」。
 */
const PARITY_SENTINEL_MS = 60_000;
/** collect 单条输出的上限，避免一次捞回几 MB 把上下文炸掉。 */
const COLLECT_OUTPUT_CAP = 20 * 1024;
/** 后台任务完成时合并唤醒的窗口（parallel 常同一秒完成，别连推两条）。 */
const WAKE_DEBOUNCE_MS = 400;
/** 主动推回时单条输出的上限，全文仍可 collect。 */
const WAKE_OUTPUT_CAP = 3000;

const lastRunWrite = new Map<string, number>();

/**
 * 当前 pi 会话的 id，供台账写 `parentSessionId` 用。
 *
 * 一个 pi 进程只有一个会话（`/new` 换会话时下一次 execute 会覆盖），所以模块级就够。
 * 每个 `execute` 进来先设一次 —— 而不是从 `ctx` 一路传下去，因为 `persistRun` 的
 * 调用点在很深的闭包里，逐层加参数会污染六七个函数签名，而它们跟会话无关。
 */
let currentParentSessionId: string | undefined;

/**
 * 会话正在关闭。**两处都要看它**：
 * - `syncRun` 不许把已写好的终态改回 `running`（2 秒定时器与 stuck 监视器可能比
 *   shutdown 回调活得久 —— 那里只清了 liveProcs，没清 timers）
 * - `session_shutdown` 借此把在跑的任务写成明确的 `shutdown`，而不是留一条僵尸占位
 */
let shuttingDown = false;

let statusWatcher: NodeJS.Timeout | null = null;
let statusWatcherStop: NodeJS.Timeout | null = null;

/**
 * 会话级资源的登记册。`session_shutdown` 里统一兜一层 —— 正常路径的 finally
 * 覆盖不到「会话被替换 / reload / 进程被杀」这几种收尾，漏了就是孤儿 pi 子进程
 * （每个约 300 MB）和残留的临时 prompt 文件。官方契约要求这条清理幂等。
 */
const liveProcs = new Set<import("node:child_process").ChildProcess>();
const liveTmpArtifacts = new Set<string>();
/** 已取消的 sessionId（取消 latch）：syncRun 不再写回 running，queueWake 不再推结果。 */
const cancelledRuns = new Set<string>();
/** 已取消的 batchId：排队中的成员还没进台账/没 pid，靠它拦住后续启动。 */
const cancelledBatches = new Set<string>();

/**
 * 终态后开一个短期轮询。同进程内没人再触发刷新，而别的进程可能正在续跑，
 * 只能靠定时读台账把状态追上来。
 */
function watchStatusForAWhile(ui: ExtensionUIContext | null): void {
	if (!ui) return;
	if (!statusWatcher) {
		statusWatcher = setInterval(() => refreshStatusLine(ui), 2000);
		statusWatcher.unref();
	}
	if (statusWatcherStop) clearTimeout(statusWatcherStop);
	statusWatcherStop = setTimeout(() => {
		// P4：还有 run 在跑就不停轮询 —— 卡住期间正是靠这个 refresher 在更新 footer，
		// 停了之后「卡 5m」会冻在第一次算出的值（用户实测：挂十几分钟还是 5m）。
		if (keepWatchingRuns([...readRuns(), ...liveRuns.values()])) {
			watchStatusForAWhile(ui);
			return;
		}
		if (statusWatcher) clearInterval(statusWatcher);
		statusWatcher = null;
		statusWatcherStop = null;
		refreshStatusLine(ui);
	}, FINISHED_STATUS_WINDOW_MS + 2000);
	statusWatcherStop.unref();
}

function refreshStatusLine(ui: ExtensionUIContext | null): void {
	if (!ui) return;
	// 后台任务在 tool 返回后仍然持有 ctx.ui，此时 setStatus 可能抛错。
	// 状态栏是旁路，绝不能因为它把子任务本体带崩。
	try {
		refreshStatusLineInner(ui);
	} catch {
		/* ignore */
	}
}

function refreshStatusLineInner(ui: ExtensionUIContext): void {
	if (liveRuns.size === 0) {
		ui.setStatus("subagent", undefined);
		return;
	}
	// 只认本批的 sessionId。status 取文件（别的进程续跑会改它），
	// 但 `lastTool`/`lastEventTs` 必须取内存 —— 台账是节流写的，那两个字段落后
	// 就会让判卡分叉：实测 footer 显示「卡 59s」而告警不响（见 `mergeRunView`）。
	const onDisk = new Map(readRuns().map((r) => [r.sessionId, r]));
	const all = [...liveRuns.keys()].map((id) => mergeRunView(onDisk.get(id), liveRuns.get(id))).filter(Boolean);
	if (all.length === 0) {
		ui.setStatus("subagent", undefined);
		return;
	}
	// 卡死判定算一次，计数与 footer 的焦点段共用 —— 两处口径不能分叉
	const stuckOf = new Map(all.map((r) => [r.sessionId, stuckInfo(r)]));
	const runningRuns = all.filter((r) => r.status === "running");
	const recentlyDone = all.filter(
		(r) => r.status !== "running" && Date.now() - r.updatedAt < FINISHED_STATUS_WINDOW_MS,
	);
	// 描文案的那部分抽成纯函数：不抽的话它只活在 setStatus 的调用点里，
	// 任何断言都只能靠 grep 源码，翻译漏一句永远不会红。
	const parts = footerParts(
		{
			running: runningRuns.length,
			stuck: [...stuckOf.values()].filter((s) => s.stuck).length,
			done: recentlyDone.filter((r) => r.status === "done").length,
			recovered: recentlyDone.filter((r) => r.status === "recovered").length,
			failed: recentlyDone.filter((r) => r.status === "failed").length,
			cancelled: recentlyDone.filter((r) => r.status === "cancelled").length,
		},
		// **正在动的证据**：没有它，任务跑 20 分钟期间 footer 是一个像素都不变的常量，
		// 人抬头三次就把它当底边框永久滤掉。
		runningRuns.length ? statusFocus(runningRuns, stuckOf, formatElapsed) : undefined,
	);
	// pi 的 footer 用空格直接拼各扩展状态（sortedStatuses.join(" ")），
	// 不自己加分隔就会和前面的扩展粘成一句，如「FULL 1 失败」。
	ui.setStatus("subagent", parts.length ? `· ${parts.join(" · ")}` : undefined);
}

/**
 * footer 的文案段。纯函数，只做拼接与翻译 —— 让「英文模式里漏翻一句」能被断言抓住。
 *
 * `focus` 只在有 run 在跑时由调用方给（`statusFocus` 自己会挑要不要给）。
 */
export function footerParts(
	c: { running: number; stuck: number; done: number; recovered: number; failed: number; cancelled: number },
	focus?: string,
): string[] {
	const parts: string[] = [];
	if (c.running) {
		// 多个卡住时括号补一句（焦点段只装得下一条）；一个卡住时焦点段已经说了
		parts.push(
			c.stuck > 1
				? t(`${c.running} 运行中（${c.stuck}卡）`, `${c.running} 執行中（${c.stuck}卡）`, `${c.running} running (${c.stuck} stuck)`)
				: t(`${c.running} 运行中`, `${c.running} 執行中`, `${c.running} running`),
		);
		if (focus) parts.push(focus);
	}
	if (c.done) parts.push(t(`${c.done} 完成`, `${c.done} 完成`, `${c.done} done`));
	if (c.recovered) parts.push(t(`${c.recovered} 续跑`, `${c.recovered} 續跑`, `${c.recovered} recovered`));
	if (c.failed) parts.push(t(`${c.failed} 失败`, `${c.failed} 失敗`, `${c.failed} failed`));
	if (c.cancelled) parts.push(t(`${c.cancelled} 已取消`, `${c.cancelled} 已取消`, `${c.cancelled} cancelled`));
	return parts;
}

/** 生成本地会话 ID：只用字母/数字/./_/-（pi --session-id 的限制）。 */
function makeSessionId(): string {
	return `sa-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

/** 统一成 realpath，避免 /tmp 与 /private/tmp 被 pi 当成两个项目、导致续跑失忆。 */
function normalizeCwd(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return p;
	}
}

/**
 * 这个 cwd 能拿来 spawn 吗（必须是**目录**）。
 *
 * 不用 `fs.existsSync`：它对普通文件也返回 true，而 `spawn({cwd: 文件})` 会抛
 * `ENOTDIR` —— 那正好是本批要消灭的「0ms 死、拖整批」。不存在 / 无权限一律 false。
 */
function isDirectory(p: string): boolean {
	try {
		return fs.statSync(normalizeCwd(p)).isDirectory();
	} catch {
		return false;
	}
}

/**
 * 续跑凭据：无论成功还是失败都要给。
 * 子 agent 自己消化掉错误时（报错但正常退出）走的是成功分支，不给就丢钥匙。
 */
/**
 * 把本次派活的机制错误拼成一小段附在结果后面。
 *
 * `_errors.log` 落了盘但没人会主动去 tail —— 「任务失败了但不知道为什么」的根源
 * 就在这里。只报本次会话的、只报白名单 stage、0 条不出现；取走即清空，同一批
 * 不会报两次。
 *
 * **失败路径必须也调它**：失败时走的是 `describeFailure`，不经过 `withResumeRef`，
 * 以前只在成功路径加，结果最需要它的场景反而没有。
 */
/**
 * chain 多结果合并后的机制注记。**chain 的三条出口原先都不调 `mechanismNote`** ——
 * 白名单里的 stage（含既有的 `spawn` / `child-startup`）在 chain 上从来没进过返回文本；
 * 配错在 chain 上一律静默。逐条取（取走即清空，不会重复）。
 */
function chainMechanismNote(results: SingleResult[]): string {
	return results.map((r) => mechanismNote(r)).filter(Boolean).join("");
}

/** 后台回投的头部标签：一行里说清「跑超了声明预算」。 */
function extendedTag(r: SingleResult): string {
	return r.extended ? ` · 已续 ${r.extended} 轮超预算` : "";
}

/** 续命提示。成功与失败两条路共用，只在真续过命时给。 */
function extendBudgetNote(r: SingleResult): string {
	return budgetNote(r);
}

function withResumeRef(r: SingleResult, body: string): string {
	const errNote = mechanismNote(r);
	// 续命必须写进正文：主 agent 按声明预算排节奏，而实际墙钟已经往后拖了。
	// 失败分支也走这里（`describeFailure` 拼同一条），否则「续满 3 轮仍超时」——
	// 最该提醒预算不是上限的那一次 —— 法尔反而不提。
	const extendNote = extendBudgetNote(r);
	if (!r.sessionId || !r.cwd) return body + errNote + extendNote;
	return `${body}${errNote}${extendNote}\n\n[续跑: sessionId=${r.sessionId} cwd=${r.cwd}]`;
}

/** 给模型看的失败说明：死在哪、为什么，以及怎么续。 */
function describeFailure(r: SingleResult, now = Date.now()): string {
	const cause = startupCause(r);
	const why =
		r.stopReason === "timeout"
			? "任务超时被终止"
			: r.stopReason === "aborted"
				? "被中断 (abort)"
				: r.stopReason === "error"
					? `执行出错${r.errorMessage ? `: ${describeErrorReason(r.errorMessage) ?? r.errorMessage}` : ""}`
					: cause
						? `${cause}（0 轮，一行都没跑完）`
						: `退出码 ${r.exitCode}`;
	const lines = [`原因: ${why}`];
	const progress: string[] = [];
	if (r.usage.turns) progress.push(`${r.usage.turns} 轮`);
	if (r.toolCalls) progress.push(`${r.toolCalls} 次工具调用`);
	if (r.lastTool) {
		const ago = r.lastActivityAt ? `，${formatElapsed(now - r.lastActivityAt)} 前` : "";
		progress.push(`最后一步 ${r.lastTool}${ago}`);
	}
	if (progress.length) lines.push(`进度: ${progress.join(" / ")}`);
	const budget = extendBudgetNote(r);
	if (budget) lines.push(budget.trim());
	if (r.sessionId && r.cwd) {
		lines.push(
			`可续跑: subagent_continue({ sessionId: "${r.sessionId}", cwd: "${r.cwd}", agent: "${r.agent}", task: "<接着做什么>" })`,
		);
	}
	return lines.join("\n");
}

/**
 * pi 用 --session-id 开新会话时会往 stderr 打 “No project session found...” —— 它是正常噪音，
 * 不是错误。不过滤就会把每条新派活的失败原因污染成那条 warning。
 */
function stripSessionNoise(chunk: string): string {
	if (!chunk.includes("No project session found")) return chunk;
	return chunk
		.split("\n")
		.filter((line) => !line.includes("No project session found"))
		.join("\n");
}


function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		// 再滤一次：warning 可能在 chunk 边界被切开，单靠写入时过滤会漏
		const reason = (result.errorMessage || stripSessionNoise(result.stderr)).trim();
		const shownReason = describeErrorReason(reason) ?? reason;
		// **原因和进度都要，不能二选一**。旧版 `reason || progress` 是短路：
		// 有 errorMessage 就永远走不到 output —— 实测 131 轮的 worker 只拿到
		// 一句 `Request timed out.`，读过什么、改到哪一步一个字都没有。
		// 反过来（无 errorMessage 只有 stderr 噪音时）也只给噪音，进度照样丢。
		const progress = getFinalOutput(result.messages).trim();
		return (
			[shownReason, progress].filter(Boolean).join("\n\n") ||
			(result.timedOut ? "(超时终止，无输出)" : "(no output)")
		);
	}
	return getFinalOutput(result.messages) || "(no output)";
}

function truncateTaskOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. 全文用 subagent_collect（或 detail 面板）取。]`;
}


async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), PROMPT_TEMP_PREFIX));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	return resolvePiInvocation({
		currentScript: process.argv[1],
		execPath: process.execPath,
		exists: (p) => fs.existsSync(p),
		args,
	});
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/**
	 * 派它的那个进程的渠道（`PI_TASK_ORIGIN`：terminal / voice / feishu / wechat）。
	 * 与 `model` 同族 —— 都是「派活方」的量，不是被派者的。**必填**：两条观察期判据
	 * （语音端派过活吗 / 无 UI 场景跑过吗）只能靠它和 `mode` 回答，缺一格就白等。
	 */
	origin: string;
	/**
	 * 派它时的运行面。**记 `mode` 不记 `hasUI`**：pi 的 `ExtensionContext` 里
	 * `hasUI` 在 **TUI 与 RPC 都是 true**（`types.d.ts:242-245`），语音端恰恰落
	 * `true`，与「有没有人看着」正相反。`ExtensionMode` 是
	 * `"tui" | "rpc" | "json" | "print"`，信息严格更多。
	 *
	 * ⚠️ **必须与 `PI_SUBAGENT_DEPTH` 一起读**：子 agent 一律 `--mode json -p` 启动，
	 * 所以 depth≥2 的派活天然是 `mode=json` —— 单看 mode 会把「子 agent 派孙 agent」
	 * 误判成「无 UI 一次性调用」。`depth=0 且 mode∈{json,print}` 才是真无 UI。
	 */
	mode: ExtensionContext["mode"];
	/**
	 * 按模型的档位锚点（`index.local.json` 的 `modelBaseline`，已在发现期归一）。
	 * 挂在这里而不是传参：模型是「派活方」的量，与 ctx.model 同族；且本仓没有
	 * 模块级全局变量的先例（那会踩「被下一次调用覆盖」的坑）。
	 */
	modelBaseline?: Record<string, BaselineEntry>;
	/** 目标模型是否声明 reasoning。查不到 → `none`，默认档那一层不发表意见。 */
	capabilityOf?: (model: string | undefined) => "reasoning" | "none" | "unknown";
	/** 目标模型的 `input` 是否含 image。查不到 → `unknown`（放行，不报错）。 */
	visionOf?: (model: string | undefined) => boolean | "unknown";
	/** `roleModels` 里指向不存在角色的 key（按未过滤全集判），派活时带 sessionId 上报。 */
	roleModelUnknownKeys?: string[];
	/**
	 * 存在但本渠道看不见的角色（`discoverAgents().hiddenByOrigin`）。仅在解析失败时用来
	 * 区分「名字写错」与「本渠道隐藏」—— 没有它，报错只剩 `Unknown agent` + 别的团队列表，
	 * 模型会顺着编出「索引坏了」这种错误结论（语音端实测）。
	 */
	hiddenByOrigin?: AgentConfig[];
	/** 发现期（无 sessionId）攒下的配置问题，随本次派活一起上报 —— 否则它们只能落盘。 */
	pendingConfigIssues?: ConfigIssue[];
	/**
	 * 本批已报过的配置问题（`stage|message`）。parallel 4 个成员 / chain 3 步共用一个
	 * dispatchDefaults，不去重就是同一条全局配置错重复 4 次。
	 */
	reportedConfigIssues?: Set<string>;
}

/** 把配置问题写进机制日志。有 sessionId 才能进返回文本（`SURFACED_STAGES` 的判据）。 */
function reportConfigIssues(
	issues: ConfigIssue[],
	sessionId: string | undefined,
	agent: string | undefined,
	seen?: Set<string>,
): void {
	for (const issue of issues) {
		const key = `${issue.stage}\u0000${issue.message}`;
		if (seen?.has(key)) continue;
		seen?.add(key);
		logMechanismError(issue.stage, new Error(issue.message), { sessionId, agent, detail: issue.detail });
	}
}

/**
 * 一次 `getAvailable()` 遍历导出两个判定，缓存共用 —— 分两次遍历既慢，
 * 又会让 `-hr` 的键约定出两份（修一处漏一处）。
 *
 * 探测失败一律当 `unknown`：查不到 ≠ 不支持，可能只是 registry 没就绪。
 */
export function modelFacts(ctx: {
	modelRegistry?: { getAvailable?: () => Array<{ provider: string; id: string; reasoning?: boolean; input?: string[] }> };
}): {
	capabilityOf: (model: string | undefined) => "reasoning" | "none" | "unknown";
	visionOf: (model: string | undefined) => boolean | "unknown";
} {
	let cache: Map<string, { reasoning: "reasoning" | "none"; vision: boolean }> | null = null;
	const load = (): Map<string, { reasoning: "reasoning" | "none"; vision: boolean }> => {
		if (cache) return cache;
		cache = new Map();
		try {
			for (const m of ctx.modelRegistry?.getAvailable?.() ?? []) {
				cache.set(`${m.provider}/${m.id}`, {
					reasoning: m.reasoning === true ? "reasoning" : "none",
					vision: Array.isArray(m.input) && m.input.includes("image"),
				});
			}
		} catch {
			/* registry 不可用：查不到 ≠ 不支持，一律 unknown，链回落 ctx */
		}
		return cache;
	};
	// 查不到 = `unknown`（可能只是 registry 没就绪），**不要**和「存在但 reasoning:false」
	// 混为一谈：后者配了 tier 只是没依据，前者才是配错了模型名。
	const lookup = (model: string | undefined) =>
		model ? (load().get(stripDynamicProvider(model)!) ?? null) : null;
	return {
		capabilityOf: (model) => lookup(model)?.reasoning ?? "unknown",
		visionOf: (model) => lookup(model)?.vision ?? "unknown",
	};
}

/**
 * 角色声明了 `requires: vision`、模型却是纯文本时给一条警告。
 *
 * 不拒派活：pi 会把图片换成 `(tool image omitted: model does not support images)`
 * 占位符（pi-ai 的 `NON_VISION_TOOL_IMAGE_PLACEHOLDER`），子 agent 看得到、不会盲答。
 * `unknown`（registry 查不到）一律放行 —— 查不到 ≠ 不支持。
 */
export function visionIssues(
	agent: AgentConfig,
	model: string | undefined,
	visionOf: ((model: string | undefined) => boolean | "unknown") | undefined,
): ConfigIssue[] {
	if (!agent.requires?.includes("vision")) return [];
	if (!model || !visionOf) return [];
	if (visionOf(model) !== false) return [];
	return [
		{
			stage: "model-no-vision",
			message: `角色 ${agentKey(agent)} 声明了 requires: vision，但模型 ${model} 的 input 不含 image —— 子 agent 收到的图片会被换成占位文本`,
			detail: { agent: agentKey(agent), model },
		},
	];
}

/** 信号名 → 编号。给「被信号杀死」一个非零退出码（128+n 是 shell 惯例）。 */
function signalNumber(sig: NodeJS.Signals): number {
	const TABLE: Record<string, number> = {
		SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGSEGV: 11, SIGTERM: 15, SIGPIPE: 13,
	};
	return TABLE[sig] ?? 0;
}

async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	opts?: RunOpts,
): Promise<SingleResult> {
	// 显式续跑（subagent_continue 带原 batchId）不受批次取消 latch 拦截 —— 取消后允许续跑。
	if (opts?.resume && opts?.batchId) cancelledBatches.delete(opts.batchId);
	// 批次/会话已取消：排队中的成员还没 spawn，直接返回 cancelled 结果、不再起进程。
	const batchCancelled = !opts?.resume && opts?.batchId ? cancelledBatches.has(opts.batchId) : false;
	if (batchCancelled || (!opts?.resume && opts?.sessionId && cancelledRuns.has(opts.sessionId))) {
		const sid = opts?.sessionId ?? makeSessionId();
		if (opts?.sessionId) cancelledRuns.add(sid);
		return failureResult({
			agent: agentName, // lookup 还没跑，规范名此处不存在；保持调用方原文
			agentSource: "unknown",
			task,
			cwd: normalizeCwd(cwd ?? defaultCwd),
			sessionId: sid,
			stopReason: "cancelled",
			reason: "已取消（批次/会话已取消，排队中的成员未启动）",
		});
	}
	const first = await runSingleAgentOnce(defaultCwd, dispatchDefaults, agents, agentName, task, cwd, step, signal, onUpdate, makeDetails, opts);
	if (opts?._modelRaceRetried || !shouldRetryModelRace(first, opts?.resume, signal?.aborted === true)) return first;

	// **沿用同一个 sessionId**，不换新 id。两个理由：
	// ① 后台派活在 execute 返回前就把预生成的 id 交给模型了，重试换 id 会让
	//    `collect({sessionIds:[preId]})` 读到第 1 次的失败结果 —— 任务成功了却
	//    被告知失败，是错数据不是漏报。
	// ② `attempts = (prior?.attempts ?? 0) + 1` 已经能区分：重试自然写成
	//    `.a2.out.json`，`.a1` 的失败证据留着，`readStoredOutput` 读最大的那个。
	const retrySessionId = first.sessionId ?? opts?.sessionId;
	logMechanismError("model-race-retry", new Error(first.stderr.trim().split("\n")[0] ?? "model not found"), {
		sessionId: retrySessionId,
		agent: first.agent,
		task,
		detail: { model: first.model, turns: first.usage?.turns ?? 0 },
	});
	// 重试也要上时间线（C4）：否则 feed 里只有一条 start 与最终 end，
	// 中间「换模型重试过一次」完全不可见，而那正是排查「同任务换模型就成」的线索。
	if (retrySessionId) {
		appendFeed(
			makeFeedEntry({
				kind: "run.retry",
				actor: first.agent,
				target: retrySessionId,
				summary: `模型竞态重试（${first.model ?? "?"}）`,
				runId: retrySessionId,
				batchId: opts?.batchId,
			}),
		);
	}
	return runSingleAgentOnce(defaultCwd, dispatchDefaults, agents, agentName, task, cwd, step, signal, onUpdate, makeDetails, {
		...opts,
		sessionId: retrySessionId,
		resume: false,
		_modelRaceRetried: true,
	});
}

/** 派活选项。`_modelRaceRetried` 是内部标记，调用方不该传。 */
/**
 * 卡死告警的出口。`runSingleAgentOnce` 是普通函数拿不到 `pi`，由 default export 注入
 * 一次。一个进程只有一个会话，所以这里是单例不需要按会话分桶。
 *
 * 为什么走 `sendMessage` 而不是桌面通知：卡死是**主 agent 需要知道**的事（它得决定等、
 * 续跑还是重派），弹个系统通知只有人看得到，模型下一轮还是不知道。
 */
let notifyStuck: ((n: StuckNotice) => void) | null = null;

interface RunOpts {
	timeoutMs?: number;
	/** 派生时显式指定的模型 / thinking 档。优先级高于角色 md，高于 dispatchDefaults。 */
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** 只读派活：子进程的 write / edit 从工具集里摘掉。 */
	readOnly?: boolean;
	sessionId?: string;
	ui?: ExtensionUIContext;
	team?: string;
	detached?: boolean;
	background?: boolean;
	resume?: boolean;
	/** 声明过的可写路径前缀。只用于写台账与 `subagent_status` 展示；真正的闸在派活前。 */
	writeScope?: string[];
	/** 共享黑板的槽位（同批成员 >1 时才有）。见 `board.ts` 文件头为什么不是一块共享文件。 */
	board?: { runId: string; slot: string };
	/** 已为 model-race 重试过一次，防止无限循环 */
	_modelRaceRetried?: boolean;
	/**
	 * 一次派活的批次号：同一次 tool call 派出的所有成员（parallel 的 N 个 / chain 的各步）
	 * 共用一个。台账 + feed 都记 —— 「同一条任务一天派 10 次」时，至少能把
	 * 「哪些成员属于同一批」串起来（跨批次的相关性靠 cwd+agent 聚类，不强求）。
	 */
	batchId?: string;
	/** spawn 出来的 proc 上报给批次层 —— kill 快捷键按 batchId 找到要杀的进程组。 */
	onProc?: (proc: import("node:child_process").ChildProcess) => void;
}

/**
 * preemptable 批次 → 成员进程的登记表（A6 kill 快捷键的**候选**）。
 *
 * ⚠ **名字比内容窄**：这里装的是「有可能被抢的前台批次」，登记发生在 spawn 那一刻，
 * 那时还不知道会不会真被抢。**能不能杀要再查 `preemptedBatches`**（poller 判定
 * 抢占时才写它）—— 只按这张表杀会把正常在跑的前台批次也端掉，正是它想避免的事。
 *
 * 不碰 liveProcs 同理：那里面还有 RPC / 语音端 / 后台批次，与快捷键无关。
 * 键是 batchId，值是该批成员的 proc 集合；成员 **exit**（不是 close）时自摘 ——
 * detached 组的孙进程继承 stdio 时 close 可能永不触发。
 */
const preemptedProcs = new Map<string, Set<import("node:child_process").ChildProcess>>();

async function runSingleAgentOnce(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	opts?: RunOpts,
): Promise<SingleResult> {
	// 归属会话**在这里固定一次**，之后整条任务线（包括 2 秒一次的后台落盘）都用这个常量。
	//
	// 不能在 `syncRun` 里现读模块变量：`/new`（同进程换会话）之后模块变量会被下一次
	// `subagent` 调用覆盖 —— 老会话里还在跑的后台 run 会被**改标成新会话**：旧会话里
	// 它凭空消失，新会话里多出一条自己没派过的活。归属是历史事实，不是写时视图。
	const parentSessionId = currentParentSessionId;
	const sessionId = opts?.sessionId ?? makeSessionId();
	// 预算也要在**三条早退之前**定好：它们都会写台账，缺这一格就等于
	// 「一条声明了 45 分钟的派活，看起来从没声明过预算」。
	// 只读的**唯一权威**：本层声明 || 继承自父（环境变量）。工具集、提示词、台账三处
	// 都从这里取，免得出现「台账写只读而子进程拿着 write」这种组合。
	// 继承只能收窄：父是只读时子不可能靠参数把自己放宽 —— 否则一句「worker，去改」
	// 派个孙子就把只读绕了。
	const readOnly = (opts?.readOnly ?? false) || envReadOnly(process.env.PI_SUBAGENT_READONLY);
	// 同理：预算也要在三条早退之前定好（它们都会写台账）。
	const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!parentSessionId) {
		// 拿不到就写不进台账（`JSON.stringify` 丢 undefined 键），于是这条记录在
		// `subagent_status` 里**永远不会出现**，看起来像「派了但什么都没发生」。
		// 静默是最坏的结果，留一条痕至少能查。
		logMechanismError("run-owner", new Error("拿不到父会话 id（ctx.sessionManager 缺失）—— 本记录会被会话过滤排除"), {
			sessionId,
			agent: agentName, // lookup 还没跑，规范名此处不存在；保持调用方原文
		});
	}
	const effectiveCwd = normalizeCwd(cwd ?? defaultCwd);
	// 早退路径（unknown-agent / cwd-missing / children-limit）也要用正确的尝试次数：
	// 写死 1 会把上一轮续跑留下的 `.a1.out.json` 覆盖掉，第一轮的输出从此查不到。
	const earlyAttempts = (opts?.sessionId ? loadRun(opts.sessionId)?.attempts ?? 0 : 0) + 1;
	const lookup = resolveAgent(agents, agentName, opts?.team);
	// 台账 / .out.json / 错误日志 / 通知统一记规范 key（team/name）。传入名允许省略 team，而
	// roleModels 的键口径就是 team/name —— 两套口径让 usage 把一个角色算成两个（实测 reviewer
	// 24 条 / pi-dev-team/reviewer 1 条）。解析失败回落「team 前缀 + 传入名」，所以角色名写错时
	// 台账仍能对上「你写的那个」；传入名已带斜杠时不再加前缀（否则三重键）。
	// agentName 之后只允许出现在：参数声明、resolveAgent 输入、歧义/未知报错正文、
	// lookup 之前的日志、placeholders、临时文件名。白名单由 wiring.test.ts 守。
	const canonicalName = lookup.agent
		? agentKey(lookup.agent)
		: agentName.includes("/")
			? agentName // 传入名本身带斜杠，再加 team 会拼出三重键
			: opts?.team
				? `${opts.team}/${agentName}`
				: agentName;

	// 模型与思考档的唯一解析入口（纯函数，`agents.ts`）。**放在早退闸之前**：
	// 角色名拼错 / cwd 错 / 槽位满也要在台账与 .out.json 里留下「本来会用哪一档」，
	// 否则那三类记录只剩一个模型名（甚至没有），事后查不出配的是什么。
	// 续跑回放必须走 resume*，否则来源被记成 `param`（用户从没传过那个值）。
	const roleMode = roleModelsMode();
	const resolved = resolveModelThinking({
		...splitResumeInputs(opts),
		agentModel: lookup.agent?.model,
		roleModel: lookup.agent?.roleModel,
		baseline: dispatchDefaults.modelBaseline,
		capability: dispatchDefaults.capabilityOf,
		dispatchModel: dispatchDefaults.model,
		dispatchLevel: dispatchDefaults.thinkingLevel,
		mode: roleMode,
	});

	/**
	 * 派活前就失败的三件事：台账一行、`.out.json` 一份，然后各自 return。
	 *
	 * 抽出来的理由不是「重复」而是**字段集会漂**：三个分支原来各抄一份 12 个字段，
	 * 补 `readOnly` / `timeoutMs` / `model` 时就漏了一处（一条只读派活在 status 里
	 * 看起来既没预算也不只读）。现在加一个字段只改这里一处。
	 */
	const failEarly = (stopReason: "unknown-agent" | "cwd-missing" | "children-limit", reason: string): void => {
		persistEarlyFailure({
			sessionId,
			parentSessionId,
			attempts: earlyAttempts,
			agent: canonicalName,
			task,
			cwd: effectiveCwd,
			stopReason,
			summary: reason,
			readOnly,
			timeoutMs,
			// 这两格是「本来会用哪个模型/哪一档」——早退不代表配置没意义，
			// 恰恰是配错（角色名错、槽位满）时最想核对的东西。
			model: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			thinkingSource: resolved.source,
			tier: resolved.tier,
			roleModelsMode: roleMode,
			batchId: opts?.batchId,
		});
		// 派活前就失败也要落 .out.json：否则后台模式派错角色名时，collect 会一直
		// 显示「还没完成」，直到台账 stale 才变失败。
		writeStoredOutput({
			sessionId,
			agent: canonicalName,
			cwd: effectiveCwd,
			status: "failed",
			stopReason,
			turns: 0,
			usage: { ...EMPTY_USAGE },
			output: reason,
			attempts: earlyAttempts,
			model: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			thinkingSource: resolved.source,
			tier: resolved.tier,
			roleModelsMode: roleMode,
			finishedAt: Date.now(),
		});
		// 派活前就拒也要上时间线（C4）：children-limit 是 gate.reject 的兄弟事件，
		// 只在台账里留一行的话，append-only 视角下这三次失败完全不存在。
		appendFeed(
			makeFeedEntry({
				kind: "run.reject",
				actor: canonicalName,
				target: sessionId,
				summary: `${stopReason}：${reason}`,
				runId: sessionId,
				batchId: opts?.batchId,
			}),
		);
	};

	if (!lookup.agent) {
		// 指定了 team 就在该团队里列候选，免得拿全局列表误导
		const pool = opts?.team ? agents.filter((a) => a.team === opts.team) : agents;
		const available = pool.map((a) => `"${agentKey(a)}"`).join(", ") || "none";
		const hiddenNote = hiddenAgentNote(dispatchDefaults.hiddenByOrigin ?? [], agentName, opts?.team);
		const reason = lookup.ambiguous
			? `Agent "${agentName}" is ambiguous (${lookup.ambiguous.map((a) => `"${agentKey(a)}"`).join(", ")}). Pass team to disambiguate.`
			: `Unknown agent: "${agentName}"${opts?.team ? ` in team "${opts.team}"` : ""}. Available: ${available}.${hiddenNote}` +
				// 与 batch 预检共用同一份建议：两条路径漂成两套文案时，用户换个模式又踩一遍
				// （实测 single 只给 Available 列表，没有「改成 X」）。
				agentFixSuggestion(agents, agentName, opts?.team);
		// 这里**故意不用** `failureResult()`：它必填 stopReason，而这个分支原本就
		// 不设 stopReason/errorMessage（渲染不会多打 `[unknown-agent]` 标签、
		// describeFailure 也维持「退出码 1」的文案）。硬套构造器会改掉这两处输出。
		//
		// 派活前就失败也要落 .out.json：否则后台模式派错角色名时，collect 会一直
		// 显示「还没完成」，直到台账 25 分钟 stale 才变失败。
		// 台账也写一行：否则 subagent_status 里根本没有这次失败，用户只看到「什么都没发生」
		// stopReason 必须写**具体原因**：一律 "early-exit" 的话，台账在说谎 ——
		// 实测 5 条 failed 全是「角色名猜错」，台账却只显示 early-exit，得翻
		// `.out.json` 才知道。分类错了，排查就在错的方向上花时间。
		failEarly("unknown-agent", reason);
		return {
			agent: canonicalName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			cwd: effectiveCwd,
			sessionId,
			messages: [],
			stderr: reason,
			usage: { ...EMPTY_USAGE },
			step,
		};
	}

	const agent = lookup.agent;

	// cwd 不存在时 Node 报的是 `spawn <command> ENOENT` —— 指向命令而不是目录，
	// 实测连模型都会误判成「node 路径没了」。提前拦，给一句能直接定位的话。
	if (!fs.existsSync(effectiveCwd)) {
		const reason = `工作目录不存在：${effectiveCwd}`;
		logMechanismError("cwd-missing", new Error(reason), {
			sessionId,
			agent: canonicalName,
			task,
			detail: { cwd: effectiveCwd },
		});
		// 台账也写一行：否则 subagent_status 里根本没有这次失败，用户只看到「什么都没发生」
		failEarly("cwd-missing", reason);
		return failureResult({
			agent: canonicalName,
			agentSource: agent.source,
			task,
			cwd: effectiveCwd,
			sessionId,
			step,
			stopReason: "cwd-missing",
			reason,
		});
	}

	// 宽度闸：满了立即失败，不排队 —— 队长占着槽等自己的成员会把两层锁住。
	// 子 agent 是独立进程，这个计数只管本进程这一层，管不到孙 agent；
	// 全局限幅靠 MAX_DEPTH 兜底（文档里写明「怕爆就设 1」）。
	//
	// **溢出增量**：槽满时若确有「被抢占的批次」在后台跑，允许借溢出槽
	// （用户临时加人的场景，见 overflow.ts 文件头）。只对 children-limit 这一条闸
	// 放行 —— 其余四道（cwd / unknown-agent / writeScope / readOnly+MAX_DEPTH）
	// 性质完全不同，放行等于制造真事故。
	// D5：后台单独一档上限（max-1），永远给前台留一格。kind **在这里定死**，
	// 释放时用同一个 —— 被抢占的前台批次仍算前台（「始终是同一批次的任务」）。
	const slotKind: "foreground" | "background" = opts?.background ? "background" : "foreground";
	let usedOverflow = false;
	if (!childSlots.acquire(slotKind)) {
		const limit = overflowLimit();
		if (
			shouldOverflow({
				slotsUsed: childSlots.size,
				maxChildren: MAX_CHILDREN,
				preemptedBatches: preemptedBatches.size,
				overflowUsed,
				limit,
				kind: slotKind,
			})
		) {
			usedOverflow = true;
			overflowUsed++;
			appendFeed(
				makeFeedEntry({
					kind: "gate.overflow.borrow",
					actor: agentKey(agent),
					target: sessionId,
					summary: `槽满借溢出位（${overflowUsed}/${limit}）；${preemptedBatches.size} 个被抢占批次在后台`,
					runId: sessionId,
					batchId: opts?.batchId,
				}),
			);
		} else {
			// 后台额度（max-1）与总上限是两个数：说错会让主 agent 以为「减到 3 个就能派」，
			// 实际是「后台这档满，前台还空着」。文案必须点明是哪一档。
			const bgCap = Math.max(0, MAX_CHILDREN - 1);
			const backgroundFull = slotKind === "background" && childSlots.backgroundSize >= bgCap;
			const reason = backgroundFull
				? `后台子进程已达上限 ${bgCap}（总数 ${MAX_CHILDREN} 里给前台留 1 格）。` +
					"等一个后台任务回来，或改用前台派活 —— 前台槽位仍然可用。"
				: preemptedBatches.size > 0
					? overflowExhaustedReason({ maxChildren: MAX_CHILDREN, limit, preemptedBatches: preemptedBatches.size })
					: `本轮子进程已达上限 ${MAX_CHILDREN}（PI_SUBAGENT_MAX_CHILDREN）。请减少并发，或改串行重派。`;
			// 台账也写一行：否则 subagent_status 里根本没有这次失败，用户只看到「什么都没发生」
			// ⚠ **不要再补一条 gate.reject**：`failEarly` 内部已经写了 `run.reject`
			// （C4 就在），时间线上并没有断档。加第二条的代价是同一事件记两遍
			// （parallel 派 4 个被拒 = 8 条），而且 scope 闸的 `gate.reject` 有 60s
			// 折叠（`noteGateReject`），这条没有 —— 主 agent 重试就刷屏。
			failEarly("children-limit", reason);
			return failureResult({
				agent: canonicalName,
				agentSource: agent.source,
				task,
				cwd: effectiveCwd,
				sessionId,
				step,
				stopReason: "children-limit",
				reason,
			});
		}
	}

	// 时间预算前置到任务正文里：子 agent 不知道自己会被砍。没有这句，
	// 它会一路读到底、撞墙钟全丢；有这句，它会主动在接近上限时收尾。
	// 2026-10-23 实测：26 轮的 review 撞 20 分钟被砍，续跑 2 轮就收尾了。
	const budgetMin = Math.round((opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 60_000);
	const deadlineNote =
		`\n\n---\n时间预算：约 ${budgetMin} 分钟。` +
		`请自行控制节奏，接近上限时立即停止新增调研，基于已经读到的内容输出结论。` +
		`结论里必须区分「已确认」与「未看完」，不要把没读到的部分猜成结论。`;
	// 只读派活也要告诉子 agent —— 工具被摘掉后它会报「没有 write 工具」，写成明确约束它就换路
	// （读 + 报发现，而不是读到你就顺手改）。续跑也要加：上下文压缩后这句可能已经不在了。
	const readOnlyNote = readOnly
		? `\n\n---\n只读派活：write / edit 已从你的工具集移除。bash 与 MCP 工具仍在手里（它们也能写文件），但不要用它们修改任何文件；发现问题写进结论，交给主 agent 改。`
		: "";

	// 会话落盘（不是 --no-session）：进程死了上下文还在，才能续跑。
	// 静默窗口只算一次，两个消费者共用：超时续命（armTimeout）与卡死检测（台账的
	// idleWindowMs）。各算一份的话，短 timeoutMs（测试用 8 秒那种）下会一边判
	// 「还在干活」一边判「卡死了」—— 见 result.ts 的 idleWindowMs。
	const idleWindow = idleWindowMs(timeoutMs, IDLE_JUDGE_MS);
	// 参数在这里「算」，argv 在 try 里「拼」（`--append-system-prompt` 要等临时文件
	// 写完才知道路径）。拼装本身在 agents.ts 的 buildChildArgs —— 抽出去是为了能断言，
	// 之前那版抽出函数却没接线，测试测的是一份没人调用的实现。
	// 模型值直接进 `--model`：空串/空白会让 `if (model)` 静默跳过，子进程回落到
	// pi 的 settings 默认（不是派活方的模型）—— 静默换档比报错难查。形状不对就别传。
	// 开关关掉时档位解释完全不同：留一条，否则「为什么这个角色没按 tier 跑」查不出来。
	// 两态语义不同：`off` 是配置面整段不生效；`no-default` 只跳过「未配角色按 baseline 兜底」，
	// `tier`/`level` 照常。合成一条会让「我配了 tier 却没生效」和「我关了整个配置面」混在一起。
	if (roleMode === "off") {
		reportConfigIssues(
			[{ stage: "roleModels-switch-off", message: "PI_SUBAGENT_ROLE_MODELS=off → 配置面整段不生效", detail: { mode: roleMode } }],
			sessionId,
			canonicalName,
			dispatchDefaults.reportedConfigIssues,
		);
	} else if (roleMode === "no-default") {
		reportConfigIssues(
			[{ stage: "roleModels-mode", message: "PI_SUBAGENT_ROLE_MODELS=no-default → 未配角色不再按 baseline 兜底，tier/level 照常", detail: { mode: roleMode } }],
			sessionId,
			canonicalName,
			dispatchDefaults.reportedConfigIssues,
		);
	}
	// 配置错的可见性：**在这里报**（有 sessionId），发现期只 stderr —— 白名单的判据就是
	// 「能不能归属到某一个会话」，发现期挂上去会「谁先领归谁」（errlog.ts:158-163）。
	const model = resolved.model;
	reportConfigIssues(
		[
			...(dispatchDefaults.pendingConfigIssues ?? []),
			...(agent.roleModelIssues ?? []),
			...(agent.requiresIssues ?? []),
			...(dispatchDefaults.roleModelUnknownKeys ?? []).map((key) => ({
				stage: "roleModels-unknown-key",
				message: `roleModels 里的 key「${key}」不匹配任何角色（key 口径是 team/name）`,
				detail: { key },
			})),
			...resolved.issues,
			...visionIssues(agent, model, dispatchDefaults.visionOf),
		],
		sessionId,
		canonicalName,
		dispatchDefaults.reportedConfigIssues,
	);
	const thinkingLevel = resolved.thinkingLevel;
	// 不配白名单就不传 --tools：继承 pi 的默认选择（defaultTools + MCP）。
	// 到顶时用 --exclude-tools 摘掉 subagent*，不靠砍工具集。readOnly 再摘 write/edit。
	const tools = resolveChildTools(agent.tools, DEPTH, MAX_DEPTH);
	const excludes = childExcludeTools(DEPTH, MAX_DEPTH, readOnly);
	// 团队自带的 skills 只在该团队的成员被派出去时挂载 —— 不用全局常驻，
	// 否则几十个团队技能会把每个会话的技能清单撑到 130+ 条。
	const teamSkillsDir = path.join(path.dirname(agent.filePath), "skills");
	const skillDir = fs.existsSync(teamSkillsDir) ? teamSkillsDir : null;

	// 续跑不重复追加：那条指令已经进过它的上下文。判据用显式 resume 标志 ——
	// 不能用「有没有 sessionId」，background 的首次派活也会预生成 sessionId
	// （detached + 落盘需要），会被误判成续跑而丢掉时间预算（2026-10-23 实测踩过）。
	const taskWithDeadline = opts?.resume ? task + readOnlyNote : task + deadlineNote + readOnlyNote;

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: canonicalName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		cwd: effectiveCwd,
		sessionId,
		messages: [],
		stderr: "",
		usage: { ...EMPTY_USAGE },
		model,
		thinkingLevel,
		step,
	};

	// 节流：每个 message/tool 事件都全量重序列化整段 messages 是 O(n²)，
	// 26 轮的长任务后段会明显卡顿。500ms 一次，尾事件的 flush 在 finally 前补。
	let lastEmit = 0;
	let pendingEmit: NodeJS.Timeout | null = null;
	const emitUpdate = (force = false) => {
		if (!onUpdate) return;
		const now = Date.now();
		const fire = () => {
			lastEmit = Date.now();
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		};
		if (force || now - lastEmit >= 500) {
			if (pendingEmit) {
				clearTimeout(pendingEmit);
				pendingEmit = null;
			}
			fire();
			return;
		}
		if (pendingEmit) return;
		pendingEmit = setTimeout(() => {
			pendingEmit = null;
			fire();
		}, 500 - (now - lastEmit));
		pendingEmit.unref?.();
	};

	// 台账同步：内存 + 落盘 + 状态栏。节流 2s，终态强制写。
	const startedAt = Date.now();
	// 续跑时继承之前的失败历史，别把「失败过」这个事实抹掉。
	const prior = opts?.sessionId ? loadRun(opts.sessionId) : undefined;
	const priorFailures = prior?.failures ?? 0;
	const attempts = (prior?.attempts ?? 0) + 1;
	const priorFailure = prior?.lastFailure;
	/** 「这次运行收到过子进程事件没」。**不能从 lastEventTs 反推**：那是存活判据
	 *  （跨批占位闸 / 双写者闸拿它算 idle），续跑必须写本次时刻，否则一启动就看起来
	 *  已经死了几小时。它也不进 syncRun 的存活口径，只给 footer 分「启动中 / 思考中」。 */
	let heardEvent = false;
	/** 收到过 assistant 流式输出（D4）。与 heardEvent 分开：后者在 `touch()` 里无条件置位，
	 *  而 `message_start` 也调 `touch()` —— 那对「已经真的产出内容」无信息。 */
	let sawStream = false;
	/**
	 * stderr 的**头部** 300 字。`appendCapped` 只保尾（与落盘同向），
	 * 但启动失败的诊断要看第一行（真正的原因在开头）。只留这一份小副本。
	 */
	let stderrHead = "";
	/** spawn 那一刻记下的 pid/pgid（刀 0：kill 按 sessionId 精准定位）。
	 *  立刻 force syncRun 落盘 —— Ctrl-C 打断时台账里已有，不等进程结束。 */
	let procPid: number | undefined;
	let procPgid: number | undefined;
	/** 已因「还在干活」续了几轮。声明在 syncRun 外面，因为它要落盘 —— 续没续过
	 *  是主 agent 判断「这条预算还算不算数」的唯一依据，不能只活在闭包里。 */
	let timeoutExtensions = 0;
	/** 首次检出卡死的时刻。继承 prior：这条任务线卡过，续跑后仍然是历史事实。 */
	let stuckAt: number | undefined = prior?.stuckAt;
	const syncRun = (
		final?: { status: "done" | "recovered" | "failed"; stopReason?: string; summary?: string },
		// force：卡死检出这类「没有事件也要落盘」的场景必须绕过 2s 节流
		force = false,
	) => {
		// 关机中：绝不把 shutdown 写好的终态改回 running。
		// 2 秒定时器与 stuck 监视器可能比 shutdown 回调活得久（它只清了 liveProcs，没清 timers）。
		if (shuttingDown && !final) return;
		// 取消 latch：取消后周期写不许把 cancelled 改回 running；终态也不覆盖成 done/failed。
		// 跨进程：属主进程内存里没这条 latch（取消是别的 pi 进程做的），终态前读盘确认。
		let cancelled = cancelledRuns.has(sessionId);
		// 跨进程：属主进程内存里没这条 latch（取消是别的 pi 进程做的）。
		// 周期写也要读盘 —— 只在终态读的话，周期写会把盘上 cancelled 冲回 running 再认不出。
		if (!cancelled && attemptStarted && readRunFromDisk(sessionId)?.status === "cancelled") {
			cancelledRuns.add(sessionId);
			cancelled = true;
		}
		if (cancelled && !final) return;
		const now = Date.now();
		if (!final && !force && now - (lastRunWrite.get(sessionId) ?? 0) < RUN_WRITE_INTERVAL_MS) return;
		lastRunWrite.set(sessionId, now);
		const failures = priorFailures + (final?.status === "failed" && !cancelled ? 1 : 0);
		const lastFailure =
			final?.status === "failed"
				? {
						stopReason: final.stopReason ?? "error",
						at: now,
						turns: currentResult.usage.turns,
						lastTool: currentResult.lastToolDone ?? currentResult.lastTool,
					}
				: priorFailure;
		persistRun({
			sessionId,
			parentSessionId,
			agent: canonicalName,
			// 台账记的是「这条任务线」，保留最初意图；续跑的具体指示看 summary
			task: prior?.task ?? task,
			cwd: effectiveCwd,
			status: cancelled && final ? "cancelled" : (final?.status ?? "running"),
			stopReason: cancelled && final ? "cancelled" : final?.status === "failed" ? final.stopReason : undefined,
			turns: currentResult.usage.turns,
			toolCalls: currentResult.toolCalls ?? 0,
			// 终态才用 lastToolDone：running 期间的周期写要用「正在跑的那个」，
			// 否则界面永远慢一拍（3 分钟的 bash 跑着，显示的还是上一条 read）。
			lastTool: final ? (currentResult.lastToolDone ?? currentResult.lastTool) : currentResult.lastTool,
			startedAt: prior?.startedAt ?? startedAt,
			attemptStartedAt: startedAt,
			timeoutMs,
			// 按**本次尝试**计，不继承 prior：续跑 30 秒收尾却印「已续 3 轮」比不报更坏。
			extended: timeoutExtensions || undefined,
			readOnly,
			thinkingLevel,
			thinkingSource: resolved.source,
			tier: resolved.tier,
			roleModelsMode: roleMode,
			// 脱敏痕迹要随记录走：不继承的话续跑一次就清零，读者分不清「原文就这样」和「被替换过」
			taskRedacted: prior?.taskRedacted,
			updatedAt: now,
			summary: final?.summary,
			attempts,
			failures,
			model,
			lastFailure,
			// P6 配套。**注意 prior 在这里不够用**：prior 是 spawn 时 `loadRun` 读一次
			// 的固定快照 —— 抢占补写发生在之后，`?? prior?.background` 仍是 undefined。
			// 被判的恰恰是「抢占时还在跑的成员」，它们的每次 syncRun 都会把台账翻回前台。
			// 所以直接查活的 preemptedBatches：终态写时它还在（`releasePreemptedIfDrained`
			// 在 onTaskDone 之后才摘），终态也能写对。
			background:
				opts?.background ||
				(opts?.batchId ? preemptedBatches.has(opts.batchId) : false) ||
				undefined,
			// 排查用：kill 不掉时先看它是 detached 还是普通子进程（决定 -pid 语义）。
			detached: opts?.detached || undefined,
			// 刀 0：kill 按 sessionId 精准定位。spawn 那一刻已落盘（见下方 onProc），
			// 进程重启 / /new 后内存表没了仍能按 pid 杀。
			pid: procPid,
			pgid: procPgid,
			// 任何事件都算（不只是 tool_execution_start / message_end）：长思考时
			// 十几分钟不发 message_end，只看那两个点会把「闷头在想」当卡死。
			lastEventTs: currentResult.lastActivityAt ?? startedAt,
			heardEvent,
			// D4：卡死判据读它（`stuckInfo` 从盘上拿）。`syncRun` 会写 running 快照，
			// 终态写也带着它 —— 但落盘后没人再改，所以不需要进 `mergeRunView`。
			sawStream,
			inflightCount: currentResult.inflightCount,
			// D3b：只给显示用；终态不残留「还在跑」的工具（终态显示走 lastToolDone）。
			inflightTools: final ? undefined : currentResult.inflightTools,
			idleWindowMs: idleWindow,
			// token 用量进台账（A3）：`.out.json` 24h 就 prune，「按天/项目/角色聚合
			// 每个子 agent 烧了多少」这个最基本的排查 24h 后就没数据了。在 syncRun
			// 同一点写：running 期间是中途快照（status 能看到活用量），终态写覆盖成
			// 最终值。cost 不记 —— 本机自定义模型零定价，上游恒为 0，聚合它只产假数据。
			// **续跑时累加**：prior 是启动时读的上一 attempt 台账，固定不变，所以多次
			// syncRun 不会重复计数；不累加的话续跑一次就把前面的用量抹成 0。
			usage: {
				input: (prior?.usage?.input ?? 0) + currentResult.usage.input,
				output: (prior?.usage?.output ?? 0) + currentResult.usage.output,
				cacheRead: (prior?.usage?.cacheRead ?? 0) + currentResult.usage.cacheRead,
			},
			// 续跑（continue / chain 单角色步）不带 writeScope —— 不继承 prior 的话，
			// 跑一次续跑就把台账里的 `src/auth` 抹成「未声明（无限制）」。
			writeScope: scopeList(opts?.writeScope ?? prior?.writeScope),
			// 续跑不带 board（只有两个派活点传）—— 不继承 prior 的话跑一次 continue 就丢了
			boardRunId: opts?.board?.runId ?? prior?.boardRunId,
			boardSlot: opts?.board?.slot ?? prior?.boardSlot,
			// 批次号（C8）：同一 tool call 的所有成员共用，跨轮续跑不重置
			batchId: opts?.batchId ?? prior?.batchId,
			stuckAt,
		}, { allowOverrideCancelled: !attemptStarted && opts?.resume === true });
		refreshStatusLine(opts?.ui ?? null);
	};
	/** 终态是否已落盘。finally 里据此补写 —— 保证任何异常都不会让台账停在 running。 */
	let finalized = false;
	// P3：.out.json 落盘时的 finishedAt（writeStoredOutput 返回）。
	// currentResult.finishedAt 必须用它 —— 见 1318 行注释。
	let lastStoredFinishedAt: number | undefined;
	/**
	 * 卡死监视器。声明在 try 之外，因为它必须在 `finally` 里停 —— 这行原来跟在
	 * `await` 后面，promise 一旦 reject（spawn / childEnv 同步抛）就被跳过，泄漏的
	 * 定时器随后会 `syncRun(force)` 把终态**改回 running**，而 `running` 现在还是
	 * 跨批闸的占位依据。
	 */
	let stuckWatch: { stop: () => void } | undefined;
	// 非 undefined = 这条异常**故意**没落盘（stale ctx）。finally 的 `!finalized` 补写分支
	// 靠它决定能不能说「见 _errors.log」—— 否则 /reload 后那三处文案又成了空指针。
	let unloggedCause: string | undefined;
	/** 新 attempt 的第一次 syncRun 写入 running 之后才允许「盘上 cancelled」判断（否则续跑会被旧 cancelled 拦住）。 */
	let attemptStarted = false;

	// 只有显式 resume（subagent_continue）才清掉上一次的取消 latch 与写节流；
	// 模型竞态自动重试不是新 attempt，不能把刚取消的状态覆盖回 running。
	if (opts?.resume) {
		cancelledRuns.delete(sessionId);
		lastRunWrite.delete(sessionId);
	}
	try {
		syncRun(undefined, true);
		attemptStarted = true;
		// 活动流只记**状态迁移**：start / end / 闸拒绝。不记工具与消息事件 ——
		// 一次派活有上千条 `message_update`，按事件落盘会把时间线变成转录本。
		appendFeed(
			makeFeedEntry({
				kind: "run.start",
				actor: agentKey(agent),
				target: sessionId,
				summary: task,
				runId: sessionId,
				batchId: opts?.batchId,
			}),
		);
		// 观察期的两条判据（语音端派过活 / 无 UI 场景跑过）靠这一条活：
		// 台账里没有 origin 也没有 mode，只能从这里看。单独一条事件而不是拼进
		// `run.start` 的 summary —— 那条是 task 原文，拼进去会被当成任务描述。
		appendFeed(
			makeFeedEntry({
				kind: "dispatch.context",
				actor: agentKey(agent),
				target: sessionId,
				// depth 必须一起记：子 agent 一律 `--mode json -p`，所以 depth>=2 天然是
				// `mode=json`。单看 mode 会把「子 agent 派孙 agent」误判成「无 UI 一次性调用」。
				summary: `origin=${dispatchDefaults.origin} mode=${dispatchDefaults.mode} depth=${process.env.PI_SUBAGENT_DEPTH ?? "0"}`,
				runId: sessionId,
				batchId: opts?.batchId,
			}),
		);
		// 黑板约定与角色 prompt 拼进**同一个**文件。
		//
		// 原来这里写的是 `if (agent.systemPrompt.trim())` —— 角色没写 systemPrompt 时
		// 整份文件都不生成，而 `buildChildArgs` 只有一个 `promptPath` 槽位，于是黑板约定
		// 会**一起消失**，而源码里那行看着还在（复检点名的「最容易看起来验过」第一名）。
		const boardHint = opts?.board ? boardDirective(RUN_DIR, opts.board.runId, opts.board.slot) : "";
		const promptText = [agent.systemPrompt, boardHint].filter((t) => t.trim()).join("\n\n---\n\n");
		if (promptText.trim()) {
			const tmp = await writePromptToTempFile(agent.name, promptText);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			liveTmpArtifacts.add(tmp.dir);
			if (opts?.board) ensureBoard(RUN_DIR, opts.board.runId);
		}

		const args = buildChildArgs({
			sessionId,
			model,
			thinkingLevel,
			tools,
			excludes,
			promptPath: tmpPromptPath,
			skillDir,
			task: taskWithDeadline,
		});
		let wasAborted = false;
		let timedOut = false;
		/** spawn 阶段的错误。要一路带到结果里 —— 主 agent 当场就该知道为什么起不来。 */
		let spawnError: Error | undefined;
		let killProc = () => {};
		let timeoutTimer: NodeJS.Timeout | undefined;
		let graceTimer: NodeJS.Timeout | undefined;

		// 本成员自己的 steer 目录：<RUN_DIR>/_steer/<batchId>/<sessionId>
		const steerDirForCurrentRun = opts?.batchId ? steerDir(RUN_DIR, opts.batchId, sessionId) : null;
		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: effectiveCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				// 后台任务单独开一个进程组：主 pi 那一侧任何进程组级别的清理都波及不到它。
				// 代价是 Ctrl+C 杀不掉（本来就杀不掉，见 startBackgroundInvocation 注释）。
				detached: opts?.detached ?? false,
				// 子 agent 的发起通道固定为 terminal：它是主 pi 派出去的分身，不是对话方本身。
				// 继承父进程的 PI_CHANNEL 会让语音端起出的子 agent 回投 voice 时
				// from === to，被 spool 直接拒掉（voice-task 脚本同样封 terminal）。
				// 其余环境变量（PI_CHANNELS_DIR / PI_CODING_AGENT_DIR 等）照常继承。
				// steer 目录按 batchId（run）分：同一次派活的所有成员共用一个 run，
				// 每人一个子目录。batchId 缺省（老调用方）就不挂通道 —— 子进程里
				// 没有 PI_SUBAGENT_STEER_DIR 时 turn_end handler 直接早退。
				env: childEnv(DEPTH, process.env, readOnly, steerDirForCurrentRun),
			});
			let buffer = "";
			let killing = false;

			killProc = () => {
				if (killing) return;
				killing = true;
				// detached 的子 agent 是新进程组的组长（pgid = pid），它下面还挂着 bash 工具
				// 起的编译 / sleep 等孙进程。`proc.kill()` 只发给自己，那些孙进程会成孤儿。
				// 用 -pid 打整组；非 detached 时行为与原来一致。
				const signalTree = (sig: NodeJS.Signals) => {
					try {
						if (opts?.detached && proc.pid) process.kill(-proc.pid, sig);
						else proc.kill(sig);
					} catch {
						/* 已经退了 / 组不存在 */
					}
				};
				signalTree("SIGTERM");
				// unref：不让这个宽限 timer 拖住父进程退出
				// 不能拿 proc.exitCode 判「组还在」：直接子进程退了但 detached 组里
				// 还有孙进程（bash 起的后台编译）时，exitCode 非 null 会跳过 SIGKILL，
				// 孙进程变孤儿、close 也可能永不触发 → await 悬挂 → **槽位永久泄漏**。
				// 对已死的组发信号是安全的（catch 吞掉），所以无条件发。
				setTimeout(() => signalTree("SIGKILL"), 5000).unref();
			};

			/**
			 * `force` 绕过 2 秒写盘节流。
			 *
			 * **工具起止必须 force**：`lastTool` 在 `tool_execution_start` 设、
			 * `tool_execution_end` 清，而工具执行期间子进程**一个事件都不发**
			 * （`sleep 12` 就是 12 秒零输出）。靠事件驱动的 `syncRun` 于是永远停在
			 * 上一个快照 —— `liveRuns` / 台账里的 `lastTool` 一直是空，footer 只能显示
			 * 「思考中」，没东西可计时（2026-12-08 探针实测：设了 bash 之后 8 秒仍是 `tool=-`）。
			 * 这与 2026-11-12「挂 82 分钟看不见」同源：静默期没有任何东西会来问一句。
			 *
			 * **只给子进程事件（stdout）用**：它同时置 `heardEvent`（「启动中 / 思考中」的分辨）
			 * 并刷 `lastActivityAt`（存活与判卡共用）。stderr 两样都不该占，那里直接 `syncRun()`。
			 */
			const touch = (force = false) => {
				heardEvent = true;
				currentResult.lastActivityAt = Date.now();
				syncRun(undefined, force);
			};

			/** 非 JSON 行的记录配额（每子进程 3 条）。 */
			let parseFailures = 0;
			/** 行缓冲溢出的记录配额（与 parseFailures 分开，别互相挤）。 */
			let overflowNotices = 0;

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					// 子进程吐非 JSON 行（崩前堆栈、警告）时整行被丢掉，主进程
					// 完全看不到 —— 这是「它明明报错了但我这什么都没有」的来源。
					// 每会话只记前 3 条，避免流式输出刷爆日志。
					if (parseFailures < 3) {
						parseFailures++;
						logMechanismError("stdout-parse", new Error(line.slice(0, 300)), {
							sessionId,
							agent: canonicalName,
							detail: { lineBytes: line.length },
						});
					}
					return;
				}

				switch (event.type) {
					case "message_start":
						touch();
						return;
					case "message_update":
						// D4：只有**真的流式产出**才算「已开始干活」。卡死判据用它把
						// 「真冷启动」（一个字还没出）与「开始了又静默」分开。
						//
						// **false→true 这一下必须 force**：`syncRun` 在 2 秒节流窗内直接 return
						// 且不补写，而 `mergeRunView` 有意不合并它 —— 流式不到 2 秒就挂的 run
						// 会让读盘侧（footer / 另一个 pi 进程）看到 `sawStream` 未置位。
						if (!sawStream) {
							sawStream = true;
							touch(true);
						} else {
							touch();
						}
						return;
					case "tool_execution_start": {
						currentResult.toolCalls = (currentResult.toolCalls ?? 0) + 1;
						// D3a：并行工具下 `lastTool` 会被先结束的那个清空，忙闲得看计数。
						currentResult.inflightCount = bumpInflight(currentResult.inflightCount, 1);
						const name = event.toolName ?? event.name ?? event.tool?.name;
						if (typeof name === "string" && name) currentResult.lastTool = name;
						// D3b：按 toolCallId 登记（只给显示用）。守卫在纯函数里 —— 放这里时 `if (false)` 变异测不出。
						currentResult.inflightTools = inflightOnStart(currentResult.inflightTools, event, Date.now());
						// force：工具名字刚变，界面要立刻看到「在跑什么」（否则静默期内永远是空）
						touch(true);
						return;
					}
					case "tool_execution_end": {
						// lastTool 是给 TUI 的「正在跑什么」，结束就该清；但终态写入
						// 发生在这里之后，以前直接清掉导致台账 lastTool 全库 0 命中。
						// 留一份不清的副本。
						//
						// **必须用事件自带的工具名**：一轮里多个 toolCall 并行时事件序是
						// start(A) start(B) end(A) end(B)，lastTool 早被 B 覆盖，
						// 拿它反推会把「从未跑完的 B」记成最后完成的那个。
						const doneName = event.toolName ?? event.name ?? event.tool?.name;
						if (typeof doneName === "string" && doneName) currentResult.lastToolDone = doneName;
						currentResult.inflightCount = bumpInflight(currentResult.inflightCount, -1);
						// D3b：按 id 移除、计数归零整清（真实事件序是完成序 start(A) start(B) end(B) end(A)，
						// 按名字删会删错同名的）。必须在 bump 之后：传的是减完的计数。
						currentResult.inflightTools = inflightOnEnd(currentResult.inflightTools, event, currentResult.inflightCount);
						// **lastTool 仍然清**（语义不动，9 处消费方）：并行时另一个工具还在跑，
						// footer 靠 `inflightTools`（D3b，显示层）继续印它，与本条（判据层）分开。
						currentResult.lastTool = undefined;
						// force 同上：清空这一下也得立刻落到界面上
						touch(true);
						return;
					}
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					// 条数上限：消费方全是从末尾找（getFinalOutput / 倒序找 assistant），只留尾。
					pushMessageCapped(currentResult.messages, msg, MESSAGES_CAP);
					touch();

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					pushMessageCapped(currentResult.messages, event.message as Message, MESSAGES_CAP);
					touch();
					emitUpdate();
				}
			};

			// 必须用 StringDecoder：`data.toString()` 按各自 chunk 独立解码，
			// 一个中文字（3 字节）落在 64KB pipe 边界上会被切成两半 → U+FFFD
			// → JSON.parse 失败 → **整条 message 被静默丢掉**（中文是这个项目
			// 的默认输出语言，这条路径每天都在走）。
			const stdoutDecoder = new StringDecoder("utf8");
			proc.stdout.on("data", (data: Buffer) => {
				// 行缓冲也有上限：不带换行的长块（二进制 / 超长单行）会让 buffer 无限涨，
				// 而且没有任何落盘出口能看出来。超限就丢掉这块并记一条。
				const chunk = appendLineCapped(buffer, stdoutDecoder.write(data), STDOUT_LINE_CAP);
				buffer = chunk.buffer;
				// **先处理完整行再判溢出**：同一块里超长半行之前可能夹着正常事件
				//（`tool_execution_end` / `message_end`），直接 return 会把它们静默丢掉。
				for (const line of chunk.lines) processLine(line);
				if (chunk.overflowed && overflowNotices < 3) {
					overflowNotices++;
					// 独立计数器：与「非 JSON 行」共用 `parseFailures` 会让两类问题互相挤掉配额。
					logMechanismError("stdout-parse", new Error(`单行超过 ${STDOUT_LINE_CAP} 字节，已丢弃`), {
						sessionId,
						agent: canonicalName,
					});
				}
			});

			// stderr 也必须用 StringDecoder：`data.toString()` 按各自 chunk 独立解码，
			// 一个中文字（3 字节）落在 64KB pipe 边界会被切成两半 → U+FFFD。
			// stdout 早就有这层（上面），stderr 漏了很久 —— 中文报错正是跟着 stderr 来的。
			//
			// **这里用 `syncRun()`，不是 `touch()`**：stderr 说明「进程还在吐东西」，
			// 不说明「模型在出东西」—— 这是 `runs.ts` 对 `lastEventTs` 的定调。
			// 用 `touch()` 会把它当进展刷 `lastActivityAt`，而三处判据都读那个值：
			// `stuck.ts` 的 `idleMs`、`armTimeout` 的续命、`releaseBoundMs` 的占位档。
			// 后果是 `toolCeilingMs`（专为「工具挂死」而加的上限）被 stderr 单方面架空：
			// 一个吐着警告但永不返回的工具会被当成「一直在动」。
			// `syncRun` 自带 `updatedAt: now`，台账新鲜度 / stale 降级 / 双写者闸全不受影响。
			const stderrDecoder = new StringDecoder("utf8");
			// **通道可观测**：`stderr` 字段在生产台账里长期为空，而这恰好也是「没数据」与
			// 「通道断了」两种截然不同的事实的共同表现 —— 区分它们的唯一证据是「回调到底
			// 有没有被触发过」。只记一次（每 run 最多一条），且只落盘、不进返回文本。
			// 2026-12-11 定位：「子进程 writeSync(2) 成功返回 23 字节，父进程台账 0B」时，
			// 无任何日志能回答这件事 —— 加这条就是为了让下一次能二分（回调没触发 = 通道断，
			// 触发但台账空 = 持久化吞了）。
			let stderrSaw = false;
			proc.stderr.on("data", (data) => {
				const raw = data.length;
				const chunk = stripSessionNoise(stderrDecoder.write(data));
				if (!stderrSaw) {
					stderrSaw = true;
					logMechanismError("child-stderr-first", new Error("子进程 stderr 首次收到数据"), {
						sessionId,
						agent: canonicalName,
						detail: { pid: proc.pid, rawBytes: raw, filteredChars: chunk.length },
					});
				}
				stderrHead = appendHead(stderrHead, chunk, 300);
				currentResult.stderr = appendCapped(currentResult.stderr, chunk, STDERR_CAP);
				syncRun();
			});

			liveProcs.add(proc);
			// 刀 0：pid 立刻落盘（Ctrl-C 持久点）—— 不等事件、不等 close。
			// 后台批次从没进过 preemptedBatches，kill 只能靠这里的 pid 找到它。
			procPid = proc.pid;
			procPgid = opts?.detached && proc.pid ? proc.pid : undefined;
			syncRun(undefined, true);
			// A6：上报给批次层 —— kill 快捷键按 batchId 找进程组。close 时自摘。
			opts?.onProc?.(proc);
			proc.on("close", (code, signal) => {
				liveProcs.delete(proc);
				if (buffer.trim()) processLine(buffer);
				// 被信号杀死时 code 是 null，`?? 0` 会把它读成「正常退出」——
				// session_shutdown 发 SIGTERM 时这条路径**必被触发**，被我们
				// 自己杀掉的子任务会在台账里留下一条「完成」。用 128+n 表示信号退出。
				resolve(signal ? 128 + (signalNumber(signal) || 15) : (code ?? 0));
			});

			proc.on("error", (err) => {
				spawnError = err;
				// spawn 起不来（pi 不在 PATH、权限、cwd 没了）—— 最需要留痕的一类
				logMechanismError("spawn", err, {
					sessionId,
					agent: canonicalName,
					task,
					detail: {
						command: invocation.command,
						// 逐项截断：args 里躺着 "Task: <完整正文>"（实测 2.8–4.5KB），
						// 不截的话 task 那个 240 字上限等于没有，还可能把密钥全文落盘。
						// **先脱敏再截断**：截在前的话密钥落在头 200 字照样进 _errors.log。
						args: args.map((a) => truncateDetailArg(redactForDisk(a).text)),
						cwd: effectiveCwd,
						// 实测 ENOENT 的真因几乎都是 cwd 不存在，不是 PATH 里没 pi
						cwdExists: fs.existsSync(effectiveCwd),
					},
				});
				resolve(1);
			});

			// 墙钟上限：卡死的子 agent 不能把主 agent 永久挂住。
			// 但别一刀切砍掉：撞顶时子 agent 可能已经读了 20 分钟的文件、再给它
			// 几分钟就能收尾出结论（2026-10-23 实测：26 轮的 review 被砍后，
			// 续跑 2 轮就收尾了 —— 前 20 轮的阅读没白费，但结论全丢了）。
			// 所以分三步：还在干活就再给一轮（最多 MAX_TIMEOUT_EXTENSIONS 轮）；
			// 真静止了才记 timedOut，进宽限期让它自己收尾；宽限用尽再杀。
			// 短 timeoutMs（测试用 8 秒那种）下，5 分钟的静默窗口会让“到点”毫无意义，
			// 所以取两者较小值（见 idleWindowMs）。默认 20 分钟时恰好还是 5 分钟。
			const idleJudge = idleWindow;
			const armTimeout = () => {
				timeoutTimer = setTimeout(() => {
					const idleMs = Date.now() - (currentResult.lastActivityAt ?? startedAt);
					// `busy` 与卡死检测**同一个判据、同一个上限**（`toolInProgress`）：
					// 分开算会出现「状态栏说卡了、超时体系说还在忙、继续续命」—— 同一个
					// run 两个相反结论，而且续命一直续到孤儿上限。
					const action = decideTimeoutAction({
						busy: toolInProgress(toolBusyNow(currentResult), idleMs, timeoutMs),
						idleMs,
						extensions: timeoutExtensions,
						maxExtensions: MAX_TIMEOUT_EXTENSIONS,
						idleJudge,
					});
					if (action === "extend") {
						timeoutExtensions++;
						// 续命必须留暏：主 agent 按声明预算排节奏，而实际墙钟现在是
						// `timeoutMs×(1+3)+5min`。不写进台账与 feed，它就只能看到「跑了很久」。
						syncRun(undefined, true);
						appendFeed(
							makeFeedEntry({
								kind: "run.extend",
								actor: agentKey(agent),
								target: sessionId,
								summary: `第 ${timeoutExtensions} 次续命（还在干活），本轮上限 ${Math.round(timeoutMs / 60_000)} 分钟`,
								runId: sessionId,
							}),
						);
						armTimeout();
						return;
					}
					timedOut = true;
					graceTimer = setTimeout(() => killProc(), GRACE_PERIOD_MS);
					graceTimer.unref();
				}, timeoutMs);
			};
			armTimeout();

			// P4 的另一半：**run 期间就要开轮询**。
			// 原来只在终态（finalized 之后）调 `watchStatusForAWhile`，run 期间
			// 没有任何人触发 `refreshStatusLine` → footer 冻在第一次算出的值。
			// 实测：`sleep 70`（timeoutMs 120s → 30s 判卡）全程显示「scout 思考中」，
			// 一次「卡 30s」都没出现过 —— 因为界面根本不知道 stuckAt 变了。
			// stop timer 到点会问 `keepWatchingRuns`，还有 run 在跑就自己重新 arm。
			watchStatusForAWhile(opts?.ui ?? null);

			// 卡死监视：静默期间没有任何事件，syncRun 不会被触发 —— 必须自己定时。
			// 每个任务只报一次（`watchStuck` 内部去重），检出即落盘 + 通知主 agent。
			stuckWatch = watchStuck({
				windowMs: idleWindow,
				state: () => ({
					lastTool: currentResult.lastTool,
					inflightCount: currentResult.inflightCount,
					lastEventTs: currentResult.lastActivityAt ?? startedAt,
					// 冷启动（进程 spawn + 首个响应）实测 3–10 秒；一轮都没完成就报「卡住」
					// 是纯误报，会把这条告警训练成没人看（2026-10-26 真机撞到）
					hasProgress: currentResult.usage.turns > 0 || (currentResult.toolCalls ?? 0) > 0 || sawStream,
					// 「有工具在跑」不能永真：一个永不返回的工具（卡在 poll / 等 stdin）
					// 会让 lastTool 永久非空，告警永不触发（2026-11-12 挂死 82 分钟实测）。
					toolCeilingMs: timeoutMs,
				}),
				onError: (err) => logMechanismError("stuck-watch", err, { sessionId, agent: canonicalName }),
				onStuck: ({ idleMs }) => {
					// 覆盖而不是 `??=`：续跑继承了上一轮的 stuckAt，用 ??= 的话新一次卡住
					// 会把上一轮的时间当成这次的（status 里显示「3 小时前检出」）。
					stuckAt = Date.now();
					syncRun(undefined, true);
					// D3b：并行时 end(A) 已清 lastTool，挂着的是 B —— 点名用显示层同一个取值（只是文案，不参与判据）。
					// 不点名时通知会推荐 subagent_continue，而工具在跑时它必被双写者闸拒。
					const hangingTool = runningToolOf(currentResult)?.name;
					// 跨进程留痕：`sendMessage` 在无 UI 会话（`pi -p` / 定时任务）里可能没人消费，
					// 嵌套时也只到本层。feed 是 append-only、多进程可读、写失败不 throw ——
					// 「检出了却没人知道」时，至少事后能在时间线里查到。
					appendFeed(
						makeFeedEntry({
							kind: "run.stuck",
							actor: agentKey(agent),
							target: sessionId,
							summary: `idle ${formatElapsed(idleMs)} · ${currentResult.usage.turns}轮/${currentResult.toolCalls ?? 0}工具${hangingTool ? ` · 卡在 ${hangingTool}` : ""}`,
							runId: sessionId,
						}),
					);
					notifyStuck?.({
						agent: canonicalName,
						sessionId,
						cwd: effectiveCwd,
						detectedAt: stuckAt,
						idleMs,
						turns: currentResult.usage.turns,
						toolCalls: currentResult.toolCalls ?? 0,
						lastToolDone: currentResult.lastToolDone,
						// 挂着的那个工具（`lastToolDone` 是最后**跑完**的，会指向上一件事）
						stuckTool: hangingTool,
					});
				},
			});

			if (signal) {
				if (signal.aborted) {
					wasAborted = true;
					killProc();
				} else {
					signal.addEventListener(
						"abort",
						() => {
							wasAborted = true;
							killProc();
						},
						{ once: true },
					);
				}
			}
		});

		if (timeoutTimer) clearTimeout(timeoutTimer);
		if (graceTimer) clearTimeout(graceTimer);
		currentResult.exitCode = exitCode;
		// 不再 throw：中断 / 超时的会话已落盘，把结果连同 sessionId 交回去才能续跑。
		const outcome = classifyOutcome({
			result: currentResult,
			spawnError,
			timedOut,
			wasAborted,
			priorStatus: prior?.status,
		});
		Object.assign(currentResult, outcome.patch);

		// 子进程起来了、一轮都没完成就退出 = **不是任务失败，是环境/配置错**：
		// `Model "..." not found`、`Failed to load extension`、权限、端口占着。
		// 这些以前只进台账（status: failed），机制日志里一条都没有 —— 而用户的
		// 感知恰恰是「它根本没跑起来」，跟「它跑了但结果不行」是两件事。
		//
		// 判据用 turns === 0：一个 assistant 轮次都没完成，不可能是任务本身的问题。
		if (outcome.status === "failed" && currentResult.usage.turns === 0 && currentResult.stderr.trim()) {
			// 用头部副本：内存里那份只保尾部 4000（与落盘同向），启动失败的真因在第一行。
			logMechanismError("child-startup", new Error(stderrHead.trim() || currentResult.stderr.trim().slice(0, 300)), {
				sessionId,
				agent: canonicalName,
				task,
				detail: {
					exitCode: currentResult.exitCode,
					stopReason: currentResult.stopReason,
					cwd: effectiveCwd,
					// 子进程报 `Model "..." not found` 时，日志里的名字必须能对上**你配的那个**：
					// `-hr` 剥壳会把 `provider-hr/x` 改成 `provider/x`，不记原名就成了「查一个我没写过的名字」。
					modelOriginal: resolved.modelOriginal,
				},
			});
		}

		syncRun({
			status: outcome.status,
			stopReason: outcome.stopReason,
			summary: outcome.output.slice(0, 240) || undefined,
		});
		// 全文另存：台账只有摘要，主 agent 要的是完整结论。前台后台都落，
		// 上下文被压缩掉之后还能靠 subagent_collect 捞回来。
		lastStoredFinishedAt = writeStoredOutput({
			sessionId,
			agent: canonicalName,
			cwd: effectiveCwd,
			status: cancelledRuns.has(sessionId) ? "cancelled" : outcome.status,
			stopReason: outcome.stopReason,
			// 原因与 output 分开存：`output` 是 `getFinalOutput()`（失败时捞到的是中间轮
			// 进度话），`errorMessage` 才是「为什么死」。两者都要，collect 才说得清。
			//
			// 必须过 `redactForDisk`：它是 `JSON.stringify(providerErrorBody)`，
			// 实测最长 1565 字且带整段网关响应。`.out.json` 落盘前**不过脱敏**，
			// 而同仓 `persistRun` 的 task、errlog 的 message 都过 —— 这里是第三条
			// 通道，不补就是漏网的口子（上游一回显 key 就直接进盘）。
			errorMessage: currentResult.errorMessage
				? redactForDisk(currentResult.errorMessage).text
				: undefined,
			turns: currentResult.usage.turns,
			usage: currentResult.usage,
			output: outcome.output,
			stderr: currentResult.stderr ? currentResult.stderr.slice(-4000) : undefined,
			attempts,
			model,
			thinkingLevel,
			thinkingSource: resolved.source,
			tier: resolved.tier,
			roleModelsMode: roleMode,
			finishedAt: Date.now(),
		});
		// P4：run 结束时这个成员还有几条 steer 没被消费。
		// 正常路径恒 0（每轮 turn_end 都 drain）；>0 说明最后一条指令写在了
		// 「最后一次 LLM 调用之后」—— 没人读过，而 steer.sent 已记「已写入」。
		// 不在这儿如实记账，父 agent 看到的回执就是假的。
		let steerLeftPending = 0;
		if (opts?.batchId && steerDirForCurrentRun) {
			try {
				steerLeftPending = steerCounts(RUN_DIR, opts.batchId, sessionId).pending;
			} catch {
				/* 目录没了 = 没有待消费，按 0 走 */
			}
		}
		// 未消费的 steer 单独一条事件：混在 run.end 的 summary 里 grep 不到，
		// 而「这条指令没送到」正是需要按 kind 汇总的那类事实。
		if (steerLeftPending > 0) {
			appendFeed(
				makeFeedEntry({
					kind: "steer.left_pending",
					actor: agentKey(agent),
					target: sessionId,
					summary: `${steerLeftPending} 条指令未被本次运行消费（写在最后一次 LLM 调用之后；续跑会带上）`,
					runId: sessionId,
					batchId: opts?.batchId,
				}),
			);
		}
		appendFeed(
			makeFeedEntry({
				kind: "run.end",
				actor: agentKey(agent),
				target: sessionId,
				summary:
					`${cancelledRuns.has(sessionId) ? "cancelled" : outcome.status}${outcome.stopReason ? ` · ${outcome.stopReason}` : ""} · ${currentResult.usage.turns} 轮 · out=${currentResult.usage.output} tok` +
					(steerLeftPending > 0 ? ` · ⚠ ${steerLeftPending} 条指令未被本次运行消费（写在结束之后；续跑会带上）` : ""),
				runId: sessionId,
				batchId: opts?.batchId,
				// 不填 costTokens：`usage.contextTokens` 是「上下文占了多少窗口」，
				// 跟调度侧 `cost_tokens`（累计花费）不是一个量，混在同一个字段里
				// 会让合并视图求和得出无意义的数。
			}),
		);
		// 终态三处（台账 / .out.json / feed）已写完 —— **先标 finalized 再碰 UI**：
		// `emitUpdate` 是外部回调，抛错会跳到 finally；那里看到 `!finalized` 就会把
		// 刚写好的 done 覆盖成 failed/internal，真结论被占位文本顶掉。
		finalized = true;
		// 节流会把最后一次更新压住 —— 收尾 force 一次，否则 UI 停在「running...」
		emitUpdate(true);
		// P3 单一真源：用 .out.json 落盘时那个时间戳，别再 Date.now() ——
		// 相邻两次取时间同毫秒完全可能，deliveryKey 在 collect（读盘）与
		// queueWake（读内存）两条路径就会各算各的，同一条结论推两遍。
		currentResult.finishedAt = lastStoredFinishedAt ?? Date.now();
		currentResult.extended = timeoutExtensions || undefined;
		currentResult.declaredTimeoutMs = timeoutMs;
		currentResult.elapsedMs = Date.now() - startedAt;
		// 终态写入后同进程没人再触发刷新；开短期轮询，兼顾跨进程续跑与到点消失。
		watchStatusForAWhile(opts?.ui ?? null);
		return currentResult;
	} catch (err) {
		// internal 是最底层：异常从这里冒泡给调用方（parallel 路径由
		// `concurrency.ts` 的 `mapWithConcurrencyLimit` 再记一条带 batch index 的，
		// **两条是故意的** —— 这里带原始栈与 sessionId，那里带槽位，删任一条都会丢证据）。
		// `finally` 拿不到异常对象，所以栈痕迹只能在这里留 —— 否则那三处
		// 「见 subagent-runs/_errors.log」永远指向一个空文件（实测 7 条内部失败无迹可查）。
		if (shouldLogInternalError(finalized, err)) {
			logMechanismError("internal", err, { sessionId, agent: agentKey(agent), task });
		} else if (!finalized) {
			// `finalized` 之后炸的那类（UI 回调）不进 finally 的补写分支，不需要文案；
			// 剩下只有 stale ctx —— 它是契约内收尾，不落盘。
			unloggedCause = "会话收尾 stale ctx，未记日志";
		}
		throw err;
	} finally {
		// 出口第一件事：停监视器，再还槽。顺序反了的话，万一 `release()` 将来变成可抛
		// （比如加了队列唤醒），`stop()` 就被跳过 —— 那个定时器会对已结束的任务继续判
		// 卡死，`syncRun(force)` 把 `running` 写回台账，而 running 是跨批闸的占位依据。
		stuckWatch?.stop();
		// 溢出槽与常驻槽**互斥**：溢出那次根本没 acquire 成功，调 release 会多减一个。
		if (usedOverflow) {
			// 不 clamp：减法只该发生一次，真漂了就该看得见（`Math.max(0, …)`
			// 会把「多减了」藏成正常值，而这类漂移正是并发上限悄悄松动的来源）。
			overflowUsed--;
			if (overflowUsed < 0) {
				logMechanismError("overflow-counter", new Error(`overflowUsed 出现负值 ${overflowUsed}`), {
					sessionId,
					detail: { batchId: opts?.batchId },
				});
				overflowUsed = 0;
			}
			// 只在**归零**那一刻记：溢出能力恢复是个值得知道的状态变化，
			// 每次溢出任务结束都记则全是噪音。
			if (overflowUsed === 0) {
				appendFeed(
					makeFeedEntry({
						kind: "gate.overflow.restored",
						actor: agentKey(agent),
						target: sessionId,
						summary: "溢出槽已全部归还（常驻槽仍占满时不再放行增量）",
						runId: sessionId,
						batchId: opts?.batchId,
					}),
				);
			}
		} else childSlots.release(slotKind);
		// 走到这里但终态没落盘 = 中间抛了（写临时 prompt 失败 / fs 抖动 / 事件处理器抛）。
		// 不补的话台账永远停在 running，collect 一直答「还没完成」，要等 STALE_RUNNING_MS
		// STALE_RUNNING_MS 才降级 —— 那时已经没人记得发生了什么。
		if (!finalized) {
			// stale ctx 不落盘，这里就不能再说「见日志」—— 否则台账把模型指向一个永远空的文件。
			const causeHint = unloggedCause ?? "见 subagent-runs/_errors.log";
			// feed / 台账 / .out.json 三处口径必须一致：resume 路径同样补写。
			// 原来台账+.out.json 被 `!opts?.resume` 挡住，feed 却无条件写 —— 结果是
			// 「续跑中途抛异常」时 feed 说 failed、台账永停 running、collect 回落到
			// 上一 attempt 的旧输出，看起来像「续跑成功但结论没变」。
			// 【语义变化】修后 resume 失败的 collect 返回本次错误，不再回落旧结论。
			try {
				syncRun({ status: "failed", stopReason: "internal", summary: `派活过程中抛出未捕获错误（${causeHint}）` });
			} catch {
				/* 连台账都写不进就算了 */
			}
			try {
				writeStoredOutput({
					sessionId,
					agent: canonicalName,
					cwd: effectiveCwd,
					status: cancelledRuns.has(sessionId) ? "cancelled" : "failed",
					stopReason: cancelledRuns.has(sessionId) ? "cancelled" : "internal",
					turns: currentResult.usage.turns,
					usage: currentResult.usage,
					output: `派活过程中抛出未捕获错误，${causeHint}`,
					attempts,
					finishedAt: Date.now(),
				});
			} catch {
				/* 还能怎么办 */
			}
			// feed 补一条终态：appendFeed 永不 throw，这里安全。放在最后 ——
			// 台账写成功后它必成；台账也败了它至少留下「这条派活非正常结束」的痕。
			appendFeed(
				makeFeedEntry({
					kind: "run.end",
					actor: agentKey(agent),
					target: sessionId,
					summary: `${cancelledRuns.has(sessionId) ? "cancelled" : "failed"} · internal（${cancelledRuns.has(sessionId) ? "已取消" : "未捕获异常"}，${causeHint}）`,
					runId: sessionId,
				}),
			);
		}
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir) {
			try {
				fs.rmdirSync(tmpPromptDir);
				liveTmpArtifacts.delete(tmpPromptDir);
			} catch {
				/* ignore */
			}
		}
	}
}

const TeamSchema = Type.Optional(
	Type.String({
		description:
			'Team name = subdirectory under agents/. Omit to search everywhere; pass it when the same role name exists in several teams.',
	}),
);

const PerTaskTimeout = Type.Optional(
	Type.Number({
		description:
			"Per-round wall-clock limit in ms. Overrides the batch timeoutMs. NOT a hard cap: a run that is still making progress gets up to 3 more rounds, then a 5 min grace — worst case = this × 4 + 5 min.",
		// 与顶层 timeoutMs 同一个上限。不封的话 tasks[] / chain 的单个任务能声明 24 小时墙钟，
		// 而 `ORPHAN_MAX_AGE_MS`（孤儿 prompt 目录清扫）正是按这个上界推的 —— 超出部分的任务
		// 还在跑，它自己的临时目录就被判孤儿清掉了。
		minimum: 1,
		maximum: MAX_TIMEOUT_MS,
	}),
);

/**
 * 枚举参数：用本仓 typebox 实例的 `Type.Unsafe` 声明，不用 pi-ai 的 `StringEnum`。
 *
 * `StringEnum` 返回的是 pi-schema 的 `Schema<T>`（开放索引签名 + `[STATIC]?: T` 品牌），
 * 不带 typebox 的 `~kind` / `~unsafe`，所以 typebox 的 `Static<>` 分支链匹配不到它，
 * 静默退化成 `unknown`（pi 1.5.0 起本文件 16 处报错）。同文件里 `Type.String` 那些没事 ——
 * 只有这个外来 schema 类型中招。
 *
 * 与 `StringEnum` **语义等价**：`enum` / `type` / `description` / `default` / `required`、pi-schema 的
 * 校验结论、5 个工具的线上 JSON 全部一致（实测逐字节对拍）。唯一差别是旧写法经 `Type.Optional`
 * 会多一个**可枚举**的 `~optional: true`（非标准键，会随 JSON.stringify 上 wire），新写法里
 * `~unsafe` / `~optional` 都不可枚举 —— 新版更干净，不是回归。
 *
 * `default` 用 `NoInfer<T>` 钉住 —— 用 `TSchemaOptions` 的话 `default` 是 `unknown`，
 * `default: "usr"` 这种写错的值会静默通过（旧 `StringEnum` 的签名是 `default?: T[number]`，会报
 * TS2820）。不钉也拦不住 `{ type: "number" }` 这种覆盖基础键的选项。
 */
/**
 * 把 `task` / `taskFile` 解析成最终正文。
 *
 * **为什么需要 taskFile**：长任务（2600+ 字、十几个转义引号）塞进 JSON 时，
 * 输出预算一耗尽就被截在半截（`"notify": all` 少个引号），而 pi 在 schema
 * 校验**之前**就 JSON.parse 失败 → **整个 tool call 挂掉**，一个成员的错拖垮整批。
 * 扩展拿不到参数，没法在 handler 里补救，只能在源头减少长字符串。
 *
 * 互斥是硬要求：两个都传说明调用方没想清楚，宁可拒也不猜。
 */
/**
 * taskFile 的上限。不是拍脑袋：正文进 argv，而 macOS 的 `ARG_MAX` 是 1MB
 * （含所有参数与环境变量）。留一半余量给别的参数。
 */
const TASK_FILE_MAX_BYTES = 256 * 1024;

function resolveTaskText(
	i: { task?: string; taskFile?: string },
	cwd: string,
): { text: string } | { error: string } {
	const tf = i.taskFile?.trim();
	if (!tf) return { text: i.task ?? "" };
	if (i.task?.trim()) {
		return { error: "task 与 taskFile 只能二选一 —— 传 taskFile 时 task 留空。" };
	}
	try {
		// 按 ctx.cwd 解析：pi 的工作目录与进程 cwd 可以不同（会话切过目录）。
		const abs = path.resolve(cwd, tf);
		// **上限是硬的**：正文最终进子进程的 argv（`args.push("Task: ...")`），
		// 而 `getconf ARG_MAX` 在 macOS 是 1MB。超了 spawn 会抛 E2BIG，
		// 报错是 OS 级噪音、完全不指向 taskFile。文件含 NUL 更糟 —— spawn 直接
		// 抛 ERR_INVALID_ARG_VALUE。宁可在这里给一条人话。
		const size = fs.statSync(abs).size;
		if (size > TASK_FILE_MAX_BYTES) {
			return {
				error:
					`taskFile 太大（${tf}：${(size / 1024).toFixed(0)} KB，上限 ${TASK_FILE_MAX_BYTES / 1024} KB）。` +
					`正文要进子进程命令行（ARG_MAX ≈ 1MB，含其他参数与环境下），请拆成多次派活用 {previous} 串起来，或先写一份摘要再派。`,
			};
		}
		const text = fs.readFileSync(abs, "utf8");
		if (text.includes("\u0000")) {
			return { error: `taskFile 含 NUL 字节（${tf}）—— spawn 会直接抛错。请确认这是文本文件。` };
		}
		return { text };
	} catch (err) {
		return {
			error: `读不到 taskFile：${tf}\n${err instanceof Error ? err.message : String(err)}\n相对路径按 cwd（${cwd}）解析。`,
		};
	}
}

/**
 * 把一批参数里的 `taskFile` 就地展开成正文，失败返回错误文案。
 *
 * **必须在 execute 入口、任何登记之前调一次**：background 分支里
 * `runSubagentInvocation` 是**不 await** 的（见 `startBackgroundInvocation`），
 * 它返回的 `isError` 结果会被 `void task.catch(...)` 丢掉 —— 只处理 reject。
 * 于是「task 与 taskFile 同时传」这类入口拒绝在后台模式下变成**假回执**：
 * 主 agent 收到「已后台派出 N 个」，台账 / feed / errlog 一条都没有（2026-11-10 真机：
 * 4 个后台任务静默消失，排查方向被引到「派发失败」而不是「回执撒谎」）。
 *
 * 幂等：成功展开后清掉 `taskFile`，`runSubagentInvocation` 内部再调一次是空操作。
 */
export function expandTaskFiles(
	params: Static<typeof SubagentParams>,
	cwd: string,
): string | null {
	const expand = (who: string, holder: { task?: string; taskFile?: string }): string | null => {
		const r = resolveTaskText(holder, cwd);
		if ("error" in r) return `${who}：${r.error}`;
		// 空正文 = 派一个什么都不做的任务，比报错更坏（花的钱一样，结论是幻觉）。
		if (!r.text.trim())
			return `${who}：任务正文是空的${holder.taskFile ? `（taskFile: ${holder.taskFile}）` : ""}。`;
		holder.task = r.text;
		// 幂等标记：再展开时 `resolveTaskText` 走 task 分支，不会重报互斥。
		holder.taskFile = undefined;
		return null;
	};
	for (const [i, t] of (params.tasks ?? []).entries()) {
		const bad = expand(`tasks[${i}] ${t.agent}`, t);
		if (bad) return bad;
	}
	for (const [i, st] of (params.chain ?? []).entries()) {
		if (st.task !== undefined || st.taskFile !== undefined) {
			const bad = expand(`chain[${i}] ${st.agent ?? "?"}`, st);
			if (bad) return bad;
		}
		for (const [j, t] of (st.tasks ?? []).entries()) {
			const bad = expand(`chain[${i}].tasks[${j}] ${t.agent}`, t);
			if (bad) return bad;
		}
	}
	if ((params.tasks?.length ?? 0) === 0 && (params.chain?.length ?? 0) === 0 && (params.agent || params.taskFile !== undefined)) {
		// 只在**没有并行/串行成员**时才按 single 展开：顶层多余的 `agent` 配 `tasks[]`
		// 是旧代码容忍的写法（权威判据是 `runSubagentInvocation` 里的 `hasSingle`
		// = `agent && (task || taskFile)`，这类任务按 parallel 跑）。
		// 与新这里的差异是**有意的**：`{agent}` 无正文时本处算 single，于是报
		// 「任务正文是空的」（比旧的 `Invalid parameters` 具体），而有 tasks 时不展开。
		// 改模式判据时两处一起改，别只改一处（M167 钉着后半句）。
		const bad = expand(`single ${params.agent ?? "?"}`, params);
		if (bad) return bad;
	}
	return null;
}

function EnumParam<T extends string>(
	values: readonly T[],
	options?: { description?: string; default?: NoInfer<T> },
) {
	return Type.Unsafe<T>({ type: "string", enum: values, ...options });
}

/**
 * 只读派活。子进程里 write / edit 被 `--exclude-tools` 摘掉。
 * bash 留着 —— 只读角色的 `git diff`、跑测试全靠它（见 agents.ts 的 shortcut 注释）。
 */
const ReadOnlySchema = Type.Optional(
	Type.Boolean({
		description:
			'Strip write and edit from the child\'s tools. Use it for 审/查 tasks instead of writing "只读，不要改文件" into the task text (prose cannot stop bash). bash and MCP tools stay available and can still write; a child you dispatch inherits the flag, so it cannot widen itself.',
	}),
);

const ThinkingSchema = Type.Optional(
	EnumParam(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
		description:
			"Thinking level for the child. Applied whenever you pass it. Omit it: the child inherits the dispatcher's level. Setting a model does not suppress that level.",
	}),
);

/**
 * 按次指定模型。为什么需要：角色 md 不写 `model:` 就继承派活方，58/58 台账实测全是同一个
 * 模型 —— 一个 30 秒探针和 62 轮对抗验收同价同档。写进角色 md 会随包发布（本机模型不进包），
 * 所以只能在这里按次指定。
 */
const ModelSchema = Type.Optional(
	Type.String({
		description:
			'Model for the child, e.g. "provider/group/flash-all". Overrides the role md model and the dispatcher\'s, and is inherited by subagent_continue. Blank or malformed values are ignored (the role / dispatcher model applies). Pass it to lift a heavy review instead of writing model: into a role file (role files ship in the package).',
	}),
);

const WriteScopeSchema = Type.Optional(
	Type.Array(Type.String(), {
		description:
			'Path prefixes this task may write (e.g. ["src/auth", "docs/"]). Concurrent tasks in the same batch whose scopes overlap are rejected before dispatch. Omit = unrestricted; unscoped tasks are flagged in subagent_status.',
	}),
);

const TaskItem = Type.Object({
	agent: Type.String({
		description:
			'Agent name: a bare role name (e.g. "reviewer") when it is unique across teams, or "team/role" when several teams share that role',
	}),
	// ⚠ 真实事故（2026-11-05，多个窗口复现）：模型把 2600+ 字的 task 直接塞进
	// JSON，里面还有 12 个转义引号 → 输出预算耗尽时 JSON 被截在半截
	// （`"notify": all` 少个引号）→ **整个 tool call 解析失败**，一个成员的错
	// 拖垮整批。这是 JSON 解析层的事（pi 核心在 schema 校验之前就 reject），
	// 扩展拿不到参数，没法在 handler 里补救 —— 只能在源头减少长字符串。
	//
	// 对策：**长任务走文件**。task 保持一句话，正文写进文件传 taskFile。
	// JSON 里只剩一个短路径，转义风险归零。
	task: Type.Optional(
		Type.String({
			description:
				"Short instruction (aim for ≤800 chars). For anything longer — review briefs, checklists, multi-paragraph context — write it to a file first and pass taskFile instead. Long tasks with escaped quotes (\") get truncated mid-JSON and the ENTIRE tool call fails to parse.",
		}),
	),
	taskFile: Type.Optional(
		Type.String({
			description:
				"Path to a file whose contents become the task. Use this for long tasks so the JSON stays short and cannot be truncated. `task` and `taskFile` are mutually exclusive; relative paths resolve against cwd.",
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	timeoutMs: PerTaskTimeout,
	team: TeamSchema,
	readOnly: ReadOnlySchema,
	model: ModelSchema,
	thinking: ThinkingSchema,
	writeScope: WriteScopeSchema,
});

/**
 * chain 的一步。两种写法二选一：
 *
 *   { agent, task }         一个角色
 *   { tasks: [ {agent,task}, ... ] }  一组角色同时跑（团队里的「同一 Gate 内并行」）
 *
 * 并行步的成员都能用 `{previous}`，拿到的是上一步的汇总。
 */
const ChainItem = Type.Object({
	agent: Type.Optional(
		Type.String({
			description: 'Agent name: a bare role name (e.g. "reviewer") when it is unique across teams, or "team/role" when several teams share that role (single-agent step)',
		}),
	),
	task: Type.Optional(Type.String({ description: "Task with optional {previous} placeholder (single-agent step)" })),
	taskFile: Type.Optional(
		Type.String({ description: "Path to a file whose contents become the task. Mutually exclusive with task." }),
	),
	tasks: Type.Optional(
		Type.Array(TaskItem, {
			description: "Run these concurrently as one step; their combined output becomes {previous} for the next step.",
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	timeoutMs: PerTaskTimeout,
	team: TeamSchema,
	readOnly: ReadOnlySchema,
	model: ModelSchema,
	thinking: ThinkingSchema,
	// 单角色步也要能声明：闸的拒绝文案就建议「串行成 chain 的两步」，那条路必须同样受约束
	writeScope: WriteScopeSchema,
});

const AgentScopeSchema = EnumParam(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const ContinueParams = Type.Object({
	sessionId: Type.String({ description: "Session ID returned by a failed subagent result" }),
	cwd: Type.String({
		description: "The SAME cwd the original subagent ran in. A different cwd silently starts a new session.",
	}),
	task: Type.String({ description: "What to do next, given where the previous run left off" }),
	agent: Type.Optional(Type.String({ description: "Agent name from the failed result; re-applies its system prompt" })),
	team: TeamSchema,
	timeoutMs: Type.Optional(
		Type.Number({ description: "Wall-clock limit in ms. Default 20 minutes.", minimum: 1, maximum: MAX_TIMEOUT_MS }),
	),
	notify: Type.Optional(
		EnumParam(["off", "critical", "all"] as const, {
			description: 'Push a notification when the resume finishes. Actual default follows the context: TTY = "all", no TTY = "off". "critical" = only if it failed again.',
		}),
	),
	board: Type.Optional(
		Type.String({
			description:
				"Board runId from a parallel result (the last segment of the board path). Prepends the OTHER members' conclusions to the task — that is the relay step (方案 §2.1 Round N). Your own slot is excluded. Read-only addition; omit for a plain resume.",
		}),
	),
	notifyChannel: Type.Optional(
		EnumParam(["terminal", "voice", "feishu", "wechat"] as const, {
			description: 'Where to push. Default "terminal" = macOS Notification Center.',
		}),
	),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(
		Type.String({
			description:
				'Agent name: a bare role name (e.g. "reviewer") when it is unique across teams, or "team/role" when several teams share that role (for single mode)',
		}),
	),
	task: Type.Optional(
		Type.String({
			description:
				"Short instruction for single mode (aim for ≤800 chars). For longer briefs use taskFile — long tasks with escaped quotes get truncated mid-JSON and the whole call fails to parse.",
		}),
	),
	taskFile: Type.Optional(
		Type.String({
			description: "Path to a file whose contents become the task (single mode). Mutually exclusive with task.",
		}),
	),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	background: Type.Optional(
		Type.Boolean({
			description:
				"Return immediately with session IDs instead of waiting. Each subagent pushes its result back as a new message the moment it finishes, so finish your turn after dispatching instead of polling subagent_collect. Supports single and parallel only, not chain. DEFAULT: parallel with >1 tasks is background automatically in interactive sessions; single and pi -p / bridges stay synchronous. Explicit true/false always wins.",
			// 刀 3：删掉 default:false —— pi-schema 把它当 NEUTRAL_KEYWORDS（不会填值），
			// 它只是给模型读的声明，与「parallel 条件默认 true」直接矛盾。条件默认写进正文。
		}),
	),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	team: TeamSchema,
	// 顶层 writeScope 只对 single 模式生效（并发模式按每个 task 各自声明）
	writeScope: Type.Optional(
		Type.Array(Type.String(), {
			description:
				'Single mode only: path prefixes this task may write (e.g. ["src/auth"]). Used for cross-batch conflict checks — a second dispatch whose scope overlaps a still-running one is rejected. Parallel/chain declare it per task instead.',
		}),
	),
	concurrency: Type.Optional(
		Type.Number({
			description:
				`How many subagents start at once (separate from the batch size, which can be up to ${MAX_PARALLEL_TASKS}). Each is a full pi process (~300MB RSS). Default 2, max ${MAX_CHILDREN} — that is also the slot ceiling, so passing more than ${MAX_CHILDREN} cannot increase real parallelism. Raise only when the machine is otherwise idle.`,
			minimum: 1,
			maximum: MAX_CONCURRENCY_LIMIT,
		}),
	),
	timeoutMs: Type.Optional(
		Type.Number({
			description:
				"Per-round wall-clock limit in ms. Default 20 minutes. NOT a hard cap: a run that is still making progress gets up to 3 more rounds (each as long again), then a 5 min grace — worst case = timeoutMs × 4 + 5 min. Extensions are reported in the result and the ledger.",
			minimum: 1,
			maximum: MAX_TIMEOUT_MS,
		}),
	),
	readOnly: ReadOnlySchema,
	model: ModelSchema,
	thinking: ThinkingSchema,
	notify: Type.Optional(
		EnumParam(["off", "critical", "all"] as const, {
			description:
				'Push a batch summary when it finishes. Actual default follows the context: TTY (you are at the terminal) = "all", no TTY (voice app / background task) = "off" because the main agent reports instead. "critical" = only when something failed.',
		}),
	),
	notifyChannel: Type.Optional(
		EnumParam(["terminal", "voice", "feishu", "wechat"] as const, {
			description:
				'Where to push when notify is on. Default "terminal" = macOS Notification Center. Other channels use the channel spool.',
		}),
	),
});

interface InvocationArgs {
	params: Static<typeof SubagentParams>;
	ctx: ExtensionToolContext;
	signal: AbortSignal | undefined;
	onUpdate: OnUpdateCallback | undefined;
	/** 后台模式预生成的会话 ID，按任务顺序注入；缺项由 runSingleAgent 自己生成。 */
	sessionIds?: (string | undefined)[];
	/** 后台模式：子进程独立进程组，不受主 pi 侧进程组信号影响。 */
	detached?: boolean;
	/** 每个任务 resolve 后回调一次（后台模式用它把结果主动推回主 agent）。 */
	onTaskDone?: (result: SingleResult, batchId?: string) => void;
	/** 是否后台派活：写进台账，供无参 collect 与 status 区分前台任务。 */
	backgroundMode?: boolean;
	/**
	 * 批次号：同一次 tool call 派出的所有成员共用。前台不传则本函数现生成一个；
	 * 后台必须传 —— queueWake 靠它算「这批还有谁没回来」，台账里的 batchId 要与之一致。
	 */
	batchId?: string;
	/** spawn 出来的 proc 上报给批次层 —— kill 快捷键按 batchId 找到要杀的进程组。 */
	onProc?: (proc: import("node:child_process").ChildProcess) => void;
	/**
	 * 外层（background）已经预检过了，内层跳过。
	 *
	 * 为什么必须跳：background 在 `backgroundBatches.set` **之后**才调本函数，内层若再拒
	 * 一次，没有任何成员会触发 `onTaskDone` → 批次登记永不释放 → `queueWake` 永久挂起、
	 * `subagent_status` 幽灵 running。外层刚判过、毫秒内再判一次本就没意义。
	 */
	prechecked?: boolean;
}

/**
 * 闸拒绝的留痕（活动流 + 机制日志）。
 *
 * 为什么必须留：主 agent 被拒后会反复重试同一个 scope 派活，而失败是确定性的。
 * 盘上没有任何痕迹时，排查只能靠对话回放。本仓对 `cwd-missing` / `children-limit`
 * 早就是「拒了写一行台账」，这里跟上。
 */
const gateRejectAt = new Map<string, number>();
/** 同一处拒绝 60 秒内只落一次 feed：主 agent 被拒后会**反复重试**，而 feed 不轮转。 */
const GATE_REJECT_FOLD_MS = 60_000;

/**
 * 闸拒绝的留痕。`stage` 可指定 —— 现默认仍是 `scope-gate`（写范围闸的历史口径，既有调用零变化），
 * 但**预检拒绝必须传自己的 stage**：本仓刚在 `unknown-agent` 上踩过「台账一律 early-exit，
 * 排查方向全错」的同款坑，把预检错挂到 scope-gate 名下就是重演它。
 *
 * `identify`：落盘与折叠的**身份行**，默认取 reason 首行。写范围闸的 reason 首行就带具体
 * 冲突路径，所以默认成立；但预检的文案首行是常量「派活预检失败」，照默认走会两个后果：
 *  `_errors.log` 里那条记录零识别信息（没有槽位 / 错名 / cwd），事后答不了「拒的是哪个」；
 *  折叠 key 恒定 → 60 秒内**不同原因**的拒绝塔成一条（改个错名重试看不到新条目）。
 */
function noteGateReject(
	where: string,
	reason: string,
	stage = "scope-gate",
	identify?: string,
	/** 批次号：喂进 feed 才能把这批拒绝和它的成员串起来（`subagent_status` / 手工 jq 都要用）。 */
	batchId?: string,
): void {
	const ident = identify ?? reason.split("\n")[0] ?? "";
	const key = `${where}\u0000${ident}`;
	const now = Date.now();
	const last = gateRejectAt.get(key);
	if (last === undefined || now - last >= GATE_REJECT_FOLD_MS) {
		gateRejectAt.set(key, now);
		appendFeed(
			makeFeedEntry({ kind: "gate.reject", actor: "parent", target: where, summary: reason, batchId }),
		);
	}
	// batchId 只进 feed，不进 errlog 的 `sessionId` —— 后者语义是「子任务会话」，
	// 拿批次号冒充会让 `_errors.log` 的按 sessionId 查询串错。
	logMechanismError(stage, new Error(ident || stage), { detail: { where, ...(batchId ? { batchId } : {}) } });
}

/**
 * 派活预检的**槽位摊平**（纯函数，可单测、可变异）。
 *
 * 三处回退链必须与运行时逐字一致，否则预检会误拒本来能跑的批：
 *  - `chain[i].tasks[j]` 的 cwd 是 `t.cwd`（运行时并行步只传 `t.cwd`，`step.cwd` 对它无效）
 *  - `chain[i]` 的 agent 只在**没有并行成员**时才进（有 tasks 时运行时 `continue`，从不读它）
 *  - team 链：成员 → 步 → 批
 *
 * 抽成导出函数是因为它以前写在 `dispatchPrecheck` 里、零覆盖 —— 实测把 chain 任一
 * 循环删掉，685 条测试全绿，而「带槽位 label」正是本功能的卖点。
 */
export function dispatchSlots(params: {
	tasks?: { agent: string; cwd?: string; team?: string }[];
	chain?: { agent?: string; cwd?: string; team?: string; tasks?: { agent: string; cwd?: string; team?: string }[] }[];
	team?: string;
}): { label: string; agent: string; cwd?: string; team?: string }[] {
	const flat: { label: string; agent: string; cwd?: string; team?: string }[] = [];
	for (const [i, t] of (params.tasks ?? []).entries()) {
		flat.push({ label: `tasks[${i}]`, agent: t.agent, cwd: t.cwd, team: t.team ?? params.team });
	}
	for (const [i, st] of (params.chain ?? []).entries()) {
		if (st.agent && !(st.tasks && st.tasks.length > 0)) {
			flat.push({ label: `chain[${i}]`, agent: st.agent, cwd: st.cwd, team: st.team ?? params.team });
		}
		for (const [j, t] of (st.tasks ?? []).entries()) {
			flat.push({
				label: `chain[${i}].tasks[${j}]`,
				agent: t.agent,
				cwd: t.cwd,
				team: t.team ?? st.team ?? params.team,
			});
		}
	}
	return flat;
}

/**
 * 派活预检：名字判定（纯函数在 `agents.ts`）+ cwd 存在性（需要 I/O，只能住这里）。
 *
 * 返回拒绝文案，null = 放行。**只拦 parallel / chain 批次** —— single 走运行时的
 * `failEarly`，本来就是 0ms 返回 + 台账/`.out.json`/feed 三留痕，预检是纯冗余。
 *
 * cwd 判定**不做任何运行时没做的归一**：运行时 `effectiveCwd = normalizeCwd(cwd ?? defaultCwd)`，
 * 而 `normalizeCwd` 是 realpath 失败就原样返回 —— `fs.existsSync("~/foo")` 恒 false，
 * 运行时本来就拒。预检若替它展开 `~`，会放行运行时必拒的路径，正好制造「预检说 OK、
 * spawn 却 cwd-missing」的漂移（与「同源」目标直接冲突）。
 *
 * `isDir` 可注入，只为单测能打 cwd 分支（默认就是真 `isDirectory`）。
 */
/** 导出供单测：cwd 分支以前零覆盖（整段删掉 685 条测试全绿）。 */
export function dispatchPrecheck(
	agents: AgentConfig[],
	params: Static<typeof SubagentParams>,
	isDir: (p: string) => boolean = isDirectory,
	hidden: AgentConfig[] = [],
): string | null {
	const flat = dispatchSlots(params);
	if (flat.length === 0) return null;

	const lines: string[] = [];
	for (const r of unknownAgentReasons(agents, flat, params.team, hidden)) {
		lines.push(`  - ${r.label}：${r.reason}`);
	}
	for (const t of flat) {
		if (t.cwd === undefined) continue;
		// `existsSync` 对**文件**也返回 true —— cwd 指向文件时预检会放行，运行时
		// `spawn({cwd})` 抛 ENOTDIR，0ms 死、整批干等，正是本批要消灭的形态。
		// `statSync` 抛错（不存在 / 无权限）一律当作不存在（fail closed，与运行时同结果）。
		if (!isDir(t.cwd)) lines.push(`  - ${t.label}：工作目录不存在：${t.cwd}`);
	}
	if (lines.length === 0) return null;
	return [
		"派活预检失败，一个任务都没派出去：",
		...lines,
		'改好角色名 / cwd 后重派。要确认团队里有哪些角色，用 subagent_list({ team: "…" })。',
	].join("\n");
}

/**
 * 预检拒绝的**身份行**（给 errlog 与折叠 key 用）。
 *
 * 拒绝文案首行是常量 —— 直接拿它当 ident 会让 `_errors.log` 里那条记录零识别信息、
 * 且 60s 内不同原因的拒绝共用同一个折叠 key（改个错名重试看不到新条目）。
 * 取首个具体槽位行即可区分：`tasks[2]：没有角色 "x"…`。
 */
export function precheckIdentity(reason: string): string {
	const detail = reason.split("\n").slice(1).find((l) => l.trim().startsWith("- "));
	const line = (detail ?? reason.split("\n")[0] ?? "").trim().replace(/^-[ \t]*/, "");
	// `_errors.log` 的 message 没有长度上限（`task` 有 240 字），而这条 ident 带候选清单，
	// 实测 200-400 字节。留够定位信息（槽位 + 错名 + 前几个候选）就截断。
	return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}



/**
 * 台账状态的计数。**两处共用**（`subagent_status` 的 status 空结果提示 / 头部统计）——
 * 两份同形状累加时，加第五种状态漏改一处不会报错。
 * 用 `in` 守一道：台账是外部可写的磁盘 JSON，`status` 不一定是那四值。
 */
function countStatuses(
	runs: readonly { status?: string }[],
): { running: number; done: number; recovered: number; failed: number; cancelled: number } {
	const counts = { running: 0, done: 0, recovered: 0, failed: 0, cancelled: 0 };
	for (const r of runs) {
		if (r.status && r.status in counts) counts[r.status as keyof typeof counts]++;
	}
	return counts;
}

/** 同批次闸用：把一批任务的 cwd 归一到 realpath（判定本身在 scope.ts）。 */
function scopeTasks<T extends { agent: string; writeScope?: string[]; cwd?: string }>(
	tasks: T[],
	fallbackCwd: string,
): { agent: string; writeScope?: string[]; cwd: string }[] {
	return tasks.map((t) => ({ agent: t.agent, writeScope: t.writeScope, cwd: normalizeCwd(t.cwd ?? fallbackCwd) }));
}

/**
 * 跨批闸的输入：声明摊平（`scope.ts` 的纯函数）+ cwd 归一。
 *
 * 两层分工：摊平与判定都在 `scope.ts`（可单测、可变异），这里只做**唯一需要 I/O 的**
 * 那一步 —— `realpathSync`，让 `/tmp/x` 与 `/private/tmp/x` 算同一处。
 */
function scopedTasksFor(params: Static<typeof SubagentParams>, fallbackCwd: string) {
	return collectScopedTasks(params, fallbackCwd).map((t) => ({ ...t, cwd: normalizeCwd(t.cwd ?? fallbackCwd) }));
}

/**
 * 本次派活里有没有「同一角色、同一 cwd、同一件事」在近 6 小时内做过。
 *
 * 只拼成一行提示、不拒绝：抗重复核是正当用法（改完再复核），硬闸会逼出绕过。
 * 判定是纯函数（`runs.ts` 的 `recentDuplicateHint`），这里只负责从参数里把
 * 三模式的任务摊平。
 */
function duplicateNote(params: Static<typeof SubagentParams>, fallbackCwd: string, log = false): string {
	const runs = readRuns();
	const seen = new Set<string>();
	const notes: string[] = [];
	const check = (agent: string | undefined, task: string | undefined, cwd: string | undefined) => {
		if (!agent || !task) return;
		const dir = normalizeCwd(cwd ?? fallbackCwd);
		const key = `${agent}\u0000${dir}`;
		if (seen.has(`${key}\u0000${task}`)) return;
		seen.add(`${key}\u0000${task}`);
		const hint = recentDuplicateHint(runs, { cwd: dir, agent, task });
		if (hint && !notes.includes(hint)) notes.push(hint);
	};
	check(params.agent, params.task, params.cwd);
	for (const t of params.tasks ?? []) check(t.agent, t.task, t.cwd);
	// chain 不在这里算：它的 task 含 `{previous}`，台账里记的是替换后的正文，
	// 只能等正文拼好在 chain 分支里逐算计（否则系统性漏报）。
	if (notes.length === 0) return "";
	// 落一条 feed：这条能力原来只在工具结果里出现，事后**没有任何可 grep 的落点** ——
	// 「它到底触发过没有」无法回答，等于加了一个不可观测的能力。
	// 只记命中次数与角色，不记 task 正文（那是别人的内容）。
	if (log) {
		appendFeed(
			makeFeedEntry({
				kind: "dup.hint",
				actor: "parent",
				target: notes.length > 1 ? `${notes.length} 个任务` : "1 个任务",
				summary: "同一 cwd 同一角色近 6h 已派过同类任务，结果正文已附提示",
			}),
		);
	}
	return `---\n${notes.join("\n\n")}\n---\n\n`;
}

/**
 * 未送达 steer 的对账尾巴。
 *
 * 写进 feed 是 write-only 遥测 —— 主 agent 修完一个 tool result 就不会回头重读了。
 * 必须在**它一定会看的**批次结果正文里露出来。
 *
 * 三条结果路径（parallel / chain / single）都要调：最初只接了 parallel，
 * 单派（最常见）和 chain 丢指令是完全无声的。
 */
function steerUndeliveredNote(batchId: string | undefined): string {
	if (!batchId) return "";
	let undelivered: Record<string, number>;
	try {
		undelivered = undeliveredInRun(RUN_DIR, batchId);
	} catch {
		return ""; // 对账失败不能把结果正文弄挂
	}
	const entries = Object.entries(undelivered).sort((a, b) => b[1] - a[1]);
	if (entries.length === 0) return "";
	// **必须有上限**：`_steer/<run>/` 下可以被塞进几千个子目录（同 uid 就能写），
	// 每条一行会把整个 tool result 撑爆，把真实结论挤出 50KB 保留窗口。
	// 安全审查实测：3000 个伪造 sid → 4.4 万字符直入上下文。
	const shown = entries.slice(0, STEER_REPORT_MAX_LINES);
	const total = entries.reduce((n, [, c]) => n + c, 0);
	const more = entries.length > shown.length ? `\n- …另有 ${entries.length - shown.length} 个成员` : "";
	return `\n\n⚠ 共 ${total} 条 steer 未送达（已下发但子 agent 没读到）：\n${shown
		.map(([sid, n]) => `- ${sid}: ${n} 条`)
		.join("\n")}${more}`;
}

/**
 * subagent 工具的执行体。抽成独立函数是为了让背景模式能脱离 tool 生命周期：
 * execute() 一 return，pi 就 abort 传给它的 signal，所以后台必须传 undefined。
 */
async function runSubagentInvocation({
	params,
	ctx,
	signal,
	onUpdate,
	sessionIds,
	detached,
	onTaskDone,
	backgroundMode,
	batchId: givenBatchId,
	onProc,
	prechecked,
}: InvocationArgs): Promise<AgentToolResult<SubagentDetails>> {
	// 一次 tool call 一个批次号（C8）：并行成员 / chain 各步 / single 都记进台账与 feed，
	// 事后能把「同一批」串起来。后台模式用 queueWake 那个 id（两者必须同一个）。
	const dispatchBatchId = givenBatchId ?? makeSessionId();
	const agentScope: AgentScope = params.agentScope ?? "user";
	pruneRunFiles();

	// ── taskFile 统一展开（三模式全覆盖，且在 dupNote 之前）──
	//
	// `execute` 入口已展开过一次（幂等）；这里保留是给**直接调本函数**的路径兜底 —— 当前
	// 三个 caller 全在 execute 路径内，所以它实际恒为 null（一个空的幂等调用，无害）。
	// 别把它当第二道防线：真防线在入口，因为 background 不 await，这里的 isError 会被丢。
	const expandError = expandTaskFiles(params, ctx.cwd);
	if (expandError) {
		return {
			content: [{ type: "text" as const, text: expandError }],
			details: {
				mode: "single" as const,
				agentScope,
				projectAgentsDir: null,
				results: [],
			},
			isError: true as const,
		};
	}

	// 只查一次：三模式摊平后逐条比对台账（≤6h、同 cwd、同角色、同 task）。
	const dupNote = duplicateNote(params, ctx.cwd, !backgroundMode);
	// 新的一批开始：清掉上一批的终态记录。状态栏反映本批，不是进程历史，
	// 否则多批连着跑会垒成「1 完成 · 3 失败」这种跟本批对不上的数。
	// 有任务仍在跑时不清，避免并行发起的两个 subagent 调用互相抹掉。
	if (![...liveRuns.values()].some((r) => r.status === "running")) {
		for (const [id, rec] of liveRuns) {
			if (rec.status !== "running") liveRuns.delete(id);
		}
	}
	refreshStatusLine(ctx.ui ?? null);
	const dispatchDefaults: DispatchDefaults = {
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		thinkingLevel: ctx.thinkingLevel,
		// 渠道与运行面是「派活方」的量，与 model 同族：在这一层定一次，随 dispatchDefaults
		// 一路传到 runSingleAgentOnce。不放模块级变量 —— 后台批次 / 并行的后续成员
		// 要过几分钟才进 runSingleAgentOnce，那会儿模块变量早被下一次 execute 覆盖了。
		origin: currentOrigin(),
		mode: ctx.mode,
	};
	const discovery = discoverAgents(ctx.cwd, agentScope);
	// 发现之后才有索引：baseline 只能在这之后挂（顺序错了字面量里填不进表）。
	const roleBaseline = normalizeBaseline(discovery.index?.modelBaseline as Record<string, unknown> | undefined);
	dispatchDefaults.modelBaseline = roleBaseline.baseline;
	const facts = modelFacts(ctx);
	dispatchDefaults.capabilityOf = facts.capabilityOf;
	dispatchDefaults.visionOf = facts.visionOf;
	dispatchDefaults.roleModelUnknownKeys = discovery.roleModelUnknownKeys;
	dispatchDefaults.hiddenByOrigin = discovery.hiddenByOrigin;
	dispatchDefaults.reportedConfigIssues = new Set<string>();
	dispatchDefaults.pendingConfigIssues = roleBaseline.issues;
	const agents = discovery.agents;
	const confirmProjectAgents = params.confirmProjectAgents ?? true;

	const concurrency = effectiveConcurrency(params.concurrency);
	const hasChain = (params.chain?.length ?? 0) > 0;
	const hasTasks = (params.tasks?.length ?? 0) > 0;
	// `task` 或 `taskFile` 任一即可 —— 只认 task 的话，纯 taskFile 派活会被
	// 判成「没给模式」，白白拒掉（真机踩过）。
	const hasSingle = Boolean(params.agent && (params.task || params.taskFile));
	const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

	const makeDetails =
		(mode: "single" | "parallel" | "chain", totalSteps?: number) =>
		(results: SingleResult[]): SubagentDetails => ({
			mode,
			agentScope,
			projectAgentsDir: discovery.projectAgentsDir,
			results,
			...(totalSteps != null ? { totalSteps } : {}),
		});

	if (modeCount !== 1) {
		// 错误消息里只要「名字（来源）」—— formatAgentList 带 description，接上去会把消息撑爆
	const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
		return {
			content: [
				{
					type: "text",
					text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
				},
			],
			details: makeDetails("single")([]),
			// 参数错误必须以错误身份返回，否则模型会把「一个都没派出去」当成成功。
			isError: true,
		};
	}

	// 派活预检：确定性早退（unknown-agent / cwd-missing）必须在**任何 spawn 之前**拦。
	// 不拦的话，0ms 就死掉的成员要拖到兄弟跑完才被报告（2026-11-07 实测 18 分钟）。
	// 放在 modeCount 校验之后、项目确认之前 —— 确认框不能弹完才拒。
	const precheckError = prechecked ? null : dispatchPrecheck(agents, params, undefined, discovery.hiddenByOrigin);
	if (precheckError) {
		noteGateReject("派活预检", precheckError, "dispatch-precheck", precheckIdentity(precheckError), dispatchBatchId);
		return {
			content: [{ type: "text", text: precheckError }],
			details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
			isError: true,
		};
	}

	// 无 UI 时**不能**跳过确认：`ctx.hasUI &&` 放在条件里等于「没有 UI 就不确认」，
	// 那是 fail-open。官方 gate 契约要求「safety decision 做不出来时 fail closed」。
	// 逃生舱是显式传 confirmProjectAgents: false。
	if (
		(agentScope === "project" || agentScope === "both") &&
		confirmProjectAgents &&
		!ctx.isProjectTrusted()
	) {
		if (!ctx.hasUI) {
			return {
				content: [
					{
						type: "text",
						text: "项目级团队未经确认：当前没有 UI 上下文，无法弹确认框。要么显式传 confirmProjectAgents: false（自行承担项目内角色的行为），要么在交互会话里跑一次。",
					},
				],
				details: makeDetails("single")([]),
				isError: true,
			};
		}
		const requestedAgentNames = new Set<string>();
		if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
		if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
		if (params.agent) requestedAgentNames.add(params.agent);

		const projectAgentsRequested = Array.from(requestedAgentNames)
			.map((name) => agents.find((a) => a.name === name))
			.filter((a): a is AgentConfig => a?.source === "project");

		if (projectAgentsRequested.length > 0) {
			const names = projectAgentsRequested.map((a) => a.name).join(", ");
			const dir = discovery.projectAgentsDir ?? "(unknown)";
			const ok = await ctx.ui.confirm(
				"Run project-local agents?",
				`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
			);
			if (!ok)
				return {
					content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
					details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
					// 用户拒绝不是成功：不带 isError，模型会当它「已派出」往下等结果。
					isError: true,
				};
		}
	}

	if (params.chain && params.chain.length > 0) {
		const results: SingleResult[] = [];
		// 未跑完的步不会出现在 results 里，总步数只能从入参取 —— 否则第 1 步
		// 跑完就会在 Total 行印「完成」，而链上还有两步没动。
		const totalSteps = params.chain.length;
		let previousOutput = "";
		// chain 的重复判据必须在 `{previous}` 替换**之后**算：台账里记的是替换后的
		// task，拿未替换的模板去比几乎恒不相等 —— 那等于给 chain 开系统性豁免。
		const dupNotes: string[] = [];

		// 写范围闸：**进门就把每一步的并行成员判一遍**，而不是逐步入场时再判。
		// 逐步判的代价是第 1 步可能已经跑完十分钟、写满文件，第 2 步才被拒 ——
		// 主 agent 会据此以为工作区干净。chain 相邻步串行，不算冲突。
		for (let i = 0; i < params.chain.length; i++) {
			const stepTasks = params.chain[i].tasks;
			if (!stepTasks || stepTasks.length === 0) continue;
			const stepScopeError = batchScopeGate(scopeTasks(stepTasks, ctx.cwd), `Chain 第 ${i + 1} 步`);
			if (stepScopeError) {
				noteGateReject(`Chain 第 ${i + 1} 步`, stepScopeError);
				return {
					content: [{ type: "text", text: stepScopeError }],
					details: makeDetails("chain", totalSteps)(results),
					isError: true,
				};
			}
		}

		for (let i = 0; i < params.chain.length; i++) {
			const step = params.chain[i];
			const stepTasks = step.tasks && step.tasks.length > 0 ? step.tasks : null;

			// 并行步：一个 Gate 内多个成员同时跑（如系统设计 + UserStory）。
			// 不做逐条实时更新 —— 并发回写会互相覆盖，结束时报一次就够了。
			if (stepTasks) {
				if (stepTasks.length > MAX_PARALLEL_TASKS) {
					return {
						content: [
							{
								type: "text",
								text: `Chain step ${i + 1} has too many parallel tasks (${stepTasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("chain", totalSteps)(results),
						isError: true,
					};
				}
				const prevForStep = truncateTaskOutput(previousOutput);
				// 同一步内的并发成员才有「彼此看结论」的需求；相邻步用 `{previous}` 传
				const stepBoardRunId = stepTasks.length > 1 ? makeSessionId() : undefined;
				// 不在这里播板路径：chain 的最终 content 只有 previousOutput，onUpdate 的
				// 文本到不了模型眼前；而相邻步本来就用 `{previous}` 传内容，不需要板指针。
				const stepResults = await mapWithConcurrencyLimit(stepTasks, concurrency, async (t, index) => {
					// 与单角色步同口径：拿替换 `{previous}` **之后**的正文去比台账。
					const memberTask = t.task.replace(/\{previous\}/g, () => prevForStep);
					const memberDup = recentDuplicateHint(readRuns(), {
						cwd: normalizeCwd(t.cwd ?? step.cwd ?? ctx.cwd),
						agent: t.agent,
						task: memberTask,
					});
					if (memberDup) dupNotes.push(memberDup);
					return runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						t.agent,
						// 函数式替换：字符串形式会把输出里的 $$ / $& / $' 当替换模式解释，
						// 子 agent 输出里 `$$`（shell PID）很常见，会把上下文改坏。
						memberTask,
						// cwd 口径与 `dispatchSlots` 同步：这里只传 `t.cwd`（不回落 step.cwd），
						// 预检那边也写 `cwd: t.cwd`。改这里必须同步改那里（M173 钉着反向）。
						t.cwd,
						i + 1,
						signal,
						undefined,
						makeDetails("chain", totalSteps),
						{
							timeoutMs: t.timeoutMs ?? step.timeoutMs ?? params.timeoutMs,
							ui: ctx.ui,
							team: t.team ?? step.team ?? params.team,
							writeScope: t.writeScope,
							readOnly: t.readOnly ?? step.readOnly ?? params.readOnly,
							model: t.model ?? step.model ?? params.model,
							thinkingLevel: t.thinking ?? step.thinking ?? params.thinking,
							batchId: dispatchBatchId,
							board: stepBoardRunId ? { runId: stepBoardRunId, slot: `${t.agent}#${index + 1}` } : undefined,
							detached,
							onProc,
						},
					);
				}).then((rs) => {
					// chain 并行步同样要回推：只补了单角色步的话，抢占 chain 并行步时
					// 成员结束不回推、backgroundBatches 泄漏、preemptedBatches 永不释放。
					for (const r of rs) onTaskDone?.(r);
					return rs;
				});
				results.push(...stepResults);
				onUpdate?.({
					content: [
						{ type: "text", text: `step ${i + 1}: ${stepResults.length} 个成员已完成` },
					],
					details: makeDetails("chain", totalSteps)(results),
				});

				// 汇总成下一步的 {previous}：每个成员一段，带角色名
				previousOutput = stepResults
					.map((r) => `### [${r.agent}]\n\n${truncateTaskOutput(getResultOutput(r))}`)
					.join("\n\n---\n\n");

				const failed = stepResults.filter(isFailedResult);
				if (failed.length > 0) {
					// 成功的成员也报一句：团队场景里「另一份可保留」很常见，
					// 只列失败会让主 agent 以为整步全废。
					const okCount = stepResults.length - failed.length;
					const okNote =
						okCount > 0
							? `\n已成功 ${okCount} 个（${stepResults.filter((r) => !isFailedResult(r)).map((r) => r.agent).join(", ")}），结果见 details。`
							: "";
					// 中途停下也要播报：否则 chain 一失败就永远没声音。
					maybeNotify(params.notify, params.notifyChannel, results, ctx.ui ?? null);
					return {
						content: [
							{
								type: "text",
								text: `${dupNotes.length ? `---\n${dupNotes.join("\n\n")}\n---\n\n` : ""}Chain stopped at step ${i + 1} (${failed.map((f) => f.agent).join(", ")} failed):\n\n${failed.map((f) => describeFailure(f)).join("\n\n")}${okNote}${steerUndeliveredNote(dispatchBatchId)}${chainMechanismNote(results)}`,
							},
						],
						details: makeDetails("chain", totalSteps)(results),
						isError: true,
					};
				}
				continue;
			}

			// 单角色步
			if (!step.agent || !step.task) {
				return {
					content: [
						{
							type: "text",
							text: `Chain step ${i + 1} needs either {agent, task} or {tasks: [...]}.`,
						},
					],
					details: makeDetails("chain", totalSteps)(results),
					isError: true,
				};
			}

			const prevForStep = truncateTaskOutput(previousOutput);
			const taskWithContext = step.task.replace(/\{previous\}/g, () => prevForStep);
			const stepDup = recentDuplicateHint(readRuns(), {
				cwd: normalizeCwd(step.cwd ?? ctx.cwd),
				agent: step.agent,
				task: taskWithContext,
			});
			if (stepDup) dupNotes.push(stepDup);

			// Create update callback that includes all previous results
			const chainUpdate: OnUpdateCallback | undefined = onUpdate
				? (partial) => {
						// Combine completed results with current streaming result
						const currentResult = partial.details?.results[0];
						if (currentResult) {
							const allResults = [...results, currentResult];
							onUpdate({
								content: partial.content,
								details: makeDetails("chain", totalSteps)(allResults),
							});
						}
					}
				: undefined;

			const result = await runSingleAgent(
				ctx.cwd,
				dispatchDefaults,
				agents,
				step.agent,
				taskWithContext,
				// cwd 口径与 `dispatchSlots` 同步（单角色步取 step.cwd）。
				step.cwd,
				i + 1,
				signal,
				chainUpdate,
				makeDetails("chain", totalSteps),
				{
					timeoutMs: step.timeoutMs ?? params.timeoutMs,
					ui: ctx.ui,
					team: step.team ?? params.team,
					writeScope: step.writeScope,
					readOnly: step.readOnly ?? params.readOnly,
					model: step.model ?? params.model,
					thinkingLevel: step.thinking ?? params.thinking,
					batchId: dispatchBatchId,
					detached,
					onProc,
				},
			);
			results.push(result);
			// chain 步级回推：原来 chain 分支一次都不调 onTaskDone —— 抢占 chain 后
			// 步子结束没人回推，主 agent 等不到结果（S1 的 P6 就是这条，本批补上）。
			onTaskDone?.(result);

			const isError = isFailedResult(result);
			if (isError) {
				const errorMsg = truncateTaskOutput(getResultOutput(result));
				maybeNotify(params.notify, params.notifyChannel, results, ctx.ui ?? null);
				return {
					content: [
						{
							type: "text",
							text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}\n\n${describeFailure(result)}${steerUndeliveredNote(dispatchBatchId)}${chainMechanismNote(results)}`,
						},
					],
					details: makeDetails("chain", totalSteps)(results),
					isError: true,
				};
			}
			previousOutput = getFinalOutput(result.messages);
		}
		maybeNotify(params.notify, params.notifyChannel, results, ctx.ui ?? null);
		return {
			content: [{ type: "text", text: `${dupNotes.length ? `---\n${dupNotes.join("\n\n")}\n---\n\n` : ""}${truncateTaskOutput(previousOutput) || "(no output)"}${steerUndeliveredNote(dispatchBatchId)}${chainMechanismNote(results)}` }],
			details: makeDetails("chain", totalSteps)(results),
		};
	}

	if (params.tasks && params.tasks.length > 0) {
		if (params.tasks.length > MAX_PARALLEL_TASKS)
			return {
				content: [
					{
						type: "text",
						text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
					},
				],
				details: makeDetails("parallel")([]),
				// 未派出去 = 失败：不带 isError 时模型会当那 N 个已经在跑。
				isError: true,
			};

		// 写范围闸：同批次内的成员才是并发的，它们之间才能撞车。
		const scopeError = batchScopeGate(scopeTasks(params.tasks, ctx.cwd), "并行批");
		if (scopeError) {
			noteGateReject("并行批", scopeError);
			return {
				content: [{ type: "text", text: scopeError }],
				details: makeDetails("parallel")([]),
				isError: true,
			};
		}

		// 共享黑板：同批成员 >1 才有意义（一个人写给自己看没价值）。
		// 每次派活一个新 runId —— 板永不复用，复用必然在并发下互相覆盖。
		const boardRunId = params.tasks.length > 1 ? makeSessionId() : undefined;

		// Track all results for streaming updates
		const allResults: SingleResult[] = new Array(params.tasks.length);

		// Initialize placeholder results
		for (let i = 0; i < params.tasks.length; i++) {
			allResults[i] = {
				agent: params.tasks[i].agent,
				agentSource: "unknown",
				task: params.tasks[i].task,
				cwd: params.tasks[i].cwd ?? ctx.cwd,
				exitCode: -1, // -1 = still running
				// P5：并发池还没轮到它时先标 queued —— 界面不能把「排队」画成「在跑」。
				queued: true,
				messages: [],
				stderr: "",
				usage: { ...EMPTY_USAGE },
			};
		}

		const emitParallelUpdate = () => {
			if (onUpdate) {
				const queued = allResults.filter((r) => r.exitCode === -1 && r.queued).length;
				const running = allResults.filter((r) => r.exitCode === -1 && !r.queued).length;
				const done = allResults.filter((r) => r.exitCode !== -1).length;
				onUpdate({
					content: [
						{
							type: "text",
							text:
								`Parallel: ${done}/${allResults.length} done, ${running} running` +
								(queued > 0 ? `, ${queued} queued...` : "..."),
						},
					],
					details: makeDetails("parallel")([...allResults]),
				});
			}
		};

		const results = await mapWithConcurrencyLimit(params.tasks, concurrency, async (t, index) => {
			// P5：这一刻才真的 spawn —— 清掉 queued，界面才从「排队」变「在跑」。
			const slot = allResults[index];
			if (slot) slot.queued = undefined;
			emitParallelUpdate();
			const result = await runSingleAgent(
				ctx.cwd,
				dispatchDefaults,
				agents,
				t.agent,
				t.task,
				// cwd 口径与 `dispatchSlots` 同步（并行批成员取 t.cwd）。
				t.cwd,
				undefined,
				signal,
				// Per-task update callback
				(partial) => {
					if (partial.details?.results[0]) {
						allResults[index] = partial.details.results[0];
						emitParallelUpdate();
					}
				},
				makeDetails("parallel"),
				{
					timeoutMs: t.timeoutMs ?? params.timeoutMs,
					ui: ctx.ui,
					team: t.team ?? params.team,
					sessionId: sessionIds?.[index],
					detached,
					background: backgroundMode,
					writeScope: t.writeScope,
					readOnly: t.readOnly ?? params.readOnly,
					model: t.model ?? params.model,
					thinkingLevel: t.thinking ?? params.thinking,
					batchId: dispatchBatchId,
					board: boardRunId ? { runId: boardRunId, slot: `${t.agent}#${index + 1}` } : undefined,
					onProc,
				},
			);
			allResults[index] = result;
			emitParallelUpdate();
			onTaskDone?.(result);
			return result;
		});

		const successCount = results.filter((r) => !isFailedResult(r)).length;
		// 刀 0c：同批重复角色报警放在回执最前面 —— 模型拿到的第一眼就看见。
		const batchDup = batchDuplicateWarning(params.tasks);
		const summaries = results.map((r) => {
			const output = truncateTaskOutput(getResultOutput(r));
			if (!isFailedResult(r)) return `### [${r.agent}] completed\n\n${withResumeRef(r, output)}`;
			// 失败项：给出可操作信息（死在哪 / 为什么 / 怎么续），不只是个 ✗
			const status = r.stopReason && r.stopReason !== "end" ? r.stopReason : `exit ${r.exitCode}`;
			const detail = output && output !== "(no output)" ? `\n\n${output}` : "";
			return `### [${r.agent}] failed (${status})\n\n${describeFailure(r)}${detail}${mechanismNote(r)}`;
		});
		const failed = results.filter((r) => isFailedResult(r));
		maybeNotify(params.notify, params.notifyChannel, results, ctx.ui ?? null);
		const resumeNote = failed.length
			? `\n\n${failed.length} 个任务未完成，可用 subagent_continue 接着跑（会话已保留）。`
			: "";
		// 板在哪必须告诉父 agent：子 agent 各自写了结论，父进程要在中继（subagent_continue）
		// 时把别人的结论摘出来。它不知道路径的话，这块板等于只写给子 agent 自己看。
		// 指针，不是 payload：中继时让成员自己 read 别人的文件，父 agent 不用搬运内容。
		// 教它「摘出来塞进 task」等于每轮生成 N 份拷贝（4 成员 × 3 轮 = 12 份），
		// 那才是这个功能真正贵的地方。
		const undeliveredNote = steerUndeliveredNote(dispatchBatchId);
		const boardNote = boardRunId
			? `\n\n黑板：${path.join(RUN_DIR, "_board", boardRunId)}\n（中继时不用抄内容 —— 在 subagent_continue 的 task 里写一句「先 read 该目录里别人的 .md，回应它们的结论」，成员自己会读，它自己那份跳过）`
			: "";
		return {
			content: [
				{
					type: "text",
					text: `${batchDup ? batchDup + "\n\n" : ""}${dupNote}Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}${resumeNote}${undeliveredNote}${boardNote}`,
				},
			],
			details: makeDetails("parallel")(results),
			isError: successCount === 0,
		};
	}

	// `taskFile` 也算 —— 纯 taskFile 派活要能进这条分支（真机踩过）。
	if (params.agent && (params.task || params.taskFile)) {
		const result = await runSingleAgent(
			ctx.cwd,
			dispatchDefaults,
			agents,
			params.agent,
			params.task ?? "",
			params.cwd,
			undefined,
			signal,
			onUpdate,
			makeDetails("single"),
			{
				timeoutMs: params.timeoutMs,
				ui: ctx.ui,
				team: params.team,
				sessionId: sessionIds?.[0],
				detached,
				background: backgroundMode,
				writeScope: scopeList(params.writeScope),
				readOnly: params.readOnly,
				model: params.model,
				thinkingLevel: params.thinking,
				batchId: dispatchBatchId,
				onProc,
			},
		);
		maybeNotify(params.notify, params.notifyChannel, [result], ctx.ui ?? null);
		onTaskDone?.(result);
		const isError = isFailedResult(result);
		if (isError) {
			const errorMsg = truncateTaskOutput(getResultOutput(result));
			const detail = errorMsg && errorMsg !== "(no output)" ? `\n\n最后输出:\n${errorMsg}` : "";
			return {
				content: [
					{
						type: "text",
						text: `${dupNote}Agent ${result.agent} failed\n\n${describeFailure(result)}${detail}${mechanismNote(result)}`,
					},
				],
				details: makeDetails("single")([result]),
				isError: true,
			};
		}
		return {
			content: [
				{
					type: "text",
					// 单任务与并行/chain 对齐封顶：不封的话一个几十 KB 的产出能一口气把
					// 主 agent 的上下文吃掉，而并行路径早就有 50KB 护栏 —— 不对称。
					text: `${dupNote}${withResumeRef(result, truncateTaskOutput(getFinalOutput(result.messages)) || "(no output)")}${steerUndeliveredNote(dispatchBatchId)}`,
				},
			],
			details: makeDetails("single")([result]),
		};
	}

	// 错误消息里只要「名字（来源）」—— formatAgentList 带 description，接上去会把消息撑爆
	const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
	return {
		content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
		details: makeDetails("single")([]),
	};
}

/**
 * 后台任务必须被强引用。
 *
 * Node 会 GC 掉无人引用的 Promise 链，连带回收它的子进程 stdio 流；子 agent 下一次
 * 写 stdout 就 EPIPE 死掉，台账停在 running、.out.json 永不落盘。现象很迷惑：
 * 主 agent 回完一轮对话，后台任务就人间蒸发（2026-10-22 实测：sleep 任务撑不过 5 秒）。
 */
const inflightBackground = new Set<Promise<unknown>>();

// ── 段 A：插话抢占 ──────────────────────────────────────────
//
// 前台批次的登记表 + 全进程唯一的 poller。设计见 docs/主从指令通道方案.md §4.1。
//
// **为什么在模块级**：一条 assistant 消息可以并行发多个 subagent tool call，
// 「抢占全部前台批次」必须是批次级动作。旧稿每次 execute 自建定时器会得到
// N 个 poller、N 份 handoff，谁抢谁不确定。

/**
 * pi 在 `/reload` / `/new` / 会话替换后让旧 `ctx` 失效，抛那句
 * "This extension ctx is stale after session replacement or reload"。
 *
 * 这是**契约内行为**，不是缺陷：那时本批子任务已被 shutdown 杀掉。
 * 识别它才能安静收尾，否则 `_errors.log` 会被这类噪音填满，
 * 真正需要查的机制错误反而被淹掉。
 */
function isStaleCtxError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.includes("stale after session replacement") || msg.includes("This extension ctx is stale");
}

/**
 * 这条未捕获异常要不要落进 `_errors.log`。
 *
 * 抽成纯函数才能被断言钉住：内联时 `tests/wiring.test.ts` 只能匹配源码字符串，
 * 把守卫删掉、甚至改成 `return true` 都照样绿（与 `resolveModelThinking` /
 * `resolveChildTools` 同一个理由）。
 *
 * 两个豁免：
 * - `finalized`：终态三处已写完，之后炸的是外部回调（`emitUpdate` /
 *   `watchStatusForAWhile`，见 `finalized = true` 上方注释）。记成 `internal` 会与
 *   台账里刚写好的 `done` 互相打脸。
 * - `isStaleCtxError`：`/reload` / `/new` 后的契约内收尾，不是缺陷。
 */
export function shouldLogInternalError(finalized: boolean, err: unknown): boolean {
	return !finalized && !isStaleCtxError(err);
}

/**
 * 真实容量读数 —— 主 agent 自己决定「能不能再加一个人」。
 *
 * 全部同步、零阻塞：`os.loadavg()` 是 syscall，`liveRuns` 是内存 Map。
 * **不数外部进程**：数 pi 进程要 `ps` 子进程，那是 IO，且在我们自己的测量
 * 里加噪声。用 `liveRuns` 的 running 条数 —— 它就是「本层真在跑的子 agent」。
 *
 * macOS 不给内存读数，见 overflow.ts 的 `capacityText` 注释。
 */
function capacityReading(): Parameters<typeof capacityText>[0] {
	const running = [...liveRuns.values()].filter((r) => r.status === "running").length;
	const la = os.loadavg();
	return {
		running,
		slotsUsed: childSlots.size,
		maxChildren: MAX_CHILDREN,
		backgroundSlots: childSlots.backgroundSize > 0 ? childSlots.backgroundSize : undefined,
		overflowUsed,
		overflowLimit: overflowLimit(),
		preemptedBatches: preemptedBatches.size,
		loadavg: [la[0] ?? 0, la[1] ?? 0, la[2] ?? 0],
		cores: os.cpus().length,
		piProcs: running + 1, // 本层子 agent + 本进程；不数外部 pi（要起 ps，是 IO）
		memoryApplicable: process.platform !== "darwin",
		freeGb: process.platform !== "darwin" ? os.freemem() / 1024 ** 3 : undefined,
	};
}

/** 已被抢占的批次的 handoff：preempted promise 在这里被 resolve。 */
interface ForegroundHandle {
	preempted: Promise<void>;
	resolve: () => void;
	batchId: string;
	/** 已 fire 过（幂等标记）：poller 与 execute 各调一次，只生效一次 */
	fired?: boolean;
}
const foregroundHandles = new Map<string, ForegroundHandle>();
let preemptPoller: NodeJS.Timeout | null = null;

/**
 * 我们自己刚投过回推消息的静默窗口。
 *
 * `queueWake` 用 `deliverAs: "followUp"` 投递，而 `hasPendingMessages()` 数的是
 * steering + **followUp** 之和 —— 于是「抢占 A 后回推 A 的结论」会把水位抬起来，
 * 让**同一轮里并行跑的 B 批**被当成「用户又插话了」再抢一次。
 * 那不是用户插话，是我们自己的回声。
 */
let selfWakeQuietUntil = 0;
const SELF_WAKE_QUIET_MS = 1500;

/** 一次抢占做完整套登记：翻 promise、记台账、feed 留痕。批次摘除在 execute 真正返回后。 */
function firePreempt(handle: ForegroundHandle, done: SingleResult[], running: SingleResult[]): void {
	// **resolve 只做一次**（poller 与 execute 都会调）：翻两次 promise 无害但没意义。
	// ⚠ 但**登记不能被挡**：poller 那次传的是空数组（它拿不到成员清单），
	// execute 赢走后那次才带 running —— 如果幂等把第二次也挡了，
	// `backgroundBatches` 会登记成空 Set：`queueWake` 算不出「这批还有谁没回来」，
	// 回推链直接断（这是第一版「幂等」修出来的 bug）。
	handle.resolve();

	// 这行不幂等，而是**用更完整的清单覆盖**：空 → 有内容才算数，有内容不退回空。
	// P2（补登记 backgroundBatches）—— 没有它 queueWake 算不出「这批还有谁没回来」。
	const ids = running.map((r) => r.sessionId).filter((x): x is string => Boolean(x));
	if (ids.length > 0 || !backgroundBatches.has(handle.batchId)) {
		if (ids.length > 0) backgroundBatches.set(handle.batchId, new Set(ids));
	}

	// feed 只留一条：**空清单那次直接不写**（poller 先跑，它拿不到成员清单）。
	// 上一版条件写反了（`if (handle.fired && ids.length === 0) return`）——
	// poller 先来（fired=false，写了空的一条），execute 再来（fired=true 且 ids 非空，又写一条）。
	if (ids.length === 0) return;
	handle.fired = true;
	appendFeed(
		makeFeedEntry({
			kind: "run.preempt",
			actor: "parent",
			target: handle.batchId,
			summary: `用户插话，${ids.length} 个在跑成员转后台`,
			runId: handle.batchId,
			batchId: handle.batchId,
		}),
	);
}

/**
 * 该批的每个成员真正结束时（queueWake 前）调一次。
 * 返回「这批已经被抢占过」—— 只有它才该走回推；正常前台路径返回 false、保持同步返回。
 */
function handlePreemptDone(batchId: string): boolean {
	return preemptedBatches.has(batchId);
}

/**
 * 这批还有没有人在跑。没有就从 preemptedBatches 摘掉 ——
 * **只增不减会永久泄漏**，而且 S3 的溢出闸要拿 `preemptedBatches.size > 0`
 * 当判据，留着已结束的批次会让它恒真。
 *
 * ⚠ **不能用 `liveRuns` 判 running**（第一版就是这么写的，并行批次会丢结论）：
 * parallel 3 个成员几乎同时退出时，第一个 `onTaskDone` 跑的一刻，另外两个的
 * 台账 status 早就是 done 了 → `left=false` → 立刻删 `preemptedBatches` →
 * 后面两个成员完成时 `handlePreemptDone()` 返回 false → **它们的结论不回推，
 * 静默消失**。
 *
 * 权威判据是 `backgroundBatches`：`firePreempt` 时登记全量成员，`queueWake`
 * 每推一个摘一个，空了才是「真的都回来了」。没有登记（firePreempt 拿不到
 * 成员清单）时直接摘 —— 那时也确实没有在跑的成员记录。
 */
/** 薄包装：注入真实的两张表，逻辑本体在 release.ts（可单测）。 */
function releasePreemptedIfDrained(batchId: string): void {
	releaseBatch(batchId, { backgroundBatches, preemptedBatches });
}

/** 批次收口兜底（无条件释放，理由见 release.ts 的 forceReleaseBatch）。 */
function forceReleasePreemptedBatch(batchId: string): void {
	forceReleaseBatch(batchId, { backgroundBatches, preemptedBatches });
}

/** 被抢占过的批次（含已结束的）—— 溢出闸的判据用。 */
const preemptedBatches = new Set<string>();

/**
 * poller：全进程唯一一个。每拍问一次「有没有新的排队消息」，
 * 有且批次满 30 秒 → resolve 那批的 handoff（execute 的 race 被赢走）。
 */
function startPreemptPoller(ctx: ExtensionToolContext): void {
	if (preemptPoller) return;
	// 闭包持 ctx：`hasPendingMessages` 每拍要问。ctx 在批次全摘除后可能失效，
	// 所以 poller 的生死必须跟着登记表走（T1），不能比它活得久。
	preemptPoller = setInterval(() => {
		try {
			if (!preemptEnabled()) return;
			if (!hasForeground()) {
				clearInterval(preemptPoller);
				preemptPoller = null;
				return;
			}
			// F9：ctx.hasUI 在 RPC 也是 true，语音端没有人在打字，会被误抢 —— 判 mode。
			if (ctx.mode !== "tui") return;
			// 自己刚投过回推：水位是我们抬的，不是用户插话。当没看见。
			if (Date.now() < selfWakeQuietUntil) return;
			const pending = ctx.hasPendingMessages();
			const decision = tick(pending, Date.now());
			for (const batchId of decision.preempt) {
				const handle = foregroundHandles.get(batchId);
				if (!handle) continue;
				preemptedBatches.add(batchId);
				firePreempt(handle, [], []);
			}
		} catch (err) {
			// ctx 失效（/new、会话替换）会在这里炸 —— 吞掉，下一拍登记表空了 poller 自己会停
			logMechanismError("preempt-poll", err);
		}
	}, PREEMPT_POLL_MS);
	preemptPoller.unref();
}

function stopPreemptPollerIfIdle(): void {
	if (hasForeground()) return;
	if (preemptPoller) {
		clearInterval(preemptPoller);
		preemptPoller = null;
	}
}

/**
 * 后台任务完成后主动把结果推回主 agent。
 *
 * 光有 background 不够：主 agent 说完「还在跑，回来一起给你结论」就结束了那一轮，
 * 模型不会自己记得回来 collect —— 结果躺在 .out.json 里没人取（2026-10-23 实测：
 * reviewer / verifier 4 分钟、8 分钟就跑完了，主 agent 七小时没收到）。
 * 只有 sendMessage + triggerTurn 才会开新一轮，把结论递到它手上。
 */
let wakeTimer: NodeJS.Timeout | null = null;
const wakeBuffer: { result: SingleResult; batchId?: string }[] = [];
/**
 * 父进程正跑着一次 agent run。
 *
 * true 时**不推**。`followUp` 不是「立刻到」：它排到本轮结束、agent 一条 tool call
 * 都不剩了才交给模型。成员完成那一刻就把正文和去重判定一起冻进队列，等于让主 agent
 * 在同一个 run 里 `subagent_collect` 取走结论之后再被喂一遍（2026-11-10 实测：
 * reviewer 14:55:55 完成入队 → 14:58:35 collect 已交付 → 14:59:14 followUp 才投进来；
 * 同一条推送里的「还有 1 个在跑」也是两分钟前的旧账）。
 * 所以推的时机挪到**回合边界**，去重与 pending 计数在投递那一刻现算。
 * 翻转点只有两处：`agent_start` 置 true、`agent_settled` 置 false（**不用 `agent_end`**：
 * run 结束到 settle 之间还有重试退避 / 自动压缩，那段里推等于插到宿主收尾工作中间）。
 */
let parentRunActive = false;
/**
 * 已经交付过的**这一次运行**：别再推一遍同样的内容。
 *
 * 键是 `sessionId#finishedAt` 而不是 sessionId —— 续跑复用同一个 sessionId，
 * 用 sessionId 当键会让「后台失败 → continue 续跑成功」的那次完成永远推不回来
 * （静默丢结果，比报错更难查）。
 */
const deliveredSessions = new Set<string>();
/** P3/A5：导出供单测 —— 去重键是 A5 判据的核心，键错了「不重复投递」验不了。 */
export const deliveryKey = (r: { sessionId?: string; finishedAt?: number }): string | null =>
	r.sessionId ? `${r.sessionId}#${r.finishedAt ?? 0}` : null;
/**
 * 去重键**只认盘上那份 finishedAt** —— 与 collect 同源。
 *
 * 内存里的 `currentResult.finishedAt` 与 `.out.json` 里那份在早退 / 崩溃兜底 /
 * 续跑等路径上可能不是同一个值（早退路径压根没走 P3 那行赋值，键会变成 `id#0`），
 * 键不同源 = 去重静默失效。盘上那份是两条路径唯一的共同来源。
 */
function wakeKey(r: SingleResult, stored: StoredOutput | undefined): string | null {
	return deliveryKey({ sessionId: r.sessionId, finishedAt: stored?.finishedAt ?? r.finishedAt });
}
/**
 * 后台批次的在跑成员。queueWake 靠它告诉主 agent「这批还没到齐」——
 * 否则主 agent 拿到第一个成功结论就动手，在半信息上决策。
 * 只登记 background 批次；前台任务走同步返回，不需要。
 */
const backgroundBatches = new Map<string, Set<string>>();

/** 导出供单测：A5（collect 交付过的不重推）靠的是「入队 → 投递」两次判据，只读源码形状验不了。 */
export function queueWake(pi: ExtensionAPI, result: SingleResult, batchId?: string): void {
	// **先摘登记，再做去重判断**。反过来的话：被 `deliveredSessions` 挡掉的成员
	// （collect 已交付、或抢占路径已标）会永远留在 `backgroundBatches` 里，
	// `releasePreemptedIfDrained` 就永远早退 → `preemptedBatches` 永不清 →
	// S3 的溢出闸被永久放开。摘登记是「这个成员回来了」的事实，与推不推无关。
	if (batchId && result.sessionId) backgroundBatches.get(batchId)?.delete(result.sessionId);
	// 已取消的成员不再推回：取消后仍跑到退出的子进程不能把结果当成「做完了」报给主 agent。
	// 跨进程取消（属主内存里没 latch）也认盘上终态。
	if (result.sessionId && (cancelledRuns.has(result.sessionId)
		|| readRunFromDisk(result.sessionId)?.status === "cancelled")) return;
	// collect 已经交付过的别再推一遍：模型可能用 waitMs 先取走了结果。
	const dk = wakeKey(result, result.sessionId ? readStoredOutput(result.sessionId) : undefined);
	if (dk && deliveredSessions.has(dk)) return;
	wakeBuffer.push({ result, batchId });
	if (wakeTimer) return;
	wakeTimer = setTimeout(() => {
		wakeTimer = null;
		// 父进程正在跑：现在推只会排进 followUp 队列，等到本轮结束才到模型眼前 ——
		// 那一轮里主 agent 很可能已经 collect 过（见 `parentRunActive` 注释）。
		// 留给回合边界（turn_end / agent_settled）推，去重与正文才是现算的。
		if (parentRunActive) return;
		drainWake(pi);
	}, WAKE_DEBOUNCE_MS);
	wakeTimer.unref();
}

/**
 * 真正推一批：**先按盘上的键复查已交付集合，再拼正文发送**。
 *
 * 复查不能省：入队到这里之间隔着至少 400ms（父进程在跑时是整轮），`collect`
 * 完全可能落在这段里 —— 只在入队时查一次，等于没查。
 */
function drainWake(pi: ExtensionAPI): void {
	const items = wakeBuffer.splice(0, wakeBuffer.length);
	if (items.length === 0) return;
	const blocks: string[] = [];
	const sentSessions: string[] = [];
	for (const { result: r } of items) {
		// 入队后、真正推之前可能刚被取消（父轮在跑时缓冲挂了整轮）—— 再查一次。
		if (r.sessionId && (cancelledRuns.has(r.sessionId)
			|| readRunFromDisk(r.sessionId)?.status === "cancelled")) continue;
		// 正文与 collect 同源：都读落盘的那份。否则失败任务会拿整段 stderr
		// 噪声（getResultOutput 的行为）去跟 collect 的最终回答对不上。
		const stored = r.sessionId ? readStoredOutput(r.sessionId) : undefined;
		const dk = wakeKey(r, stored);
		if (dk && deliveredSessions.has(dk)) continue;
		// **入队即认领**（发送前）：pi 1.5.2 的 `sendMessage` 返回 `void`、投递失败走宿主的
		// `extension_error`（异步），这里根本 catch 不到 —— 不能承诺「推成功才标」。
		// 同键第二次进来也靠这行挡掉（一条消息里同一个成员出现两遍）。
		if (dk) deliveredSessions.add(dk);
		const failed = isFailedResult(r);
		const head = failed
			? `✗ ${r.agent} 失败（${r.stopReason ?? "error"}，${r.usage.turns} 轮）[sessionId=${r.sessionId ?? "?"}]${extendedTag(r)}`
			: `✓ ${r.agent} 完成（${r.usage.turns} 轮）[sessionId=${r.sessionId ?? "?"}]${extendedTag(r)}`;
		let body = (stored?.output ?? getResultOutput(r)).trim() || "";
		// 失败时 `stored.output` 是**中间轮进度话**（getFinalOutput 的语义），
		// 原因不在里面 —— 必须另外拼。旧版只在 body 为空时拿 stderr 兑，
		// 而「有 stale 进度话」恰恰是最常见的情况，于是原因全丢。
		if (failed) {
			const reason =
				describeErrorReason(stored?.errorMessage) ??
				describeErrorReason(r.errorMessage) ??
				stored?.stderr?.trim();
			if (reason && !body.includes(reason)) body = body ? `${reason}\n\n${body}` : reason;
		}
		body = body || "(no output)";
		const capped =
			body.length > WAKE_OUTPUT_CAP
				? `${body.slice(0, WAKE_OUTPUT_CAP)}\n…（截断，全文用 subagent_collect）`
				: body;
		// 失败项：把「怎么救」写具体。超时尤其要说清 —— 前面那几十轮
		// 读过的内容还在会话里，续跑几乎免费（实测 input 从 22177 降到 394），
		// 从头派才是真浪费。
		const resume =
			failed && r.sessionId && r.cwd && r.agent
				? `\n\n继续跑：subagent_continue({ sessionId: "${r.sessionId}", cwd: "${r.cwd}", agent: "${r.agent}", task: "<接着做什么>" })` +
					(r.stopReason === "timeout"
						? "\n（超时的任务已经读过的东西还在上下文里，续跑接上即可，别从头派）"
						: "")
				: "";
		// 后台的返回文本在主 agent 手里根本不存在（tool 早返回「已后台派出」），
		// 机制注记只能靠这条回推带走 —— 这里必须 drain。
		blocks.push(`${head}\n${capped}${resume}${mechanismNote(r)}`);
		sentSessions.push(r.sessionId ?? "?");
	}
	if (blocks.length === 0) return;
	// 批次还没到齐时明确说一声：主 agent 常在半信息上就拍板（实测过：
	// 拿到 reviewer 结论直接说「通过，我去合代码」，而 verifier 还没跑完）。
	// 一把缓冲里可能混着几个批次（一条消息并行派两次），所以按批次求和 ——
	// 只取「启动计时器的那个批次」会把另一批的在跑人数漏掉。
	const batchIds = [...new Set(items.map((i) => i.batchId).filter((b): b is string => Boolean(b)))];
	let pendingCount = 0;
	for (const id of batchIds) pendingCount += backgroundBatches.get(id)?.size ?? 0;
	const pendingNote =
		pendingCount > 0
			? [
					"",
					`⚠ 这批还有 ${pendingCount} 个在跑。先别下最终结论 —— 两者有前后关系就等齐（subagent_status 看进度）；` +
						"互相独立的话，先按已回来的这份推进，剩下的到了再补。",
				].join("\n")
			: "";
	const text = [
		`后台子任务回来 ${blocks.length} 个：`,
		"",
		blocks.join("\n\n---\n\n"),
		pendingNote,
		"",
		"完整输出用 subagent_collect({ sessionIds: [...] })，失败要接着跑用 subagent_continue。",
	].join("\n");
	try {
		pi.sendMessage(
			{ customType: "subagent-background-result", content: text, display: true },
			// 空闲时由 triggerTurn 直接开新一轮；正在跑时按 followUp 排进本轮。
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		// 这条 followUp 会抬高 hasPendingMessages 水位 —— 关掉 poller 一小段，
		// 别把我们自己的回推当成用户插话去抢兄弟批次。
		selfWakeQuietUntil = Date.now() + SELF_WAKE_QUIET_MS;
	} catch (err) {
		// ⚠ 这条 catch 在 pi 1.5.2 **抓不到投递失败**（`sendMessage` 是 `void`，异常走宿主的
		// `extension_error`）。留着只防宿主将来改成同步抛。结论无论哪种失败都在 `.out.json`，
		// `subagent_collect` 随时可取 —— 那才是保底，不是这条 feed。
		// 后台模式唯一的自动交付路径失败：台账是 done（看着正常）、日志空白、
		// 主 agent 什么都没收到 —— 这是全套机制里唯一的三方全盲点。
		// **记投递失败的那批**（局部 items），不是 Map 残余：走到这里时
		// `delete(backgroundBatches, batchId)` 已执行，Map 里是还没回来的那批，
		// 真正送丢了的那几个只活在这个局部变量里。补一条 feed 才能在时间线上查。
		logMechanismError("queueWake", err, {
			detail: { batch: batchIds, sessions: sentSessions },
		});
		appendFeed(
			makeFeedEntry({
				kind: "deliver.fail",
				actor: "parent",
				// `target` 在 feed 契约里是单值（sessionId / 路径），多批次时取第一个，
				// 其余进 summary —— 写成逗号列表会让 runId 与 target 对不上。
				target: batchIds[0] ?? "?",
				summary: `后台结果投递失败（${sentSessions.length} 个：${sentSessions.join(", ")}），结论仍在 .out.json`,
				runId: batchIds[0],
			}),
		);
	}
}

/** 停掉 debounce 定时器。**aborted 必须停**：不然那 400ms 一到，`parentRunActive`
 * 已经被 settle 翻成 false，timer 会照推 —— 等于用户按了 Esc 又被叫起来干活。 */
function stopWakeTimer(): void {
	if (wakeTimer) {
		clearTimeout(wakeTimer);
		wakeTimer = null;
	}
}

/**
 * 回合边界推。只在父进程「这一轮不再有 tool call、就要停」时调（turn_end 的
 * completed + 空 toolResults，或 agent_settled 的非 aborted）：那一刻本轮所有
 * 工具调用（含 collect）已经结算，去重判据才是真的；`followUp` 会在下一个 run
 * 开头被 drain，不会先躺几分钟再投。
 */
function flushWake(pi: ExtensionAPI): void {
	stopWakeTimer();
	drainWake(pi);
}

/**
 * 后台派活：execute 立刻返回，子任务继续跑，结论落 <sessionId>.out.json。
 * 主 agent 用 subagent_collect 取已完成的那些 —— 这才是「谁先完成谁先反馈」。
 */
async function startBackgroundInvocation({
	params,
	ctx,
	onTaskDone,
}: {
	params: Static<typeof SubagentParams>;
	ctx: ExtensionToolContext;
	/** 任务一完成就把结果推回主 agent —— 这是 background 能闭环的关键。 */
	onTaskDone?: (result: SingleResult, batchId?: string) => void;
}): Promise<AgentToolResult<SubagentDetails>> {
	// 没有 UI 上下文 ≈ `pi -p` 一次性调用：prompt 返回后运行时即销毁，
	// 没人写 .out.json、sendMessage 也失效 —— 派出去只会烧 token 然后结论消失。
	// 常驻的终端会话与语音端 RPC 都有 UI 上下文，不受影响。
	if (!ctx.hasUI) {
		const noUi =
			"background 需要常驻会话（终端 / RPC）。在 `pi -p` 一次性调用里运行时会在 prompt 返回后销毁，后台任务的结果无处可去 —— 请去掉 background 直接调用。";
		// 「拒绝必须留痕」是本函数的通用口径，不是 task-file 一族的特例：这三处同样
		// 一个成员都没派出去，只返回 isError 的话事后仍只能在会话回放里找。
		noteGateReject("background 无 UI", noUi, "background-no-ui", noUi);
		return {
			content: [
				{
					type: "text",
					text: noUi,
				},
			],
			details: {
				mode: params.tasks?.length ? "parallel" : "single",
				agentScope: params.agentScope ?? "user",
				projectAgentsDir: null,
				results: [],
			},
			isError: true,
		};
	}
	const mode: SubagentDetails["mode"] = params.tasks?.length ? "parallel" : "single";
	const makeDetails = (results: SingleResult[]): SubagentDetails => ({
		mode,
		agentScope: params.agentScope ?? "user",
		projectAgentsDir: null,
		results,
		background: true,
	});

	// 与前台一样的互斥校验：两种模式同时传时，前台会报 Invalid parameters，
	// 后台若只在内部报错，主 agent 已经收到「已派出」的假回执。
	const normalizedCount =
		Number(Boolean(params.chain?.length)) +
		Number(Boolean(params.tasks?.length)) +
		// `taskFile` 也算 single 模式 —— 只认 task 的话，纯 taskFile 的后台单任务
		// 会被判成「没给模式」拒掉（真机 + 评审双重复现）。
		Number(Boolean(params.agent && (params.task || params.taskFile)));
	if (params.chain?.length || normalizedCount !== 1) {
		const modeError =
			normalizedCount !== 1
				? "background 需要三种模式中恰好一种：single (agent+task) 或 parallel (tasks)。"
				: "background 不支持 chain：每步依赖上一步，后台化没有收益。去掉 background 直接调用。";
		noteGateReject("background 模式", modeError, "background-mode", modeError);
		return {
			content: [{ type: "text", text: modeError }],
			details: makeDetails([]),
			isError: true,
		};
	}

	// 内层的长度校验在 runSubagentInvocation 里，但那时 execute 已经返回了「已派出 N 个」，
	// 模型拿到假回执却一个任务都没起来。这里先拦。
	if ((params.tasks?.length ?? 0) > MAX_PARALLEL_TASKS) {
		const tooMany = `Too many parallel tasks (${params.tasks?.length}). Max is ${MAX_PARALLEL_TASKS}. 一个都没派出去。`;
		noteGateReject("background 超限", tooMany, "background-too-many", tooMany);
		return {
			content: [{ type: "text", text: tooMany }],
			details: makeDetails([]),
			isError: true,
		};
	}

	// 写范围闸要在这里再判一次：background 的批次如果一个任务都没起来，
	// `onTaskDone` 一次都不会响 → 批次登记永不释放 → 主 agent 收不到回推，
	// 任务静默消失。内层的闸保留（直接调 runSubagentInvocation 的路径不经过这里）。
	if (params.tasks?.length) {
		const bgScopeError = batchScopeGate(scopeTasks(params.tasks, ctx.cwd), "并行批");
		if (bgScopeError) {
			noteGateReject("并行批（background）", bgScopeError);
			return {
				content: [{ type: "text", text: bgScopeError }],
				details: makeDetails([]),
				isError: true,
			};
		}
	}

	// 派活预检（background 层）：**必须落在 `items` 构造之前** —— 后面的
	// `backgroundBatches.set` 一登记，预检再拒就没人会 `onTaskDone`，批次登记永不释放、
	// 主 agent 收不到回推、status 里看到幽灵 running（本函数写范围闸那段注释里的同款坑）。
	//
	// 只在 `params.tasks` 非空时判：background 的 single 也是 `items` 一项，若一并拦，
	// 同一个 single 派活前台不预检、后台预检 —— 而后台预检拒时 `execute` 已返回，
	// 台账 / `.out.json` / 回推全部不会发生，那是比原缺陷更难查的静默。
	// 豁免后 single 走 `failEarly` 三留痕 + onTaskDone → queueWake 正常回推。
	//
	// ⚠ 本段之后的 `!ctx.hasUI` 与项目 agent 确认框 `Canceled` 两处 return 已经整体
	// 提到 `backgroundBatches.set` 之前（否则同样一个成员不跑、`onTaskDone` 一次不响），
	// 别再按旧注释「修」一次 —— 它们现在不在 set 之后了。
	if (params.tasks?.length) {
		// 自己 discovery 一次（外层还没算）。毫秒级目录扫描换「假回执」不再可能 ——
		// 与本函数已有的 MAX_PARALLEL_TASKS / 写范围闸同款：先拦再派。
		const bgDiscovery = discoverAgents(ctx.cwd, params.agentScope ?? "user");
		const bgPrecheckError = dispatchPrecheck(bgDiscovery.agents, params, undefined, bgDiscovery.hiddenByOrigin);
		if (bgPrecheckError) {
			// 不传 batchId：预检**必须**早于 `const batchId = makeSessionId()`（那行后面紧跟
			// `backgroundBatches.set`，落它之后拒就是批次登记泄漏）。没有批次号可带时宁可不带 ——
			// 编一个假的会让 feed 里出现指向不存在批次的条目。
			noteGateReject("派活预检（background）", bgPrecheckError, "dispatch-precheck", precheckIdentity(bgPrecheckError));
			return {
				content: [{ type: "text", text: `${bgPrecheckError}\n（后台模式：一个都没派出去，没有批次在跑）` }],
				details: makeDetails([]),
				isError: true,
			};
		}
	}

	const items: Static<typeof TaskItem>[] = params.tasks?.length
		? params.tasks
		: [
				{
					agent: params.agent ?? "",
					task: params.task ?? "",
					taskFile: params.taskFile,
					cwd: params.cwd,
					timeoutMs: params.timeoutMs,
					team: params.team,
				},
			];
	const sessionIds = items.map(() => makeSessionId());

	// 项目 agent 的确认必须在 execute 返回**之前**弹完。放到后台跑的话，tool 已经
	// 返回了，确认框才弹出，而且没有人会应答——任务要么静默卡住要么绕过确认执行。
	// 确认过后把 confirmProjectAgents 置 false 传下去，避免 runSubagentInvocation 再问一次。
	//
	// **而且必须早于批次登记**：这里的 `Canceled` 与「没有 UI 无法确认」两条 return
	// 一个成员都不会跑、`onTaskDone` 一次不响 —— 若落在 `backgroundBatches.set` 之后，
	// 批次登记永不释放，`subagent_status` 里会留一条幽灵 running（2026-11-10 verifier
	// 复检指出，与 taskFile 假回执同族）。
	const scope: AgentScope = params.agentScope ?? "user";
	let inheritParams = { ...params, background: false };
	if (scope !== "user" && (params.confirmProjectAgents ?? true) && !ctx.isProjectTrusted() && !ctx.hasUI) {
		return {
			content: [
				{
					type: "text",
					text: "项目级团队未经确认：当前没有 UI 上下文，无法弹确认框。显式传 confirmProjectAgents: false 才继续。",
				},
			],
			details: makeDetails([]),
			isError: true,
		};
	}
	if (scope !== "user" && (params.confirmProjectAgents ?? true) && !ctx.isProjectTrusted()) {
		const discovery = discoverAgents(ctx.cwd, scope);
		const requested = new Set(items.map((t) => t.agent));
		const projectAgents = [...requested]
			.map((name) => discovery.agents.find((a) => a.name === name))
			.filter((a): a is AgentConfig => a?.source === "project");
		if (projectAgents.length > 0) {
			const names = projectAgents.map((a) => a.name).join(", ");
			const dir = discovery.projectAgentsDir ?? "(unknown)";
			const ok = await ctx.ui.confirm(
				"Run project-local agents?",
				`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
			);
			if (!ok) {
				return {
					content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
					details: makeDetails([]),
					// 用户拒绝不是成功：不带 isError，模型会当它 “已派出” 往下走。
					isError: true,
				};
			}
			inheritParams = { ...inheritParams, confirmProjectAgents: false };
		}
	}

	// 一个批次一个 id：queueWake 靠它算出「这批还有谁没回来」。
	const batchId = makeSessionId();
	backgroundBatches.set(batchId, new Set(sessionIds));

	const placeholders: SingleResult[] = items.map((t, i) => ({
		agent: t.agent,
		agentSource: "unknown",
		task: t.task,
		cwd: normalizeCwd(t.cwd ?? ctx.cwd),
		sessionId: sessionIds[i],
		exitCode: -1,
		// **不标 `queued`**：后台批次的 `onUpdate` 是 undefined（绑在已结束的
		// toolCallId 上，再调会抛错），这些占位**永远不会被更新** —— 标了就从头挂到尾，
		// 界面会把 5 个在跑的成员全画成「排队（等前面的让出并发槽）」。
		// 真机现场 2026-12-09 08:28：5 个全排队，footer 同时说「4 运行中」。
		// `queued` 只属于前台（并发池还没轮到），后台的可观测状态只有「已派出」。
		messages: [],
		stderr: "",
		usage: { ...EMPTY_USAGE },
	}));

	// 不绑 execute 的 signal：tool 一 return，pi 就 abort 它，后台任务会被误杀。
	// onUpdate 也不传：它绑在已经结束的那个 toolCallId 上，再调只会抛错或污染 UI。
	// 后台进度看状态栏（setStatus）与 subagent_status。
	// ── 派齐哨兵（req-0827 的另一半）──
	//
	// 成员失败会走 `onTaskDone` → `queueWake` 推回，但那要求它**真的起来过**。
	// 压根没起来的（闸拒后没走 `failEarly` / spawn 前就崩 / 将来新增的早退路径）
	// 只会静静留在 `backgroundBatches` 的 Set 里 —— 而 Set 里有几个人**没有任何出口**，
	// 主 agent 拿到「已派出 4 个」照样往下走。这就是用户报的「4 派 1 不报警」。
	//
	// 60 秒 = 需求原文的「一分钟内」。走同一条 `onTaskDone` 通道而不是另起一条：
	// 它会顺带把该 sessionId 从 Set 里删掉，闭环不用两处写。
	const parityTimer = setTimeout(() => {
		// 关机 / 换会话之后这条 timer 还会跑一次（它 unref 了，进程能退）。
		// 那时 `pi` runtime 已作废，推回只会抛错或投给不存在的会话 —— 直接不发。
		if (shuttingDown) return;
		try {
			const left = backgroundBatches.get(batchId);
			if (!left || left.size === 0) return;
			// 只报「该起来却没起来」的：并发池按序启动，还在排队等槽的成员台账里当然没有，
			// 把它们的报成「从未启动」与回执里「排队不会失败」直接矛盾（派 8 个、并发 2 必踩）。
			const missing = parityMissing(
				sessionIds,
				[...left],
				readRuns(),
				effectiveConcurrency(params.concurrency),
			);
			for (const id of missing) {
				const i = sessionIds.indexOf(id);
				const item = items[i];
				// 走到这里说明这条 run 从头到尾没在台账出现 —— `.out.json` 也不会有。
				onTaskDone?.(
					failureResult({
						agent: item?.agent ?? "?",
						agentSource: "unknown",
						task: item?.task ?? "",
						cwd: normalizeCwd(item?.cwd ?? ctx.cwd),
						sessionId: id,
						stopReason: "never-started",
						reason:
							`60 秒内从未启动：台账里没有这条 run，也没有 .out.json（槽 ${i + 1}/${items.length}）。` +
							"这不是「跑失败了」，是根本没起来 —— 查 `_errors.log` 的闸拒绝记录，或直接重派这个槽位。",
					}),
					batchId,
				);
			}
		} catch (err) {
			// 哨兵抛错会变成未捕获异常；它检测的正是「没人在看」的场景，炸了没人知道。
			logMechanismError("parity-sentinel", err instanceof Error ? err : new Error(String(err)), { detail: { batchId } });
		}
	}, PARITY_SENTINEL_MS);
	parityTimer.unref?.();

	const task = runSubagentInvocation({
		params: inheritParams,
		ctx,
		signal: undefined,
		onUpdate: undefined,
		sessionIds,
		detached: true,
		batchId,
		onTaskDone: (r) => {
			onTaskDone?.(r, batchId);
			// 批次空了就撤登记，别让 Map 无限涨。
			const left = backgroundBatches.get(batchId);
			if (left) {
				left.delete(r.sessionId ?? "");
				if (left.size === 0) backgroundBatches.delete(batchId);
			}
		},
		backgroundMode: true,
		// 外层刚判过：内层再判一次只会在「毫秒内 agents 目录变化」时把批次登记漏在
		// `backgroundBatches` 里（本函数调用点在 set 之后）。
		// **条件化而非恒 true**：外层只在 `params.tasks` 非空时判；将来 background 支持
		// chain 时外层会跳过（tasks 为空），这里恒 true 就让 chain 完全不过预检。
		prechecked: Boolean(params.tasks?.length),
	});
	inflightBackground.add(task);
	void task
		.catch((err: unknown) => {
			const msg = err instanceof Error ? err.message : String(err);
			// 整体抛错时没人会写 .out.json：补一份终态，**并走唤醒通道**——
			// 只写文件不唤醒，就正好重现这套机制要解决的「结论躺着没人取」。
			const stillRunning = new Set(
				readRuns()
					.filter((r) => r.status === "running")
					.map((r) => r.sessionId),
			);
			// 崩溃路径拿不到内层 `runSingleAgentOnce` 的解析结果，但 `discoverAgents` 是纯读、
			// 这里再解析一次比「给台账写回裸名」便宜 —— 否则这条 `.out.json` 会成第三套口径。
			// **必须包住**：这段跑在整体崩溃的 `.catch()` 里，索引损坏（如 `{"teams":{"x":null}}`）
			// 会让它自己抛 → UNHANDLED_REJECTION，`.out.json` / onTaskDone / 通知全都不执行
			// （改动前这条路径是无条件写的，兜底绝不能比正路更脆）。回落值与内层同口径
			// （带斜杠原样 / 裸名补 team 前缀），不留差一档的第三种。
			let crashAgents: AgentConfig[] = [];
			try {
				crashAgents = discoverAgents(ctx.cwd, scope).agents;
			} catch (crashDiscoveryErr) {
				logMechanismError("crash-discovery", crashDiscoveryErr instanceof Error ? crashDiscoveryErr : new Error(String(crashDiscoveryErr)), {
					detail: { batchId },
				});
			}
			sessionIds.forEach((id, i) => {
				if (readStoredOutput(id)) return;
				// 同批还有 worker 在跑：让它自己的终态说了算，别在这里写假失败。
				if (stillRunning.has(id)) return;
				const requested = items[i]?.agent ?? "?";
				const hit = crashAgents.length > 0 ? resolveAgent(crashAgents, requested, items[i]?.team ?? params.team) : {};
				const canonicalName = hit.agent
					? agentKey(hit.agent)
					: requested.includes("/")
						? requested
						: items[i]?.team ?? params.team
							? `${items[i]?.team ?? params.team}/${requested}`
							: requested;
				const failed: SingleResult = {
					agent: canonicalName,
					agentSource: "unknown",
					task: items[i]?.task ?? "",
					exitCode: 1,
					cwd: ctx.cwd,
					sessionId: id,
					messages: [],
					stderr: msg,
					usage: { ...EMPTY_USAGE },
					stopReason: "crash",
					errorMessage: msg,
				};
				writeStoredOutput({
					sessionId: id,
					agent: canonicalName,
					cwd: ctx.cwd,
					status: "failed",
					stopReason: "crash",
					turns: 0,
					usage: failed.usage,
					output: `后台执行异常：${msg}`,
					// 续跑时也要对：写死 1 会覆盖上一轮的 `.aN.out.json`
					attempts: (id ? loadRun(id)?.attempts ?? 0 : 0) + 1,
					finishedAt: Date.now(),
				});
				onTaskDone?.(failed, batchId);
			});
			safeNotify(ctx.ui ?? null, `后台子任务异常: ${msg}`, "error");
		})
		.finally(() => inflightBackground.delete(task));

	const ids = sessionIds.map((id) => `"${id}"`).join(", ");
	// 后台是推荐用法，提示不在这里落地就等于没说 —— 而 runSubagentInvocation 里
	// 算出的那份只管前台。多一次 readRuns（实测 3ms）换「不在最常用路径上静默」。
	// feed 只在这里记一次（runSubagentInvocation 在后台模式下 log=false）。
	const dupNote = duplicateNote(params, ctx.cwd, true);
	// 刀 0c：同批同角色重复报警；刀 3：不再邀请轮询（与工具描述 `you do NOT need to poll` 冲突）。
	const batchDup = batchDuplicateWarning(items);
	return {
		content: [
			{
				type: "text",
				text: [
					...(batchDup ? [batchDup, ""] : []),
					// 说清「派了几个」与「现在能跑几个」是两个数 —— 实测有主 agent 派 5 个，
					// 第 5 个排队等了 90 秒，它以为是失败。这里当场给出并发上限与等槽数量，
					// 它就不用靠猜。
					`${dupNote}已后台派出 ${items.length} 个任务${backgroundSlotsNote(items.length, effectiveConcurrency(params.concurrency), Math.max(0, MAX_CHILDREN - 1))}，不等它们跑完。`,
					"结果完成时会自动推回；先结束这一轮，不要在这里下最终结论。",
					...items.map((t, i) => `- ${t.agent} → ${sessionIds[i]}`),
					"",
					`要现在取用：subagent_collect({ sessionIds: [${ids}] })`,
				].join("\n"),
			},
		],
		details: makeDetails(placeholders),
	};
}

export default function (pi: ExtensionAPI) {
	// ── 子进程侧的指令通道 ──────────────────────────────────────────────
	//
	// **必须注册在下面那个 `shouldRegisterTools` 早退之前。**
	// 那条 `return` 之后整条工厂流水全跳（工具、session_start / shutdown、状态行），
	// 而子进程就算角色被渠道滤光，也照样该能收指令 —— `--exclude-tools` 挡的是
	// 工具注册，不是 `pi.on`。
	//
	// 判据用 env 而不是 DEPTH：主进程在深度 0、子进程 >=1，但只有**被派活时**
	// 父才会写 PI_SUBAGENT_STEER_DIR。没有它 = 这条通道不存在，直接不挂。
	const steerDirEnv = process.env.PI_SUBAGENT_STEER_DIR;
	if (steerDirEnv && DEPTH > 0) {
		let steerTurns = 0; // 注入预算是进程级的：一次派活最多被续命 MAX_STEER_TURNS 次
		pi.on("turn_end", async (event: any) => {
			// error / aborted 的轮**照样**触发 turn_end，而 `continue` 会被忽略
			// （docs/extensions.md:746）。不判 outcome 的话 `nextInjection` 已经把
			// `.md` 改名成 `.ack`（记账「已送达」），指令却永远进不了模型 ——
			// 父 agent 拿到的是一句像模像样的假回执。
			if (event?.outcome !== "completed") return;
			const next = nextInjection(steerDirEnv, steerTurns);
			if (!next) return;
			steerTurns = next.used;
			return {
				entries: [
					...((event as any).entries ?? []),
					{ type: "custom_message" as const, customType: "steer", content: next.text, display: true },
				],
				continue: true,
			};
		});
	}

	// 启动时扫一次 user 级目录，把团队与角色清单写进工具描述 —— 否则模型只知道
	// 「有个 agents 目录」，不知道该派谁。项目级团队拿不到（注册时不知道 cwd），
	// 那边靠报错里的候选列表。
	const bootDiscovery = discoverAgents(process.cwd(), "user");
	const bootAgents = bootDiscovery.agents;

	// 本通道没有任何可见角色 → 不注册这一族工具。channels 已经把不该出现在这里的
	// 团队滤掉了，工具在手但团队全空就是「入口看得见、点进去全是错」。
	// 别用 PI_TASK_ORIGIN 判断：voice 端有自己那 12 个团，按 origin 早退会把它们一起关掉
	// （2026-10-25 踩过，52 个 voice 角色三条路全堵）。
	if (!shouldRegisterTools(bootAgents.length)) {
		// 一个团队都没扫到有两种可能：本渠道确实没有，或者 PI_TASK_ORIGIN 写错了。
		// 后者如果也静默，用户看到的是「subagent 工具不见了」，无从排查。
		const origin = currentOrigin();
		const known = ["terminal", "voice", "feishu", "wechat"];
		if (!known.includes(origin.toLowerCase())) {
			console.error(
				`[subagent] PI_TASK_ORIGIN="${origin}" 不是已知渠道（${known.join(" / ")}）—— 没有任何团队能匹配上，subagent 一族工具将不注册`,
			);
		}
		return;
	}

	// 卡死告警的出口：`runSingleAgentOnce` 拿不到 pi，这里注入。
	// **随会话重绑**：`/new` / 会话替换会作废旧 runtime（官方契约），抱着旧 `pi` 发消息
	// 等于投给一个已作废的会话。`session_shutdown` 置空、`session_start` 重绑。
	// 失败不影响任务本体（播报是旁路），但要留痕 —— 否则「没人收到告警」查不出来。
	const rebindStuckNotice = (api: ExtensionAPI) => {
		notifyStuck = (n: StuckNotice) => {
			// 刀 2b：sendMessage(display:true) 走宿主默认 custom 渲染，人看得到；
			// followUp 在下个回合边界送进模型上下文。
			// **不用 appendEntry**：宿主 `addCustomEntryToChat` 是 `if(!renderer) return`，
			// 没注册 `registerEntryRenderer` 就完全不渲染（本仓 0 命中）—— 写了也看不见。
			// **不用 steer**：它在 parallel 整批阻塞期内 drain 不到（要等当前 tool call
			// 结束 = 整批结束），且不写 _steeringMessages，连抢占都不触发。
			// 档 B：**两件事分开做**，各用各的通道。
			// 1. appendEntry → 写进对话流。持久、可见、**不进模型上下文**
			//    （靠下面注册的 renderer 渲染；customType 必须与它一致，漂了就静默不画）。
			// 2. sendMessage(display:false) → 进模型上下文，turn 结束后投递。
			//    display 关掉是因为 1 已经画过了，开着会重复两遍。
			try {
				api.appendEntry(STUCK_CUSTOM_TYPE, {
					agent: n.agent,
					sessionId: n.sessionId,
					elapsed: formatElapsed(n.idleMs),
					detail:
						`${n.turns} 轮 / ${n.toolCalls} 工具` +
						(n.stuckTool ? `，卡在 ${n.stuckTool} 里` : n.lastToolDone ? `，最后一个工具 ${n.lastToolDone}` : ""),
				});
			} catch (err) {
				logMechanismError("notify-stuck-entry", err, { sessionId: n.sessionId, agent: n.agent });
			}
			try {
				api.sendMessage(
					{ customType: STUCK_CUSTOM_TYPE, content: stuckNoticeText(n, formatElapsed), display: false },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			} catch (err) {
				logMechanismError("notify-stuck", err, { sessionId: n.sessionId, agent: n.agent });
			}
		};
	};
	rebindStuckNotice(pi);

	// 卡死告警的 TUI 渲染器（档 B）。**没有它 appendEntry 写了也不显示** ——
	// 宿主 `addCustomEntryToChat` 首行是 `if (!renderer) return`。
	// 无条件注册：非 TUI 会话（`pi -p` / RPC）根本没有渲染路径，注册了也不消费，
	// 反而不注册会让 TUI 端静默少一块。
	pi.registerEntryRenderer(STUCK_CUSTOM_TYPE, (entry, { expanded }, theme) => {
		const data = (entry.data ?? {}) as {
			agent?: string;
			sessionId?: string;
			elapsed?: string;
			detail?: string;
		};
		const lines = stuckEntryLines(
			{
				agent: String(data.agent ?? "?"),
				sessionId: String(data.sessionId ?? "?"),
				elapsed: String(data.elapsed ?? "?"),
				detail: String(data.detail ?? ""),
			},
			expanded,
		);
		const box = new Container();
		lines.forEach((line, i) => {
			if (i > 0) box.addChild(new Spacer(0));
			box.addChild(new Text(i === 0 ? theme.fg("warning", line) : theme.fg("muted", line)));
		});
		return box;
	});

	const bootIndex = bootDiscovery.index;
	const bootTeams = [...new Set(bootAgents.filter((a) => a.team).map((a) => a.team as string))].sort();
	const bootLoose = bootAgents.filter((a) => !a.team).map((a) => a.name);
	// 工具描述里最多列几个团队。实测平均 33 字符/团，20 个约 330 tokens —— 可接受。
	// 再往上（25 团约 411 tokens）收益递减，且清单越长越容易选错（未经实测）。
	// 超出部分不消失，subagent_list 能查全部。
	const MAX_DESC_TEAMS = 20;
	const bootTeamDetail =
		bootTeams
			.slice(0, MAX_DESC_TEAMS)
			.map((t) => {
				const meta = bootIndex?.teams?.[t];
				const n = bootAgents.filter((a) => a.team === t).length;
				return meta?.title ? `${t}[${meta.title}·${n}]` : `${t}[${n}]`;
			})
			.join(", ") + (bootTeams.length > MAX_DESC_TEAMS ? `（等共 ${bootTeams.length} 个团队）` : "");

	// ── A6：kill 快捷键 —— 抢占转后台的批次，用户能插话也该能停掉 ──
	//
	// **只遍历 preemptedProcs**（被抢占批次的成员进程），不碰 liveProcs：
	// 后者挂着正常前台/后台批次，一按全杀等于把用户没让杀的活也端了。
	// 注册无条件安全：只有 interactive-mode（TUI）消费 shortcuts，RPC / pi -p
	// 根本没有键盘。handler 里仍判 mode —— 防御性，且给非 TUI 的未来消费方兜底。
	//
	// **键位选择**：主键 `ctrl+alt+k`（= Mac 上的 Ctrl+Option+K）。
	//
	// 为什么这个能按出来（而单纯的 `alt+k` 不行）：
	// - pi 的 legacy 解析（`pi-tui/dist/keys.js` 的 `parseKey`）把
	//   `ESC + 0x01..0x1A` 认作 `ctrl+alt+<letter>` —— 即 `ESC + Ctrl+K(0x0B)`
	//   → `ctrl+alt+k`。
	// - macOS 上**同时按 Control 时，Option 不再输出特殊字符**（≠/˙），
	//   终端发的是 `ESC` 后跟 Control 字符。所以 Ctrl+Option+K 能到 handler。
	//   （只按 Option+K 才会变成 `alt+k`，那需要 "Use Option as Meta key"。）
	// - 内置键位里 `ctrl+alt` 只有 `ctrl+alt+]`，**不冲突**。
	//   （`ctrl+k` 曾被用过，但它是内置的 `tui.editor.deleteToLineEnd`，
	//   会被 pi 直接拒绝并提示 "conflicts with built-in shortcut"。）
	//
	// 另配 `/kill-subagents` 命令作为完全不依赖键盘的出口（键盘被终端或用户自己
	// 的键位吃掉时仍能停）。**命令不等于 RPC / 语音端能停**：靶子只在
	// `ctx.mode === "tui"` 时登记（见下方 `const preemptable = ...`），非 TUI 下
	// `preemptedProcs ∩ preemptedBatches` 恒空，命令只会明确回「没有可杀」。
	/** 单个台账 pid 的取消：校验 pgid/存活 → SIGTERM → 5s SIGKILL → 写 cancelled 终态。
	 *  `/kill-subagents` 的 pidOnly 分支与 subagent_cancel 共用（此前是两份已分叉的实现）。 */
	const cancelOneRun = (
		t: { sessionId: string; pid?: number; pgid?: number; batchId?: string },
		via: string,
	): { ok: boolean; signaled: boolean; cancelled: boolean } => {
		const pid = t.pid;
		if (typeof pid !== "number" || pid <= 0) return { ok: false, signaled: false, cancelled: false };
		let alive = false;
		try { process.kill(pid, 0); alive = true; } catch (err) {
			alive = (err as NodeJS.ErrnoException)?.code === "EPERM";
		}
		if (!alive) {
			const disk = readRunFromDisk(t.sessionId);
			if (!disk || disk.status !== "running") {
				return { ok: true, signaled: false, cancelled: disk?.status === "cancelled" };
			}
			// 刚退出（属主可能正在写 done 终态）不抢写 cancelled；只收旧的僵尸 running。
			if (Date.now() - disk.updatedAt < 5000) return { ok: false, signaled: false, cancelled: false };
			if (markRunCancelled(t.sessionId, "cancelled") === undefined) {
				return { ok: true, signaled: false, cancelled: false };
			}
			cancelledRuns.add(t.sessionId);
			return { ok: true, signaled: false, cancelled: true };
		}
		let actualPgid: number | undefined;
		try {
			const out = execFileSync("ps", ["-p", String(pid), "-o", "pgid="], { encoding: "utf8", timeout: 2000 });
			const n = Number(String(out).trim());
			actualPgid = Number.isFinite(n) && n > 0 ? n : undefined;
		} catch { actualPgid = undefined; }
		if (!pidLooksOurs({ pid, pgid: t.pgid, actualPgid })) return { ok: false, signaled: false, cancelled: false };
		// pid 复用防护（与 SauceVoice 同做法）：argv 里必须还带本任务的 sessionId。
		if (t.sessionId) {
			let cmdline = "";
			try {
				cmdline = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000 });
			} catch { cmdline = ""; }
			if (!cmdline.includes(t.sessionId)) return { ok: false, signaled: false, cancelled: false };
		}
		const groupTarget = t.pgid && t.pgid === pid ? -t.pgid : undefined;
		let signaled = false;
		try { process.kill(groupTarget ?? pid, "SIGTERM"); signaled = true; }
		catch (err) {
			try { process.kill(pid, "SIGTERM"); signaled = true; }
			catch {
				logMechanismError("cancel-kill", err instanceof Error ? err : new Error(String(err)), { sessionId: t.sessionId, detail: { pid } });
			}
		}
		if (!signaled) return { ok: false, signaled: false, cancelled: false };
		setTimeout(() => {
			try { process.kill(groupTarget ?? pid, "SIGKILL"); }
			catch (err) {
				try { process.kill(pid, "SIGKILL"); }
				catch (err2) {
					logMechanismError("cancel-kill", err2 instanceof Error ? err2 : new Error(String(err2)), {
						sessionId: t.sessionId, detail: { pid, phase: "sigkill", first: String(err) },
					});
				}
			}
		}, 5000).unref();
		const rec = markRunCancelled(t.sessionId, "cancelled");
		if (rec === undefined) return { ok: true, signaled: true, cancelled: false };
		cancelledRuns.add(t.sessionId);
		appendFeed(makeFeedEntry({
			kind: "run.kill", actor: "parent", target: t.batchId ?? t.sessionId,
			summary: `${via}：取消 sessionId=${t.sessionId}（pid=${pid}${t.pgid ? `，pgid=${t.pgid}` : ""}）`,
			runId: t.sessionId, batchId: t.batchId,
		}));
		return { ok: true, signaled: true, cancelled: true };
	};

	const killPreemptedBatches = async (
		sctx: Pick<ExtensionContext, "ui">,
		via: string,
	): Promise<string> => { // 刀 0b：返回结构化结果文本，模型下一轮能读到（不只是 UI 通知）
		// 刀 0：按台账 pid 找活着的目标 —— 后台批次从没进过 preemptedBatches，
		// 只靠内存表永远找不到它们（用户报的「以为杀了其实没杀」现场）。
		// **读盘**（readRuns）不是内存 liveRuns：重启 / `/new` 后内存表是空的，
		// 但台账还在 —— 那才是「跨进程可杀」的依据。
		let onDisk: RunRecord[] = [];
		try {
			onDisk = readRuns();
		} catch (err) {
			logMechanismError("shortcut-kill-read", err);
		}
		const livePids = new Set<number>();
		for (const pid of new Set(onDisk.map((r) => r.pid).filter((p): p is number => typeof p === "number"))) {
			try { process.kill(pid, 0); livePids.add(pid); } catch { /* 进程已退 */ }
		}
		// pid 复用防护：进程死了但台账还 running（close 不触发那格），号会被内核复用。
		// 杀前用 `ps -o pgid=` 校验它还是不是我们那个组长，对不上就不杀。
		const stillOurs = (r: KillTarget): boolean => {
			let actualPgid: number | undefined;
			try {
				const out = execFileSync("ps", ["-p", String(r.pid), "-o", "pgid="], {
					encoding: "utf8", timeout: 2000,
				});
				const n = Number(String(out).trim());
				actualPgid = Number.isFinite(n) && n > 0 ? n : undefined;
			} catch { actualPgid = undefined; }
			return pidLooksOurs({ pid: r.pid!, pgid: r.pgid, actualPgid });
		};
		const allPidTargets = killTargets(onDisk as unknown as KillTarget[], livePids);
		const pidTargets = allPidTargets.filter(stillOurs);
		// pid 被复用的（台账 running 但那个号已经不是我们的）—— 不杀，但要报出来
		const reused = allPidTargets.filter((r) => !stillOurs(r));
		// 已通过 preemptedProcs 内存表能杀的 pid（避免重复杀）—— **从 targets 取**，
		// 不是从 preemptedProcs 全表：后者含「已被释放但成员仍在跑」的批次，
		// 拿它当排除集会反向漏杀（真在跑的既没被杀、也不进 killFailed）。
		const memPids = new Set<number>();
		for (const [, set] of preemptedProcs) for (const p of set) if (p.pid) memPids.add(p.pid);
		const pidOnly = pidTargets.filter((t) => !memPids.has(t.pid!));
		// **两个判据缺一不可**：`preemptedProcs` 在 spawn 那一刻就登记了（那时
		// 还不知道会不会被抢），只按 size 过滤会把「没被抢占、正常在跑」的前台
		// 批次也端掉 —— 正是这张表想避免的事。`preemptedBatches` 只在 poller
		// 真判定抢占时写（index.ts `preemptedBatches.add`），它才是「已被抢占」。
		const targets = [...preemptedProcs.entries()].filter(
			([batchId, set]) => set.size > 0 && preemptedBatches.has(batchId),
		);
		if (targets.length === 0 && pidOnly.length === 0) {
			// 空手而归也要给上下文 —— 只说「没有」用户不知道该干什么。
			// 三种情况分别说清：真没有在跑的 / 有在跑但没被抢占 / 登记还没建好。
			// 判据必须用 `preemptedBatches`（真被抢过）而不是 `preemptedProcs`
			// （spawn 那一刻就登记，与是否被抢无关）。反过来的话最常见那格
			// ——「正常前台批次在跑、从没被抢」—— 会被告知「批次刚跑完」，
			// 诊断完全错位（评审 W4）。
			// 只算本会话：`/new` 后 `liveRuns` 里还留着上个会话的 running 记录。
			const mine = [...liveRuns.values()].filter(
				(r) => r.status === "running" && r.parentSessionId === currentParentSessionId,
			);
			const preemptedLive = [...preemptedBatches].filter((id) => {
				const set = preemptedProcs.get(id);
				return !!set && [...set].some((p) => p.exitCode === null && p.signalCode === null);
			});
			const why =
				preemptedLive.length > 0
					? `${preemptedLive.length} 个批次仍登记为已抢占，但它们没有存活的成员进程了（刚跑完 / 进程已退），再按一次会清掉登记`
					: mine.length === 0
						? "当前本会话没有在跑的子 agent"
						: `有 ${mine.length} 个在跑（${mine
								.map((r) => r.agent)
								.slice(0, 3)
								.join("、")}${mine.length > 3 ? " 等" : ""}），但**没有被抢占过** —— ${
								mine.every((r) => r.background)
									? "它们都是 background 派出的，可以用 subagent_collect 取结果"
									: "前台批次还占着 turn，等跑完就行"
							}`;
			const result = `没有可杀的子任务：${why}`;
			sctx.ui?.notify?.(result, "info");
			return result; // 刀 0b：模型能读到「没杀成」，而不是以为处理完了
		}
		let killed = 0;
		const killFailed: string[] = [];
		for (const [batchId, procs] of targets) {
			const killedAtFeedStart = killed;
			// **必须先快照**：`onProc` 挂的 `on("exit")` 会把成员从**同一个 Set** 里删掉。
			// 直接遍历 `procs` 的话，5 秒后那个 timer 面对的往往已经是空集合 ——
			// 「子 agent 本体退了、detached 组里的孙进程忽略 SIGTERM」这一格就永远
			// 等不到 SIGKILL，孤儿留下。与成员级 `killProc` 的结论同源
			// （「不能拿 exitCode 判组还在，无条件发」）。
			const snapshot = [...procs];
			const killedPids = new Set<number>();
			for (const proc of snapshot) {
				// 杀前验活：exitCode/signalCode 非 null = 已退出，跳过
				if (proc.exitCode !== null || proc.signalCode !== null) continue;
				try {
					if (proc.pid) process.kill(-proc.pid, "SIGTERM");
					else proc.kill("SIGTERM");
					killed++;
					if (proc.pid) killedPids.add(proc.pid);
				} catch {
					try {
						proc.kill("SIGTERM");
						killed++;
						if (proc.pid) killedPids.add(proc.pid);
					} catch (err) {
						// 两条路都失败 = 权限问题 / pid 复用 / 组不存在。
						// 吞掉的话用户看到「已发出 SIGTERM 给 N 个」，实际一个没杀。
						killFailed.push(`pid=${proc.pid ?? "?"}`);
						logMechanismError("shortcut-kill", err, { detail: { batchId, pid: proc.pid } });
					}
				}
			}
			// 5 秒后补 SIGKILL（与成员级 killProc 同款宽限），unref 不拖退出
			setTimeout(() => {
				for (const proc of snapshot) {
					// **无条件发，不判 exitCode**：直接子进程退了但 detached 组里还有
					// 孙进程时，`exitCode` 非 null 会让 SIGKILL 被跳过 → 孤儿留下。
					// 对已死的组发信号是安全的（`process.kill` 抛 ESRCH 已被 catch 吞掉）。
					// `-pid` 失败要兜 `proc.kill` —— 成员没 detached（chain 曾漏传）时
					// 它不在自己的进程组里，`-pid` 打的是不存在的组，静默无事发生。
					try {
						if (proc.pid) process.kill(-proc.pid, "SIGKILL");
						else proc.kill("SIGKILL");
					} catch {
						try {
							proc.kill("SIGKILL");
						} catch {
							/* 已经退了 */
						}
					}
				}
				// 打完整轮再摘：SIGTERM→SIGKILL 这 5 秒里用户可能再按一次，
				// 提前删键会让第二刀报「无可杀」而进程还活着。
				preemptedProcs.delete(batchId);
			}, 5000).unref();
			const members = [...liveRuns.values()]
				.filter((r) => r.batchId === batchId && r.status === "running")
				.map((r) => r.sessionId);
			if (killed > killedAtFeedStart) cancelledBatches.add(batchId);
			// 只标「实际发到信号」的成员：被杀跳过/发不出去的还在跑，不能记 cancelled 把它结果吞了。
			for (const r of liveRuns.values()) {
				if (r.batchId !== batchId || r.status !== "running") continue;
				if (typeof r.pid === "number" && killedPids.has(r.pid)) {
					cancelledRuns.add(r.sessionId);
					markRunCancelled(r.sessionId, "cancelled");
				}
			}
			// **feed 记实际发出数（killed），不是快照长度**：快照里包含快照后才退出的
			// 成员（liveness 跳过）和双路都失败的（killFailed），拿它当「已发出」会让
			// feed 与 notify 两个口径打架 —— notify 用的才是 killed。
			appendFeed(
				makeFeedEntry({
					kind: "run.kill",
					actor: "parent",
					target: batchId,
					summary:
						`${via}：SIGTERM → ${killed - killedAtFeedStart} 个进程` +
						(members.length ? `（${members.slice(0, 5).join(", ")}${members.length > 5 ? ` 等 ${members.length} 个` : ""}）` : "") +
						"，5 秒后对存活的补 SIGKILL",
					runId: batchId,
				}),
			);
		}
		// 刀 0：后台批次走 pid 路径（没有 ChildProcess 对象，只有台账里的 pid）。
		for (const t of pidOnly) {
			const res = cancelOneRun(t, via);
			if (res.ok) { if (res.signaled) killed++; }
			else { killFailed.push(`sessionId=${t.sessionId} pid=${t.pid}`); }
		}
		const result =
			`已发出 SIGTERM 给 ${killed} 个进程（${targets.length + pidOnly.length} 个目标；5 秒后对存活的补 SIGKILL）` +
				(killFailed.length ? `；${killFailed.length} 个发不出去：${killFailed.join(", ")} —— **这些还在跑，我没杀成**` : "") +
				// pid 被复用 = 台账停在 running 但那个号已经不是我们的了。不杀（否则误杀无关进程），
				// 但必须说出来，否则读的人以为「没有可杀」= 处理完了。
				(reused.length ? `；${reused.length} 个台账 pid 已被系统复用给别的进程，**未发信号**（sessionId=${reused.map((r) => r.sessionId).join(", ")}）` : "");
		sctx.ui?.notify?.(result, killFailed.length ? "warning" : "info");
		return result; // 刀 0b

	};

	pi.registerShortcut("ctrl+alt+k", {
		description: "Kill running subagent batches by pid",
		handler: async (sctx) => {
			if (sctx.mode !== "tui") return;
			const result = await killPreemptedBatches(sctx, "Ctrl+Option+K");
			// 刀 0b：把结果投给模型（handler 签名只能返回 void，sendMessage 才是通道）
			pi.sendMessage(
				{ customType: "subagent-kill-result", content: result, display: true },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		},
	});
	// **不依赖键盘的出口**：键盘被终端或用户自己的键位吃掉时还能停。
	// 不判 mode —— 非 TUI 下 `ui.notify` 是 no-op（print 走 noOpUIContext），
	// 不抛错；靶子为空时明确回「没有可杀」而不是静默。
	pi.registerCommand("kill-subagents", {
		description: "Kill running subagent batches by pid (SIGTERM, then SIGKILL after 5s)",
		handler: async (_args, sctx) => {
			const result = await killPreemptedBatches(sctx, "/kill-subagents");
			// 刀 0b：sendMessage 投给模型 —— handler 签名只能返回 void，
			// 且 UI notify 只给人看，模型收不到「杀了几个 / 没杀成哪些」。
			pi.sendMessage(
				{ customType: "subagent-kill-result", content: result, display: true },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		},
	});

	/**
	 * 取消本会话的在跑子任务：按 sessionId / batchId 选目标（不读全机台账盲杀），
	 * SIGTERM → 5s 后补 SIGKILL，并写台账 status=cancelled + 取消 latch。
	 */
	const cancelSubagents = async (opts: {
		sessionIds?: readonly string[];
		batchId?: string;
		ui?: ExtensionUIContext | null;
		via: string;
	}): Promise<{ text: string; failed: boolean; cancelled: string[]; failedIds: string[] }> => {
		const parent = currentParentSessionId;
		const ids = (opts.sessionIds ?? []).filter(Boolean);
		const batchId = opts.batchId?.trim() || undefined;
		if (ids.length === 0 && !batchId) {
			return { text: "取消需要显式给 sessionIds 或 batchId（不按整机台账盲杀）", failed: true, cancelled: [], failedIds: [] };
		}
		if (!parent) {
			return { text: "拿不到父会话 id，拒绝取消（不能无范围地杀全机台账里的任务）", failed: true, cancelled: [], failedIds: [] };
		}
		let runs: RunRecord[] = [];
		let readFailed = false;
		try { runs = readRuns(); } catch (err) { readFailed = true; logMechanismError("cancel-read", err, { detail: { via: opts.via } }); }
		if (readFailed) {
			return { text: "取消失败：读台账失败，无法确认在跑任务（见 _errors.log）", failed: true, cancelled: [], failedIds: [] };
		}
		const targets = selectCancelTargets(runs, { sessionIds: ids, batchId, parentSessionId: parent });
		const queueAlive = batchId ? backgroundBatches.has(batchId) : false;
		if (targets.length === 0 && !queueAlive) {
			return {
				text: `没有可取消的：当前会话没有匹配的在跑任务（sessionIds=${ids.join(",") || "-"} batchId=${batchId ?? "-"}）`,
				failed: true, cancelled: [], failedIds: [],
			};
		}
		// 校验/命中之后才记批次 latch（失败调用不能毒化后续排队成员）。
		if (batchId) cancelledBatches.add(batchId);
		const cancelledNow: string[] = [];
		const failedIds: string[] = [];
		let settled = 0;
		for (const r of targets) {
			const res = cancelOneRun(r, opts.via);
			if (!res.ok) { failedIds.push(r.sessionId); continue; }
			if (res.cancelled) cancelledNow.push(r.sessionId);
			else settled++;
		}
		const text = cancelledNow.length + settled === 0 && queueAlive
			? "已取消排队中的成员（暂无在跑任务）"
			: `已取消 ${cancelledNow.length}/${targets.length} 个在跑子任务（SIGTERM，5 秒后对存活的补 SIGKILL；台账 status=cancelled）`
				+ (settled ? `；${settled} 个已结束无需取消` : "")
				+ (failedIds.length ? `；${failedIds.length} 个取消不了：${failedIds.join(", ")}` : "");
		opts.ui?.notify?.(text, failedIds.length ? "warning" : "info");
		return { text, failed: cancelledNow.length === 0 && settled === 0 && failedIds.length > 0, cancelled: cancelledNow, failedIds };
	};

	pi.registerTool({
		name: "subagent_cancel",
		namespace: SUBAGENT_NAMESPACE,
		label: "Cancel subagents",
		description: [
			"取消本会话正在跑的子任务（按 sessionIds 或 batchId）。",
			"发 SIGTERM 到子任务进程组，5 秒后对仍存活的补 SIGKILL；台账写 status=cancelled，",
			"取消 latch 让迟到的结果不再推回。不传目标或匹配不到本会话的在跑任务会返回错误。",
		].join(" "),
		parameters: Type.Object({
			sessionIds: Type.Optional(Type.Array(Type.String(), { description: "要取消的子任务 sessionId 列表" })),
			batchId: Type.Optional(Type.String({ description: "整批取消的批次号（与 sessionIds 至少给一个）" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			currentParentSessionId = ctx?.sessionManager?.getSessionId();
			const r = await cancelSubagents({
				sessionIds: params.sessionIds, batchId: params.batchId,
				ui: ctx.ui ?? null, via: "subagent_cancel",
			});
			return {
				content: [{ type: "text", text: r.text }],
				details: { cancelled: r.cancelled, failed: r.failedIds },
				...(r.failed ? { isError: true as const } : {}),
			};
		},
	});

	pi.registerTool({
		name: "subagent",
		// 按官方工具族机制分组（同 MCP server 那样），codemode / tool_search 能整组检索
		namespace: SUBAGENT_NAMESPACE,
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"Parallel with more than one task runs in the background by default in interactive sessions — the dispatch result gives you session IDs immediately; results are pushed back automatically. Single tasks and non-interactive runs (pi -p, bridges) stay synchronous. The dispatch result text always states which mode you got — trust it, not the parameter defaults.",
			// 主 agent 会按「一批几个」盲目派 —— 它不知道任务数上限与同时进程数是两个数。
			// 实测（2026-12-09）：派 5 个，第 5 个排队等了 90 秒才起来，看着像失败。
			`Capacity: up to ${MAX_PARALLEL_TASKS} tasks per batch, but only ${MAX_CHILDREN} subagent processes run at once — tasks beyond that are queued and start as slots free up (they do NOT fail; a 5-task batch with ${MAX_CHILDREN} slots starts 4 and waits for the first to finish). Background runs share a smaller cap of ${Math.max(0, MAX_CHILDREN - 1)} (one slot is always reserved for foreground), so dispatching ${MAX_CHILDREN} background tasks will reject the last one — that is the background cap, not the total; a foreground dispatch still works. Pass concurrency to cap simultaneous starts (default 2, max ${MAX_CHILDREN}). Call subagent_status for a live capacity reading (slots used / load / free memory) before deciding to add more.`,
			"Subagents have a wall-clock limit (20 min default) and a 5 min grace period. A run that is still making progress (tools executing or recent events) is auto-extended up to 3 more rounds, so long tasks usually finish on their own — pass timeoutMs to change the base limit. Always state a time budget plus 'wrap up and report what you confirmed' in the task text so a run that does hit the limit still produces a conclusion.",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
			bootLoose.length ? `Agents without a team: ${bootLoose.join(", ")}.` : "",
			bootTeams.length ? `Teams: ${bootTeamDetail}.` : "",
			bootTeams.length
				? "Role names are **team-specific**: pi-dev-team has reviewer / verifier / worker / architect-reviewer / planner / scout, not architect / tester / debugger / developer. If the name you want is not in the team list above, call `subagent_list` (no team) to get every role name before dispatching — guessing costs a rejected batch and a full retry."
				: "",
			// 可发现性：`subagent_tell` 是独立工具，只靠自己的描述没有被调用的场景。
			// 真实数据：18 次抢占（用户经常插话打断），steer 一次都没用过 ——
			// 主 agent 拿到部分结果就等着，从没想到「还能给在跑的成员改方向」。
			"Mid-run steering: background batch members keep running on the original task. To change what they should do, call subagent_tell({ sessionIds, message }) — only still-running members receive it (writing to a finished one goes nowhere); pass broadcast: true to reach all of them; message ≤300 chars. It lands at each member's next turn boundary, without restarting them.",
		]
			.filter(Boolean)
			.join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			// 台账要记「谁派的这条活」：`subagent_status` 默认只显示本会话 ——
			// 不记的话新开窗口就会看到上个会话的一百多条历史。
			currentParentSessionId = ctx?.sessionManager?.getSessionId();
			// taskFile 展开**必须在任何登记之前**，尤其早于 `startBackgroundInvocation`：
			// 里面 `runSubagentInvocation` 是**不 await** 的，它正常 resolve 的 `isError` 结果
			// 会被 `void task.catch(...)` 当成成功丢掉 —— 互斥拒绝就变成假回执「已后台派出 N 个」，
			// 而台账 / feed / errlog 一条都没有。真机现场：4 个后台任务静默消失，日志无痕可查。
			const taskFileError = expandTaskFiles(params, ctx.cwd);
			if (taskFileError) {
				// 落痕：拒绝必须能在 `_feed.jsonl` / `_errors.log` 里 grep 到，
				// 否则事后只能靠会话回放才能回答「到底派没派出去」。
				noteGateReject("派活预检", taskFileError, "task-file", taskFileError);
				return { content: [{ type: "text", text: taskFileError }], details: undefined, isError: true };
			}
			// 跨批次写范围闸：这一批会不会撞上**正在跑的**任务（另一批 / 另一个终端会话）。
			// 数据源是台账里的 running 记录 —— 它跨进程可读，不需要另建注册表。
			// 不会被「本批自己」挡住：闸在本批任何成员 spawn **之前**判，此刻台账里还没有自己。
			// 先摊平再决定要不要读台账：一次 `activeScopes()` 要扫全目录 + 解析 ~150 个
			// JSON（实测 4–5ms），而绝大多数派活没声明 scope，判都不用判。
			const scoped = scopedTasksFor(params, ctx.cwd);
			let crossError: string | null = null;
			if (scoped.length > 0) {
				const holders = activeScopes();
				if (holders === null) {
					// 台账读不出来 = 「不知道谁占着」，不是「没人占着」。声明了范围就 fail closed，
					// 否则权限坏掉之后闸会静默失效，而且没有任何迹象。
					logMechanismError("scope-gate", new Error("台账不可读，跨批写范围闸无法判定"), {
						detail: { runDir: RUN_DIR },
					});
					crossError =
						`台账目录读不出来，无法判断哪些任务正在写哪些路径，已拒绝这次带 writeScope 的派活：${RUN_DIR}\n` +
						"修好目录权限（或删掉损坏的条目）后重试；不声明 writeScope 的派活不受影响。";
				} else {
					crossError = crossBatchGate(scoped, holders, "本次派活", formatElapsed);
				}
				if (crossError) noteGateReject("本次派活", crossError);
			}
			if (crossError) {
				return { content: [{ type: "text", text: crossError }], details: undefined, isError: true };
			}
			// 刀 2：parallel 默认后台（治得彻底 = tasks.length > 1）。
			// 无 UI（pi -p / 桥）没有回推通道，effectiveBackground 会保持同步。
			if (effectiveBackground(params, ctx.hasUI))
				return await startBackgroundInvocation({
					params: { ...params, background: true },
					ctx,
					onTaskDone: (r, batchId) => queueWake(pi, r, batchId),
				});

			// ── 段 A：前台批次 + 抢占 race ──
			//
			// **只在 TUI 且开关开着时登记**。RPC 也算 hasUI（F9），语音端没有人在
			// 打字，误开会把它的 steer 当成插话抢掉。
			const preemptable = preemptEnabled() && ctx.mode === "tui" && !ctx.isIdle();
			if (!preemptable) {
				return await runSubagentInvocation({ params, ctx, signal, onUpdate });
			}

			const dispatchBatchId = makeSessionId();
			let resolvePreempted!: () => void;
			const preempted = new Promise<void>((r) => (resolvePreempted = r));
			const handle: ForegroundHandle = { preempted, resolve: resolvePreempted, batchId: dispatchBatchId };
			// **必须进表** —— poller 靠它拿 handoff 去 resolve。第一版只声明了 handle
			// 但没 set，poller 里 `get` 永远 undefined，抢占从头到尾不会触发。
			foregroundHandles.set(dispatchBatchId, handle);
			registerForeground(dispatchBatchId, Date.now(), ctx.hasPendingMessages());
			startPreemptPoller(ctx);

			const work = runSubagentInvocation({
				params,
				ctx,
				signal,
				onUpdate,
				// A6 配套：preemptable 前台也用独立进程组 —— 抢占转后台后 killProc
				// 的 -pid 整组杀才有意义（孙进程才会跟着死）。代价是 Esc 信号打不进
				// 组，但 signal.addEventListener("abort") → killProc() 显式兜着（:1270）。
				detached: true,
				// A6：成员 spawn 后把 proc 登记进来，kill 快捷键才有靶子。
				// exit 时按 batchId 自摘（见 onProc 里挂的 exit handler）。
				onProc: (proc) => {
					let set = preemptedProcs.get(dispatchBatchId);
					if (!set) {
						set = new Set();
						preemptedProcs.set(dispatchBatchId, set);
					}
					set.add(proc);
					// 用 **exit** 不用 close：detached 组的孙进程（bash 起的后台编译）
					// 会继承 stdout 管道，进程本体退了 close 也可能迟迟不来 ——
					// 登记表就永远摘不掉，kill 键会对着已死的 pid 反复施法。
					// exit 在进程本身退出时必触发，这里只需要「它还在不在」。
					proc.on("exit", () => {
						set?.delete(proc);
						if (set && set.size === 0) preemptedProcs.delete(dispatchBatchId);
					});
				},
				// P1：无条件传 onTaskDone —— 前台路径原来不传，抢占转后台后没人调
				// queueWake，backgroundBatches 的登记永不释放（Map 涨 + 结论没人推）。
				// handedOff 之前它是 no-op（前台本来就该同步拿结果）。
				batchId: dispatchBatchId,
				onTaskDone: (r) => {
					if (handlePreemptDone(dispatchBatchId)) {
						queueWake(pi, r, dispatchBatchId);
						releasePreemptedIfDrained(dispatchBatchId);
					}
				},
			});

			// P0：**必须有人持有 work 的强引用**。race 被抢占赢走后 execute 就
			// 返回了，若没有任何变量引用 work，整条 Promise 链会被 GC —— 子进程
			// 还在跑、stdout 没人读了，5 秒内 EPIPE 静默死亡（仓库自测过：
			// index.ts 「sleep 任务撑不过 5 秒」）。这里用
			// add + finally(delete) 与后台路径同款语义。
			inflightBackground.add(work);
			// **单链**：catch 先消化 rejection，finally 的派生 promise 就不会 reject。
			// 两条独立链（`work.finally(...)` 与 `work.catch(...)`）的话，finally
			// 派生出一条无人接的 promise，work reject 时它跟着 reject →
			// unhandledRejection（进程级）。必须照后台路径（`task.catch(...).finally(...)`）
			// 的形状写。
			work
				.catch((err) => {
					// `/reload` / `/new` / 会话替换之后旧 `ctx` 失效是 pi 的**正常契约**
					// （`loader.js` 的 `invalidate()` 抛那句 "stale after session
					// replacement or reload"）。那时这批子任务已被 shutdown 杀掉，
					// 不是机制缺陷 —— 记进 `_errors.log` 只会制造噪音，让人去查一段
					// 本来就没问题的代码。
					if (!isStaleCtxError(err)) {
						logMechanismError("preempt-race-loser", err, { detail: { batchId: dispatchBatchId } });
					}
					// 整批抛错时没人走 onTaskDone → 三张表都残留（两种错都要清）。
					backgroundBatches.delete(dispatchBatchId);
					preemptedBatches.delete(dispatchBatchId);
					preemptedProcs.delete(dispatchBatchId);
				})
				.finally(() => {
					inflightBackground.delete(work);
					// **收口兜底**：`work` settle 时这一批必然全部终态（无论走推送、
					// 被去重挡掉、还是某个成员 fn 抛错导致 onTaskDone 根本没被调）。
					// 用 force 版：残留的登记也一并清掉，否则 `preemptedBatches` 永不清
					// → S3 溢出闸被永久放开。
					forceReleasePreemptedBatch(dispatchBatchId);
				});

			const raced = await Promise.race([work, preempted.then(() => "preempted" as const)]);

			// 摘登记：execute 真正返回（结算完成或抢占）时才摘。批次摘完且没有别的
			// 前台批次时，poller 停。
			unregisterForeground(dispatchBatchId);
			foregroundHandles.delete(dispatchBatchId);
			stopPreemptPollerIfIdle();

			if (raced !== "preempted") return raced;

			// 抢占赢走：组装部分结果。已完成成员从 liveRuns 里捞，在跑的照列。
			// liveRuns 的值是台账 RunRecord（父会话字段等），转成 SingleResult 才能进 details。
			const mine = [...liveRuns.values()].filter((r) => r.batchId === dispatchBatchId);
			// **必须补 exitCode / messages**：台账 RunRecord 没有这两个字段，
			// 裸强转后 `isFailedResult` 判 `undefined !== 0` → 把「已完成」和「在跑」
			// 全画成红叉，与正文「抢占，非失败」自相矛盾。
			const toSingle = (r: (typeof mine)[number], runningFlag: boolean): SingleResult =>
				({
					...r,
					exitCode: runningFlag ? -1 : 0, // -1 = 仍在跑（render 认这个值）
					messages: [],
					agentSource: "unknown",
					usage: EMPTY_USAGE,
				}) as unknown as SingleResult;
			const done: SingleResult[] = mine.filter((r) => r.status !== "running").map((r) => toSingle(r, false));
			const running: SingleResult[] = mine.filter((r) => r.status === "running").map((r) => toSingle(r, true));

			// P6：**抢占那一刻显式写一次台账**。spawn 时 syncRun 已按
			// background:false 落盘，事后改 opts 修不了已写的那条 —— 只能补写。
			// 不补的话台账与 tool result 的 details.background:true 矛盾，
			// 无参 collect / status 也把这个批次当「前台任务」误读（A4 判据）。
			for (const rec of mine) {
				if (rec.background) continue; // 已是真后台（异常路径），别覆盖
				try {
					persistRun({ ...rec, background: true, updatedAt: Date.now() });
				} catch (err) {
					logMechanismError("preempt-persist-run", err, { sessionId: rec.sessionId });
				}
			}
			// P3（抢占路径版）：已完成的成员马上要进部分结果正文 —— 主 agent
			// 拿到的那一刻就算「已投递」。不标的话，queueWake 会在成员 close 时
			// 把同一条结论再推一遍（deliveredSessions 的键只在 collect 路径登记过）。
			// ⚠ 只标 done：running 的还没产出，回推它们是正事。
			for (const r of done) {
				// 键必须与 queueWake 算的一致：toSingle 从台账 RunRecord 拼，没有
				// finishedAt 字段 → 裸键（只有 sessionId）是 "id#0"，永远对不上成员 close
				// 时的真实时间戳。**只走 wakeKey 一处**（盘上 finishedAt 优先）：
				// 键的实现分成两处只会让下一次改动漏掉一边。
				const dk = wakeKey(r, r.sessionId ? readStoredOutput(r.sessionId) : undefined);
				if (dk) deliveredSessions.add(dk);
			}
			firePreempt(handle, done, running);
			// poller 先 fire 那次传的是空数组，`firePreempt` 可能没登记 backgroundBatches；
			// 若成员恰在这两步之间跑完，就再没人摘 `preemptedBatches` 了。
			// 这里该推的已推完，释放是安全的。
			releasePreemptedIfDrained(dispatchBatchId);

			return {
				content: [
					{
						type: "text",
						text: partialResultText({
							batchId: dispatchBatchId,
							done,
							running: running.map((r) => ({
								sessionId: r.sessionId,
								agent: r.agent,
								task: r.task,
								startedAt: (r as unknown as { startedAt?: number }).startedAt,
							})),
							elapsedText: formatElapsed,
							now: Date.now(),
						}),
					},
				],
				details: {
					mode: params.tasks?.length ? ("parallel" as const) : ("single" as const),
					agentScope: (params.agentScope ?? "user") as SubagentDetails["agentScope"],
					projectAgentsDir: null,
					results: [...done, ...running],
					background: true,
					preempted: true,
				},
			};
		},

renderCall: renderSubagentCall,

renderResult: renderSubagentResult,
	});

/** 索引里出现过的 category 值（去重排序）。index.json 是真相，别在代码里写死清单。 */
function uniqueCategories(index?: AgentIndex): string[] {
	const cats = Object.values(index?.teams ?? {}).flatMap((t) =>
		// "all" 是保留词（= 不筛），真有人把团队写成这个类目就永远筛不出来，别把它列成合法值
		t.category && t.category !== "all" ? [t.category] : [],
	);
	return [...new Set(cats)].sort();
}

/**
 * 工具描述是注册时的静态字符串，模型的合法取值就靠这一句 —— 所以把真值写进去。
 * 不写会怎样：模型不知道有 engineering/ops/… 存在，就会自己编一个 `category:"all"`
 * （2026-12-10 saucevoice 会话实测，回「没有匹配的团队」后它退回 `ls agents/` 找角色）。
 * 只用启动时扫过的 `bootIndex`：注册时不知道会话 cwd，再扫一遍也是错的口径。
 */
function categoryHint(index?: AgentIndex): string {
	const cats = uniqueCategories(index);
	return cats.length
		? `Valid category values: ${cats.join(" / ")}. Omit category or pass "all" to list every team.`
		: `Omit category or pass "all" to list every team.`;
}

	// 团队/角色清单。默认只列团队摘要，指定 team 才展开成员——不然几十个团会刷屏。
	pi.registerTool({
		name: "subagent_list",
		// 按官方工具族机制分组（同 MCP server 那样），codemode / tool_search 能整组检索
		namespace: SUBAGENT_NAMESPACE,
		label: "List subagents",
		description: [
			"List available subagent teams and roles with what each one does.",
			"Call it before dispatching when unsure which role fits.",
			"Without team every team is listed with all its role names; pass team to expand one team's descriptions, category to filter by team category.",
			categoryHint(bootIndex),
		].join(" "),
		parameters: Type.Object({
			team: Type.Optional(Type.String({ description: "Only this team; expands its members" })),
			category: Type.Optional(
				Type.String({ description: "Only teams in this category (from index.json); \"all\" or omitted = every team" }),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const discovery = discoverAgents(ctx.cwd, "both");
			const index = discovery.index;
			const clamp = (t: string, n = 110) => (t.length > n ? `${t.slice(0, n)}…` : t);

			const groups = new Map<string, AgentConfig[]>();
			const loose: AgentConfig[] = [];
			for (const a of discovery.agents) {
				if (!a.team) {
					loose.push(a);
					continue;
				}
				const list = groups.get(a.team) ?? [];
				list.push(a);
				groups.set(a.team, list);
			}

			// `all` 当不筛。模型会真的这么传 —— 同族 subagent_status 就有 all:true，参数迁移很自然。
			const rawCategory = params.category?.trim();
			const category = !rawCategory || rawCategory.toLowerCase() === "all" ? undefined : rawCategory;

			let teams = [...groups.keys()].sort();
			if (params.team) teams = teams.filter((t) => t === params.team);
			else if (category) teams = teams.filter((t) => index?.teams?.[t]?.category === category);

			if (category && !index) {
				return {
					content: [
						{
							type: "text",
							text: "没有 agents/index.json，无法按 category 过滤。先建索引，或改用 team 参数。",
						},
					],
					details: undefined,
				};
			}
			// 被本渠道隐藏的角色：列表里完全看不到时，读的人会以为它们不存在。
			const hiddenNote = hiddenTeamsNote(discovery.hiddenByOrigin);
			// 类目猜错就把真值给它，否则它只会再猜一次、或退回 ls 目录。
			// 必须排除 params.team：传了 team 时 category 根本没参与过滤，按类目报错会自相矛盾。
			if (teams.length === 0 && category && !params.team) {
				const cats = uniqueCategories(index);
				return {
					content: [
						{
							type: "text",
							text: `没有 category="${category}" 的团队。可用值: ${cats.length ? cats.join(" / ") : "(index.json 里没写 category)"}；传 category:"all" 或不传可列全部团队。${hiddenNote}`,
						},
					],
					details: undefined,
				};
			}
			if (teams.length === 0 && loose.length === 0) {
				return {
					content: [
						{ type: "text", text: `没有匹配的团队${params.team ? `: ${params.team}` : ""}。${hiddenNote}` },
					],
					details: undefined,
				};
			}

			const out: string[] = [];
			for (const t of teams) {
				const roles = groups.get(t) ?? [];
				const meta = index?.teams?.[t];
				// 摘要模式也列出角色名：不带 team 时原来只有「N 个团队」，模型不逐个
				// 调 N 次就查不到角色 —— 那正是它凭先验编 oracle/architect 的原因。
				out.push(
					params.team
						? `## ${t}${meta?.title ? ` 「${meta.title}」` : ""} · ${meta?.category ?? "未分类"} · ${roles.length} 人`
						// 按类目筛时也走摘要（带全部角色名）：模型筛类目要的就是角色名，
						// 只给个「N 人」的头它会再猜一轮或去读目录。
						: teamSummaryLine({ team: t, roles: roles.map((r) => r.name), title: meta?.title, category: meta?.category }),
				);
				if (meta?.description) out.push(clamp(meta.description, 200));
				if (params.team) {
					if (meta?.lead) out.push(`  主理人: ${meta.lead}`);
					for (const r of roles) out.push(`  - ${r.name}: ${clamp(r.description)}`);
				}
				out.push("");
			}

			if (loose.length > 0 && !params.team && !category) {
				out.push("## 无团队（顶层角色）");
				for (const r of loose) out.push(`  - ${r.name}: ${clamp(r.description)}`);
			}

			const hint = teams.length > 1
				? `\n\n（${category || params.team ? "以上是匹配的" : "以上是全部"} ${teams.length} 个团队与角色名。要每个角色的简介就传 team。）`
				: "";
			return { content: [{ type: "text", text: out.join("\n").trimEnd() + hint + hiddenNote }], details: undefined };
		},
	});

	// 查台：主 agent 下一轮能知道上一轮遗留了什么在跑。
	pi.registerTool({
		name: "subagent_status",
		// 按官方工具族机制分组（同 MCP server 那样），codemode / tool_search 能整组检索
		namespace: SUBAGENT_NAMESPACE,
		label: "Subagent Status",
		description: [
			"List subagent runs (running / done / recovered / failed / cancelled) **from this session**, newest first — entries with the prior session's history are filtered out; pass `all: true` to see the whole 24h ledger.",
			"While a batch is still running, use this to see progress (turns, tool calls, last tool) — it answers whether a long review is healthy or stuck. It does NOT wait; if you need the result now, background runs already push it back on their own, and subagent_collect({ waitMs }) blocks deliberately.",
			"Also use it to check whether a previous batch left anything unfinished.",
			"To change what a still-running member should do, use subagent_tell({ sessionIds, message }) — it lands at the member's next turn boundary.",
		].join(" "),
		parameters: Type.Object({
			limit: Type.Optional(Type.Number({ description: "Max rows. Default 10." })),
			status: Type.Optional(
				EnumParam(["running", "done", "recovered", "failed", "cancelled"] as const, { description: "Filter by status." }),
			),
			all: Type.Optional(
				Type.Boolean({
					description:
						"Include runs from other/earlier sessions (the full 24h ledger). Default false — only this session's runs.",
				}),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const limit = Math.max(1, Math.min(params.limit ?? 10, 50));
			const parentId = ctx?.sessionManager?.getSessionId();
			const raw = readRuns();
			// 默认只看**本会话**派出的任务。台账是全局的 24 小时历史，不隔离的话
			// 新开一个窗口就会看到上个会话的一百多条完成 + 一堆早已没意义的失败
			// （大多只是角色名拼错）。老记录没有 parentSessionId，于是自动被滤掉。
			let runs = filterRunsForSession(raw, parentId, params.all);
			// 先记「本会话/本范围共有几条」——`status` 过滤把它清空时，不能报「没有记录」：
			// 那会让人再次得出「我没派过」或「派了没落地」的结论（2026-11-10 真机踩过：
			// 2 个成员都已 done，查 running 时看到「本会话没有记录」）。
			const beforeStatusFilter = runs;
			if (params.status) runs = runs.filter((r) => r.status === params.status);
			if (runs.length === 0 && beforeStatusFilter.length > 0) {
				const counts = countStatuses(beforeStatusFilter);
				return {
					content: [
						{
							type: "text",
							text: `本范围有 ${beforeStatusFilter.length} 条记录，但没有 status="${params.status}" 的（运行中 ${counts.running} / 完成 ${counts.done} / 失败 ${counts.failed} / 恢复 ${counts.recovered} / 已取消 ${counts.cancelled}）。去掉 status 参数可看全部。`,
						},
					],
					details: undefined,
				};
			}
			if (runs.length === 0 && raw.length > 0) {
				// 「本会话 0 条」与「真的没派过活」输出同一句话，模型会判定「上一批没留下
				// 什么」——而上一批可能是别的会话派的，默认被滤掉了。必须说清有出口。
				return {
					content: [
						{
							type: "text",
							text: `本会话没有子 agent 任务记录。台账里另有 ${raw.length} 条来自其它会话或更早的时间（\`all: true\` 可查）。`,
						},
					],
					details: undefined,
				};
			}
			if (runs.length === 0) {
				return { content: [{ type: "text", text: "没有子 agent 任务记录。" }], details: undefined };
			}
			const counts = countStatuses(runs);
			const now = Date.now();
			// 卡住的判定算一次，排序和渲染共用（`map` 里不要再算一遍）。
			const stuckOf = new Map(runs.map((r) => [r.sessionId, stuckInfo(r, now)]));
			const stuckIds = new Set([...stuckOf].filter(([, v]) => v.stuck).map(([k]) => k));
			runs = sortRunsForDisplay(runs, stuckIds);
			// 先算完再渲染：头部要报卡住的个数，行要报已经 idle 多久。
			const stuckCount = stuckIds.size;
			const rowCtx = { now, stuckOf, formatElapsed, scopeList };
			const rows = runs.slice(0, limit).map((r) => {
				// 用本次尝试的起点：`startedAt` 是任务线首次起点，续跑会抹进两次派活之间的空档。
				const base = renderStatusBlock(
					{ ...r, elapsed: formatElapsed(now - (r.attemptStartedAt ?? r.startedAt)) },
					rowCtx,
				);
				// 未送达的 steer 必须在这里露出来 —— 只写进 feed 是 write-only 遥测，
				// 主 agent 修完一个 tool result 就不会回头重读了。
				if (!r.batchId) return base;
				const { pending } = steerCounts(RUN_DIR, r.batchId, r.sessionId);
				return pending > 0 ? `${base}\n  ⚠ ${pending} 条 steer 未送达` : base;
			});
			const header = renderStatusHeader(counts, stuckCount);
			// 容量读数：主 agent 要自己判断「能不能再加一个人」，这是个死上限给不了的。
			// 全部同步取值（loadavg 是 syscall、liveRuns 是内存 Map），零阻塞。
			const cap = capacityText(capacityReading());
			return {
				content: [{ type: "text", text: `${header}\n\n${rows.join("\n\n")}\n\n## 容量\n${cap}` }],
				details: undefined,
			};
		},
	});

	// 取回：后台派出去的活，谁先完成先拿谁。这是 background 模式的另一半。
	pi.registerTool({
		name: "subagent_collect",
		// 按官方工具族机制分组（同 MCP server 那样），codemode / tool_search 能整组检索
		namespace: SUBAGENT_NAMESPACE,
		label: "Collect Subagent Results",
		description: [
			"Fetch results of background subagents (parallel with >1 task is background by default).",
			"Background runs push their result back automatically when they finish — you do NOT need to poll. Dispatch with background, end your turn, and the result arrives as a new message.",
			"When a batch comes back partially, the message says how many are still running. Whether to wait for them is your call: wait if they have a dependency (subagent_status shows progress), or proceed with what returned and fold in the rest later.",
			"Use this tool only when you deliberately want to wait NOW (waitMs > 0 blocks up to that long) or to re-read an older run's full output.",
			"Returns each run's status, plus the full final output for finished ones.",
			"Omit sessionIds to collect runs dispatched by this process in the last hour — foreground included, not just background runs.",
		].join(" "),
		parameters: Type.Object({
			sessionIds: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Session IDs returned by a background dispatch. Omit to collect runs this process dispatched in the last hour (foreground included).",
				}),
			),
			waitMs: Type.Optional(
				Type.Number({
					description:
						"Block up to this many ms waiting for a result. Default 0 = return immediately. Blocks your whole turn, so do not use it to poll background runs — they push results back on their own.",
					minimum: 0,
					maximum: 60_000,
				}),
			),
		}),

		async execute(_toolCallId, params, signal) {
			const waitMs = Math.max(0, Math.min(Math.floor(params.waitMs ?? 0), 60_000));
			let ids = (params.sessionIds ?? []).filter((id) => /^[A-Za-z0-9._-]+$/.test(id));
			if (ids.length === 0) {
				// 不带 sessionIds 时给一个「最近的」候选池。之前只收 background 且
				// 窗口 10 分钟 —— 想找回一次**前台**失败的结果时永远捞不到，
				// 而 .out.json 明明在盘上。现在是：最近 1 小时内**本进程派过**的
				// （liveRuns 里有记录就说明是本进程），不区分前后台。
				//
				// 仍然不直接扫 RUN_DIR 全目录：那是所有 agent 共享的，会把语音端
				// 或另一个终端会话的任务混进来。
				const cutoff = Date.now() - 60 * 60_000;
				const mine = new Set(liveRuns.keys());
				ids = readRuns()
					.filter((r) => r.updatedAt >= cutoff && (r.background === true || mine.has(r.sessionId)))
					.map((r) => r.sessionId);
			}
			if (ids.length === 0) {
				return {
					content: [
						{ type: "text", text: "没有可收集的子任务。用 subagent 派 multi-task parallel（默认后台），或显式传 background: true。" },
					],
					details: undefined,
				};
			}

			const finished = (id: string) => Boolean(readStoredOutput(id));
			const deadline = Date.now() + waitMs;
			// 轮询而不是逐个 await：目标是「先完成的那个先报」，等齐了就失去意义了。
			// 跟着 signal 走：主 agent 被中断时不能继续阻塞到 deadline。
			while (waitMs > 0 && !ids.some(finished) && Date.now() < deadline && !signal?.aborted) {
				await new Promise((r) => setTimeout(r, 200));
			}

			const ledger = new Map(readRuns().map((r) => [r.sessionId, r]));
			const blocks = ids.map((id) => {
				const rec = ledger.get(id);
				const stored = readStoredOutput(id);
				const head = `### ${rec?.agent ?? stored?.agent ?? "?"} · ${id}`;
				if (!rec && !stored) return `${head}\n（查不到记录：可能被别的 pi 进程派出去，或已过 24 小时保留期）`;
				if (!stored) {
					const state = rec ? describeRunState(rec) : "运行中";
					// 台账已是终态但没 full 输出：旧版本跑的，或先前的进程被 kill。
					const tail =
						rec && rec.status !== "running"
							? "—— 已结束，但完整输出没落盘。先看台账摘要，或用 subagent_continue 接着跑。"
							: "—— 还没完成，稍后再 collect 或调大 waitMs。";
					return `${head}\n${state} ${tail}`;
				}
				const why =
					stored.status === "cancelled"
						? "已取消（结果作废）"
						: stored.status === "failed"
						? // `errorMessage` 可以是整段 provider 正文（实测最长 1565 字），
							// 而 `why` 在 body 的 20KB 帽外 —— 不截会把 collect 头部撑成几 KB。
							`失败 ${(describeErrorReason(stored.errorMessage) ?? stored.stopReason ?? "error").slice(0, 200)}`
						: "完成";
				// 后台回投与 collect 是长任务的主路径，续命必须在这里也报 ——
				// 只报前台等于在最常用的两条路上静默超预算。
				const budget = rec?.extended ? ` · 已续 ${rec.extended} 轮超声明预算` : "";
				const body = stored.output.trim() || "(no output)";
				const capped =
					body.length > COLLECT_OUTPUT_CAP
						? `${body.slice(0, COLLECT_OUTPUT_CAP)}\n\n[截断：还有 ${body.length - COLLECT_OUTPUT_CAP} 字，全文见 ${outputPath(id, stored.attempts ?? 1)}]`
						: body;
				const err = stored.stderr?.trim();
				const errBlock = err ? `\n\n[stderr]\n${err}` : "";
				return `${head}\n${why} · ${stored.turns} 轮${budget}\n\n${capped}${errBlock}`;
			});
			for (const id of ids) {
				if (!finished(id)) continue;
				const rec = readStoredOutput(id);
				const k = deliveryKey({ sessionId: id, finishedAt: rec?.finishedAt });
				if (k) deliveredSessions.add(k);
			}
			const done = ids.filter(finished).length;
			return {
				content: [{ type: "text", text: `已收集 ${done}/${ids.length}\n\n${blocks.join("\n\n---\n\n")}` }],
				details: undefined,
			};
		},
	});

	// 把主 agent 的增量指令下发给正在跑的子 agent。
	//
	// 描述写成**平铺**（不是强制式）—— A15 真机实测：真 sessionId + 任务匹配时
	// 平铺 6/6 会调；强制式反而会牺牲精确性（4 次里 3 次没核实 sessionId 就群发）。
	pi.registerTool({
		name: "subagent_tell",
		namespace: SUBAGENT_NAMESPACE,
		label: "Tell subagents",
		description: [
			"给正在运行中的子 agent 下发增量指令。子 agent 会在**它当前这一轮结束时**读到并纳入下一轮，",
			"不打断、不重启、已做的工作不作废。",
			"传 sessionIds 单播；要广播给当前所有在跑成员必须显式传 broadcast: true；",
			"只想要成员清单就传 dryRun: true。三者都不传会报错并返回在跑成员清单。",
			"message 只写**增量**，不要复述原任务（复述会让每个成员多吃一遍重复内容），上限 300 字，超了直接拒绝。",
			"下发前建议先看 subagent_status 确认谁还在跑 —— 对已结束的成员写指令等于石沉大海。",
		].join(" "),
		parameters: Type.Object({
			message: Type.String({ description: "增量指令正文，≤300 字，不要复述原任务" }),
			sessionIds: Type.Optional(
				Type.Array(Type.String(), { description: "目标 sessionId；与 broadcast 二选一" }),
			),
			broadcast: Type.Optional(
				Type.Boolean({ description: "true = 广播给当前所有在跑成员（与 sessionIds 二选一）" }),
			),
			dryRun: Type.Optional(Type.Boolean({ description: "true = 只返回在跑成员清单，不写任何文件" })),
		}),

		async execute(_id, params, _signal, _onUpdate, ctx) {
			currentParentSessionId = ctx?.sessionManager?.getSessionId();
			const running: TellTarget[] = [...liveRuns.values()]
				.filter((r) => r.status === "running")
				.map((r) => ({ sessionId: r.sessionId, agent: r.agent, batchId: r.batchId, startedAt: r.startedAt }));

			const plan = planTell({
				message: params.message,
				sessionIds: params.sessionIds,
				broadcast: params.broadcast,
				dryRun: params.dryRun,
				running,
				elapsed: formatElapsed,
				now: Date.now(),
			});
			const base = { sent: [], pending: [], acked: [], notDeliverable: [] as string[] };

			if (plan.action === "list")
				return {
					content: [{ type: "text", text: plan.body }],
					details: base,
					...(plan.error ? { isError: true as const } : {}),
				};

			if (plan.action === "reject")
				return {
					content: [{ type: "text", text: plan.body }],
					details: { ...base, rejected: plan.reason },
					isError: true,
				};

			const text = params.message.trim();
			const sent: string[] = [];
			// 写盘失败与「目标已结束 / 不在跑」是两件事，归因不能混 ——
			// 混在一起时回执统一说「已结束」，而真实原因是磁盘满，用户会去查错的地方。
			const writeFailed: string[] = [];
			const acked: string[] = [];
			for (const t of plan.targets) {
				try {
					writeSteer(RUN_DIR, t.batchId as string, t.sessionId, text);
					sent.push(t.sessionId);
					// 这个 session 历史上已被消费的条数（含本次之前的）。写的时候新的还没被消费，
					// 所以它反映的是「此前送到了几条」—— 让父 agent 有个进度可看，
					// 而不是只有「已写入」这一个盲拍。
					const { acked: n } = steerCounts(RUN_DIR, t.batchId as string, t.sessionId);
					if (n > 0) acked.push(`${t.sessionId}:${n}`);
					appendFeed(
						makeFeedEntry({
							kind: "steer.sent",
							actor: "parent",
							target: t.sessionId,
							summary: text.slice(0, 80),
							runId: t.sessionId,
							batchId: t.batchId,
						}),
					);
				} catch (err) {
					logMechanismError("steer-write", err, { sessionId: t.sessionId, detail: { batchId: t.batchId } });
					writeFailed.push(t.sessionId);
				}
			}

			return {
				content: [{ type: "text", text: tellReport(sent, plan.notDeliverable, writeFailed) }],
				details: { sent, pending: sent, acked, notDeliverable: plan.notDeliverable, writeFailed },
				isError: sent.length === 0,
			};
		},
	});

	// 续跑：接上失败 / 超时 / 中断的子 agent 会话，不重头再来。
	pi.registerTool({
		name: "subagent_continue",
		// 按官方工具族机制分组（同 MCP server 那样），codemode / tool_search 能整组检索
		namespace: SUBAGENT_NAMESPACE,
		label: "Continue Subagent",
		description: [
			"Resume a subagent session that failed, timed out, or was interrupted.",
			"Pass sessionId and cwd exactly as reported by the failed result (cwd must match or the session is lost).",
			"The subagent keeps its previous context: files already read, commands run, decisions made.",
			"Prefer this over re-dispatching from scratch.",
		].join(" "),
		parameters: ContinueParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			currentParentSessionId = ctx?.sessionManager?.getSessionId();
			const agentScope: AgentScope = "both";
			const cwd = path.resolve(ctx.cwd, params.cwd);
			// 续跑不按来源过滤：终端派的活在这边接着做，凭的是 sessionId + cwd，
			// 不是「当前渠道能不能看见这个团队」。可见性只约束新派活。
			const discovery = discoverAgents(cwd, agentScope, { ignoreOrigin: true });
			const makeDetails = (results: SingleResult[]): SubagentDetails => ({
				mode: "single",
				agentScope,
				projectAgentsDir: discovery.projectAgentsDir,
				results,
			});

			if (!fs.existsSync(cwd)) {
				return {
					content: [{ type: "text", text: `Cannot continue: cwd does not exist: ${cwd}` }],
					details: makeDetails([]),
					isError: true,
				};
			}

			// **正在跑的任务不能再续跑**：两个 pi 进程写同一个 session 文件会交错污染 ——
			// 会话文件是无锁的纯追加流（见 .learnings LRN-20261027-007）。
			//
			// 判据**复用占位闸的 `releaseBoundMs`**，不能自己另造：
			// 第一版用「2 分钟没写盘」，但 `syncRun` 由事件驱动 —— 8 分钟的构建、
			// 卡死本身，都是「updatedAt 冻结但进程活着」。而卡死的场景恰恰是原始
			// 触发路径（卡死 → 告警 → 告警叫你 continue）→ 闸放行 → 双写者。
			// 更糟的是两个闸说了相反的话：占位闸按 `releaseBoundMs` 保护到 `ORPHAN_MAX_AGE_MS`（工具在跑时 490 分钟），这里 2 分钟就放行。
			const priorRun = loadRun(params.sessionId);
			// 刚取消、进程还在退出宽限里（SIGTERM → 5s SIGKILL）：别对活进程续跑（双写者）。
			if (priorRun?.status === "cancelled" && typeof priorRun.pid === "number") {
				let alive = false;
				try { process.kill(priorRun.pid, 0); alive = true; } catch { alive = false; }
				if (alive) {
					return {
						content: [{ type: "text", text: `Cannot continue: "${params.sessionId}" was cancelled but its process (pid=${priorRun.pid}) is still exiting (SIGKILL after 5s). Wait a few seconds and retry.` }],
						details: makeDetails([]),
						isError: true,
					};
				}
			}
			if (priorRun?.status === "running") {
				const bound = releaseBoundMs(priorRun);
				const idle = Date.now() - (priorRun.lastEventTs ?? priorRun.updatedAt);
				if (idle < bound) {
					return {
						content: [
							{
								type: "text",
								text: `Cannot continue: "${params.sessionId}" is still running (last activity ${formatElapsed(idle)} ago, ${priorRun.lastTool ? `tool ${priorRun.lastTool} in progress` : "no tool running"}). Two pi processes appending to one session file corrupt it. Wait for it, or use subagent_collect.`,
							},
						],
						details: makeDetails([]),
						isError: true,
					};
				}
			}

			// 硬校验：pi 的 --session-id 找不到会话时会静默新建一个（等于失忆），必须先确认文件在。
			// 传 cwd：pi 按 cwd 分目录存会话，不传的话「A 目录能续的 id」在 B 目录
			// 也会被判存在，而 pi 那边找不到 → 静默开空会话（失忆）。
			if (!sessionExists(params.sessionId, params.cwd ?? ctx.cwd)) {
				return {
					content: [
						{
							type: "text",
							text: `Cannot continue: no stored session "${params.sessionId}" for cwd ${cwd}. Pi would silently open an empty session. Re-dispatch with subagent instead.`,
						},
					],
					details: makeDetails([]),
					isError: true,
				};
			}

			if (!params.agent) {
				const available = discovery.agents.map((a) => `"${a.name}"`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Cannot continue: \`agent\` is required so its system prompt is re-applied. Available: ${available}`,
						},
					],
					details: makeDetails([]),
					isError: true,
				};
			}

			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
				// 续跑**不继承**原 batch 的 origin：这条活是「现在这个进程、这个渠道」在催。
				origin: currentOrigin(),
				mode: ctx.mode,
			};
			// 复用上面那次发现（它按 `params.cwd` 解析、且 ignoreOrigin）—— 重新扫一遍 ctx.cwd
			// 会让续跑的档位与角色按**两个不同目录**算，子 agent 在别的项目时直接错档 + 假 unknown-key。
			const continueBaseline = normalizeBaseline(discovery.index?.modelBaseline as Record<string, unknown> | undefined);
			dispatchDefaults.modelBaseline = continueBaseline.baseline;
			const facts = modelFacts(ctx);
			dispatchDefaults.capabilityOf = facts.capabilityOf;
			dispatchDefaults.visionOf = facts.visionOf;
			dispatchDefaults.roleModelUnknownKeys = discovery.roleModelUnknownKeys;
			dispatchDefaults.reportedConfigIssues = new Set<string>();
			dispatchDefaults.pendingConfigIssues = continueBaseline.issues;

			// 中继（方案 §2.1 的 Round N）：给了 `board` 就把**别人的结论**拼进这次 task。
			//
			// 为什么用 digest 而不是让成员自己去 read：前者是「一定看到」（内容就在 task 里），
			// 后者依赖模型主动去读（实测能读，但不保证会读 —— 那要靠时序运气）。
			// 排自己那节用台账里的 `boardSlot`，不按角色名（并行批里两个 worker 是合法的）。
			// 「本该有谁」= 台账里同一块板上的所有 slot。缺人的时候要让模型知道 ——
			// 否则它会顺着 task 的暗示编一份别人的意见（实战撞到过）。
			// 不管 `params.board` 有没有值都算，代价是一次 readRuns（本地文件，几毫秒）。
			const relay = relayPlan({
				task: params.task,
				board: params.board,
				// board id 进路径（`_board/<runId>/`），不校验就是任意目录读。
				// **锁死 makeSessionId 的真实形状**：`sa-<base36>-<8hex>`。字符集放行
				// （`^[-\w.]+$`）不够 —— `.` 和 `-` 都在集里，`board: ".."` 会逃出
				// `_board/` 读到台账目录本身，而那正是最敏感的近邻。生产侧 runId
				// 只有 makeSessionId 一个来源，没有理由放更宽。
				entries: params.board && /^sa-[a-z0-9]+-[a-z0-9]{8}$/.test(params.board)
					? readBoard(RUN_DIR, params.board)
					: [],
				ownSlot: loadRun(params.sessionId)?.boardSlot,
				expectedSlots: params.board && /^sa-[a-z0-9]+-[a-z0-9]{8}$/.test(params.board)
					? readRuns()
							.filter((r) => r.boardRunId === params.board && r.boardSlot)
							.map((r) => r.boardSlot as string)
					: [],
			});

			// 这里不做重复派活提示：续跑接的是同一条任务线，提示只会变成噪音。
			const result = await runSingleAgent(
				cwd,
				dispatchDefaults,
				discovery.agents,
				params.agent,
				relay.task,
				cwd,
				undefined,
				signal,
				onUpdate,
				makeDetails,
				{ timeoutMs: params.timeoutMs ?? priorRun?.timeoutMs, sessionId: params.sessionId, ui: ctx.ui, team: params.team, resume: true, readOnly: priorRun?.readOnly, model: validModelSpec(priorRun?.model), thinkingLevel: validThinkingLevel(priorRun?.thinkingLevel), batchId: priorRun?.batchId },
			);

			const channel = params.notifyChannel ?? "terminal";
			if (isFailedResult(result)) {
				if ((params.notify ?? defaultNotifyMode()) !== "off") {
					void pushSummary(
						`子任务恢复失败\n· ${params.agent} ${result.stopReason ?? "error"}`,
						channel,
						ctx.ui ?? null,
						"failed",
					);
				}
				return {
					content: [
						{
							type: "text",
							text: `Continue failed: ${truncateTaskOutput(getResultOutput(result))}\n\n${describeFailure(result)}${mechanismNote(result)}`,
						},
					],
					details: makeDetails([result]),
					isError: true,
				};
			}

			if ((params.notify ?? defaultNotifyMode()) !== "off") {
				const rec = result.sessionId ? loadRun(result.sessionId) : undefined;
				const attempt = rec && rec.attempts > 1 ? ` 第${rec.attempts}次尝试` : "";
				void pushSummary(`子任务恢复成功\n· ${params.agent}${attempt}`, channel, ctx.ui ?? null, "recovered");
			}

			return {
				content: [
					{ type: "text", text: withResumeRef(result, truncateTaskOutput(getFinalOutput(result.messages)) || "(no output)") + relay.note },
				],
				details: makeDetails([result]),
			};
		},

		renderCall(args, theme, _context) {
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent_continue "))}${theme.fg("accent", args.agent ?? "?")}${theme.fg("dim", ` ${args.sessionId}`)}`,
				0,
				0,
			);
		},
	});

	// ── 后台回推的投递时机 ──────────────────────────────────────
	//
	// **在父进程的回合边界推，不在成员完成那一刻推。** `followUp` 的语义是「agent
	// 一条 tool call 都不剩了才投」，所以完成时把它塞进队列，等于把正文和去重判定
	// 一起冻在那一刻：主 agent 在同一个 run 里 `collect` 过的结论，会在 run 结束时
	// 被再喂一遍（2026-11-10 实测：14:55:55 入队 → 14:58:35 collect 已交付 →
	// 14:59:14 才投进来）。挪到边界后，去重与「还有几个在跑」都是投递那一刻现算。
	pi.on("agent_start", () => {
		parentRunActive = true;
	});
	pi.on("turn_end", (event) => {
		if (event.outcome !== "completed") return;
		// 还有 tool call = agent 会接着跑；没有 = 它正要停，`followUp` 会在下一个 run 开头
		// 被 drain —— 这才是「推出去就真的到了」的那一刻。
		if (event.toolResults.length > 0) return;
		flushWake(pi);
	});
	pi.on("agent_settled", (event) => {
		// **唯一**的「不在跑」信号。不要改成 `agent_end`：run 结束到 settle 之间还有重试
		// 退避 / 自动压缩，那段窗口里推会把新一轮插进宿主正在做的收尾工作里（复检 B6）。
		parentRunActive = false;
		// 兜底：run 以 error 收尾时没有那个「completed + 空 toolResults」的 turn_end，
		// 别让结论躺在内存里。aborted（Esc）不推 —— 不能借着回推把用户刚停的 agent 叫醒；
		// **并且要把已装的 debounce 定时器停掉**：400ms 后它看到的 `parentRunActive` 已是
		// false，会照样 sendMessage 起新一轮，跟这条注释正好相反。
		if (event.aborted) {
			stopWakeTimer();
			return;
		}
		flushWake(pi);
	});

	// pi 把 active tools 固定在会话内：`/reload` 与 resume 都沿用旧列表
	// （agent-session.js 只把 `exposure === "direct" && active.has(name)` 的工具交给模型），
	// 新注册的工具因此不会自己出现，只能被迫 `/new`。
	// 会话起手自查一次，缺了就显式激活（未注册或 hidden 的工具会被 pi 忽略，安全）。
	// 会话收尾的兜底清理。正常路径的 finally 覆盖不到会话替换 / reload / 进程被杀，
	// 而官方契约明确要求这条**幂等**（可能被调用多次）。只做「杀子进程 + 删临时文件 +
	// 停轮询」——这些是可丢弃资源。台账与 .out.json 不动：它们要留给人回看。
	pi.on("session_shutdown", () => {
		if (shuttingDown) return;
		shuttingDown = true;
		// 别让已作废的 runtime 在后续会话里继续被调用
		notifyStuck = null;
		// 折叠表里尚未落盘的 suppressed 计数（C1）：进程退出后这份就没了。
		flushFoldState();

		// **先写终态，再杀。**
		//
		// 反过来的话：子进程被 SIGTERM 杀掉，父进程随后可能没有机会跑 `finally`
		//（shutdown 之后 pi 很快就退），台账停在 `running` —— 那条记录同时是
		// 「别人眼里 `ORPHAN_MAX_AGE_MS`（工具在跑时 490 分钟）的僵尸占位」和「用户眼里还在跑的任务」，两头都是错的。
		//
		// `stopReason` 用 `shutdown` 而不是 `exitCode:143`：那个数字对用户没有信息量，
		// 而 `shutdown` 直接说明「窗口关了，不是任务本身失败」——并且它仍然可以
		// `subagent_continue` 接着做（误关窗口的补救路径）。
		let marked = 0;
		for (const rec of liveRuns.values()) {
			if (rec.status !== "running") continue;
			marked++;
			if (cancelledRuns.has(rec.sessionId) || readRunFromDisk(rec.sessionId)?.status === "cancelled") {
				persistRun({
					...rec,
					status: "cancelled",
					stopReason: "cancelled",
					inflightTools: undefined,
					updatedAt: Date.now(),
					summary: "已取消",
				}, { allowOverrideCancelled: true });
				appendFeed(
					makeFeedEntry({
						kind: "run.end",
						actor: rec.agent,
						target: rec.sessionId,
						summary: "cancelled · shutdown（会话关闭前已取消）",
						runId: rec.sessionId,
					}),
				);
				continue;
			}
			persistRun({
				...rec,
				status: "failed",
				stopReason: "shutdown",
				inflightTools: undefined, // D3b：终态不残留（rec 是最后一份 running 快照，不经 syncRun 的 final 分支）
				updatedAt: Date.now(),
				summary: "会话关闭时被杀（不是任务失败）。可 subagent_continue 接着做，或重新派活。",
			});
			// feed 同步补终态：不补的话 append-only 时间线里永久悬空一条 run.start，
			// 「最后一条是 start」在某些读者眼里就是「还在跑」。finally 分支补 run.end
			// 是同一理由，两处口径必须一致。appendFeed 永不 throw，shutdown 路径安全。
			appendFeed(
				makeFeedEntry({
					kind: "run.end",
					actor: rec.agent,
					target: rec.sessionId,
					summary: "failed · shutdown（会话关闭时被杀，非任务失败）",
					runId: rec.sessionId,
				}),
			);
		}

		for (const proc of liveProcs) {
			// 杀整组：后台子是 detached 的进程组长，它下面的 bash 孙进程
			// 只给自己发 SIGTERM 是杀不掉的（孤儿 ≈300MB/个）。
			try {
				if (proc.pid) process.kill(-proc.pid, "SIGTERM");
			} catch {
				try {
					proc.kill("SIGTERM");
				} catch {
					/* 已经退了 */
				}
			}
		}
		// 5 秒后补 SIGKILL：忽略 SIGTERM 的进程不升级就永远占着内存
		const stragglers = [...liveProcs];
		setTimeout(() => {
			for (const proc of stragglers) {
				try {
					if (proc.pid) process.kill(-proc.pid, "SIGKILL");
				} catch {
					/* 已经退了 */
				}
			}
		}, 5000).unref();
		liveProcs.clear();
		for (const dir of liveTmpArtifacts) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
		liveTmpArtifacts.clear();
		if (statusWatcher) clearInterval(statusWatcher);
		if (statusWatcherStop) clearTimeout(statusWatcherStop);
		statusWatcher = null;
		statusWatcherStop = null;
		// 段 A 的 poller 与 handoff 也要清：不清理的话 /reload 后旧实例的 poller
		// 还挂着旧 ctx 每拍跑（靠 catch 吞错续命），与新实例的 poller 并存 ——
		// 同一批会被抢两次。handles 里 resolve 没人等的 promise 倒是无害，但表要清。
		if (preemptPoller) {
			clearInterval(preemptPoller);
			preemptPoller = null;
		}
		foregroundHandles.clear();
		clearForegroundBatches();
		// preemptedBatches 跨会话残留会让 S3 的溢出闸恒真（`/new` 不换进程）。
		preemptedBatches.clear();
		preemptedProcs.clear();
		// backgroundBatches 同理：不清的话 /new 之后 Map 里留着上一会话的批次，
		// pendingNote 会算出不存在的「还有 N 个在跑」。
		backgroundBatches.clear();
		// inflightBackground 里的 promise 会被 finally 自己摘，这里清是为了不拖引用。
		inflightBackground.clear();
		// 后台回推的缓冲与标志：`/new` 之后这些结论属于上一会话，投给新会话只会迷惑
		// （结论仍在 .out.json，collect 取得到）。残留的 `parentRunActive = true` 会
		// 静默挡住之后所有推送。
		stopWakeTimer();
		wakeBuffer.length = 0;
		parentRunActive = false;
	});

	pi.on("session_start", () => {
		// /new / 会话替换可能复用同一个扩展实例 —— 不复位的话第二次 shutdown
		// 会直接 return，一条都不清。
		shuttingDown = false;
		// 事件漏发 / 会话替换后旧标志残留，会让推送永久静默 —— 复位成「不在跑」。
		parentRunActive = false;
		// 溢出计数同理复位：`/new` 不换进程，旧会话漏掉的一次减法会让
		// 溢出槽永久缩水（默认 4 → 漏两次只剩 2），而且没有任何地方能看出来。
		// 此时上一会话的子进程已随 shutdown 全灭，归零是事实而非掩盖。
		overflowUsed = 0;
		// 告警出口跟着重绑：旧 runtime 的 `pi` 已经作废，抱着它发消息投不到当前会话。
		rebindStuckNotice(pi);
		const active = pi.getActiveTools();
		// 五个都要。漏掉 collect 时，后台推回的消息正文却写着「完整输出用
			// subagent_collect」—— 等于叫模型去用一个当前会话看不见的工具。
		// `subagent_tell` 也要在：现在两条工具描述都在引导模型去调它，
		// 若 active set 被筛掉（`/new`、会话替换、别的扩展 setActiveTools），
		// 模型会读到一个当前会话看不见的工具名 —— 自相矛盾比「不提它」更坏。
		// 早退路径（shouldRegisterTools 为 false）根本没注册它，不会 dangling。
		const mine = [
			"subagent",
			"subagent_list",
			"subagent_status",
			"subagent_collect",
			"subagent_continue",
			"subagent_tell",
			"subagent_cancel",
		];
		const missing = mine.filter((name) => !active.includes(name));
		if (missing.length > 0) pi.setActiveTools([...active, ...missing]);

		healRunDirPerms();
		sweepOrphanPromptDirs();
	});

}
