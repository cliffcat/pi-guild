/**
 * 活动流（append-only 时间线）。**给人看的投影，不是事实源。**
 *
 * 为什么单独成文件：`runs.ts` 是「每任务一个文件、覆盖写、24h prune」，feed 是
 * 「一个文件、只追加、不轮转」—— 两套完全不同的 IO 语义，塞进同一个文件就等于
 * 一个模块两种写入契约。
 *
 * 为什么**不**和调度层的 `schedules/activity.jsonl` 合成一个文件（2026-10-27 三视角
 * 评审结论）：本仓是发布包，那个路径是另一台机器上另一个调度器生成的；而且两边
 * 需要相反的保留策略（业务账本不能删、机器遥测该轮转），合一必然伤一边。
 * 所以**合并发生在读侧**：`normalizeEntry` 把两边归一成同一个 envelope，`mergeFeeds`
 * 归并排序。写侧各写各的，互不知道对方存在。
 *
 * 铁律：**feed 只对人**。`readRuns` / 跨批闸 / `subagent_status` 一律不读它 ——
 * 一旦有代码按 feed 做决策，就会有两个真值。写失败只记 `_errors.log`，绝不 throw
 * （台账是旁路，P0 的 `finally` 补写不能被它弄坏）。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logMechanismError, localStamp, redactForDisk } from "./errlog.ts";
import { RUN_DIR } from "./runs.ts";

/** 执行侧 feed 的文件名。`_` 前缀已被 `pruneRunFiles` 显式保护，`healRunDirPerms` 会把它 chmod 0600。 */
export const FEED_FILE = "_feed.jsonl";
export const feedPath = (): string => path.join(RUN_DIR, FEED_FILE);

/** summary 的字符上限。时间线不是转录本 —— 详情在 `subagent-runs/*.json` 与 `.out.json`。 */
export const FEED_SUMMARY_MAX = 240;

/**
 * 单行字节上限。
 *
 * 多进程 append 不撕裂靠的是「一条记录一次 `write(2)`」这个实测事实（不是 POSIX
 * 对普通文件的保证 —— 它只对 pipe 承诺 `PIPE_BUF`）。4KB 取的就是这个量级：
 * 超过它，某些情况下会被拆成多次写，两个写者的行就交错成半行。
 */
export const FEED_LINE_MAX = 4096;

/** 超过这个大小记一次告警（不轮转：改名对还在写的进程是破坏性的）。 */
export const FEED_WARN_BYTES = 8 * 1024 * 1024;

/**
 * 归一后的 envelope。字段表的唯一真相在 `docs/子代理协作升级方案.md` §2.4。
 *
 * `ts` 与 `timestamp` 都留着：前者给人看，后者给机器筛时间窗 —— 调度层的
 * `list_activities` 按 `timestamp` 过滤，缺了它那边静默读不到（不报错，最隐蔽）。
 */
export interface FeedEntry {
	/** 本地时区 ISO8601，`localStamp()` 同款 */
	ts: string;
	/** unix 秒（浮点） */
	timestamp: number;
	/** `<domain>.<verb>`：`run.start` / `run.end` / `gate.reject` / `goal.progress` … */
	kind: string;
	/** 谁**发起**（不是作用于谁）：子 agent 名 / `parent` / `scheduler` */
	actor: string;
	/** 作用对象：`sessionId` / 路径 / 调度侧 `target_id` */
	target: string;
	/** 一行人类可读，≤ `FEED_SUMMARY_MAX` 字 */
	summary: string;
	/** 关联到哪次派活。执行侧 = `sessionId`；业务侧**省略这个键**而不是填 null */
	runId?: string;
	/** 批次号：同一次 tool call 派出的所有成员共用（parallel 的 N 个 / chain 各步）。 */
	batchId?: string;
	/**
	 * token 成本 —— **只有调度侧的 `cost_tokens` 会填这里**。
	 * 执行侧不要填：`usage.contextTokens` 是「上下文占了多少窗口」，和成本是两个东西，
	 * 混进同一个字段后合并视图里求和就是无意义的数。
	 */
	costTokens?: number;
	/** 落盘前被脱敏的敏感片段数（>0 = 原文被改过，可读性折损但不是事故）。 */
	redacted?: number;
}

/** 这条记录是谁写的 —— 决定怎么归一。 */
export type FeedSource = "exec" | "dispatch";

/**
 * 单行化 + 截断。
 *
 * 裸换行会破掉「一行一个 JSON」这个行框：读者逐行 parse，两行都会失败。
 * 控制字符一律压成空格而不是删掉（避免 `a\nb` 变成 `ab` 改变语义）。
 */
function clip(v: unknown, max = FEED_SUMMARY_MAX): string {
	if (v === undefined || v === null) return "";
	let s: string;
	if (typeof v === "string") s = v;
	else if (typeof v === "number" || typeof v === "boolean") s = String(v);
	else {
		try {
			s = JSON.stringify(v) ?? "";
		} catch {
			s = "";
		}
	}
	// C0（含 \n \r \t \x1b）与 C1 全压成空格：这些字段会被人类工具直接打印，
	// 一个 ESC 序列就能清屏/改色，而 feed 是长存文件 —— 落盘前挡住比事后清洗便宜。
	s = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 造一条记录。`now` 可注入，测试不用碰时钟。 */
export function makeFeedEntry(i: {
	kind: string;
	actor: string;
	target: string;
	summary: string;
	runId?: string;
	batchId?: string;
	costTokens?: number;
	now?: number;
}): FeedEntry {
	const now = i.now ?? Date.now();
	// 落盘前脱敏：**所有 kind 都过**（run.start 的 summary 是 task 前 240 字，
	// gate.reject / dup.hint 也可能带用户原文）。feed 是永不轮转的长寿文件，
	// 一处漏网就是永久明文。脱敏只影响落盘，不影响任何派活语义。
	const redacted = redactForDisk(i.summary);
	const e: FeedEntry = {
		ts: localStamp(now),
		timestamp: now / 1000,
		kind: clip(i.kind, 64),
		actor: clip(i.actor, 64),
		target: clip(i.target, 200),
		summary: clip(redacted.text),
	};
	// 原文被改过就留一个标记：读者才分得清「任务原文就长这样」与「这里被替换过」。
	if (redacted.count > 0) e.redacted = redacted.count;
	// 省略而不是 null：读侧 `if (e.runId)` 一条判据就够，不用区分「没有」和「有但空」
	if (i.runId) e.runId = clip(i.runId, 64);
	if (i.batchId) e.batchId = clip(i.batchId, 64);
	if (typeof i.costTokens === "number" && Number.isFinite(i.costTokens)) e.costTokens = i.costTokens;
	return e;
}

/**
 * 把任意一方的原始行归一成 envelope。认不出来返回 `null`（调用方跳过该行）。
 *
 * **未知 kind 一律保留**（不丢、不抛）：跨端升级时新旧版本会同时存在，丢一行比
 * 多一行危险。只有「根本不是对象 / 没有时间戳」才算认不出来。
 */
export function normalizeEntry(raw: unknown, source: FeedSource): FeedEntry | null {
	if (!raw || typeof raw !== "object") return null;
	const d = raw as Record<string, unknown>;

	// 时间戳：两侧都有 `timestamp`（unix 秒）。只有业务侧的 `ts` 是可读字符串。
	const tsRaw = d.timestamp;
	const seconds =
		typeof tsRaw === "number" ? tsRaw : typeof tsRaw === "string" ? Number(tsRaw) : Number.NaN;
	if (!Number.isFinite(seconds)) return null;

	// 已有的 envelope（读回自己写的行）→ 补齐缺省，kind 原样保留
	/** 执行侧独占的 kind 域。另一个仓写的行不许冒充 —— 那会让「某任务结束了」凭空成立。 */
	const RESERVED = /^(run|gate|batch|deliver)\./;
	const kindOf = (): string => {
		if (typeof d.kind === "string" && d.kind) {
			return source === "dispatch" && RESERVED.test(d.kind) ? `foreign.${d.kind}` : d.kind;
		}
		if (source === "dispatch") {
			// 业务侧是二维 type+action，直接拼成 `<domain>.<verb>` —— 那边零改动
			const t = typeof d.type === "string" ? d.type : "";
			const a = typeof d.action === "string" ? d.action : "";
			if (t && a) return `${t}.${a}`;
			if (t) return t;
		}
		return "unknown";
	};

	const entry: FeedEntry = {
		// 缺 ts 时用**本地时区**格式：原来回落 `toISOString()` 是 UTC，人看的那一列会差 8 小时
		ts: typeof d.ts === "string" && d.ts ? d.ts : localStamp(seconds * 1000),
		timestamp: seconds,
		kind: kindOf(),
		actor: clip(d.actor ?? (source === "dispatch" ? "scheduler" : "unknown"), 64),
		target: clip(d.target ?? d.target_id, 200),
		summary: clip(d.summary ?? d.title),
	};
	if (typeof d.runId === "string" && d.runId) entry.runId = clip(d.runId, 64);
	if (typeof d.batchId === "string" && d.batchId) entry.batchId = clip(d.batchId, 64);
	const cost = typeof d.costTokens === "number" ? d.costTokens : typeof d.cost_tokens === "number" ? d.cost_tokens : undefined;
	if (cost !== undefined && Number.isFinite(cost)) entry.costTokens = cost;
	if (typeof d.redacted === "number" && d.redacted > 0) entry.redacted = d.redacted;
	return entry;
}

/**
 * 把多条源归并成一条时间线（升序）。
 *
 * 稳定排序：同一毫秒的多条保持传入顺序（`Array.prototype.sort` 在 V8/Bun 上稳定），
 * 所以「同一批里先 start 后 end」不会被调换。**不保证**跨进程的写入顺序 ——
 * 不同进程的时间戳相等时谁先谁后无所谓，读者本来也不该依赖它。
 */
export function mergeFeeds(entries: FeedEntry[]): FeedEntry[] {
	return [...entries].sort((a, b) => a.timestamp - b.timestamp);
}

// 进程内只告警一次，避免每次 append 都往 _errors.log 写一行
let warnedLarge = false;

/**
 * append 一条。**永不 throw**：feed 是旁路，任务不该因为写不了时间线而失败。
 * 失败只记 `_errors.log`（它自己还有 tmpdir → stderr 两级兜底）。
 */
export function appendFeed(entry: FeedEntry, file = feedPath()): void {
	let line: string;
	try {
		line = `${JSON.stringify(entry)}\n`;
	} catch (err) {
		logMechanismError("feed-append", err, { sessionId: entry.runId, agent: entry.actor });
		return;
	}
	// 兜底截断：正常路径上 summary 已被 clip 过，走到这里说明有人手工调了 appendFeed。
	// 截完要**复检**（C5）：单字段 clip 到 80 字仍然可能超 4KB（其他字段宽了就会），
	// 不复检的话超长行会真的写出去、破掉「一行一个 JSON」的行框。
	let clipLen = 80;
	while (Buffer.byteLength(line) > FEED_LINE_MAX && clipLen > 0) {
		line = `${JSON.stringify({ ...entry, summary: clip(entry.summary, clipLen) })}\n`;
		clipLen = Math.floor(clipLen / 2);
	}
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		// 同 uid 可以预置软链把「活动流」引到任意可写文件，先挡住 ——
		// 与 `errlog.ts` 同一道闸。`appendFileSync` 是跟随软链的（实测），
		// 而 `healRunDirPerms` 对软链是显式 skip（不删也不修），所以这里必须自己挡。
		try {
			if (fs.lstatSync(file).isSymbolicLink()) {
				logMechanismError("feed-append", new Error("目标是指向别处的软链，拒绝写入"), { detail: { file } });
				return;
			}
		} catch {
			/* 不存在 = 正常路径 */
		}
		fs.appendFileSync(file, line, { mode: 0o600 });
		if (!warnedLarge) {
			try {
				if (fs.statSync(file).size > FEED_WARN_BYTES) {
					warnedLarge = true;
					logMechanismError("feed-append", new Error(`feed 超过 ${FEED_WARN_BYTES} 字节，该考虑分片了`), {
						detail: { file, summary: "不轮转是刻意的：改名会让还在写的进程把记录送进旧文件" },
					});
				}
			} catch {
				/* stat 失败不影响写入 */
			}
		}
	} catch (err) {
		logMechanismError("feed-append", err, { sessionId: entry.runId, agent: entry.actor, detail: { file } });
	}
}

/**
 * 读一条源，逐行容错。
 *
 * 逐行 try/parse 而不是整体 JSON.parse：**必须容忍尾部半行** —— 另一个进程正在
 * 写的时候，最后一行可能只写了一半。调度层的 `list_activities` 就是这个形状。
 */
export function readFeed(file: string, source: FeedSource): FeedEntry[] {
	let text: string;
	try {
		const st = fs.statSync(file);
		// 不是普通文件就跳过：对 FIFO 调 readFileSync 会**永久阻塞**（实测），
		// 而同 uid 的进程可以在任何可写目录里 `mkfifo` 一个同名文件。
		if (!st.isFile()) return [];
		if (st.size <= FEED_WARN_BYTES) {
			text = fs.readFileSync(file, "utf8");
		} else {
			// 超过阈值只读尾部 —— 时间线的用途本来就是「最近发生了什么」，
			// 一次性把几百 MB 读进内存会同步阻塞事件循环（P2 的黑板每轮都要读）。
			const fd = fs.openSync(file, "r");
			try {
				const tail = Buffer.alloc(FEED_WARN_BYTES);
				const start = Math.max(0, st.size - FEED_WARN_BYTES);
				fs.readSync(fd, tail, 0, FEED_WARN_BYTES, start);
				text = tail.toString("utf8");
				// 尾部截断会切出半个 JSON 行：第一条必然残缺，丢掉
				const nl = text.indexOf("\n");
				if (nl >= 0) text = text.slice(nl + 1);
			} finally {
				fs.closeSync(fd);
			}
		}
	} catch {
		return []; // 文件还不存在是正常路径（第一次跑）
	}
	const out: FeedEntry[] = [];
	let bad = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const e = normalizeEntry(JSON.parse(line), source);
			if (e) out.push(e);
			else bad++;
		} catch {
			bad++; // 半行 / 手拼坏的 JSON
		}
	}
	if (bad > 0) {
		// 一行两条的来源能定位：坏行数比例更说明「是不是有人在手改」
		logMechanismError("feed-read", new Error(`跳过 ${bad} 行无法解析的记录`), { detail: { file, source } });
	}
	return out;
}

/** 执行侧 feed。 */
export const readExecFeed = (): FeedEntry[] => readFeed(feedPath(), "exec");

/**
 * 一次跨源读取：执行 feed + 调用方给的其它源（调度层的 `activity.jsonl`）。
 * 路径由调用方注入 —— 本仓永不知道 `schedules/` 存在，别人装的包也没有那个文件。
 */
export function readMergedFeeds(extraSources: { file: string; source: FeedSource }[] = []): FeedEntry[] {
	return mergeFeeds([...readExecFeed(), ...extraSources.flatMap((s) => readFeed(s.file, s.source))]);
}
