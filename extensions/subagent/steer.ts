/**
 * 主 agent → 子 agent 的中途指令通道（`_steer/`）。
 *
 * 目录布局 —— **只有这一套**：
 *
 *   <root>/_steer/<runId>/<sessionId>/0001.md    指令正文（父写，一次 write）
 *   <root>/_steer/<runId>/<sessionId>/0001.ack   消费回执（子写，rename 而来）
 *
 * 三条设计约束（都是踩过或审过的，别改）：
 *
 * 1. **一 session 一目录**，不按 slot、不共享广播文件。父给 N 个目标各写一份，
 *    物理隔离 —— `renameSync` 消费天然成立，不需要「每个子进程自己记水位」。
 * 2. **seq 用 `wx` 独占创建**，不用 `max(seq)+1`。同一个父在一条 assistant 消息里
 *    并行调多个 `subagent_tell` 是常态，两条会同时扫到 max=N 再同时写 N，
 *    而 tmp+rename 会**静默覆盖**。
 * 3. **消费就是改名**（`<seq>.md` → `<seq>.ack`），不写 `.consumed` 标记。
 *    标记有窗口：读完、标记之前的指令会被下一轮 `readdir` 再读一遍。
 *
 * 与 `board.ts` 的关系：同一套目录模式，方向相反。
 * 黑板是「成员 → 全员，收工时读」，`_steer` 是「父 → 成员，每轮读」。
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const STEER_DIRNAME = "_steer";

/**
 * 读 `.md` 用的 open flag。
 *
 * `O_NOFOLLOW` 挡软链（ELOOP）、`O_NONBLOCK` 挡 FIFO —— **后者不是可选的**：
 * `lstat` 与 `open` 之间目标可以被换成 FIFO，而 `openSync(O_RDONLY)` 命中 FIFO
 * 会等写端出现（实测永久阻塞）。只加 `O_NOFOLLOW` 照样挂死。
 *
 * 导出是为了让测试验「实现用的就是这组」，而不是自己再拼一个同款 flag 组合
 * —— 那种测试删掉实现里的 O_NONBLOCK 也不会红。
 */
export const STEER_OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/** 单条指令的字符上限。超了**拒绝**，不截断 —— 截半句话比拒绝更坏。 */
export const STEER_TEXT_MAX = 300;

/** 同一个子 agent 最多被注入几次。防「父一直发 → 子每个 turn_end 都 continue」。 */
const DEFAULT_MAX_STEER_TURNS = 8;

/**
 * 注入预算。**按调用点读 env**，不在模块级捕获 ——
 * 模块级捕获后要改配置就得重启进程，而「回滚第一层 ≤1 分钟止血」
 * （文档 §11.4）正是靠这些开关在不重启的情况下生效。
 */
export function maxSteerTurns(): number {
	const n = Number(process.env.PI_SUBAGENT_MAX_STEER_TURNS);
	return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_STEER_TURNS;
}

/**
 * 段 B 总开关。`=0` 关通道：`subagent_tell` 直接返回关闭错误，子进程 handler 早退。
 *
 * **判据写 `!== "0"` 而不是 `Boolean()`** —— `Boolean("0")` 是 true，
 * 会把「关」读成「开」，这也是本仓 `PI_SUBAGENT_PREEMPT` 的同款坑。
 */
export const steerEnabled = (): boolean => process.env.PI_SUBAGENT_STEER !== "0";

/** 一次最多发给多少个目标。`sessionIds` 是模型可控的，上万条会把 tool result 撑爆。 */
export const MAX_TELL_TARGETS = 64;

/** 回执里最多列几个 id，其余折叠成「另有 N 个」。 */
const REPORT_LIST_MAX = 10;

const SEQ_WIDTH = 4;
const seqName = (n: number) => `${String(n).padStart(SEQ_WIDTH, "0")}.md`;
const ackName = (n: number) => `${String(n).padStart(SEQ_WIDTH, "0")}.ack`;

export const steerRoot = (root: string) => path.join(root, STEER_DIRNAME);

/**
 * 目录名只允许 `[A-Za-z0-9._-]`，且不能是 `.` / `..`。
 *
 * `sessionId` 来自模型可控的 `subagent_tell({ sessionIds })`。不挡的话
 * `"../../../../tmp/evil"` 会 resolve 到仓库外，而 `writeSteer` 下一句就是
 * `mkdirSync(recursive)` + `writeFileSync` —— 等于给模型一个任意写文件的入口。
 * 实测过：`steerDir("/tmp/x","run1","../../../../etc")` → `/etc`。
 */
const SAFE_SEG = /^[A-Za-z0-9._-]+$/;
function seg(name: string, what: string): string {
	if (!SAFE_SEG.test(name) || name === "." || name === "..")
		throw new Error(`非法的 ${what}：${JSON.stringify(name)}（只允许字母数字 . _ -）`);
	return name;
}

export const steerDir = (root: string, runId: string, sessionId: string) =>
	path.join(steerRoot(root), seg(runId, "runId"), seg(sessionId, "sessionId"));

/**
 * 写一条指令。返回分配到的 seq。
 *
 * `wx` 表达「独占创建」，`tmp+rename` 表达不了 —— 两者必须分开：
 * 这里用 `wx` 直接落最终文件名，不用临时文件（内容是单次 write，全文 ≤300 字，
 * 远低于任何会撕裂的量级）。
 */
/**
 * 目录必须是真目录。`mkdirSync(recursive)` 会**跟随软链** —— 子 agent 从
 * `PI_SUBAGENT_STEER_DIR` 就能算出 RUN_DIR，一句
 * `rm -rf _steer && ln -s ~/Library/LaunchAgents _steer` 之后，父进程下一次
 * `subagent_tell` 就会在任意位置 mkdir + 写文件。`ensureBoard` 对 `_board`
 * 有同一道闸，这里照抄。
 */
function assertRealDir(dir: string, label: string): boolean {
	try {
		const st = fs.lstatSync(dir);
		if (st.isSymbolicLink() || !st.isDirectory())
			throw new Error(`${label} 不是真目录（软链或文件），拒绝写入：${dir}`);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
}

/**
 * 逐层建目录，每层**建之前**先验、**建之后**再验一次。
 *
 * 为什么不用 `mkdirSync(recursive)`：`recursive` 对**已存在的软链是跟随**的。
 * 三次 lstat 与一次 recursive mkdir 之间那个窗口，子 agent（它本来就能跑 bash）
 * 可以塞一个 `_steer -> 别处` 的软链进来，于是父进程在任意位置建目录 + 写文件。
 * 逐层建把窗口压到「单层 lstat → 单层 mkdir」，并且建完立刻复核。
 */
function ensureRealChain(root: string, runId: string, sessionId: string, dir: string): void {
	// 每一层都是「验 → 缺则建 → 再验」，且 **mkdir 的 EEXIST 不算错**：
	// 多个父进程（或同一个父的并行 tool call）同时第一次写同一个 run 是常态。
	// 第一版没接 EEXIST，三进程并发必有一两个 exit 1 —— 那是真 bug，不是测试不稳。
	const step = (d: string, label: string): void => {
		if (assertRealDir(d, label)) return;
		try {
			fs.mkdirSync(d, { mode: 0o700 });
		} catch (err) {
			// 别人抢先建好了 —— 只要它建出来的是真目录就继续，否则下面那次 lstat 会抛
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		if (!assertRealDir(d, label)) throw new Error(`${label} 建立失败：${d}`);
	};

	step(steerRoot(root), "_steer");
	step(path.dirname(dir), "run 目录");
	step(dir, "session 目录");

	void runId;
	void sessionId;
}

export function writeSteer(root: string, runId: string, sessionId: string, text: string): number {
	const dir = steerDir(root, runId, sessionId);
	// 逐层验：`_steer`、`_steer/<run>`、目标目录都可能是软链
	ensureRealChain(root, runId, sessionId, dir);
	// `mkdirSync` 的 mode 只在创建时生效，已存在改不动；`healRunDirPerms` 不递归。
	// 而 .md 里是用户原话（可能含密钥），子 agent 用 bash 建的是 755 → 同机可读。
	for (const d of [steerRoot(root), path.dirname(dir), dir]) {
		try {
			fs.chmodSync(d, 0o700);
		} catch {
			/* 不是自己的 / 文件系统不支持 */
		}
	}

	let start = 1;
	try {
		// **必须同时扫 `.md` 和 `.ack`**。只扫 `.md` 的话，一个 run 的指令全被消费后
		// `.md` 清空 → start 回落到 1 → 新指令又占 `0001` → 消费时 `renameSync`
		// **静默覆盖**已有的 `0001.ack`：旧内容丢失、`acked` 少算。
		//
		// 从已存在的最大序号往后试，但**不做「取 max 再写」**：并发下仍会撞，
		// 撞了靠 EEXIST 重试 —— 所以这里只用来少试几轮，不是正确性依赖。
		const names = fs.readdirSync(dir).filter((n) => n.endsWith(".md") || n.endsWith(".ack"));
		if (names.length > 0) start = Math.max(...names.map((n) => parseInt(n, 10) || 0)) + 1;
	} catch {
		/* 目录刚建好、读不到就从头试 */
	}

	for (let n = start; n < start + 1000; n++) {
		try {
			fs.writeFileSync(path.join(dir, seqName(n)), text, { flag: "wx", mode: 0o600 });
			return n;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
	}
	throw new Error(`无法为 ${sessionId} 分配 steer 序号（已试 1000 次）`);
}

export interface PendingSteer {
	seq: number;
	text: string;
}

/**
 * 取走这个子 agent 的全部未消费指令（按 seq 升序），并**原子消费**。
 *
 * 消费 = 改名成 `.ack`。改名后 `readdir` 不会再看到 `.md`，下一个 turn_end 不会重复注入。
 *
 * > [!warning] `.ack` 的确切含义是「**已读出并交出去**」，不是「模型已采纳」
 * > 改名发生在构造 `entries` 之前，如果 pi 的 proposal 校验把这条 entry 丢掉了，
 * > 指令不会再有机会注入。但**内容不会丢** —— `.ack` 就是同一个文件改的名，
 * > 父进程可以读回来重发。这是「宁可 ack 得早一点」的取舍：
 * > 反过来（等确认再 ack）会让「子 agent 刚好跑完」的正常情况被报成「未送达」，
 * > 那是更常见的假阴性。
 */
export function takeSteer(root: string, runId: string, sessionId: string, limit = maxSteerTurns()): PendingSteer[] {
	return takeSteerAt(steerDir(root, runId, sessionId), limit);
}

/** 子进程侧入口：只知道自己的绝对目录（`PI_SUBAGENT_STEER_DIR`）。 */
export function takeSteerAt(dir: string, limit = maxSteerTurns()): PendingSteer[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}

	const seqs = names
		.filter((n) => n.endsWith(".md") && !n.startsWith("."))
		.map((n) => parseInt(n, 10))
		.filter((n) => Number.isInteger(n) && n > 0)
		.sort((a, b) => a - b)
		.slice(0, limit);

	const out: PendingSteer[] = [];
	for (const seq of seqs) {
		const from = path.join(dir, seqName(seq));
		const to = path.join(dir, ackName(seq));
		// `readFileSync` 命中 FIFO 会**永久阻塞**（实测）—— 而这里跑在子进程的
		// turn_end 同步回调里，一挂就是整个 agent loop 停住，只能等父进程超时 SIGKILL。
		//
		// **必须先 lstat 判类型再 open**：`openSync(O_RDONLY)` 对 FIFO 本身就会阻塞
		// （等写端出现），`O_NOFOLLOW` 只挡软链不挡这个 —— 实测过，第一版就栽在这。
		let st: fs.Stats;
		try {
			st = fs.lstatSync(from);
		} catch {
			continue; // 被别人消费掉了
		}
		if (st.isSymbolicLink() || !st.isFile()) continue; // 软链 / FIFO / socket / 目录

		let fd: number | undefined;
		try {
			fd = fs.openSync(from, STEER_OPEN_FLAGS);
		} catch {
			continue;
		}
		try {
			// 到这里才挡得住 TOCTOU：lstat 之后被换成 FIFO 时，open 因为有
			// O_NONBLOCK 没阻塞，fstat 这条就能把它认出来。
			//
			// fstat → rename 之间还剩一个窗口，但只能把**本目录里**的文件互换
			// （rename 的目标是同目录的 `<seq>.ack`），越不出这个 session 目录，
			// 且利用者需要已在跑 bash —— 它本来就能写任意路径。不视为缺口。
			const st2 = fs.fstatSync(fd);
			if (!st2.isFile()) continue;
			const text = fs.readFileSync(fd, "utf8");
			// 空串 = 写者刚 `wx` 建好、还没 write 完（或者写者崩了）。**不要改名消费** ——
			// 否则注入一条只有前缀的空指令，而且那条指令永远丢了。
			if (!text) continue;
			fs.renameSync(from, to);
			out.push({ seq, text });
		} catch {
			// 另一个进程抢先消费了 / 文件被清掉 —— 跳过，不重试
		} finally {
			try {
				fs.closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
	return out;
}

export interface SteerCounts {
	/** 已写入但还没被消费 */
	pending: number;
	/** 已被子 agent 消费 */
	acked: number;
}

/** 对账：这个 session 还剩几条没送到。 */
export function steerCounts(root: string, runId: string, sessionId: string): SteerCounts {
	let names: string[];
	try {
		names = fs.readdirSync(steerDir(root, runId, sessionId));
	} catch {
		return { pending: 0, acked: 0 };
	}
	// 与 `takeSteerAt` 同一口径排掉 dotfile：否则 `.0001.md.tmp` 之类会被
	// 永久算成「未送达」（写侧看不到、读侧读不到，两边不一致）。
	const visible = (n: string) => !n.startsWith(".");
	return {
		pending: names.filter((n) => visible(n) && n.endsWith(".md")).length,
		acked: names.filter((n) => visible(n) && n.endsWith(".ack")).length,
	};
}

/** 某个 run 下所有 session 的未送达条数。批次终态对账用。 */
export function undeliveredInRun(root: string, runId: string): Record<string, number> {
	const runDir = path.join(steerRoot(root), runId);
	let names: string[];
	try {
		names = fs.readdirSync(runDir);
	} catch {
		return {};
	}
	const out: Record<string, number> = {};
	for (const sid of names) {
		const full = path.join(runDir, sid);
		try {
			if (!fs.lstatSync(full).isDirectory()) continue;
		} catch {
			continue;
		}
		const { pending } = steerCounts(root, runId, sid);
		if (pending > 0) out[sid] = pending;
	}
	return out;
}

/** 目录内最新文件的 mtime。**不是目录自身的 mtime** —— 往已有文件里写不更新目录 mtime。 */
function newestMtime(dir: string): number {
	let newest = 0;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return 0;
	}
	for (const n of names) {
		try {
			const st = fs.lstatSync(path.join(dir, n));
			if (!st.isSymbolicLink()) newest = Math.max(newest, st.mtimeMs);
		} catch {
			/* 并发删除 */
		}
	}
	return newest;
}

/**
 * 清掉过期的 `_steer/`。
 *
 * **必须单独写** —— `pruneRunFiles` 的白名单对 `_` 前缀是整目录跳过（保护 `_errors.log`），
 * `_board` 就是专门写了 `pruneBoards` 才清得到的。
 *
 * 两道软链防护照抄 `pruneBoards`：`readdirSync` 会跟随软链，`rmSync(recursive)`
 * 会把目标整棵删掉（实测过 `_board -> victim` 时 victim/xxx 被删）。
 */
export function pruneSteers(root: string, cutoffMs: number): void {
	const top = steerRoot(root);
	let st0: fs.Stats;
	try {
		st0 = fs.lstatSync(top);
	} catch {
		return; // 没建过
	}
	if (st0.isSymbolicLink() || !st0.isDirectory()) return;

	let runs: string[];
	try {
		runs = fs.readdirSync(top);
	} catch {
		return;
	}
	for (const runId of runs) {
		const runDir = path.join(top, runId);
		try {
			const st = fs.lstatSync(runDir);
			if (!st.isDirectory() || st.isSymbolicLink()) continue;
			// 用目录内最新文件的 mtime：`.ack` 是改名产生的，文件本身 mtime 不变，
			// 拿目录 mtime 会把刚消费过的 run 判成过期。
			if (newestMtime(runDir) < cutoffMs) fs.rmSync(runDir, { recursive: true, force: true });
		} catch {
			/* 并发删除 / 权限 */
		}
	}
}

// ── 写侧的决策层（纯函数，零 I/O）─────────────────────────────
//
// 抽出来是因为分支全是静默的：把「dryRun 当成失败」「没指定目标就广播」
// 「超长就截断」任何一种写错，模型看到的都是一句像模像样的成功回执。

export interface TellTarget {
	sessionId: string;
	agent: string;
	batchId?: string;
	startedAt?: number;
}

export type TellPlan =
	| { action: "list"; body: string; error: "no-target" | null }
	| { action: "reject"; body: string; reason: "too-long" | "empty" | "too-many-targets" | "ambiguous-target" | "disabled" }
	| { action: "send"; targets: TellTarget[]; notDeliverable: string[] };

export interface TellInput {
	message: string;
	sessionIds?: string[];
	broadcast?: boolean;
	dryRun?: boolean;
	/** 当前本进程在跑的成员 */
	running: TellTarget[];
	/** 毫秒 → 人话，注入以便纯函数可测 */
	elapsed: (ms: number) => string;
	now: number;
}

const describe = (t: TellTarget, elapsed: (ms: number) => string, now: number) =>
	`- ${t.sessionId} ${t.agent}（${elapsed(now - (t.startedAt ?? now))}）`;

export function planTell(i: TellInput): TellPlan {
	// 关了段 B 就明确报错，不假装成功 —— 否则父 agent 以为下发了，子 agent 什么收不到。
	if (!steerEnabled()) return { action: "reject", reason: "disabled", body: "段 B 已关闭（PI_SUBAGENT_STEER=0），不下发任何指令。" };
	// 按**码点**计，不是 UTF-16 单元 —— 否则 300 个 emoji（1200 字节）会被误拒，
// 而 300 个汉字（900 字节）反而能过。口径与用户看到的「字数」一致。
	const text = (i.message ?? "").trim();
	const wantsList = i.dryRun === true || (!i.sessionIds?.length && !i.broadcast);

	if (wantsList) {
		const body = i.running.length
			? `当前在跑 ${i.running.length} 个成员：\n${i.running.map((t) => describe(t, i.elapsed, i.now)).join("\n")}` +
				(i.dryRun ? "" : "\n\n要下发请带 sessionIds（或 broadcast: true）。")
			: "当前没有在跑的子 agent —— 没有可下发的对象。";
		return { action: "list", body, error: i.dryRun ? null : "no-target" };
	}

	// 超长**拒绝**，不截断：截半句话会让子 agent 照半句执行，比不送更坏。
	const codePoints = [...text].length;
	if (codePoints > STEER_TEXT_MAX) {
		return {
			action: "reject",
			reason: "too-long",
			body: `拒绝：指令 ${codePoints} 字（按 Unicode 码点计，组合字符与 ZWJ emoji 会比视觉上多），超过 ${STEER_TEXT_MAX} 字上限。请删到只留增量（不要复述原任务）后重发。`,
		};
	}
	if (!text) return { action: "reject", reason: "empty", body: "拒绝：message 为空。" };

	// broadcast 与 sessionIds 同时给：旧实现静默丢 sessionIds，用户以为单播了其实广播了。
	// 宁可报错让人选清楚。
	if (i.broadcast && i.sessionIds?.length) {
		return {
			action: "reject",
			reason: "ambiguous-target",
			body: "拒绝：broadcast 与 sessionIds 只能二选一 —— 请说明是全员还是指定成员。",
		};
	}

	if (i.broadcast && i.running.length > MAX_TELL_TARGETS) {
		return {
			action: "reject",
			reason: "too-many-targets",
			body: `拒绝：广播目标 ${i.running.length} 个，超过上限 ${MAX_TELL_TARGETS}。请用 sessionIds 指定。`,
		};
	}

	if ((i.sessionIds?.length ?? 0) > MAX_TELL_TARGETS) {
		return {
			action: "reject",
			reason: "too-many-targets",
			body: `拒绝：一次最多 ${MAX_TELL_TARGETS} 个目标，收到 ${i.sessionIds?.length} 个。`,
		};
	}

	const byId = new Map(i.running.map((t) => [t.sessionId, t]));
	const wanted = i.broadcast ? i.running.map((t) => t.sessionId) : (i.sessionIds ?? []);
	const targets: TellTarget[] = [];
	const notDeliverable: string[] = [];
	for (const id of wanted) {
		const t = byId.get(id);
		// 没有 batchId 就没地方落盘；没在跑就等于石沉大海 —— 两者都要如实回报，不能假装成功
		if (t?.batchId) targets.push(t);
		else notDeliverable.push(id);
	}
	return { action: "send", targets, notDeliverable };
}

/** 下发结果的人话。空行不打印，避免「未送达 0 个」这种噪音。 */
export function tellReport(sent: string[], notDeliverable: string[], writeFailed: string[] = []): string {
	const fmt = (ids: string[]) =>
		ids.length <= REPORT_LIST_MAX
			? ids.join(", ")
			: `${ids.slice(0, REPORT_LIST_MAX).join(", ")} 等 ${ids.length} 个`;
	const lines: string[] = [];
	if (sent.length) lines.push(`已写入 ${sent.length} 条（待消费，子 agent 当前这一轮结束时生效）：${fmt(sent)}`);
	if (notDeliverable.length) lines.push(`未送达 ${notDeliverable.length} 个（已结束 / 不在本进程台账）：${fmt(notDeliverable)}`);
	if (writeFailed.length) lines.push(`写盘失败 ${writeFailed.length} 个（磁盘 / 权限问题，见 _errors.log）：${fmt(writeFailed)}`);
	// 什么都没写成功就别印回执说明 —— 那是噪音，还会让人以为发成功了一半
	if (sent.length > 0) lines.push("回执：子 agent 消费后会把它自己的 .md 改名为 .ack，可用 subagent_status 查。");
	return lines.join("\n");
}

// ── 子进程侧的 handler ────────────────────────────────────────
//
// 放在这里而不是 index.ts：`index.ts` 已经 3400+ 行，而这段是自包含的
// （只依赖 dir 与 maxTurns），挪出来能让入口文件只剩一行接线。

export interface SteerInject {
	text: string;
	/** 本进程累计注入次数（调用方持有，用于预算判定） */
	used: number;
	changed: boolean;
}

/** 读一次并给出「要不要注入」。纯逻辑，不碰 pi。 */
export function nextInjection(dir: string, used: number, maxTurns = maxSteerTurns()): SteerInject | null {
	if (!steerEnabled()) return null;
	if (used >= maxTurns) return null;
	const items = takeSteerAt(dir, maxTurns - used);
	if (items.length === 0) return null;
	return {
		// 前缀是必须的：模型会把注入内容当成**用户说的原话**（verifier 实测 thinking 里
		// 写「The user is asking me to…」）。不加前缀它分不清这是父 agent 的增量指令
		// 还是原始任务，容易推翻已有工作。
		text: `[来自主 agent 的增量指令，不是原始任务]\n${items.map((i) => i.text).join("\n\n---\n\n")}`,
		used: used + items.length,
		changed: true,
	};
}
