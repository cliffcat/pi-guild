/**
 * `scope.ts` 的行为契约：同批次 + 跨批次写范围冲突。
 *
 * 这层挡的是「并发子 agent 撞同一个文件」。它是最容易做成**永远不触发**的一层：
 * 判据写松（任何前缀都算重叠）会天天误拒，写紧（只认完全相等）等于没写。
 * 所以两侧都要有断言 —— 该拒的必须拒，不该拒的必须放行。
 */
import { describe, expect, test } from "bun:test";

const {
	findScopeConflicts,
	scopeOverlap,
	normalizeScopePath,
	batchScopeGate,
	findCrossBatchConflicts,
	crossBatchGate,
	collectScopedTasks,
	absoluteScope,
} = await import("../extensions/subagent/scope.ts");

const { releaseBoundMs, ORPHAN_MAX_AGE_MS, IDLE_RELEASE_MS, COLD_RELEASE_MS, STALE_RUNNING_MS } = await import(
	"../extensions/subagent/runs.ts"
);

const fmt = (ms: number) => `${Math.round(ms / 60000)}m`;

/**
 * 写范围冲突（升级方案 §2.2 路线 A）。
 *
 * 这层挡的是「并发子 agent 撞同一个文件」。它是最容易做成**永远不触发**的一层：
 * 判据写松（任何前缀都算重叠）会天天误拒，写紧（只认完全相等）等于没写。
 * 所以两侧都要有断言 —— 该拒的必须拒，不该拒的必须放行。
 */
describe("findScopeConflicts — 写范围重叠", () => {
	test("前缀重叠（上级目录 vs 下级文件）算冲突", () => {
		expect(scopeOverlap("src/auth", "src/auth/login.ts")).toBe(true);
		expect(scopeOverlap("src/auth/login.ts", "src/auth")).toBe(true);
		expect(scopeOverlap("src/auth/", "src//auth")).toBe(true);
	});

	test("同前缀但跨目录边界不算冲突", () => {
		// 这是判据最容易写错的地方：startsWith("src/auth") 会把 src/authx 也吞进来
		expect(scopeOverlap("src/auth", "src/authx")).toBe(false);
		expect(scopeOverlap("src/auth", "src/authz/login.ts")).toBe(false);
		expect(scopeOverlap("docs", "src")).toBe(false);
	});

	test("`./` `//` 尾斜杠归一后仍能判出来", () => {
		expect(normalizeScopePath("./src/auth/")).toBe("src/auth");
		expect(normalizeScopePath(".")).toBe("");
		// 空前缀 = 整仓，与任何 scope 都重叠
		expect(scopeOverlap(".", "src/auth")).toBe(true);
	});

	test("两个任务声明同一路径 → 报 a/b/path", () => {
		const c = findScopeConflicts([
			{ agent: "dev-a", writeScope: ["src/auth"] },
			{ agent: "dev-b", writeScope: ["src/auth/"] },
		]);
		expect(c.length).toBe(1);
		expect(c[0]).toEqual({ a: "dev-a", b: "dev-b", path: "src/auth" });
	});

	test("不重叠就放行（空数组）", () => {
		expect(
			findScopeConflicts([
				{ agent: "a", writeScope: ["src/auth"] },
				{ agent: "b", writeScope: ["src/billing"] },
			]),
		).toEqual([]);
	});

	test("未声明的任务不参与判定（按无限制，但不算冲突）", () => {
		// 把它们算成「与所有人冲突」会让「一批里只有一个没写 scope」整批被拒，
		// 实际结果是没人再写 scope。未声明的由 subagent_status 标出来。
		expect(
			findScopeConflicts([
				{ agent: "scoped", writeScope: ["src/auth"] },
				{ agent: "free" },
				{ agent: "free2", writeScope: [] },
			]),
		).toEqual([]);
	});

	test("一对任务多路径重叠只报第一处（同一件事说四遍没用）", () => {
		const c = findScopeConflicts([
			{ agent: "a", writeScope: ["src", "docs"] },
			{ agent: "b", writeScope: ["src", "docs"] },
		]);
		expect(c.length).toBe(1);
		expect(c[0]!.path).toBe("src");
	});

	test("不同 cwd 的同名 scope 不算冲突（两个仓库）", () => {
		expect(
			findScopeConflicts([
				{ agent: "a", writeScope: ["src"], cwd: "/repo/web" },
				{ agent: "b", writeScope: ["src"], cwd: "/repo/api" },
			]),
		).toEqual([]);
		// 同 cwd 仍然要判出来 —— 否则上面那条只是把闸关掉了
		expect(
			findScopeConflicts([
				{ agent: "a", writeScope: ["src"], cwd: "/repo/web" },
				{ agent: "b", writeScope: ["src"], cwd: "/repo/web" },
			]).length,
		).toBe(1);
	});

	test("`..` 归一成整仓（fail-closed，不能变成恒不触发的声明）", () => {
		expect(normalizeScopePath("..")).toBe("");
		expect(normalizeScopePath("src/../..")).toBe("");
		expect(scopeOverlap("..", "src/auth")).toBe(true);
	});

	test("writeScope 被传成字符串时不按字符迭代（运行时守卫）", () => {
		// 工具 schema 是软的：模型真传 "src/auth" 时 `for (const x of str)` 会按字符
		// 迭代 → 判据静默退化成比较单字符。这里锁住「非数组当未声明」。
		expect(
			findScopeConflicts([
				{ agent: "a", writeScope: "src/auth" as unknown as string[] },
				{ agent: "b", writeScope: ["src/auth"] },
			]),
		).toEqual([]);
	});

	test("三个任务两两冲突时逐对报（3 对，不是 1 对）", () => {
		const c = findScopeConflicts([
			{ agent: "a", writeScope: ["src"] },
			{ agent: "b", writeScope: ["src/auth"] },
			{ agent: "c", writeScope: ["src/auth/login.ts"] },
		]);
		expect(c.length).toBe(3);
	});

	test("单任务 / 空批次永不冲突（single 模式走这条）", () => {
		expect(findScopeConflicts([])).toEqual([]);
		expect(findScopeConflicts([{ agent: "solo", writeScope: ["src"] }])).toEqual([]);
	});
});


/**
 * 拒绝文案的契约。文案是主 agent 唯一能看见的东西 —— 说错一句它就照着错的前提改
 * （比如 chain 第 3 步被拒时以为「一个文件都没写」）。
 */
describe("batchScopeGate — 同批次拒绝文案", () => {
	test("并行批：点名冲突双方与路径", () => {
		const msg = batchScopeGate(
			[
				{ agent: "worker", writeScope: ["src/auth"] },
				{ agent: "verifier", writeScope: ["src/auth/login.ts"] },
			],
			"并行批",
		);
		expect(msg).toContain("worker 与 verifier 都要写 src/auth");
		expect(msg).toContain("一个文件都不写");
	});

	test("未声明的那几个在文案里点名（不参与判定，但要让人看见）", () => {
		const msg = batchScopeGate(
			[
				{ agent: "a", writeScope: ["src"] },
				{ agent: "b", writeScope: ["src"] },
				{ agent: "free" },
			],
			"并行批",
		);
		expect(msg).toContain("未声明 writeScope");
		expect(msg).toContain("free");
	});

	test("chain 也要说清「一个文件都没写」—— 预检在派第一步之前跑，这是实话", () => {
		const msg = batchScopeGate(
			[
				{ agent: "a", writeScope: ["src"] },
				{ agent: "b", writeScope: ["src"] },
			],
			"Chain 第 2 步",
		);
		expect(msg).toContain("一个文件都不写");
		expect(msg).toContain("Chain 第 2 步");
	});

	test("无冲突返回 null（放行）", () => {
		expect(batchScopeGate([{ agent: "a", writeScope: ["src"] }], "并行批")).toBeNull();
		expect(batchScopeGate([], "并行批")).toBeNull();
	});
});

/**
 * 跨批次闸：这一批会不会撞上**别的正在跑的**任务。
 *
 * 这条能力的数据源是台账里 `status === "running"` 的记录 —— 不是另建的注册表，
 * 所以「另一个终端会话正在写 src/auth」也能被看见（跨进程可读）。
 */
describe("findCrossBatchConflicts — 跨批次占位", () => {
	const running = (over: Partial<{ sessionId: string; agent: string; writeScope: string[]; cwd: string; startedAt: number }> = {}) => ({
		sessionId: "sa-old",
		agent: "holder",
		writeScope: ["src/auth"],
		cwd: "/repo",
		startedAt: 1_000,
		...over,
	});

	test("同 cwd 且重叠 → 冲突，带对方跑了多久", () => {
		const c = findCrossBatchConflicts(
			[{ agent: "newcomer", writeScope: ["src/auth/login.ts"], cwd: "/repo" }],
			[running()],
			61_000,
		);
		expect(c.length).toBe(1);
		// path 报的是**本次任务想写的那个**，文案才好读：「想写 src/auth/login.ts，但 … 占着 src/auth」
		expect(c[0]).toMatchObject({ agent: "newcomer", holder: "holder", sessionId: "sa-old", path: "src/auth/login.ts" });
		expect(c[0]!.runningForMs).toBe(60_000);
	});

	test("不同 cwd 不算（两个仓库都有 src/auth）", () => {
		expect(
			findCrossBatchConflicts(
				[{ agent: "newcomer", writeScope: ["src/auth"], cwd: "/other" }],
				[running({ cwd: "/repo" })],
			),
		).toEqual([]);
	});

	test("不重叠不算", () => {
		expect(
			findCrossBatchConflicts(
				[{ agent: "newcomer", writeScope: ["docs"], cwd: "/repo" }],
				[running()],
			),
		).toEqual([]);
	});

	test("旁边那条没声明 scope → 不参与判定（与同批次同口径）", () => {
		expect(
			findCrossBatchConflicts(
				[{ agent: "newcomer", writeScope: ["src/auth"], cwd: "/repo" }],
				[running({ writeScope: undefined })],
			),
		).toEqual([]);
	});

	test("本次没声明 scope → 也不判（无限制就是不判，不是「与一切冲突」）", () => {
		expect(findCrossBatchConflicts([{ agent: "free", cwd: "/repo" }], [running()])).toEqual([]);
	});
});

describe("crossBatchGate — 文案", () => {
	test("说清谁占着、占了多久、怎么绕开", () => {
		const msg = crossBatchGate(
			[{ agent: "newcomer", writeScope: ["src/auth"], cwd: "/repo" }],
			[
				{
					sessionId: "sa-old",
					agent: "holder",
					writeScope: ["src/auth"],
					cwd: "/repo",
					startedAt: 0,
				},
			],
			"本次派活",
			(ms) => `${Math.round(ms / 60000)}m`,
		);
		expect(msg).toContain("newcomer 想写 src/auth");
		expect(msg).toContain("holder（sa-old）");
		expect(msg).toContain("一个任务都没起");
		expect(msg).toContain("subagent_status");
	});

	test("无冲突返回 null", () => {
		expect(crossBatchGate([{ agent: "a", writeScope: ["docs"], cwd: "/r" }], [], "本次派活", String)).toBeNull();
	});
});

/**
 * `scopeList` 是**写入与渲染两侧**共用的运行时守卫。
 *
 * 为什么需要：工具 schema 是软的，`writeScope` 真被传成字符串时，`status` 的
 * `r.writeScope.join(", ")` 会抛 `join is not a function` —— 一条坏记录能让整个
 * `subagent_status` 崩掉（它读全目录）。
 */
describe("scopeList — 落盘/渲染侧的运行时守卫", () => {
	test("字符串当未声明（不是按字符拆）", async () => {
		const { scopeList } = await import("../extensions/subagent/scope.ts");

const { releaseBoundMs, ORPHAN_MAX_AGE_MS, IDLE_RELEASE_MS, COLD_RELEASE_MS, STALE_RUNNING_MS } = await import(
	"../extensions/subagent/runs.ts"
);
		expect(scopeList("src/auth")).toBeUndefined();
	});

	test("空数组 / 非字符串元素 → undefined 或过滤后为空", async () => {
		const { scopeList } = await import("../extensions/subagent/scope.ts");

const { releaseBoundMs, ORPHAN_MAX_AGE_MS, IDLE_RELEASE_MS, COLD_RELEASE_MS, STALE_RUNNING_MS } = await import(
	"../extensions/subagent/runs.ts"
);
		expect(scopeList([])).toBeUndefined();
		expect(scopeList([1, null])).toBeUndefined();
		expect(scopeList(["src", 2])).toEqual(["src"]);
	});

	test("正常数组原样返回（不改语义）", async () => {
		const { scopeList } = await import("../extensions/subagent/scope.ts");

const { releaseBoundMs, ORPHAN_MAX_AGE_MS, IDLE_RELEASE_MS, COLD_RELEASE_MS, STALE_RUNNING_MS } = await import(
	"../extensions/subagent/runs.ts"
);
		expect(scopeList(["src/auth", "docs"])).toEqual(["src/auth", "docs"]);
	});
});

/**
 * `collectScopedTasks` —— 跨批闸的输入装配。
 *
 * 这一格原来在 `index.ts` 里，复检时把函数体换成 `return []` 后 175 条测试**全绿**：
 * 闸在、判据对，就是收不到输入。源码文本守卫只数函数名，数不出实参 —— 所以装配
 * 必须是可 import 的纯函数，由这里钉住。
 */
describe("collectScopedTasks — 四种来源一个都不能漏", () => {
	const CWD = "/repo";

	test("parallel：tasks[] 里每个声明", () => {
		const t = collectScopedTasks(
			{ tasks: [{ agent: "a", writeScope: ["src"] }, { agent: "b" }] },
			CWD,
		);
		expect(t).toEqual([{ agent: "a", writeScope: ["src"], cwd: CWD }]);
	});

	test("chain 并行步：step.tasks[]", () => {
		const t = collectScopedTasks(
			{ chain: [{ tasks: [{ agent: "a", writeScope: ["src"] }] }, { agent: "c", task: "x" }] },
			CWD,
		);
		expect(t.map((x) => x.agent)).toEqual(["a"]);
	});

	test("chain 单角色步：以前漏的就是这里（闸的文案还建议这么做）", () => {
		const t = collectScopedTasks({ chain: [{ agent: "solo", task: "x", writeScope: ["src/auth"] }] }, CWD);
		expect(t).toEqual([{ agent: "solo", writeScope: ["src/auth"], cwd: CWD }]);
	});

	test("single：顶层 writeScope", () => {
		const t = collectScopedTasks({ agent: "only", writeScope: ["docs"] }, CWD);
		expect(t).toEqual([{ agent: "only", writeScope: ["docs"], cwd: CWD }]);
	});

	test("未声明的一律不收（无限制 = 不参与判定）", () => {
		expect(collectScopedTasks({ agent: "x", tasks: [{ agent: "y" }], chain: [{ agent: "z" }] }, CWD)).toEqual([]);
	});

	test("任务自己的 cwd 优先于批次默认", () => {
		const t = collectScopedTasks({ tasks: [{ agent: "a", writeScope: ["src"], cwd: "/other" }] }, CWD);
		expect(t[0]!.cwd).toBe("/other");
	});
});

/**
 * 绝对路径 vs 相对路径 —— 复检实测：不加锚定的话**所有平台**都静默放行，
 * 而模型最自然的写法就是从工具结果里抄绝对路径。
 */
describe("absoluteScope — 相对路径锚到 cwd", () => {
	test("同一处两种写法必须判冲突", () => {
		expect(
			findScopeConflicts([
				{ agent: "a", writeScope: ["src/auth"], cwd: "/repo" },
				{ agent: "b", writeScope: ["/repo/src/auth/login.ts"], cwd: "/repo" },
			]).length,
		).toBe(1);
	});

	test("跨 cwd 的绝对声明也能判出来（A 在 a，声明了 b 的路径）", () => {
		expect(
			findScopeConflicts([
				{ agent: "a", writeScope: ["/repo/b/src"], cwd: "/repo/a" },
				{ agent: "b", writeScope: ["src"], cwd: "/repo/b" },
			]).length,
		).toBe(1);
	});

	test("`..` 不参与 resolve（留着让整仓规则兜底，否则 fail-closed 语义丢掉）", () => {
		expect(absoluteScope("/repo", "../x")).toBe("../x");
		expect(absoluteScope("/repo", ".")).toBe(".");
	});

	test("UNC 的前导双斜杠不被合并掉", () => {
		expect(normalizeScopePath("//server/share/a")).toBe("//server/share/a");
	});
});

/**
 * holder 侧坏输入：判定不了就当他占着一切。
 * 声明侧坏输入退化成「不判」是安全的（他只是没被约束），holder 侧同样退化
 * 就等于「一条坏记录能把自己的占位洗掉」。
 */
describe("holder 侧坏输入 fail-closed", () => {
	const running = (writeScope: unknown) => ({
		sessionId: "sa-x",
		agent: "holder",
		writeScope: writeScope as string[],
		cwd: "/repo",
		startedAt: 0,
	});

	test("writeScope 是字符串 → 按整仓占位（挡住任何人）", () => {
		const c = findCrossBatchConflicts(
			[{ agent: "newcomer", writeScope: ["docs/auth"], cwd: "/repo" }],
			[running("src/auth")],
		);
		expect(c.length).toBe(1);
		expect(c[0]!.path).toBe("docs/auth"); // 报的是「本次想写的」，文案才好读
	});

	test("数组里混了非字符串 → 整份按整仓", () => {
		expect(
			findCrossBatchConflicts(
				[{ agent: "newcomer", writeScope: ["docs"], cwd: "/repo" }],
				[running(["src", 42])],
			).length,
		).toBe(1);
	});

	test("真没声明 → 不占位（与声明侧同口径）", () => {
		expect(
			findCrossBatchConflicts([{ agent: "newcomer", writeScope: ["docs"], cwd: "/repo" }], [
				running(undefined),
			]),
		).toEqual([]);
	});
});

describe("releaseBoundMs — 占位释放要比状态降级激进", () => {
	// 两个时限服务两个问题：状态降级怕把「闷头想事」显示成 failed（保守）；
	// 占位释放怕「干等 85 分钟把主 agent 流水线卡死」（激进）。
	// 合并成一个数，必然有一头是错的。

	test("工具在跑 → 宽时限（它正持有文件，误放行才是真撞车）", () => {
		expect(releaseBoundMs({ lastTool: "bash", turns: 3 })).toBe(ORPHAN_MAX_AGE_MS);
	});

	test("有产出但没工具在跑（网络卡 / 被挂起）→ 10 分钟", () => {
		expect(releaseBoundMs({ turns: 3 })).toBe(IDLE_RELEASE_MS);
		expect(IDLE_RELEASE_MS).toBe(10 * 60_000);
	});

	test("从没干过活（冷启动就死）→ 5 分钟", () => {
		expect(releaseBoundMs({ turns: 0 })).toBe(COLD_RELEASE_MS);
		expect(COLD_RELEASE_MS).toBe(5 * 60_000);
	});

	test("两档空闲释放都远短于状态降级时限", () => {
		expect(IDLE_RELEASE_MS).toBeLessThan(STALE_RUNNING_MS);
		expect(COLD_RELEASE_MS).toBeLessThan(IDLE_RELEASE_MS);
	});

	test("工具在跑的那档必须更长 —— 否则 20 分钟的构建期间占位被放行", () => {
		expect(ORPHAN_MAX_AGE_MS).toBeGreaterThan(IDLE_RELEASE_MS);
	});
});
