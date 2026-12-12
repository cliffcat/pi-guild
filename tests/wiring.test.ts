/**
 * 接线守卫：纯函数有人测，「调用点还在」没人测。
 *
 * 这组断言存在的原因很具体 —— 本仓栽过两次同一种坑：
 *  1. `buildChildArgs` 抽出了函数却没接线，测试测的是一份没人调用的实现（README 记着）
 *  2. 写范围闸：`findScopeConflicts` 有断言、变异也能打死它，但把 `index.ts` 里三处
 *     闸调用整行删掉，测试**全绿**
 *
 * `index.ts` 是扩展入口，import 它就会注册工具，没法在单测里跑；所以这一层的
 * 「调用点还在」只能用源码文本守。
 *
 * **守的是上限，别读过头**：它只证明「调用还在、而且被 if 接住」。把整行调用换成
 * `void (gate(...))`（调了但不要结果）它**不会**响 —— 实测过，这类变异 M20 存活，
 * 已撤（本仓规矩：存活变异比没有更坏）。行为级保护要等 P3 把护栏做进子进程。
 * 断言用剥缩进后的语义锚点 + `>=` 计数，纯换行/缩进/重排不会误报（实测过）。
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { currentOrigin } from "../extensions/subagent/agents.ts";

const rawIndexSrc = fs.readFileSync(
	path.join(import.meta.dir, "../extensions/subagent/index.ts"),
	"utf-8",
);
// 剥掉整行注释：注释里提到 `batchScopeGate(` 之类是正常写作（本仓注释很密）。
// 同时**去掉每行缩进**：断言绑定 tab 数量的话，纯重排缩进就会误报（复检时实测过）。
const indexSrc = rawIndexSrc
	.split("\n")
	.map((l) => l.trim())
	.filter((t) => !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*"))
	.join("\n");

const renderSrc = fs.readFileSync(
	path.join(import.meta.dir, "../extensions/subagent/render.ts"),
	"utf-8",
);
const runsSrc = fs.readFileSync(path.join(import.meta.dir, "../extensions/subagent/runs.ts"), "utf-8");
const notifySrc = fs.readFileSync(path.join(import.meta.dir, "../extensions/subagent/notify.ts"), "utf-8");

const count = (needle: string) => indexSrc.split(needle).length - 1;

describe("写范围闸的接线", () => {
	test("同批次闸三处入口都调 batchScopeGate（并行批 / chain 预检 / background）", () => {
		// 判据本体在 scope.ts（有单测 + 变异 M12），index.ts 里只留调用。
		// 少一条 = 那条路径上的并发批根本不判冲突，而没有任何东西会响。
		expect(count("batchScopeGate(")).toBeGreaterThanOrEqual(3);
		expect(count('"并行批"')).toBeGreaterThanOrEqual(2); // 并行批 + background（另有对应的留痕调用）
		// 三处都必须把**实参**传进去。复检时把 `scopeTasks(...)` 换成 `[]`，175 条测试全绿 ——
		// 「闸在、判据对、就是判的对象是空的」，源码计数能挡住这一种。
		expect(count("batchScopeGate(scopeTasks(")).toBeGreaterThanOrEqual(3);
	});

	test("跨批次闸在 execute 里接一次，占位数据来自台账", () => {
		expect(count("crossBatchGate(")).toBeGreaterThanOrEqual(1);
		// 占位者必须是台账里的 running 记录 —— 换成别的来源就没有跨进程语义了
		expect(count("activeScopes(")).toBeGreaterThanOrEqual(1);
		// 闸的返回值必须被 if 接住。文本守卫证明不了「被用」（谁把 if 改成 if(false) 它不响），
		// 但至少挡住「调用被整行删掉」—— 与同批次那三处同级
		expect(count("if (crossError)")).toBeGreaterThanOrEqual(1); // 判 + 留痕各一处，最终 return 一次
	});

	test("三条派发路径都把 writeScope 传下去（否则台账里永远是空）", () => {
		expect(count("writeScope: t.writeScope")).toBeGreaterThanOrEqual(2); // chain 并行步 + 并行批
		expect(count("writeScope: scopeList(params.writeScope)")).toBe(1); // single 模式送上台账（落盘前过守卫）
		expect(count("scopeList(opts?.writeScope ?? prior?.writeScope)")).toBe(1); // 续跑继承
	});
});

describe("卡死检测的接线", () => {
	test("台账写入了 lastEventTs / idleWindowMs / stuckAt（缺一个 stuck 就不落痕）", () => {
		expect(count("lastEventTs: currentResult.lastActivityAt")).toBeGreaterThanOrEqual(2); // 台账 + 监视器
		// lastEventTs 是**存活**判据（activeScopes 占位闸 / continue 双写者闸拿它算 idle），
		// 续跑必须写本次时刻。footer 要的「收到过事件没」另用一个布尔，别从这对字段反推。
		expect(count("heardEvent,")).toBe(1); // 落盘（count 已剥缩进，别带 tab）
		expect(count("heardEvent = true;")).toBe(1); // touch() 里置位
		expect(count("idleWindowMs: idleWindow,")).toBe(1);
		// stuckAt 是「卡过」这件事唯一的落盘痕迹，纯视图算不出来历史
		expect(count("stuckAt,")).toBeGreaterThanOrEqual(1);
	});

	test("窗口来自 idleWindowMs(...)，不是另写一份 Math.min", () => {
		expect(count("idleWindowMs(timeoutMs, IDLE_JUDGE_MS)")).toBe(1);
		expect(indexSrc.includes("Math.min(IDLE_JUDGE_MS")).toBe(false);
	});

	test("监视器挂了，而且退出时停掉（否则对已结束的任务继续判卡死）", () => {
		expect(count("watchStuck(")).toBe(1);
		expect(count("stuckWatch?.stop()")).toBe(1);
	});

	test("检出即通知主 agent：sendMessage(display) 人看得到 + followUp 模型下个边界读到", () => {
		expect(count("notifyStuck = (n: StuckNotice)")).toBe(1);
		expect(count("notifyStuck = null")).toBe(1);
		expect(count("rebindStuckNotice(")).toBeGreaterThanOrEqual(2);
		expect(count("notifyStuck?.(")).toBe(1);
		expect(count("stuckNoticeText(")).toBe(1);
		// 档 B（2026-12-08 用户拍板）：可见性与上下文投递**走两条通道**。
		// 刀 2b 时期只用 sendMessage(display:true)，但那是 custom message，**进模型上下文** ——
		// 违反需求原文「渲染进对话流但不进模型上下文」。现在改成：
		//   appendEntry(STUCK_CUSTOM_TYPE) → 可见、持久、不进上下文（靠 registerEntryRenderer 渲染）
		//   sendMessage(display:false, followUp) → 进上下文，turn 结束投递
		// 两处都用常量，别写字面量（写死的话改常量时这里静默漂）。
		// 窗口锚到闭包结束，不用魔数（闭包一长就静默失去覆盖）。
		const anchor = indexSrc.indexOf("rebindStuckNotice = (api");
		const close = indexSrc.indexOf("\n\t};", anchor);
		const stuckSend = indexSrc.slice(anchor, close > 0 ? close : anchor + 1600);
		expect(stuckSend).toContain("appendEntry(STUCK_CUSTOM_TYPE");
		expect(stuckSend).toContain("display: false");
		expect(stuckSend).not.toContain("display: true");
		expect(stuckSend).toContain('deliverAs: "followUp"');
		expect(stuckSend).not.toContain('deliverAs: "steer"');
		// renderer 注册在别处（工具注册之前），单独钉 —— 没有它 appendEntry 完全不渲染
		expect(indexSrc).toContain("registerEntryRenderer(STUCK_CUSTOM_TYPE");
	});
});

describe("活动流的接线", () => {
	test("三处状态迁移都留痕，且 start/end 带上 runId（断了时间线就串不起来）", () => {
		// 复检抓到的空：这三处 `appendFeed(makeFeedEntry(...))` 删掉任意一处，
		// 204 条测试全绿 —— 与本仓栽过两次的「抽了函数没接线」同一类。
		expect(count("appendFeed(")).toBeGreaterThanOrEqual(3);
		expect(count('kind: "run.start"')).toBe(1);
		expect(count('kind: "run.end"')).toBeGreaterThanOrEqual(2); // 正常终态 + finally 补写
		// 一处：scope 跨批冲突闸（`noteGateReject`，带 60s 折叠）。
		// children-limit 走 `failEarly` 里的 `run.reject` —— 再补一条 gate.reject
		// 等于同一事件记两遍，而且没有折叠会刷屏（评审 W1）。
		expect(count('kind: "gate.reject"')).toBe(1);
		expect(count('kind: "run.reject"')).toBeGreaterThanOrEqual(1);
		expect(count("runId: sessionId")).toBeGreaterThanOrEqual(3);
	});

	test("异常路径也补 run.end（悬空的 start 会被读者当成「还在跑」）", () => {
		expect(indexSrc.includes("未捕获异常")).toBe(true);
	});

	// 日志盲区方案 A1 / B1 / C4：三条补写路径的接线。
	test("A1：finally 补写不再被 `!opts?.resume` 挡住（resume 异常也要补台账+.out.json）", () => {
		expect(indexSrc.includes("!finalized && !opts?.resume")).toBe(false);
		expect(indexSrc.includes("if (!finalized)")).toBe(true);
	});

	test("B1：session_shutdown 补 feed 终态（否则时间线永久悬空一条 start）", () => {
		expect(indexSrc.includes("failed · shutdown")).toBe(true);
	});

	test("C4：failEarly 与 model-race 重试都上时间线", () => {
		expect(count('kind: "run.reject"')).toBe(1);
		expect(count('kind: "run.retry"')).toBe(1);
	});

	// B4：queueWake 投递失败的唯一痕迹（「三方全盲点」）——记的是局部 batch（真送丢的那几个），
	// 不是 Map 残余；deliver.fail 进 feed 的 RESERVED 域防调度侧冒充。
	test("B4：queueWake 失败记投递失败的那批并上时间线", () => {
		expect(count('kind: "deliver.fail"')).toBe(1);
		expect(indexSrc.includes("sessions: sentSessions")).toBe(true);
		expect(indexSrc.includes("backgroundBatches.get(batchId) ??")).toBe(false);
	});

	test("A3/C8：usage 与 batchId 进 syncRun 的台账写入", () => {
		expect(indexSrc.includes("input: (prior?.usage?.input ?? 0) + currentResult.usage.input")).toBe(true);
		expect(count("batchId: opts?.batchId ?? prior?.batchId")).toBe(1);
	});
});

describe("共享黑板的接线", () => {
	test("并行批与 chain 步都传 board，runId 落台账（删任一处 = 那条路径没有黑板）", () => {
		// 复检实测：把这几处接线全删掉，233 条测试全绿 —— 与本仓栽过三次的
		// 「抽了函数/加了参数但没接线」同一类。
		expect(count("board: boardRunId ? { runId: boardRunId")).toBe(1);
		expect(count("board: stepBoardRunId ? { runId: stepBoardRunId")).toBe(1);
		expect(count("boardRunId: opts?.board?.runId")).toBe(1);
		expect(count("boardDirective(RUN_DIR,")).toBe(1);
		expect(count("ensureBoard(RUN_DIR,")).toBe(1);
	});

	test("续跑继承 boardRunId（不继承的话跑一次 continue 就找不到板了）", () => {
		expect(count("?? prior?.boardRunId")).toBe(1);
	});

	test("syncRun 查活的 preemptedBatches（P6 配套：prior 是 spawn 时的快照，对被抢占的 running 成员无效）", () => {
		// prior 在 runSingleAgentOnce 开头 loadRun 一次就固定 —— 抢占补写发生在之后，
		// `?? prior?.background` 仍是 undefined。必须查活状态。
		expect(indexSrc.includes("(opts?.batchId ? preemptedBatches.has(opts.batchId) : false)")).toBe(true);
		// 防回退：不允许退回只读 prior 的版本
		expect(indexSrc.includes("background: opts?.background ?? prior?.background")).toBe(false);
	});
});

describe("黑板中继的接线", () => {
	test("subagent_continue 带 board 时真的拼了 digest（删掉这行 = 中继静默失效）", () => {
		// 拼装逻辑搬进了 `relayPlan()` 纯函数（board.ts），行为断言在 board.test.ts
		expect(count("relayPlan({")).toBe(1);
		// board id 进路径 `_board/<runId>/`。字符集放行不够：`..` 里的 `.` 在
		// `[-\w.]` 里，`board: ".."` 会逃出 `_board/` 读到台账目录本身。
		// 必须锁死 makeSessionId 的形状。
		expect(count('entries: params.board && /^sa-[a-z0-9]+-[a-z0-9]{8}$/.test(params.board)')).toBe(1);
		// 排自己那节靠台账的 boardSlot —— 按角色名排会把同名角色的别人一起排掉
		expect(count("ownSlot: loadRun(params.sessionId)?.boardSlot")).toBe(1);
		expect(count("boardSlot: opts?.board?.slot ?? prior?.boardSlot")).toBe(1);
	});
});

describe("失败分类与卡死留痕的接线", () => {
	test("三处早期失败各写具体原因，不再一律 early-exit", () => {
		// 复检实测：把三处改回 "early-exit"，259 条测试全绿 —— 因为它们测的是
		// `persistEarlyFailure` 会存下传进去的值，测不到 index.ts 传了什么。
		// 实测的 5 条 failed 全是「角色名猜错」，台账却只显示 early-exit。
		expect(count('failEarly("unknown-agent"')).toBe(1);
		expect(count('failEarly("cwd-missing"')).toBe(1);
		expect(count('failEarly("children-limit"')).toBe(1);
		expect(count('stopReason: "early-exit"')).toBe(0);
	});

	test("三条早退只有**一个**写者（字段集不会再漂）", () => {
		// 之前三个分支各抄一份 12 字段的写入，补 `readOnly` / `timeoutMs` / `model`
		// 时就漏了一处 —— 一条只读派活在 status 里看起来既没预算也不只读。
		expect(count("persistEarlyFailure(")).toBe(1);
		// 台账与 `.out.json` 必须成对出现：只写台账的话，后台派错角色名时 collect
		// 会一直显示「还没完成」，直到台账 stale 才变失败（变异 M82 就靠这条打死）
		expect(count("writeStoredOutput({")).toBe(4);
		expect(count("readOnly,")).toBeGreaterThanOrEqual(1); // 写者里带上声明
		expect(count("timeoutMs,")).toBeGreaterThanOrEqual(1);
	});

	test("卡死检出写 run.stuck 进活动流（无 UI 会话里这是唯一的事后痕迹）", () => {
		expect(count('kind: "run.stuck"')).toBe(1);
		// idle 时长与轮次是这条痕迹的信息量所在 —— 少了它只剩「卡过」
		expect(count("idle ${formatElapsed(idleMs)}")).toBe(1);
	});

	test("超时续命与卡死检测共用「有工具在跑」的唯一判据", () => {
		// 两处各算一份会自相矛盾：一边「卡住」一边「还在干活、继续续命」（result.ts 明文禁止）。
		// 本批之前这里是 `Busy: Boolean(lastTool)` —— 对永不返回的工具是永真的。
		expect(count("busy: toolInProgress(")).toBe(1);
		expect(count("busy: Boolean(currentResult.lastTool)")).toBe(0);
	});
});

describe("subagent_status 的展示", () => {
	test("stuck 与 idle 时长、历史「曾卡住」都渲染出来", () => {
		expect(count("stuckInfo(")).toBeGreaterThanOrEqual(2); // 状态栏 + status 输出
		// 这两个字符串现在住在 render.ts 的 renderStatusBlock 里（行为断言在 status.test.ts）
		expect(renderSrc.includes("idle ${ctx.formatElapsed(stuck.idleMs)}")).toBe(true);
		expect(renderSrc.includes("曾卡住")).toBe(true);
	});

	// 字形 / 序号 / 排序的行为断言在 tests/status.test.ts —— 这里只守住接线：
	// 纯函数真的被 index.ts 调用，而不是定义了没人用。
	test("status 的渲染与排序走 render.ts 的纯函数（否则回归保护形同虚设）", () => {
		expect(count("sortRunsForDisplay(runs, stuckIds)")).toBe(1);
		expect(count("renderStatusBlock(")).toBe(1);
		// `params.all` 是否真传下去，由 tests/status-exec.test.ts 走真 execute 验
		// （纯函数测不到调用点，字符串断言又测不出「传错变量」）。
		expect(count("renderStatusHeader(")).toBe(1);
	});
});

describe("续跑的两道闸", () => {
	test("continue 拦「还在跑」的记录（两个进程写同一 session 会交错污染）", () => {
		expect(count('priorRun?.status === "running"')).toBe(1);
		// **必须复用占位闸的 releaseBoundMs** —— 第一版自己造了个「2 分钟没写盘」，
		// 但 syncRun 由事件驱动：8 分钟的构建、卡死本身都是 updatedAt 冻结但进程活着。
		// 卡死的原始触发路径（告警叫你 continue）恰恰撞在这 2 分钟上。
		expect(count("const bound = releaseBoundMs(priorRun);")).toBe(1);
	});

	test("早退路径的 attempts 不写死 1（会覆盖上一轮的 .aN.out.json）", () => {
		expect(count("const earlyAttempts = (opts?.sessionId ? loadRun(opts.sessionId)?.attempts ?? 0 : 0) + 1;")).toBe(1);
		// 现在只有一个写者（failEarly 闭包），两处写入都带它
		expect(count("attempts: earlyAttempts")).toBe(2);
	});
});

describe("变异脚本的隔离", () => {
	const mut = fs.readFileSync(path.join(import.meta.dir, "../scripts/mutation-check.ts"), "utf8");

	test("变异定位在临时克隆里：SUBAGENT_DIR 必须从 WORK 派生", () => {
		// 原地改源文件已经真撞过两次：本仓在这台机器上同时是 pi 的运行时（`~/.pi/agent/
		// extensions/subagent` 指向这里），变异窗口里开 pi 直接报 `Unexpected token`；
		// `kill -9` 绕不过 finally 和信号 handler，变异体永久留在工作区（2026-11-03）。
		// 写成 join(ROOT, ...) 就又回到原地变异 —— 这一行是整条隔离的开关。
		expect(mut).toContain('const SUBAGENT_DIR = join(WORK, "extensions/subagent");');
	});

	test("测试也在克隆里跑，且不碰源仓、不调用 git checkout", () => {
		expect(mut).toContain("cwd: WORK");
		expect(mut).not.toContain("cwd: ROOT");
		// 注释里提「绝不 git checkout」是正常的，要断言的是**没有这行调用**
		expect(mut).not.toContain('"checkout"');
		expect(mut).not.toContain("'checkout'");
		// 备份与锁是原地变异时代的产物：克隆方案下源仓永不脏，留着会让人以为它还会被改
		expect(mut).not.toContain("BACKUP_SUFFIX");
	});

	test("跑测试走异步 spawn，且删目录前先断开 node_modules 软链", () => {
		// 同步 spawn 把事件循环焊死整个 test 周期 → Ctrl-C 的 handler 永远排不到（实测被吞、
		// 克隆留在 /tmp）。全套 84 条要跑两分钟，正是最需要能中断的地方。
		//
		// 只看 `runTests` 的函数体，不是整个脚本：取锁时要同步调 `ps`（一次、几十毫秒、
		// 不在循环里），全脚本禁同步等于把「哪个同步调用是问题」也一起禁了 —— 第一次写这条
		// 就误伤过，而这正是文本断言的典型毛病（禁的是写法，不是行为）。
		const body = mut.slice(mut.indexOf("const runTests = async"), mut.indexOf("const EXCLUDED_TOP"));
		expect(body.length).toBeGreaterThan(100);
		expect(body).not.toMatch(/Bun\.spawnSync\(/);
		// 作用域必须钉在 tests/：裸 `bun test` 会扫进 agents/*/skills/**/scripts/*.test.mjs
		// （团队自带技能的 playwright 测试），flake 时 baseline 直接红、变异被判成「语句被杀」。
		expect(body).toContain('Bun.spawn(["bun", "test", "tests/"]');
		// 不赌 rmSync(recursive) 对软链的处理：先 unlink 链接再删目录。
		// 赌错的代价是删掉主仓的 node_modules，不可逆。
		expect(mut).toContain('rmSync(join(WORK, "node_modules"), { force: true })');
	});
});

describe("变异汇总行的口径", () => {
	const mut = fs.readFileSync(path.join(import.meta.dir, "../scripts/mutation-check.ts"), "utf8");

	test("分母是定义总数，不是「跑到的」", () => {
		// 2026-11-05 实测：当时 129 条定义里有 3 条锚点过期没跑，脚本印
		// 「126/126 被杀死」而 exit=2，提交信息照着抄成「全部杀死」。分母用
		// `results.length`（只含跑过的）就让未执行的那批彻底隐身 —— 正好是最该看的那几条。
		//
		// 断言用正则而不是整行字符串：改个变量名 / 换行重排不该假红，
		// 要钉的是「分母取自定义总数」这个语义。
		expect(mut).toMatch(/\$\{killedCount\}\/\$\{definedTotal\} 被杀死/);
		expect(mut).toMatch(/const definedTotal = only \? MUTANTS\.filter\(\(m\) => m\.id === only\)\.length : MUTANTS\.length;/);
		// 三类「没被证明」必须同屏：存活 / 崩溃 / 未执行
		expect(mut).toContain("条未执行（锚点过期，见上）");
		expect(mut).toContain("条崩溃（结论无效）");
		// 反面：分母退回「跑到的条数」即假绿（这是本批修掉的原始写法）
		expect(mut).not.toMatch(/\/\$\{results\.length\} 被杀死/);
	});
});

describe("D6/D7 的接线细节（评审抓到的两个 Major）", () => {
	test("stdout 溢出时先处理完整行再判溢出（否则同块里的 message_end / tool_execution_end 被丢）", () => {
		const at = indexSrc.indexOf("const chunk = appendLineCapped(");
		expect(at).toBeGreaterThan(0);
		const body = indexSrc.slice(at, indexSrc.indexOf("stderrDecoder", at));
		// for 循环必须出现在 if (chunk.overflowed) 之前
		expect(body.indexOf("for (const line of chunk.lines)")).toBeLessThan(body.indexOf("if (chunk.overflowed"));
	});

	test("sawStream 从 false→true 那一下必须 touch(true)（2 秒节流窗内否则丢）", () => {
		const at = indexSrc.indexOf('case "message_update":');
		const body = indexSrc.slice(at, at + 600);
		expect(body).toContain("if (!sawStream)");
		expect(body).toContain("touch(true)");
	});

	test("stderr 不算进展：回调里只 syncRun()，不许 touch()", () => {
		// 2026-12-11：这里原来是 touch()，与 runs.ts 对 lastEventTs 的定调（「stderr 不算」）
		// 相反。touch 会刷 lastActivityAt，而判卡（stuck.ts 的 idleMs）、续命（armTimeout）、
		// 占位档（releaseBoundMs）都读它 —— toolCeilingMs 被 stderr 单方面架空，永不判卡。
		const at = indexSrc.indexOf('proc.stderr.on("data"');
		expect(at).toBeGreaterThan(0);
		// 终点必须跨过整个回调体：回内内部新增日志也会带自己的 `});`，
		// 拿第一个 `});` 作终点会切在日志里（2026-12-11 加 child-stderr-first 时实测红）。
		const end = indexSrc.indexOf("liveProcs.add(proc);", at);
		expect(end).toBeGreaterThan(at);
		const body = indexSrc.slice(at, end);
		expect(body).toContain("syncRun();");
		expect(body).not.toContain("touch(");
	});
});

describe("僵尸占位与误关窗口", () => {
	test("占位释放与状态降级是两个时限（用一个数会两头不对）", () => {
		expect(runsSrc.split("releaseBoundMs(r)").length - 1).toBe(1);
		// 状态降级仍走保守的长时限（占位三档 / 显示两档，两处不能合并）
		expect(runsSrc).toContain("const bound = toolBusyNow(parsed) ? ORPHAN_MAX_AGE_MS : STALE_RUNNING_MS;");
		// 占位侧仍是三档：宽（工具在跑）/ 中（有产出没工具）/ 短（冷启动）
		expect(runsSrc).toContain("if (toolBusyNow(r)) return ORPHAN_MAX_AGE_MS;");
		expect(runsSrc).toContain("return r.turns > 0 ? IDLE_RELEASE_MS : COLD_RELEASE_MS;");
	});

	test("session_shutdown 先把在跑的写成 shutdown，再杀进程", () => {
		expect(count('stopReason: "shutdown"')).toBe(1);
		// 顺序：写终态必须在杀进程之前。用 `indexOf(needle, from)` 从标记点往后找 ——
		// `process.kill` 在别处（killProc / 超时处理）也有，从头找会撞到靠前那个。
		const mark = indexSrc.indexOf('stopReason: "shutdown"');
		expect(mark).toBeGreaterThan(indexSrc.indexOf('pi.on("session_shutdown"'));
		expect(indexSrc.indexOf("process.kill(-proc.pid", mark)).toBeGreaterThan(mark);
	});

	test("关机中不许把终态改回 running", () => {
		expect(count("if (shuttingDown && !final) return;")).toBe(1);
	});
});

describe("board id 的正则 vs 真实形状", () => {
	// 从 index.ts 抠出正则本体来测 —— 字符串断言只证明「写了」，行为断言才证明「对了」
	const re = /^sa-[a-z0-9]+-[a-z0-9]{8}$/;

	test("生产侧的唯一来源 makeSessionId() 必须被放行", () => {
		// `sa-` + Date.now().toString(36) + `-` + 8 位 hex
		for (const id of ["sa-testrun0-00000000", "sa-zzzzzzzz-00000000", "sa-0-ffffffff"]) {
			expect(re.test(id)).toBe(true);
		}
	});

	test("穿越与垃圾全部拦下", () => {
		for (const bad of ["..", ".", "../etc", "a/b", "a\\b", "", "sa-x", "sa-x-y", "sa-x-123456789", "-sa-x-12345678", "SA-X-12345678"]) {
			expect(re.test(bad)).toBe(false);
		}
	});
});

/**
 * 本批新增的四个能力（readOnly / model+thinking / 续命可见 / 重复派活提示）全部是
 * **参数从入口一路传到 spawn** 这一类 —— 而第 1 轮对抗审查就抓到「三处派发点只接了一处」。
 * 纯函数测试（`childExcludeTools` / `tasksLookSame` 与它们的变异）证明不了这件事：
 * 把三处 opts 里的 `readOnly:` 整行删掉，344 条测试全绿。
 *
 * 归一化视图：先把换行折成空格再比 —— 有人把 `readOnly: t.readOnly ?? params.readOnly`
 * 折成两行不该误红（逐行 needle 实测会红，这是踩过的坑）。
 */
const flatIndex = rawIndexSrc.replace(/\s+/g, " ");

describe("按次参数的接线（readOnly / model / thinking）", () => {
	test("readOnly 从三个模式 + continue 一路传下来", () => {
		// single
		expect(flatIndex).toContain("readOnly: params.readOnly");
		// parallel
		expect(flatIndex).toContain("readOnly: t.readOnly ?? params.readOnly");
		// chain 单角色步
		expect(flatIndex).toContain("readOnly: step.readOnly ?? params.readOnly");
		// chain 的 {tasks} 步
		expect(flatIndex).toContain("readOnly: t.readOnly ?? step.readOnly ?? params.readOnly");
		// 续跑继承（工具集、台账、提示词三处都读同一个值）
		expect(flatIndex).toContain("readOnly: priorRun?.readOnly");
		// 消费端：唯一权威 —— 本层 || 从父继承
		// 取值走 `envReadOnly`（`"true"` / `"yes"` / `"on"` 也算），不是裸字符串比较
		expect(flatIndex).toContain("envReadOnly(process.env.PI_SUBAGENT_READONLY)");
		expect(flatIndex).toMatch(/const readOnly = .*envReadOnly/);
		// 落到 argv
		expect(flatIndex).toContain("childExcludeTools(DEPTH, MAX_DEPTH, readOnly)");
	});

	test("model / thinking 同样三模式接线，且续跑带上上一次的档", () => {
		expect(flatIndex).toContain("model: params.model");
		expect(flatIndex).toContain("model: t.model ?? params.model");
		expect(flatIndex).toContain("model: step.model ?? params.model");
		expect(flatIndex).toContain("model: t.model ?? step.model ?? params.model");
		expect(flatIndex).toContain("thinkingLevel: params.thinking");
		expect(flatIndex).toContain("thinkingLevel: t.thinking ?? params.thinking");
		expect(flatIndex).toContain("thinkingLevel: step.thinking ?? params.thinking");
		// 续跑不换实验条件。两者都要过校验：台账是外部可写的 JSON，
		// 空串 model 会静默回落到 pi 默认模型，坏 thinking 会让子进程直接报错。
		expect(flatIndex).toContain("model: validModelSpec(priorRun?.model)");
		expect(flatIndex).toContain("thinkingLevel: validThinkingLevel(priorRun?.thinkingLevel)");
	});

	test("子进程环境把只读带下去（孙子不能自己放宽）", () => {
		const agentsSrc = fs.readFileSync(
			path.join(import.meta.dir, "../extensions/subagent/agents.ts"),
			"utf-8",
		);
		expect(agentsSrc.replace(/\s+/g, " ")).toContain("PI_SUBAGENT_READONLY: readOnly ?");
		expect(flatIndex).toContain("childEnv(DEPTH, process.env, readOnly, steerDirForCurrentRun)");
		// steer 目录必须由父显式传下去 —— 不传的话子进程的 turn_end handler
		// 拿不到路径，段 B 整条通道断在第一步。
		expect(flatIndex).toContain("steerDirForCurrentRun = opts?.batchId ? steerDir(");
	});
});

describe("steer 通道的接线", () => {
	test("四条结果路径都做未送达对账（parallel / chain 成功 / chain 失败 / single）", () => {
		// 只接 parallel 时，单派（最常见）和 chain 丢指令是完全无声的。
		// 数「调用点」而不是「函数存在」—— 后者不能证明接线。
		const calls = flatIndex.match(/steerUndeliveredNote\(dispatchBatchId\)/g) ?? [];
		expect(calls.length).toBeGreaterThanOrEqual(4);
	});

	test("turn_end handler 判 outcome —— error/abort 的轮不能消费 steer", () => {
		// 不判的话，`nextInjection` 已把 .md 改名成 .ack（记账「已送达」），
		// 指令却永远进不了模型，父 agent 拿到一句假回执。
		expect(flatIndex).toContain('if (event?.outcome !== "completed") return;');
	});

	test("子进程通道只在被派活时挂（有 STEER_DIR 且 DEPTH>0）", () => {
		expect(flatIndex).toContain("const steerDirEnv = process.env.PI_SUBAGENT_STEER_DIR;");
		expect(flatIndex).toContain("if (steerDirEnv && DEPTH > 0) {");
		// 必须在 shouldRegisterTools 早退之前 —— 早退之后整条工厂流水全跳
		const handlerAt = flatIndex.indexOf("if (steerDirEnv && DEPTH > 0)");
		const earlyReturnAt = flatIndex.indexOf("if (!shouldRegisterTools(bootAgents.length))");
		expect(handlerAt).toBeGreaterThan(0);
		expect(earlyReturnAt).toBeGreaterThan(0);
		expect(handlerAt).toBeLessThan(earlyReturnAt);
	});
});

describe("续命与预算的可见性接线", () => {
	test("续命次数落盘、进 feed、进三条结果路径", () => {
		expect(flatIndex).toContain("attemptStartedAt: startedAt");
		expect(flatIndex).toContain("extended: timeoutExtensions || undefined");
		expect(flatIndex).toContain('kind: "run.extend"');
		expect(flatIndex).toContain("currentResult.extended = timeoutExtensions || undefined");
		// 成功 / 失败 / 后台回投 / collect 四处，缺一处就是「最该提醒的那次没提醒」
		expect(flatIndex.match(/extendBudgetNote\(r\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
		expect(flatIndex).toContain("extendedTag(r)");
		expect(flatIndex).toContain("已续 ${rec.extended} 轮超声明预算");
	});

	test("台账写入的是本次尝试的起点，展示读同一个字段", () => {
		expect(flatIndex).toContain("attemptStartedAt ?? r.startedAt");
	});
});

describe("重复派活提示的接线", () => {
	test("三个派活模式 + 后台回执都带提示", () => {
		expect(flatIndex).toContain("duplicateNote(params, ctx.cwd");
		// 前台（单/并行）与后台回执各调一次
		expect(flatIndex.match(/duplicateNote\(params, ctx\.cwd/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
		// 触发必须留痕（否则没人能回答「这条能力到底用过没有」）；后台路径只记一次
		expect(flatIndex).toContain('kind: "dup.hint"');
		// chain 必须在 {previous} 替换之后算，否则台账里存的是替换后的正文，恒不相等
		expect(flatIndex).toContain("recentDuplicateHint(readRuns(),");
		expect(flatIndex).toContain("dupNotes.push(stepDup)");
	});
});

describe("schema 的上限不能只写一半", () => {
	// 2026-10-29 真踩：`PerTaskTimeout` 声明了要加 maximum，但 replace 没匹配上，
	// 门禁全绿、CHANGELOG 写着「已修」—— 只有人肉对照源码才发现没落地。
	test("三处超时参数都带 MAX_TIMEOUT_MS 上界（顶层 / 续跑 / 每任务）", () => {
		const caps = flatIndex.match(/maximum: MAX_TIMEOUT_MS/g)?.length ?? 0;
		expect(caps).toBeGreaterThanOrEqual(3);
		// 每任务那条是多行对象，单独钉住它紧跟在 minimum 之后
		expect(flatIndex).toContain("minimum: 1, maximum: MAX_TIMEOUT_MS,");
	});
});

describe("配置面接线：两处 dispatchDefaults 必须同源", () => {
	// 模型档位表是「按模型」的全局表，只能挂在 dispatchDefaults 上。构造点有两处
	// （subagent 与 subagent_continue），漏一处就是「续跑永远用不到 tier」——
	// 行为完全正常，只是那一半派活静默走默认档。
	test("baseline 两处都挂、且在 discoverAgents 之后（先构造后补字段）", () => {
		expect(flatIndex.match(/dispatchDefaults\.modelBaseline = /g)?.length ?? 0).toBe(2);
		expect(flatIndex.match(/dispatchDefaults\.capabilityOf = facts\.capabilityOf/g)?.length ?? 0).toBe(2);
		// 视觉判定与档位判定同源同一份缓存：只挂主路径 = 续跑静默不过 vision 检查
		expect(flatIndex.match(/dispatchDefaults\.visionOf = facts\.visionOf/g)?.length ?? 0).toBe(2);
		// 两处都必须从**已经拿到的那次 discovery** 取表：续跑若重新扫 ctx.cwd，
		// 角色按 params.cwd 解析、档位按 ctx.cwd 算，两个目录两套真相。
		expect(flatIndex.match(/normalizeBaseline\(discovery\.index\?\.modelBaseline/g)?.length ?? 0).toBe(2);
	});
});

describe("视觉能力：检查接在配置上报里，不自己广播", () => {
	// 结构性缺陷：视觉检查只在发现期 stderr（没人看）、或只挂主路径（续跑静默失效），
	// 行为上都「正常」，只是那条警告永远不出现。
	test("stage 与上报点都在", () => {
		expect(flatIndex).toContain('stage: "model-no-vision"');
		expect(flatIndex).toContain("...visionIssues(agent, model, dispatchDefaults.visionOf)");
		// requires 写入无效值时也要上报，否则用户写了拼错的能力名不会有任何提示
		expect(flatIndex).toContain("...(agent.requiresIssues ?? [])");
	});
});

describe("方案 §5 的落点（结构断言）", () => {
	// 这两条都是「代码里删掉就静默失去证据」的类型：没有行为测试能碰到
	// （要真 spawn 一个秒退的子进程 / 真开一个 no-default 会话），只能用结构钉。
	test("child-startup 带剥壳前的模型名（§5 #22）", () => {
		expect(flatIndex).toContain("modelOriginal: resolved.modelOriginal");
	});

	test("开关两态分开留痕：off → switch-off，no-default → mode（§5 #1/#2）", () => {
		expect(flatIndex).toContain('stage: "roleModels-switch-off"');
		expect(flatIndex).toContain('stage: "roleModels-mode"');
		// 合成一条会让「配了 tier 没生效」和「关了整个配置面」混在一起
		expect(flatIndex).not.toMatch(/roleMode !== "on"\s*\}\s*\{\s*reportConfigIssues/);
	});
});

describe("早退路径也要留有档位（方案 §5 的字段集一致原则）", () => {
	test("解析发生在早退闸之前，且四格都进台账与 .out.json", () => {
		// 顺序：resolveAgent → 解析 → failEarly 定义。反了的话早退记录里没有档位。
		const resolveAt = flatIndex.indexOf("const resolved = resolveModelThinking(");
		const failAt = flatIndex.indexOf('const failEarly = (stopReason: "unknown-agent"');
		expect(resolveAt).toBeGreaterThan(0);
		expect(failAt).toBeGreaterThan(resolveAt);
		// 必须数**两处**（failEarly 的台账 + writeStoredOutput 的 .out.json）：
		// 只断言 toContain 时，变异只改第一处仍然绿 —— 实测 M155 就是这么存活的。
		// `thinkingLevel: resolved.…` 两处（早退台账 + 早退 .out.json）；`thinkingSource` 四处
		// （再加正常运行时的台账与 .out.json）—— 数少了就是某条路径漏记。
		expect(flatIndex.match(/thinkingLevel: resolved\.thinkingLevel,/g)?.length ?? 0).toBe(2);
		expect(flatIndex.match(/thinkingSource: resolved\.source,/g)?.length ?? 0).toBe(4);
		// 早退的 .out.json 以前连 model 都没有
		expect(flatIndex).toMatch(/writeStoredOutput\(\{[\s\S]{0,700}?model: resolved\.model/);
		// runs.ts 侧要真的把它写进台账 —— 只传不收等于没做
		const runsSrc = fs.readFileSync(
			path.join(import.meta.dir, "..", "extensions", "subagent", "runs.ts"),
			"utf-8",
		);
		expect(runsSrc).toContain("thinkingLevel: i.thinkingLevel,");
		expect(runsSrc).toContain("thinkingSource: i.thinkingSource,");
	});
});

describe("台账 agent 口径：规范 key（team/name）", () => {
	// 台账 `agent` 自本批起记 canonicalName（规范 key），不再是调用方原文。
	// roleModels 的键口径就是 team/name —— 两套口径会让 usage 把一个角色算成两个
	// （实测 reviewer 24 条 / pi-dev-team/reviewer 1 条）。
	test("canonicalName 定义在 resolveAgent 之后，且解析失败回落带 team 前缀的传入名", () => {
		const lookupAt = flatIndex.indexOf("const lookup = resolveAgent(agents, agentName, opts?.team)");
		const canonAt = flatIndex.indexOf("const canonicalName = lookup.agent");
		expect(lookupAt).toBeGreaterThan(0);
		expect(canonAt).toBeGreaterThan(lookupAt);
		expect(flatIndex).toContain("agentKey(lookup.agent)");
		// 回落值带 team 前缀：「指定了 team 但角色名写错」也能对上
		expect(flatIndex).toContain("`${opts.team}/${agentName}`");
	});

	test("正常路径的台账与 .out.json 都用 canonicalName（两处各自数）", () => {
		// persistRun 的台账 + writeStoredOutput 的 .out.json。只断言 toContain 时，
		// 变异只改第一处仍然绿（同 wiring 早退档位那条的教训）。
		// **精确计数**（不是 >=）：`>=` 会让「把某一处改回 agentName」仍然通过 ——
		// M161（persistRun 回退）就是这么存活的。18 = 内层 16 处（含 stdout 行缓冲溢出那条
		// 与 stderr 首收据），另 2 处在后台崩溃补写（execute 层，独立解析）；
		// 新增落盘出口必须在这里一并加数。
		expect(flatIndex.match(/agent: canonicalName,/g)?.length ?? 0).toBe(18);
	});

	test("agentName 只允许出现在既定白名单位置", () => {
		// 白名单：参数声明、resolveAgent 输入、报错正文、canonicalName 回落、
		// run-owner 日志（lookup 之前）、后台崩溃补写与 placeholders（函数外拿不到）。
		// 出现在别处 = 有人绕过了规范口径。
		// **整行精确匹配**（不是 `includes` 子串）：子串白名单会让「新增一行
		// `logMechanismError(..., { agent: agentName })`」也放行 —— verifier 实测过。
		const hits = rawIndexSrc
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => /agentName/.test(l) && !l.startsWith("//") && !l.startsWith("*"));
		const allowed = [
			'async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {',
			'const safeName = agentName.replace(', // 临时文件名（正则字面量随排版可能变，用前缀锚）
			"agentName: string,",
			"const first = await runSingleAgentOnce(defaultCwd, dispatchDefaults, agents, agentName, task, cwd, step, signal, onUpdate, makeDetails, opts);",
			"return runSingleAgentOnce(defaultCwd, dispatchDefaults, agents, agentName, task, cwd, step, signal, onUpdate, makeDetails, {",
			"agent: agentName, // lookup 还没跑，规范名此处不存在；保持调用方原文",
			"const lookup = resolveAgent(agents, agentName, opts?.team);",
			"const hiddenNote = hiddenAgentNote(dispatchDefaults.hiddenByOrigin ?? [], agentName, opts?.team);",
			': agentName.includes("/")',
			'? agentName // 传入名本身带斜杠，再加 team 会拼出三重键',
			'? `${opts.team}/${agentName}`',
			": agentName;",
			// 报错正文的两行随 `agentKey` 替换变化，用稳定的前缀锚（不是整行，因为 available 那段会被重排）
			'? `Agent "${agentName}" is ambiguous ...',
			': `Unknown agent: "${agentName}" ...',
			// 错名修复建议：与 batch 预检共用 `agentFixSuggestion`（实测 single 路径
			// 原来只给 Available 列表、没有「改成 X」—— 用户换个模式又踩一遍）
			"agentFixSuggestion(agents, agentName, opts?.team);",
		];
		// ` ...` 结尾 = 前缀锚（该行尾部会随排版变化）；`(` 结尾的常量行同理。
		const unexpected = hits.filter((l) => !allowed.some((a) => (a.endsWith(" ...") ? l.startsWith(a.slice(0, -4)) : a.endsWith("(") ? l.startsWith(a) : l === a)));
		expect(unexpected).toEqual([]);
	});

	test("后台崩溃兜底：discoverAgents 必须包在 try 里，否则索引损坏会让整个 catch 崩掉", () => {
		// 这段跑在 startBackgroundInvocation 的 `.catch()` 里。verifier 实测：
		// 畸形索引 `{"teams":{"x":null}}` 让 discoverAgents 抛 → UNHANDLED_REJECTION，
		// `.out.json` / onTaskDone / 通知全都不执行（改动前这条路径无条件写）。
		const at = flatIndex.indexOf("crashAgents = discoverAgents");
		expect(at).toBeGreaterThan(0);
		const before = flatIndex.slice(Math.max(0, at - 260), at);
		expect(before).toContain("try {");
		expect(flatIndex.slice(at, at + 520)).toContain('logMechanismError("crash-discovery"');
		// fallback 与内层同口径：带斜杠原样、裸名补 team 前缀
		expect(flatIndex).toContain(': requested.includes("/")');
		expect(flatIndex).toContain('`${items[i]?.team ?? params.team}/${requested}`');
	});
});

describe("派活预检的接线（spawn 之前的确定性早退）", () => {
	// 事故：3 成员批里一个角色名写错，0ms 就死，主 agent 干等 18 分钟才被告知。
	// 判据本体在 agents.ts（`unknownAgentReasons`，有单测 + 变异）；这里守**接线**。
	test("前台与 background 两处都调 dispatchPrecheck", () => {
		// 少一处 = 那条路径的确定性早退仍然拖整批。前台一处、background 一处。
		expect(count("dispatchPrecheck(")).toBeGreaterThanOrEqual(3); // 定义 1 + 接线 2
		// 两处都必须传实参（含 hidden —— 报错要能区分「名字错」与「本渠道隐藏」）。
		// 把 `dispatchPrecheck(agents, params, …)` 换成 `dispatchPrecheck([], params, …)`
		// 只数函数名是看不出来的；漏传 hidden 则预检无法解释隐藏团队。
		expect(count("dispatchPrecheck(agents, params, undefined, discovery.hiddenByOrigin)")).toBe(1);
		expect(count("dispatchPrecheck(bgDiscovery.agents, params, undefined, bgDiscovery.hiddenByOrigin)")).toBe(1);
	});

	test("被渠道隐藏的角色必须接进派活路径（single 也要能解释原因）", () => {
		// 预检拿 hidden 只盖 parallel/chain；single 走运行时 resolveAgent，
		// 漏了这行赋值，single 报错又回到只说「Unknown agent」的旧形态。
		expect(count("dispatchDefaults.hiddenByOrigin = discovery.hiddenByOrigin")).toBe(1);
		expect(count("hiddenAgentNote(dispatchDefaults.hiddenByOrigin ?? [], agentName, opts?.team)")).toBe(1);
	});

	test("预检拒绝必须带 isError（否则模型把「一个都没派」当成功）", () => {
		// 取**两处拒绝块**（从 dispatchPrecheck 调用到它的 return 结束），各自断言含 isError。
		// 原版本只数 `派活预检` 出现次数 —— 实测把两处 `isError: true` 全删仍然 685 pass。
		const blocks = [...rawIndexSrc.matchAll(/const (?:bg)?[Pp]recheckError = (?:prechecked \? null : )?dispatchPrecheck\([\s\S]{0,900}?isError: true,/g)];
		expect(blocks.length).toBe(2);
		for (const b of blocks) expect(b[0]).toContain("isError: true");
	});

	test("预检的 stage 不能挂到 scope-gate 名下（台账会撒谎，排查方向全错）", () => {
		// 本仓刚在 unknown-agent 上踩过「一律 early-exit，台账在说谎」的同款坑。
		expect(count('noteGateReject("派活预检", precheckError, "dispatch-precheck", precheckIdentity(precheckError), dispatchBatchId)')).toBe(1);
		expect(count('noteGateReject("派活预检（background）", bgPrecheckError, "dispatch-precheck", precheckIdentity(bgPrecheckError))')).toBe(1);
	});

	test("background 预检必须在 backgroundBatches.set 之前（否则批次登记永不释放）", () => {
		// 落 set 之后返回 → 没有任何成员会 onTaskDone → 主 agent 收不到回推、
		// status 看到幽灵 running。这是本函数写范围闸注释里记过的同款坑。
		const bgAt = rawIndexSrc.indexOf("async function startBackgroundInvocation");
		expect(bgAt).toBeGreaterThan(0);
		const bgBody = rawIndexSrc.slice(bgAt);
		const precheckAt = bgBody.indexOf("dispatchPrecheck(bgDiscovery.agents");
		const setAt = bgBody.indexOf("backgroundBatches.set(batchId");
		expect(precheckAt).toBeGreaterThan(0);
		expect(setAt).toBeGreaterThan(0);
		expect(precheckAt).toBeLessThan(setAt);
	});

	test("background 的 single 豁免预检（否则失败变成无台账无回推的静默）", () => {
		// 后台 single 也是 items 一项；若一并拦，execute 已返回 → 台账/.out.json/回推全无。
		// **锚点必须带上下文**：裸 `if (params.tasks?.length) {` 在本函数里有 2 处（写范围闸 + 预检），
		// 实测命中前一处，把预检的守卫删掉仍然全绿。这里锚「预检那个 if」与它包住的调用。
		const bgAt = rawIndexSrc.indexOf("async function startBackgroundInvocation");
		const bgBody = rawIndexSrc.slice(bgAt);
		expect(bgBody).toMatch(/if \(params\.tasks\?\.length\) \{[\s\S]{0,300}?dispatchPrecheck\(bgDiscovery\.agents/);
	});

	test("内层预检必须能被外层跳过（否则批次登记永不释放）", () => {
		// background 在 `backgroundBatches.set` 之后才调 runSubagentInvocation；内层若再拒，
		// 没有任何成员会 onTaskDone → 登记泄漏。行为验证在 tests/precheck.test.ts，这里守接线。
		expect(count("prechecked ? null : dispatchPrecheck")).toBe(1);
		expect(count("prechecked: Boolean(params.tasks?.length),")).toBe(1);
	});

	test("预检拒绝的 feed 条目带 batchId（否则时间线上挂不到批次）", () => {
		// feed 是永不轮转的长寿文件 —— 缺字段补不回来。前台传 dispatchBatchId；
		// background 那处**必须**在 batchId 声明之前（早于 backgroundBatches.set），
		// 所以它没有批次号可带，注释里写明了「宁可不带也不编假的」。
		expect(count("summary: reason, batchId }),")).toBe(1);
		expect(count("noteGateReject(\"派活预检\", precheckError, \"dispatch-precheck\", precheckIdentity(precheckError), dispatchBatchId)")).toBe(1);
	});

	test("运行时兜底不许删：failEarly 三类仍在", () => {
		// 预检是前置，failEarly 是 single 正路 + 毫秒级竞态窗口的兜底。删了就少一层。
		expect(count('failEarly("unknown-agent"')).toBe(1);
		expect(count('failEarly("cwd-missing"')).toBe(1);
	});

	// 免责（抄自本文件头）：本块全是源码文本守卫，是下限不是行为保护 ——
	// 把整行调用换成 `void (gate(...))` 它不会响。行为级在 tests/precheck.test.ts。
});

// ===== spawn 墙钟上限（LRN-20261108-051248）=====
/**
 * 闸门/测试里 spawn 出去的每个子进程都要带自己的墙钟上限。没上限的地方，一个卡住的
 * `bun test` 会让整轮变异永久挂着，现象只有「没输出」——分不清是慢还是死。
 * 这里守**下限**：扫描 scripts/ 与 tests/ 里的 spawn 调用，逐条检查带 timeout。
 * `node:child_process` 的 spawn 没有内置 timeout，用 killTimer 自己收，单独认。
 */
describe("spawn 墙钟上限", () => {
	const dirs = ["scripts", "tests"];
	const files = dirs.flatMap((d) =>
		fs.readdirSync(path.join(import.meta.dir, "..", d))
			.filter((f) => f.endsWith(".ts"))
			.map((f) => ({ name: `${d}/${f}`, body: fs.readFileSync(path.join(import.meta.dir, "..", d, f), "utf8") })),
	);

	test("Bun.spawn / spawnSync / spawn 都带 timeout 或等价的 killTimer", () => {
		for (const f of files) {
			const asyncCalls = [...f.body.matchAll(/Bun\.spawn\(\[[\s\S]*?\]\s*,\s*\{/g)];
			for (const m of asyncCalls) {
				// 只取这条调用的 options 块（到第一个 `});`/`});` 前），别让邻近另一处
				// spawn 的 `timeout:` 替它过关。
				const opt = f.body.slice(m.index!, m.index! + 700).split(/\n\t*\}\);/)[0];
				expect(
					/\btimeout:\s*\w/.test(opt),
					`${f.name}: Bun.spawn 缺 timeout（附近 ${opt.slice(0, 80)}）`,
				).toBe(true);
			}
			const syncCalls = [...f.body.matchAll(/\bspawnSync\(/g)];
			// 只有 `mkfifo` 是几十毫秒的一次性平台探测；`ps` 在 verifyStuck 轮询里
			// 会被反复调用，已补 timeout，不再豁免。
			const ONE_SHOT = /^(?:Bun\.)?spawnSync\(\s*\[?\s*"mkfifo"/;
			for (const m of syncCalls) {
				if (ONE_SHOT.test(f.body.slice(m.index!, m.index! + 80))) continue;
				const opt = f.body.slice(m.index!, m.index! + 700).split(/\n\t*\}\);/)[0];
				expect(
					/\btimeout:\s*[\w.]/.test(opt),
					`${f.name}: spawnSync 缺 timeout（附近 ${opt.slice(0, 80)}）`,
				).toBe(true);
			}
		}
		// `node:child_process` 的 spawn 没有内置 timeout，必须自己起 killTimer +
		// SIGKILL 升级 + error handler。这条断言让「删掉 killTimer」立刻变红。
		const vg = fs.readFileSync(path.join(import.meta.dir, "../scripts/verify-gates.ts"), "utf8");
		const spawnPi = vg.slice(vg.indexOf("function spawnPi("), vg.indexOf("/** 从 JSON 事件流里抠出"));
		expect(spawnPi).toContain("const budget = opts.timeoutMs + 60_000");
		expect(spawnPi).toContain("setTimeout(() => proc.kill(\"SIGTERM\"), budget)");
		expect(spawnPi).toContain("const hardKill = setTimeout(() => proc.kill(\"SIGKILL\")");
		expect(spawnPi).toContain('proc.on("error"');
		// 删掉 settled 幂等闸或 giveUp 兜底，也要红 —— 否则 SIGTERM 被忽略时
		// `await done` 仍可能永久挂，而文本断言看不出来。
		expect(spawnPi).toContain("if (settled) return");
		expect(spawnPi).toContain("const giveUp = setTimeout(() => finish(null)");
		// 裸 `spawn(`（node:child_process）全仓只允许 spawnPi 这一处，它由上面的
		// killTimer/error/giveUp 断言单独守。`Bun.spawn(cmdVar)`（非数组字面量首参）
		// 当前零处 —— 数组字面量正则扫不到它，加一条计数闸钉住别新增。
		for (const f of files.filter((x) => x.name !== "tests/wiring.test.ts")) {
			expect(
				(f.body.match(/(?:^|[^.\w])spawn\(/gm) ?? []).length,
				`${f.name}: 新增了裸 spawn(，必须补 killTimer 契约断言`,
			).toBe(f.name === "scripts/verify-gates.ts" ? 1 : 0);
			expect(
				(f.body.match(/Bun\.spawn\(\s*[A-Za-z_$]/g) ?? []).length,
				`${f.name}: Bun.spawn 用了变量首参，数组字面量正则扫不到`,
			).toBe(0);
		}
	});

	test("mutation-check 的 runTests 超时被当成结论无效，不是变异被杀死", () => {
		const mut = fs.readFileSync(path.join(import.meta.dir, "../scripts/mutation-check.ts"), "utf8");
		const body = mut.slice(mut.indexOf("const runTests = async"), mut.indexOf("const EXCLUDED_TOP"));
		expect(body).toContain("timeout: TEST_TIMEOUT_MS");
		// 第二层墙钟：Bun 的 timeout 只发一次 SIGTERM，忽略它就得自己 SIGKILL + 到点 reject。
		expect(body).toContain("proc.kill(\"SIGKILL\")");
		expect(body).toContain("Promise.race");
		// 不看汇总行 / (fail)：跑完但句柄未清时输出里照样有它们，靠的是独立计时器标志。
		expect(body).toContain("let timedOut = false");
		expect(body).toContain("return { code, out: stdout + stderr, timedOut }");
		// 两个计时器都要 clear，否则正常返回后定时器仍滞留到进程退出。
		expect(body).toContain("clearTimeout(arm)");
		expect(body).toContain("clearTimeout(deadlineTimer)");
		// 超时时哪怕输出里有 (fail) 也不能算「被杀死」——测试没跑完。
		expect(mut).toContain("r.timedOut\n\t\t\t? { survived: false, crashed: true");
		// 信号 handler 必须早于基线 await，否则基线那 90s 里 Ctrl-C 会留孤儿进程。
		expect(mut.indexOf("process.on(sig")).toBeLessThan(mut.indexOf("baseline = await runTests()"));
		// spawn 同步抛错（bun 不在 PATH / cwd 失效）也要清理锁与克隆。
		expect(mut).toContain("基线测试起不来");
		expect(mut.indexOf('child?.kill("SIGKILL")')).toBeGreaterThan(0);
	});
});

describe("失败结果的「原因 + 进度」接线", () => {
	// 2026-11-08 实测事故：131 轮的 worker 撞 LLM 超时，`getResultOutput` 的
	// `errorMessage || stderr || output` 是短路 —— 有原因就永远走不到 output，
	// 主 agent 只拿到一句 `Request timed out.`，读过什么、改到哪一步一个字都没有。
	// 反过来的半边同样丢：只有 stderr 噪音时也只给噪音。
	//
	// `getResultOutput` 在 index.ts 里（扩展入口，import 就注册工具，单测进不去），
	// 所以这条只能靠源码锁守。行为级的 `describeErrorReason` 在 result.ts 有单测 + M183。
	test("getResultOutput 把原因和进度拼起来，不是二选一", () => {
		const body = indexSrc.slice(indexSrc.indexOf("function getResultOutput("));
		const fn = body.slice(0, body.indexOf("\n}\n") + 3);
		// 必须是「两者都拼」，不能是 `reason || progress` 这种短路
		expect(fn).toContain('[shownReason, progress].filter(Boolean).join("\\n\\n")');
		// 旧短路形态：原因/噪音/进度三选一。只要出现「reason」紧跟 `||` 又接
		// `getFinalOutput`，就说明又退回二选一了（这是 M182 变的那个形状）。
		expect(fn).not.toMatch(/shownReason\s*\|\|\s*progress/);
		expect(fn).not.toMatch(/stderr\s*\|\|\s*getFinalOutput/);
		// 两半都得算出来，缺一个就退化成旧行为
		expect(fn).toContain("const progress = getFinalOutput(result.messages).trim();");
	});

	test("errorMessage 真的落进 .out.json（collect 读得到），且过脱敏", () => {
		// 不落盘 = 原因全丢。历史上 `.out.json` 从来没有这个字段，
		// 而 transcript 里明明有 `Request timed out.`。
		expect(runsSrc).toContain("errorMessage?: string;");
		// 落盘前必须过 redactForDisk：它是 `JSON.stringify(providerErrorBody)`，
		// 实测最长 1565 字且带整段网关响应，而上游一回显 key 就直接进盘。
		expect(indexSrc).toContain("errorMessage: currentResult.errorMessage");
		expect(indexSrc).toMatch(/errorMessage: currentResult\.errorMessage\s*\n?\s*\?\s*redactForDisk\(currentResult\.errorMessage\)\.text/);
	});

	test("后台回投在 failed 时补原因，不是只在 body 为空时补", () => {
		// 旧版 `if (failed && !body && stored?.stderr?.trim())` —— 而「有 stale 进度话」
		// 恰恰是最常见的情况（getFinalOutput 会捞到中间轮的话），于是原因全丢。
		const body = indexSrc.slice(indexSrc.indexOf("const stored = r.sessionId ? readStoredOutput"));
		const fn = body.slice(0, body.indexOf("body = body ||"));
		expect(fn).toContain("if (failed) {");
		expect(fn).not.toContain("if (failed && !body");
		expect(fn).toContain("describeErrorReason(");
	});

	test("collect 的 why 行用 errorMessage 而不是裸 stopReason", () => {
		expect(indexSrc).toContain("describeErrorReason(stored.errorMessage) ?? stored.stopReason");
	});
});

describe("resolvePiInvocation 的接线（纯函数对 ≠ 生效）", () => {
	// 复检实测（2026-11-09）：把 `exists: (p) => fs.existsSync(p)` 换成
	// `exists: () => true`，**738 条测试全绿、M185 照样印「杀死」** ——
	// M185 变异的是 agents.ts 内部，覆盖不到调用点。纯函数再对，
	// 接线一丢就是老 bug 完整复活（活着的 pi 进程拼出已删除的解释器 → spawn ENOENT）。
	// 与头注释里记的那两次坑同源：抽了函数没接线 / 闸调了三处但删掉全绿。
	const start = indexSrc.indexOf("function getPiInvocation");
	// 切片必须有上界：切到文件尾的话，`getPiInvocation` 之后任何代码出现
	// `args,\n});` 都会让 args 断言永久假绿（复检实测 95,457 字符）。
	// 找「整行就是 }」那一行 —— `\n}` 会先撞上 `});`（行首也是 }），把 `);` 切掉。
	const invocationSrc = indexSrc.slice(start, indexSrc.indexOf("\n}\n", start) + 2);

	test("真的调用纯函数，而不是又抄一份实现", () => {
		expect(invocationSrc).toContain("resolvePiInvocation({");
		// 抄一份的特征：自己读 process.execPath 又自己拼返回
		expect(invocationSrc).not.toContain("fs.existsSync(currentScript)");
	});

	test("exists 必须探测真实文件系统，不能恒真/恒假", () => {
		// 恒真 = 解释器已删也照用 → ENOENT 复活；恒假 = 永远退回 pi，
		// 白丢「用当前解释器 + 脚本」这条最优路径。
		expect(invocationSrc).toMatch(/exists:\s*\(p\)\s*=>\s*fs\.existsSync\(p\)/);
		expect(invocationSrc).not.toMatch(/exists:\s*\(\)\s*=>\s*true/);
		expect(invocationSrc).not.toMatch(/exists:\s*\(\)\s*=>\s*false/);
	});

	test("两个路径都从进程本身取，不能写死", () => {
		expect(invocationSrc).toContain("currentScript: process.argv[1]");
		expect(invocationSrc).toContain("execPath: process.execPath");
		// 写死路径 = 换机器就断
		expect(invocationSrc).not.toMatch(/execPath:\s*["']/);
	});

	test("参数原样透传（丢了 Task: 子进程起来也什么都不干）", () => {
		expect(invocationSrc).toMatch(/args,\s*\n?\s*\}\)/);
	});

	// 复检实测（2026-11-09）：抄一份实现、变量改名 `cs`、再用 `void viaPure(...)`
	// 保留对纯函数的调用 —— 上面那三条**全绿**（262 条测试通过）。
	// 字面量断言钉不住影子实现，只能从函数体形状上判。
	test("函数体只有一个出口：就是纯函数的返回值", () => {
		expect(invocationSrc.split("return ").length - 1).toBe(1);
		expect(invocationSrc).not.toContain("if (");
		// 去掉最后的函数闭合 `}`，body 必须以纯函数的调用收尾
		expect(invocationSrc.trimEnd().replace(/\}$/, "").trimEnd().endsWith("});")).toBe(true);
	});
});

describe("internal 落盘的接线", () => {
	test("catch 里必须真的调 logMechanismError，且被 if 接住", () => {
		// 本批要修的 bug 就是「finally 写台账说见 _errors.log，实际从不落盘」。
		// 纯函数 `shouldLogInternalError` 有 4 条行为断言，M198/M199 守的是它的逻辑
		// 与 stage 归属 —— 但把这两行调用整段删掉，785 条测试**全绿**（复检实测）。
		expect(count('logMechanismError("internal"')).toBeGreaterThanOrEqual(1);
		expect(count("shouldLogInternalError(finalized, err)")).toBeGreaterThanOrEqual(1);
	});

	test("stale ctx 的 finally 文案能分叉，不硬编码「见 _errors.log」", () => {
		// 那一类异常故意不落盘；硬编码指向就是又一个空指针。
		// 生产端（赋值）与消费端（causeHint）各一条 —— 删任一边都该红（M201/M202）。
		expect(count("unloggedCause ?? ")).toBeGreaterThanOrEqual(1);
		expect(count("unloggedCause = ")).toBeGreaterThanOrEqual(1);
	});
});

describe("agent 参数的描述（模型唯一的说明书）", () => {
	test("三处 agent 参数都得写明「裸名可用」，且不能退回只认 team/role", () => {
		// 本批的现场：模型照 ACP 的裸角色名（reviewer / researcher）直呼，报 Unknown agent ——
		// 而 resolveAgent 本来就接受裸名。它唯一的依据就是这三段描述，回退成
		// "Name of the agent to invoke" 时 800 条测试全绿（复检实测），所以在这儿钉住：
		// single / tasks[] / chain[] 三个入口各一份，只改一处就是两个入口继续误导。
		expect(count('a bare role name (e.g. "reviewer")')).toBe(3);
		expect(count('"team/role" when several teams share that role')).toBe(3);
		expect(count('"Name of the agent to invoke"')).toBe(0);
	});
});

describe("观察期判据的可观测性（origin / mode / notify）", () => {
	// 2026-12-11：观察期有三条判据「不可查」—— 不是没做到，是字段从没落盘。
	// 逐条对照过 pi 的 ExtensionContext（types.d.ts）：`hasUI` 在 TUI 与 RPC 都是 true，
	// 语音端恰好落 true，分不出「有没有人在看」；`mode` 是 "tui"|"rpc"|"json"|"print"，
	// 信息严格更多 —— 语音端 rpc、终端 tui、`pi -p` print/json。所以记 mode 不记 hasUI。
	test("派活时记下渠道与运行面（否则语音端 / 无 UI 两条判据永远等不到）", () => {
		expect(indexSrc).toContain('kind: "dispatch.context"');
		const at = indexSrc.indexOf('kind: "dispatch.context"');
		const body = indexSrc.slice(at, at + 420);
		expect(body).toContain("origin");
		expect(body).toContain("mode");
	});

	test("渠道与运行面随 dispatchDefaults 走，不用模块级变量（两个构造点，一处不落）", () => {
		// 模块级变量的死穴：后台批次 / 并行的后续成员要几分钟后才进 runSingleAgentOnce，
		// 那会儿模块变量早被下一次 execute 覆盖了。DispatchDefaults 是函数入参，没有这个窗口。
		// 2026-12-11 对抗审查（reviewer / gstack-investigator / doc-auditor 三方独立）都指向这条。
		expect(indexSrc).not.toContain("currentDispatchContext");
		// 精确计数（不是 >=）：漏掉续跑那个构造点，续跑出来的活就丢了渠道。
		expect(count("origin: currentOrigin(),")).toBe(2);
		expect(count("mode: ctx.mode,")).toBe(2);
		// 值必须来自 dispatchDefaults，不能写死 —— 写死后下列断言就是空的
		expect(indexSrc).toContain("origin=${dispatchDefaults.origin} mode=${dispatchDefaults.mode}");
	});

	test("dispatch.context 带 depth：子 agent 一律 --mode json，单看 mode 会把嵌套误判成无 UI", () => {
		// agents.ts 的 buildChildArgs 给子进程固定 --mode json -p，所以 depth>=2 的派活
		// 天然 mode=json。不记 depth，「子 agent 派孙 agent」会被读成「无 UI 一次性调用」。
		expect(indexSrc).toContain('depth=${process.env.PI_SUBAGENT_DEPTH ?? "0"}');
	});

	test("currentOrigin 运行时给非空值（否则 dispatch.context 记的就是 origin= 空串）", () => {
		// 上面几条都是源码字符串断言：`origin` 真的写成空串也全绿。这条跑真值。
		const old = process.env.PI_TASK_ORIGIN;
		try {
			delete process.env.PI_TASK_ORIGIN;
			expect(currentOrigin()).toBe("terminal");
			process.env.PI_TASK_ORIGIN = "  VOICE  ";
			expect(currentOrigin()).toBe("voice");
		} finally {
			if (old === undefined) delete process.env.PI_TASK_ORIGIN;
			else process.env.PI_TASK_ORIGIN = old;
		}
	});

	test("播报成功也要留痕（现在只有失败记 notify-channel，成功是静默路径）", () => {
		const at = notifySrc.indexOf("export async function pushSummary");
		expect(at).toBeGreaterThan(0);
		const end = notifySrc.indexOf("/** 批次汇总文案", at);
		expect(end).toBeGreaterThan(at);
		const body = notifySrc.slice(at, end);
		// **两条路都要留痕**：terminal（桌面通知，默认渠道）与 spool（跨端）。
		// 只留一条的话，另一个渠道的成功投递仍然答不出「发出去没」——
		// 2026-12-12 的发布评审就是靠计数 2 抓到这个缺口的，只 toContain 抓不住。
		expect(body.match(/kind: "notify\.attempt"/g)?.length).toBe(2);
		// spool 那条的成功分支必须走到留痕，不能只在失败里记
		const spoolAt = body.indexOf("const res = sender?.sendToChannel");
		expect(spoolAt).toBeGreaterThan(0);
		const feedAt = body.indexOf('kind: "notify.attempt"', spoolAt);
		expect(feedAt).toBeGreaterThan(spoolAt);
		expect(feedAt).toBeLessThan(body.indexOf("if (!res?.ok)"));
		// 必须带 runId：观察期判据是拿它与 run.stuck（带 runId）join，「告警送到没」才答得出
		expect(body).toContain("runId: runIds[0]");
		expect(notifySrc).toContain("results.map((r) => r.sessionId)");
	});
});
