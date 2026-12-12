#!/usr/bin/env bun
// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`mutation-check.ts —— 变异测试：逐个破坏实现，看测试是否变红（存活的变异 = 空断言）\n用法：无参数跑全量（几分钟）。--only <编号> 只跑一条；--gate 供发布会用（暂时性错误降级）。`);
	process.exit(0);
}

/**
 * 变异测试：证明「测试真的抓得住」。
 *
 * 做法：往源码里注入已知缺陷，跑测试，**期望变红**。
 * 测试全绿（变异存活）= 那条断言是空的，比没有断言更危险 —— 它给人虚假的安全感。
 *
 * 用法：
 *   bun run mutation          # 全跑
 *   bun run mutation M03      # 只跑指定编号
 *
 * 已经吃过一次亏：第一版 agents.test.ts 34 条全绿，8 个变异里 2 个存活
 * （keyOf 去掉 team 前缀 / roleTools 反序）。补了「跨团队同名」和
 * 「同 key 两层都配」两组用例才杀掉。**不跑这个脚本就不会知道。**
 */
import { readFileSync, writeFileSync, existsSync, rmSync, mkdtempSync, cpSync, readdirSync, lstatSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { classifyLockOwner, classifyRun, exitCodeFor, gateExitCode, findMutantProblems, isPidAlive, parseFailed, sweepablePid } from "./mutation-lib.ts";

const ROOT = join(import.meta.dir, "..");

/**
 * 变异与测试都在**临时克隆**里跑，源仓一个字节都不动。
 *
 * 原先是原地改源文件，教训有两条，都真的发生过：
 *   1. 本仓在这台机器上同时是 pi 的运行时（`~/.pi/agent/extensions/subagent` 指向这里）。
 *      变异窗口里开 pi / 读源码，读到的是半截代码 —— 2026-11-03 就这样让扩展加载报
 *      `Unexpected token, expected ";"`，一个 verifier 子 agent 也报过一条根本不存在的锚点错误。
 *   2. `kill -9` / 断电绕不过任何还原逻辑（`finally` 和信号 handler 都不跑），变异体
 *      永久留在工作区；靠「下次启动时按备份自愈」要等到有人再跑一次这个脚本。
 * 改成副本之后这两条从根上消失，也不再需要备份与自愈。
 */
const WORK_PREFIX = "pi-mutation-";
const NODE_MODULES = join(ROOT, "node_modules");
const LOCK = join(tmpdir(), `${WORK_PREFIX}lock`);

/**
 * 残留清扫：上次被 kill -9 留下的克隆，pid 死了才删。**必须在取锁之前** —— 残留锁里
 * 那个 pid 被无关进程复用后，取锁会直接 exit 4，排在前面的 sweep 就永远跑不到，
 * 那些 18MB 死目录也就永远清不掉（实测过：冒充一个活 pid，锁阻死 + 残留永久滞留）。
 * 不用 mtime：目录 mtime 只在增删条目时变，变异循环是原地改文件，跑多久都不刷新。
 */
for (const name of readdirSync(tmpdir())) {
	const pid = sweepablePid(name, WORK_PREFIX);
	if (pid === null || isPidAlive(pid)) continue;
	try {
		rmSync(join(tmpdir(), name), { recursive: true, force: true });
	} catch {
		/* 清理是尽力而为，不影响本次运行 */
	}
}

/**
 * 单实例闸。并发安全的只是「不互相覆盖源码」；两套 `bun test` 同时跑会互相拖慢带真实
 * 计时的用例（stuck / concurrency / 超时路径），让某条变异**因为机器吵**而被误杀。
 * 注意它只是防自撞，不是「结论可信」的保证 —— 同时跑的 `bun test` / 子 agent / `bun run verify`
 * 它一概挡不住，那些才是常态竞争源。可重复的计时判据得靠测试自己放宽窗口。
 * `flag: "wx"` 原子创建：`existsSync` + `write` 两步之间两个实例能双双通过。
 */
const ownerCommand = (pid: number): string | null => {
	try {
		const r = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5_000,
		});
		return r.exitCode === 0 ? r.stdout.toString().trim() : null;
	} catch {
		return null; // Windows 无 ps / 沙箱禁用：交给 classifyLockOwner 判 unknown
	}
};

/**
 * 等一个**真的在跑**的 mutation-check 结束，而不是一看到锁就 exit。
 *
 * 旧行为：任何活 pid 占着锁 → 立刻 exit 4 并说「等它结束」。两个毛病：一次 kill -9 的
 * 残留锁 + pid 被无关进程复用 = 永久 exit 4（等一个不会结束的东西）；而真的在跑时，
 * 发布者明明可以等两分钟，却要自己手动重试。两件事都修：先辨身份，再等。
 */
const LOCK_WAIT_MS = Number.parseInt(process.env.PI_MUTATION_LOCK_WAIT_MS ?? "", 10) || 600_000;
const acquireLock = (): void => {
	const deadline = Date.now() + LOCK_WAIT_MS;
	let waited = false;
	while (true) {
		try {
			writeFileSync(LOCK, String(process.pid), { flag: "wx" });
			if (waited) process.stderr.write("✓ 等到锁了，继续\n");
			return;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
		}

		const ownerPid = Number.parseInt(readFileSync(LOCK, "utf-8"), 10);
		if (!isPidAlive(ownerPid) || ownerPid === process.pid) {
			// 死了的残留 / 自己上一轮的：接管
			writeFileSync(LOCK, String(process.pid), "utf-8");
			return;
		}

		// **身份**判定：pid 活着不等于它是 mutation-check（pid 复用会让旧锁永远阻死）
		if (classifyLockOwner(ownerCommand(ownerPid)) === "foreign") {
			process.stderr.write(`♻️  锁里的 pid ${ownerPid} 不是 mutation-check（pid 被复用），接管\n`);
			writeFileSync(LOCK, String(process.pid), "utf-8");
			return;
		}

		if (Date.now() >= deadline) {
			console.error(
				`✗ 已有一个 mutation-check 在跑（pid ${ownerPid}），等满 ${Math.round(LOCK_WAIT_MS / 1000)}s 仍被占。` +
					"两套 bun test 并行会互相拖慢带计时的用例 —— 等它结束，或用 PI_MUTATION_LOCK_WAIT_MS 加长等待。",
			);
			process.exit(4);
		}
		if (!waited) {
			waited = true;
			process.stderr.write(`⏳ 另一个 mutation-check 在跑（pid ${ownerPid}），等它结束…\n`);
		}
		Bun.sleepSync(5_000);
	}
};
acquireLock();

const WORK = mkdtempSync(join(tmpdir(), `${WORK_PREFIX}${process.pid}-`));
const SUBAGENT_DIR = join(WORK, "extensions/subagent");

/**
 * `cleanup` 幂等，且先把 `node_modules` 软链 unlink 再删目录 ——
 * 不赌 `rmSync(recursive)` 对软链的处理，一行消掉「会不会删到主仓依赖」这个不可逆风险。
 */
let cleaned = false;
const cleanup = () => {
	if (cleaned) return;
	cleaned = true;
	try {
		rmSync(join(WORK, "node_modules"), { force: true });
	} catch {
		/* 没建起来 / 已不在：都不是错 */
	}
	try {
		rmSync(WORK, { recursive: true, force: true });
	} catch {
		/* 有进程正在里面读（信号路径上会碰到）：尽力而为，不留到下次也是死目录 */
	}
	try {
		rmSync(LOCK, { force: true });
	} catch {
		/* 同上 */
	}
};

// 上次被 kill -9 留下的克隆由上面的 sweep 回收，这里只剩下自己的。


interface Mutant {
	id: string;
	why: string;
	from: string;
	to: string;
	/** 改哪个文件（相对 extensions/subagent/）。缺省 = agents.ts */
	file?: string;
}

/**
 * 允许被变异的源文件：目录下**所有** `.ts`，启动时现扫。
 * 写死清单的代价是「新增源文件忘了加」——它对锚点、对自愈都静默，而那正是变异测试要防的东西。
 */
let ALL_FILES: string[] = [];
const pathOf = (m: Mutant) => join(SUBAGENT_DIR, m.file ?? "agents.ts");

const MUTANTS: Mutant[] = [
	{
		id: "M160",
		file: "index.ts",
		why: "canonicalName 定义整段删掉回落原名 → 台账退回两套口径（reviewer 与 pi-dev-team/reviewer 分家），本批要修的问题原样复活",
		from: "const canonicalName = lookup.agent\n\t\t? agentKey(lookup.agent)\n\t\t: agentName.includes(\"/\")\n\t\t\t? agentName // 传入名本身带斜杠，再加 team 会拼出三重键\n\t\t\t: opts?.team\n\t\t\t\t? `${opts.team}/${agentName}`\n\t\t\t\t: agentName;",
		to: "const canonicalName = agentName;",
	},
	{
		id: "M161",
		file: "index.ts",
		why: "persistRun 的台账 agent 改回传入名 → 正常路径台账口径回退，早退与 .out.json 仍是对的（半改状态最隐蔽）",
		from: "\t\t\tagent: canonicalName,\n\t\t\t// 台账记的是「这条任务线」，保留最初意图；续跑的具体指示看 summary",
		to: "\t\t\tagent: agentName,\n\t\t\t// 台账记的是「这条任务线」，保留最初意图；续跑的具体指示看 summary",
	},
	{
		id: "M162",
		file: "index.ts",
		why: ".out.json 的 agent 改回传入名 → subagent_collect 读到的口径与台账分家",
		from: "\t\tlastStoredFinishedAt = writeStoredOutput({\n\t\t\tsessionId,\n\t\t\tagent: canonicalName,\n\t\t\tcwd: effectiveCwd,",
		to: "\t\tlastStoredFinishedAt = writeStoredOutput({\n\t\t\tsessionId,\n\t\t\tagent: agentName,\n\t\t\tcwd: effectiveCwd,",
	},
	{
		id: "M164",
		file: "index.ts",
		why: "后台崩溃兜底不包 try → 畸形索引让 discoverAgents 自己抛，UNHANDLED_REJECTION 后 .out.json / onTaskDone / 通知全不执行（兜底比正路更脆）",
		from: "\t\t\tlet crashAgents: AgentConfig[] = [];\n\t\t\ttry {\n\t\t\t\tcrashAgents = discoverAgents(ctx.cwd, scope).agents;\n\t\t\t} catch (crashDiscoveryErr) {\n\t\t\t\tlogMechanismError(\"crash-discovery\"",
		to: "\t\t\tconst crashAgents = discoverAgents(ctx.cwd, scope).agents;\n\t\t\tif (false) {\n\t\t\t\tlogMechanismError(\"crash-discovery\"",
	},
	{
		id: "M163",
		file: "runs.ts",
		why: "recentDuplicateHint 恢复全名相等比较 → 台账记 team/name 后裸名调用方永不命中，重复提示静默失效",
		from: "r.agent && short(r.agent) === want &&",
		to: "r.agent === i.agent &&",
	},
	{
		id: "M168",
		file: "index.ts",
		why: "background 的无 UI 拒绝不落痕 → 「拒绝必须留痕」退回 task-file 一族的特例，事后只能在会话回放里找（与 ARCH 复检口径冲突）",
		from: "\t\tnoteGateReject(\"background 无 UI\", noUi, \"background-no-ui\", noUi);\n\t\treturn {",
		to: "\t\treturn {",
	},
	{
		id: "M167",
		file: "index.ts",
		why: "单模式展开不先判 tasks/chain 为空 → 「顶层多余 agent + tasks[]」这类合法派活被拒成「任务正文是空的」（verifier 实测抓住的回归）",
		from: "\tif ((params.tasks?.length ?? 0) === 0 && (params.chain?.length ?? 0) === 0 && (params.agent || params.taskFile !== undefined)) {",
		to: "\tif (params.agent || params.taskFile !== undefined) {",
	},
	{
		id: "M166",
		file: "index.ts",
		why: "前台 Canceled 退回成功态 → 用户拒绝后模型当它已派出，一直等一个不会来的结论",
		from: "\t\t\t\t\tdetails: makeDetails(hasChain ? \"chain\" : hasTasks ? \"parallel\" : \"single\")([]),\n\t\t\t\t\t// 用户拒绝不是成功：不带 isError，模型会当它「已派出」往下等结果。\n\t\t\t\t\tisError: true,",
		to: "\t\t\t\t\tdetails: makeDetails(hasChain ? \"chain\" : hasTasks ? \"parallel\" : \"single\")([]),\n\t\t\t\t\t// 用户拒绝不是成功：不带 isError，模型会当它「已派出」往下等结果。\n\t\t\t\t\tisError: false,",
	},
	{
		id: "M165",
		file: "index.ts",
		why: "execute 入口不再拦 taskFile 失败 → background 不 await 吞掉 isError，回到「假回执已后台派出 + 零台账零日志」（2026-11-10 真机：4 个后台任务静默消失）",
		from: "\t\t\tconst taskFileError = expandTaskFiles(params, ctx.cwd);\n\t\t\tif (taskFileError) {",
		to: "\t\t\tconst taskFileError: string | null = null;\n\t\t\tif (taskFileError) {",
	},
	{
		id: "M01",
		why: "agentKey 去掉 team 前缀 → 两个团队的同名角色塌成一个",
		from: "return a.team ? `${a.team}/${a.name}` : a.name;",
		to: "return a.name;",
	},
	{
		id: "M02",
		why: "channels 不做空值保护 → 项目层空数组抹掉 user 层声明",
		from: "const channels = meta.channels && meta.channels.length > 0 ? meta.channels : base.channels;",
		to: "const channels = meta.channels;",
	},
	{
		id: "M03",
		why: "roleTools 反序 → user 盖住 project",
		from: "...(userIndex?.roleTools ?? {}),\n\t\t\t\t\t\t...(projectIndex?.roleTools ?? {}),",
		to: "...(projectIndex?.roleTools ?? {}),\n\t\t\t\t\t\t...(userIndex?.roleTools ?? {}),",
	},
	{
		id: "M09",
		why: "包内层覆盖 user 层 → 用户改过的角色被包内版本顶掉",
		from: "...(packageIndex?.roleTools ?? {}),\n\t\t\t\t\t\t...(userIndex?.roleTools ?? {}),",
		to: "...(userIndex?.roleTools ?? {}),\n\t\t\t\t\t\t...(packageIndex?.roleTools ?? {}),",
	},
	{
		id: "M04",
		why: "精确名命中多条时不判歧义，取第一个 → 静默派错团队",
		from: "\tif (hits.length > 0) return { ambiguous: hits };",
		to: "\tif (hits.length > 0) return { agent: hits[0] };",
	},
	{
		id: "M05",
		why: "未声明 channels 时 fail-close → 忘声明的团队整个消失",
		from: "\t\tif (!Array.isArray(channels) || channels.length === 0) {",
		to: "\t\tif (!Array.isArray(channels) || channels.length === 0) {\n\t\t\treturn false;",
	},
	{
		id: "M06",
		why: "项目层不覆盖 user 层（合并顺序反了）",
		from: "\t\tfor (const agent of projectAgents) agentMap.set(agentKey(agent), agent);",
		to: "\t\tfor (const agent of userAgents) agentMap.set(agentKey(agent), agent);",
	},
	{
		id: "M07",
		why: "parseToolList 不 trim → 带空格的条目被逗号切错",
		from: "\t\t.filter((t): t is string => typeof t === \"string\")\n\t\t.map((t) => t.trim())",
		to: "\t\t.filter((t): t is string => typeof t === \"string\")\n\t\t.map((t) => t)",
	},
	{
		id: "M08",
		why: "nameVariants 回退到短团队名 → gstack-qa-lead 静默派给 gstack/qa-lead",
		from: "\t\tif (name.startsWith(`${t}-`)) return [{ team: t, name: name.slice(t.length + 1) }];",
		to: "\t\tif (name.startsWith(`${t}-`)) { const r = name.slice(t.length + 1); if (scoped.some((a) => a.team === t && a.name === r)) return [{ team: t, name: r }]; }",
	},
	{
		id: "M10",
		why: "--model 不剥 *-hr → 子进程 Model not found，派活全挂",
		from: "\tconst model = i.model && stripDynamicProvider(i.model);",
		to: "\tconst model = i.model;",
	},
	{
		id: "M11",
		why: "stripDynamicProvider 丢空值保护 → 没模型时派活抛 TypeError",
		from: 'if (!model || !model.includes("/")) return model;',
		to: 'if (!model.includes("/")) return model;',
	},
	{
		id: "M12",
		why: "scope 前缀比较不卡目录边界 → src/auth 误盖 src/authx（该拒的不拒、不该拒的误拒）",
		file: "scope.ts",
		from: "return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);",
		to: "return x === y || x.startsWith(y) || y.startsWith(x);",
	},
	{
		id: "M13",
		why: "卡死窗口不按 timeoutMs/4 收缩 → 短超时任务的 stuck 永远不触发",
		file: "result.ts",
		from: "return Math.min(baseMs, timeoutMs / 4);",
		to: "return baseMs;",
	},
	{
		id: "M14",
		why: "卡死判定忽略「有工具在跑」→ 长构建被误报成 stuck",
		file: "stuck.ts",
		from: 'if (i.status !== "running" || toolBusy || i.idleWindowMs === undefined) return { stuck: false, idleMs };',
		to: 'if (i.status !== "running" || i.idleWindowMs === undefined) return { stuck: false, idleMs };',
	},
	{
		id: "M258n",
		file: "overflow.ts",
		why: "后台也能借溢出槽 → 3 后台+1 前台时把保留位吃光，D5 防的锁死又回来",
		from: "\tif (i.kind === \"background\") return false;",
		to: "\tif (false) return false;",
	},
	{
		id: "M258o",
		file: "index.ts",
		why: "后台额度超额时不提「会被拒」→ 回执让主 agent 以为 4 个后台都在跑",
		from: "\tconst willReject = Math.max(0, count - backgroundCap);",
		to: "\tconst willReject = 0;",
	},
	{
		id: "M258p",
		file: "result.ts",
		why: "appendHead 不截断 → 头部缓冲区无限涨（换了个名字的同一种无界，appendCapped 的对照组）",
		from: "\treturn (prev + chunk).slice(0, cap);",
		to: "\treturn prev + chunk;",
	},
	{
		id: "M258q",
		file: "result.ts",
		why: "D3b addInflight 不登记 → 并行窗口 footer 退回「思考中」，工具挂死唯一的人眼信号消失",
		from: "\treturn [...(prev ?? []).filter((t) => t.id !== id), { id, name, startedAt: at }];",
		to: "\treturn [...(prev ?? [])];",
	},
	{
		id: "M258r",
		file: "result.ts",
		why: "D3b dropInflight 不移除 → 已结束的工具残留，footer 印错名字 / 错时长",
		from: "\tconst rest = (prev ?? []).filter((t) => t.id !== id);",
		to: "\tconst rest = [...(prev ?? [])];",
	},
	{
		id: "M258s",
		file: "render.ts",
		why: "D3b runningToolOf 不取最早开始的 → 并行时印刚起的短工具，挂住的那个被遮住",
		from: "\tif (list?.length) return list.reduce((a, b) => (b.startedAt < a.startedAt ? b : a));",
		to: "\tif (list?.length) return list[list.length - 1];",
	},
	{
		id: "M258t",
		file: "render.ts",
		why: "D3b footer 焦点段不读 inflightTools → end(A) 后又印「思考中」（D3b 原形）",
		from: "\tconst tool = runningToolOf(pick);",
		to: "\tconst tool = runningToolOf({ ...pick, inflightTools: undefined });",
	},
	{
		id: "M258u",
		file: "render.ts",
		why: "D3b status 详情行不读 inflightTools → footer 与详情行口径分叉",
		from: "\tconst tool = runningToolOf(r);",
		to: "\tconst tool = runningToolOf({ ...r, inflightTools: undefined });",
	},
	{
		id: "M258v",
		file: "index.ts",
		why: "D3b end 不按 id 移除 → 已结束的工具一直挂在显示上",
		from: "currentResult.inflightTools = inflightOnEnd(currentResult.inflightTools, event, currentResult.inflightCount);",
		to: "currentResult.inflightTools = currentResult.inflightTools;",
	},
	{
		id: "M258w",
		file: "runs.ts",
		why: "D3b mergeRunView 不合 inflightTools → 只在内存，footer 读盘侧永远看不到（D4 sawStream 同形）",
		from: "inflightTools: live.inflightTools, ",
		to: "",
	},
	{
		id: "M258x",
		file: "index.ts",
		why: "D3b 终态不清 inflightTools → 已结束的 run 台账里还挂着「在跑」的工具",
		from: "inflightTools: final ? undefined : currentResult.inflightTools,",
		to: "inflightTools: currentResult.inflightTools,",
	},
	{
		id: "M258y",
		file: "render.ts",
		why: "D3b status 详情行卡住分支退回 lastTool → 并行时 B 挂住判卡，详情行不点名卡在哪（最需要名字的那一刻没了）",
		from: "${tool ? ` · 卡在 ${tool.name}` : \"\"}",
		to: "${r.lastTool ? ` · 卡在 ${r.lastTool}` : \"\"}",
	},
	{
		id: "M258z",
		file: "index.ts",
		why: "D3b start 算了不赋值 → 永不登记（守卫在调用点时这类变异全量 1000 pass 照活，事后审查实测）",
		from: "currentResult.inflightTools = inflightOnStart(currentResult.inflightTools, event, Date.now());",
		to: "void inflightOnStart(currentResult.inflightTools, event, Date.now());",
	},
	{
		id: "M259a",
		file: "result.ts",
		why: "D3b 计数归零不整清 → id 对不上时已结束的工具一直挂在显示上",
		from: "\tif (countAfter === 0) return undefined;",
		to: "\tif (false) return undefined;",
	},
	{
		id: "M259b",
		file: "result.ts",
		why: "D3b start 守卫恒拒 → 永不登记（守卫原在调用点，if (false) 测不出）",
		from: "\tif (typeof id !== \"string\" || !id || !name) return prev ? [...prev] : undefined;",
		to: "\tif (true) return prev ? [...prev] : undefined;",
	},
	{
		id: "M259c",
		file: "index.ts",
		why: "D3b 卡死通知退回 lastTool → 并行时 B 挂住，通知说模型卡住、推荐 continue，而 continue 必被双写者闸拒",
		from: "const hangingTool = runningToolOf(currentResult)?.name;",
		to: "const hangingTool = currentResult.lastTool;",
	},
	{
		id: "M259d",
		file: "index.ts",
		why: "D3b footer 调用处丢字段 → render 内部全对、footer 照样印「思考中」（M258t 守不住调用处）",
		from: "runningRuns.length ? statusFocus(runningRuns, stuckOf, formatElapsed) : undefined,",
		to: "runningRuns.length ? statusFocus(runningRuns.map((x: any) => ({ ...x, inflightTools: undefined })), stuckOf, formatElapsed) : undefined,",
	},
	{
		id: "M259e",
		file: "render.ts",
		why: "D3b 同毫秒起点取后登记的 → 并行 start 背靠背同毫秒是常态，挂住的先起者被遮住",
		from: "(b.startedAt < a.startedAt ? b : a)",
		to: "(b.startedAt <= a.startedAt ? b : a)",
	},
	{
		id: "M259f",
		file: "index.ts",
		why: "D3b shutdown 终态不清 inflightTools → rec 是最后一份 running 快照，台账终态挂着「在跑」的工具",
		from: "\t\t\t\tinflightTools: undefined, // D3b",
		to: "\t\t\t\t// D3b",
	},
	{
		id: "M259g",
		file: "result.ts",
		why: "D3b end 的 id 分支被摘、全走按名字兜底 → 同名并行（两个 bash）删成先起的那个，挂住的被当成已结束",
		from: "\tif (typeof id === \"string\" && id) return dropInflight(prev, id);",
		to: "\tif (false) return dropInflight(prev, id);",
	},
	{
		id: "M259h",
		file: "index.ts",
		why: "stderr 回调退回 touch() →「有输出」被当成「有进展」，刷 lastActivityAt；判卡（stuck 的 idleMs）、续命（armTimeout）、占位档全读它，于是 toolCeilingMs 被单方面架空：吐着警告但永不返回的工具永不判卡（2026-11-12「挂 82 分钟」同一形态）",
		from: "\t\t\t\tcurrentResult.stderr = appendCapped(currentResult.stderr, chunk, STDERR_CAP);\n\t\t\t\tsyncRun();",
		to: "\t\t\t\tcurrentResult.stderr = appendCapped(currentResult.stderr, chunk, STDERR_CAP);\n\t\t\t\ttouch();",
	},
	{
		id: "M259i",
		file: "index.ts",
		why: "派活时不记渠道与运行面 → 观察期的「语音端派过活」「无 UI 场景跑过」两条判据永远等不到：台账里没有 origin 也没有 mode，全仓只剩这一条 feed 能答（2026-12-11 三角色评估的共同结论）",
		from: "\t\t\t\tkind: \"dispatch.context\",",
		to: "\t\t\t\tkind: \"run.start\",",
	},
	{
		id: "M259j",
		file: "notify.ts",
		why: "播报成功不留言 → 「跨端播报」判据只剩失败日志（notify-channel），成功投递永远无法确认；而成功是常态、失败是例外，静默的正是绝大多数",
		from: "\t\t\tkind: \"notify.attempt\",\n\t\t\tactor: \"subagent\",\n\t\t\ttarget: channel,",
		to: "\t\t\tkind: \"notify.failed\",\n\t\t\tactor: \"subagent\",\n\t\t\ttarget: channel,",
	},
	{
		id: "M259k",
		file: "index.ts",
		why: "summary 里的渠道与运行面写死 → 三个字段名还在（断言 toContain 照样绿），但记的是常量而不是本次派活的值：观察期判据拿到的是假数据。「字段名在」不等于「值对」，这是本仓反复踩的空断言形态",
		from: "\t\t\t\tsummary: `origin=${dispatchDefaults.origin} mode=${dispatchDefaults.mode} depth=${process.env.PI_SUBAGENT_DEPTH ?? \"0\"}`,",
		to: "\t\t\t\tsummary: `origin=terminal mode=tui depth=0`,",
	},
	{
		id: "M259l",
		file: "index.ts",
		why: "dispatch.context 丢了 depth → 子 agent 一律 --mode json 启动，depth>=2 的派活天然 mode=json；不记 depth，「子 agent 派孙 agent」会被读成「无 UI 一次性调用」，判据结论相反",
		from: " depth=${process.env.PI_SUBAGENT_DEPTH ?? \"0\"}`,",
		to: "`,",
	},
	{
		id: "M259m",
		file: "index.ts",
		why: "构造点的 origin 写死成常量 → 字段名与模板串都还在（M259k 那种写法仍绿），但记的不是本次派活的渠道；观察期「语音端派过活吗」拿到的是假数据。钉的是「值从哪来」，与 M259k 的「值写进 summary 没有」是两层",
		from: "\t\t// 要过几分钟才进 runSingleAgentOnce，那会儿模块变量早被下一次 execute 覆盖了。\n\t\torigin: currentOrigin(),",
		to: "\t\t// 要过几分钟才进 runSingleAgentOnce，那会儿模块变量早被下一次 execute 覆盖了。\n\t\torigin: \"terminal\",",
	},
	{
		id: "M258m",
		file: "index.ts",
		why: "溢出时先 return 再处理完整行 → 同一块里的 message_end / tool_execution_end 被静默丢掉（评审抓到的 Major）",
		from: "\t\t\t\tfor (const line of chunk.lines) processLine(line);\n\t\t\t\tif (chunk.overflowed && overflowNotices < 3) {",
		to: "\t\t\t\tif (chunk.overflowed && overflowNotices < 3) {\n\t\t\t\t\treturn;\n\t\t\t\t}\n\t\t\t\tfor (const line of chunk.lines) processLine(line);\n\t\t\t\tif (false) {",
	},
	{
		id: "M258j",
		file: "agents.ts",
		why: "后台上限退回 max（与前台同档）→ 派 4 个后台任务就锁死整个会话的派活，D5 原缺陷复活",
		from: "\t\tif (kind === \"background\" && this.background >= Math.max(0, this.max - 1)) return false;",
		to: "\t\tif (kind === \"background\" && this.background >= this.max) return false;",
	},
	{
		id: "M258k",
		file: "agents.ts",
		why: "acquire 不区分 kind → 后台不受单独额度约束（等于没修）",
		from: "\t\tif (kind === \"background\" && this.background >= Math.max(0, this.max - 1)) return false;",
		to: "\t\tif (false) return false;",
	},
	{
		id: "M258l",
		file: "agents.ts",
		why: "release 不回落 background 计数 → 后台额度用一次少一格，最终后台永远派不出去",
		from: "\t\tif (kind === \"background\" && this.background > 0) this.background--;",
		to: "\t\tif (false) this.background--;",
	},
	{
		id: "M258g",
		file: "result.ts",
		why: "toolBusyNow 无视 inflightCount、只看 lastTool → 并行时 end(A) 清空后 B 还在跑却算「不忙」（D3a 原缺陷，三个后果同时复活）",
		from: "\treturn r.inflightCount !== undefined ? r.inflightCount > 0 : Boolean(r.lastTool);",
		to: "\treturn Boolean(r.lastTool);",
	},
	{
		id: "M258h",
		file: "result.ts",
		why: "toolBusyNow 无视 lastTool 回落 → 老台账（无 inflightCount）全部算「不忙」，卡死告警对历史记录失效",
		from: "\treturn r.inflightCount !== undefined ? r.inflightCount > 0 : Boolean(r.lastTool);",
		to: "\treturn (r.inflightCount ?? 0) > 0;",
	},
	{
		id: "M258i",
		file: "result.ts",
		why: "inflightCount 只增不减 → 一次工具调用之后永远算「忙」，卡死与超时双双失效（同 M14b 的另一面）",
		from: "\treturn Math.max(0, (prev ?? 0) + delta);",
		to: "\treturn (prev ?? 0) + (delta > 0 ? delta : 0);",
	},
	{
		id: "M258e",
		file: "stuck.ts",
		why: "hasProgress 不认 sawStream → 首轮流式过但零轮零工具的 run 永不判卡死，要等超时被杀（D4 原缺陷）",
		from: "\t\t\thasProgress: r.turns > 0 || r.toolCalls > 0 || r.sawStream === true,",
		to: "\t\t\thasProgress: r.turns > 0 || r.toolCalls > 0,",
	},
	{
		id: "M258f",
		file: "stuck.ts",
		why: "hasProgress 无条件放行（不看 heardEvent/sawStream）→ 一切冷启动都按「卡死」报，告警被训练成没人看",
		from: "\tif (!i.hasProgress) return { stuck: false, idleMs };",
		to: "\tif (false) return { stuck: false, idleMs };",
	},
	{
		id: "M258a",
		file: "result.ts",
		why: "appendCapped 不截断 → stderr 内存无上限（长任务 / 崩前刷栈时峰值按全量走）",
		from: "\treturn next.length > cap ? next.slice(-cap) : next;",
		to: "\treturn next;",
	},
	{
		id: "M258b",
		file: "result.ts",
		why: "appendCapped 保留头部而不是尾部 → 落盘 slice(-4000) 拿到的不是最新错误，字面上截了却没用",
		from: "\treturn next.length > cap ? next.slice(-cap) : next;",
		to: "\treturn next.length > cap ? next.slice(0, cap) : next;",
	},
	{
		id: "M258c",
		file: "result.ts",
		why: "pushMessageCapped 不截断 → messages 内存无上限 + 父会话转写单行可到 MB 级",
		from: "\tif (list.length > cap) list.splice(0, list.length - cap);",
		to: "\tif (false) list.splice(0, list.length - cap);",
	},
	{
		id: "M258d",
		file: "result.ts",
		why: "行缓冲溢出不停 → 不带换行的长块把 buffer 拼到无限大（没有任何落盘出口能看出来）",
		from: "\tif (buffer.length > cap) {",
		to: "\tif (false) {",
	},
	{
		id: "M14b",
		why: "「有工具在跑」退回永真（没有上限）→ 工具挂死再久也不报，状态栏永远是绿的",
		file: "stuck.ts",
		from: "const toolBusy = toolInProgress(toolBusyNow(i), idleMs, i.toolCeilingMs);",
		to: "const toolBusy = toolBusyNow(i);",
	},
	{
		id: "M195",
		why: "toolInProgress 去掉上限 → 两个消费者（卡死、续命）同时退回永真，挂死的工具能续命到孤儿上限",
		file: "result.ts",
		from: "return busy && (ceilingMs === undefined || idleMs < ceilingMs);",
		to: "return busy;",
	},
	{
		id: "M196",
		why: "超时续命自己另算一份 busy（Boolean(lastTool)）→ 一边报「卡住」一边「还在干活、继续续命」（result.ts 明文禁止的矛盾）",
		file: "index.ts",
		from: "busy: toolInProgress(toolBusyNow(currentResult), idleMs, timeoutMs),",
		to: "busy: Boolean(currentResult.lastTool),",
	},
	{
		id: "M194",
		why: "footer 不印工具已跑时长 → 挂死 80 分钟的 bash 与正常长构建都只剩「bash」，唯一的区分信号消失",
		file: "render.ts",
		from: "\tconst toolFor = tool\n\t\t? ` ${formatElapsed(Math.max(0, now - (tool.startedAt ?? pick.updatedAt)))}`\n\t\t: \"\";",
		to: "\tconst toolFor = tool ? \"\" : \"\";",
	},
	{
		id: "M17",
		why: "scope 不做绝对化 → 绝对路径与相对路径永不重叠（所有平台静默放行，模型抄绝对路径是常态）",
		file: "scope.ts",
		from: "\tif (path.isAbsolute(s)) return s;\n\treturn path.resolve(cwd, s);",
		to: "\treturn s;",
	},
	{
		id: "M18",
		why: "卡死监视器不去重 → 同一任务每次轮询都告警一次，刷屏到没人再看",
		file: "stuck.ts",
		from: "\t\tif (fired) return;",
		to: "",
	},
	{
		id: "M15",
		why: "写范围闸的调用点被摘掉（纯函数照旧完美）→ 那条派发路径上根本不判冲突",
		file: "index.ts",
		from: 'const scopeError = batchScopeGate(scopeTasks(params.tasks, ctx.cwd), "并行批");',
		to: 'const scopeError = null as string | null;',
	},
	{
		id: "M16",
		why: "续跑不继承 writeScope → 跑一次 continue 台账里的范围就变「未声明」",
		file: "index.ts",
		from: "writeScope: scopeList(opts?.writeScope ?? prior?.writeScope),",
		to: "writeScope: scopeList(opts?.writeScope),",
	},
	{
		id: "M19",
		why: "卡死监视器没挂上（判据全部正确，但没人定时去问）→ 静默期间永远不会告警",
		file: "index.ts",
		// 必须保持语法合法：旧写法 `void (` 让 index.ts 加载异常、注册测试全部超时、
		// 整套测试跑不完 → 报「崩溃」而不是被这条断言杀死。`const _unused = ({` 让
		// 回调对象照常求值但不挂监视器，wiring 的 count("watchStuck(") 才能真的判红。
		from: "stuckWatch = watchStuck({",
		to: "stuckWatch = { stop: () => {} } as never; const _unused = ({",
	},
	{
		id: "M22",
		why: "feed 用覆盖写而不是追加 → 另一个写者已有的记录被整文件抹掉",
		file: "feed.ts",
		from: "fs.appendFileSync(file, line, { mode: 0o600 });",
		to: "fs.writeFileSync(file, line, { mode: 0o600 });",
	},
	{
		id: "M34",
		why: "readBoard 拿文件名反推 slot 再拼路径（消毒有损）→ 中文名文件静默读不到 / 两个文件内容错配",
		file: "board.ts",
		from: '		const e = readFileEntry(path.join(boardDir(root, runId), name), name.slice(0, -3));',
		to: '		const e = readSlot(root, runId, name.slice(0, -3));',
	},
	{
		id: "M35",
		why: "pruneBoards 不防 `_board` 自身是软链 → readdir 跟进去，目标里的真目录被递归删（不可逆）",
		file: "board.ts",
		from: "	if (root0.isSymbolicLink() || !root0.isDirectory()) return;",
		to: "	if (false) return;",
	},
	{
		id: "M30",
		why: "黑板按字节截而不是按码点 → 中文末尾被切成 U+FFFD，模型会把半个字符当内容继续推理",
		file: "board.ts",
		from: "	const chars = Array.from(s); // 码点，不是 UTF-16 code unit",
		to: "	const chars = s.split(\"\"); // 按 UTF-16 code unit",
	},
	{
		id: "M31",
		why: "摘要不排自己那一节 → Round 2 变成自问自答",
		file: "board.ts",
		from: "	const shown = entries.filter((e) => e.slot !== opts.excludeSlot && e.body.trim().length > 0);",
		to: "	const shown = entries.filter((e) => e.body.trim().length > 0);",
	},
	{
		id: "M32",
		why: "清理用目录 mtime 判过期 → 往已有文件里写不更新目录 mtime，刚写完的板会被误删",
		file: "board.ts",
		from: "			if (newestMtime(full) < cutoffMs) fs.rmSync(full, { recursive: true, force: true });",
		to: "			if (st.mtimeMs < cutoffMs) fs.rmSync(full, { recursive: true, force: true });",
	},
	{
		id: "M33",
		why: "槽位文件名不消毒 → 角色名里带斜杠就写到目录外（或建出子目录）",
		file: "board.ts",
		from: "\tif (safe === slot) return `${safe}.md`;",
		to: "	return `${slot}.md`;",
	},
	{
		id: "M25",
		why: "读侧跳过归一（直接 push 原始行）→ dispatch 的行读出来没有 kind，两源就没归到同一 schema",
		file: "feed.ts",
		from: "			const e = normalizeEntry(JSON.parse(line), source);",
		to: "			const e = JSON.parse(line) as FeedEntry;",
	},
	{
		id: "M26",
		why: "feed 写失败改成 throw → 旁路把 finally 的台账补写一起弄坏",
		file: "feed.ts",
		from: '		logMechanismError("feed-append", err, { sessionId: entry.runId, agent: entry.actor, detail: { file } });',
		to: "		throw err;",
	},
	{
		id: "M27",
		why: "timestamp 写成毫秒 → 调度层按秒筛时间窗时全部落在未来，静默读不到",
		file: "feed.ts",
		from: "		timestamp: now / 1000,",
		to: "		timestamp: now,",
	},
	{
		id: "M28",
		why: "去掉软链闸 → 同 uid 预置软链就能把活动流引到任意可写文件（errlog 有这道闸）",
		file: "feed.ts",
		from: "			if (fs.lstatSync(file).isSymbolicLink()) {",
		to: "			if (false as boolean) {",
	},
	{
		id: "M29",
		why: "跨源不做域名隔离 → 调度侧的行可以冒充 run.end，让「某任务结束了」凭空成立",
		file: "feed.ts",
		from: 'return source === "dispatch" && RESERVED.test(d.kind) ? `foreign.${d.kind}` : d.kind;',
		to: "return d.kind;",
	},
	{
		id: "M23",
		why: "feed 记录漏掉行尾换行 → 两条粘成一行，逐行 parse 全崩",
		file: "feed.ts",
		from: "\t\tline = `${JSON.stringify(entry)}\\n`;",
		to: "\t\tline = JSON.stringify(entry);",
	},
	{
		id: "M24",
		why: "feed 记录不写 timestamp → 调度层按时间窗筛时静默读不到（不报错，最隐蔽）",
		file: "feed.ts",
		from: "		timestamp: now / 1000,",
		to: "",
	},
	{
		id: "M20",
		why: "闸的实参被换成空数组 → 三处入口都在、判据都对，判的对象是空的（复检时这个变异存活过）",
		file: "index.ts",
		from: 'const scopeError = batchScopeGate(scopeTasks(params.tasks, ctx.cwd), "并行批");',
		to: 'const scopeError = batchScopeGate([], "并行批");',
	},
	{
		id: "M21",
		why: "跨批闸的任务收集漏掉一种模式（chain 单角色步）→ 那条路径上的派活完全不受闸约束",
		file: "scope.ts",
		from: "		add(step.agent, step.writeScope, step.cwd);",
		to: "",
	},

	{
		id: "M61",
		file: "runs.ts",
		why: "占位释放退回 90 分钟长时限 → 一条僵尸在写范围闸上占位一个半小时，同 scope 派活全被拒",
		from: "return r.turns > 0 ? IDLE_RELEASE_MS : COLD_RELEASE_MS;",
		to: "return ORPHAN_MAX_AGE_MS;",
	},
	{
		id: "M62",
		file: "runs.ts",
		why: "占位释放把「有工具在跑」也当短时限 → 20 分钟的构建期间占位被放行，别人撞进来写同一文件",
		from: "if (toolBusyNow(r)) return ORPHAN_MAX_AGE_MS;",
		to: "if (false) return ORPHAN_MAX_AGE_MS;",
	},
	{
		id: "M63",
		file: "index.ts",
		why: "shutdown 不写终态 → 台账停在 running：别人眼里是 85 分钟僵尸占位，用户眼里任务还在跑",
		from: 'stopReason: "shutdown",',
		to: 'stopReason: "stale",',
	},
	{
		id: "M64",
		file: "index.ts",
		why: "关机中允许把终态改回 running → shutdown 写的 shutdown 被 2 秒定时器覆盖",
		from: "if (shuttingDown && !final) return;",
		to: "if (false) return;",
	},
	{
		id: "M59",
		file: "index.ts",
		why: "continue 不拦「还在跑」→ 两个 pi 进程写同一 session 文件，会话被交错污染（LRN-20260727-007 那条）",
		from: 'if (priorRun?.status === "running") {',
		to: "if (false) {",
	},
	{
		id: "M60",
		file: "index.ts",
		why: "早退把 attempts 写死 1 → 覆盖上一轮的 .a1.out.json，第一轮的输出从此查不到",
		from: "\t\t\tattempts: earlyAttempts,\n\t\t\tagent: canonicalName,",
		to: "\t\t\tattempts: 1,\n\t\t\tagent: canonicalName,",
	},
	{
		id: "M65",
		file: "render.ts",
		why: "footer 焦点段丢掉状态字形 → 又退回「只有名字和文字」，颜色成了唯一通道（色弱就看不见了）",
		from: "return `${colored(displayAgent, STATUS_GLYPH.running!)} ${name} ${tail}${lv}`;",
		to: "return `${name} ${tail}${lv}`;",
	},
	{
		id: "M66",
		file: "render.ts",
		why: "首轮生成窗口（turns 仍为 0、事件已在流）退回「启动中」→ 谎报的范围又盖住整个首轮 thinking",
		from: "const heard = pick.heardEvent === true;",
		to: "const heard = false;",
	},
	{
		id: "M57",
		file: "render.ts",
		why: "statusFocus 不再优先报卡住的那条 → footer 退回「只有计数」，20 分钟一个像素不变",
		from: "const pick = stuckOne ?? [...running].sort(",
		to: "const pick = [...running].sort(",
	},
	{
		id: "M58",
		file: "render.ts",
		why: "statusFocus 丢掉工具名 → 看不出「在推进」还是「原地转」；或把「模型在出下一轮」误报成「启动中」",
		from: "\t\t: pick.turns > 0\n\t\t\t? t(`思考中 ${pick.turns} 轮`, `思考中 ${pick.turns} 輪`, `thinking, turn ${pick.turns}`)",
		to: "\t\t: false\n\t\t\t? t(`思考中 ${pick.turns} 轮`, `思考中 ${pick.turns} 輪`, `thinking, turn ${pick.turns}`)",
	},
	{
		id: "M55",
		file: "stuck.ts",
		why: "watchStuck 去掉 try/catch → 回调抛错变成 setInterval 里的未捕获异常，把主 agent 带走",
		from: "\t\t} catch (err) {\n\t\t\ttry {\n\t\t\t\ti.onError?.(err);",
		to: "\t\t} catch (err) {\n\t\t\tthrow err;\n\t\t\ttry {\n\t\t\t\ti.onError?.(err);",
	},
	{
		id: "M56",
		file: "runs.ts",
		why: "pruneRunFiles 读目录失败静默 return → 台账永不清理、磁盘慢慢涨，没人知道",
		from: "\t\tif ((err as NodeJS.ErrnoException)?.code !== \"ENOENT\") {\n\t\t\tlogMechanismError(\"prune-run\", err, { detail: { dir: RUN_DIR } });\n\t\t}",
		to: "",
	},
	{
		id: "M53",
		file: "board.ts",
		why: "relayPlan 板空时静默降级 → 模型以为中继发生了，其实什么都没带",
		from: 'return {\n\t\t\ttask: i.task,\n\t\t\tnote: "\\n\\n[中继：这块板是空的，没有其他成员的结论可带 —— 不要假设他们的观点]",\n\t\t};',
		to: 'return { task: i.task, note: "" };',
	},
	{
		id: "M54",
		file: "board.ts",
		why: "relayPlan 少了「查不到自己槽位」的警告 → 模型把自己的结论当成别人的",
		from: "const warn = i.ownSlot",
		to: "const warn = true",
	},
	{
		id: "M51",
		file: "agents.ts",
		why: "shouldRegisterTools 恒真 → 没有可见角色的渠道也注册整族工具，入口看得见点进去全是错",
		from: "return visibleAgentCount > 0;",
		to: "return true;",
	},
	{
		id: "M52",
		file: "agents.ts",
		why: "shouldRegisterTools 恒假 → 所有渠道的 subagent 工具集体消失（2026-10-25 踩过的形态）",
		from: "return visibleAgentCount > 0;",
		to: "return false;",
	},

	// --- status 展示层（verifier 报过：排序分支零回归保护） ---
	{
		id: "M40",
		file: "render.ts",
		why: "sortRunsForDisplay 去掉卡住优先 → 静默 80 分钟的任务沉到列表底部，恰是最该被看到的那条",
		from: "const rank = (r: T) => (stuckIds.has(r.sessionId) ? 0 : r.status === \"running\" ? 1 : 2);",
		to: "const rank = (_r: T) => 0;",
	},
	{
		id: "M41",
		file: "render.ts",
		why: "sortRunsForDisplay 去掉 running 优先 → 已结束的挤在还在跑的前面",
		from: "const rank = (r: T) => (stuckIds.has(r.sessionId) ? 0 : r.status === \"running\" ? 1 : 2);",
		to: "const rank = (r: T) => (stuckIds.has(r.sessionId) ? 0 : 1);",
	},
	{
		id: "M42",
		file: "render.ts",
		why: "shouldShowScope 退回 stuck 判据 → 健康在跑、未声明 scope 的任务整行消失（正是 verifier 抓到的回归）",
		from: "return hasScope || status === \"running\";",
		to: "return hasScope;",
	},
	{
		id: "M43",
		file: "render.ts",
		why: "renderRunHeadRow 不再用卡住字形 → 卡住的行看起来和正常在跑一样",
		from: "const glyph = i.stuck ? STUCK_GLYPH : (STATUS_GLYPH[i.status] ?? \"?\");",
		to: "const glyph = STATUS_GLYPH[i.status] ?? \"?\";",
	},
	{
		id: "M45",
		file: "render.ts",
		why: "filterRunsForSession 拿不到 parentId 时返回空 → 非交互运行时所有任务凭空消失，用户以为派活失败",
		from: "if (all || !parentId) return [...runs];",
		to: "if (all) return [...runs];",
	},
	{
		id: "M46",
		file: "render.ts",
		why: "filterRunsForSession 相等写成不等 → 显示的全是别的会话的历史，本会话的反而藏起来",
		from: "return runs.filter((r) => r.parentSessionId === parentId);",
		to: "return runs.filter((r) => r.parentSessionId !== parentId);",
	},
	{
		// 锚在 `seqOf` 的函数体，而不是某个调用点 —— 正则只有这一份（`render.ts` 复用
		// 这里的导出），以后挪调用方也不用跟着改锚点。
		id: "M44",
		file: "board.ts",
		why: "seqOf 丢掉批内序号 → 同批两个 worker 在 status 里无法区分",
		from: "return slot?.match(/#(\\d+)$/)?.[1] ?? \"-\";",
		to: "return \"-\";",
	},
	{
		id: "M48",
		file: "render.ts",
		why: "renderRunHeadRow 丢掉 agent 名 → 一屏看不出来在等谁",
		from: "return `${glyph}${seq} ${shortName}  ${i.elapsed}  ${i.tail}  ${i.sessionId}`;",
		to: "return `${glyph}${seq}  ${i.elapsed}  ${i.tail}  ${i.sessionId}`;",
	},
	{
		id: "M49",
		file: "index.ts",
		why: "status 的过滤丢掉 `all` 参数 → `all: true` 静默变成无操作（跨会话历史再没有出口）",
		from: "let runs = filterRunsForSession(raw, parentId, params.all);",
		to: "let runs = filterRunsForSession(raw, parentId, false);",
	},
	{
		id: "M50",
		file: "render.ts",
		why: "续跑行丢掉 `!r.background` → 后台完成行全挂 60+ 字符不可复制的命令（纯噪声挤占一屏）",
		from: "const canResume = stuck.stuck || r.status === \"running\" || r.status === \"failed\" || !r.background;",
		to: "const canResume = stuck.stuck || r.status === \"running\" || r.status === \"failed\";",
	},
	{
		id: "M67",
		file: "agents.ts",
		why: "childExcludeTools 忽略 readOnly → 只读派活仍拿着 write/edit，而 task 里的「只读」只是散文",
		from: "if (readOnly) excludes.push(\"write\", \"edit\");",
		to: "if (readOnly && maxDepth < 0) excludes.push(\"write\", \"edit\");",
	},
	{
		id: "M68",
		file: "agents.ts",
		why: "readOnly 连 bash 一起摘 → reviewer / verifier 的 git diff、跑测试全断（把只读做成沙箱）",
		from: "if (readOnly) excludes.push(\"write\", \"edit\");",
		to: "if (readOnly) excludes.push(\"write\", \"edit\", \"bash\");",
	},
	{
		id: "M69",
		file: "runs.ts",
		why: "tasksLookSame 前缀判据恒假 → 逐字复刻的重复派活永远不提示（实测那 6 个 run 正是这种）",
		from: "if (x.slice(0, DUP_PREFIX_CHARS) === y.slice(0, DUP_PREFIX_CHARS)) return true;",
		to: "if (x.slice(0, DUP_PREFIX_CHARS) === y.slice(0, DUP_PREFIX_CHARS) && x.length < 0) return true;",
	},
	{
		id: "M83",
		file: "agents.ts",
		why: "parseToolsFrontmatter 只认逗号串 → md 用 YAML 列表写法时发布门假阳，逼人改本来正确的文件",
		from: 'if (raw.startsWith("[")) {',
		to: 'if (raw.startsWith("[") && false) {',
	},
	{
		id: "M82",
		file: "index.ts",
		why: "failEarly 只写台账不写 .out.json → 后台派错角色名时 collect 一直显示「还没完成」，直到台账 stale",
		from: "\t\twriteStoredOutput({\n\t\t\tsessionId,\n\t\t\tagent: canonicalName,\n\t\t\tcwd: effectiveCwd,\n\t\t\tstatus: \"failed\",\n\t\t\tstopReason,",
		to: "\t\tvoid ({\n\t\t\tsessionId,\n\t\t\tagent: canonicalName,\n\t\t\tcwd: effectiveCwd,\n\t\t\tstatus: \"failed\",\n\t\t\tstopReason,",
	},
	{
		id: "M81",
		file: "agents.ts",
		why: "envReadOnly 只认 \"1\" → 人写 PI_SUBAGENT_READONLY=true 时静默失效，子 agent 拿回 write/edit（放宽而非报错）",
		from: 'return /^(1|true|yes|on)$/i.test((v ?? "").trim());',
		to: 'return (v ?? "").trim() === "1";',
	},
	{
		id: "M79",
		file: "index.ts",
		why: "PerTaskTimeout 去掉 maximum → tasks[]/chain 的单个任务能声明任意墙钟，孤儿目录清扫按上界推的假设失效",
		from: "minimum: 1,\n\t\tmaximum: MAX_TIMEOUT_MS,",
		to: "minimum: 1,",
	},
	{
		id: "M80",
		file: "agents.ts",
		why: "normalizeToolList 不过滤空白项 → `[\" \"]` 变成一条真白名单（`--tools \" \"`），角色拿到零工具且不报错",
		from: "const tools = list.map((t) => String(t).trim()).filter(Boolean);",
		to: "const tools = list.map((t) => String(t));",
	},
	{
		id: "M78",
		file: "result.ts",
		why: "getFinalOutput 退回「只取第一段文本」→ 分多段的结论后半截静默丢失（output 是主 agent 唯一能看到的）",
		from: 'if (texts.length > 0) return texts.join("\\n\\n");',
		to: "if (texts.length > 0) return texts[0]!;",
	},
	{
		id: "M76",
		file: "result.ts",
		why: "budgetNote 退回分钟四舍五入 → 4s 预算印成「0 分钟」、默认预算续一轮印成两个相等的数（已修过的原缺陷）",
		from: 'const declared = r.declaredTimeoutMs ? formatMillis(r.declaredTimeoutMs) : "未记录";',
		to: 'const declared = r.declaredTimeoutMs ? `${Math.round(r.declaredTimeoutMs / 60_000)} 分钟` : "未记录";',
	},
	{
		id: "M77",
		file: "agents.ts",
		why: "validThinkingLevel 不校验 → 台账里的垃圾档直接变成 --thinking garbage，子进程报错启动失败",
		from: "return THINKING_LEVELS.find((l) => l === s);",
		to: "return s as (typeof THINKING_LEVELS)[number] | undefined;",
	},
	{
		id: "M75",
		file: "runs.ts",
		why: "tasksLookSame 不挡非字符串 → 一条 task 为 null 的坏台账让派活入口抛 TypeError，整个进程派不了活",
		from: 'if (typeof a !== "string" || typeof b !== "string") return false;',
		to: 'if (typeof a !== "string" || typeof b !== "string") return true;',
	},
	{
		id: "M71",
		file: "agents.ts",
		why: "validModelSpec 不校验形状 → 空串/带空格的值直接进 --model（子进程静默回落到 pi 默认模型）",
		from: "return t && /^[\\w./:-]+$/.test(t) ? t : undefined;",
		to: "return t;",
	},
	{
		id: "M72",
		file: "agents.ts",
		why: "validModelSpec 只挡空串不挡怪字符 → 空格/分号能变成额外 argv 的内容",
		from: "return t && /^[\\w./:-]+$/.test(t) ? t : undefined;",
		to: "return t || undefined;",
	},
	{
		id: "M73",
		file: "agents.ts",
		why: "childEnv 不删只读键 → 非只读派活也带 PI_SUBAGENT_READONLY: undefined（子进程收到字面量）",
		from: 'if (!readOnly) delete env.PI_SUBAGENT_READONLY;',
		to: 'if (!readOnly && false) delete env.PI_SUBAGENT_READONLY;',
	},
	{
		id: "M74",
		file: "agents.ts",
		why: "childEnv 不下传只读 → 只读子 agent 自己派个孙子就能写（跨层绕过）",
		from: 'PI_SUBAGENT_READONLY: readOnly ? "1" : undefined,',
		to: "PI_SUBAGENT_READONLY: undefined,",
	},
	{
		id: "M142",
		file: "agents.ts",
		why: "开关 off 被绕过 → 关了 roleModels 配置照样生效（用户以为回滚了，实际没回）",
		from: "const roleModel = off ? undefined : i.roleModel;",
		to: "const roleModel = i.roleModel;",
	},
	{
		id: "M143",
		file: "agents.ts",
		why: "续跑来源被记成 param → 台账里用户从没传过的档冒充「用户指定」，排查时查不出是 sticky",
		from: '[validThinkingLevel(i.resumeLevel), "resume"],',
		to: '[validThinkingLevel(i.resumeLevel), "param"],',
	},
	{
		id: "M144",
		file: "agents.ts",
		why: "钉模型又吞掉派活方档位 → pinnedModel 那个 bug 被偷偷装回来（本批的核心修复）",
		from: 'const requestedModel =\n\t\tpick(i.paramsModel, "param") ??\n\t\tpick(i.resumeModel, "resume") ??',
		to: 'const requestedModel = pick(i.paramsModel, "param") ?? pick(i.resumeModel, "resume"); if (requestedModel) i = { ...i, dispatchLevel: undefined }; const _unused =',
	},
	{
		id: "M145",
		file: "agents.ts",
		why: "模型形状不校验 → 空串/空格/怪字符进 --model，子进程静默回落 pi 默认模型（台账里连「没传」都看不出）",
		from: 'const requestedModel =\n\t\tpick(i.paramsModel, "param") ??\n\t\tpick(i.resumeModel, "resume") ??',
		to: 'const requestedModel = (i.paramsModel || undefined) ?? (i.resumeModel || undefined) ??',
	},
	{
		id: "M146",
		file: "agents.ts",
		why: "roleModels 整表被忽略 → 配了 tier 却完全不生效（roleTools 当年同款事故）",
		from: "const map = index?.roleModels;",
		to: "const map = undefined as Record<string, unknown> | undefined;",
	},
	{
		id: "M147",
		file: "agents.ts",
		why: "tier 偏移写反 → 深活配浅档、浅活配深档，只有真派活才看得出",
		from: "{ light: -1, normal: 0, heavy: 1, deep: 2 }",
		to: "{ light: 1, normal: 0, heavy: -1, deep: -2 }",
	},
	{
		id: "M148",
		file: "agents.ts",
		why: "偏移不饱和 → anchor=max + deep 算出七档外的值，clamp 把它当「不合法」直接返回 off，思考被静默关掉",
		from: "const bounded = Math.max(0, Math.min(THINKING_LEVELS.length - 1, idx));",
		to: "const bounded = idx;",
	},
	{
		id: "M149",
		file: "agents.ts",
		why: "baseline 键不剥 -hr → 用户在 models.json 里看到的名字写进配置永远查不到",
		from: "const name = stripDynamicProvider(key.trim());",
		to: "const name = key.trim();",
	},
	{
		id: "M151",
		file: "agents.ts",
		why: "applyRoleModels 改传过滤后的 agents → voice-only 团队的角色在 terminal 派活时被误判成「键不存在」，而那条 stage 在白名单里，每批刷进返回文本",
		from: "const byKey = new Map(agents.map((a) => [agentKey(a), a]));",
		to: "const byKey = new Map(agents.filter((a) => a.source === \"project\").map((a) => [agentKey(a), a]));",
	},
	{
		id: "M155",
		file: "index.ts",
		why: "早退台账漏记档位 → 角色名拼错/cwd 错/槽位满这三类失败查不出本来会用哪一档",
		from: "\t\t\treadOnly,\n\t\t\ttimeoutMs,\n\t\t\t// 这两格是「本来会用哪个模型/哪一档」——早退不代表配置没意义，\n\t\t\t// 恰恰是配错（角色名错、槽位满）时最想核对的东西。\n\t\t\tmodel: resolved.model,\n\t\t\tthinkingLevel: resolved.thinkingLevel,\n\t\t\tthinkingSource: resolved.source,",
		to: "\t\t\treadOnly,\n\t\t\ttimeoutMs,\n\t\t\t// 这两格是「本来会用哪个模型/哪一档」——早退不代表配置没意义，\n\t\t\t// 恰恰是配错（角色名错、槽位满）时最想核对的东西。\n\t\t\tmodel: resolved.model,\n\t\t\tthinkingLevel: undefined,\n\t\t\tthinkingSource: undefined,",
	},	{
		id: "M153",
		file: "agents.ts",
		why: "defaultLevelFor 把 anchor 当默认档 → baseline 写了 {anchor, default} 时未配角色拿到锚点档，便宜模型又退回「尽力不思考」",
		from: "\t\treturn entry.default\n\t\t\t? { level: entry.default, why: \"baseline-default\" }\n\t\t\t: { level: entry.anchor, why: \"baseline-anchor\" };",
		to: "\t\treturn { level: entry.anchor, why: \"baseline-anchor\" };",
	},
	{
		id: "M154",
		file: "agents.ts",
		why: "capability=unknown 被当成「不支持」→ 查不到模型时默认档整层失效（换模型后未配角色静默退回 ctx）",
		from: 'if (cap === "reasoning") return { level: "high", why: "capability-high" };',
		to: 'if (cap === "unknown") return { level: "high", why: "capability-high" };',
	},	{
		id: "M152",
		file: "agents.ts",
		why: "roleModels.model 不被消费 → 配了模型等于没配（死配置，且 tier 会拿错的模型查 baseline）",
		from: "		(i.mode === \"off\" ? undefined : pick(i.roleModel?.model, \"roleModel\"));",
		to: "		undefined;",
	},	{
		id: "M150",
		file: "agents.ts",
		why: "loadAgentIndex 合并漏 roleModels → index.local.json 里配了却读不到（只改一处合并的经典事故）",
		from: "roleModels: { ...(main?.roleModels ?? {}), ...(local?.roleModels ?? {}) },",
		to: "roleModels: { ...(main?.roleModels ?? {}) },",
	},
	{
		id: "M70",
		file: "runs.ts",
		why: "recentDuplicateHint 不看 status → 同一件事失败重派时也喊「别重复」，而重派正是在修它",
		from: "r.status === \"done\" &&",
		to: "(r.status === \"done\" || r.status === \"failed\") &&",
	},
	{
		id: "M89",
		file: "render.ts",
		why: "finishLine 永远说「完成」→ 失败轮被印成一次按时交付（和把 401 渲染成绿勾那次同源）",
		from: '\t\t\t\t? t("失败", "失敗", "failed")',
		to: '\t\t\t\t? t("完成", "完成", "done")',
	},
	{
		id: "M90",
		file: "render.ts",
		why: "finishLine 分母退回 finishedAt → 派错角色这类早失败（exitCode 1 但无 finishedAt）整条消失在分母外，屏上「✗ 1/2 steps」配「完成」",
		from: "const done = results.filter((r) => r.exitCode !== -1);",
		to: "const done = results.filter((r) => r.finishedAt != null);",
	},
	{
		id: "M91",
		file: "render.ts",
		why: "总耗时改成求和 → parallel 并发批次印成成员耗时之和（三个 10 分钟的任务 = 30 分钟）",
		from: 'return `${clock} ${label} · ${t("耗时", "耗時", "took")} ${formatMillis(end - start)}`;',
		to: 'return `${clock} ${label} · ${t("耗时", "耗時", "took")} ${formatMillis(results.reduce((a, r) => a + (r.elapsedMs ?? 0), 0))}`;',
	},
	{
		id: "M92",
		file: "render.ts",
		why: "chain 去掉「到尾」判定 → 第 1 步跑完就印「完成」，链上还有两步没动",
		from: "details.totalSteps == null || Math.max(0, ...details.results.map((r) => r.step ?? 0)) >= details.totalSteps;",
		to: "true;",
	},
	{
		id: "M93",
		file: "render.ts",
		why: "chain 标题分母退回 results.length → 「✗ 1/2 steps」那一栏变成「1/1 steps」，像跑完了",
		from: "const stepsLabel = `${successCount}/${totalSteps} steps`;",
		to: "const stepsLabel = `${successCount}/${details.results.length} steps`;",
	},
	{
		id: "M84",
		file: "index.ts",
		why: "thinking 枚举少一个值 → 模型按工具描述传 `xhigh` 会被 pi-schema 拒掉（选项就是契约的一部分）",
		from: '["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const,',
		to: '["off", "minimal", "low", "medium", "high", "max"] as const,',
	},
	// ── steer.ts（S1 中途指令通道）─────────────────────────────
	{
		id: "M94",
		file: "steer.ts",
		why: "wx 换成 w → 并发写同一目录时后写者静默覆盖前写者，指令凭空消失",
		from: '{ flag: "wx", mode: 0o600 }',
		to: '{ mode: 0o600 }',
	},
	{
		id: "M95",
		file: "steer.ts",
		why: "去掉 O_NONBLOCK → lstat 与 open 之间被换成 FIFO 时永久阻塞，整个 agent loop 挂死",
		from: "export const STEER_OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;",
		to: "export const STEER_OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;",
	},
	{
		id: "M96",
		file: "steer.ts",
		why: "去掉空串早退 → 写者刚 wx 建好还没 write 时被消费，注入一条空指令且原指令永久丢失",
		from: "\t\t\tif (!text) continue;",
		to: "",
	},
	{
		id: "M97",
		file: "steer.ts",
		why: "seq 起点只扫 .md → 全消费后回落到 1，覆盖已存在的 .ack（内容丢失、acked 少算）",
		from: 'const names = fs.readdirSync(dir).filter((n) => n.endsWith(".md") || n.endsWith(".ack"));',
		to: 'const names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));',
	},
	{
		id: "M98",
		file: "steer.ts",
		why: "seg 不挡 .. → sessionId 走路径穿越，mkdirSync 在仓库外建目录并写文件",
		from: 'if (!SAFE_SEG.test(name) || name === "." || name === "..")',
		to: "if (false)",
	},
	{
		id: "M99",
		file: "steer.ts",
		why: "playTell 长度按 UTF-16 单元计 → 300 个 emoji（1200 字节）被误拒",
		from: "\tconst codePoints = [...text].length;",
		to: "\tconst codePoints = text.length;",
	},
	{
		id: "M100",
		file: "steer.ts",
		why: "开关判据写成 Boolean → `PI_SUBAGENT_STEER=0`（关）被读成「开」，止血开关失效",
		from: 'export const steerEnabled = (): boolean => process.env.PI_SUBAGENT_STEER !== "0";',
		to: 'export const steerEnabled = (): boolean => Boolean(process.env.PI_SUBAGENT_STEER);',
	},
	// ── preempt.ts（S2 段 A 抢占）──────────────────────────────
	{
		id: "M111",
		file: "index.ts",
		why: "自己的 wake 不设静默窗口 → queueWake 的 followUp 抬高 hasPendingMessages，同轮并行跑的兄弟批次被当插话误抢",
		from: "\t\tselfWakeQuietUntil = Date.now() + SELF_WAKE_QUIET_MS;",
		to: "",
	},
	{
		id: "M112",
		file: "index.ts",
		why: "poller 不判静默窗口 → 同上，回声被当成用户插话",
		from: "\t\t\tif (Date.now() < selfWakeQuietUntil) return;",
		to: "",
	},
	{
		id: "M113",
		file: "index.ts",
		why: "抢占的 work 不进 inflightBackground → race 返回后 Promise 链被 GC，子进程 stdout 没人读，5 秒内 EPIPE 静默死亡",
		from: "\t\t\tinflightBackground.add(work);",
		to: "",
	},
	{
		id: "M114",
		file: "index.ts",
		why: "finishedAt 双源（内存再取一次 Date.now）→ deliveryKey 在 collect 与 queueWake 两路不一致，同一条结论推两遍",
		from: "\t\tcurrentResult.finishedAt = lastStoredFinishedAt ?? Date.now();",
		to: "\t\tcurrentResult.finishedAt = Date.now();",
	},
	{
		id: "M115",
		file: "index.ts",
		why: "抢占不写台账 → 台账 background:false 与 tool result background:true 矛盾，无参 collect 把这批当前台任务误读",
		from: "\t\t\t\t\tpersistRun({ ...rec, background: true, updatedAt: Date.now() });",
		to: "",
	},
	{
		id: "M116",
		file: "index.ts",
		why: "抢占不标 deliveredSessions → 已完成成员先进步 partial result，close 后 queueWake 再推一遍",
		from: "\t\t\tfor (const r of done) {\n\t\t\t\t// 键必须与 queueWake 算的一致：toSingle 从台账 RunRecord 拼，没有\n\t\t\t\t// finishedAt 字段 → 裸键（只有 sessionId）是 \"id#0\"，永远对不上成员 close\n\t\t\t\t// 时的真实时间戳。**只走 wakeKey 一处**（盘上 finishedAt 优先）：\n\t\t\t\t// 键的实现分成两处只会让下一次改动漏掉一边。\n\t\t\t\tconst dk = wakeKey(r, r.sessionId ? readStoredOutput(r.sessionId) : undefined);\n\t\t\t\tif (dk) deliveredSessions.add(dk);\n\t\t\t}",
		to: "",
	},
	{
		id: "M117",
		file: "index.ts",
		why: "run.end 不记未消费 steer → steer.sent 已写「已写入」但那条指令永远没人读，父 agent 拿假回执",
		from: "\t\t\tsteerLeftPending = steerCounts(RUN_DIR, opts.batchId, sessionId).pending;",
		to: "\t\t\tsteerLeftPending = 0;",
	},
	{
		id: "M118",
		file: "index.ts",
		why: "catch 与 finally 拆成两条链 → finally 派生的 promise 无人接，work reject 时 unhandledRejection（进程级）",
		from: "\t\t\t\t})\n\t\t\t\t.finally(() => {",
		to: "\t\t\t\t});\n\t\t\twork.finally(() => {",
	},
	{
		id: "M119",
		file: "index.ts",
		why: "syncRun 不查 preemptedBatches → 抢占后还在跑的成员每次写台账都把 background:true 翻回前台",
		from: "(opts?.batchId ? preemptedBatches.has(opts.batchId) : false) ||",
		to: "false ||",
	},
	{
		id: "M130",
		file: "index.ts",
		why: "/new 不复位 overflowUsed → 旧会话漏掉的一次减法让溢出槽永久缩水（默认 4 漏两次只剩 2），且没有任何地方能看出来",
		from: "\t\t// 此时上一会话的子进程已随 shutdown 全灭，归零是事实而非掩盖。\n\t\toverflowUsed = 0;",
		to: "\t\t// 此时上一会话的子进程已随 shutdown 全灭，归零是事实而非掩盖。",
	},
	{
		// 默认值改 0（刀 1）后，「空串走默认」与 `Number("")=0` 结果相同，原锚点失去判别力
		// （实测存活）。改成打「空白串」那一格：`"   "` 走 Number 会得 NaN → 落回默认，
		// 与「显式 0」不同；删掉 trim 判据后 `"   "` 仍落回默认，但 `" 4 "` 这种
		// 带空格的合法值会从 4 变成 4（不变）—— 所以改打 `Number.isFinite` 的边界：
		// 非法值必须落回默认而不是 0 以外的任意数。
		id: "M131",
		file: "overflow.ts",
		why: "非法 env 值不做 isFinite 守卫 → `PI_SUBAGENT_OVERFLOW=abc` 得 NaN，槽位计算全变 NaN",
		from: "\treturn Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_OVERFLOW_LIMIT;",
		to: "\treturn Math.floor(n);",
	},
	// ── 刀 0/1/2 新增文件（评审指出：205 条变异里 0 条覆盖它们）──
	{
		id: "M230",
		file: "killtarget.ts",
		why: "killTargets 不判 status → 已 done 的记录只要 pid 撞上活进程就被杀（误杀无关进程）",
		from: '\t\t(r) => r.status === "running" && typeof r.pid === "number" && alivePids.has(r.pid),',
		to: '\t\t(r) => typeof r.pid === "number" && alivePids.has(r.pid),',
	},
	{
		id: "M231",
		file: "killtarget.ts",
		why: "pidLooksOurs 不校验 pgid → pid 被系统复用后照样发 SIGTERM，打的是无关进程的整组",
		from: "\treturn i.actualPgid === i.pgid;",
		to: "\treturn true;",
	},
	{
		id: "M232",
		file: "dispatchmode.ts",
		why: "effectiveBackground 忽略 hasUI → pi -p / 桥被默认后台化，那里没有回推通道，结果直接丢",
		from: "\tif (!hasUI) return false;",
		to: "\tif (false) return false;",
	},
	{
		id: "M233",
		file: "dispatchmode.ts",
		why: "effectiveBackground 忽略显式 background:false → 用户明确要求同步也被后台化",
		from: "\tif (params.background !== undefined) return params.background;",
		to: "\tif (false) return false;",
	},
	{
		id: "M234",
		file: "batchdup.ts",
		why: "同批重复角色按槽位计数却漏掉第二个 → 用户报的「3 个任务起 4 个进程」永不报警",
		from: "\t\tarr.push(i + 1);",
		to: "\t\tif (arr.length === 0) arr.push(i + 1);",
	},
	{
		id: "M235",
		file: "render.ts",
		why: "queued 也画成 ⏳ → 并发 2 派 4 个时 4 个都在转，分不出「排队」与「在跑」（用户报的「只派了 1 个」误判来源）",
		from: '\t\t\t\t\t\tr.exitCode === -1 && r.queued && !details.background\n\t\t\t\t\t\t\t? theme.fg("muted", "·")\n\t\t\t\t\t\t\t: r.exitCode === -1',
		to: '\t\t\t\t\t\tr.exitCode === -1',
	},
	{
		id: "M236",
		file: "render.ts",
		why: "标题不分开报 running 与 queued → 「4 running」看不出其中 2 个还在排队",
		from: "\t\t\t\t\t\t\t? `${successCount + failCount}/${details.results.length} done, ${placeholders - queuedCount} running` +\n\t\t\t\t\t\t\t\t(queuedCount > 0 ? t(`, ${queuedCount} 排队`, `, ${queuedCount} 排隊`, `, ${queuedCount} queued`) : \"\")",
		to: "\t\t\t\t\t\t\t? `${successCount + failCount}/${details.results.length} done, ${placeholders} running`",
	},
	{
		id: "M237",
		file: "render.ts",
		why: "keepWatchingRuns 恒 false → 轮询到点必停，卡住后 footer 数字冻结（用户实测卡 5m 挂十几分钟）",
		from: '\treturn runs.some((r) => r.status === "running");',
		to: "\treturn false;",
	},
	{
		id: "M238",
		file: "agents.ts",
		why: "bestGuess 不要求唯一命中 → 有多个前缀候选时乱给「改成 X」，把模型引到错角色",
		from: "\tif (hits.length !== 1) return null;",
		to: "\tif (hits.length < 1) return null;",
	},
	{
		id: "M239",
		file: "render.ts",
		why: "teamSummaryLine 不列角色名 → subagent_list 摘要仍是「N 人」空壳，模型凭先验编 oracle/architect",
		from: '\treturn `## ${head}${cat} · ${i.roles.length} 人\\n  ${i.roles.join(", ")}`;',
		to: '\treturn `## ${head}${cat} · ${i.roles.length} 人`;',
	},
	{
		id: "M240",
		file: "stuck.ts",
		why: "stuckEntryLines 不过 oneLine → 子进程 stdout 里的换行串进对话流（布局破坏 + 注入面）",
		from: '\tconst head =\n\t\t`\u26a0 \u5b50\u4efb\u52a1\u5361\u4f4f\uff1a${oneLine(d.agent)} \u00b7 ${oneLine(d.elapsed)} \u00b7 ${oneLine(d.detail)}` +\n\t\t`\\n   sessionId: ${oneLine(d.sessionId)}`;',
		to: '\tconst head =\n\t\t`\u26a0 \u5b50\u4efb\u52a1\u5361\u4f4f\uff1a${d.agent} \u00b7 ${d.elapsed} \u00b7 ${d.detail}` +\n\t\t`\\n   sessionId: ${d.sessionId}`;',
	},
	{
		id: "M241",
		file: "index.ts",
		why: "appendEntry 与 registerEntryRenderer 的 type 漂开 → 宿主 `if (!renderer) return` 静默不渲染（这条 bug 真实发生过）",
		from: 'pi.registerEntryRenderer(STUCK_CUSTOM_TYPE,',
		to: 'pi.registerEntryRenderer("subagent-stuck-v2",',
	},
	{
		id: "M242",
		file: "index.ts",
		why: "sendMessage 把 display 开回来 → 告警进模型上下文（违反需求「可见但不进上下文」）且与 appendEntry 重复渲染两遍",
		from: 'content: stuckNoticeText(n, formatElapsed), display: false',
		to: 'content: stuckNoticeText(n, formatElapsed), display: true',
	},
	{
		id: "M243",
		file: "agents.ts",
		why: "agentFixSuggestion 恒返回空串 → single 路径只剩 Available 列表，用户换个模式又踩一遍（实测就是这个形态）",
		from: '\treturn guess ? `\\n**\u628a agent \u6539\u6210 "${guess}"\uff0c\u5176\u4f59\u53c2\u6570\u4e0d\u7528\u52a8\u5c31\u80fd\u91cd\u6d3e\u3002**` : "";',
		to: '\treturn "";',
	},
	{
		id: "M244",
		file: "index.ts",
		why: "single 路径不调 agentFixSuggestion → 与 batch 预检漂成两套文案（M243 的上游，单独钉住接线）",
		from: '\t\t\t\tagentFixSuggestion(agents, agentName, opts?.team);',
		to: "\t\t\t\t\"\";",
	},
	{
		id: "M245",
		file: "render.ts",
		why: "排队成员的正文仍写 (running...) → 同一屏里「0 running, 2 排队」与两行 (running...) 自相矛盾（实测截图就是这个形态）",
		from: '\t\t\t\t\tr.exitCode === -1 && r.queued && !details.background\n\t\t\t\t\t\t? t("（排队中，等前面的让出并发槽）", "（排隊中，等前面的讓出並行槽）", "(queued; waiting for a slot)")\n\t\t\t\t\t\t: backgroundLabel,',
		to: "\t\t\t\t\tbackgroundLabel,",
	},
	{
		id: "M246",
		file: "index.ts",
		why: "run 期间不开轮询 → footer 冻在第一次算出的值（实测 sleep 70 全程只显示「思考中」，一次「卡 30s」都没出现）",
		from: '\t\t\twatchStatusForAWhile(opts?.ui ?? null);\n\n\t\t\t// \u5361\u6b7b\u76d1\u89c6',
		to: '\t\t\t// \u5361\u6b7b\u76d1\u89c6',
	},
	{
		id: "M247",
		file: "runs.ts",
		why: "mergeRunView 直接返回盘上那份 → lastTool 用节流落后的值，footer 误报「卡 Xs」而告警不响（实测过）",
		from: '\treturn { ...onDisk, lastTool: live.lastTool, inflightCount: live.inflightCount, inflightTools: live.inflightTools, lastEventTs: live.lastEventTs };',
		to: "\treturn onDisk;",
	},
	{
		id: "M248",
		file: "index.ts",
		why: "footer 不用 mergeRunView（退回优先读盘）→ 判据与告警分叉回来",
		from: '.map((id) => mergeRunView(onDisk.get(id), liveRuns.get(id)))',
		to: '.map((id) => onDisk.get(id) ?? liveRuns.get(id))',
	},
	{
		id: "M249",
		file: "index.ts",
		why: "tool_execution_start 不 force → 静默期内 lastTool 写不出去，footer 永远是「思考中」，没东西可计时（探针实测 8 秒仍是 tool=-）",
		from: '\t\t\t\t\t\t// force\uff1a\u5de5\u5177\u540d\u5b57\u521a\u53d8\uff0c\u754c\u9762\u8981\u7acb\u523b\u770b\u5230\u300c\u5728\u8dd1\u4ec0\u4e48\u300d\uff08\u5426\u5219\u9759\u9ed8\u671f\u5185\u6c38\u8fdc\u662f\u7a7a\uff09\n\t\t\t\t\t\ttouch(true);',
		to: '\t\t\t\t\t\ttouch();',
	},
	{
		id: "M250",
		file: "index.ts",
		why: "touch 丢掉 force 参数 → 起止那两处 force 白写，静默期还是不更新",
		from: '\t\t\t\tsyncRun(undefined, force);',
		to: '\t\t\t\tsyncRun();',
	},
	{
		id: "M251",
		file: "runs.ts",
		why: "neverStartedSessionIds 把 running 也算「没起来」→ 跑得好好的成员被报成从未启动（比不报更坏）",
		from: '\t\tif (!seen.has(id) && !out.includes(id)) out.push(id);',
		to: '\t\tif (!out.includes(id)) out.push(id);',
	},
	{
		id: "M252",
		file: "runs.ts",
		why: "neverStartedSessionIds 恒返回空 → 哨兵永不报警，「4 派 1」照样静默（断言是空的才最坏）",
		from: '\tconst seen = new Set(ledger.map((r) => r.sessionId));',
		to: '\tconst seen = new Set([...ledger.map((r) => r.sessionId), ...planned]);',
	},
	{
		id: "M252a",
		file: "runs.ts",
		why: "parityMissing 恒返回空 → 哨兵永不报警，「4 派 1」又变静默（纯函数空断言比没函数更坏）",
		from: '\tfor (const id of planned.slice(0, startable)) {',
		to: '\tfor (const id of planned.slice(0, 0)) {',
	},
	{
		id: "M252b",
		file: "runs.ts",
		why: "parityMissing 忽略 startable 上界 → 排队等槽的成员被报成「从未启动」（派 8 并发 2 必踩，与回执「排队不会失败」矛盾）",
		from: '\tconst startable = Math.min(planned.length, finished + Math.max(1, concurrency));',
		to: '\tconst startable = planned.length;',
	},
	{
		id: "M253",
		file: "index.ts",
		why: "哨兵不查 shuttingDown → 换会话后往作废 runtime 推消息（官方契约：session_shutdown 要幂等清理）",
		from: '\t\tif (shuttingDown) return;\n\t\ttry {\n\t\t\tconst left = backgroundBatches.get(batchId);',
		to: '\t\ttry {\n\t\t\tconst left = backgroundBatches.get(batchId);',
	},
	{
		id: "M254",
		file: "index.ts",
		why: "background 占位标 queued → 它们永不更新，界面把在跑的成员全画成「排队」（2026-12-09 真机：5 个全排队而 footer 说 4 运行中）",
		from: '\t\texitCode: -1,\n\t\t// **\u4e0d\u6807 `queued`**',
		to: '\t\texitCode: -1,\n\t\tqueued: true,\n\t\t// **\u4e0d\u6807 `queued`**',
	},
	{
		id: "M256",
		file: "index.ts",
		why: "工具描述不写容量规则 → 主 agent 不知道「任务数 8 / 同时 4」是两个数，派 5 个后把排队的第 5 个当失败（2026-12-09 现场）",
		from: "`Capacity: up to ${MAX_PARALLEL_TASKS} tasks per batch, but only ${MAX_CHILDREN} subagent processes run at once",
		to: "`Capacity: up to 8 tasks per batch, but only ${MAX_CHILDREN} subagent processes run at once",
	},
	{
		id: "M257",
		file: "index.ts",
		why: "queuedSlotsNote 恒返回空串 → 回执只说「已派出 5 个」，主 agent 不知道有 1 个在等，把那 90 秒误判成失败",
		from: '\tif (count <= concurrency) return "";',
		to: '\treturn "";',
	},
	{
		id: "M258",
		file: "lang.ts",
		why: "语言三元的条件写反（l !== \"en\"）→ 默认中文环境反而输出英文，而「默认路径必须还是中文」那几条断言会红；`en` / `zh-Hant` 两个值也会整体系错位",
		from: 'return l === "en" ? en : l === "zh-Hant" ? zhHant : zh;',
		to: 'return l !== "en" ? en : l === "zh-Hant" ? zhHant : zh;',
	},
	{
		id: "M260",
		file: "lang.ts",
		why: "繁体分支落回简体 → `zh-Hant` 这个取值形同虚设，繁体用户看到的是简体",
		from: '\tif (v === "zh-Hant") return "zh-Hant";',
		to: '\tif (v === "zh-Hant") return "zh";',
	},
	{
		id: "M261",
		file: "lang.ts",
		why: "非法值不回落到 zh 而落到 en → 「只认三个字面量」的承诺作废，一个拼写错误就把中文用户切成英文",
		from: '\treturn "zh";',
		to: '\treturn "en";',
	},
	{
		id: "M137",
		file: "index.ts",
		why: "kill 键改成 ctrl+k → 它是内置的 tui.editor.deleteToLineEnd，pi 会拒绝注册（conflicts with built-in shortcut），快捷键直接失效",
		from: "\tpi.registerShortcut(\"ctrl+alt+k\", {",
		to: "\tpi.registerShortcut(\"ctrl+k\", {",
	},
	{
		id: "M140",
		file: "index.ts",
		why: "入口不展开 tasks[] 成员 → 前台 parallel 拿到 undefined，崩在 redactForDisk 的 .replace 上（本批真实 P0）",
		from: "\tfor (const [i, t] of (params.tasks ?? []).entries()) {\n\t\tconst bad = expand(`tasks[${i}] ${t.agent}`, t);",
		to: "\tfor (const [i, t] of ([] as NonNullable<typeof params.tasks>).entries()) {\n\t\tconst bad = expand(`tasks[${i}] ${t.agent}`, t);",
	},
	{
		id: "M141",
		file: "index.ts",
		why: "taskFile 不设上限 → 正文超 ARG_MAX 时 spawn 抛 E2BIG，报错完全不指向 taskFile",
		from: "\t\tif (size > TASK_FILE_MAX_BYTES) {",
		to: "\t\tif (false) {",
	},
	{
		id: "M138",
		file: "index.ts",
		why: "taskFile 不与 task 互斥 → 两个都传时静默取其一，调用方以为用上了文件其实是空任务",
		from: "\tif (i.task?.trim()) {\n\t\treturn { error: \"task 与 taskFile 只能二选一 —— 传 taskFile 时 task 留空。\" };\n\t}",
		to: "",
	},
	{
		id: "M139",
		file: "index.ts",
		why: "taskFile 按进程 cwd 而不是传入的 cwd 解析 → 会话切过目录时读错文件",
		from: "\t\tconst abs = path.resolve(cwd, tf);",
		to: "\t\tconst abs = path.resolve(tf);",
	},
	{
		id: "M136",
		file: "index.ts",
		why: "stale ctx 也当机制错误记日志 → /reload 后每次都被记进 _errors.log，真错误被噪音淹掉",
		from: "\t\t\t\t\tif (!isStaleCtxError(err)) {",
		to: "\t\t\t\t\tif (true) {",
	},
	{
		id: "M135",
		file: "index.ts",
		why: "queueWake 完全去掉去重早退 → 同一条结论被推两遍（collect 先交付 + 成员 close 再推）",
		from: "\tif (dk && deliveredSessions.has(dk)) return;",
		to: "",
	},
	{
		id: "M188",
		file: "index.ts",
		why: "flush 时不再复查已交付集合 → 入队到 flush 之间被 collect 取走的结论照旧推一遍（A5）",
		from: "\t\tif (dk && deliveredSessions.has(dk)) continue;",
		to: "",
	},
	{
		id: "M193",
		file: "index.ts",
		why: "stopWakeTimer 不清定时器 → aborted（Esc）后 400ms 那批照推，等于用户按了 Esc 又被叫起来",
		from: "\t\tclearTimeout(wakeTimer);",
		to: "",
	},
	{
		id: "M192",
		file: "index.ts",
		why: "拼接后不认领（不写 deliveredSessions）→ 同一条结果在一条消息里出现两遍 / 下一次边界再推一遍",
		from: "\t\t// 同键第二次进来也靠这行挡掉（一条消息里同一个成员出现两遍）。\n\t\tif (dk) deliveredSessions.add(dk);",
		to: "",
	},
	{
		id: "M189",
		file: "index.ts",
		why: "父进程在跑时也直接推 → followUp 排到本轮结束才投，那一轮里 collect 过的结论被重喂一遍，pending 计数也是旧的",
		from: "\t\tif (parentRunActive) return;",
		to: "",
	},
	{
		id: "M190",
		file: "index.ts",
		why: "turn_end 不判「这一轮没有待执行的 tool call」→ 模型还会接着跑时就把结论塞进队列，内容与去重判据都提前冻结",
		from: "\t\tif (event.toolResults.length > 0) return;",
		to: "",
	},
	{
		id: "M191",
		file: "index.ts",
		why: "去重键退回内存值 → 早退/续跑等路径上内存与 .out.json 不同源，键对不上 = 去重静默失效",
		from: "\treturn deliveryKey({ sessionId: r.sessionId, finishedAt: stored?.finishedAt ?? r.finishedAt });",
		to: "\treturn deliveryKey({ sessionId: r.sessionId, finishedAt: r.finishedAt });",
	},
	{
		id: "M133",
		file: "index.ts",
		why: "queueWake 的摘登记放回去重早退之后 → 被 deliveredSessions 挡掉的成员永远留在 backgroundBatches，preemptedBatches 永不清，S3 溢出闸被永久放开",
		from: "\tif (batchId && result.sessionId) backgroundBatches.get(batchId)?.delete(result.sessionId);\n\t// collect 已经交付过的别再推一遍：模型可能用 waitMs 先取走了结果。",
		to: "\t// collect 已经交付过的别再推一遍：模型可能用 waitMs 先取走了结果。",
	},
	{
		id: "M134",
		file: "index.ts",
		why: "收口兜底不 force 释放 → 成员 fn 抛错时 onTaskDone 根本不被调，登记残留让 preemptedBatches 永不清",
		from: "\t\t\t\t\tforceReleasePreemptedBatch(dispatchBatchId);",
		to: "",
	},
	{
		id: "M132",
		file: "release.ts",
		why: "释放判据退回 liveRuns.status 旁证 → 多个成员在同一事件循环 tick 内 close 时旁证提前变真，先跑的那个 onTaskDone 就删掉 preemptedBatches，其余成员的回推被跳过",
		from: "\tconst pending = maps.backgroundBatches.get(batchId);\n\tif (pending && pending.size > 0) return;\n\tif (pending) maps.backgroundBatches.delete(batchId);\n\tmaps.preemptedBatches.delete(batchId);",
		to: "\tconst pending = maps.backgroundBatches.get(batchId);\n\tif (pending) return;\n\tmaps.preemptedBatches.delete(batchId);",
	},
	{
		id: "M124",
		file: "overflow.ts",
		why: "溢出放行不看「有没有被抢占批次」→ 只要槽满就能借位，「加人」退化成「无限并发」",
		from: "\tif (i.preemptedBatches <= 0) return false;",
		to: "",
	},
	{
		id: "M125",
		file: "overflow.ts",
		why: "溢出放行不看 overflowUsed → 溢出槽无限用，8 进程上限形同虚设",
		from: "\treturn i.overflowUsed < i.limit;",
		to: "\treturn true;",
	},
	{
		id: "M126",
		file: "overflow.ts",
		why: "溢出放行不看槽是否真的满了 → 没满也借溢出位，overflowUsed 空转、日志里「槽满借位」是假的",
		from: "\tif (i.slotsUsed < i.maxChildren) return false;",
		to: "",
	},
	{
		id: "M127",
		file: "overflow.ts",
		why: "capacityText 给 macOS 也印内存读数 → 把 os.freemem 的假数据（偏差 60 倍）引回来",
		from: "\tif (c.memoryApplicable && c.freeGb !== undefined) sysParts.push(`可用内存 ${c.freeGb.toFixed(1)} GB`);",
		to: "\tif (c.freeGb !== undefined) sysParts.push(`可用内存 ${c.freeGb.toFixed(1)} GB`);",
	},
	{
		id: "M128",
		file: "index.ts",
		why: "溢出槽释放时不减 overflowUsed → 溢出能力用一次就永久消失",
		from: "\t\t\toverflowUsed--;",
		to: "",
	},
	{
		id: "M129",
		file: "index.ts",
		why: "溢出那次也调 childSlots.release() → 没 acquire 却多减一个，常驻槽被永久让出一个",
		from: "\t\tif (usedOverflow) {",
		to: "\t\tif (false) {",
	},
	{
		id: "M120",
		file: "index.ts",
		why: "kill 键遍历 liveProcs → 把用户没让杀的正常批次全端了；必须只遍历 preemptedProcs",
		from: "\t\tconst targets = [...preemptedProcs.entries()].filter(\n\t\t\t([batchId, set]) => set.size > 0 && preemptedBatches.has(batchId),\n\t\t);",
		to: "\t\tconst targets = [...liveProcs].map((p) => [\"x\", new Set([p])] as const);",
	},
	{
		id: "M120b",
		file: "index.ts",
		why: "kill 键只按 size 过滤、不查 preemptedBatches → spawn 时刻就登记的正常前台批次会被一键杀掉（用户没让杀的活）",
		from: "\t\t\t([batchId, set]) => set.size > 0 && preemptedBatches.has(batchId),",
		to: "\t\t\t\t([, set]) => set.size > 0,",
	},
	{
		id: "M121",
		file: "index.ts",
		why: "杀前不验活 → 对已退出进程组发信号 ESRCH，killed 计数虚高且掩盖真没杀到的",
		from: "\t\t\t\tif (proc.exitCode !== null || proc.signalCode !== null) continue;",
		to: "",
	},
	{
		id: "M122",
		file: "index.ts",
		why: "抢占前台不 detached → killProc 的 -pid 整组杀失效，bash 孙进程成孤儿（≈300MB/个）",
		from: "\t\t\t\tdetached: true,\n\t\t\t\t// A6：成员 spawn 后把 proc 登记进来，kill 快捷键才有靶子。",
		to: "",
	},
	{
		id: "M123",
		file: "index.ts",
		why: "spawn 不上报 proc → kill 键没有靶子，登记表恒空，按键只报「无可杀」",
		from: "\t\t\topts?.onProc?.(proc);",
		to: "",
	},
	{
		id: "M109",
		file: "index.ts",
		why: "部分结果块没有 exitCode 补位（在 index.ts）→ isFailedResult 判 undefined!==0，全画红叉",
		from: "\t\t\t\t\texitCode: runningFlag ? -1 : 0,",
		to: "\t\t\t\t\texitCode: undefined as unknown as number,",
	},
	{
		id: "M110",
		file: "index.ts",
		why: "链式并行步漏 onTaskDone → 抢占 chain 并行步后成员不回推、两条登记永不清",
		from: "\t\t\t\t\tfor (const r of rs) onTaskDone?.(r);",
		to: "",
	},
	{
		id: "M104",
		file: "preempt.ts",
		why: "边沿初始值一律 false（不记基线）→ 开批前就排着的 followUp 会被当成新插话，门槛一到无条件抢",
		from: "batches.set(batchId, { batchId, startedAt, baselinePending: pendingAtStart, sawPending: pendingAtStart });",
		to: "batches.set(batchId, { batchId, startedAt, baselinePending: pendingAtStart, sawPending: false });",
	},
	{
		id: "M105",
		file: "preempt.ts",
		why: "门槛判定退回真实时钟 → 「纯函数可单测」不成立，门槛测试只能靠时钟巧合",
		from: "if (now - b.startedAt < preemptAfter) continue;",
		to: "if (Date.now() - b.startedAt < preemptAfter) continue;",
	},
	{
		id: "M106",
		file: "preempt.ts",
		why: "去掉门槛判定 → 任何 pending 都立刻抢，30 秒内的小批也被打断",
		from: "if (now - b.startedAt < preemptAfter) continue;",
		to: "",
	},
	{
		id: "M107",
		file: "preempt.ts",
		why: "pending 消失后不重置 sawPending → 同一批抢过一次后，下一句插话永远抢不动",
		from: "\t\tfor (const b of batches.values()) b.sawPending = false;",
		to: "",
	},
	{
		id: "M108",
		file: "preempt.ts",
		why: "部分结果不写「抢占非失败」→ 模型把部分结果当整批完成，直接向用户汇报",
		from: "（抢占，非失败）",
		to: "",
	},
	{
		id: "M103",
		file: "steer.ts",
		why: "首次建目录不接 EEXIST → 多个父并行第一次写同一个 run 时，后到的直接抛错（生产里就是「并行下发必有一个失败」）。测试用「8 进程 + 起跑信号」把窗口对齐，实测连续 4 次都吃得住",
		from: 'fs.mkdirSync(d, { mode: 0o700 });\n\t\t} catch (err) {\n\t\t\t// 别人抢先建好了 —— 只要它建出来的是真目录就继续，否则下面那次 lstat 会抛\n\t\t\tif ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;',
		to: 'fs.mkdirSync(d, { mode: 0o700 });\n\t\t} catch (err) {\n\t\t\t// 别人抢先建好了 —— 只要它建出来的是真目录就继续，否则下面那次 lstat 会抛\n\t\t\tthrow err;',
	},
	{
		id: "M102",
		file: "steer.ts",
		why: "assertRealDir 不判软链 → 子 agent 把 _steer / run / session 任一层换成软链，父进程就在任意位置建目录写文件",
		from: "\t\tif (st.isSymbolicLink() || !st.isDirectory())\n\t\t\tthrow new Error(`${label} 不是真目录（软链或文件），拒绝写入：${dir}`);",
		to: "",
	},
	{
		id: "M101",
		file: "steer.ts",
		why: "预算不判 → 父一直发、子每个 turn_end 都 continue，一次派活被无限续命",
		from: "\tif (used >= maxTurns) return null;",
		to: "",
	},
	{
		id: "M170",
		file: "agents.ts",
		why: "预检恒返空 → 确定性早退（角色名拼错）重新拖到兄弟跑完才报（实测 18 分钟）",
		from: "\tconst out: { label: string; reason: string }[] = [];\n\tfor (const t of tasks) {",
		to: "\tconst out: { label: string; reason: string }[] = [];\n\tif (tasks) return out;\n\tfor (const t of tasks) {",
	},
	{
		id: "M171",
		file: "agents.ts",
		why: "预检不认 team 参数 → 团队内同名/异名判定全错，把能跑的批误拒或把该拒的放行",
		from: "\t\tconst lookup = resolveAgent(agents, t.agent, team);",
		to: "\t\tconst lookup = resolveAgent(agents, t.agent);",
	},
	{
		id: "M172",
		file: "index.ts",
		why: "cwd 判定整段失效 → cwd 不存在/是文件的批照旧 spawn，0ms 死再拖整批（本批要消灭的形态原样复活）",
		from: "\t\tif (!isDir(t.cwd)) lines.push(`  - ${t.label}：工作目录不存在：${t.cwd}`);",
		to: "\t\tvoid isDir;",
	},
	{
		id: "M173",
		file: "index.ts",
		why: "chain 并行成员的 cwd 回落 step.cwd → 与运行时不同源，把「step.cwd 坏但成员没写 cwd」这种本来能跑完的批误拒",
		from: "\t\t\t\tcwd: t.cwd,\n\t\t\t\tteam: t.team ?? st.team ?? params.team,",
		to: "\t\t\t\tcwd: t.cwd ?? st.cwd,\n\t\t\t\tteam: t.team ?? st.team ?? params.team,",
	},
	{
		id: "M176",
		file: "agents.ts",
		why: "候选排序退化成字典序（拿完整 team/name 比较）→ 全局候选前 10 变随机，本功能「改错名」的价值归零（第三轮复检实测这条曾假绿）",
		from: "\tconst sorted = [...rows].sort((a, b) => {\n\t\tconst byRank = rank(a.key) - rank(b.key);",
		to: "\tconst sorted = [...rows].sort((a, b) => {\n\t\tif (a && b) return a.label.localeCompare(b.label);\n\t\tconst byRank = rank(a.key) - rank(b.key);",
	},
	{
		id: "M177",
		file: "agents.ts",
		// 说清楚「到底是哪个形态变红」：变异后 hits 置空、兜底走 `parts[parts.length-1]`。
		// `agents/<team>/<role>` 的尾段本来就是 role 名 → 该形态**不会红**（裸 pop 本来就对）。
		// 真正红的是尾斜杠/多余段：`zzz-reviewer/` 的 want 从 `zzz-reviewer` 退化成 `""`，
		// 全候选同档 → 排序退化成纯字典序。
		why: "候选不再用池裁判挑角色名段 → 尾斜杠（`zzz-reviewer/`）的 want 退化成空串，全部候选同档、排序退化成纯字典序（`agents/<team>/<role>` 形态裸 pop 本来就对，不受影响）",
		from: "\t\tconst hits = parts.filter((p) => poolRoles.has(p));",
		to: "\t\tconst hits: string[] = [];",
	},
	{
		id: "M180",
		file: "index.ts",
		why: "gate.reject 的 feed 条目丢 batchId → 预检拒绝在时间线上挂不到任何批次，事后无法与成员串起来（feed 是永不轮转的长寿文件，缺字段补不回来）",
		from: "makeFeedEntry({ kind: \"gate.reject\", actor: \"parent\", target: where, summary: reason, batchId }),",
		to: "makeFeedEntry({ kind: \"gate.reject\", actor: \"parent\", target: where, summary: reason }),",
	},
	{
		id: "M179",
		file: "agents.ts",
		why: "池裁判只取第一个命中（不取最长的）→ `agents/big/reviewer` 里 `big` 也是角色名时挑错段，候选排序跑偏",
		from: "\t\tif (hits.length > 0) return hits.reduce((a, b) => (b.length > a.length ? b : a));",
		to: "\t\tif (hits.length > 0) return hits[0];",
	},
	{
		id: "M178",
		file: "index.ts",
		why: "ident 200 字截断删掉 → _errors.log 的 message 被候选清单撑到 400+ 字节（该字段无长度上限）",
		from: "\treturn line.length > 200 ? `${line.slice(0, 200)}…` : line;",
		to: "\treturn line;",
	},
	{
		id: "M175",
		file: "index.ts",
		why: "预检拒绝的 ident 退回标题行 → _errors.log 里零识别信息，且 60s 内不同原因的拒绝塌成一条折叠",
		from: "\t\tnoteGateReject(\"派活预检\", precheckError, \"dispatch-precheck\", precheckIdentity(precheckError), dispatchBatchId);",
		to: "\t\tnoteGateReject(\"派活预检\", precheckError, \"dispatch-precheck\");",
	},
	{
		id: "M174",
		file: "index.ts",
		why: "内层不跳预检 → background 在 backgroundBatches.set 之后被内层再拒，批次登记永不释放（幽灵 running）",
		from: "\tconst precheckError = prechecked ? null : dispatchPrecheck(agents, params, undefined, discovery.hiddenByOrigin);",
		to: "\tconst precheckError = dispatchPrecheck(agents, params, undefined, discovery.hiddenByOrigin);",
	},
	{
		id: "M182",
		file: "index.ts",
		why: "getResultOutput 退回短路（原因 || 进度）→ 失败时只给一句原因，131 轮的进度话全丢（2026-11-08 实测）",
		from: '[shownReason, progress].filter(Boolean).join("\\n\\n") ||',
		to: "shownReason || progress ||",
	},
	{
		id: "M183",
		file: "result.ts",
		why: "describeErrorReason 退回原样透传 → 用户 Ctrl-C 的中断被印成「失败 Request was aborted.」，读着像程序错了",
		from: 'if (ABORT_MESSAGE.test(text.replace(/[.。]\\s*$/, ""))) return "已中断";',
		to: "if (ABORT_MESSAGE.test(text.replace(/[.。]\\s*$/, \"\"))) return text;",
	},
	{
		id: "M184",
		file: "result.ts",
		why: "describeErrorReason 不校验类型 → 手改坏的 .out.json（errorMessage 是数字/对象）让 message?.trim 直接抛，整个 subagent_collect 挂掉",
		from: 'if (typeof message !== "string") return undefined;',
		to: "if (message == null) return undefined;",
	},
	{
		id: "M185",
		file: "agents.ts",
		why: "resolvePiInvocation 不验解释器存活（退回只验 argv[1]）→ Homebrew 升级 node 删掉旧目录后，活着的 pi 进程派子 agent 全部 spawn ENOENT，静默无提示（2026-11-08 实测）",
		from: "if (currentScript && !isBunVirtualScript && exists(currentScript) && execAlive) {",
		to: "if (currentScript && !isBunVirtualScript && exists(currentScript)) {",
	},
	{
		id: "M187",
		file: "agents.ts",
		why: "resolvePiInvocation 回退分支丢参数（返回 args: []）→ 退回 pi 时子进程没有 --mode json 也没有 Task:，起得来但什么都不干",
		from: '\t// 其余一律退回 PATH 里的 pi：解释器被删、脚本被删、或本就是通用运行时\n\treturn { command: "pi", args };',
		to: '\t// 其余一律退回 PATH 里的 pi：解释器被删、脚本被删、或本就是通用运行时\n\treturn { command: "pi", args: [] };',
	},
	{
		id: "M186",
		file: "agents.ts",
		why: "resolvePiInvocation 丢了参数透传（返回裸 [currentScript]）→ 子进程收到空 argv，没有 --mode json 也没有 Task:，起得来但什么都不干",
		from: "return { command: execPath, args: [currentScript, ...args] };",
		to: "return { command: execPath, args: [currentScript] };",
	},
	{
		id: "M197",
		file: "runs.ts",
		why: "prune-run 退回「成功也写日志」→ 每次派活一次误报，折叠 key 因 message 内嵌计数永不命中，真错误被噪音淹没（实测 235 行里 98 行是「失败 0 个」）",
		from: "\tif (failed > 0) {\n\t\tlogMechanismError(\"prune-run\"",
		to: "\tif (removed > 0 || failed > 0) {\n\t\tlogMechanismError(\"prune-run\"",
	},
	{
		id: "M198",
		file: "index.ts",
		why: "shouldLogInternalError 删掉 finalized 守卫 → 终态已落盘后发火的 UI 回调也被记成 internal，日志与台账的 done 互相打脸",
		from: "return !finalized && !isStaleCtxError(err);",
		to: "return !isStaleCtxError(err);",
	},
	{
		id: "M199",
		file: "errlog.ts",
		why: "internal 从 DISK_ONLY_STAGES 里掉了 → stage 未登记（或被挪进 SURFACED 占住环形缓冲），而它是唯一一条「无 result 对象、takeMechanismErrors 永不领取」的落盘来源",
		from: "\t\"internal\",\n\t// stderr 通道的首次收据（2026-12-11）：只在诊断「通道断了 vs 本来没数据」时用，\n\t// 与任务成败无关 —— 挂进白名单就是给每个会话发一条无意义注记。\n\t\"child-stderr-first\",\n\t\"board-ensure\", \"board-read\",",
		to: "\t// stderr 通道的首次收据（2026-12-11）：只在诊断「通道断了 vs 本来没数据」时用，\n\t// 与任务成败无关 —— 挂进白名单就是给每个会话发一条无意义注记。\n\t\"child-stderr-first\",\n\t\"board-ensure\", \"board-read\",",
	},
	{
		id: "M203",
		file: "agents.ts",
		why: "hiddenByOrigin 恒空 → 被渠道隐藏的角色又和「真不存在」混成一句话，语音端把渠道问题读成索引损坏会复发",
		from: "\treturn { agents, projectAgentsDir, index, roleModelUnknownKeys, hiddenByOrigin: filtered.hidden };",
		to: "\treturn { agents, projectAgentsDir, index, roleModelUnknownKeys, hiddenByOrigin: [] };",
	},
	{
		id: "M204",
		file: "agents.ts",
		why: "预检不再查隐藏池 → 指定 team 且整团被隐藏时报「该团队没有任何角色」，排查方向被引到索引/目录",
		from: "\t\tconst hiddenHit = hidden.length > 0 ? resolveAgent(hidden, t.agent, team) : {};",
		to: "\t\tconst hiddenHit = {};",
	},
	{
		id: "M205",
		file: "index.ts",
		why: "运行时 unknown-agent 不接 hiddenByOrigin → 只有预检解释了渠道问题，single 模式仍报「Unknown agent」且无原因",
		from: "\tdispatchDefaults.hiddenByOrigin = discovery.hiddenByOrigin;",
		to: "\tdispatchDefaults.hiddenByOrigin = [];",
	},
	{
		id: "M200",
		file: "index.ts",
		why: "internal 的 catch 里落盘调用被整段删掉（只留 throw）→ 台账继续写「见 _errors.log」而文件永远空，纯函数测试全绿（复检实测过）",
		from: 'if (shouldLogInternalError(finalized, err)) {\n\t\t\tlogMechanismError("internal", err, { sessionId, agent: agentKey(agent), task });',
		to: "if (shouldLogInternalError(finalized, err)) {\n\t\t\tvoid err;",
	},
	{
		id: "M206",
		file: "agents.ts",
		why: "预检不再先判整团隐藏 → 指定 team 且整团被隐藏时退回「该团队没有任何角色」的通用文案，自相矛盾复发",
		from: "\t\tif (team && hidden.some((a) => a.team === team)) {",
		to: "\t\tif (false && team && hidden.some((a) => a.team === team)) {",
	},
	{
		id: "M207",
		file: "agents.ts",
		why: "single 路径不报「整团不可见」→ team 名拼错时仍只说 Unknown agent，渠道问题又藏起来",
		from: '\t\treturn ` Team "${team}" is not visible on origin "${origin}" — the team exists, it just isn\'t dispatchable from this channel.`;',
		to: '\t\treturn "";',
	},
	{
		id: "M208",
		file: "agents.ts",
		why: "subagent_list 不再报隐藏团队 → 列表里只知道「没有匹配的团队」，看不出是渠道挡的",
		from: '\tif (groups.size === 0) return "";',
		to: '\tif (groups.size >= 0) return "";',
	},
	{
		id: "M210",
		file: "agents.ts",
		why: "重名计数退化恒 1 → 重名角色也渲染裸名，模型照抄即 ambiguous（M209 只守「全裸名」，守不住这一种）",
		from: "\tfor (const a of pool) dup.set(a.name, (dup.get(a.name) ?? 0) + 1);",
		to: "\tfor (const a of pool) dup.set(a.name, 1);",
	},
	{
		id: "M209",
		file: "agents.ts",
		why: "候选名全部渲染成裸名 → 重名的 `qa` 变成照抄就会被判 ambiguous 的死名字（本批要消灭的正是「给模型一个用不了的写法」）",
		from: "\t\tlabel: team || dup.get(a.name) === 1 ? a.name : agentKey(a),",
		to: "\t\tlabel: a.name,",
	},
	{
		id: "M201",
		file: "index.ts",
		why: "stale ctx 的 finally 文案硬编码回「见 _errors.log」→ 那一类异常故意不落盘，模型被指向一个永远空的文件",
		from: 'const causeHint = unloggedCause ?? "见 subagent-runs/_errors.log";',
		to: 'const causeHint = "见 subagent-runs/_errors.log";',
	},
	{
		id: "M202",
		file: "index.ts",
		why: "stale ctx 分支不再登记未落盘原因（赋值行删掉）→ causeHint 退回默认「见日志」，刚修的死指针原地复发；M201 只守消费端，这行是生产端",
		from: 'unloggedCause = "会话收尾 stale ctx，未记日志";',
		to: "",
	},
	{
		id: "M220",
		file: "agents.ts",
		why: "requires 不过白名单 → 拼错的能力名被当成有效声明（requires 里出现 telepathy 也照收），运行期的 requires-invalid 永远不会报",
		from: "\tconst knownRequires = requires?.filter((r) => KNOWN_REQUIRES.has(r));",
		to: "\tconst knownRequires = requires;",
	},
	{
		id: "M221",
		file: "index.ts",
		why: "vision 恒 true → 纯文本模型也被当成能读图，requires: vision 的警告永远不出现（子 agent 收到的图全被换成占位文字却没人提示）",
		from: '\t\t\t\t\tvision: Array.isArray(m.input) && m.input.includes("image"),',
		to: "\t\t\t\t\tvision: true,",
	},
	{
		id: "M222",
		file: "index.ts",
		why: "visionOf 查不到回 false 而不是 unknown → registry 慢一步/名字写错就把正常模型全标成不支持，警告变噪声",
		from: '\t\tvisionOf: (model) => lookup(model)?.vision ?? "unknown",',
		to: '\t\tvisionOf: (model) => lookup(model)?.vision ?? false,',
	},
	{
		id: "M220b",
		file: "agents.ts",
		why: "守卫改回 unknownRequires.length → `requires: true` 这类非字符串值不挂 requiresIssues，写了等于没写（requires 也没进，用户两头看不到）",
		from: "\t\t...(requiresIssues.length",
		to: "\t\t...(unknownRequires.length",
	},
	{
		id: "M223",
		file: "index.ts",
		why: "判定反了（=== false 写成 !== false）→ 只对能读图的模型报「不支持」，真正配错的反而静默",
		from: "\tif (visionOf(model) !== false) return [];",
		to: "\tif (visionOf(model) === false) return [];",
	},
	{
		id: "M224",
		file: "agents.ts",
		why: "parseListField 的 clean 不剥行内注释 → 块状列表项 `- vision  # 说明` 被当成不认识的能力名，发布门误杀",
		from: "\t\tt\n\t\t\t.replace(/\\s+#.*$/, \"\")\n\t\t\t.trim()",
		to: "\t\tt\n\t\t\t.trim()",
	},
	{
		id: "M226",
		file: "agents.ts",
		why: "先判流式序列再剥注释 → `[vision]  # c` 的 `]$` 锚不到末尾，剩下 `vision]` 被当成能力名，发布门误杀（引号 key 那一条不设变异：变异后在克隆里必挂死，改由 tests/agents.test.ts 的断言裸钉）",
		from: "const raw = (m[1] ?? \"\").replace(/\\s+#.*$/, \"\").trim();",
		to: "const raw = (m[1] ?? \"\").trim();",
	},
	{
		id: "M227",
		file: "agents.ts",
		why: "块状列表只按 \\n 切 → CRLF 行尾的 \\r 让 (.+)$ 失配，整段读成空，发布门对 CRLF 文件什么都不查",
		from: "for (const line of fm.slice((m.index ?? 0) + m[0].length).split(/\\r?\\n/)) {",
		to: "for (const line of fm.slice((m.index ?? 0) + m[0].length).split(\"\\n\")) {",
	},
];

const args = process.argv.slice(2);
const gate = args.includes("--gate");
const onlyList = args.filter((a) => !a.startsWith("--"));
// `find` 会把多传的编号**静默丢掉**，只跑第一个 —— 而「M188 M189 M190 都被杀死」
// 这类结论就是靠一条命令取证写进 CHANGELOG 的（2026-11-11 实测踩到：7 进去 1 个跑）。
// 多传就报错：跑全量，或一个一个跑。
if (onlyList.length > 1) {
	console.error(
		`✗ --only 一次只能一个编号（收到 ${onlyList.join(", ")}）。多传会被静默忽略，只剩第一个被验证 —— ` +
			"要么逐个跑，要么跑全量。",
	);
	process.exit(5);
}
const only = onlyList[0];

/**
 * `bun test` 必须走**异步** spawn。同步版（`Bun.spawnSync`）会把事件循环焊死一整个 test
 * 周期，信号 handler 永远排不到 —— 实测 `kill -INT` 被吞、脚本照跑到底、克隆留在 /tmp，
 * 而整套 84 条变异要跑两分钟，正是最需要能 Ctrl-C 的地方。原脚本的 SIGINT handler
 * 也因此从未真正生效过（它当时靠下次启动的自愈兜底，现在没兜底了）。
 */
/** 单轮 `bun test` 的墙钟上限。正常一轮约 2s；高负载下放宽到 90s 足够，
 *  但绝不能无限等 —— M19 变异实测让整套测试永久挂在 99% CPU。 */
const TEST_TIMEOUT_MS = 90_000;

let child: ReturnType<typeof Bun.spawn> | null = null;
const runTests = async (): Promise<{ code: number; out: string; timedOut: boolean }> => {
	// `PI_MUTATION_CHILD` 让克隆里的测试能认出「我是被变异脚本跑起来的」——将来若有用例
	// 去 spawn 本脚本，靠它就能直接 skip，而不是撞全局锁拿一个 exit 4 再猜为什么。
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		// 必须带 tests/：裸 `bun test` 会扫进 agents/*/skills/**/scripts/*.test.mjs
		// （团队自带技能的 playwright 截图测试），flake 时 baseline 直接红、变异结论失真。
		proc = Bun.spawn(["bun", "test", "tests/"], {
			cwd: WORK,
			env: { ...process.env, PI_MUTATION_CHILD: "1" },
			stdout: "pipe",
			stderr: "pipe",
			timeout: TEST_TIMEOUT_MS,
		});
	} catch (err) {
		// `bun` 不在 PATH / cwd 失效时 spawn 会同步抛；不清理就留着锁和临时克隆。
		cleanup();
		throw err;
	}
	child = proc;

	// 第二层墙钟：Bun 的 `timeout` 只发一次 SIGTERM。子进程忽略它、或孙进程还握着
	// stdout 管道时，`proc.exited` / `Response.text()` 都不会结束 —— 那一层就白加了。
	// 自己的计时器与 Bun 同点触发：到点先把 timedOut 钉成 true（不管子进程配不配合），
	// 再 SIGKILL；再给 8s 宽限让管道收敛，到点自己 reject。
	let timedOut = false;
	const arm = setTimeout(() => {
		timedOut = true;
		try { proc.kill("SIGKILL"); } catch { /* 已退出 */ }
	}, TEST_TIMEOUT_MS);
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		deadlineTimer = setTimeout(
			() => reject(new Error(`bun test 超过 ${TEST_TIMEOUT_MS / 1000}s 未收敛（已 SIGKILL）`)),
			TEST_TIMEOUT_MS + 8_000,
		);
	});
	let stdout = "";
	let stderr = "";
	let code = 143;
	try {
		[stdout, stderr, code] = await Promise.race([
			Promise.all([
				new Response(proc.stdout as ReadableStream).text(),
				new Response(proc.stderr as ReadableStream).text(),
				proc.exited,
			]) as Promise<[string, string, number]>,
			deadline,
		]);
	} catch (err) {
		const msg = (err as Error).message;
		// 只有自己的墙钟到期才叫「超时」；其它异常也按结论无效记账，但别套超时文案。
		if (!timedOut) code = 1;
		stderr += `\n${msg}\n`;
	} finally {
		clearTimeout(arm);
		clearTimeout(deadlineTimer);
		child = null;
	}
	// 只认自己的计时器标志：测试自己 `process.exit(143)` 或被外部信号杀掉不是「超时」，
	// 拿 exit code 兜底会制造假红。计时器与 Bun 的 timeout 同点，所以到点必置 true。
	// 不看 `(fail)` / 汇总行：跑完但留着未清定时器时输出里照样有它们（M19 实测）。
	return { code, out: stdout + stderr, timedOut };
};

/**
 * 跑测试要的那些东西：**整个工作区减去运行时垃圾**，而不是一份白名单。
 *
 * 白名单的毛病是「新顶层目录忘了加」：克隆里缺一份目录不会报错，只会让读它的用例
 * 拿 ENOENT（好歹是红的）。但 `agents/` 那种反着来 —— 缺了会让「包内角色层」静默关闭，
 * 测试就在**另一个仓库**里跑。排除清单反着写，新增目录默认被拷进去。
 *
 * 为什么不用 `git worktree` / `git archive`：两者只物化 HEAD，而这个脚本的主用场是
 * **提交前**跑脏工作区 —— 拿上一个提交去判锚点和测试，是最坏的一类假绿。
 */
const EXCLUDED_TOP = new Set([".git", "node_modules", ".codegraph", "subagent-runs"]);
let originals!: Map<string, string>;
try {
	cpSync(ROOT, WORK, {
		recursive: true,
		filter: (src) => {
			const rel = relative(ROOT, src);
			if (!rel) return true;
			const top = rel.split(sep)[0];
			return !EXCLUDED_TOP.has(top) && !top.endsWith(".tgz");
		},
	});
	// 目录软链会让「源仓零触碰」直接失效：变异里的 writeFileSync 会穿透写回真仓。
	if (lstatSync(SUBAGENT_DIR).isSymbolicLink()) {
		throw new Error(`${SUBAGENT_DIR} 是目录软链 —— 写它会穿透回真仓，隔离不成立`);
	}
	ALL_FILES = readdirSync(SUBAGENT_DIR)
		.filter((f) => f.endsWith(".ts"))
		.sort();
	// 宿主模块是 peerDependency（零依赖项目，自己不在仓里存一份）：必须能借到本机已装的 pi，
	// 否则进基线闸看到的全是「Cannot find module」的假红。
	if (!existsSync(NODE_MODULES)) {
		throw new Error(
			`找不到 ${NODE_MODULES} —— 临时克隆解析不了 @earendil-works/* 与 typebox，测试会全红。\n` +
				"  在已装依赖的主仓里跑；在 git worktree 里跑先 `ln -s <主仓>/node_modules ./node_modules`。",
		);
	}
	// Windows 上 `"dir"` 软链要开发者模式，junction 不要 —— README 把 Windows 列在支持范围内
	symlinkSync(NODE_MODULES, join(WORK, "node_modules"), process.platform === "win32" ? "junction" : "dir");
	originals = new Map(ALL_FILES.map((f) => [f, readFileSync(join(SUBAGENT_DIR, f), "utf-8")]));
} catch (err) {
	cleanup();
	console.error(`✗ 建不出临时克隆：${err instanceof Error ? err.message : String(err)}`);
	process.exit(5);
}

/**
 * 人工自检：编号唯一、锚点不重复、`file` 真实存在。三种都会让结论静默失真 ——
 * 编号重复时 `--only` 一次跑两条；锚点重复时两条其实是一条（历史上有过 M45/M47）；
 * `file` 拼错时旧代码在 `originals.get(file)!` 抛 TypeError、进程以 exit 1 退出，
 * 而 1 的含义是「有存活」，判读直接反了。
 */
// 把源码传进去做「锚点歧义 / 过期」检查 —— 只查 mutant 清单互相重复是不够的：
// 同一条 `from` 在目标文件里出现 N 次时，base.replace() 只改第一处。
const MUTANT_SOURCES: Record<string, string> = {};
for (const f of ALL_FILES) MUTANT_SOURCES[f] = readFileSync(pathOf({ id: "", why: "", from: "", to: "", file: f }), "utf-8");
const mutantProblems = findMutantProblems(MUTANTS, ALL_FILES, "agents.ts", MUTANT_SOURCES);
if (mutantProblems.length > 0) {
	cleanup();
	console.error(`✗ MUTANTS 自检不过：\n${mutantProblems.map((p) => `     ${p}`).join("\n")}`);
	process.exit(5);
}


/**
 * 中断清掉临时克隆 + 带走子 `bun test`。注册必须早于基线 `await runTests()` ——
 * 基线也有 90s 窗口，晚注册时这 90 秒里 Ctrl-C 会让子测试成孤儿、锁和克隆不清理。
 * handler 能真正跑到，靠的是 `runTests` 走异步 spawn —— 同步版下信号只会排队到循环结束。
 */
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
	process.on(sig, () => {
		try {
			child?.kill();
			// 忽略 SIGTERM 的子进程（M19 类）会成孤儿；延迟补一刀再退出。
			setTimeout(() => {
				try { child?.kill("SIGKILL"); } catch { /* 已退出 */ }
			}, 1_000).unref();
		} catch {
			/* 子进程已经退出 */
		}
		cleanup();
		process.stderr.write(`\n${sig}: 临时克隆已清理（源仓从头到尾没被改过）\n`);
		// shell 惯例：128 + 信号号（SIGHUP 1 / SIGINT 2 / SIGTERM 15）
		process.exit(sig === "SIGINT" ? 130 : sig === "SIGHUP" ? 129 : 143);
	});
}

/**
 * 基线闸：**测试本身必须先绿**。
 *
 * 没有这道闸时，一条本来就红的测试会「免费杀死」每一个变异 —— 输出 35/35 全绿，
 * 而实际上它什么都没证明（2026-10-27 真实发生过：HEAD 上 board 的一条断言写反了，
 * 变异脚本照样报全杀）。基线不绿时变异结果不可读，直接退出。
 */
let baseline: { code: number; out: string; timedOut: boolean };
try {
	baseline = await runTests();
} catch (err) {
	cleanup();
	console.error(`✗ 基线测试起不来（${(err as Error).message}）—— 变异结果不可读`);
	process.exit(5);
}
if (baseline.timedOut || baseline.code !== 0) {
	const failed = parseFailed(baseline.out).slice(0, 5);
	// 一条 `(fail)` 都没有 = 测试根本没跑起来（模块加载失败 / 语法错）。只印标题加一个空行，
	// 会让人以为「修了但不严重」—— 把这行的原文尾巴带上。
	const detail =
		failed.length > 0
			? failed.map((l) => `  ${l}`).join("\n")
			: "  (一条 (fail) 都没有 —— 测试没跑起来)\n" +
				baseline.out
					.split("\n")
					.filter((l) => l.trim())
					.slice(-8)
					.map((l) => `  | ${l}`)
					.join("\n");
	console.error(`✗ 基线不绿（bun test 未通过，exit ${baseline.code}）—— 变异结果不可读，先修测试\n${detail}`);
	cleanup();
	process.exit(3);
}

const results: { id: string; survived: boolean; crashed: boolean; note: string; why: string }[] = [];
const stale: { id: string; why: string; file: string; from: string }[] = [];

process.stderr.write(`⚠️  变异在临时克隆里跑：${WORK}\n`);

try {
	for (const m of MUTANTS) {
		if (only && m.id !== only) continue;
		const file = m.file ?? "agents.ts";
		const target = pathOf(m);
		const base = originals.get(file)!;
		if (!base.includes(m.from)) {
			// 带上文件与锚点：只给 id + why 时，人还得自己回去找是哪个文件的哪一段
			stale.push({ id: m.id, why: m.why, file, from: m.from });
			continue;
		}

		process.stderr.write(`[${results.length + stale.length + 1}] ${m.id} ${file}\n`);
		writeFileSync(target, base.replace(m.from, m.to), "utf-8");
		const r = await runTests();
		writeFileSync(target, base, "utf-8");
		const failed = parseFailed(r.out);
		// 超时 = 结论无效。哪怕输出里有几条 (fail)，也不能拿它当「变异被杀死」——
		// 测试没跑完，剩下的用例可能正是该红的那条。统一压成 crashed。
		const verdict = r.timedOut
			? { survived: false, crashed: true, note: `bun test 超过 ${TEST_TIMEOUT_MS / 1000}s 被 SIGTERM 收掉（exit ${r.code}）—— 结论无效` }
			: classifyRun(r.code, failed);
		if (verdict.crashed) {
			// 崩溃时把原文尾巴带上：语法错那一行是唯一线索，丢掉它只剩一个 exit code。
			const tail = r.out.split("\n").filter((l) => l.trim()).slice(-4).map((l) => `| ${l.trim()}`);
			verdict.note += "\n        " + tail.join("\n        ");
		}
		results.push({ id: m.id, ...verdict, why: m.why });
	}
} finally {
	cleanup();
}

console.log("\n变异测试（期望全部被杀死）\n");
for (const r of results) {
	const label = r.survived ? "✗ 存活" : r.crashed ? "⚠ 崩溃" : "✓ 杀死";
	console.log(`${label}  ${r.id}  ${r.why}`);
	console.log(`        ${r.note}`);
}

if (stale.length > 0) {
	console.log(`\n✗ 锚点过期（脚本没跟上代码，不是断言空）：`);
	for (const s2 of stale) {
		console.log(`     ${s2.id}  ${s2.why}`);
		console.log(`        ${s2.file}: 找不到这段原文 —— ${s2.from.slice(0, 120)}`);
	}
	console.log("   修 scripts/mutation-check.ts 里对应变异的 from/to 字符串。");
}

const survived = results.filter((r) => r.survived);
const crashed = results.filter((r) => r.crashed);
// **分母必须是定义总数，不是「跑到的」**。只算跑过的，锚点过期那批就被排除在外 ——
// 于是 `126/126 被杀死` 可以和 `exit=2` 同时成立（2026-11-05 实测），报告里写的是
// 假绿。未执行与存活同权：两者都是「没被证明」。
if (results.length > 0 || stale.length > 0) {
	const killedCount = results.length - survived.length - crashed.length;
	// `--only` 时「定义总数」就是那一条；否则分母用全表条数
	const definedTotal = only ? MUTANTS.filter((m) => m.id === only).length : MUTANTS.length;
	// 这一行的用途就是被抄进提交信息 —— 三类「没被证明」必须同屏：
	// 存活（断言空）、崩溃（结论无效）、未执行（锚点过期）。缺任何一格，
	// 读者就会拿分数猜原因，或者把一个不满的数当成满的。
	console.log(
		`\n${killedCount}/${definedTotal} 被杀死` +
			(survived.length > 0 ? ` —— ${survived.map((r) => r.id).join(", ")} 存活，断言是空的` : "") +
			(crashed.length > 0 ? ` —— ${crashed.length} 条崩溃（结论无效）` : "") +
			(stale.length > 0 ? ` —— ${stale.length} 条未执行（锚点过期，见上）` : ""),
	);
}
if (crashed.length > 0) {
	console.log(
		`⚠ ${crashed.length} 条变异无效（${crashed.map((r) => r.id).join(", ")}）：测试崩了或模块加载失败，` +
			"一条断言都没跑，既不算杀死也不算存活。",
	);
}

/**
 * 退出码：0 全杀 / 1 有存活（断言空）/ 2 锚点过期 / 3 基线不绿 / 4 已有实例在跑 /
 * 5 环境或自身配置不可用 / 6 有变异让测试崩溃（结论无效）/ 7 没有匹配的 `--only` /
 * 129(SIGHUP) 130(SIGINT) 143(SIGTERM)。
 */
if (results.length === 0 && stale.length === 0) {
	console.error(`✗ 没有匹配的变异：${only}（共 ${MUTANTS.length} 条，编号见 MUTANTS）`);
}
const baseExit = exitCodeFor({
	total: results.length,
	survived: survived.length,
	crashed: crashed.length,
	stale: stale.length,
});
// `--gate`：发布闸用。4/5/7 是「跑不了」，降级成警告 —— 它们与产物质量无关，
// 却会让 publish 失败；而 0/1/2/3/6 是「判据是空的」，照旧硬失败。
if (gate) {
	const downgraded = gateExitCode(baseExit);
	if (downgraded !== baseExit) {
		process.stderr.write(`⚠ 退出码 ${baseExit} 在 --gate 下降级为 0（跑不了 ≠ 判据是空的）\n`);
	}
	process.exit(downgraded);
}
process.exit(baseExit);
