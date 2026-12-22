/**
 * 台账、完整输出、机制错误日志。
 *
 * 官方扩展契约把「状态落点」单列一类（`details` / `appendEntry` / `sendMessage` /
 * 外部存储）。这里是外部存储那一类：文件是真相，内存 Map 只是状态栏的缓存。
 * 改这一层不该牵动派活逻辑，所以独立成文件。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { toolBusyNow, type UsageStats } from "./result.ts";
// type-only：运行时被擦除，`scope.ts` 仍是零运行时依赖。用它而不是另写一份结构相同的
// `ActiveScope`，是因为两份声明靠「形似」同步时，任一侧加 optional 字段都不会报错。
import type { RunningScope } from "./scope.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { logMechanismError, redactForDisk } from "./errlog.ts";
// 单向依赖：board 不 import runs（否则 pruneBoards 的调用会成环）
import { pruneBoards } from "./board.ts";
import { pruneSteers } from "./steer.ts";

// ===== 运行台账 =====
// 让终端状态栏、其他进程、以及下一轮的主 agent 都能看到子任务在干什么。
// 文件是真相（跨进程可读），内存 Map 只是状态栏的缓存。
/**
 * 台账目录。`export let` 是**故意的** —— ESM 的 live binding 让所有 `import { RUN_DIR }`
 * 的模块看到新值，所以不用把 17 处用法全改成函数调用。
 *
 * 为什么需要它可变：`getAgentDir()` 只在模块加载时取一次，而测试要换目录。不变的话
 * 集成测试只能在生产的 `~/.pi/agent/subagent-runs/` 里造数据再删 —— 那是在别人正在跑
 * 的台账上动刀，还测不出「两次测试互相污染」这类顺序问题。
 */
export let RUN_DIR = path.join(getAgentDir(), "subagent-runs");

/**
 * 换台账目录。生产环境不调用；测试用它指向自己的 tmp。
 *
 * 刻意不依赖 `getAgentDir()`：那个在 mock 里是模块级单例，bun test **并发跑多个文件**
 * 时会被别的测试的 `beforeEach` 抢走（实测撞过：RUN_DIR 指到了 observability 的 tmp）。
 *
 * ⚠️ **它不换错误日志目录** —— `errlog.ts` 的 `errLogDir()` 自己按 `getAgentDir()` 算。
 * 只调 `setRunDir` 的测试，台账进 tmp 了，而 `_errors.log` 仍写 `getAgentDir()` 下面。
 * 要完整隔离就**同时** `setAgentDir()`（现有两个测试都这么做）。
 */
export function setRunDir(dir: string): void {
	RUN_DIR = dir;
}

export const RUN_RETENTION_MS = 24 * 60 * 60_000;

/**
 * 单次派活的墙钟上限。**tool schema 的 `maximum` 必须等于它** —— 两处脱钩的话，
 * `sweepOrphanPromptDirs` 的 6 小时判据就会误删还在跑的长任务的 prompt 目录。
 */
export const MAX_TIMEOUT_MS = 2 * 60 * 60_000;

/** 撞墙钟后最多续命几轮（与 index.ts 的 decideTimeoutAction 保持一致）。 */
export const TIMEOUT_EXTENSIONS = 3;

/**
 * 崩溃残留的 prompt 目录活多久算「孤儿」。
 *
 * 必须从**单次派活的硬上界**推出来，不能写死一个「看起来够大」的数：
 * 原实现写死 6h，注释拿 `20min×4+5min=85min` 论证安全 —— 但 `timeoutMs` 是
 * 用户可传的、schema 当时没有上限，传 24h 时这个论证直接失效，会把还在跑的
 * 长任务 prompt 目录删掉。现在上限由 tool schema 的 `maximum` 强制，这里按它算。
 */
export const ORPHAN_MAX_AGE_MS = MAX_TIMEOUT_MS * (1 + TIMEOUT_EXTENSIONS) + 10 * 60_000;

/**
 * 临时 prompt 目录名前缀。**唯一来源** —— 创建方（index.ts 的 `mkdtemp`）与
 * 清扫方（本文件的 `sweepOrphanPromptDirs`）必须用同一个值。
 * 以前两边各写一份字面量：创建方改名后清扫方静默变空转，永远扫不到孤儿，
 * 而且没有任何断言会红。
 */
export const PROMPT_TEMP_PREFIX = "pi-subagent-";

export const RUN_WRITE_INTERVAL_MS = 2000;

/** 完整输出落盘的后缀。台账只留 240 字摘要，全文在这里，subagent_collect 靠它取。 */
export const OUTPUT_SUFFIX = ".out.json";

/** 台账里的四种终态/中间态。`stuck` 不在这里 —— 它是算出来的视图，见 `stuck.ts`。 */
export type RunStatus = "running" | "done" | "recovered" | "failed" | "cancelled";

export interface RunRecord {
	sessionId: string;
	/**
	 * **派它的那个 pi 会话**（父会话），不是子 agent 的会话。
	 *
	 * 台账是全局的（`~/.pi/agent/subagent-runs/`），一份 24 小时、跨进程、跨项目的
	 * 全量历史。`subagent_status` 要回答的是「**我**这次在等哪些活」，不是「这台机器
	 * 今天跑过什么」—— 不按会话过滤，新开一个窗口就会看到上个会话的一百多条完成
	 * 和一堆失败（那些失败大多只是角色名拼错，早就没意义了）。
	 *
	 * 老记录没有这个字段，于是自然被过滤掉 —— 等于免费清了历史噪音。
	 */
	parentSessionId?: string;
	/**
	 * **规范 key(`team/name`)，不是调用方原文。**
	 *
	 * 传入名允许省略 team（`reviewer`），而 `roleModels` / `roleTools` 的键口径是
	 * `team/name` —— 记原文会让 `bun run usage` 把一个角色算成两行（实测
	 * `reviewer` 24 条 / `pi-dev-team/reviewer` 1 条）。
	 *
	 * 两条回落，看之前先认清：
	 * 1. 角色解析失败（名字拼错）→ 记「team 前缀 + 传入名」，或裸名；
	 * 2. 传入名本身带斜杠（`gstack/reviewer`）或解析失败时**不加 team 前缀**：
 *    前者直接用传入名（再加会拼出三重键），后者才补 `opts.team`。
 * 3. **改动前的历史条目不回填** —— 台账 24h 轮转，`RUN_RETENTION_MS` 之后自然消失。
	 * 所以看到一条裸名 `reviewer`，先看 `startedAt`：老记录就是裸名，不是新写入的 bug。
	 * 读侧需要跨口径比较时取短名（`recentDuplicateHint` 就是这么做的）。
	 */
	agent: string;
	task: string;
	cwd: string;
	/** recovered = 失败过，续跑后成功 */
	status: RunStatus;
	stopReason?: string;
	turns: number;
	toolCalls: number;
	lastTool?: string;
	/**
	 * 本次运行是否收到过子进程事件。footer 用它分「启动中 / 思考中」。
	 *
	 * **不要用 `lastEventTs > startedAt` 代替**：那对字段是存活判据（`activeScopes`
	 * 的占位闸、continue 的双写者闸都拿 `lastEventTs` 算 idle），续跑必须写本次
	 * 时刻，所以它对「有没有事件」完全无信息。
	 */
	heardEvent?: boolean;
	/**
	 * 收到过 **assistant 流式输出**（`message_update`）。比 `heardEvent` 窄 ——
	 * `heardEvent` 在 `touch()` 里置位，而 `message_start` 就会调 `touch()`，非流式网关下
	 * 「发出请求后长推理」会被当成已开工。卡死判据用它区分「真冷启动」与「已开始产出后静默」。
	 */
	sawStream?: boolean;
	/**
	 * 此刻有几个工具在跑（并行正确）。老台账没有 → 回落 `lastTool`。
	 * 消费方：`stuck.ts` 的判卡、`index.ts` 的 `busy`、`releaseBoundMs` 的占位档。
	 */
	inflightCount?: number;
	/**
	 * D3b：此刻在跑的每个工具（`toolCallId` 建键）。**只给显示用**（`render.ts` 的
	 * `runningToolOf`）—— 判卡 / 忙闲 / 占位释放不许读它。终态写 `undefined`。
	 */
	inflightTools?: { id: string; name: string; startedAt: number }[];
	startedAt: number;
	/**
	 * 本次尝试（第 N 次）的起点。`startedAt` 是**任务线**首次起点、续跑不重置，
	 * 所以拿它算「这次跑了多久」会把两次派活之间的空档算进去（实测 6 小时的跨度
	 * 被读成 54 分钟的单次运行）。展示用时一律从这里算。
	 */
	attemptStartedAt?: number;
	/** 派活方声明的单轮墙钟上限（ms）。实际可达 `timeoutMs×(1+3)+5min`，所以必须存下来。 */
	timeoutMs?: number;
	/** 已经因为「还在干活」续了几轮。>0 = 这次跑超了声明预算。 */
	extended?: number;
	/** 派活时要求只读（子进程的 write / edit 已摘掉）。 */
	readOnly?: boolean;
	updatedAt: number;
	summary?: string;
	/** 第几次尝试：1 = 首次，2+ = 续跑 */
	attempts: number;
	/** 累计失败次数（成功恢复后仍保留） */
	failures: number;
	/** 后台派活（background:true）。无参 collect 与 status 靠它区分前台任务。 */
	background?: boolean;
	/**
	 * 子进程是不是独立进程组组长（`spawn({detached:true})`）。
	 *
	 * **进台账的理由是排查**：「为什么这个成员 kill 不掉」的答案往往就是它 ——
	 * 非 detached 时 `process.kill(-pid)` 打的是不存在的组（静默 ESRCH），
	 * 只有 `proc.kill` 那条路。事后没有这个字段，只能靠回忆当时的 spawn 参数。
	 */
	detached?: boolean;
	/**
	 * 子进程 pid / 进程组号。spawn 那一刻落盘（Ctrl-C 打断也不丢），
	 * 让 `/kill-subagents` 能按 sessionId 精准定位 —— 不依赖内存表，
	 * 进程重启 / `/new` 之后仍可杀。detached 时 pgid === pid。
	 */
	pid?: number;
	pgid?: number;
	/** 最近一次失败的信息，恢复后不抹掉 */
	lastFailure?: { stopReason: string; at: number; turns: number; lastTool?: string };
	/** 派活时用的模型（`--model` 的值）。「同一条任务换个模型就失败」只能靠它查。 */
	model?: string;
	/** 落盘前被脱敏的敏感片段数（>0 = task 原文被改过）。 */
	taskRedacted?: number;
	/**
	 * 首次检出「stale」的时刻。与 `stuckAt` 同理落盘：stale 降级原本只改内存视图，
	 * 事后连「判定发生过」都查不到。 stale ≠ 进程已死（后台孤儿可能还在跑），
	 * 它只是「超过内存视图判据」的标记。
	 */
	staleAt?: number;
	/** 派活时用的 thinking 档。续跑要原样接上，否则 62 轮的对抗验收会静默换档。 */
	thinkingLevel?: string;
	/**
	 * 这一档是谁定的（`param` / `resume` / `level` / `tier` / `default` / `ctx` / `none`）。
	 * 只看 `thinkingLevel` 回答不了「为什么是这个档」—— 尤其续跑（`resume`）与用户传参
	 * 在 argv 上完全同形。
	 */
	thinkingSource?: string;
	/** 生效的 tier（`roleModels` 配置）。`usage --tiers` 按它分组，不靠 agent 名 join。 */
	tier?: string;
	/** `PI_SUBAGENT_ROLE_MODELS` 实际生效的三态。开关关掉时档位解释完全不同，必须留证。 */
	roleModelsMode?: string;
	/** 终态/中途的 token 用量快照（input / output / cacheRead）。见 syncRun 调用点注释。 */
	usage?: { input: number; output: number; cacheRead: number };
	/**
	 * 最后一次收到子进程事件的时刻（毫秒）。卡死判定靠它。
	 *
	 * 方案写的是「tool_execution_start / message_end 时更新」，实现用的是**任何走 `touch()`
	 * 的事件**（含 message_start / message_update / tool 事件）—— `message_end` 在长思考时
	 * 十几分钟不发一次，只盯那两个点会把「闷头在想」误判成卡死。stderr 不算：它只 append
	 * 进日志，不代表模型在出东西（只吐垃圾的子进程走的是启动失败路径）。
	 *
	 * **2026-12-11 修正**：stderr 回调从 `touch()` 改成 `syncRun()` —— 在这之前代码与
	 * 这句相反，stderr 也算成进展，于是 `toolCeilingMs`（专为「工具挂死」加的上限）
	 * 被单方面架空：判卡漏报 + 续命多烧满 `MAX_TIMEOUT_EXTENSIONS` 轮。
	 */
	lastEventTs?: number;
	/**
	 * 本条派活的静默窗口（`idleWindowMs(timeoutMs, IDLE_JUDGE_MS)`）。
	 * 存下来是因为判卡死时手里没有 timeoutMs —— 调用方传的是一次性的值，
	 * 重算不出来；写死的基准值又会让 30 秒超时的任务永远不显示 stuck。
	 */
	idleWindowMs?: number;
	/** 声明过的可写路径前缀。写台账是为了让 `subagent_status` 能标「未声明」与冲突面。 */
	writeScope?: string[];
	/**
	 * 共享黑板的 runId（同批成员 >1 时才有）。板目录是 `_board/<runId>/`。
	 * 必须落盘 —— 否则父 agent 拿到派活结果也不知道去哪儿读板。
	 */
	boardRunId?: string;
	/** 本次派活在黑板上的槽位（`<role>#<n>`）。中继时靠它排掉自己那节。 */
	boardSlot?: string;
	/** 批次号：同一次 tool call 派出的所有成员共用（parallel 的 N 个 / chain 各步）。 */
	batchId?: string;
	/**
	 * 首次检出「卡住」的时刻。**落盘**（不只是读时视图）是为了让这件事留下痕迹 ——
	 * 只靠 `lastEventTs` 算的话，任务收尾后 `stuckAt` 就永远查不到了，
	 * 而「它中途卡了二十分钟」恰恰是复盘时要看的。
	 */
	stuckAt?: number;
}

export type RunListener = (rec: RunRecord) => void;

/**
 * 一次任务的完整体。台账（`<id>.json`）只存 240 字摘要，够状态栏看不够主 agent 用；
 * 完整结论另存一份，`subagent_collect` 从这取。前台后台都落。
 */
export interface StoredOutput {
	sessionId: string;
	agent: string;
	cwd: string;
	status: "done" | "recovered" | "failed" | "cancelled";
	stopReason?: string;
	/**
	 * 子 agent 最后一轮 assistant 自带的 `errorMessage`（`Request timed out.` /
	 * `404: ...` / `Connection error.` 这类）。
	 *
	 * **为什么必须落盘**：`output` 存的是 `getFinalOutput()` —— 失败时它捞到的是
	 * **中间轮的进度话**（"注册完成。现在跑夹具。"），不是原因。实测 2026-11-08 那批：
	 * transcript 里 `errorMessage = 'Request timed out.'` 在，`.out.json` 里没有，
	 * 于是 `subagent_collect` 只回一句进度话，主 agent 完全看不到为什么死。
	 * 不落盘 = 原因全丢（不是“改 status 才丢”）。
	 */
	errorMessage?: string;
	turns: number;
	usage: UsageStats;
	output: string;
	/** 子进程 stderr 尾部。任务异常消失时只有它能说明原因。 */
	stderr?: string;
	finishedAt: number;
	/** 第几次运行（续跑递增）。决定输出文件名，同一会话的历史都留着。 */
	attempts?: number;
	/** 派活时用的模型。`Model "..." not found` 的 X 从这里直接读，不用去 stderr 里挖。 */
	model?: string;
	/** 与台账同义：跨进程读 `.out.json` 时也要能看到档位与来源。 */
	thinkingLevel?: string;
	thinkingSource?: string;
	/** 生效的 tier（`roleModels` 配置）。`usage --tiers` 按它分组，不靠 agent 名 join。 */
	tier?: string;
	roleModelsMode?: string;
	/**
	 * pi 自己的会话转写（`sessions/--<cwd>--/<ts>_<id>.jsonl`）。
	 *
	 * 里面是**一手证据**：每次 toolCall 的完整参数（含 write/edit 的目标路径与
	 * 内容）、每条消息的毫秒时间戳。定位「子 agent 说改了 3 个文件但只认 1 个」
	 * 和「跑了 9 分钟到底卡在哪一步」，靠的是它而不是本扩展的台账
	 * （后者每 2 秒覆盖同一个文件，盘上只有最后一帧）。
	 */
	transcriptPath?: string;
}

/** 已报过「读不出来」的台账文件，进程内每文件只报一次。 */
const warnedRunFiles = new Set<string>();

export const liveRuns = new Map<string, RunRecord>();

/**
 * 计划派出的 sessionId 里，哪些**从来没在台账出现过**。
 *
 * 为什么需要它：`backgroundBatches` 记着「这批该回来 N 个」，成员失败会走
 * `onTaskDone` → `queueWake` 推回 —— 但那要求它**真的起来过**。若某成员压根没起来
 * （闸拒后没走 `failEarly`、spawn 前就崩、将来新增的早退路径），它只会静静留在 Set 里，
 * 而 Set 里有几个人没有任何出口。主 agent 拿到「已派出 4 个」照样往下走。
 *
 * 判据只认「台账里有没有这条」：done / failed / running 都算起来过 ——
 * 把跑完的报成「没起来」比不报更坏。
 */
export function neverStartedSessionIds(planned: readonly string[], ledger: readonly { sessionId: string }[]): string[] {
	const seen = new Set(ledger.map((r) => r.sessionId));
	const out: string[] = [];
	for (const id of planned) {
		if (!seen.has(id) && !out.includes(id)) out.push(id);
	}
	return out;
}

/**
 * 派齐哨兵真正该报的人：**该起来却没起来**的，不是**还在排队**的。
 *
 * 后台批次也走并发池（`mapWithConcurrencyLimit`，默认 2、上限 4）。派 8 个时，
 * 60 秒那一刻后 6 个可能压根还没 spawn —— 台账里自然没有它们。只按
 * `neverStartedSessionIds` 判会把 6 个正常排队的报成「从未启动」，与回执里
 * 「其余 N 个排队等槽 —— 它们会依次起来，不会失败」自相矛盾。
 *
 * 并发池按数组顺序启动（`nextIndex++`），所以在跑的必然是前缀：
 * 已完成 D 个 → 最多拉起 D + C 个；再靠后的还在排队。
 *
 * @param planned 计划顺序（= 启动顺序），全量
 * @param pending 还没回来的（`backgroundBatches` 里的那批）
 * @param ledger 台账快照，用来数「已完成」与「已出现」
 * @param concurrency 实际并发上限（`effectiveConcurrency`）
 */
export function parityMissing(
	planned: readonly string[],
	pending: readonly string[],
	ledger: readonly { sessionId: string; status?: string }[],
	concurrency: number,
): string[] {
	const status = new Map(ledger.map((r) => [r.sessionId, r.status ?? "running"]));
	const finished = planned.filter((id) => {
		const s = status.get(id);
		return s !== undefined && s !== "running";
	}).length;
	const startable = Math.min(planned.length, finished + Math.max(1, concurrency));
	const queued = new Set(pending);
	const out: string[] = [];
	for (const id of planned.slice(0, startable)) {
		if (queued.has(id) && !status.has(id) && !out.includes(id)) out.push(id);
	}
	return out;
}

/**
 * 状态栏看的「这条 run 现在什么样」—— 盘上与内存合成一条。
 *
 * **为什么不能直接优先读盘**：`syncRun` 是节流写的，盘上最多落后一个写盘间隔，
 * 而 `lastTool` / `lastEventTs` 正是判卡的两个输入。实测（2026-12-08 19:0x）：
 * 内存里 `lastTool="bash"`（工具还在跑 → 不判卡，告警不响是对的），
 * 盘上 `lastTool` 已被清掉 → `stuckInfo` 算出卡，footer 显示「卡 59s」——
 * **界面说卡、告警不响**。假警报比不显示更坏：它会让人以为告警机制坏了。
 *
 * **为什么 status 仍取盘**：别的进程可能续跑过这条 run（`subagent_continue`），
 * 内存那份只有本进程知道的状态是旧的。所以只把节流会落后的 `lastTool` / `inflightCount` / `inflightTools` / `lastEventTs` 换成内存值。
 */
export function mergeRunView(onDisk: RunRecord | undefined, live: RunRecord | undefined): RunRecord | undefined {
	if (!live) return onDisk;
	if (!onDisk) return live;
	return { ...onDisk, lastTool: live.lastTool, inflightCount: live.inflightCount, inflightTools: live.inflightTools, lastEventTs: live.lastEventTs };
}

export const runListeners = new Set<RunListener>();

/**
 * 超过这个时长还挂在 running 的记录视为僵尸。
 *
 * **必须 ≥ 单个子 agent 的实际最长寿命**，否则会把还在跑的任务判成假失败：
 * `DEFAULT_TIMEOUT_MS`(20min) × (1 + `MAX_TIMEOUT_EXTENSIONS`(3)) + `GRACE_PERIOD_MS`(5min)
 * = 85 分钟 —— 按 25 分钟判 stale 时，一个正常续命的长任务会在第 25 分钟
 * 被 `subagent_status` 显示成 failed/stale，主 agent 据此可能重复派活。
 * 取 90 分钟（85 + 5 分钟余量）。
 */
export const STALE_RUNNING_MS = 90 * 60_000;

/**
 * **占位释放**的时限，比状态降级短得多 —— 两者是两个问题，用一个数会两头不对：
 *
 * - 状态降级（`readRuns`）要保守：把「闷头想事 30 分钟」显示成 `failed` 是骗人。
 * - 占位释放（`activeScopes`）要激进：干等太久会把主 agent 整条流水线卡死，而且
 *   没有自动出口；误放行的最坏结果是两个任务写同一文件、一方返工 —— 后者便宜得多。
 *
 * 分档依据是**「此刻有没有工具在写文件」**，这比墙钟精确：
 * - 工具在跑（构建/测试）→ 宽时限，因为工具正持有文件，误放行才是真撞车
 * - 有产出但没工具在跑（网络卡 / 被挂起）→ 短
 * - 从没干过活（冷启动就死）→ 更短
 */
export const IDLE_RELEASE_MS = 10 * 60_000;
export const COLD_RELEASE_MS = 5 * 60_000;

/** 占位还要不要为这条记录留着。见上面两个常量的注释。 */
export function releaseBoundMs(r: { lastTool?: string; inflightCount?: number; turns: number }): number {
	if (toolBusyNow(r)) return ORPHAN_MAX_AGE_MS;
	return r.turns > 0 ? IDLE_RELEASE_MS : COLD_RELEASE_MS;
}

/** 清掉超过保留期的台账，避免无限堆积。 */
export function pruneRunFiles(): void {
	// 黑板单独清：`pruneRunFiles` 对 `_` 前缀是整目录跳过（保护 `_errors.log`），
	// 而 `_board/` 是目录 —— 靠下面这套白名单**永远清不到它**。
	pruneBoards(RUN_DIR, Date.now() - RUN_RETENTION_MS);
	// `_steer/` 同理：不单独清就是永久堆积（与 `_board` 一模一样的坑）。
	pruneSteers(RUN_DIR, Date.now() - RUN_RETENTION_MS);
	let files: string[];
	try {
		files = fs.readdirSync(RUN_DIR);
	} catch (err) {
		// ENOENT = 台账目录还没建，没东西可清，正常 —— 记日志只会在首次运行时刷噪音。
		// 其余（权限、路径上有个同名文件）才要留痕：静默 return 的后果是
		// 「台账永远不清理、磁盘慢慢涨」，而没有人知道。
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
			logMechanismError("prune-run", err, { detail: { dir: RUN_DIR } });
		}
		return;
	}
	const cutoff = Date.now() - RUN_RETENTION_MS;
	// 白名单删除，不是黑名单：只清我们自己写的四类，其余一律不碰。
	// 黑名单的后果是「以后往这个目录加任何东西，24 小时后静默消失」——
	// 新功能看起来没生效，还查不出为什么。
	// `.stale-<pid>.tmp` 是 writeStaleTerminal 的独立 tmp（带 pid 防双进程互踩），
	// 也要在清理名单里，否则回写失败时永久残留。
	const OURS = /(\.out\.json|\.json|\.tmp)$|\.stale-\d+\.tmp$/;
	let removed = 0;
	let failed = 0;
	for (const file of files) {
		// 下划线前缀一律不删：错误日志走这条（不匹配也保护），将来加 `_manifest.json`
		// 这类持久文件也不会被 24h 静默清掉。
		if (file.startsWith("_")) continue;
		if (!OURS.test(file)) continue;
		const full = path.join(RUN_DIR, file);
		try {
			if (fs.statSync(full).mtimeMs < cutoff) {
				fs.unlinkSync(full);
				removed++;
			}
		} catch {
			failed++;
		}
	}
	// C3 原意是「留一行痕证明清理在跑」，但成功的清理**不是错误**：实测 235 行日志里
	// 98 行（59%）都是「失败 0 个」。而 message 内嵌 removed/failed 计数 → 折叠 key
	// （`stage\0message`）永不命中，噪音必然累积，把真错误淹掉。
	// 删不掉才是要查的信号（权限 / 磁盘）；`removed` 仍进 detail 供对账。
	// 「清理在跑」由测试断言（`tests/observability.test.ts` 的白名单用例）钉住，不靠日志。
	if (failed > 0) {
		logMechanismError("prune-run", new Error(`台账清理：删除 ${removed} 个，失败 ${failed} 个`), {
			detail: { dir: RUN_DIR, removed, failed },
		});
	}
}

/**
 * 把台账目录与既有文件的权限纠回 0700 / 0600。
 *
 * 为什么需要：`writeFileSync` 的 `mode` 与 `mkdirSync` 的 `mode` **只在创建时
 * 生效** —— 上一版本以 644 建过的文件、以 755 建过的目录，后面传再多 mode 都
 * 改不动。实测本机 197 个 json 还是 644（存的是完整模型输出），只能显式 chmod。
 * 新进程启动时跑一次，旧账一次清。
 */
export function healRunDirPerms(): void {
	try {
		fs.chmodSync(RUN_DIR, 0o700);
	} catch (err) {
		// 只把 ENOENT 当「没历史债」。EACCES / EROFS / RUN_DIR 是个文件，
		// 都是该自愈却失败了 —— 必须留痕，否则又是一处静默。
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
		logMechanismError("healRunPerms", err, { detail: { dir: RUN_DIR } });
		return;
	}
	let files: string[];
	try {
		files = fs.readdirSync(RUN_DIR);
	} catch {
		return;
	}
	for (const f of files) {
		const full = path.join(RUN_DIR, f);
		try {
			// 必须 lstat：chmodSync 会**跟随**符号链接（实测能把目录外的文件改掉），
			// 而目录被 chmod 0600 后失去 +x，里面的一切都会 EACCES（连 prune 都删不掉）。
			const st = fs.lstatSync(full);
			if (st.isSymbolicLink()) continue;
			fs.chmodSync(full, st.isDirectory() ? 0o700 : 0o600);
		} catch {
			/* 单个失败不影响其余 */
		}
	}
}

/**
 * 清掉崩溃遗留的临时 prompt 目录（`$TMPDIR/pi-subagent-*`）。
 *
 * 正常路径在 `finally` + `session_shutdown` 里删；父进程被 SIGKILL / 掉电时
 * 两条都不执行，目录带着**完整角色 prompt 与任务原文**永久留下（实测 3 个，
 * 每 kill 一次多一个）。
 *
 * 为什么是 6 小时：目录 mtime 只在创建 prompt 时写一次，不是最后活动时间。
 * 而代码里单次 spawn 的硬上界是 `20min × (1+3轮续命) + 5min = 85min`，
 * 「活过 6 小时的 spawn」在实现上不存在 —— 所以不会误删正在跑的长任务。
 */
export function sweepOrphanPromptDirs(): void {
	const PREFIX = PROMPT_TEMP_PREFIX;
	const MAX_AGE_MS = ORPHAN_MAX_AGE_MS;
	const root = os.tmpdir();
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch {
		return;
	}
	// getuid 不可用（Windows）时**整轮跳过**：判不了属主就不删。
	// 原来的写法是「判不了就放行」，与扩展契约的 fail-closed 相反 ——
	// 共享 temp 目录里会按前缀误删别人的东西。
	if (typeof process.getuid !== "function") return;
	const mine = process.getuid();
	for (const name of names) {
		if (!name.startsWith(PREFIX)) continue;
		const dir = path.join(root, name);
		try {
			const st = fs.statSync(dir);
			if (!st.isDirectory()) continue;
			// 共享 /tmp 的机器上只动自己的
			if (st.uid !== mine) continue;
			if (Date.now() - st.mtimeMs < MAX_AGE_MS) continue;
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* 并发删除 / 权限不足，跳过 */
		}
	}
}

/**
 * 写台账。写失败不影响子任务本体——台账是旁路。
 */
export function persistRun(rec: RunRecord, opts?: { allowOverrideCancelled?: boolean }): void {
	// sessionId 形状校验：非法 id 的记录隔离到 tmp（不写出台账目录，也不中断任务）
	if (!SAFE_SESSION_ID.test(rec.sessionId ?? "")) {
		logMechanismError("persistRun", new Error(`非法 sessionId，拒写台账: ${redactForDisk(String(rec.sessionId)).text.slice(0, 80)}`));
		return;
	}
	// 落盘前脱敏：台账是 24h 长寿文件，task 原文里的密钥没有第二次机会。
	// 已脱敏过的文本再过一遍是幂等的（没有 pattern 可命中，count = 0）。
	const redacted = redactForDisk(rec.task ?? "");
	const out: RunRecord = redacted.count > 0
		? { ...rec, task: redacted.text, taskRedacted: (rec.taskRedacted ?? 0) + redacted.count }
		: rec;
	// 跨进程取消保护：写 running 前看一下盘——别的 pi 进程刚写的 cancelled 不能被周期写冲掉。
	// 新 attempt 起步（allowOverrideCancelled）允许覆盖旧的 cancelled 终态。
	if (out.status === "running" && !opts?.allowOverrideCancelled) {
		try {
			const current = JSON.parse(fs.readFileSync(path.join(RUN_DIR, `${out.sessionId}.json`), "utf8")) as RunRecord;
			if (current?.status === "cancelled") return;
		} catch {
			/* 无旧记录：照写 */
		}
	}
	liveRuns.set(out.sessionId, out);
	for (const l of runListeners) {
		try {
			l(out);
		} catch (err) {
			// 监听器多是状态栏刷新，抛错会让状态停在旧值且没人知道为什么
			logMechanismError("runListener", err, { sessionId: out.sessionId, agent: out.agent });
		}
	}
	try {
		fs.mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
		// tmp+rename：另一个 pi 的 subagent_status 每 2s 轮询同一个目录，
		// 直接覆盖写会让它读到半截 JSON（然后被 readRuns 静默跳过）。
		const final = path.join(RUN_DIR, `${out.sessionId}.json`);
		const tmp = `${final}.tmp`;
		// 0600：台账含 task 摘要与 cwd，多用户 Linux 上 0644 等于全机可读
		fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, final);
	} catch (err) {
		logMechanismError("persistRun", err, {
			sessionId: out.sessionId,
			agent: out.agent,
			task: out.task,
			detail: { status: out.status, turns: out.turns, toolCalls: out.toolCalls },
		});
	}
}

/**
 * 把一条还在跑的台账记录标成 cancelled（取消后 `syncRun` 不会再把它写回 running）。
 * 与 `writeStaleTerminal` 同规矩：先重读盘上现状，已是终态就放弃（不覆盖真结论）。
 */
export function markRunCancelled(sessionId: string, reason = "cancelled"): RunRecord | undefined {
	if (!SAFE_SESSION_ID.test(sessionId ?? "")) return undefined;
	const final = path.join(RUN_DIR, `${sessionId}.json`);
	let current: RunRecord;
	try {
		current = JSON.parse(fs.readFileSync(final, "utf8")) as RunRecord;
	} catch {
		return undefined;
	}
	if (!current || current.status !== "running") return undefined;
	const rec: RunRecord = {
		...current,
		status: "cancelled",
		stopReason: reason,
		inflightTools: undefined,
		updatedAt: Date.now(),
	};
	liveRuns.set(rec.sessionId, rec);
	for (const l of runListeners) {
		try {
			l(rec);
		} catch (err) {
			logMechanismError("runListener", err, { sessionId: rec.sessionId, agent: rec.agent });
		}
	}
	try {
		const tmp = `${final}.cancel-${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, final);
	} catch (err) {
		logMechanismError("markRunCancelled", err, { sessionId });
	}
	return rec;
}

/**
 * 把 stale 终态回写到盘上。
 *
 * 原来降级只改内存视图（注释明言不回写，避免多进程写竞争）——后果是 pi 崩溃
 * （SIGKILL/掉电）后的 running 记录永无终态，事后 grep 盘面分不清「真在跑」和
 * 「死了半天」，连「stale 判定发生过」都没有痕迹。这是有意的**读时修复**：
 * 回写收在 stale 判定命中这唯一分支里（与 stuck 的 stuckAt 落盘同一先例）。
 */
/**
 * 导出仅供测试：TOCTOU 窗口（readRuns 已解析旧副本、盘上又被属主刷新）无法从
 * 外部用确定性时序构造，只能直接拿「手里的旧副本」调这个函数验证放弃分支。
 */
export function writeStaleTerminal(rec: RunRecord): void {
	if (!SAFE_SESSION_ID.test(rec.sessionId ?? "")) return;
	try {
		const final = path.join(RUN_DIR, `${rec.sessionId}.json`);
		const current = JSON.parse(fs.readFileSync(final, "utf8")) as RunRecord;
		// 窗口内属主写了终态 / 别的进程已回写过 stale → 放弃，盘上为准。
		// **还要比 updatedAt**：属主可能刚写过一次周期台账（仍是 running、任务还活着），
		// 只查 status 会把活任务的 stale 终态覆盖回去，拆掉 activeScopes 的占位。
		if (current.status !== "running" || current.updatedAt !== rec.updatedAt) return;
	} catch {
		// 读不到（文件被 prune / 抖动）：内存视图已降级，够用
		return;
	}
	try {
		const final = path.join(RUN_DIR, `${rec.sessionId}.json`);
		const tmp = `${final}.stale-${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, final);
	} catch {
		/* 回写失败不致命：读侧视图已降级，本轮 status/collect 仍能答对 */
	}
}

/** 读台账（含其他 pi 进程写的）。 */
export function readRuns(): RunRecord[] {
	let files: string[];
	try {
		files = fs.readdirSync(RUN_DIR).filter((f) => f.endsWith(".json") && !f.endsWith(OUTPUT_SUFFIX));
	} catch {
		return [];
	}
	const out: RunRecord[] = [];
	for (const file of files) {
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(RUN_DIR, file), "utf8")) as RunRecord;
			if (!parsed || typeof parsed.sessionId !== "string") continue;
			// 僵尸 running 就地降级（只改内存视图，不回写文件，避免多进程写竞争）。
			//
			// **有工具在跑的用更宽的上界**：`updatedAt` 只在 `syncRun` 里写，而它由事件
			// 触发且 2 秒节流 —— 一个跑十分钟的构建期间 `updatedAt` 是冻结的。按 90 分钟
			// 判会把「还在干活的长任务」降级成 stale，而 `activeScopes()` 只收 running，
			// 于是它的跨批占位凭空消失，别人就能撞进来。
			// 与 `releaseBoundMs` 同源：并行时 `lastTool` 会被先结束的那个清空（D3a）。
			const bound = toolBusyNow(parsed) ? ORPHAN_MAX_AGE_MS : STALE_RUNNING_MS;
			if (parsed.status === "running" && Date.now() - parsed.updatedAt > bound) {
				parsed.status = "failed";
				// stopReason 是**分类 token**，不塞句子。想表达「它卡过」用 stuckAt
				// （本来就落盘，`subagent_status` 已经显示「曾卡住: N 前检出」）——
				// 往 stopReason 里写中文会污染 `=== "stale"` 这类判断，而且 stuckAt 是
				// 续跑继承的，分不清是哪一轮卡过（会把上一轮的痕迹算到这一轮头上）。
				parsed.stopReason = "stale";
				parsed.staleAt = Date.now();
				// D3b：终态不残留「在跑」的工具（显示只在 running 读，这里守「终态写 undefined」的不变式）
				parsed.inflightTools = undefined;
				writeStaleTerminal(parsed);
			}
			out.push(parsed);
		} catch (err) {
			// 坏台账被跳过 → subagent_status 会少一行、用户不知道。每条文件只报一次
			// （这个函数在每次 status / collect 时都跑，每次都记会把日志刷爆）。
			if (!warnedRunFiles.has(file)) {
				warnedRunFiles.add(file);
				logMechanismError("readRuns", err, { detail: { file } });
			}
		}
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * 当前占着写范围的任务 —— 跨批次闸的「谁正占着」。
 *
 * 数据源就是台账本身：它跨进程可读（另一个终端会话写的记录也在这里），所以不需要
 * 再造一份活动 scope 注册表。
 *
 * **不做 `startedAt < now` 这类过滤**：跨批闸只在本批**任何成员 spawn 之前**判一次，
 * 那时台账里不可能有本批自己的记录，过滤是恒真的死代码 —— 它唯一的效果是把
 * 「时钟比本进程快的记录」悄悄漏掉。
 */
export function activeScopes(): RunningScope[] | null {
	// 台账目录读不出来时**返回 null 而不是空数组**：空数组的含义是「没人占着」，
	// 而读不到的含义是「不知道」。两者混成一个值，闸就会在最该拦的时候放行
	// （官方扩展契约：闸判定不了要 fail closed）。
	try {
		fs.readdirSync(RUN_DIR);
	} catch {
		return null;
	}
	const now = Date.now();
	return readRuns()
		.filter((r) => r.status === "running")
		// 占位用**更短的**时限（见 `releaseBoundMs`）：状态还显示 running，但不再挡住别人。
		.filter((r) => now - (r.lastEventTs ?? r.updatedAt) < releaseBoundMs(r))
		.map((r) => ({
			sessionId: r.sessionId,
			agent: r.agent,
			writeScope: r.writeScope,
			cwd: r.cwd,
			// 占位文案说「已经跑了 X」—— 续跑要用本次尝试的起点，否则把两次派活之间的空档算进去。
			startedAt: r.attemptStartedAt ?? r.startedAt,
		}));
}

/**
 * sessionId 的安全形状（与 `sessionExists` / `findTranscript` 同一套）。
 *
 * **为什么写/读路径也要校验**（安全复查 P3）：persistRun / writeStaleTerminal /
 * loadRun / readStoredOutput / outputPath 都用 sessionId 自由拼接文件名 —— 一条
 * `sessionId: "../../x"` 的记录就能把台账写出目录外。工具入参侧已有闸（collect
 * 正则、dispatch 只用 makeSessionId、continue 走 sessionExists），模型注入不可达，
 * 但同仓 board/sessionExists/findTranscript 都已锁字符集，这几处漏锁是口径不一致。
 */
export const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;

/** 读单条台账：内存优先，否则读盘（跨进程续跑时要靠它继承失败历史）。 */
export function loadRun(sessionId: string): RunRecord | undefined {
	if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
	const live = liveRuns.get(sessionId);
	if (live) return live;
	return readRunFromDisk(sessionId);
}

/** 只读盘（不看 liveRuns）：跨进程取消时属主进程要读盘上终态，不能被自己的内存影子挡住。 */
export function readRunFromDisk(sessionId: string): RunRecord | undefined {
	if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(RUN_DIR, `${sessionId}.json`), "utf8")) as RunRecord;
		return parsed && typeof parsed.sessionId === "string" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function describeRunState(r: RunRecord): string {
	const trace = r.attempts > 1 ? ` 第${r.attempts}次尝试` : "";
	// 「这一档是谁定的」：只看档位看不出是用户传的、配置 tier 算的、还是续跑沿用的。
	// 来源缺失（老台账）就不印，不猜。
	const level =
		r.thinkingLevel !== undefined
			? ` · ${r.thinkingLevel}${r.thinkingSource ? `(${[r.tier, r.thinkingSource].filter(Boolean).join("/")})` : ""}`
			: "";
	if (r.status === "running") {
		const step = r.lastTool ? ` · ${r.lastTool}` : "";
		return `运行中${trace} ${r.turns}轮/${r.toolCalls}工具${step}${level}`;
	}
	if (r.status === "recovered") {
		const prior = r.lastFailure ? `（先前 ${r.lastFailure.stopReason}@${r.lastFailure.turns}轮）` : "";
		return `恢复成功${trace}${prior} ${r.turns}轮${level}`;
	}
	if (r.status === "done") return `完成${trace} ${r.turns}轮${level}`;
	if (r.status === "cancelled") return `已取消${trace} ${r.turns}轮${level}`;
	return `失败 ${r.stopReason ?? "error"}${trace}，累计${r.failures}次失败 ${r.turns}轮${level}`;
}

export function formatElapsed(ms: number): string {
	if (ms < 1000) return "0s";
	if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/**
 * 第 N 次运行的输出文件。**按 attempt 分文件**而不是覆盖同一个。
 *
 * 反面教材：以前 `sessionId.out.json` 一份，续跑直接覆盖 —— 一次瞬时的
 * `children-limit` 就能把原始结论永久冲掉，`collect` 再也取不回来。
 * 现在每次运行留一份，历史都在；`readStoredOutput` 读最大的那个 await。
 */
export function outputPath(sessionId: string, attempts = 1): string {
	if (!SAFE_SESSION_ID.test(sessionId)) {
		// 隔离文件名而不是抛：输出路径的调用方多在旁路（写 .out.json），
		// 非法 id 隔离到临时目录，既不穿越也不中断任务
		return path.join(os.tmpdir(), `pi-subagent-invalid-${Date.now()}.a${attempts}${OUTPUT_SUFFIX}`);
	}
	return path.join(RUN_DIR, `${sessionId}.a${attempts}${OUTPUT_SUFFIX}`);
}

/** 该 session 已有的所有 attempt 编号（升序）。 */
function attemptsOnDisk(sessionId: string): number[] {
	const re = new RegExp(`^${sessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.a(\\d+)${OUTPUT_SUFFIX.replace(/\./g, "\\.")}$`);
	try {
		return fs
			.readdirSync(RUN_DIR)
			.map((f) => re.exec(f))
			.filter((m): m is RegExpExecArray => !!m)
			.map((m) => Number(m[1]))
			.filter((n) => Number.isFinite(n))
			.sort((a, b) => a - b);
	} catch {
		return [];
	}
}

/**
 * 转写索引：`_index.jsonl`，一行一次终态（只在有 transcriptPath 时写）。
 *
 * 为什么要它：`transcriptPath` 只存在 `.out.json` 里，而它 24h 就 prune ——
 * 一手证据（pi 会话转写，存 toolCall 完整参数）却能活几个月。倒挂：证据长存，
 * 指针先死，之后只能全盘扫文件名。
 *
 * 读方：`scripts/transcript-index.ts`（排查手册入口，`bun run transcript <sessionId>`）。
 * 不接进 `subagent_status` —— 那是「我现在在等哪些活」，不是历史检索。
 *
 * 分片：超过 4MB 就改名成 `_index.<ts>.jsonl`，读侧 glob 兼容；
 * `_` 前缀被 `pruneRunFiles` 整类保护，不会被 24h 清掉。
 */
export const INDEX_FILE = "_index.jsonl";
const INDEX_SHARD_BYTES = 4 * 1024 * 1024;
/** 分片保留份数：与 _errors.log 同一量级；读侧 lookupTranscript/recent 都按 mtime 新者优先。 */
const INDEX_SHARD_KEEP = 3;

/** 清掉最旧的 index 分片（与 errlog 的 sweepErrLogShards 同思路；失败静默）。 */
function sweepIndexShards(mainFile: string): void {
	try {
		const dir = path.dirname(mainFile);
		const shards = fs
			.readdirSync(dir)
			.filter((f) => /^_index\.\d+\.jsonl$/.test(f))
			.map((f) => {
				const full = path.join(dir, f);
				let mtime = 0;
				try {
					mtime = fs.statSync(full).mtimeMs;
				} catch {
					/* 并发删除 */
				}
				return { full, mtime };
			})
			.filter((s) => s.mtime > 0)
			.sort((a, b) => b.mtime - a.mtime);
		for (const s of shards.slice(INDEX_SHARD_KEEP)) {
			try {
				fs.unlinkSync(s.full);
			} catch {
				/* 并发删除 / 权限 */
			}
		}
	} catch {
		/* 目录读不动：下次轮转再试 */
	}
}

export interface TranscriptIndexEntry {
	ts: string;
	sessionId: string;
	agent: string;
	cwd: string;
	transcriptPath: string;
}

function appendTranscriptIndex(rec: StoredOutput): void {
	if (!rec.transcriptPath) return;
	try {
		const file = path.join(RUN_DIR, INDEX_FILE);
		try {
			if (fs.statSync(file).size > INDEX_SHARD_BYTES) {
				fs.renameSync(file, path.join(RUN_DIR, `_index.${Date.now()}.jsonl`));
				sweepIndexShards(file);
			}
		} catch {
			/* 不存在 = 首次 */
		}
		const entry: TranscriptIndexEntry = {
			ts: new Date().toISOString(),
			sessionId: rec.sessionId,
			agent: rec.agent,
			cwd: rec.cwd,
			transcriptPath: rec.transcriptPath,
		};
		fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	} catch {
		/* 索引是旁路：写不进不影响任务，也不刷机制日志（磁盘满时这里会每任务一条） */
	}
}

/**
 * 按 sessionId 查转写路径（索引 + 分片，新的优先）。
 *
 * 返回 `exists: false` 不是错 —— 转写本体可能已被清理，调用方打印路径即可。
 */
export function lookupTranscript(sessionId: string): { entry: TranscriptIndexEntry; exists: boolean } | null {
	let files: string[];
	try {
		files = fs
			.readdirSync(RUN_DIR)
			.filter((f) => f === INDEX_FILE || /^_index\.\d+\.jsonl$/.test(f))
			// 分片名里的时间戳越大越新；主文件最新
			.sort((a, b) => {
				const na = a === INDEX_FILE ? Number.MAX_SAFE_INTEGER : Number(/(\d+)/.exec(a)?.[1] ?? 0);
				const nb = b === INDEX_FILE ? Number.MAX_SAFE_INTEGER : Number(/(\d+)/.exec(b)?.[1] ?? 0);
				return nb - na;
			});
	} catch {
		return null;
	}
	for (const f of files) {
		let lines: string[];
		try {
			lines = fs.readFileSync(path.join(RUN_DIR, f), "utf8").split("\n");
		} catch {
			continue;
		}
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i]!.trim();
			if (!line) continue;
			try {
				const e = JSON.parse(line) as TranscriptIndexEntry;
				if (e.sessionId !== sessionId) continue;
				return { entry: e, exists: fs.existsSync(e.transcriptPath) };
			} catch {
				/* 坏行跳过 */
			}
		}
	}
	return null;
}

/**
 * 把 finishedAt 从「写时取时间」改成「返回给调用方」—— P3 单一真源：
 * `currentResult.finishedAt` 与 .out.json 里那份必须同一个值，
 * 否则 `deliveryKey`（`sessionId#finishedAt`）在 collect 路径与 queueWake 路径
 * 各算一份，两次 `Date.now()` 同毫秒完全可能相等，去重键对不上 → 同一条结论
 * 推两遍。返回**归一化后的值**（rec 上没带的调用方也能拿到）。
 */
export function writeStoredOutput(rec: StoredOutput): number {
	try {
		fs.mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
		// 先写临时文件再 rename：另一个进程（collect / 别的 pi）可能正在读，
		// 直接覆盖会读到半截 JSON，被误判成「未完成」。
		// attempts 由调用方给（续跑时递增）；缺省 1
		const final = outputPath(rec.sessionId, rec.attempts ?? 1);
		const tmp = `${final}.tmp`;
		// 顺手把转写路径记上：调用方不用操心，collect 时能直接指到一手证据。
		if (!rec.transcriptPath) rec.transcriptPath = findTranscript(rec.sessionId, rec.cwd);
		// 子 agent 的会话转写含 toolCall 完整参数（write 全文），pi 本体建文件时是 0644。
		// 收在**写路径**而不是读路径：没人 collect 也要收窄，且读路径不做写副作用。
		if (rec.transcriptPath) {
			try {
				fs.chmodSync(rec.transcriptPath, 0o600);
			} catch {
				/* 不是自己的 / 已删除 / 文件系统不支持 */
			}
		}
		fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
		fs.renameSync(tmp, final);
		// 只有终态会走 writeStoredOutput（StoredOutput.status 不含 running），直接建索引。
		appendTranscriptIndex(rec);
		return rec.finishedAt;
	} catch (err) {
		// 台账是旁路，写失败不影响任务本体 —— 但必须留痕，否则 collect 永远拿不到
		logMechanismError("writeStoredOutput", err, {
			sessionId: rec.sessionId,
			agent: rec.agent,
			detail: { status: rec.status, turns: rec.turns, outputBytes: rec.output.length },
		});
	}
	// 写失败也返回 rec 自带值：调用方（currentResult.finishedAt）至少拿到一个
	// 确定的时间戳，不至于 undefined 把 deliveryKey 变成 "undefined#0"。
	return rec.finishedAt;
}

export function readStoredOutput(sessionId: string): StoredOutput | undefined {
	if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
	const candidates = attemptsOnDisk(sessionId);
	// 兼容拆分前的单文件命名（`<id>.out.json`）—— 升级后第一次读还能命中旧数据
	const paths = [
		...(candidates.length ? [outputPath(sessionId, candidates[candidates.length - 1])] : []),
		path.join(RUN_DIR, `${sessionId}${OUTPUT_SUFFIX}`),
	];
	for (const f of paths) {
		try {
			const parsed = JSON.parse(fs.readFileSync(f, "utf8")) as StoredOutput;
			if (parsed && typeof parsed.sessionId === "string") return parsed;
		} catch {
			/* 试下一个 */
		}
	}
	return undefined;
}

/**
 * 找某个会话的 pi 转写文件（`sessions/--<cwd>--/<ts>_<sessionId>.jsonl`）。
 *
 * 文件名前缀是时间戳，只能扫目录。找不到就返回 undefined —— 转写是 pi 自己的
 * 资产，可能被保留策略清掉，调用方要当成「可选证据」而不是「必然存在」。
 */
export function findTranscript(sessionId: string, cwd: string): string | undefined {
	if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return undefined;
	const root = path.join(getAgentDir(), "sessions");
	const dir = "-" + cwd.replace(/\//g, "-") + "--";
	const suffix = `_${sessionId}.jsonl`;
	try {
		const hit = fs.readdirSync(path.join(root, dir)).find((f) => f.endsWith(suffix));
		return hit ? path.join(root, dir, hit) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 会话已落盘？续跑前的硬校验。
 * pi 的 --session-id 在找不到匹配会话时会静默新建（失忆），必须自己先确认文件在。
 */
/**
 * 会话已落盘？续跑前的硬校验。
 *
 * **必须带 cwd**：pi 把会话按 cwd 分目录存（`sessions/--<cwd 把 / 换成 ->--/`）。
 * 只按 sessionId 全局搜的话，一个在 A 目录能续的 id，在 B 目录也会被判定「存在」，
 * 而 pi 那边按当前 cwd 找不到 → 静默开空会话（失忆）—— 这正是这个函数要防的事。
 *
 * 不传 cwd 时退回全局搜（兼容老调用），但新代码都应该传。
 */
export function sessionExists(sessionId: string, cwd?: string): boolean {
	if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return false;
	const root = path.join(getAgentDir(), "sessions");
	let dirs: string[];
	try {
		dirs = fs.readdirSync(root);
	} catch {
		return false;
	}
	// pi 的编码：cwd `/a/b` → 目录名 `--a-b--`
	const only = cwd ? "-" + cwd.replace(/\//g, "-") + "--" : null;
	const suffix = `_${sessionId}.jsonl`;
	for (const dir of dirs) {
		if (only && dir !== only) continue;
		let files: string[];
		try {
			files = fs.readdirSync(path.join(root, dir));
		} catch {
			continue;
		}
		if (files.some((f) => f.endsWith(suffix))) return true;
	}
	return false;
}



/**
 * 给「还没 spawn 就失败」的路径写一行台账。
 *
 * 这三处（unknown-agent / cwd-missing / children-limit）原来只写 `.out.json`，
 * `subagent_status` 里根本没有这次失败 —— 用户看到的是「派了但什么都没发生」。
 * 用 persistRun 而不是 syncRun：这些路径在 currentResult 建起来之前就 return 了。
 */
export function persistEarlyFailure(i: {
	sessionId: string;
	agent: string;
	task: string;
	cwd: string;
	stopReason: string;
	summary?: string;
	/**
	 * 派它的会话。**必须传** —— 漏了它在 `subagent_status` 里就永远看不见
	 * （`filterRunsForSession` 拿 `undefined === parentId` 恒不等），而这三处正是
	 * 「角色名拼错 / 路径写错」的主力场景：用户会以为派活成功了。
	 */
	parentSessionId?: string;
	/**
	 * 第几次尝试。**续跑时早退必须传对** —— 写死 1 会把上一轮的
	 * `<sessionId>.a1.out.json` 覆盖掉，第一轮的输出从此查不到。
	 */
	attempts?: number;
	/**
	 * 早退也要带上三种「派活时声明了什么」—— 三条早退路径（角色名错 / cwd 错 /
	 * 槽位满）都会写台账，缺这三格就等于「一条声明了 45 分钟的只读派活，
	 * 在 status 里看起来既没预算也不只读」。
	 */
	readOnly?: boolean;
	timeoutMs?: number;
	model?: string;
	/** 本来会用的档位与来源 —— 早退也要能回答「这条配置到底算出了什么」。 */
	thinkingLevel?: string;
	thinkingSource?: string;
	tier?: string;
	roleModelsMode?: string;
	/** 批次号：与台账、feed 同源，早退也要记。 */
	batchId?: string;
}): void {
	const now = Date.now();
	persistRun({
		sessionId: i.sessionId,
		parentSessionId: i.parentSessionId,
		agent: i.agent,
		task: i.task,
		cwd: i.cwd,
		status: "failed",
		stopReason: i.stopReason,
		turns: 0,
		toolCalls: 0,
		startedAt: now,
		updatedAt: now,
		summary: i.summary,
		attempts: i.attempts ?? 1,
		failures: 1,
		readOnly: i.readOnly,
		timeoutMs: i.timeoutMs,
		model: i.model,
		thinkingLevel: i.thinkingLevel,
		thinkingSource: i.thinkingSource,
		tier: i.tier,
		roleModelsMode: i.roleModelsMode,
		batchId: i.batchId,
	});
}

/**
 * 重复派活提示：同一 cwd、同一角色、同一件事派过两遍以上时，把事实摆给主 agent。
 *
 * 为什么要它：实测 6 个 run 是「2 个评审角色 × 3 轮，task 近乎逐字复刻」，
 * 每轮结论完全同向 —— 多次派活没产生新信息，却让「交叉验证过了」看起来成立。
 * 台账本来就是全局 24h 历史，判据是纯函数，不需要新增存储。
 *
 * 只提示、不拒绝：抗重复核是正当用法，硬闸会逼出绕过。
 */
export const DUPLICATE_WINDOW_MS = 6 * 60 * 60_000;
/** 前缀相等就算同一件事的长度。手写 prompt 重复时，开头几乎总是逐字相同的。 */
const DUP_PREFIX_CHARS = 120;
/**
 * 短文本不走 3-gram：归一后不足这个长度时，模板句占大头，会把「审 A.swift」
 * 与「审 B.swift」判成同一件事（实测那种对归一后 32 字、相似度 0.82），
 * 而一个 reviewer 连着审三个文件是正常节奏 —— 那种噪音会让提示被学会无视。
 */
const DUP_SHORT_TEXT = 40;
/** 前缀不同时退回 3-gram 相似度（「同一件事换了措辞」与「同角色不同任务」的分界）。 */
const DUP_SIMILARITY_FLOOR = 0.55;
/** 比对只看前这么多字（归一动后）。3-gram 不需要全文，而 task 没有长度上限。 */
const DUP_COMPARE_CHARS = 4096;

function normalizeTaskText(s: string): string {
	return s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function trigramJaccard(a: string, b: string): number {
	const grams = (s: string): Set<string> => {
		const set = new Set<string>();
		for (let i = 0; i + 3 <= s.length; i++) set.add(s.slice(i, i + 3));
		return set;
	};
	const A = grams(a);
	const B = grams(b);
	if (A.size === 0 || B.size === 0) return 0;
	let shared = 0;
	for (const g of A) if (B.has(g)) shared++;
	return shared / (A.size + B.size - shared);
}

export function tasksLookSame(a: string, b: string): boolean {
	// 台账是外部可写的 JSON：一条 `task` 不是字符串的记录就能让这里抛 TypeError，
	// 一路冒到派活入口→**整个进程所有派活全挂**。同 `readRuns` 的防御口径。
	if (typeof a !== "string" || typeof b !== "string") return false;
	// **两侧先过同一个脱敏**：盘上 task 已脱敏、查询侧传的是原文 ——
	// 不对称的话，含密钥的任务恰恰永远漏报重复提示。
	a = redactForDisk(a).text;
	b = redactForDisk(b).text;
	// 3-gram 靠前几千字就够分野，而 task 本身无长度上限：不封顶的话一次 100KB 的派活
	// 会把两段全文都展开成集合（每次派活扫一遍台账 × 全文本 = 数百 ms）。
	const x = normalizeTaskText(a).slice(0, DUP_COMPARE_CHARS);
	const y = normalizeTaskText(b).slice(0, DUP_COMPARE_CHARS);
	if (!x || !y) return false;
	if (x.slice(0, DUP_PREFIX_CHARS) === y.slice(0, DUP_PREFIX_CHARS)) return true;
	if (Math.min(x.length, y.length) < DUP_SHORT_TEXT) return false;
	return trigramJaccard(x, y) >= DUP_SIMILARITY_FLOOR;
}

export function recentDuplicateHint(
	runs: RunRecord[],
	i: { cwd: string; agent: string; task: string; now?: number; windowMs?: number; minHits?: number },
): string | null {
	const now = i.now ?? Date.now();
	const windowMs = i.windowMs ?? DUPLICATE_WINDOW_MS;
	// 两侧都取短名再比：台账 `agent` 记规范 key（team/name），而调用方（duplicateNote /
	// parallel / chain）传的是参数裸名 —— 直接相等会让裸名调用方永不命中。短名化与
	// 旧行为语义一致：跨团队同名角色本来就没区分。
	const short = (n: string) => (n.includes("/") ? n.slice(n.lastIndexOf("/") + 1) : n);
	const want = short(i.agent);
	const hits = runs
		.filter(
			(r) =>
				r.status === "done" &&
				r.agent && short(r.agent) === want &&
				// 台账里的 cwd 是 spawn 前 realpath 过的，调用方也要传归一路径。
				r.cwd === i.cwd &&
				r.updatedAt >= now - windowMs &&
				tasksLookSame(r.task, i.task),
		)
		.sort((a, b) => b.updatedAt - a.updatedAt);
	// 刀 0c：默认 1 —— 第二次派同类任务就提示。用户对「重复派出导致 3 个变 4 个进程」
	// 的现场正是 hits=1；原来的 2 让它永远沉默。盲审 / 盲比例外走文案，不走沉默。
	if (hits.length < (i.minHits ?? 1)) return null;
	// summary 也是外部可写的 JSON：非字符串会让 `.replace` 抛 TypeError，冒到派活入口，
	// 一条坏记录就能让整个进程派不了活（与 `tasksLookSame` 的守卫同一个理由）。
	const rawHead = hits[0]!.summary;
	const head = typeof rawHead === "string" ? rawHead.replace(/\s+/g, " ").trim().slice(0, 60) : "";
	const inHours = Math.round(windowMs / 3_600_000);
	return [
		`注意：此 cwd 下「${i.agent}」近 ${inHours} 小时已派过 ${hits.length} 次同类任务` +
			(head ? `，最近一次结论开头是「${head}…」` : "") +
			"。",
		// 不赌「重复 = 浪费」：盲比 / 盲审这类任务多跑一次正是为了要独立样本。
		// 提示只负责把事实摆出来，给建议的那句话必须留出这两个例外。
		// **「改完再复核」必须列出来**：它是正当用法，而默认值改成 1 后第二次派活
		// 必然命中（DUP_PREFIX_CHARS=120 前缀相同就判 same，日常派活开头几乎逐字相同）。
		// 不给这个出口，模型会被引向「每次都改写 task 开头」。
		"以下情况直接忽略这条：有意重跑取独立样本（盲审 / 盲比）、改完再复核、续跑被中断的任务。",
		"其余情况请在 task 里写明与上次的差异。",
	].join("\n");
}
