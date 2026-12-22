/**
 * 机制层错误日志。与台账分开：台账记「任务跑成什么样」，这里记「扩展自己哪坏了」。
 *
 * 独立成文件是为了解掉一条假依赖：`notify.ts` 只是想把「播报发不出去」留个痕，
 * 却为这一个函数把整个台账层（fs / getAgentDir / prune / 保留期）拖了进来。
 * 错误上报是硬依赖，但应该依赖最轻的那一层。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** 日志落在台账目录旁边，复用同一个 agent 根。 */
/**
 * 日志目录。**故意做成函数而不是模块级常量** —— `getAgentDir()` 会跟着
 * `PI_CODING_AGENT_DIR`、测试里的 mock 变；常量会在模块加载那一刻就钉死，
 * 之后怎么改都写到旧路径去（这个 bug 就是被单测抓出来的：单跑绿、全量跑红，
 * 因为先 import 的那个文件把路径定在了它的临时目录）。
 */
const errLogDir = (): string => path.join(getAgentDir(), "subagent-runs");
export const ERR_LOG_DIR = errLogDir;

export interface MechanismContext {
	sessionId?: string;
	agent?: string;
	/** 任务原文截断 —— 多半日志光有 agent 名也复现不出来 */
	task?: string;
	/** 触发位置的补充字段：spawn 的 argv、通知的通道、台账的状态等 */
	detail?: Record<string, unknown>;
}



/**
 * 机制层错误的落盘。**只记「扩展自己出错」** —— 子 agent 跑失败是业务结果，
 * 走台账；这里记的是 spawn 起不来、台账写不进、播报送不出这类「机制哑掉」的情况。
 *
 * 没有它的时候，`pi -p` 里 stderr 没人收，出事只剩台账上的一个 status，
 * 中间的机制错误全看不见。
 */
/** 主日志路径。同样做成函数，理由见 `errLogDir`。 */
export const errLogPath = (): string => path.join(errLogDir(), "_errors.log");

/**
 * tmpdir 兜底副本（C6）。做成函数与 errLogDir 同理：测试要能把它指到自己的 tmp
 * 子目录，否则测「兜底也轮转」会污染真实 /tmp 的共享文件。
 */
const fallbackLogFile = (): string => path.join(os.tmpdir(), "pi-subagent-errors.log");
let fallbackOverride: string | null = null;
/** 测试用：把兜底落点指到自己的 tmp。传 null 还原。 */
export function setFallbackLogFileForTest(p: string | null): void {
	fallbackOverride = p;
}
const fallbackLogPath = (): string => fallbackOverride ?? fallbackLogFile();



/** 1 MB 后轮转到 `<name>.<ts>-<pid>`。机制错误是低频事件，但一次刷屏能冲掉历史 —— 留 3 代（见 ERR_LOG_KEEP）。 */
export const ERR_LOG_MAX_BYTES = 1024 * 1024;
/** 轮转保留几代。三代 × 1MB 是排查期能接受的量。 */
export const ERR_LOG_KEEP = 3;



/** 本地时间（+08:00）。不用 toISOString —— 那是 UTC，日志里会差八小时。 */
export function localStamp(ms = Date.now()): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	const off = -d.getTimezoneOffset();
	const sign = off >= 0 ? "+" : "-";
	const oh = p(Math.floor(Math.abs(off) / 60));
	const om = p(Math.abs(off) % 60);
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${oh}:${om}`;
}



/**
 * 清掉超过 KEEP 份的最旧分片（`<name>.<ts>-<pid>` 与旧式 `<name>.<n>` 都算）。
 * 轮转后才调，失败静默 —— 分片清理失败只会多占磁盘，不能影响日志写入。
 */
function sweepErrLogShards(target: string): void {
	try {
		const dir = path.dirname(target);
		const base = path.basename(target);
		const shards = fs
			.readdirSync(dir)
			.filter((f) => f.startsWith(`${base}.`))
			// 旧式 `.1/.2/.3` 与新式 `.ts-pid` 一起按修改时间排（新式名里有时间戳，但不能
			// 依赖字符串排序：旧式名会排在中间）。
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
		for (const s of shards.slice(ERR_LOG_KEEP)) {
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

/**
 * 同键折叠：同一个 `stage + message` 一分钟内只写一条，其余只累加计数。
 *
 * 为什么必须有：`_errors.log` 是 1MB × 3 代的环形缓冲。按 1 条/秒刷屏，
 * 9 分钟开始轮转、**35 分钟后故障起点被冲到 `.3` 之外永久消失** —— 而排查时
 * 最需要的恰恰是「第一次是什么时候开始的」。扩大轮转救不了 onset，只有折叠能救。
 *
 * 进程内状态，不落盘：多个 pi 进程各自折叠自己的，互不干扰（appendFileSync
 * 有 O_APPEND 保证，单条 < 4KB 不会被撕开）。
 */
const FOLD_WINDOW_MS = 60_000;
/** 键上限。超了整表清空 —— 退化成「不折叠」，比无界增长好。 */
const FOLD_MAX_KEYS = 500;
const foldState = new Map<string, { lastAt: number; suppressed: number }>();

/**
 * 进程内最近的机制错误。给「同批返回里带一行」用 —— `_errors.log` 落盘了但
 * 没人会主动去 tail，所以派活结束时顺手把本次的错报回去。
 *
 * 只留内存、不留盘：进程退出即消失，长期证据仍在 `_errors.log`。
 */
export interface RecentError {
	at: string;
	stage: string;
	sessionId?: string;
	message: string;
}

/**
 * 只报这些 stage —— 判据是**「这条错误能归属到某一个会话」**。
 *
 * 白名单里每一条的调用点都必然带 `sessionId`，所以并发批次里不会挂错宿主。
 * 反过来，批次级/全局级的错误（并发池本身炸了、队列唤醒失败、播报发不出去、
 * 台账读不出来）**故意不在白名单**：它们不属于任何一个任务的失败原因，挂到
 * 随便哪个 result 上都是误导。它们照样落盘，只是不进返回文本。
 */
export const SURFACED_STAGES = new Set([
	"spawn",
	"child-startup",
	"model-race-retry",
	"persistRun",
	"writeStoredOutput",
	// 卡死监视器挂掉 = 卡死再也检不出来；拿不到父会话 id = 这条台账永久隐形。
	// 两条都是「机制本身坏了」而不是「这次任务失败」，必须能被 surface 出来。
	//
	// **`prune-run` 故意不在这里**：它没有 sessionId（清理是全局操作），而无归属条目
	// 是「谁先领归谁」—— 于是每批第一个来取错误的会话都会捞到一条与它无关的清理失败，
	// 而 `pruneRunFiles()` 每次 subagent 调用都跑。它只落盘，供运维翻。
	"stuck-watch",
	"run-owner",
	// 配置面（B2）：**能归到本次派活**，所以进白名单。发现期（`discoverAgents`）只攒不报，
	// 那会儿没有 sessionId，挂上去会「谁先领归谁」—— 与 `roleTools-empty` 同构。
	"model-invalid",
	"roleModels-invalid",
	"roleModels-conflict",
	"roleModels-unknown-key",
	"modelBaseline-invalid",
	// 角色配了 tier、模型却既不在 baseline 也查不到 —— 一定是配置漏了或模型名写错。
	"model-unknown",
	// 传进来的档位不在七档内（工具 schema 挡得住参数，挡不住内部调用与台账回放）。
	"thinking-invalid",
	// 角色声明要视觉、模型却是纯文本 —— 派活照跑（pi 会把图换成占位文本），
	// 但不说的话用户只会看到「它说看不到图」，查不到是配置错。
	"model-no-vision",
	// `requires` 写了不认识的值：忽略是行为，但要让用户知道那条声明没生效。
	"requires-invalid",
]);

/**
 * **只落盘、不进返回文本**的 stage。白名单（`SURFACED_STAGES`）之外的全部必须登记在这里 ——
 * `tests/logging.test.ts` 会扫源码：出现未登记的 stage 就红。没有这道闸时，
 * 「加了日志忘了登记」只会表现为「怎么还是看不到」，而且没有任何信号。
 */
export const DISK_ONLY_STAGES = new Set([
	// **`internal` 必须落这里，不能进白名单**：它走的是「execute 直接 reject」那条路，
	// 根本不产生结果对象 —— `takeMechanismErrors(sessionId)` 只有一个调用点
	// （`notify.ts` 的机制注记，拿得到 result 才调），没人会来领它。进了
	// `SURFACED_STAGES` 就变成「surface 但无人领」→ 永不出队、长住 50 条环形缓冲，
	// 溢出时把真信号挤成 `droppedCount`。与 `prune-run` 同一个坑。
	"internal",
	// stderr 通道的首次收据（2026-12-11）：只在诊断「通道断了 vs 本来没数据」时用，
	// 与任务成败无关 —— 挂进白名单就是给每个会话发一条无意义注记。
	"child-stderr-first",
	"board-ensure", "board-read", "cwd-missing", "feed-append", "feed-read", "healRunPerms",
	"mapWithConcurrencyLimit", "notify-channel", "notify-stuck", "notify-stuck-entry", "notify-terminal", "parity-sentinel", "overflow-counter",
	"playSound", "preempt-persist-run", "preempt-poll", "preempt-race-loser", "prune-run", "queueWake",
	"crash-discovery", "readRuns", "runListener", "scope-gate", "shortcut-kill", "shortcut-kill-pid", "shortcut-kill-read", "stdout-parse", "steer-write", "ui-notify",
	// 取消（cancelled）：写终态失败/读台账失败/发信号失败，都是只落盘诊断
	"markRunCancelled", "cancel-read", "cancel-kill",
	// 派活预检：经 `noteGateReject` 的 `stage` 参数**变量透传**，下面那道扫描闸（只认字面量）
	// 结构性看不见它 —— 新增同类透传 stage 时必须手动登记，否则闸被绕过且无信号。
	"dispatch-precheck",
	// taskFile 展开拒绝（`execute` 入口、任何登记之前）。同属 `noteGateReject` 的透传 stage。
	"task-file",
	// background 自己的三处入口拒绝（无 UI / 模式不唯一 / 超并发上限）。
	// 它们一个成员都不会派出去，与 task-file 同族：统一走 `noteGateReject` 才能事后 grep。
	"background-no-ui", "background-mode", "background-too-many",
	// 配置面里「合法但不精确」或「每批必刷」的那些：
	"roleTools-empty", "roleModels-empty", "roleModels-model-only", "modelBaseline-missing", "roleModels-switch-off", "roleModels-mode",
	"thinking-ctx-overridden", "thinking-default-unresolved", "thinking-none", "thinking-resume-sticky",
	"thinking-resume-invalid", "thinking-clamped-range",
]);

/** 已登记的全部 stage（白名单 ∪ 只落盘）。新增 stage 必须落进其中之一。 */
export const KNOWN_STAGES = new Set([...SURFACED_STAGES, ...DISK_ONLY_STAGES]);

const RECENT_MAX = 50;
const recentErrors: RecentError[] = [];
/**
 * 缓冲溢出丢弃的条数（C2）：`recentErrors` 满 50 静默 splice 最老条目，
 * 否则「有 3 条 spawn 失败」被静默截成 2 条，主 agent 不知道少了一条。
 * 取走即清零（与 takeMechanismErrors 同一节奏）。
 */
let droppedCount = 0;

/** 取走「已丢弃 N 条」计数（同时清零）。 */
export function takeDroppedCount(): number {
	const n = droppedCount;
	droppedCount = 0;
	return n;
}

/**
 * 只看不取。给「播报先于返回文本」这条路径用：`maybeNotify` 在拼结果之前跑，
 * 若它也 `take`，返回文本里的机制注记**永远是空的** —— 证据被通知抢走，
 * 而通知是 fire-and-forget、发不出去还没人知道。
 *
 * 语义与 `takeMechanismErrors` 的「谁先领归谁」一致，只是不动队列。
 */
export function peekMechanismErrors(sessionId?: string): RecentError[] {
	const hit: RecentError[] = [];
	for (let i = recentErrors.length - 1; i >= 0; i--) {
		const e = recentErrors[i]!;
		if (!SURFACED_STAGES.has(e.stage)) continue;
		if (!sessionId || !e.sessionId || e.sessionId === sessionId) hit.unshift(e);
	}
	return hit;
}

/**
 * 取走某个会话（或不限）的可上报机制错误 —— **取走即清空**，同一批不会报两次。
 *
 * 是副作用，调用方在意纯函数性的话要自己复制。
 */
export function takeMechanismErrors(sessionId?: string): RecentError[] {
	if (recentErrors.length === 0) return [];
	const hit: RecentError[] = [];
	for (let i = recentErrors.length - 1; i >= 0; i--) {
		const e = recentErrors[i]!;
		// 白名单外的必须**同样出队** —— 只 continue 不 splice 的话，
		// stdout-parse / notify-* 这些刷屏条目会永久占着 50 条环形缓冲，
		// 把真正要报的 spawn / child-startup 从队首挤出去。
		const surfaced = SURFACED_STAGES.has(e.stage);
		// 有归属的查询只领自己的；无归属（e.sessionId 空）的谁都可能领 —— 取走即清空，
		// 所以不会重复，只会挂到第一个来领的 result 上。
		const mine = !sessionId || !e.sessionId || e.sessionId === sessionId;
		if (!surfaced) {
			// 噪音：无条件出队，否则永久占着 50 条缓冲把真信号挤出去
			recentErrors.splice(i, 1);
		} else if (mine) {
			hit.unshift(e);
			recentErrors.splice(i, 1);
		}
		// 别人的：留着，等它自己的 result 来领
	}
	return hit;
}

/** 测试用：清空折叠状态，避免用例之间互相影响。 */
export function resetFoldState(): void {
	foldState.clear();
}

/** 测试用：清空上报缓冲。 */
export function resetRecentErrors(): void {
	recentErrors.length = 0;
	droppedCount = 0;
}

/**
 * 把折叠表里尚未落盘的 suppressed 计数冲掉（C1）。
 *
 * 折叠窗口内重复只计数不写盘；进程退出时最后一批计数就丢了 ——
 * onset 保住了、刷屏规模没保住。`session_shutdown` 调一次，代价极小。
 * 这里直接 append 一行汇总（不重走 logMechanismError：那会把自己再折一遍）。
 */
export function flushFoldState(): void {
	if (foldState.size === 0) return;
	const pending: { stage: string; message: string; folded: number }[] = [];
	for (const [key, v] of foldState) {
		if (v.suppressed > 0) {
			const [stage = "", message = ""] = key.split("\u0000");
			pending.push({ stage, message, folded: v.suppressed });
		}
	}
	foldState.clear();
	if (pending.length === 0) return;
	const now = localStamp();
	// 折叠 key 存的是原始 message —— flush 落盘前必须再过一次脱敏，
	// 否则「同类错误反复出现」（最常带敏感内容的场景）反而漏明文。
	const lines = pending.map((p) =>
		JSON.stringify({ at: now, stage: p.stage, message: redactForDisk(p.message).text, folded: p.folded, flushed: true }) + "\n",
	);
	for (const target of [errLogPath(), fallbackLogPath()]) {
		try {
			fs.appendFileSync(target, lines.join(""), { mode: 0o600 });
			return;
		} catch {
			/* 试下一个落点 */
		}
	}
}

export function logMechanismError(stage: string, err: unknown, ctx?: MechanismContext): void {
	const rawMessage = err instanceof Error ? err.message : String(err);
	const key = `${stage}\u0000${rawMessage}`;
	const now = Date.now();
	// 先入上报缓冲，再判折叠 —— 折叠只压**落盘**，不能压**上报**。
	// 否则并发批次里 4 个任务同撞一个错时，只有第一个会话能拿到 mechanismNote，
	// 另外三个照样「失败了不知道为什么」，而这批代码的卖点正是这个。
	recentErrors.push({ at: localStamp(), stage, sessionId: ctx?.sessionId, message: rawMessage });
	if (recentErrors.length > RECENT_MAX) {
		droppedCount += recentErrors.length - RECENT_MAX;
		recentErrors.splice(0, recentErrors.length - RECENT_MAX);
	}

	const prev = foldState.get(key);
	if (prev && now - prev.lastAt < FOLD_WINDOW_MS) {
		prev.suppressed++;
		return; // 窗口内重复：只计数，不写盘
	}
	const folded = prev?.suppressed ?? 0;
	if (foldState.size >= FOLD_MAX_KEYS) {
		// 删最老的一半，不是 clear 全表 —— 后者会让 500 个窗口同时失效，
		// 比注释说的「退化成不折叠」激进得多。
		let drop = Math.floor(FOLD_MAX_KEYS / 2);
		for (const k of foldState.keys()) {
			if (drop-- <= 0) break;
			foldState.delete(k);
		}
	}
	foldState.set(key, { lastAt: now, suppressed: 0 });

	const rec = {
		at: localStamp(),
		stage,
		sessionId: ctx?.sessionId,
		agent: ctx?.agent,
		procCwd: process.cwd(),
		// 先脱敏再截断：截断在前的话密钥落在头 240 字照样落盘
		task: ctx?.task ? redactForDisk(ctx.task.replace(/\s+/g, " ")).text.slice(0, 240) : undefined,
		detail: ctx?.detail ? redactDetail(ctx.detail) : undefined,
		message: redactForDisk(rawMessage).text,
		/** 折叠了 N 次同类错误（0 = 没有重复）。看这个数才知道刷屏规模。 */
		folded: folded || undefined,
		code: (err as NodeJS.ErrnoException | undefined)?.code,
		// stack 头三行含原始 message（Error 构造串）—— 同样要脱敏，否则 message 干净了、stack 里还是明文
		stack: err instanceof Error ? redactForDisk(err.stack?.split("\n").slice(0, 3).join(" | ") ?? "").text : undefined,
	};
	const line = JSON.stringify(rec) + "\n";

	// 轮转：失败不致命，但要留痕到 stderr，别静默变成无上限增长。
	//
	// **多进程安全**：原实现用固定 `.1/.2/.3` —— A 进程刚把 1MB 转成 `.1`，B 拿着
	// 轮转前的 stat 再转一次，就会把自己那份新空文件 rename 成 `.1`，覆盖掉 A 刚
	// 转出的一整代证据。改成 `<path>.<ts>-<pid>`，每代唯一；读侧按 glob 兼容
	// （`.1` 固定名也能读，兼容旧数据）。同时顺手把超过 KEEP 份的最旧分片清掉。
	// 主日志与 tmpdir 兜底副本**同轮转**（C6）：兜底副本原本永续增长无上限。
	try {
		const target = errLogPath();
		if (fs.statSync(target).size > ERR_LOG_MAX_BYTES) {
			const rotated = `${target}.${Date.now()}-${process.pid}`;
			fs.renameSync(target, rotated);
			sweepErrLogShards(target);
		}
	} catch (err) {
		// 注释承诺「留痕到 stderr」——原实现 `catch {}` 与此相反，轮转失败会静默变成无上限增长。
		// 只报非 ENOENT（首次写入时文件不存在是正常路径）。
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
			try {
				process.stderr.write(`[subagent] _errors.log 轮转失败: ${(err as Error)?.message ?? err}\n`);
			} catch {
				/* stderr 也没了 */
			}
		}
	}

	// 目录可能不存在：首次运行、或者用户手删了 subagent-runs/。不建的话
	// appendFileSync 直接 ENOENT 被 catch 吞掉 —— 机制错误静默全丢，
	// 而那正是「最需要它的时候」。这也是 healRunDirPerms 自愈的前提。
	try {
		fs.mkdirSync(errLogDir(), { recursive: true, mode: 0o700 });
	} catch {
		/* 建不出来就走下面的 tmpdir 兜底 */
	}

	// 主日志所在目录，正是那两个高频接入点（persistRun / writeStoredOutput）失败的原因。
	// 把证据也放同一个篮子里等于「最需要它的时候必然哑」，所以退一份到 tmpdir。
	// `errLogPath()` 内部会调 `getAgentDir()`：写在数组字面量里时，它一抛就直接冒出这个
	// 「永不 throw」的函数。先单独求值并接住，再跟 tmpdir 兜底一起轮询。
	const targets: string[] = [];
	try {
		targets.push(errLogPath());
	} catch {
		/* getAgentDir 抛了就只留 tmpdir 落点 */
	}
	targets.push(fallbackLogPath());
	for (const target of targets) {
		try {
			// 同 uid 可以预置软链把日志引到任意可写文件，先挡住
			try {
				if (fs.lstatSync(target).isSymbolicLink()) continue;
			} catch {
				/* 不存在 = 正常 */
			}
			fs.mkdirSync(path.dirname(target), { recursive: true });
			// tmpdir 兜底副本同轮转（C6）：它原本永续增长，而主日志目录不可写时
			// 它才是唯一证据。失败静默 —— 主日志那处已经报过 stderr。
			try {
				if (fs.statSync(target).size > ERR_LOG_MAX_BYTES) {
					fs.renameSync(target, `${target}.${Date.now()}-${process.pid}`);
					sweepErrLogShards(target);
				}
			} catch {
				/* 不存在 = 首次写入 */
			}
			fs.appendFileSync(target, line, { mode: 0o600 });
			return;
		} catch {
			/* 试下一个落点 */
		}
	}
	// 两处都写不进：至少让 stderr 有痕迹（pi -p 下父进程收 stderr）
	try {
		process.stderr.write(`[subagent] ${stage} 机制错误未能落盘: ${rec.message}\n`);
	} catch {
		/* 连 stderr 都没了 */
	}
}

/** detail 的一层脱敏：字符串值过 redactForDisk，数组逐项，其余原样。 */
function redactDetail(detail: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(detail)) {
		if (typeof v === "string") out[k] = redactForDisk(v).text;
		else if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === "string" ? redactForDisk(x).text : x));
		else out[k] = v;
	}
	return out;
}

/**
 * 落盘前的敏感信息脱敏（与 `redactForContext` 分开：那个连路径一起抹，因为进的是
 * 父上下文；这里路径要留着，排查靠它定位）。
 *
 * 返回命中数：调用方据此在记录里标「原文被改过」，读者才分得清「任务原文就长这样」
 * 和「这里被替换过」。宁可误杀 —— 落盘之后没有「以后能补救」，误杀只损失可读性。
 *
 * 为什么不复用 `redactForContext`：它把 `/Users/...` 抹成 `<path>`，而台账的 cwd/task
 * 里带路径正是排查最需要的；两处需求相反，混用必伤一边。
 */
export function redactForDisk(text: string): { text: string; count: number } {
	let count = 0;
	const out = text
		// 各家 token 前缀（与 redactForContext 同一套，另加 Bearer / Basic）
		.replace(
			/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|xox[bp]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9._-]{16,})\b/g,
			() => {
				count++;
				return "<redacted>";
			},
		)
		.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{12,}/gi, () => {
			count++;
			return "<redacted>";
		})
		// URL query token：token 在 URL 编码里常含 %，32+ 规则不命中；短 token 也不够 32 位
		.replace(/[?&](?:token|key|api[_-]?key|access[_-]?token|secret|sig)=[^&\s'"]+/gi, () => {
			count++;
			return "<redacted>";
		})
		// 32+ 的纯字母数字串：密钥/哈希/一次性码的通用形状。中文正文不会出现。
		.replace(/\b[A-Za-z0-9_-]{32,}\b/g, () => {
			count++;
			return "<redacted>";
		});
	return { text: out, count };
}

/**
 * 机制错误文本进主 agent 上下文前先脱敏。
 *
 * `stderr` 是运行时/扩展产生的，不经过子 agent 的模型 —— 它进父上下文是一条
 * 绕过子 agent 的注入通道，而且主会话 jsonl 的权限与留存都比 `_errors.log` 宽
 * （0644 / 无保留期 vs 0600 / 24h）。盘上是证据，上下文里只要结论。
 */
export function redactForContext(text: string): string {
	return text
		.replace(/\/(?:Users|home|var|tmp|opt|private)\/[^\s"',;)]+/g, "<path>")
		.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|xox[bp]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9._-]{16,})\b/g, "<redacted>");
}
