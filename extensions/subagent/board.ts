/**
 * 共享黑板：**一个角色一个文件**，读侧归并。
 *
 * 为什么不是一块共享文件（2026-10-27 三视角评审 + 实测）：
 *  - 8 个并发 `bash echo >>`，单条 1KB 零撕裂，**≥2KB 时 248/800 坏** —— bash 会把一次
 *    echo 拆成多次 `write(2)`，真实阈值是 1KB 而不是 POSIX 的 PIPE_BUF
 *  - 8 个并发各 append 一节（4KB）→ **8 个标题全在前 8 行，正文逐行轮转**，文件完全
 *    合法、能解析、归属全错，比撕裂难查得多
 *  - 子 agent 手里只有 `write`，而 `write` 是覆盖写：一个 write 就把别人**已落盘**的
 *    节抹掉（实测），后续 append 还写进同一个 inode
 *  - 「安全地」读全文→改→写回 = 跨进程 read-modify-write 无锁，最后写者赢
 *
 * 一人一文件后：单写者 → `write` 覆盖自己无害（模型不用会 append/heredoc）、无并发、
 * 归属由文件名保证（两个 `worker` 并发也不互伤）。
 *
 * 生命周期：一次派活一个目录（`_board/<runId>/`），永不复用；24h 后由 `pruneBoards` 清。
 * 单次 run 硬上限是 `timeoutMs × 4 + 5min`（最大 8h05m），所以 24h 不会误删活板。
 *
 * **不 import `runs.ts`**：`runs.ts` 的 `pruneRunFiles` 要调 `pruneBoards`，反向 import
 * 会成环 —— ESM 下 `RUN_DIR` 可能尚未初始化，路径变成 `undefined/_board`，而
 * `mkdirSync(recursive)` 会真的把那个目录建出来。root 一律由调用方传。
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { logMechanismError } from "./errlog.ts";

export const BOARD_DIRNAME = "_board";

/** 单节上限（写侧要求，读侧按字符截）。模型不会数字节 —— 这只是上限，不是保证。 */
export const SECTION_MAX_BYTES = 2048;

/**
 * 读侧按**字符**截断的上限。
 *
 * 不能按字节截：`buffer.subarray(0, 2048).toString("utf8")` 会稳定在中文中间切出一个
 * U+FFFD（实测：1007 字的中文截完尾部是「结结�」）。按码点切再拼提示，没有替换符。
 */
export const SECTION_MAX_CHARS = 2000;

/** 拼给下一轮的总预算。板失控到 200KB 时，整段贴进 task 会把省下来的上下文全吃回去。 */
export const DIGEST_MAX_BYTES = 8 * 1024;

/** 单文件读入硬上限。实测 80MB 单行会让 RSS 涨到 336MB（4.2×）。 */
export const READ_MAX_BYTES = 64 * 1024;

export interface BoardEntry {
	slot: string;
	body: string;
	/** 正文被截过（标注走字段，不混进 body —— 否则「body ≤ 2000 字」那条断言会随模板漂移） */
	truncated: boolean;
	/** 原文字节数（截断时用于提示） */
	bytes: number;
}

/** 目录：`<root>/_board/<runId>/` */
export const boardDir = (root: string, runId: string): string => path.join(root, BOARD_DIRNAME, runId);

/**
 * 从黑板槽位取批内序号：`worker#2` → `2`。
 *
 * 槽位格式（`<参数名>#<批内序号>`）**由生产方和消费方共用**：生产在 `index.ts` 派活
 * 时拼，消费在 `subagent_status` 里显示。正则只能有一份 —— 两边各写一个，格式一改
 * 就是静默显示 `-`，没人会知道。
 *
 * 注意这里的 `<参数名>` 是**调用方传进来的名字**（可能裸名），不是台账 `agent` 的
 * 规范 key。槽位会落进 `boardSlot` 与板文件名，改成规范 key 会打断在跑的中继与已落盘的板；
 * 两侧口径不同是有意的，别顺手「统一」。
 */
export function seqOf(slot: string | undefined): string {
	return slot?.match(/#(\d+)$/)?.[1] ?? "-";
}

/**
 * 槽位文件名消毒：slot 里可能出现 `/`、空格、中文。
 *
 * 消毒是**有损**的：`审查员#1` 与 `审查者#1` 都会变成 `___#1`。所以一旦真有字符被替换，
 * 补一个短 hash 后缀 —— 否则两个不同角色写到同一个文件，其中一个人的结论被覆盖。
 * 没被替换时保持原名（可读，且文件名就是 slot，读侧不需要任何反推）。
 */
export function slotFile(slot: string): string {
	const safe = slot.replace(/[^\w.#-]/g, "_");
	if (safe === slot) return `${safe}.md`;
	const h = createHash("sha1").update(slot).digest("hex").slice(0, 6);
	return `${safe}-${h}.md`;
}

export const slotPath = (root: string, runId: string, slot: string): string =>
	path.join(boardDir(root, runId), slotFile(slot));

/**
 * 按**码点**截断，未闭合的代码块补一行围栏。
 *
 * 补围栏不是洁癖：截断把一个 ``` 切成两半后，下游把它拼进消息里会**吃掉后面全部内容**
 * （markdown 围栏未闭合 = 一直开着）。
 */
export function clipChars(s: string, max = SECTION_MAX_CHARS): { body: string; truncated: boolean } {
	const chars = Array.from(s); // 码点，不是 UTF-16 code unit
	if (chars.length <= max) return { body: s, truncated: false };
	let out = chars.slice(0, max).join("");
	const fences = (out.match(/^```/gm) ?? []).length;
	if (fences % 2 === 1) out += "\n```";
	return { body: out, truncated: true };
}

/**
 * 建板目录（幂等）。返回是否可用 —— 建不出来不该拖垮派活，调用方据此决定要不要注入。
 */
export function ensureBoard(root: string, runId: string): boolean {
	const parent = path.join(root, BOARD_DIRNAME);
	try {
		// `_board` 已存在但不是真目录（软链 / 文件）→ 不建。
		// `mkdirSync(recursive)` 会**跟随**软链，把 runId 目录建到目标里去；
		// 配套的 pruneBoards 也有同一道闸 —— 否则「软链指到别处 + 越界递归删」会成对出现。
		try {
			const st = fs.lstatSync(parent);
			if (st.isSymbolicLink() || !st.isDirectory()) {
				logMechanismError("board-ensure", new Error("_board 不是真目录，拒绝建板"), { detail: { parent } });
				return false;
			}
		} catch {
			/* 不存在 = 正常 */
		}
		const dir = boardDir(root, runId);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		// `mkdirSync` 的 mode 只在**创建时**生效，已有目录改不动 —— 而 `healRunDirPerms`
		// 不递归（它只 readdir 一层），所以这里要显式纠一次。板里是子 agent 的原始结论。
		try {
			fs.chmodSync(dir, 0o700);
		} catch {
			/* 不是自己的 / 文件系统不支持 */
		}
		// 已有的板文件也纠一次 0600：旧版本以 0644 建的 md 还在盘上（实测全是 644）。
		// 子进程用 write 工具写板时 pi 本体按自己的 umask 建文件，这里只能事后收窄。
		try {
			for (const f of fs.readdirSync(dir)) {
				const fp = path.join(dir, f);
				const st = fs.lstatSync(fp);
				if (!st.isSymbolicLink() && st.isFile()) fs.chmodSync(fp, 0o600);
			}
		} catch {
			/* 读不动就跳过，不拖垮建板 */
		}
		return true;
	} catch (err) {
		logMechanismError("board-ensure", err, { detail: { runId, root } });
		return false;
	}
}

/**
 * 读一个角色的节。**永不 throw**；文件不存在返回 `null`（与「存在但是空」区分开）。
 *
 * 三道闸照抄 `feed.ts`（同一目录、同一批坑）：
 *  - 软链拒绝：同 uid 可以预置软链把读引到任意文件
 *  - 非普通文件跳过：对 FIFO 调 `readFileSync` 会**永久阻塞**
 *  - 超限只读尾部：单文件 80MB 会把 RSS 打爆
 */
/**
 * 读一个**已知路径**的文件。
 *
 * 用 `O_NOFOLLOW` 一次打开、再 `fstat` 判类型 —— 而不是 `lstat` + `stat` + `read` 三趟：
 * 三趟之间目标可以被换掉（软链 → 任意文件、普通文件 → FIFO）。FIFO 一旦在 `open` 阶段
 * 被命中，`readFileSync` 会**永久阻塞**（实测），父进程直接挂死。
 * `O_NOFOLLOW` 命中软链时直接 ELOOP，不开。
 */
function readFileEntry(file: string, slot: string): BoardEntry | null {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		// ENOENT / ELOOP（软链）是预期路径；EACCES 之类要留痕
		if (code !== "ENOENT" && code !== "ELOOP") {
			logMechanismError("board-read", err, { detail: { file, slot } });
		}
		return null;
	}
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile()) return null; // FIFO / socket / 目录
		if (st.size === 0) return { slot, body: "", truncated: false, bytes: 0 };

		// 超限只读**头部**：黑板是一篇结论文档（标题/结论在前，细节在后），
		// 而 `clipChars` 本来也只取前 2000 字 —— 读尾部等于把结论丢掉。
		// （feed 相反：那是时间线，最新的在尾部。）
		const want = Math.min(st.size, READ_MAX_BYTES);
		const buf = Buffer.alloc(want);
		fs.readSync(fd, buf, 0, want, 0);
		const clipped = clipChars(buf.toString("utf8"));
		return {
			slot,
			body: clipped.body,
			truncated: clipped.truncated || st.size > READ_MAX_BYTES,
			bytes: st.size,
		};
	} catch (err) {
		logMechanismError("board-read", err, { detail: { file, slot } });
		return null;
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			/* 已关闭 */
		}
	}
}

export function readSlot(root: string, runId: string, slot: string): BoardEntry | null {
	return readFileEntry(slotPath(root, runId, slot), slot);
}

/**
 * 读整块板。按文件名排序（`slot` 里带角色名，顺序只影响可读性，不影响语义）。
 *
 * 只读 `.md`：用户在目录里丢的 `.DS_Store` / 临时文件不该进摘要。
 *
 * 生产消费者：`subagent_continue` 带 `board` 参数时（方案 §2.1 的中继 Round N）。
 * 这里踩过四个坑（`O_NOFOLLOW` 防软链、FIFO 会永久阻塞、`readdir` 的文件名不能反推
 * 消毒后的路径、超限只读头部）—— 改它之前先读那段历史。
 */
export function readBoard(root: string, runId: string): BoardEntry[] {
	let names: string[];
	try {
		names = fs.readdirSync(boardDir(root, runId));
	} catch {
		return []; // 目录不存在 = 没建过板
	}
	const out: BoardEntry[] = [];
	for (const name of names.filter((n) => n.endsWith(".md")).sort()) {
		// **不能**拿文件名反推 slot 再走一遍 `slotFile()`：消毒是**有损**的
		// （中文/空格 → `_`），反推出来的路径跟磁盘上的不是同一个 —— 结果是
		// 中文名文件静默读不到，或者两个不同文件被映射到同一个路径而内容错配。
		// 文件名本身就是真相：直接读它，slot 取 `去 .md` 的原名。
		const e = readFileEntry(path.join(boardDir(root, runId), name), name.slice(0, -3));
		if (e) out.push(e);
	}
	return out;
}

/**
 * 拼给某一轮的摘要：**跳过自己那一节**（否则 Round 2 变成自问自答），总预算封顶。
 *
 * 自己的节靠 `excludeSlot` 精确排除。**不能按角色名排** —— 并行批里两个 `worker`
 * 是合法的，按名字排会把别人的结论一起排掉。
 *
 * 消费者：中继（`subagent_continue` 的 `board` 参数）。预算按剩余节数均分，
 * 不是先到先得 —— 否则 4 人批第一节就吃光，后面静默消失。
 */
export function boardDigest(
	entries: BoardEntry[],
	opts: { excludeSlot?: string; maxBytes?: number; expectedSlots?: string[] } = {},
): string {
	const budget = opts.maxBytes ?? DIGEST_MAX_BYTES;
	const shown = entries.filter((e) => e.slot !== opts.excludeSlot && e.body.trim().length > 0);

	// **没人交，但本该有人交** —— 必须说出来，不能返回空串。
	//
	// 这个盲区是实测撞出来的：纯只读角色（没有 write / bash）写不了板，它的结论
	// 只存在于自己的回复里。中继时别人收到的 digest 里没有它，而模型不会说「我没
	// 看到他的意见」，它会顺着 task 的暗示**自己编一个**（真实发生：reviewer 声称
	// 「planner 的方案已解决两个风险」，而板上根本没有 planner 的文件）。
	const missing = (opts.expectedSlots ?? []).filter(
		(s) => s !== opts.excludeSlot && !shown.some((e) => e.slot === s),
	);
	const missingNote = missing.length
		? `（以下成员**没有提交结论**，不要假设他们的观点：${missing.join("、")}）`
		: "";
	if (shown.length === 0) return missingNote;

	// **预算按节均分**，不是先到先得。
	//
	// 先到先得在真实尺寸下会残：写侧单节上限是 2000 **字符**（中文 6000 **字节**），
	// 而预算是 8192 **字节** —— 4 人批排掉自己还剩 3 节，第一节就把预算吃光，后两节
	// 被静默丢掉（实测只带出 1 节，中继拿到的是「只有一个人发言」的假象）。
	//
	// 预留尾注的空间，否则「封顶提示」本身会把总长顶过预算
	// 预留尾注的空间，否则「封顶提示」本身会把总长顶过预算
	const RESERVE = 120;
	const bodyBudget = budget - RESERVE;
	const parts: string[] = [];
	let used = 0;
	let cutCount = 0;
	let left = shown.length;
	for (const e of shown) {
		const head = `### §${e.slot}\n`;
		const headBytes = Buffer.byteLength(head, "utf8");
		// 每节的正文额度 = **剩余预算 ÷ 剩余节数**，再扣标题与截断后缀。
		// 用 `bodyBudget - used` 而不是固定的 share：前面短节没用完的余量要**退还给**
		// 后面的长节（原来写成 `min(share - head, ...)`，硬上限不退余量，实测
		// 「一节 10 字节 + 一节 6000 字节」时短节白白占着 4000 字节没人用）。
		const room = Math.floor((bodyBudget - used) / Math.max(1, left)) - headBytes - 4;
		left--;
		if (room < 32) {
			cutCount++; // 连几个字都放不下
			continue;
		}
		const { body, cut } = clipBytes(e.body.trim(), room);
		if (cut) cutCount++;
		const block = head + body + (cut ? " …" : "");
		parts.push(block);
		// **记实际拼进去的字节**（含「 …」的 4 字节与分节符 2 字节）。
		// 原来按 `headBytes + body + 2` 分段加，漏了截断后缀 —— 每节少记 4 字节，
		// 累积到 N≥18 就顶破预算（实测 N=31 超 54 字节）。
		used += Buffer.byteLength(block, "utf8") + 2;
	}
	if (cutCount > 0) {
		// 必须说一声：静默截断会让读者以为「这些就是全部内容」
		const kb = budget >= 1024 ? `${Math.round(budget / 1024)}KB` : `${budget}B`;
		parts.push(`（摘要 ${kb} 封顶，${cutCount} 节被截断或略去）`);
	}
	if (missingNote) parts.push(missingNote);
	return parts.join("\n\n");
}

/** 按**码点**切到不超过给定字节数。不能先按字节切再 decode（会切出 U+FFFD）。 */
function clipBytes(s: string, maxBytes: number): { body: string; cut: boolean } {
	if (Buffer.byteLength(s, "utf8") <= maxBytes) return { body: s, cut: false };
	let out = "";
	let used = 0;
	for (const ch of s) {
		const n = Buffer.byteLength(ch, "utf8");
		if (used + n > maxBytes) break;
		out += ch;
		used += n;
	}
	return { body: out, cut: true };
}

/**
 * 注入给子 agent 的约定。**静态文本**（不含轮次、不含「回应谁」）。
 *
 * 为什么必须静态：这是 `--append-system-prompt` 的内容，而 system prompt **每轮重发**。
 * 静态追加在末尾可以命中前缀缓存（只付尾部增量）；一旦逐轮变化，每轮要重算上万 token
 * （最长的角色 prompt 有 40908 字节）。
 */
export function boardDirective(root: string, runId: string, slot: string): string {
	const dir = boardDir(root, runId);
	const mine = slotPath(root, runId, slot);
	return [
		`本次派活与你并行的还有其它角色，各自独立工作。`,
		// 诚实版：并行成员几乎同时启动，开工那一刻板上是空的。原来写「开工前先 read」
		// 等于让模型去读一个空目录（烧 token + 给人「机制在工作」的错觉），
		// 而且会诱导它去看别人 —— 而并行批的真实用法（对抗式评审）恰恰要求互相看不见。
		`\`${dir}\` 里是同批其它成员各自的结论文件（他们也在同一时刻开工，多数时候你收工时才有内容）。`,
		`如果你收工前发现别人已经写了、且你的结论与他冲突，可以 read 一下再定稿；读不到是常态，直接输出你的结论。`,
		`收工时把你自己的结论写进 \`${mine}\`（只写这个文件，别动别人的），控制在 2KB 以内：有 write 工具就用它；`,
		`只有 bash 就用 \`cat > 该路径 <<'EOF'\` 重定向；两者都没有（纯只读角色）就跳过写盘，直接把结论放在回复里。`,
		`写不进去（目录不存在 / 无权限 / 磁盘满）也跳过，不要重试。`,
	].join("\n");
}

/** 目录内最新文件的 mtime。目录自身的 mtime 只在增删条目时变，追加不改它。 */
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
			newest = Math.max(newest, fs.lstatSync(path.join(dir, n)).mtimeMs);
		} catch {
			/* 并发删除 */
		}
	}
	// 空目录（刚建、还没人写）要退回目录自身的 mtime —— 否则 0 < cutoff，
	// 一块刚建的空板会被立刻清掉（测试抓到的）
	if (newest === 0) {
		try {
			newest = fs.lstatSync(dir).mtimeMs;
		} catch {
			/* 已不存在 */
		}
	}
	return newest;
}

/**
 * 清 24h 前建的板。由 `runs.ts` 的 `pruneRunFiles` 调一次（调度权单点在 runs）。
 *
 * **不能靠 `pruneRunFiles` 的 `_` 前缀规则**：那条规则是「下划线一律跳过」，`_board`
 * 是目录，会被整目录跳过 —— 不加这个函数就是永久堆积。
 */
export function pruneBoards(root: string, cutoffMs: number): void {
	const dir = path.join(root, BOARD_DIRNAME);
	// `_board` 自身必须是真目录：`readdirSync` 会**跟随软链**，随后里面的真目录会被
	// `rmSync(recursive)` 整棵删掉（实测：`_board -> victim` 时 victim/xxx 被删）。
	// 内层那道 lstat 挡不住这一层。
	let root0: fs.Stats;
	try {
		root0 = fs.lstatSync(dir);
	} catch {
		return; // 没建过板
	}
	if (root0.isSymbolicLink() || !root0.isDirectory()) return;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		const full = path.join(dir, name);
		try {
			const st = fs.lstatSync(full);
			// 只认真目录：软链不跟（否则 rmSync 会删到别处）
			if (st.isDirectory() && !st.isSymbolicLink()) {
				// 用**目录内最新文件**的 mtime，不用目录自身的：
				// 往已有文件里写不会更新目录 mtime，会把刚写完的板判成过期
				if (newestMtime(full) < cutoffMs) fs.rmSync(full, { recursive: true, force: true });
				continue;
			}
			// 根下散文件（`verifier#2.md` 这种）：子 agent 没按约定写进 runId 子目录、
			// 落在根上的孤儿结论。board 文件里是子 agent 的原始结论，不清理就是
			// 永久 644 敏感残留。只删**过期**的普通文件（同样按 mtime 判），软链不碰。
			if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoffMs) {
				fs.unlinkSync(full);
			}
		} catch {
			/* 并发删除 / 权限 */
		}
	}
}

/**
 * 中继的决策：要带给下一个人什么。
 *
 * 抽成纯函数是因为这里**三个分支全是静默的**，而它们都会让模型拿到错的输入：
 *
 * 1. 板是空的 → 原来直接返回原 task。模型看到 `note` 为空（正常中继时非空），
 *    但没有任何一句话告诉它「你要的中继没发生」。
 * 2. 查不到自己在板上的槽位 → `excludeSlot` 是 undefined，于是**自己写的也会被
 *    当成别人的结论**带进去。
 * 3. 有成员该交却没交 → `boardDigest` 已经会明说（那条不是静默的）。
 *
 * 第二种是 `missing_input_becomes_fabricated_input` 的镜像：不是缺输入，是**输入
 * 冒充了别人**。
 */
export function relayPlan(i: {
	task: string;
	board?: string;
	entries: BoardEntry[];
	/** 自己在这块板上的槽位。查不到就是 undefined —— 见上面第 2 条。 */
	ownSlot?: string;
	expectedSlots: string[];
}): { task: string; note: string } {
	if (!i.board) return { task: i.task, note: "" };
	// 查不到自己的槽位时**仍然下发 digest**，只是加一句警告。
	// 旧行为就是照发、只是不排自己那节 —— 一版改成「不发 digest 只发警告」是回归：
	// continue 一个台账里没有 boardSlot 的旧 run 时，中继会静默变成无操作。
	const warn = i.ownSlot
		? ""
		: "\n\n[中继：这次没找你在板上的槽位，排不掉你自己写的那节 —— 板里可能含你自己的内容，别当成别人的意见]";
	const digest = boardDigest(i.entries, { excludeSlot: i.ownSlot, expectedSlots: i.expectedSlots });
	if (!digest) {
		// 板空 / 全过期。**必须说话** —— 静默返回原 task 时模型会以为中继生效了。
		return {
			task: i.task,
			note: "\n\n[中继：这块板是空的，没有其他成员的结论可带 —— 不要假设他们的观点]",
		};
	}
	return {
		task: `${i.task}\n\n---\n其他成员的结论（只回应有冲突/有补充的点，不要重复它们）：\n\n${digest}`,
		note: `${warn}\n\n[中继：已把其他成员的结论一并带给它]`,
	};
}
