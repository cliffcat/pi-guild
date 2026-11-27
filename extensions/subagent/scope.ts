/**
 * 写范围闸：同批次冲突 + 跨批次冲突。**零 I/O、零本仓依赖**，纯字符串运算。
 *
 * 为什么单独成文件：`agents.ts` 的活是「谁能被派 + argv 长什么样」，`index.ts` 是入口。
 * 这些判据两类都不是 —— 它们是「这次派活会不会撞上别人」，两处都放不下，硬塞进去
 * 会让那两个文件继续膨胀（index.ts 已 2500+ 行）。
 *
 * 分两层，判的东西不同：
 *  - **同批次**（`findScopeConflicts`）：这一批并发成员之间会不会撞
 *  - **跨批次**（`findCrossBatchConflicts`）：这一批会不会撞上**别的正在跑的**任务
 *    （另一批、另一个终端会话）。数据源是台账里 `status === "running"` 的记录 ——
 *    它天然跨进程可读，不需要另建注册表
 *
 * 依赖：只 `node:path`（`path.resolve` / `path.isAbsolute`）。**不 import 本仓任何模块**，
 * 所以它能被单测直接打、能被变异直接杀。
 *
 * 共同上限：都只能在**派活前**判。子 agent 是独立 pi 进程，父进程的 `tool_call` 钩子
 * 收不到它的工具调用（stdio 是 `["ignore","pipe","pipe"]`，没有 IPC 通道），所以
 * 父进程最多知道「它写了什么」，拦不住「它想写什么」。真实写入拦截要等 P3 把护栏做成
 * **子进程自己会加载的扩展**（子进程确实会加载 `~/.pi/agent/extensions/**`，见
 * `docs/子代理协作升级方案.md` 的核对结论）。
 */
import * as path from "node:path";

export interface ScopedTask {
	agent: string;
	/** 可写路径前缀。`undefined` / 空数组 = 无限制（不参与冲突判定） */
	writeScope?: string[];
	/** 任务的工作目录。不同 cwd 的两个任务即使 scope 字面相同也是两个仓库，不算冲突。 */
	cwd?: string;
}

/**
 * 相对路径锚到 cwd 再比。
 *
 * 不锚的话 `["src"]` 与 `["/abs/repo/src"]` 永不重叠 —— 而模型最自然的写法就是从
 * 工具结果里抄绝对路径，这不是攻击，是常态（复检时实测：绝对 vs 相对在**所有平台**
 * 都静默放行，不只是 Windows）。
 *
 * `..`（任何一段）、`.`、空串**不 resolve**：它们要落到 `normalizeScopePath` 的
 * 「整仓」规则上。先 resolve 的话 `..` 会被吃掉，fail-closed 语义就丢了。
 * `path.isAbsolute` 已经处理盘符 / UNC / `/x`，四种平台的写法走同一条路。
 */
export function absoluteScope(cwd: string, p: string): string {
	const s = p.trim();
	if (s === "" || s === ".") return s;
	if (s.split(/[\\/]/).includes("..")) return s;
	if (path.isAbsolute(s)) return s;
	return path.resolve(cwd, s);
}

export interface ScopeConflict {
	a: string;
	b: string;
	/** 冲突落在哪个路径上（归一后的写法，每对任务只报第一处） */
	path: string;
}

/**
 * 去尾斜杠、去 `./`、合并重复斜杠。`""` / `"."` / `"/"` 归一成 `""` = 整仓。
 *
 * **任何一段 `..` 也归一成 `""`（整仓）**：`[".."]` 与 `["src/../.."]` 实际能写到
 * 仓库根以外，若原样保留就会与任何相对路径都不重叠 —— 变成一个「写了但恒不触发」
 * 的声明，正好是本闸最该避免的形态。往宽判（fail-closed）比往窄判安全。
 */
export function normalizeScopePath(p: string): string {
	// UNC（`//server/share`）与扩展长度前缀（`\\?\C:`）的**前导双斜杠**是语义的一部分，
	// 合并斜杠时得绕开它们 —— 否则 `//server/share/a` 会被压成 `/server/share/a`。
	const lead = p.trim().match(/^[\\/]{2}/)?.[0] ?? "";
	const s =
		lead +
		p
			.trim()
			.slice(lead.length)
			.replace(/\\/g, "/")
			.replace(/\/{2,}/g, "/")
			.replace(/^(\.\/)+/, "")
			.replace(/\/+$/, "");
	if (s === "." || s.split("/").includes("..")) return "";
	return s;
}

/**
 * 运行时取值守卫。TS 说的是 `string[]`，但参数是模型填的：真传成字符串时
 * `for (const x of "src/auth")` 会按**字符**迭代，判据悄悄退化成比较单字符而
 * 不报错。工具 schema 是软的，这里必须自己挡一道。
 */
/** 导出给写台账的一方用：落盘前也过一遍同一道守卫（`subagent_status` 会对它 join）。 */
export function scopeList(v: unknown): string[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const out = v.filter((x): x is string => typeof x === "string");
	return out.length > 0 ? out : undefined;
}

function scopeOf(t: ScopedTask): string[] {
	return scopeList(t.writeScope) ?? [];
}

/**
 * holder 侧取值：**坏输入按整仓**。
 *
 * 声明侧坏输入退化成「未声明 = 不判」是安全的（他只是没被约束）；holder 侧同样
 * 退化就等于「一条坏记录能把自己的占位洗掉」—— 别人撞上来时闸看不见它。
 * 判定不了就当他占着一切，这是两侧唯一的合理差异。
 */
function holderScopeOf(r: { writeScope?: unknown }): string[] {
	const raw = r.writeScope;
	if (raw === undefined) return []; // 真没声明 = 无限制，不占位（与声明侧同口径）
	if (!Array.isArray(raw)) return [""];
	const ok = raw.filter((x): x is string => typeof x === "string");
	// 混进非字符串说明这份数据不可信 —— 不挑好的用，整份按整仓
	return ok.length === raw.length ? ok : [""];
}

/**
 * 两个前缀是否覆盖同一块。同路径、或一方是另一方的上级目录才算 ——
 * `src/auth` 与 `src/authx` 不冲突，前缀比较必须卡在分隔符上。
 *
 * shortcut: 大小写敏感比较。APFS 默认不区分大小写，`Src/Auth` 与 `src/auth`
 * 在 macOS 上是同一个目录却不会判冲突；跨平台语义统一比这台机器的特例重要，
 * 真要改得先给团队约定一套大小写规范。
 */
export function scopeOverlap(a: string, b: string): boolean {
	const x = normalizeScopePath(a);
	const y = normalizeScopePath(b);
	if (x === "" || y === "") return true;
	return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/**
 * 同批次内的 scope 冲突。空返回 = 放行。
 *
 * **未声明 scope 的任务不参与判定**（按「无限制」处理）：把它们算进冲突会让
 * 「一批里有一个没写 scope」直接整批被拒，实际结果是没人再写 scope ——
 * 闸一严就没人用，等于没有。未声明的会被 `subagent_status` 标出来，交给调用方决定。
 */
export function findScopeConflicts(tasks: ScopedTask[]): ScopeConflict[] {
	const declared = tasks.filter((t) => scopeOf(t).length > 0);
	const out: ScopeConflict[] = [];
	for (let i = 0; i < declared.length; i++) {
		for (let j = i + 1; j < declared.length; j++) {
			const a = declared[i];
			const b = declared[j];
			// 不再单独比 cwd：`absoluteScope` 已经按各自 cwd 锚好了，不同仓库自然不重叠；
			// 而「A 在 /repo/a、声明了 /repo/b/src」这种跨目录声明反而能被判出来。
			// 一对任务只报第一处冲突路径：两个都写 `["src","docs"]` 时四组重叠报出来
			// 是同一件事说四遍，改法也只有一种。
			const hit = scopeOf(a)
				.flatMap((pa) => scopeOf(b).map((pb) => ({ pa, pb })))
				.find(({ pa, pb }) => scopeOverlap(absoluteScope(a.cwd ?? "", pa), absoluteScope(b.cwd ?? "", pb)));
			// 展示用**原始写法**（用户/模型自己能认出来的那个），不是内部绝对化后的
			if (hit) out.push({ a: a.agent, b: b.agent, path: normalizeScopePath(hit.pa) || "." });
		}
	}
	return out;
}

/** 台账里「正在跑」的那条，跨批次判冲突时当作占位者。 */
export interface RunningScope {
	sessionId: string;
	agent: string;
	writeScope?: string[];
	cwd?: string;
	startedAt: number;
}

export interface CrossBatchConflict {
	/** 本次想派的任务 */
	agent: string;
	/** 正在写这块的那条任务 */
	holder: string;
	sessionId: string;
	path: string;
	/** 对方已经跑了多久（毫秒） */
	runningForMs: number;
}

/**
 * 跨批次冲突：本次要派的 scope vs **已经跑着的**任务。
 *
 * 同批次闸（`findScopeConflicts`）只能看这一次派活内部；两个独立调用、或另一个
 * 终端会话同时在写同一块路径，它完全看不见。台账本身就是那份「活动 scope 表」——
 * 每条 running 记录都带着 `writeScope` 与 `cwd`，跨进程可读，不需要另建注册表。
 *
 * 只比**声明过 scope 的两侧**：未声明 = 无限制，与同批次闸同一口径（理由见
 * `findScopeConflicts`）。不同 cwd 永不互比。
 */
export function findCrossBatchConflicts(
	tasks: ScopedTask[],
	running: RunningScope[],
	now = Date.now(),
): CrossBatchConflict[] {
	const declared = tasks.filter((t) => scopeOf(t).length > 0);
	const holders = running.filter((r) => holderScopeOf(r).length > 0);
	const out: CrossBatchConflict[] = [];
	for (const t of declared) {
		for (const h of holders) {
			const hit = scopeOf(t)
				.flatMap((pa) => holderScopeOf(h).map((pb) => ({ pa, pb })))
				.find(({ pa, pb }) => scopeOverlap(absoluteScope(t.cwd ?? "", pa), absoluteScope(h.cwd ?? "", pb)));
			if (!hit) continue;
			out.push({
				agent: t.agent,
				holder: h.agent,
				sessionId: h.sessionId,
				path: normalizeScopePath(hit.pa) || ".",
				runningForMs: Math.max(0, now - h.startedAt),
			});
		}
	}
	return out;
}

/**
 * 同批次闸（升级方案 §2.2 路线 A）。返回拒绝文案；空返回 = 放行。
 *
 * 住在本文件（而不是 index.ts 里的私有函数）是因为它得能被单测与变异测试打到 ——
 * 以前 `buildChildArgs` 抽了函数却没接线，测试测的是一份没人调用的实现。
 * `index.ts` 的调用点与**实参**由 `tests/wiring.test.ts` 做静态守卫（数 `batchScopeGate(scopeTasks(`
 * 这种带实参的锚点 —— 只数函数名的话，把实参换成 `[]` 它是看不出来的）。
 */
export function batchScopeGate(tasks: ScopedTask[], where: string): string | null {
	const conflicts = findScopeConflicts(tasks);
	if (conflicts.length === 0) return null;
	const unscoped = [...new Set(tasks.filter((t) => scopeOf(t).length === 0).map((t) => t.agent))];
	const lines = conflicts.map((c) => `  - ${c.a} 与 ${c.b} 都要写 ${c.path}`);
	if (unscoped.length > 0) {
		lines.push(`  未声明 writeScope（按无限制处理，不参与判定）：${unscoped.join(", ")}`);
	}
	return [
		`${where}的写范围重叠，已拒绝派活（一个文件都不写）：`,
		...lines,
		"要么把它们串行成 chain 的两步，要么给每个任务划不重叠的 writeScope。",
	].join("\n");
}


/**
 * 跨批次闸：判 + 生成文案，一步到位。
 *
 * 必须说清三件事：**谁**占了、**占了多久**、怎么绕开。只说「冲突」的话，主 agent
 * 会重试同一个派活，而失败是确定性的 —— 重试多少次都还是冲突。
 */
export function crossBatchGate(
	tasks: ScopedTask[],
	running: RunningScope[],
	where: string,
	formatElapsed: (ms: number) => string,
): string | null {
	const conflicts = findCrossBatchConflicts(tasks, running);
	if (conflicts.length === 0) return null;
	const lines = conflicts.map(
		(c) => `  - ${c.agent} 想写 ${c.path}，但 ${c.holder}（${c.sessionId}）已经跑了 ${formatElapsed(c.runningForMs)} 还在占着`,
	);
	return [
		`${where}的写范围和**正在跑的任务**重叠，已拒绝派活（一个任务都没起）：`,
		...lines,
		"等它结束再派，或者换成不重叠的路径；先确认它是真在干活还是僵住了，用 subagent_status 看它多久没动。",
		"如果它其实已经僵死：running 记录**90 分钟没有写盘**就会被自动降级成 failed/stale（一直在出事件的任务不会因此放行）；急的话删掉 ~/.pi/agent/subagent-runs/<sessionId>.json（台账是唯一真相）。",
	].join("\n");
}

/**
 * 一次派活里**所有**会碰路径的声明，摊平成一张表 —— 跨批次闸的输入装配。
 *
 * 抽成纯函数（不读台账、不 realpath）是为了能被单测钉住：这一格原来在 `index.ts`
 * 里，复检时把函数体换成 `return []` 后 175 条测试全绿 —— 「闸在、判据对、就是收不到
 * 输入」，而源码文本守卫只数函数名，数不出实参。
 *
 * 四种来源，一个都不能漏（漏任何一种 = 那条路径上的派活不受跨批闸约束）：
 *  - `tasks[]`：parallel
 *  - `chain[].tasks[]`：chain 的并行步成员
 *  - `chain[].agent` + `chain[].writeScope`：**chain 的单角色步**（以前漏了 —— 闸的
 *    拒绝文案自己建议「串行成 chain 的两步」，而那条路产出的派活根本不受闸约束）
 *  - `agent` + `writeScope`：single
 */
export function collectScopedTasks(
	params: {
		agent?: string;
		cwd?: string;
		writeScope?: string[];
		tasks?: { agent: string; cwd?: string; writeScope?: string[] }[];
		chain?: {
			agent?: string;
			cwd?: string;
			writeScope?: string[];
			tasks?: { agent: string; cwd?: string; writeScope?: string[] }[];
		}[];
	},
	fallbackCwd: string,
): ScopedTask[] {
	const out: ScopedTask[] = [];
	const add = (agent: string | undefined, writeScope: string[] | undefined, cwd: string | undefined) => {
		// 只收声明过的：未声明 = 无限制，压根不参与判定（见 findScopeConflicts 的理由）
		if (!agent || !writeScope?.length) return;
		out.push({ agent, writeScope, cwd: cwd ?? fallbackCwd });
	};
	for (const t of params.tasks ?? []) add(t.agent, t.writeScope, t.cwd);
	for (const step of params.chain ?? []) {
		for (const t of step.tasks ?? []) add(t.agent, t.writeScope, t.cwd ?? step.cwd);
		// 单角色步：`{agent, task}` 自成一步，但它照样要写文件
		add(step.agent, step.writeScope, step.cwd);
	}
	add(params.agent, params.writeScope, params.cwd);
	return out;
}
