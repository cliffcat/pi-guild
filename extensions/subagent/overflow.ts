/**
 * 溢出增量：老大要加人时，别被「槽满」这一道闸挡住。
 *
 * 背景：`MAX_CHILDREN` 默认 4。4 个员工正开着会，老板加一件「得找财务」的活，
 * 老大想新拉一个人 —— 没有空位，只能等。
 *
 * **只对 `children-limit` 一条闸放行。** 其余四个闸性质完全不同：
 *   - `cwd-missing`  路径不存在，放行也跑不起来
 *   - `unknown-agent` 角色名拼错，放行等于跑一个不存在的人
 *   - `writeScope` 跨批冲突，放了两个 agent 互相覆盖
 *   - `readOnly` / `MAX_DEPTH` 只读边界与嵌套层数，**绝对不能放**
 *
 * 放行前提是「确实有一批被抢占、正在后台跑」。没有抢占却想多开，照旧拒 ——
 * 那不是「加人」，是拿 8 个槽去跑 8 个 `bun test`。
 *
 * ⚠ 判据**不能**用 `childSlots.size - MAX_CHILDREN` 推导：抢占批次的槽由内层
 * finally 释放，批次结束后差额消失，但只要还有抢占批次在跑就该继续放行。
 * 必须是两张独立登记表（`preemptedBatches` + `overflowUsed`）。
 */

/** 溢出槽上限。2026-11-04 拍板 4（原 2 是防 pi 早期版本的高占用卡死，1.5.0 已修）。 */
// 刀 1（用户拍板）：本机性能有限，默认关溢出。单层硬上限 = MAX_CHILDREN 4。
// 要更多人显式 PI_SUBAGENT_OVERFLOW=4 opt-in —— 用主动选择换默认安全。
export const DEFAULT_OVERFLOW_LIMIT = 0;

/**
 * 按调用点读，不在模块级捕获 —— 模块级捕获后改 env 要重启进程。
 * `!== "0"` 同款坑：`Boolean("0")` 是 true。
 */
export function overflowLimit(): number {
	const raw = process.env.PI_SUBAGENT_OVERFLOW;
	// 空串 / 纯空白 → 用默认值。
	// shortcut: 默认值改成 0 之后，这条分支与 `Number("")=0` 结果相同，**无法从外部观测**，
	// 所以没有任何变异/断言能打死它（实测：删掉照样全绿）。保留它是因为默认值以后若改回非 0，
	// 这条就是唯一的分界线 —— 到那时补一条「空串必须落回新默认」的测试。
	if (raw === undefined || raw.trim() === "") return DEFAULT_OVERFLOW_LIMIT;
	if (raw === "0") return 0;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_OVERFLOW_LIMIT;
}

export interface OverflowInput {
	/** 当前常驻槽占用（`ChildSlots.size`，不含溢出） */
	slotsUsed: number;
	/** 常驻上限（`MAX_CHILDREN`） */
	maxChildren: number;
	/** 已被抢占、仍在后台跑的批次数（`preemptedBatches.size`） */
	preemptedBatches: number;
	/** 已用掉的溢出槽（`overflowUsed`） */
	overflowUsed: number;
	/** 溢出上限（`overflowLimit()`） */
	limit: number;
	/** 这一刀派活的槽类型。后台永远不借溢出槽（D5：保留位不能被后台吃光）。 */
	kind?: "foreground" | "background";
}

/**
 * 该不该给这一个派发放行。**纯函数**：所有输入都由调用方给，不读 env、不碰全局。
 *
 * 放行 = 槽已满 **且** 确有被抢占批次在跑 **且** 溢出槽没用完。
 * 槽没满时不该走这条路径（正常 acquire 就够），所以这里返回 false ——
 * 让调用方保持「先试正常槽、再试溢出」的两段式，语义更清楚。
 */
export function shouldOverflow(i: OverflowInput): boolean {
	// ⚠ 不需要单独判 `limit <= 0`：`overflowUsed` 恒 >= 0（归还处有 Math.max），
	// 所以 `overflowUsed < 0` 永远 false。多写一行反而是没人能打死的死代码。
	if (i.slotsUsed < i.maxChildren) return false;
	// 后台**永远不借溢出槽**（D5）：3 后台 + 1 前台时 `slotsUsed === maxChildren` 成立，
	// 后台一借就把「留给前台的那一格」吐出去，锁死又回来了。
	if (i.kind === "background") return false;
	if (i.preemptedBatches <= 0) return false;
	return i.overflowUsed < i.limit;
}

/** 溢出用尽时给用户的话 —— 必须说清是哪条闸、还剩什么出路。 */
export function overflowExhaustedReason(i: {
	maxChildren: number;
	limit: number;
	preemptedBatches: number;
}): string {
	return (
		`本轮子进程已达上限 ${i.maxChildren}，溢出槽也满了（${i.limit} 个，` +
		`当前 ${i.preemptedBatches} 个被抢占批次仍在后台跑）。` +
		`等一批回来、按 Ctrl+Option+K 或敲 /kill-subagents 停掉抢占批次，或减少并发。`
	);
}

/**
 * 容量读数：给主 agent 判断「能不能再加一个」的**真实数据**。
 *
 * ⚠ **macOS 上不给「可用内存 X GB」**：`os.freemem()` 在 Darwin 上只算纯空闲页，
 * 不算 inactive / speculative —— 实测同一时刻 0.09 GB（0.6%）vs 系统报 38%。
 * 主 agent 会永远看到「内存快爆了」，**比不给还坏**。要真读得解析 `vm_stat`，
 * 成本高且易碎。所以 Darwin 只给 loadavg + 进程数。
 */
export interface CapacityReading {
	/** 本进程这一层在跑的子 agent 数（`liveRuns` 里 running 的条数） */
	running: number;
	/** 常驻槽占用 / 上限 */
	slotsUsed: number;
	maxChildren: number;
	/** 其中的后台数。与上限 `maxChildren - 1` 一起印 —— 不印的话「为什么第 4 个后台被拒」无从解释。 */
	backgroundSlots?: number;
	/** 已用溢出槽 / 上限 */
	overflowUsed: number;
	overflowLimit: number;
	/** 被抢占、仍在后台跑的批次数 */
	preemptedBatches: number;
	/** loadavg 三段（win32 全 0，无意义） */
	loadavg: [number, number, number];
	/** CPU 核数 —— 不印核数的话 `load 8` 在 16 核是空闲、在 4 核是过载，读数没法解释 */
	cores: number;
	/** **本层**子进程数（含本进程）。不是系统 pi 进程总数 —— 那是别的会话/语音端/桥。 */
	piProcs: number;
	/** 是否给了内存读数（Darwin 恒 false） */
	memoryApplicable: boolean;
	/** 可用内存 GB（仅非 Darwin 有值） */
	freeGb?: number;
}

/**
 * 单进程内存实测基准（写进工具描述，给主 agent 参照）。
 * 「空闲 21–27MB」是 pi 刚起来什么都没干；「中等 200MB」「跑满 635MB」是实跑观测。
 * 必须**两个口径都给** —— 只给乐观值会让主 agent 按 1.6GB 决策，而实际可能 5GB。
 */
export const PROC_MEM_IDLE_MB = 25;
export const PROC_MEM_MID_MB = 200;
export const PROC_MEM_PEAK_MB = 635;

/** 把读数排成给人看的一行/两行。 */
export function capacityText(c: CapacityReading, platform: NodeJS.Platform = process.platform): string {
	const slotLine =
		`本轮 ${c.running} 个在跑（常驻 ${c.slotsUsed}/${c.maxChildren}` +
		(c.backgroundSlots !== undefined && c.backgroundSlots > 0
			? `（后台 ${c.backgroundSlots}/${Math.max(0, c.maxChildren - 1)}）`
			: "") +
		(c.overflowUsed > 0 || c.overflowLimit > 0
			? `，溢出 ${c.overflowUsed}/${c.overflowLimit}`
			: "") +
		(c.preemptedBatches > 0 ? `，${c.preemptedBatches} 个被抢占批次在后台` : "") +
		"）";
	// load 必须带核数：macOS 的 loadavg 是「可运行进程数」，不按核归一时
	// `load 8` 在 16 核机器上是空闲、在 4 核上是过载 —— 同一个数意义相反。
	const sysParts = [
		`load ${c.loadavg.map((n) => n.toFixed(2)).join(" / ")}（${c.cores} 核）`,
		// 标清「本层」：说成「系统 pi 进程」会让主 agent 以为整机只有这几个，
		// 实际还有别的终端会话、语音端、桥各跑各的。
		`本层子进程 ${c.piProcs} 个（含本进程）`,
	];
	if (c.memoryApplicable && c.freeGb !== undefined) sysParts.push(`可用内存 ${c.freeGb.toFixed(1)} GB`);
	// 两处统一 toFixed(1)：原来跑满那档带 `| 0` 截断，4.96 印成 4 GB ——
	// 保守下界被压得比真值更低，正好是本函数要防的「误导性乐观/悲观」。
	const slotCap = c.maxChildren + c.overflowLimit;
	const est =
		`估算（跑满 ${slotCap} 个时）：按中位 ${PROC_MEM_MID_MB}MB/个约 ` +
		`${((slotCap * PROC_MEM_MID_MB) / 1024).toFixed(1)} GB，按峰值 ${PROC_MEM_PEAK_MB}MB/个约 ` +
		`${((slotCap * PROC_MEM_PEAK_MB) / 1024).toFixed(1)} GB`;
	return `${slotLine}\n系统：${sysParts.join("，")}\n${est}${
		platform === "darwin" ? "\n（macOS 不给可用内存读数：os.freemem() 只算纯空闲页，实测偏差 60 倍）" : ""
	}`;
}
