/**
 * 结果模型与结局判定。**零 I/O**：不读盘、不碰 process.env、不 import 任何兄弟模块。
 *
 * 抽出来的理由：三个下游模块（render / notify / runs）只想拿「一次派活的结果长什么样」，
 * 却原来得跟「目录发现 + frontmatter 解析 + fs 遍历」绑在同一个文件上。这是本仓
 * 最稳定的一层 —— 团队怎么发现会变，结果怎么判很少变。
 */
import type { Message } from "@earendil-works/pi-ai";

export type AgentScope = "user" | "project" | "both";

/** 子进程 stderr 的内存驻留上限。与落盘 `slice(-4000)` 同值 —— 超过就没人读了。 */
export const STDERR_CAP = 4000;
/** 子进程输出行缓冲的单项上限（不带换行的长块不能无限拼）。 */
export const STDOUT_LINE_CAP = 8 * 1024 * 1024;
/** `SingleResult.messages` 的条数上限。消费方向全是从末尾找，所以只留尾。 */
export const MESSAGES_CAP = 200;

/**
 * 最后一条 assistant 消息里的**全部**文本段（按顺序拼接）。空 = 没有任何结论。
 *
 * 只取第一段是错的：一条消息里的 text 可以分多段（先结论后补充、或工具调用前后各一段），
 * 只留第一段会把后面的内容静默丢掉，而 `output` 是主 agent 唯一能看到的东西。
 * 现网 400 个会话抽样里还没出现过多段（所以这条不是已知损失，是防止将来的静默丢内容）。
 */

/**
 * 追加并只保留尾部 `cap` 个码元。
 *
 * 为什么是尾部：stderr 的读取方（落盘 `slice(-4000)`、启动失败取头部 300）都只看尾部/短文本，
 * 内存里留全量只有峰值开销没有观测收益。
 *
 * ⚠ 启动失败那条取的是**头部** 300 —— 只在 `turns === 0`（一个轮次都没跑完）时用，
 * 那类 stderr 是单条错误、远短于上限，所以保尾不会截掉它。
 */
export function appendCapped(prev: string, chunk: string, cap: number): string {
	const next = prev + chunk;
	return next.length > cap ? next.slice(-cap) : next;
}

/**
 * 只保留**头部** `cap` 个码元（到长度就不再追加）。
 *
 * 为什么还需要头部：`appendCapped` 只保尾，而启动失败的诊断看的是**第一行**
 *（`turns === 0` 时真正的原因在开头）。两份各留一小段，比把尾部上限做大便宜得多。
 */
export function appendHead(prev: string, chunk: string, cap: number): string {
	if (prev.length >= cap) return prev;
	return (prev + chunk).slice(0, cap);
}

/**
 * push 一条消息并只保留尾部 `cap` 条。
 *
 * **不保留首条**：`messages` 里只有 assistant / toolResult，任务文本在 `SingleResult.task`，
 * 从不进这个数组 —— 保住首条只会在展开态里造成「toolCall 在、对应 toolResult 被丢」的错位。
 * 所有消费方（`getFinalOutput` / `getDisplayItems` / 倒序找 assistant）都从末尾找。
 */
export function pushMessageCapped<T>(list: T[], msg: T, cap: number): void {
	list.push(msg);
	if (list.length > cap) list.splice(0, list.length - cap);
}

/**
 * 行缓冲追加：切出完整行，余下的半行留在 buffer 里；但半行也有上限。
 *
 * 为什么需要上限：子进程可能输出不带换行的长块（二进制、超长单行），
 * `buffer += ...` 就无限涨，而且**没有任何落盘出口能看出来**。
 */
export function appendLineCapped(
	prev: string,
	chunk: string,
	cap: number,
): { buffer: string; lines: string[]; overflowed: boolean } {
	const next = prev + chunk;
	const parts = next.split("\n");
	const buffer = parts.pop() ?? "";
	if (buffer.length > cap) {
		// 尾部的半行超上限：它是垃圾（二进制 / 超长单行），丢掉。
		// 同一块里**前面那些完整行仍然要处理** —— `prev` 进入时必然 ≤ cap
		//（上一轮超限时已经清空），所以 `parts` 里没有跨轮的残渣。
		return { buffer: "", lines: parts, overflowed: true };
	}
	return { buffer, lines: parts, overflowed: false };
}

export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		const texts = msg.content.filter((p) => p.type === "text").map((p) => p.text);
		if (texts.length > 0) return texts.join("\n\n");
	}
	return "";
}

/** `isFailedResult` 需要的字段。`SingleResult` 结构上满足它。 */
export interface FailureProbe {
	exitCode: number;
	stopReason?: string;
	timedOut?: boolean;
	messages: Message[];
}

/**
 * 成功还是失败。规则比看上去绕，所以单拎出来测：
 *  - `exitCode === -1` 是占位结果（后台刚派出、详情面板要用），不是失败
 *  - **撞了墙钟但有实质输出 → 算完成**。宽限期让它跑完的那种，`stopReason`
 *    会是 `timeout`/`error` 而不是 `end`，只看 `end` 会把「明明给了答案」判成失败
 *  - 其余看退出码与 stopReason
 */
export function isFailedResult(result: FailureProbe): boolean {
	if (result.exitCode === -1) return false;
	if (result.timedOut) {
		if (result.stopReason === "end") return false;
		if (getFinalOutput(result.messages).trim()) return false;
	}
	return (
		result.exitCode !== 0 ||
		result.stopReason === "error" ||
		result.stopReason === "aborted" ||
		result.stopReason === "timeout"
	);
}

/**
 * `errorMessage` 的人话化。只处理一种：用户主动中断时的 abort 文案。
 *
 * 拼成「失败 Request was aborted.」读着像程序错了，而它其实是人的动作（Ctrl-C /
 * `subagent_continue` 的中止信号）。其余（`Request timed out.` / `404: ...` /
 * `Connection error.`）原样保留 —— 那些才是真的要知道的字。
 *
 * **正则是整句锚定的，不是 includes**：`tool aborted by peer`、
 * `Operation aborted unexpectedly mid-stream` 这类真原因不能被误伤。
 *
 * 覆盖的六种形态都从 pi 宿主 dist 与真实台账里抽出来的，不是猜的：
 *  - `Request was aborted.`   —— pi `APIUserAbortError` 默认值（**带句号**）
 *  - `The operation was aborted[.]` —— undici `AbortError` / `DOMException` 默认值
 *  - `This operation was aborted` / `Operation aborted` / `Request aborted`
 *  - `Aborted` —— `RetrySleepAbortError`
 *  - `Request aborted by user` / `by client`
 *  - `Aborted after N retry attempt(s)` —— 实测台账里有 3 条
 *
 * 放这里而不是 `index.ts`：`index.ts` 是扩展入口（import 就注册工具），纯函数放
 * 那里没法被单测直接断言，只能靠源码文本锁。
 */
export function describeErrorReason(message: unknown): string | undefined {
	// 台账是**外部可写的磁盘 JSON**（`readStoredOutput` 只校验 sessionId），
	// 手改 / 旧版本写坏的 `.out.json` 会让 `message?.trim` 直接抛，
	// 而调用方在 `subagent_collect` 里 —— 一个坏文件能让整个 collect 挂掉。
	if (typeof message !== "string") return undefined;
	const text = message.trim();
	if (!text) return undefined;
	if (ABORT_MESSAGE.test(text.replace(/[.。]\s*$/, ""))) return "已中断";
	return text;
}

/** 整句匹配的 abort 家族。尾部句号先被剥掉，所以这里不用带 `\.?`。 */
const ABORT_MESSAGE =
	/^(?:(?:this |the )?(?:request |operation )?(?:was )?aborted(?: by (?:user|client))?|aborted after \d+ retry attempts?)$/i;

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "package" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	/** 实际传给子进程的档位（clamp 前的请求值）。给人看「这次跑的是哪一档」。 */
	thinkingLevel?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
	/** 落盘会话 ID，续跑的钥匙 */
	sessionId?: string;
	/** 会话所属 cwd。与 sessionId 绑定，两者任一不符都会导致续跑失忆 */
	cwd?: string;
	/** 超时被终止 */
	timedOut?: boolean;
	/**
	 * 已在批内登记但**并发池还没轮到它**（P5）。
	 *
	 * `exitCode === -1` 同时表示「已 spawn 在跑」与「还在排队」，界面画同一个 ⏳ ——
	 * 并发默认 2、派 4 个时，4 个 ⏳ 看起来像「4 个都在跑」，反过来也让人以为
	 * 「漏派了」。这个字段把两者分开（真 spawn 后清掉）。
	 */
	queued?: boolean;
	/** 之前失败过、本次成功（续跑接上）。播报据此选「恢复」提示音。 */
	recovered?: boolean;
	/** 正在执行的工具（结束即清空）。给 TUI 显示「现在在跑什么」。 */
	lastTool?: string;
	/**
	 * 最后一个**执行完**的工具，不清空。
	 *
	 * `lastTool` 在 `tool_execution_end` 就被清掉，而终态写入在这之后 ——
	 * 于是台账里的 `lastTool` 永远是空的（实测 108 条 0 命中）。要回答
	 * 「它死在第几步」需要这个不清的副本。
	 */
	lastToolDone?: string;
	/** 本次运行终结的时刻。交付去重靠它 —— 续跑会换一个新的值 */
	finishedAt?: number;
	/** 最后一次有活动的时刻 */
	lastActivityAt?: number;
	/** 已完成的工具调用次数 */
	toolCalls?: number;
	/** 因「还在干活」续了几轮。展现在结果正文里 —— 主 agent 靠它判断声明预算还算不算数。 */
	extended?: number;
	/** 本次尝试声明的单轮预算（ms）。与 `elapsedMs` 一起让「超了多少」自解释。 */
	declaredTimeoutMs?: number;
	/** 本次尝试的实际墙钟（ms），不含续跑前的空档。 */
	elapsedMs?: number;
	/**
	 * 收到过 assistant 流式输出（`message_update`）。卡死判据用它区分
	 * 「真冷启动」与「已开始产出后静默」——见 `stuck.ts` 的 `hasProgress`。
	 */
	sawStream?: boolean;
	/**
	 * 此刻有几个工具在跑。**并行工具下唯一正确的忙闲信号** —— `lastTool` 会被
	 * 先结束的那个清空（`start(A) start(B) end(A) end(B)`），而 B 还在跑。
	 * 老台账没有这个字段 → 回落 `lastTool`（见 `toolBusyNow`）。
	 */
	inflightCount?: number;
	/**
	 * D3b：此刻在跑的每个工具（按 `toolCallId` 建键）。**只给显示用** —— footer 焦点段与
	 * status 详情行靠它在 `end(A)` 后继续印「B 名 + B 自己的已跑时长」。
	 * 忙闲 / 判卡 / 占位释放**不许读它**，那些只认 `inflightCount` 与 `lastEventTs`。
	 */
	inflightTools?: InflightTool[];
}

/**
 * 毫秒 → 「26s / 20m / 1h02m」。与 `runs.ts` 的 `formatElapsed` 同口径，
 * 但 `result.ts` 是零 I/O、零本仓依赖的一层，不能 import 它 —— 那会造环。
 */
export function formatMillis(ms: number): string {
	const total = Math.round(ms / 1000);
	if (total < 60) return `${total}s`;
	const m = Math.floor(total / 60);
	if (m < 60) return total % 60 === 0 ? `${m}m` : `${m}m${String(total % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/**
 * 续命注记：续了几轮、声明预算多少、实际用了多久。
 *
 * 为什么不能用分钟四舍五入：探针派活（`timeoutMs: 4000`）会印成「声明预算 0 分钟/轮，
 * 实际用时 0 分钟」；默认 20 分钟续一轮后收尾则会印成两个相等的「20 分钟」——
 * 「已续 1 轮」却两个数一样，正好把这句提示变成废话（实测样本 `<run-id>`）。
 */
export function budgetNote(r: { extended?: number; declaredTimeoutMs?: number; elapsedMs?: number }): string {
	if (!r.extended) return "";
	const declared = r.declaredTimeoutMs ? formatMillis(r.declaredTimeoutMs) : "未记录";
	const actual = r.elapsedMs ? formatMillis(r.elapsedMs) : "未记录";
	return `\n\n[已续 ${r.extended} 轮：声明预算 ${declared}，实际用时 ${actual}（预算不是硬上限）]`;
}

export interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
	/** 后台派活：占位结果永远 exitCode=-1，UI 文案要说清「已派出、完成会推回」。 */
	background?: boolean;
	/** 本批被用户插话抢占转后台（部分结果）。UI 文案要说「非失败」。 */
	preempted?: boolean;
	/** chain 的总步数。未跑的步不在 `results` 里，靠它判断「是否已到尾」。 */
	totalSteps?: number;
}

/**
 * 此刻有没有工具在跑。
 *
 * **为什么需要它而不是直接看 `lastTool`**：并行工具下宿主事件序是
 * `start(A) start(B) end(A) end(B)`（`extensions.md:792-796`；实测是**完成序**，谁先完成谁先 end，见 D3b），`end(A)` 会把
 * `lastTool` 无条件清空 —— 而 B 还在跑。三个后果：判卡误报、超时 `busy` 判错
 *（少续命一轮）、写范围占位从 85 分钟缩到 10 分钟（B 还在写文件时放行 → 真撞车）。
 *
 * **不改 `lastTool` 语义**：它还兼着老台账 footer 的回落与 `lastToolDone` 的终态折叠，改了会打掉
 * `render.ts` 的「`lastEventTs` 非空时就是该工具开始时刻」不变量（会印 `bash 0s`）。
 * `inflightCount` 是新增的**并行正确**信号，老台账没有就回落 `lastTool`。
 */
export function bumpInflight(prev: number | undefined, delta: 1 | -1): number {
	// 从没开过工具时收到 end（事件丢失 / 乱序）不写 0：写 0 会让 `toolBusyNow`
	// 不再回落 `lastTool`，把「工具其实还在跑」判成不忙。
	if (prev === undefined && delta < 0) return 0;
	return Math.max(0, (prev ?? 0) + delta);
}

export function toolBusyNow(r: { inflightCount?: number; lastTool?: string }): boolean {
	return r.inflightCount !== undefined ? r.inflightCount > 0 : Boolean(r.lastTool);
}

/** 一个在跑的工具。`id` 是事件的 `toolCallId` —— 同名并行（两个 bash）只有它分得开。 */
export interface InflightTool {
	id: string;
	name: string;
	startedAt: number;
}

/**
 * D3b：工具开始时登记。**不可原地 push**：`liveRuns` 里的快照与 `currentResult` 共用同一个
 * 数组引用，原地改会把「上一份快照」一起改掉。同 id 重复 start 只留最后一份。
 */
export function addInflight(prev: readonly InflightTool[] | undefined, id: string, name: string, at: number): InflightTool[] {
	return [...(prev ?? []).filter((t) => t.id !== id), { id, name, startedAt: at }];
}

/** D3b：工具结束时按 id 移除；空了归一成 `undefined`（与老台账同形）。 */
export function dropInflight(prev: readonly InflightTool[] | undefined, id: string): InflightTool[] | undefined {
	const rest = (prev ?? []).filter((t) => t.id !== id);
	return rest.length ? rest : undefined;
}

/** 事件里的工具名（三种写法，与 index.ts 取 `lastTool` 同口径）。 */
function toolNameOf(event: any): string | undefined {
	const n = event?.toolName ?? event?.name ?? event?.tool?.name;
	return typeof n === "string" && n ? n : undefined;
}

/**
 * D3b：`tool_execution_start` 对 `inflightTools` 的**全部**处理，调用点只剩一行赋值。
 *
 * 守卫（缺 id / 缺名不登记）放这里而不是调用点：放在调用点时 `if (false)` 这类变异
 * 全量 1000 pass 照样活（事后审查 qa-lead 实测）—— 源码子串断言只认表达式还在不在。
 */
export function inflightOnStart(prev: readonly InflightTool[] | undefined, event: any, at: number): InflightTool[] | undefined {
	const id = event?.toolCallId;
	const name = toolNameOf(event);
	if (typeof id !== "string" || !id || !name) return prev ? [...prev] : undefined;
	return addInflight(prev, id, name, at);
}

/**
 * D3b：`tool_execution_end` 的全部处理。`countAfter` 是 `bumpInflight` **之后**的计数：
 * 归零就整个清（兜住 id 对不上留下的残留）。缺 id 时按名字删最早的那个 —— pi 实测三种
 * 事件都带 `toolCallId`，这是防御：同名并行时可能删错，但比让已结束的工具一直霸占显示强。
 */
export function inflightOnEnd(prev: readonly InflightTool[] | undefined, event: any, countAfter: number | undefined): InflightTool[] | undefined {
	if (countAfter === 0) return undefined;
	const id = event?.toolCallId;
	if (typeof id === "string" && id) return dropInflight(prev, id);
	const name = toolNameOf(event);
	if (!prev?.length) return undefined;
	let idx = -1;
	for (let i = 0; i < prev.length; i++) {
		if (prev[i]!.name === name && (idx < 0 || prev[i]!.startedAt < prev[idx]!.startedAt)) idx = i;
	}
	if (idx < 0) return [...prev];
	const rest = prev.filter((_, i) => i !== idx);
	return rest.length ? rest : undefined;
}

/**
 * 「有工具正在执行」—— **唯一判据**，两个消费者共用：
 * 超时续命（`decideTimeoutAction` 的 `busy`）与卡死检测（`isStuckNow` 的 `toolBusy`）。
 *
 * 入参是「忙不忙」布尔而不是 `lastTool`：并行工具下 `lastTool` 会被先结束的那个清掉，
 * 用 `toolBusyNow(...)` 算出来再传进来（见它上面的注释）。
 *
 * 必须带上限：光凭「忙」不证明工具还在动。卡在 `poll()` 的 python、等 stdin 的
 * 脚本、被 SIGSTOP 的子进程都会让它永久为真。2026-11-12 实测：一条 `python3 … --help | head -20`
 * （脚本没 argparse，实际整跑全套变异）跑了 82 分钟，状态栏全程绿点，告警一次没响 —— 同时
 * 超时体系还在「有工具在跑，继续续命」。
 *
 * `ceilingMs` 就是派活方声明的单轮预算（`timeoutMs`）：一个工具花光整轮预算 = 可疑。
 * `undefined`（老台账 / 调用方没传）时退回旧行为 —— 不过这本身是个保守选择题，不是正确性。
 */
export function toolInProgress(busy: boolean, idleMs: number, ceilingMs?: number): boolean {
	return busy && (ceilingMs === undefined || idleMs < ceilingMs);
}

/**
 * 撞墙钟时该续命还是该收尾。
 *
 * 抽成纯函数是因为这段是 4.1 的核心行为（有进展就续命、到顶摘 subagent*），
 * 而它原来只有一次真机测试撑着（timeoutMs=6000 + sleep 8 → 跑 17 秒后
 * stopReason=None）。三个边界只能靠读代码：busy 必续、续满必收、
 * idle 刚好等于 idleJudge 时走哪边。
 */
export function decideTimeoutAction(i: {
	/** 有工具正在执行（长 bash / 长构建期间没有事件，不能当空闲）。**必须用 `toolInProgress` 算** ——
	 * “lastTool 非空”本身不算，那对永不返回的工具是永真的。 */
	busy: boolean;
	/** 距离最后一次事件的毫秒数 */
	idleMs: number;
	/** 已经续过几轮 */
	extensions: number;
	maxExtensions: number;
	/** 判「还有进展」的静默窗口 */
	idleJudge: number;
}): "extend" | "grace" {
	const looksActive = i.busy || i.idleMs < i.idleJudge;
	return looksActive && i.extensions < i.maxExtensions ? "extend" : "grace";
}

/**
 * 静默判据窗口：基准窗口与 `timeoutMs/4` 取小。
 *
 * 超时续命（`decideTimeoutAction`）与卡死检测（`stuckInfo`）**用同一个比例**：
 * 各写一份的话，短 timeoutMs（30 秒那种）下会一边判「还在干活」、一边判
 * 「卡住了」，自相矛盾；而基准值 5 分钟对 30 秒超时毫无意义 —— 到点了都还没
 * 静默够 5 分钟，stuck 永远不触发。
 *
 * 注意两边**不是同一个数**：`stuckInfo` 还会再套一层「至少 2×台账写盘间隔」的地板
 * （盘上的 `lastEventTs` 只能随节流写更新，窗口比写盘间隔短时「静默」有一半是延迟），
 * 所以 `timeoutMs < 16s` 时卡死判据比超时判据更保守。方向是多报不如少报。
 */
export function idleWindowMs(timeoutMs: number, baseMs: number): number {
	return Math.min(baseMs, timeoutMs / 4);
}

/**
 * 全零用量模板。**每次用都要 `{ ...EMPTY_USAGE }` 拷贝**，不能直接赋引用 ——
 * `currentResult.usage` 是累加用的（`usage.turns++` / `usage.input += ...`），
 * 共享同一个对象会让多个任务互相污染。
 *
 * 也别 `Object.freeze` 它：第一版冻了，结果第一次 `usage.turns++` 就
 * `TypeError: Cannot assign to read only property`，整个派活在事件流里崩掉。
 */
export const EMPTY_USAGE: UsageStats = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0,
	contextTokens: 0,
	turns: 0,
};

/**
 * 构造「派活之前就失败」的结果（unknown-agent / cwd-missing / children-limit）。
 *
 * 这三处原来各自写一个 15 行的对象字面量，字段一模一样、只有 stopReason 与
 * 文案不同。抽出来之后早退路径只剩「记日志 + 落盘 + return」三行。
 */
export function failureResult(i: {
	agent: string;
	agentSource: SingleResult["agentSource"];
	task: string;
	cwd: string;
	sessionId: string;
	step?: number;
	/** unknown-agent / cwd-missing / children-limit */
	stopReason: string;
	reason: string;
}): SingleResult {
	return {
		agent: i.agent,
		agentSource: i.agentSource,
		task: i.task,
		exitCode: 1,
		cwd: i.cwd,
		sessionId: i.sessionId,
		messages: [],
		stderr: i.reason,
		usage: { ...EMPTY_USAGE },
		step: i.step,
		stopReason: i.stopReason,
		errorMessage: i.reason,
	};
}

/**
 * 一次派活的收尾判定：这一趟算成功、失败，还是「续跑接上了」。
 *
 * 抽出来的是**判定**，不是副作用（写台账 / 写 .out.json / 播报仍留在调用方）。
 * 三条容易错的规则都在这里：
 *  - spawn 起不来时 `stopReason` 必须跟着设成 error，否则 `describeFailure`
 *    走 stopReason 分支，仍对模型说「退出码 1」
 *  - 撞墙钟但最后一条 assistant 以 `end` 收尾 → 不算超时（宽限期救回的那种）
 *  - 失败过又成功 → `recovered`，不能混进一次性的 `done`（播报要选「恢复」提示音）
 */
export function classifyOutcome(i: {
	result: SingleResult;
	spawnError?: Error;
	timedOut: boolean;
	wasAborted: boolean;
	/** 上一次这条任务线的状态。undefined = 第一次跑；"done" = 上次就成功了 */
	priorStatus?: string;
}): {
	/** 写进台账的 stopReason；正常结束为 undefined */
	stopReason?: string;
	status: "done" | "recovered" | "failed";
	output: string;
	/** 需要回填到 result 上的字段 */
	patch: Partial<Pick<SingleResult, "errorMessage" | "stopReason" | "timedOut" | "recovered">>;
} {
	const r = i.result;
	const patch: Partial<Pick<SingleResult, "errorMessage" | "stopReason" | "timedOut" | "recovered">> = {};

	if (i.spawnError) {
		patch.errorMessage = `子进程起不来：${i.spawnError.message}`;
		patch.stopReason = "error";
	}
	if (i.timedOut) {
		patch.timedOut = true;
		const lastAssistant = [...r.messages].reverse().find((m) => m.role === "assistant");
		// pi 的 StopReason 类型里没有 "end"，但它正常收尾时确实写这个值
		patch.stopReason = (lastAssistant?.stopReason as string | undefined) === "end" ? "end" : "timeout";
	} else if (i.wasAborted) {
		patch.stopReason = "aborted";
	}

	const merged: SingleResult = { ...r, ...patch };
	const failed = isFailedResult(merged);
	// 必须用 merged.errorMessage，不是 patch 的：patch 只在 spawnError 分支被赋值，
	// 而 errorMessage 还有第二个来源 —— 子 agent 的 assistant 消息自带（如 API 429，
	// 退出码 0）。用 patch 会让这类失败在台账里 stopReason 变成 null。
	const stopReason = i.timedOut
		? "timeout"
		: i.wasAborted
			? "aborted"
			: merged.errorMessage
				? "error"
				: undefined;
	// 看「上一次的状态」而不是「累计失败次数」：成功过的会话再 continue 一次，
	// 用累计数会又标 recovered、又播「恢复」提示音，其实这次是干净的第一次成功。
	const status = failed ? "failed" : i.priorStatus && i.priorStatus !== "done" ? "recovered" : "done";
	patch.recovered = status === "recovered";
	return { stopReason, status, output: getFinalOutput(r.messages), patch };
}

/**
 * 「模型名解析失败」要不要自动重试一次。
 *
 * 背景（2026-10-25 实测事故）：5 次派活连续失败，stderr 全是
 * `Error: Model "provider-hr/group/flash-all" not found`，而 45 秒后**同一个模型
 * 同一个 agent 跑成功了**。根因是 动态切换后的 provider 探活超时只有 800ms，
 * 那几秒 provider 没注册上 —— 是**几十秒的竞态**，不是配置错。
 *
 * 为什么敢重试：`turns === 0` 意味着一个 assistant 轮次都没完成、一个工具都没
 * 调用 —— **零副作用**。重跑不可能重复写文件、不可能重复花钱调工具。
 * 反过来，只要跑过一轮就不重试，宁可让人去看日志。
 */
export function shouldRetryModelRace(r: SingleResult, resume: boolean | undefined, aborted: boolean): boolean {
	// 续跑时**绝不重试**：`resume:true` 的语义是「接着这个会话」，重试会起一个
	// 空会话 —— 上下文全丢却返回成功，原会话花掉的 token 与已做的调研一起作废。
	// `turns===0` 只保证本次 spawn 没副作用，不保证被续的那个会话没有。
	if (resume) return false;
	if (r.timedOut) return false;
	// 用户 Ctrl-C / 超时中止后不要再 spawn：`timeoutMs` 是单次预算，
	// 重试会让这条路径的墙钟翻倍，而且中止期间派活本来就没意义。
	if (aborted) return false;
	if ((r.usage?.turns ?? 0) > 0) return false;
	return /Model\s+"[^"]*"\s+not\s+found/i.test(r.stderr ?? "");
}

/**
 * 「一轮都没跑就死」的原因分类。
 *
 * 这类失败（`Model not found` / 扩展加载失败 / 命令不存在）走的是子进程自己
 * exit 1 的路径，`classifyOutcome` 给不出 stopReason —— 台账里是空的，
 * `describeFailure` 只能落到「退出码 1」这个没信息量的兜底，而真实原因
 * 其实就在 stderr 里。分个类让人一眼看懂。
 */
export function startupCause(r: SingleResult): string | null {
	if (r.usage.turns > 0) return null;
	const s = r.stderr ?? "";
	if (/Model\s+"[^"]*"\s+not\s+found/i.test(s)) return "模型不可用";
	if (/Failed to load extension/i.test(s)) return "扩展加载失败";
	if (/\bENOENT\b/.test(s)) return "命令或路径不存在";
	if (/\bEACCES\b/.test(s)) return "权限不足";
	if (/\bEADDRINUSE\b/.test(s)) return "端口被占用";
	return s.trim() ? "启动即退出" : null;
}
