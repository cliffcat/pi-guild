/**
 * 渲染层的回归护栏。
 *
 * 这块以前完全没测：`tsc` 看不到 TUI 组件树，`agents.test.ts` 只测纯函数。
 * 搬 renderCall/renderResult（321 行）时唯一的验证方式是「人眼看一眼」。
 *
 * 做法：直接调渲染函数拿组件，用 `.render(width)` 拉成字符串行。
 * 断言只锚**关键片段**（符号、标题、usage），不锚整段排版 —— 否则调一下
 * 间距就红一片，人会习惯性改断言而不是查问题。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { finishLine, formatUsageStats, keepWatchingRuns, renderSubagentCall, renderSubagentResult, statusFocus } from "../extensions/subagent/render.ts";

/** 只回原文，不带颜色转义 —— 断言里就能直接看到文本。 */
const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t, dim: (t: string) => t };

const usage = { input: 1200, output: 340, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 3 };
const run = (over: any = {}) => ({
	agent: "worker",
	agentSource: "user",
	task: "只回复 X",
	exitCode: 0,
	messages: [{ role: "assistant", content: [{ type: "text", text: "RENDER-OK" }] }],
	stderr: "",
	usage,
	sessionId: "sa-x",
	cwd: "/tmp",
	toolCalls: 2,
	...over,
});
const details = (results: any[], over: any = {}) =>
	({ mode: "single", agentScope: "user", projectAgentsDir: null, results, ...over }) as any;

/** 把组件树渲染成纯文本（数组 join 回一个串，方便 toContain）。 */
function paint(result: any, expanded = false): string {
	return renderSubagentResult(result, { expanded }, theme, {}).render(120).join("\n");
}

describe("renderResult — 单发", () => {
	test("成功：对勾 + agent 名 + 结论 + usage", () => {
		const out = paint({ content: [], details: details([run()]) });
		expect(out).toContain("✓ worker (user)");
		expect(out).toContain("RENDER-OK");
		expect(out).toContain("3 turns");
	});

	test("展开态多出 Task / Output 分节", () => {
		const out = paint({ content: [], details: details([run()]) }, true);
		expect(out).toContain("Task");
		expect(out).toContain("Output");
		expect(out).toContain("只回复 X");
	});

	test("失败：叉号 + stopReason + 错误原文", () => {
		const out = paint({
			content: [],
			details: details([run({ exitCode: 1, stopReason: "error", errorMessage: "子进程起不来：ENOENT" })]),
		});
		expect(out).toContain("✗ worker (user) [error]");
		expect(out).toContain("ENOENT");
	});

	test("background 占位（exitCode -1）用点号，不是失败叉号", () => {
		const out = paint({ content: [], details: details([run({ exitCode: -1 })], { background: true }) });
		expect(out).toContain("· worker");
		expect(out).not.toContain("✗");
	});
});

describe("renderResult — chain", () => {
	test("多步：进度计数 + 每步标题 + 合计", () => {
		const out = paint({
			content: [],
			details: details(
				[run({ step: 1 }), run({ agent: "verifier", step: 2, exitCode: 1, stopReason: "timeout" })],
				{ mode: "chain" },
			),
		});
		expect(out).toContain("chain 1/2 steps");
		expect(out).toContain("Step 1: worker ✓");
		expect(out).toContain("Step 2: verifier ✗");
		expect(out).toContain("Total:");
		expect(out).toContain("Ctrl+O to expand");
	});
});

describe("renderCall", () => {
	test("调用中显示 agent 与任务", () => {
		const out = renderSubagentCall({ agent: "worker", task: "只回复 X" }, theme, {}).render(120).join("\n");
		expect(out).toContain("subagent worker");
		expect(out).toContain("只回复 X");
	});
});

describe("finishLine — 完成时刻与墙钟", () => {
	const MIN = 60_000;
	const T0 = new Date(2026, 9, 30, 13, 0, 0).getTime();

	test("并发取首尾差，不是求和", () => {
		// 三个各跑 10 分钟、同时开始同时结束 → 这批用了 10 分钟，不是 30
		const out = finishLine([
			{ finishedAt: T0 + 10 * MIN, elapsedMs: 10 * MIN },
			{ finishedAt: T0 + 10 * MIN, elapsedMs: 10 * MIN },
			{ finishedAt: T0 + 10 * MIN, elapsedMs: 10 * MIN },
		] as any);
		expect(out).toContain("耗时 10m");
		expect(out).not.toContain("30m");
	});

	test("串行接上的两段算整段墙钟", () => {
		// 第一段 T0..T0+5m，第二段接在后面跑 3m
		const out = finishLine([
			{ finishedAt: T0 + 5 * MIN, elapsedMs: 5 * MIN },
			{ finishedAt: T0 + 8 * MIN, elapsedMs: 3 * MIN },
		] as any);
		expect(out).toContain("耗时 8m");
	});

	test("完成时刻是本机时钟的 HH:MM:SS", () => {
		const out = finishLine([{ finishedAt: T0, elapsedMs: MIN, exitCode: 0, messages: [] }] as any);
		expect(out).toContain("13:00:00 完成");
	});

	test("没有 finishedAt（后台占位/未完成）→ 空串，不印「耗时 NaNs」", () => {
		expect(finishLine([] as any)).toBe("");
		expect(finishLine([{ exitCode: -1 }] as any)).toBe("");
	});

	test("有 finishedAt 无 elapsedMs → 退化成 0s，不是空串", () => {
		const out = finishLine([{ finishedAt: T0 }] as any);
		expect(out).toContain("耗时 0s");
	});

	test("全部成功说「完成」", () => {
		const out = finishLine([{ finishedAt: T0, elapsedMs: MIN, exitCode: 0, messages: [] }] as any);
		expect(out).toContain("完成");
		expect(out).not.toContain("失败");
	});

	test("单发失败（error）说「失败」，不说「完成」", () => {
		const out = finishLine([
			{ finishedAt: T0, elapsedMs: MIN, exitCode: 0, stopReason: "error", messages: [] },
		] as any);
		expect(out).toContain("失败");
		expect(out).not.toContain("完成");
	});

	test("部分失败给「2/5 失败」而不是笼统的完成/失败", () => {
		const ok = (i: number) => ({ finishedAt: T0 + i, elapsedMs: MIN, exitCode: 0, messages: [] });
		const bad = (i: number) => ({ finishedAt: T0 + i, elapsedMs: MIN, exitCode: 1, stopReason: "error", messages: [] });
		const out = finishLine([ok(1), ok(2), ok(3), bad(4), bad(5)] as any);
		expect(out).toContain("2/5 失败");
		expect(out).not.toContain("完成");
	});

	test("后台占位不参与分母", () => {
		// 旧写法只放「成功 + 占位」，全塞进分母也照样印「完成」—— 恒真。
		// 加一个失败，分母若是 3 会印「1/3 失败」，正确答案是 1/2。
		const out = finishLine([
			{ finishedAt: T0, elapsedMs: MIN, exitCode: 0, messages: [] },
			{ finishedAt: T0 + 1, elapsedMs: MIN, exitCode: 1, stopReason: "error", messages: [] },
			{ exitCode: -1, messages: [] },
		] as any);
		expect(out).toContain("1/2 失败");
	});

	test("早失败（派错角色：exitCode 1 但没有 finishedAt）必须进分母", () => {
		// failureResult() 不写 finishedAt。拿 finishedAt 当分母会让它整条消失，
		// 而同一屏的标题还印着「✗ 1/2 steps」。
		const out = finishLine([
			{ finishedAt: T0, elapsedMs: MIN, exitCode: 0, messages: [] },
			{ exitCode: 1, stopReason: "unknown-agent", errorMessage: "没有这个角色", messages: [] },
		] as any);
		expect(out).toContain("1/2 失败");
		expect(out).not.toContain("完成");
	});
});

describe("renderResult — chain 中途不能提前敲定结局", () => {
	const MIN = 60_000;
	const T0 = new Date(2026, 9, 30, 13, 0, 0).getTime();
	const stepDone = (step: number, over: any = {}) => ({
		agent: "worker",
		agentSource: "user",
		task: "t",
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		finishedAt: T0 + step * MIN,
		elapsedMs: MIN,
		step,
		...over,
	});
	const chainOf = (results: any[], totalSteps: number) =>
		({ mode: "chain", agentScope: "user", projectAgentsDir: null, results, totalSteps }) as any;

	test("第 1 步跑完 / 共 3 步 → 不印「完成」，分母是 3 不是 1", () => {
		for (const expanded of [false, true]) {
			const out = paint({ content: [], details: chainOf([stepDone(1)], 3) }, expanded);
			expect(out).not.toContain("完成");
			expect(out).toContain("1/3 steps");
		}
	});

	test("跑到末步才印「完成」", () => {
		const out = paint({ content: [], details: chainOf([stepDone(1), stepDone(2), stepDone(3)], 3) });
		expect(out).toContain("完成");
		expect(out).toContain("3/3 steps");
	});

	test("中途失败也印时间（失败最需要知道跑了多久）", () => {
		const out = paint({
			content: [],
			details: chainOf([stepDone(1), stepDone(2, { exitCode: 1, stopReason: "error", errorMessage: "boom" })], 3),
		});
		expect(out).toContain("失败");
		expect(out).not.toContain("完成");
		expect(out).toContain("耗时");
	});
});

describe("档位可见性（B3）", () => {
	test("结果行印模型与档位；没档位就不印", () => {
		expect(formatUsageStats(usage, "p/m", "high")).toContain("p/m ·high");
		expect(formatUsageStats(usage, "p/m")).not.toContain("·");
	});

	test("规范 key（team/name）显示取短名：全名截断会把区分角色的尾部砍掉", () => {
		// pi-dev-team/reviewer 21 字符 > maxAgentCols 16 —— 硬塞全名会显示成
		// `pi-dev-team/revi…`，短名 `reviewer` 才是可读的。
		const running = [
			{ agent: "pi-dev-team/reviewer", turns: 2, sessionId: "sa-1", lastEventTs: 1, updatedAt: 2, heardEvent: true },
		];
		const out = statusFocus(running, new Map(), (ms) => String(ms));
		expect(out).toContain("reviewer");
		expect(out).not.toContain("pi-dev-team/revi");
	});

	test("状态行只在有值时补档位", () => {
		const running = [
			{ agent: "worker", turns: 2, sessionId: "sa-1", lastEventTs: 1, updatedAt: 2, heardEvent: true, thinkingLevel: "xhigh" },
		];
		const out = statusFocus(running, new Map(), (ms) => String(ms));
		expect(out).toContain("worker");
		expect(out).toContain("xhigh");
		expect(statusFocus([{ ...running[0]!, thinkingLevel: undefined }], new Map(), (ms) => String(ms))).not.toContain("high");
	});
});

describe("renderResult — 排队 vs 在跑（P5）", () => {
	// 用户现场：「本来派 3 个，结果只看到 1 个在动」/「派 4 个只出来 1 个」。
	// 真因：`exitCode === -1` 把「还没轮到」和「已 spawn 在跑」画成同一个 ⏳。
	// 并发默认 2，派 4 个时后 2 个是排队 —— 界面上 4 个 ⏳ 看起来像「4 个都在跑」，
	// 而实际只起 2 个；反过来也让人以为「漏派了」。
	test("queued 的成员不能画成 ⏳（那是「在跑」）", () => {
		const out = paint({
			content: [],
			details: details(
				[run({ exitCode: -1 }), run({ agent: "verifier", exitCode: -1, queued: true })],
				{ mode: "parallel" },
			),
		});
		expect(out).toContain("⏳");
		expect(out).toContain("排队");
		// **图标那一处单独钉**：只断言「含排队」时，变异把 queued 也画成 ⏳ 照样绿
		// （排队标记是另一行字加上的）—— 实测 M235 存活。
		expect(out).toContain("─── verifier · · 排队");
		expect(out).not.toContain("─── verifier ⏳");
	});

	test("标题要分开报 running 与 queued（只有一个数时看不出来）", () => {
		const out = paint({
			content: [],
			details: details(
				[
					run({ exitCode: -1 }),
					run({ agent: "verifier", exitCode: -1, queued: true }),
					run({ agent: "planner", exitCode: -1, queued: true }),
				],
				{ mode: "parallel" },
			),
		});
		expect(out).toContain("1 running");
		expect(out).toContain("2 排队");
	});
});

describe("footer 轮询续命（P4）", () => {
	// 用户现场：「状态栏写着卡 5m，挂十几分钟还是 5m」。
	// 真因：`watchStatusForAWhile` 只在**终态**调用，stop timer 2 秒后停轮询；
	// 卡住期间没有任何事件触发 refreshStatusLine → 数字冻在第一次算出的值。
	test("还有 running 的 run 时必须继续轮询", () => {
		expect(keepWatchingRuns([{ status: "running" }, { status: "done" }])).toBe(true);
	});

	test("全是终态才允许停", () => {
		expect(keepWatchingRuns([{ status: "done" }, { status: "failed" }])).toBe(false);
		expect(keepWatchingRuns([])).toBe(false);
	});
});

describe("P5 第三处口径：排队成员的正文也不许说 running", () => {
	// 实测截图：标题改了「0 running, 2 排队」之后，两个排队成员下面仍各写一行
	// 「(running...)」—— 同一屏里自相矛盾。标题、图标、正文三处必须同一套判据。
	test("queued 成员的正文说「排队中」，不是 (running...)", () => {
		const out = paint({
			content: [],
			// messages 必须空：有输出就走 finalOutput 分支，根本走不到 pendingLabel
			details: details([run({ agent: "scout", exitCode: -1, queued: true, messages: [] })], { mode: "parallel" }),
		});
		expect(out).toContain("排队中");
		expect(out).not.toContain("(running...)");
	});

	test("真在跑的成员仍说 (running...)（不能为了排队把在跑的也改了）", () => {
		const out = paint({
			content: [],
			details: details([run({ agent: "scout", exitCode: -1, messages: [] })], { mode: "parallel" }),
		});
		expect(out).toContain("(running...)");
	});
});

describe("P4 的另一半：run 期间就要有轮询（不然到点「不停」也无意义）", () => {
	// 实测真机：派 `sleep 70`（timeoutMs 120s → idleWindow 30s），全程 footer
	// 显示「scout 思考中」，一次「卡 30s」都没出现。
	// 根因不是「轮询到点停了」（那是上半），而是**从来没启动** ——
	// `watchStatusForAWhile` 只在 `finalized = true` 之后调用，run 期间无人刷新。
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("watchStuck 之前就调 watchStatusForAWhile", () => {
		const watch = src.indexOf("watchStatusForAWhile(opts?.ui ?? null);");
		const stuck = src.indexOf("stuckWatch = watchStuck({");
		expect(watch).toBeGreaterThan(0);
		expect(stuck).toBeGreaterThan(0);
		expect(watch).toBeLessThan(stuck);
	});

	test("终态那次也要保留（跨进程续跑与到点消失靠它）", () => {
		expect((src.match(/watchStatusForAWhile\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
	});
});

describe("background 占位不许画成「排队」（回归）", () => {
	// 真机现场（2026-12-09 08:28）：派 5 个 background，界面 5 个全画
	// 「排队（等前面的让出并发槽）」，而 footer 说「4 运行中」—— 实际在跑。
	//
	// 根因：background 的 placeholders 被标了 `queued: true`，但后台批次的 `onUpdate`
	// 是 **undefined**（绑在已结束的 toolCallId 上，再调会抛错），所以那些占位
	// **永远不会被更新** —— `queued` 从头挂到尾。
	// `queued` 的语义是「并发池还没轮到」，background 的语义是「已派出、等推回」，
	// 两者被混成一个，比原来的「已派出」更糟：它让人以为任务没起来。
	test("background 占位即使带着 queued，也只能说「已派出」", () => {
		const out = paint({
			content: [],
			details: details([run({ agent: "scout", exitCode: -1, queued: true, messages: [] })], {
				mode: "parallel",
				background: true,
			}),
		});
		expect(out).toContain("已派出");
		expect(out).not.toContain("排队");
	});

	test("标题也不许说 queued（后台批次没有「排队」这个可观测状态）", () => {
		const out = paint({
			content: [],
			details: details([run({ exitCode: -1, queued: true, messages: [] })], {
				mode: "parallel",
				background: true,
			}),
		});
		expect(out).not.toContain("排队");
	});
});

describe("语言开关 —— 默认中文，可切繁體 / English", () => {
	const CJK = /[\u4e00-\u9fa5]/;
	/** 去掉颜色转义再算显示列宽：CJK 占 2 列。 */
	const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
	const cols = (s: string) => [...strip(s)].reduce((n, c) => n + (/[\u2E80-\uA4CF\uFF00-\uFF60\uFFE0-\uFFE6]/.test(c) ? 2 : 1), 0);
	const withLang = <T>(v: string | undefined, fn: () => T): T => {
		const old = process.env.PI_SUBAGENT_LANG;
		if (v === undefined) delete process.env.PI_SUBAGENT_LANG;
		else process.env.PI_SUBAGENT_LANG = v;
		try {
			return fn();
		} finally {
			if (old === undefined) delete process.env.PI_SUBAGENT_LANG;
			else process.env.PI_SUBAGENT_LANG = old;
		}
	};
	const T0 = new Date(2026, 9, 30, 13, 0, 0).getTime();
	const ok = [{ finishedAt: T0, elapsedMs: 60_000, exitCode: 0, messages: [] }] as any;
	const bad = [{ finishedAt: T0, elapsedMs: 60_000, exitCode: 1, messages: [], stopReason: "error" }] as any;
	const one = [{ agent: "reviewer", turns: 2, sessionId: "sa-1", lastEventTs: 1, updatedAt: 2, heardEvent: true }];
	const stuckOne = new Map([["sa-1", { stuck: true, idleMs: 300_000 }]]);

	// 三条断言都测**性质**（有没有汉字、会不会挤爆一行），不断言「期望英文串是什么」——
	// 后者是把新文案抄进测试，同义反复。简繁两条同时打死「EN 值抄成和 zh 一样」与
	// 「三元写反成 EN ? zh : en」两种变异。
	test("finishLine：EN 不含汉字，繁體真的换了字（不是与简体同串）", () => {
		withLang(undefined, () => expect(finishLine(bad)).toContain("失败"));
		withLang("zh-Hant", () => expect(finishLine(bad)).toContain("失敗"));
		withLang("en", () => expect(finishLine(ok)).not.toMatch(CJK));
	});

	test("非法取值一律落回简体（不做 locale 探测）", () => {
		for (const v of ["zh-CN", "zh_TW", "EN", "en-US", "", "  "]) {
			withLang(v, () => expect(finishLine(ok)).toContain("完成"));
		}
	});

	test("statusFocus：EN 不含汉字，且不比中文那行长出一截（footer 要和别的扩展抢一行）", () => {
		const zh = statusFocus(one, new Map(), (ms) => String(ms))!;
		const zhStuck = statusFocus(one, stuckOne, (ms) => String(ms))!;
		const en = withLang("en", () => statusFocus(one, new Map(), (ms) => String(ms)))!;
		const enStuck = withLang("en", () => statusFocus(one, stuckOne, (ms) => String(ms)))!;
		withLang("en", () => expect(en).not.toMatch(CJK));
		// 余量 8 列："thinking, turn 2" 比「思考中 2 轮」宽，但不许宽到把整行撑变形
		expect(cols(en)).toBeLessThanOrEqual(cols(zh) + 8);
		expect(cols(enStuck)).toBeLessThanOrEqual(cols(zhStuck) + 8);
	});
});
