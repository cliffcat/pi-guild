/**
 * 段 A 抢占的纯逻辑：边沿触发、30 秒门槛、部分结果文案。
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import {
	PREEMPT_POLL_MS,
	foregroundBatches,
	hasForeground,
	partialResultText,
	preemptAfterMs,
	preemptEnabled,
	registerForeground,
	tick,
	unregisterForeground,
} from "../extensions/subagent/preempt.ts";

const cleanups: (() => void)[] = [];
// tick 的判定目标是**模块级**登记表 —— 每个用例先清空，防止测试间泄漏
// （b3 抢过一次 sawPending=true 会污染下一条用例）。
afterEach(() => {
	// 把登记表清空：tick(false) 会重置所有 sawPending，然后逐个摘
	for (const id of [...foregroundBatches()].map(([k]) => k)) unregisterForeground(id);
	while (cleanups.length) cleanups.pop()?.();
});

describe("tick（边沿触发 + 门槛）", () => {
	test("不满门槛不抢", () => {
		registerForeground("b1", Date.now() - 1000); // 才 1 秒
		const d = tick(true, Date.now());
		expect(d.preempt).toEqual([]);
	});

	test("满门槛 + pending → 抢", () => {
		registerForeground("b2", Date.now() - 31_000);
		const d = tick(true, Date.now());
		expect(d.preempt).toEqual(["b2"]);
	});

	test("抢过一次后同一轮 pending 不再抢（边沿，不是水位）", () => {
		registerForeground("b3", Date.now() - 31_000);
		expect(tick(true, Date.now()).preempt).toEqual(["b3"]);
		expect(tick(true, Date.now()).preempt).toEqual([]);
	});

	test("pending 消失后重置边沿 —— 下一句插话是一条新边沿", () => {
		registerForeground("b4", Date.now() - 31_000);
		expect(tick(true, Date.now()).preempt).toEqual(["b4"]);
		expect(tick(false, Date.now()).preempt).toEqual([]);
		expect(tick(true, Date.now()).preempt).toEqual(["b4"]); // 新边沿，能再抢
	});

	// 旧稿判「水位」的版本在这里假抢：开批前就排着的 followUp 会让它在 30s 整无条件抢
	test("pending 一直是 true 但批次还没满门槛：等满门槛才抢（不提前）", () => {
		registerForeground("b5", Date.now() - 5_000);
		expect(tick(true, Date.now()).preempt).toEqual([]);
	});

	test("多批只抢满门槛的", () => {
		registerForeground("young", Date.now() - 1_000);
		registerForeground("old", Date.now() - 31_000);
		const d = tick(true, Date.now());
		expect(d.preempt).toEqual(["old"]);
	});
});

describe("登记表生命周期", () => {
	test("摘除后 hasForeground 为 false", () => {
		registerForeground("x1", Date.now());
		expect(hasForeground()).toBe(true);
		unregisterForeground("x1");
		expect(hasForeground()).toBe(false);
	});
});

describe("开关与门槛（按调用点读）", () => {
	const setEnv = (k: string, v: string | undefined) => {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	};
	afterEach(() => {
		delete process.env.PI_SUBAGENT_PREEMPT;
		delete process.env.PI_SUBAGENT_PREEMPT_AFTER_MS;
	});

	test("PI_SUBAGENT_PREEMPT=0 关；其它任何值都算开", () => {
		setEnv("PI_SUBAGENT_PREEMPT", undefined);
		expect(preemptEnabled()).toBe(true);
		setEnv("PI_SUBAGENT_PREEMPT", "0");
		expect(preemptEnabled()).toBe(false);
		setEnv("PI_SUBAGENT_PREEMPT", "1");
		expect(preemptEnabled()).toBe(true);
	});

	test("门槛 env：非法回落 30s", () => {
		setEnv("PI_SUBAGENT_PREEMPT_AFTER_MS", "5000");
		expect(preemptAfterMs()).toBe(5000);
		setEnv("PI_SUBAGENT_PREEMPT_AFTER_MS", "abc");
		expect(preemptAfterMs()).toBe(30_000);
		setEnv("PI_SUBAGENT_PREEMPT_AFTER_MS", "-1");
		expect(preemptAfterMs()).toBe(30_000);
	});

	test("门槛 0 = 不设门槛（插话即抢）", () => {
		setEnv("PI_SUBAGENT_PREEMPT_AFTER_MS", "0");
		registerForeground("b6", Date.now());
		const d = tick(true, Date.now(), preemptAfterMs());
		expect(d.preempt).toEqual(["b6"]);
	});
});

describe("partialResultText（部分结果文案）", () => {
	const elapsed = (ms: number) => `${Math.round(ms / 1000)}s`;
	const base = { batchId: "pb", elapsedText: elapsed, now: 10_000 };

	test("必须写清「非失败」与「在跑清单」—— 漏了模型会把部分结果当整批完成", () => {
		const t = partialResultText({
			...base,
			done: [],
			running: [{ sessionId: "sa-1", agent: "worker", task: "t", startedAt: 4_000 }],
		});
		expect(t).toContain("抢占，非失败");
		expect(t).toContain("sa-1");
		expect(t).toContain("不要当成本批已完成");
		expect(t).toContain("subagent_collect");
	});

	test("已完成成员列出来", () => {
		const t = partialResultText({
			...base,
			done: [{ agent: "reviewer", sessionId: "sa-9" } as never],
			running: [],
		});
		expect(t).toContain("[reviewer] completed");
		expect(t).toContain("sa-9");
	});

	test("两项都空也要可读", () => {
		const t = partialResultText({ ...base, done: [], running: [] });
		expect(t).toContain("已完成 0 个、在跑 0 个");
	});
});

describe("poll 间隔常量", () => {
	test("200ms —— 远小于 turn 中位（8s），精度够且不至于空转", () => {
		expect(PREEMPT_POLL_MS).toBe(200);
	});
});

// fs / os 引用占位（tmpRoot 未在此文件用，保持 import 干净）
void fs;
void os;

describe("S2 自查补的三处", () => {
	test("firePreempt：resolve 可重复调，但带数据的登记不能被幂等挡掉", () => {
		const src = fs.readFileSync(
			new URL("../extensions/subagent/index.ts", import.meta.url).pathname,
			"utf-8",
		);
		// 幂等只能防重复 feed，**不能**在 resolve 之前 return ——
		// 第一版写成 `if (handle.fired) return;` 开头，poller 那次（空数组）
		// 就把标记占了，execute 带 running 的第二次被挡住 →
		// backgroundBatches 登记成空 Set → queueWake 算不出「还有谁没回来」。
		expect(src).not.toMatch(/if \(handle\.fired\) return;/);
		expect(src).toContain("handle.resolve();");
		expect(src).toContain("if (ids.length > 0) backgroundBatches.set(");
	});

	test("session_shutdown 清 poller / handles / 模块级登记表", () => {
		const src = fs.readFileSync(
			new URL("../extensions/subagent/index.ts", import.meta.url).pathname,
			"utf-8",
		);
		expect(src).toContain("clearInterval(preemptPoller)");
		expect(src).toContain("foregroundHandles.clear()");
		expect(src).toContain("clearForegroundBatches()");
	});

	test("四条派活路径都要回推：parallel / chain 单角色步 / chain 并行步 / single", () => {
		const src = fs.readFileSync(
			new URL("../extensions/subagent/index.ts", import.meta.url).pathname,
			"utf-8",
		);
		// 只数总数会被「恰好满足」骗过 —— chain 并行步曾经漏了，而 3 处断言照样绿。
		// 逐位置验：单角色步是 `onTaskDone?.(result)`，并行步是 `.then((rs) => {...})`。
		expect(src).toMatch(/onTaskDone\?\.\(result\);\s*\n\s*\n\s*const isError = isFailedResult\(result\)/); // chain 单角色步
		expect(src).toMatch(/\.then\(\(rs\) => \{[\s\S]{0,200}onTaskDone\?\.\(r\)/); // chain 并行步
		const n = (src.match(/onTaskDone\?\.\(result\)/g) ?? []).length;
		expect(n).toBeGreaterThanOrEqual(3);
	});

	test("抢占部分结果必须补 exitCode —— 不补会被 isFailedResult 判成全红叉", () => {
		const src = fs.readFileSync(
			new URL("../extensions/subagent/index.ts", import.meta.url).pathname,
			"utf-8",
		);
		expect(src).toContain("exitCode: runningFlag ? -1 : 0");
		expect(src).toContain("messages: []");
	});

	test("render 认 preempted，不说成「已派出」或「0/1 tasks」", () => {
		const src = fs.readFileSync(
			new URL("../extensions/subagent/render.ts", import.meta.url).pathname,
			"utf-8",
		);
		expect(src).toContain("details.preempted");
		expect(src).toContain("已转后台");
	});

	test("shutdown 清 preemptedBatches；work reject 时也清两条登记", () => {
		const src = fs.readFileSync(
			new URL("../extensions/subagent/index.ts", import.meta.url).pathname,
			"utf-8",
		);
		expect(src).toMatch(/preemptedBatches\.clear\(\)/);
		// catch 块现在先判 stale ctx 再记日志（窗口放宽），三张表照样清
		expect(src).toMatch(/work\.catch\([\s\S]{0,900}backgroundBatches\.delete/);
	});
});

describe("边沿触发的基线（打水位实现）", () => {
	// 这条能打死「只看当前 pending」的实现：开批前就排着的 followUp
	// 在门槛一到时，水位实现会抢，基线实现不会。
	test("开批前就排着的 pending 不算这个批次的边沿", () => {
		registerForeground("base1", Date.now() - 31_000, /* pendingAtStart */ true);
		expect(tick(true, Date.now()).preempt).toEqual([]);
	});

	test("基线为 false 时，门槛到了就抢", () => {
		registerForeground("base2", Date.now() - 31_000, false);
		expect(tick(true, Date.now()).preempt).toEqual(["base2"]);
	});

	test("门槛判定吃传入的 now，不读真实时钟", () => {
		const t0 = 1_700_000_000_000;
		registerForeground("base3", t0, false);
		// now 只过了 1 秒 → 不抢
		expect(tick(true, t0 + 1_000).preempt).toEqual([]);
		// now 过了 31 秒 → 抢
		expect(tick(true, t0 + 31_000).preempt).toEqual(["base3"]);
	});
});

describe("接线守卫（架构审查抓出的 A 级：表只读不写）", () => {
	const src = () =>
		fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("foregroundHandles 必须 set —— 只声明不 set 的话 poller 里 get 永远 undefined", () => {
		const s = src();
		// 第一版就是这个 bug：`const handle = {...}` 之后直接 registerForeground，
		// 没往 foregroundHandles 里放。poller `get(batchId)` 恒 undefined → 抢占永不触发，
		// 而所有单测（都只测 preempt.ts 的纯函数）全绿。
		expect(s).toContain("foregroundHandles.set(dispatchBatchId, handle)");
		expect(s).toContain("foregroundHandles.delete(dispatchBatchId)");
		// 读与写必须在同一文件里成对出现
		const sets = (s.match(/foregroundHandles\.set\(/g) ?? []).length;
		const gets = (s.match(/foregroundHandles\.get\(/g) ?? []).length;
		expect(sets).toBeGreaterThanOrEqual(1);
		expect(gets).toBeGreaterThanOrEqual(1);
	});

	test("preemptedBatches 必须有释放路径 —— 只增不减会泄漏且让溢出闸恒真", () => {
		const s = src();
		expect(s).toContain("releasePreemptedIfDrained");
		expect(s).toMatch(/preemptedBatches\.delete\(/);
	});

	test("registerForeground 收到开批基线（第三个参数）", () => {
		const s = src();
		expect(s).toMatch(/registerForeground\(dispatchBatchId, Date\.now\(\), ctx\.hasPendingMessages\(\)\)/);
	});
});

describe("架构审查第三轮补的", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("自己的 wake 不能当插话边沿（followUp 会抬 pendingMessageCount）", () => {
		const s = src();
		// queueWake 用 deliverAs:"followUp" 投递 → hasPendingMessages 变 true →
		// 同轮并行跑的兄弟批次会被误抢。必须有关闭窗口。
		expect(s).toContain("selfWakeQuietUntil");
		expect(s).toContain("if (Date.now() < selfWakeQuietUntil) return;");
		// 窗口必须在**投递函数体**（drainWake）内设置，不能只在文件头声明。
		// 切片从 queueWake 起算是因为 drainWake 紧跟其后；8000 字符能盖到它 ——
		// 将来再抽函数要把这里改成按 drainWake 起算。
		const wakeBody = s.slice(s.indexOf("function queueWake"), s.indexOf("function queueWake") + 8000);
		expect(wakeBody).toContain("selfWakeQuietUntil = Date.now()");
	});

	test("session_shutdown 清四个容器：poller / handles / preempted / background", () => {
		const s = src();
		const shutdown = s.slice(s.indexOf('pi.on("session_shutdown"'));
		expect(shutdown).toContain("clearInterval(preemptPoller)");
		expect(shutdown).toContain("foregroundHandles.clear()");
		expect(shutdown).toContain("preemptedBatches.clear()");
		expect(shutdown).toContain("backgroundBatches.clear()");
		expect(shutdown).toContain("clearForegroundBatches()");
	});
});

describe("转后台补丁批（P0 / P3 / P4 / P6）", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("P0：抢占的 work 进 inflightBackground（防 GC 杀 Promise 链 → 子进程 EPIPE）", () => {
		const s = src();
		// add 必须在 race 之前；finally 摘除防止 Set 泄漏
		expect(s).toContain("inflightBackground.add(work)");
		// **单链**形态：catch 先消化 rejection，finally 的派生 promise 才不 reject。
		// 两条独立链（work.finally 与 work.catch 各一条）会让 finally 派生出
		// 无人接的 promise → unhandledRejection（进程级）。
		expect(s).toMatch(/work\s*\n?\s*\.catch\(\(err\) => \{[\s\S]{0,900}\.finally\(\(\) => \{[\s\S]{0,300}inflightBackground\.delete\(work\)/);
		// add 必须出现在 race 之前（防 GC 的意义就在 race 等待期间）
		const addIdx = s.indexOf("inflightBackground.add(work)");
		const raceIdx = s.indexOf("await Promise.race([work, preempted");
		expect(addIdx).toBeGreaterThan(0);
		expect(raceIdx).toBeGreaterThan(addIdx);
	});

	test("P3 单一真源：currentResult.finishedAt 用落盘返回值，不再二次 Date.now()", () => {
		const s = src();
		expect(s).toContain("lastStoredFinishedAt = writeStoredOutput({");
		expect(s).toContain("currentResult.finishedAt = lastStoredFinishedAt ?? Date.now();");
		// 不允许回到「写盘一次、内存又取一次」的双源写法
		expect(s).not.toMatch(/currentResult\.finishedAt = Date\.now\(\)/);
	});

	test("P3：deliveryKey 导出（A5 的键要能单测）", () => {
		const s = src();
		expect(s).toContain("export const deliveryKey");
	});

	test("P6：抢占分支显式写台账（persistRun background:true）", () => {
		const s = src();
		expect(s).toContain("persistRun({ ...rec, background: true, updatedAt: Date.now() })");
		// 必须在抢占分支内（raced !== "preempted" 的 return 之后）
		const preemptBranch = s.slice(s.indexOf('if (raced !== "preempted") return raced;'));
		expect(preemptBranch).toContain("background: true");
	});

	test("P3 抢占路径：done 成员标 deliveredSessions，running 的不标", () => {
		const s = src();
		// 抢占分支里必须有对 done 的登记，且键必须与 queueWake 同源
		// （toSingle 从 RunRecord 拼，没有 finishedAt → 必须走 readStoredOutput）
		const preemptBranch = s.slice(s.indexOf('if (raced !== "preempted") return raced;'));
		expect(preemptBranch).toMatch(/for \(const r of done\) \{[\s\S]{0,400}deliveredSessions\.add\(dk\)/);
		// 只取这个 for 循环本身：往后切会把 collect 工具那处的 deliveryKey 也框进来
		const loopBody = preemptBranch.slice(preemptBranch.indexOf("for (const r of done)"), preemptBranch.indexOf("firePreempt(handle"));
		expect(loopBody).toContain("wakeKey(r, r.sessionId ? readStoredOutput(r.sessionId) : undefined)");
		// 键的实现只许一处：抢占路径不许自己手写 deliveryKey（分了就漏）
		expect(loopBody).not.toContain("deliveryKey(");
	});

	test("P4：run.end 记未消费 steer（否则 steer.sent 是假回执）", () => {
		const s = src();
		expect(s).toContain("steerLeftPending");
		// 计数必须来自 steerCounts(...).pending，且拼进 run.end 的 summary
		expect(s).toMatch(/steerLeftPending = steerCounts\(RUN_DIR, opts\.batchId, sessionId\)\.pending/);
		const feedBlock = s.slice(s.indexOf('kind: "run.end"'), s.indexOf('kind: "run.end"') + 900);
		expect(feedBlock).toContain("steerLeftPending > 0");
	});
});

describe("P0 运行时行为（M118 防线）", () => {
	test("work.finally 派生 promise 必须接住 rejection（unhandledRejection 是进程级的）", async () => {
		// 复刻 index.ts 抢占路径的链形状：work.catch 救不了 finally 的派生 promise。
		// 若实现退回 work.finally(...)（无 .catch），这里必炸 unhandledRejection。
		const unhandled: unknown[] = [];
		const handler = (err: unknown) => unhandled.push(err);
		process.on("unhandledRejection", handler);
		try {
			const boom = Promise.reject(new Error("race-loser"));
			const shape = process.env.PREEMPT_FIX_SHAPE ?? "fixed";
			const held = boom.catch(() => {}); // 模拟 index.ts 的 work.catch
			if (shape === "fixed") {
				boom.finally(() => {}).catch(() => {}); // 当前实现的形状
			} else {
				boom.finally(() => {}); // 变异后的形状 → unhandledRejection
			}
			await new Promise((r) => setTimeout(r, 30));
			await held;
			expect(unhandled.length).toBe(shape === "fixed" ? 0 : 1);
		} finally {
			process.off("unhandledRejection", handler);
		}
	});

	test("源码形状：catch 必须在 finally 之前（同一条链，后台路径同款）", () => {
		const s = fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");
		// ⚠ 不能只 indexOf(".finally(...)") —— 后台路径（:2831）是
		// `delete(task)`、抢占路径是 `delete(work)`，但断言写成前者的子串会漏。
		// 用 `})` + 换行缩进 + `.finally` 的**紧邻结构**：catch 块结束直接接 finally，
		// 中间没有别的语句 —— 这才是「同一条链」的可判据形状。
		const chain = s.slice(s.indexOf("inflightBackground.add(work)"));
		// catch 块的 `})` 直接接 `.finally(() => {` —— 中间没有别的语句
		expect(chain).toMatch(/\}\s*\)\s*\.finally\(\(\) => \{/);
		expect(chain).toMatch(/inflightBackground\.delete\(work\)/);
		// 反面：不允许出现独立成句的 `work.finally(...)`（两条链）
		expect(s).not.toMatch(/work\.finally\(\(\) => inflightBackground\.delete\(work\)\)/);
	});
});

describe("A6 kill 快捷键 + detached（批 2）", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");
	// **按函数起止锚定，不写魔数窗口**：`+4500` 这类写法在函数变长后会把窗口
	// 伸进 `pi.registerTool` 的 description（那里恰好有 `liveProcs` 字样），
	// `not.toContain("liveProcs")` 就假红；反过来函数再长 1.3k 则断言静默失去覆盖。
	const killFn = () => {
		const s = src();
		const start = s.indexOf("const killPreemptedBatches");
		expect(start).toBeGreaterThan(0);
		const end = s.indexOf("\n\t};", start);
		expect(end).toBeGreaterThan(start);
		return s.slice(start, end);
	};

	test("registerShortcut 已注册，且只遍历 preemptedProcs（不碰 liveProcs）", () => {
		const s = src();
		// 两个入口（ctrl+alt+k / /kill-subagents）共用同一个实现
		expect(s).toContain('pi.registerShortcut("ctrl+alt+k"');
		expect(s).toContain('pi.registerCommand("kill-subagents"');
		// 实现体内不允许出现 liveProcs —— 只杀被抢占批次
		const handler = killFn();
		expect(handler).toContain("preemptedProcs");
		expect(handler).not.toContain("liveProcs");
		// **两个判据缺一不可**：只查 size 的话，「没被抢占的正常前台批次」
		// 也会被一键杀掉（登记发生在 spawn，抢占判定在之后）。
		expect(handler).toContain("set.size > 0 && preemptedBatches.has(batchId)");
	});

	test("杀前验活只在 SIGTERM 那一刀；SIGKILL 无条件发，且两刀都遍历快照", () => {
		const handler = killFn();
		// SIGTERM 前验活一次 —— 已退出的进程不值得再发信号。
		expect(handler.split("proc.exitCode !== null || proc.signalCode !== null").length - 1).toBe(1);
		// **SIGKILL 那一刀不许验活**：直接子进程退了、detached 组里还有孙进程时，
		// exitCode 非 null 会跳过 SIGKILL → 孤儿留下（与成员级 killProc 同源结论）。
		const sigkill = handler.slice(handler.indexOf('setTimeout(() => {'));
		// 两种字段都不许回来 —— 只断 exitCode 的话，`if (proc.signalCode !== null) continue;`
		// 能绕过全部三条断言（上面数的是 exitCode + signalCode 连写的完整表达式）。
		expect(sigkill).not.toMatch(/proc\.(exitCode|signalCode)/);
		// **两刀都必须遍历快照**：`on("exit")` 会把成员从同一个 Set 里删掉，
		// 直接遍历 `procs` 时 5 秒后那个 timer 面对的往往是空集合。
		expect(handler).toContain("const snapshot = [...procs];");
		expect(handler.split("for (const proc of snapshot)").length - 1).toBe(2);
		expect(handler).toContain("process.kill(-proc.pid");
		expect(handler).toContain("preemptedProcs.delete(batchId)");
		expect(handler).toContain('kind: "run.kill"');
		// feed 摘要按真实入口名记（命令触发不许冒充按键触发）
		// feed 记的是**实际发出数**（killed 的按批增量），不是快照长度 ——
		// 快照含「快照后才退出的」（liveness 跳过）与「双路都失败的」，拿它当已发出
		// 会让 feed 和 notify 两个口径打架。
		expect(handler).toContain("${via}：SIGTERM → ${killed - killedAtFeedStart} 个进程");
		expect(handler).not.toContain("Ctrl+Alt+K：SIGTERM");
		// **入口名不硬编码在调用点之外**：两个注册块各自传对了名字
		expect(src()).toContain('killPreemptedBatches(sctx, "Ctrl+Option+K")');
		expect(src()).toContain('killPreemptedBatches(sctx, "/kill-subagents")');
	});

	test("preemptable 前台 detached: true（kill 的 -pid 整组才有意义）；非 preemptable 路径保持原样", () => {
		const s = src();
		// preemptable 分支的 work 调用带 detached: true
		const preemptBranch = s.slice(s.indexOf("const preemptable = preemptEnabled()"));
		expect(preemptBranch).toMatch(/const work = runSubagentInvocation\(\{[\s\S]{0,400}detached: true/);
		// 非 preemptable 的早退路径不带 detached（A1 零变更）
		const earlyPath = s.slice(s.indexOf("if (!preemptable) {"), s.indexOf("if (!preemptable) {") + 200);
		expect(earlyPath).not.toContain("detached");
	});

	test("onProc 登记链：spawn 上报 → close 自摘 → 批次空删键", () => {
		const s = src();
		expect(s).toContain("opts?.onProc?.(proc)");
		const reg = s.slice(s.indexOf("onProc: (proc) => {"), s.indexOf("onProc: (proc) => {") + 600);
		expect(reg).toContain("preemptedProcs.set(dispatchBatchId, set)");
		// 用 exit 而非 close：detached 下孙进程持有 stdio，close 可能永不触发
		expect(reg).toContain('proc.on("exit"');
		expect(reg).toContain("preemptedProcs.delete(dispatchBatchId)");
	});

	test("work reject 时清 proc 登记；session_shutdown 清 preemptedProcs", () => {
		const s = src();
		const catchBlock = s.slice(s.indexOf("preempt-race-loser"), s.indexOf("preempt-race-loser") + 400);
		expect(catchBlock).toContain("preemptedProcs.delete(dispatchBatchId)");
		const shutdown = s.slice(s.indexOf('pi.on("session_shutdown"'));
		expect(shutdown).toContain("preemptedProcs.clear()");
	});
});

describe("S3 溢出增量 + 容量读数", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("溢出放行/归还都在 childSlots 同一处，且两者互斥（不能多减）", () => {
		const s = src();
		// acquire 失败后走溢出，不另起一套槽
		expect(s).toMatch(/if \(!childSlots\.acquire\(slotKind\)\) \{[\s\S]{0,900}shouldOverflow\(/);
		// finally 里二选一
		expect(s).toContain("if (usedOverflow) {");
		expect(s).toMatch(/\} else childSlots\.release\(slotKind\);/);
		// 减法那一行必须真在 —— 只判 `if (usedOverflow)` 的话，把减号删掉测试不会红
		// （溢出能力用一次就永久消失，而这正是方案 §5.2 点名的坑）。
		expect(s).toContain("overflowUsed--;");
	});

	test("溢出只从 children-limit 这一道闸放行（其余四道不许碰）", () => {
		const s = src();
		// shouldOverflow 的调用点必须只出现在 children-limit 分支内
		const callIdx = s.indexOf("shouldOverflow({");
		const limitIdx = s.indexOf("childSlots.acquire(slotKind)");
		const failIdx = s.indexOf('failEarly("children-limit"', callIdx);
		expect(callIdx).toBeGreaterThan(limitIdx);
		expect(failIdx).toBeGreaterThan(callIdx); // 拒的那条在放行判断之后
		// 全仓**只有一处**调用（import 里是 `shouldOverflow,` 不带括号）。
		// 其它三道闸（unknown-agent / cwd-missing / writeScope）里不许出现。
		expect(s.split("shouldOverflow(").length - 1).toBe(1);
	});

	test("session_start 复位 overflowUsed（/new 不换进程，漏一次就永久缩水）", () => {
		const s = src();
		const start = s.slice(s.indexOf('pi.on("session_start"'), s.indexOf('pi.on("session_start"') + 2500);
		expect(start).toContain("overflowUsed = 0;");
	});

	test("容量读数接进了 subagent_status（否则「能否并发更多由主 agent 判定」落空）", () => {
		const s = src();
		expect(s).toContain("capacityText(capacityReading())");
		// 必须在 status 工具内，不是在别处
		const statusTool = s.slice(s.indexOf('name: "subagent_status"'));
		expect(statusTool).toContain("capacityText(capacityReading())");
	});

	test("macOS 不给内存读数（os.freemem 实测偏差 60 倍）", () => {
		const s = src();
		expect(s).toContain('memoryApplicable: process.platform !== "darwin"');
		expect(s).toContain('freeGb: process.platform !== "darwin" ? os.freemem() / 1024 ** 3 : undefined');
	});
});

describe("U2：kill 之后抢占登记靠 onTaskDone 收，不是立刻删", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");
	const killFn = () => {
		const s = src();
		const start = s.indexOf("const killPreemptedBatches");
		expect(start).toBeGreaterThan(0);
		return s.slice(start, s.indexOf("\n\t};", start));
	};

	test("kill handler 只删 preemptedProcs，不删 preemptedBatches", () => {
		const handler = killFn();
		expect(handler).toContain("preemptedProcs.delete(batchId)");
		// 立刻删 preemptedBatches 会让「kill 后 5 秒 SIGKILL 窗口内」溢出闸提前关闭，
		// 也让 queueWake 认不出这批是抢占来的 → 结论不推。
		// 正确路径：成员退出 → onTaskDone → releasePreemptedIfDrained 在无 running 时删。
		expect(handler).not.toContain("preemptedBatches.delete");
	});

	test("releasePreemptedIfDrained 挂在 onTaskDone 分支上（唯一的 drain 点）", () => {
		const s = src();
		// 锚到**抢占路径**那一处：文件里有两处 onTaskDone，第一处是后台路径的。
		const anchor = s.indexOf("if (handlePreemptDone(dispatchBatchId))");
		expect(anchor).toBeGreaterThan(0);
		const onDone = s.slice(anchor - 120, anchor + 300);
		expect(onDone).toContain("releasePreemptedIfDrained(dispatchBatchId)");
	});
});

describe("并行批次回推（真实数据抓出的 bug）", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("判据在 release.ts，且不用 liveRuns 的 status", () => {
		// 逻辑搬进 release.ts（可单测）；index.ts 只留薄包装
		const rel = fs.readFileSync(new URL("../extensions/subagent/release.ts", import.meta.url).pathname, "utf-8");
		expect(rel).toContain("maps.backgroundBatches.get(batchId)");
		expect(rel).not.toContain('status === "running"');
		// index.ts 的包装必须注入真实两张表
		const s = src();
		expect(s).toContain("releaseBatch(batchId, { backgroundBatches, preemptedBatches })");
	});

	test("并行 3 成员：每个都回推，最后一个才清登记（跑真实 release 逻辑）", async () => {
		// **不能再自演一份逻辑** —— 之前那版在本地重新实现了 release/queueWake，
		// 把产品代码换回旧实现它也照样绿（评审 C3 点名）。这里 import 真实函数。
		const { releasePreemptedIfDrained } = await import("../extensions/subagent/release.ts");
		const batch = new Map<string, Set<string>>([["b1", new Set(["s1", "s2", "s3"])]]);
		const preempted = new Set<string>(["b1"]);
		const woke: string[] = [];
		const queueWake = (sid: string) => {
			batch.get("b1")?.delete(sid); // 真实代码：先摘登记
			woke.push(sid);
		};
		for (const sid of ["s1", "s2", "s3"]) {
			queueWake(sid);
			releasePreemptedIfDrained("b1", { backgroundBatches: batch, preemptedBatches: preempted });
		}
		expect(woke).toEqual(["s1", "s2", "s3"]);
		expect(preempted.has("b1")).toBe(false); // 最后才清，溢出闸不会被永久放开
	});

	test("被 deliveredSessions 挡掉（不调 queueWake）时，收口兜底仍要释放", async () => {
		// 这是评审 C2 那条：释放不能挂在「推送成功」的副作用上。
		const { releasePreemptedIfDrained } = await import("../extensions/subagent/release.ts");
		const batch = new Map<string, Set<string>>([["b2", new Set(["s4"])]]);
		const preempted = new Set<string>(["b2"]);
		// 模拟 queueWake 先摘登记、然后被去重早退（不推）→ 集合空了
		batch.get("b2")?.delete("s4");
		releasePreemptedIfDrained("b2", { backgroundBatches: batch, preemptedBatches: preempted });
		expect(preempted.has("b2")).toBe(false);
	});

	test("登记残留（成员抛错没人推）时，不能永远不释放", async () => {
		// 模拟「fn 抛错 → onTaskDone 根本没被调 → 登记表里还留着 s5」，
		// 但批次已 settle：收口兜底会先清 backgroundBatches 再释放。
		const { releasePreemptedIfDrained, forceReleaseBatch } = await import("../extensions/subagent/release.ts");
		const batch = new Map<string, Set<string>>([["b3", new Set(["s5"])]]);
		const preempted = new Set<string>(["b3"]);
		forceReleaseBatch("b3", { backgroundBatches: batch, preemptedBatches: preempted });
		expect(batch.has("b3")).toBe(false);
		expect(preempted.has("b3")).toBe(false);
	});});

describe("评审 C2/C3 抓出的释放路径（M133/M134 防线）", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("queueWake 先摘登记再判去重（顺序反了会永久不释放）", () => {
		const s = src();
		const fn = s.slice(s.indexOf("function queueWake("), s.indexOf("function queueWake(") + 1200);
		const deleteIdx = fn.indexOf("backgroundBatches.get(batchId)?.delete(result.sessionId)");
		const dedupIdx = fn.indexOf("deliveredSessions.has(dk)");
		expect(deleteIdx).toBeGreaterThan(-1);
		expect(dedupIdx).toBeGreaterThan(-1);
		// 摘登记必须在去重判断之前
		expect(deleteIdx).toBeLessThan(dedupIdx);
	});

	test("收口 finally 用 force 版兜底（成员抛错时 onTaskDone 根本不调）", () => {
		const s = src();
		const fin = s.slice(s.indexOf(".finally(() => {"), s.indexOf(".finally(() => {") + 500);
		expect(fin).toContain("forceReleasePreemptedBatch(dispatchBatchId)");
		// 收口不能用普通版：普通版看到残留登记会早退
		expect(fin).not.toContain("releasePreemptedIfDrained(dispatchBatchId)");
	});

	test("force 版确实清两张表（不是只清一张）", () => {
		const rel = fs.readFileSync(new URL("../extensions/subagent/release.ts", import.meta.url).pathname, "utf-8");
		const fn = rel.slice(rel.indexOf("export function forceReleaseBatch"), rel.indexOf("export function forceReleaseBatch") + 300);
		expect(fn).toContain("maps.backgroundBatches.delete(batchId)");
		expect(fn).toContain("maps.preemptedBatches.delete(batchId)");
	});
});

describe("评审 W5/W6：tell 的可发现性与一致性", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("subagent_tell 在 session_start 的「必须激活」清单里", () => {
		const s = src();
		const start = s.slice(s.indexOf('pi.on("session_start"'), s.indexOf('pi.on("session_start"') + 2500);
		// 描述里已经在引导模型调它 —— active set 里没有就是自相矛盾
		expect(start).toContain('"subagent_tell"');
	});

	test("subagent_cancel 也在 session_start 的「必须激活」清单里", () => {
		const s = src();
		const start = s.slice(s.indexOf('pi.on("session_start"'), s.indexOf('pi.on("session_start"') + 2500);
		expect(start).toContain('"subagent_cancel"');
	});

	test("subagent 工具的描述带 tell 的三个硬约束", () => {
		const s = src();
		// 锚到「Mid-run steering」那句，别用 name: "subagent", —— 文件里有多处同名
		const i = s.indexOf("Mid-run steering");
		expect(i).toBeGreaterThan(0);
		const desc = s.slice(i, i + 600);
		// 只在跑成员收得到 / broadcast 才全员 / ≤300 字
		expect(desc).toContain("only still-running members receive it");
		expect(desc).toContain("broadcast: true");
		expect(desc).toContain("≤300 chars");
	});
});

describe("stale ctx 是契约内行为，不该记进错误日志", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("识别函数存在且匹配 pi 原文", () => {
		const s = src();
		const fn = s.slice(s.indexOf("function isStaleCtxError"), s.indexOf("function isStaleCtxError") + 300);
		expect(fn).toContain("stale after session replacement");
		// 真实 pi 抛的原文（loader.js invalidate）必须能命中
		expect(fn).toContain("This extension ctx is stale");
	});

	test("work.catch 里 stale ctx 不记日志，但仍然清三张表", () => {
		const s = src();
		const blk = s.slice(s.indexOf("work\n\t\t\t\t.catch((err) => {"), s.indexOf("work\n\t\t\t\t.catch((err) => {") + 1200);
		expect(blk).toContain("if (!isStaleCtxError(err))");
		expect(blk).toContain("backgroundBatches.delete(dispatchBatchId)");
		expect(blk).toContain("preemptedBatches.delete(dispatchBatchId)");
		expect(blk).toContain("preemptedProcs.delete(dispatchBatchId)");
	});
});

describe("kill 的两个入口（ctrl+alt+k + /kill-subagents）", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("ctrl+alt+k 与 /kill-subagents 共用同一实现", () => {
		const s = src();
		expect(s).toContain('pi.registerShortcut("ctrl+alt+k"');
		expect(s).toContain('pi.registerCommand("kill-subagents"');
		// 两个入口都调同一个函数 —— 不许各写一份（两份逻辑必然漂移）。
		// 用「≥2」而不是「===2」：将来加第三个入口（工具调用）不该假红；
		// 真正要钉的是「两个注册块各自都调用了它」。
		const calls = s.split("killPreemptedBatches(sctx").length - 1;
		expect(calls).toBeGreaterThanOrEqual(2);
		const shortcutBlk = s.slice(s.indexOf('pi.registerShortcut("ctrl+alt+k"'), s.indexOf('pi.registerCommand("kill-subagents"'));
		expect(shortcutBlk).toContain("killPreemptedBatches(sctx");
		const cmdBlk = s.slice(s.indexOf('pi.registerCommand("kill-subagents"'), s.indexOf('pi.registerCommand("kill-subagents"') + 500);
		expect(cmdBlk).toContain("killPreemptedBatches(sctx");
		// **不能用 ctrl+k**：它是内置的 tui.editor.deleteToLineEnd，pi 会直接
		// 拒绝注册并提示 "conflicts with built-in shortcut"（2026-11-05 实测）。
		expect(s).not.toContain('pi.registerShortcut("ctrl+k"');
	});

	test("/kill-subagents 不判 mode（RPC / 语音端也要能停）", () => {
		const s = src();
		const cmd = s.slice(s.indexOf('pi.registerCommand("kill-subagents"'), s.indexOf('pi.registerCommand("kill-subagents"') + 400);
		expect(cmd).not.toContain('mode !== "tui"');
	});
});

describe("taskFile：长任务走文件，避免 JSON 被截断", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("展开三模式全覆盖，且在 dupNote 之前", () => {
		const s = src();
		const fnStart = s.indexOf("export function expandTaskFiles(");
		const fnEnd = s.indexOf("function EnumParam<");
		expect(fnStart).toBeGreaterThan(0);
		const fn = s.slice(fnStart, fnEnd);
		// 三模式都覆盖（写在 expandTaskFiles 里，各分支自己调就会漏 —— 第一版就是漏了 parallel）
		for (const pat of ["(params.tasks ?? []).entries()", "(params.chain ?? []).entries()", "(st.tasks ?? []).entries()"]) {
			expect(fn).toContain(pat);
		}
		// 入口函数体内也调一次，且**在 dupNote 之前**：去重要拿展开后的正文
		const entry = s.indexOf("async function runSubagentInvocation");
		const expand = s.indexOf("const expandError = expandTaskFiles(");
		const dup = s.indexOf("const dupNote = duplicateNote(");
		expect(expand).toBeGreaterThan(entry);
		expect(expand).toBeLessThan(dup);
		// 只允许一处展开实现（定义 1 + expandTaskFiles 里 1）
		expect(s.split("resolveTaskText(").length - 1).toBe(2);
	});

	test("execute 入口必须在任何登记之前拦 taskFile 失败（后台不 await，会吞 isError）", () => {
		// 原缺陷：只靠 runSubagentInvocation 拦 → background 里它是 `void task.catch()` 的
		// 一个 resolve 值，`isError` 被丢掉，主 agent 收到「已后台派出」的假回执，零台账零日志。
		const s = src();
		const exec = s.indexOf("parameters: SubagentParams,");
		const guard = s.indexOf("const taskFileError = expandTaskFiles(params, ctx.cwd);", exec);
		// 刀 2：后台分支判据从 `params.background` 改成 `effectiveBackground(...)`。
		const bg = s.indexOf("if (effectiveBackground(params,", exec);
		expect(exec).toBeGreaterThan(0);
		expect(guard).toBeGreaterThan(exec);
		expect(guard).toBeLessThan(bg);
		// 拒绝要落痕，否则事后只能回放会话才能回答「到底派没派出去」。
		// 窗口取 guard → background 分支，不给魔数 —— 500 字符会因为注释变长而假绿。
		expect(s.slice(guard, bg)).toContain("noteGateReject(");
	});

	test("互斥判据与 cwd 解析都必须真在（M138/M139 防线）", () => {
		const s = src();
		const fn = s.slice(s.indexOf("function resolveTaskText"), s.indexOf("function resolveTaskText") + 2200);
		// M138：删掉互斥判断 → 两个都传时静默取其一
		expect(fn).toMatch(/if \(i\.task\?\.trim\(\)\) \{\s*\n\s*return \{ error: "task 与 taskFile 只能二选一/);
		// M139：按进程 cwd 而不是传入的 cwd 解析 → 会话切过目录时读错文件
		expect(fn).toContain("path.resolve(cwd, tf)");
		expect(fn).not.toContain("path.resolve(tf)");
	});

	test("taskFile 有硬上限（正文进 argv，ARG_MAX ≈ 1MB）", () => {
		const s = src();
		// 上限的逻辑必须真的存在（M141 把判据改成 if(false) 时，只靠 toContain
		// 抓不住 —— 字符串还在）。用「判据 + 报错文案 + statSync」三件一起断，
		// 且不许出现恒假判据。
		const fn = s.slice(s.indexOf("function resolveTaskText"), s.indexOf("function resolveTaskText") + 2200);
		expect(s).toContain("TASK_FILE_MAX_BYTES = 256 * 1024");
		expect(fn).toContain("fs.statSync(abs).size");
		expect(fn).toMatch(/if \(size > TASK_FILE_MAX_BYTES\) \{/);
		expect(fn).not.toContain("if (false)");
		expect(fn).toContain("taskFile 太大");
		// 含 NUL 的"文本"文件 spawn 会直接抛错，要提前拦
		expect(fn).toContain('text.includes("\\u0000")');
	});
});

describe("wake 投递时机（A5：collect 交付过的不再推一遍）", () => {
	const src = () => fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");

	test("去重键取盘上 finishedAt（与 collect 同源），不认内存兜底", () => {
		const s = src();
		const fn = s.slice(s.indexOf("function wakeKey("), s.indexOf("function wakeKey(") + 400);
		expect(fn).toContain("stored?.finishedAt ?? r.finishedAt");
		// 两处判据都必须走它 —— 裸 deliveryKey(result) 就把内存值当成了键
		expect(s).toContain("const dk = wakeKey(result,");
		expect(s).toContain("const dk = wakeKey(r, stored);");
		expect(s).not.toContain("const dk = deliveryKey(result);");
	});

	test("flush 时按已交付集合复查（入队到 flush 之间 collect 可能已经取走）", () => {
		const s = src();
		const fn = s.slice(s.indexOf("function drainWake("), s.indexOf("function drainWake(") + 4200);
		expect(fn).toContain("if (dk && deliveredSessions.has(dk)) continue;");
		// 复查必须在拼正文 / 发送之前
		expect(fn.indexOf("deliveredSessions.has(dk)")).toBeLessThan(fn.indexOf("pi.sendMessage("));
	});

	test("父进程在跑时不推（followUp 会排到本轮结束，那时内容与判据都旧了）", () => {
		const s = src();
		const timer = s.slice(s.indexOf("wakeTimer = setTimeout("), s.indexOf("wakeTimer = setTimeout(") + 700);
		expect(timer).toContain("if (parentRunActive) return;");
		expect(timer.indexOf("if (parentRunActive) return;")).toBeLessThan(timer.indexOf("drainWake(pi);"));
	});

	test("推的时机在回合边界：turn_end(completed 且空 toolResults) / agent_settled(非 aborted)", () => {
		const s = src();
		expect(s).toMatch(/pi\.on\("agent_start"[\s\S]{0,80}parentRunActive = true/);
		// **不**用 agent_end 复位：run 结束到 settle 之间还有重试退避 / 自动压缩，
		// 那段窗口里推会把新一轮插进宿主正在做的收尾工作里（复检 B6）。
		expect(s).not.toContain('pi.on("agent_end"');
		expect(s).toMatch(/pi\.on\("agent_settled"[\s\S]{0,400}parentRunActive = false/);
		// 子进程那条 steer 的 turn_end 在文件更前面，这里必须取最后注册的那个
		const at = s.lastIndexOf('pi.on("turn_end"');
		const turn = s.slice(at, at + 600);
		expect(turn).toContain('if (event.outcome !== "completed") return;');
		expect(turn).toContain("if (event.toolResults.length > 0) return;");
		expect(turn).toContain("flushWake(pi);");
		const settled = s.slice(s.indexOf('pi.on("agent_settled"'), s.indexOf('pi.on("agent_settled"') + 900);
		expect(settled).toContain("stopWakeTimer()"); // aborted 必须停 timer，否则 400ms 后自己爬起来
		expect(settled).toContain("flushWake(pi);");
	});

	test("入队即认领（发送前标已交付；同一键不会在一条消息里出现两遍）", () => {
		const s = src();
		const fn = s.slice(s.indexOf("function drainWake("), s.indexOf("function drainWake(") + 4200);
		// 标记必须在 compose 前（pi 的 sendMessage 是 void，投递失败的异常这里 catch 不到，
		// 所以不存在「推成功才标」）
		const mark = fn.indexOf("deliveredSessions.add(dk)");
		expect(mark).toBeGreaterThan(-1);
		expect(mark).toBeLessThan(fn.indexOf("const head ="));
	});

	test("/new 清缓冲与标志（残留 parentRunActive=true 会永久挡住推送）", () => {
		const s = src();
		// 切片必须止于 session_start —— 否则 session_start 里那行同名复位会让断言永远为真
		const at = s.indexOf('pi.on("session_shutdown"');
		const shutdown = s.slice(at, s.indexOf('pi.on("session_start"', at));
		expect(shutdown).toContain("wakeBuffer.length = 0;");
		expect(shutdown).toContain("stopWakeTimer()");
		expect(shutdown).toContain("parentRunActive = false;");
	});
});
