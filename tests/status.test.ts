/**
 * `subagent_status` 展示层的回归保护。
 *
 * 起因：verifier 对抗验收时报出两个真问题 ——
 * ① 「范围」行的条件从 `status === "running"` 写成了 `stuck.stuck`，健康在跑的任务
 *    整行消失（回归，README 还承诺着）；
 * ② 排序分支在 `tests/` 里零覆盖，删掉那行不会有任何测试变红。
 *
 * 这里只测**纯函数**：不碰台账目录，不启动子进程。
 */
import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { footerParts } from "../extensions/subagent/index.ts";
import {
	STUCK_GLYPH,
	STATUS_GLYPH,
	agentColor,
	filterRunsForSession,
	renderRunHeadRow,
	renderStatusBlock,
	renderStatusHeader,
	shouldShowScope,
	sortRunsForDisplay,
	statusFocus,
} from "../extensions/subagent/render.ts";

const MIN = 60_000;
const now = 1_700_000_000_000;
const run = (o: Partial<{ sessionId: string; status: string; updatedAt: number }>) => ({
	sessionId: "a",
	status: "running",
	updatedAt: now,
	...o,
});

describe("sortRunsForDisplay：卡住 > 运行 > 已结束", () => {
	test("静默 80 分钟的任务（updatedAt 最旧）必须排第一", () => {
		const runs = [
			run({ sessionId: "done-new", status: "done", updatedAt: now }),
			run({ sessionId: "running", status: "running", updatedAt: now - MIN }),
			run({ sessionId: "stuck", status: "running", updatedAt: now - 80 * MIN }),
		];
		const order = sortRunsForDisplay(runs, new Set(["stuck"])).map((r) => r.sessionId);
		expect(order).toEqual(["stuck", "running", "done-new"]);
	});

	test("同组内按 updatedAt 倒序", () => {
		const runs = [
			run({ sessionId: "old", status: "done", updatedAt: now - 10 * MIN }),
			run({ sessionId: "new", status: "done", updatedAt: now }),
		];
		expect(sortRunsForDisplay(runs, new Set()).map((r) => r.sessionId)).toEqual(["new", "old"]);
	});

	test("不改入参（readRuns 的返回值到处在传）", () => {
		const runs = [run({ sessionId: "a", status: "done" }), run({ sessionId: "b", status: "running" })];
		const snapshot = runs.map((r) => r.sessionId);
		sortRunsForDisplay(runs, new Set(["b"]));
		expect(runs.map((r) => r.sessionId)).toEqual(snapshot);
	});
});

describe("shouldShowScope：健康在跑的任务也必须标", () => {
	test("running 且未声明 scope → 显示（verifier 报的回归点）", () => {
		expect(shouldShowScope("running", false)).toBe(true);
	});

	test("已结束且未声明 → 不显示（否则一次 status 重复二十遍恒定噪声）", () => {
		for (const s of ["done", "failed", "recovered"]) expect(shouldShowScope(s, false)).toBe(false);
	});

	test("声明过就永远显示，与服务状态无关", () => {
		for (const s of ["running", "done", "failed", "recovered"]) expect(shouldShowScope(s, true)).toBe(true);
	});
});

describe("renderRunHeadRow：一行装下「谁 · 多久 · 在干嘛」", () => {
	const base = {
		sessionId: "sa-abc",
		agent: "worker",
		status: "running",
		elapsed: "2m",
		tail: "bash · 7轮/12工具",
		stuck: false,
	};

	test("运行 / 卡住 / 完成 / 恢复 / 失败 各有字形，且都是 1 列宽", () => {
		// 双宽字符会把整列挤歪 —— emoji 人头实测 `👨‍💻` pi 算 2 列，但不支持 ZWJ 的终端
		// 会渲染成 4+ 列。错位的面板比没面板更糟。
		for (const [status, glyph] of Object.entries(STATUS_GLYPH)) {
			const row = renderRunHeadRow({ ...base, status });
			expect(row.startsWith(glyph)).toBe(true);
			expect(visibleWidth(glyph)).toBe(1);
		}
		expect(visibleWidth(STUCK_GLYPH)).toBe(1);
	});

	test("stuck 优先于 status（它是算出来的视图，不是台账状态）", () => {
		expect(renderRunHeadRow({ ...base, status: "running", stuck: true }).startsWith(STUCK_GLYPH)).toBe(true);
	});

	test("批内序号取自 boardSlot（同批两个 worker 靠它区分）", () => {
		expect(renderRunHeadRow({ ...base, boardSlot: "worker#3" }).startsWith("●3 ")).toBe(true);
	});

	test("没有黑板就没有序号概念，显示 `-`", () => {
		expect(renderRunHeadRow(base).startsWith("●- ")).toBe(true);
	});

	test("槽位取**末尾**的 `#n`，格式不合预期时退化成 `-`", () => {
		// 末尾语义是有意的：`a#1#2` 这种脏数据取最后一段，而不是整串丢弃
		expect(renderRunHeadRow({ ...base, boardSlot: "worker#1#2" }).startsWith("●2 ")).toBe(true);
		for (const bad of ["worker", "worker#", "worker#x"]) {
			expect(renderRunHeadRow({ ...base, boardSlot: bad }).startsWith("●- ")).toBe(true);
		}
	});

	test("未知状态给 `?`，不静默显示空白", () => {
		expect(renderRunHeadRow({ ...base, status: "blocked" }).startsWith("?")).toBe(true);
	});
});

describe("filterRunsForSession：新会话不该看到上个会话的历史", () => {
	const rec = (id: string, parent?: string) => ({ sessionId: id, parentSessionId: parent });

	test("默认只留本会话的", () => {
		const runs = [rec("mine", "s1"), rec("other", "s2"), rec("legacy")];
		expect(filterRunsForSession(runs, "s1", false).map((r) => r.sessionId)).toEqual(["mine"]);
	});

	test("老记录没有 parentSessionId → 被滤掉（免费的历史清理）", () => {
		expect(filterRunsForSession([rec("legacy")], "s1", false)).toEqual([]);
	});

	test("all: true 给全量（含老记录）", () => {
		const runs = [rec("mine", "s1"), rec("other", "s2"), rec("legacy")];
		expect(filterRunsForSession(runs, "s1", true).map((r) => r.sessionId)).toEqual(["mine", "other", "legacy"]);
	});

	test("拿不到会话 id 时全留 —— 宁可多显示，也不能把活全藏了", () => {
		// 非交互运行时没有 sessionManager。此时若返回空，用户会以为派活失败了。
		const runs = [rec("a", "s1"), rec("b")];
		expect(filterRunsForSession(runs, undefined, false).map((r) => r.sessionId)).toEqual(["a", "b"]);
	});

	test("不改入参", () => {
		const runs = [rec("a", "s1"), rec("b", "s2")];
		filterRunsForSession(runs, "s1", false);
		expect(runs.length).toBe(2);
	});
});

describe("renderStatusBlock：完整块（startsWith 断不住，得把整行钉死）", () => {
	const ctxOf = (stuck = new Map<string, { stuck: boolean; idleMs: number }>()) => ({
		now: 1_700_000_000_000,
		stuckOf: stuck,
		formatElapsed: (ms: number) => `${Math.round(ms / 60000)}m`,
		scopeList: (s?: string[]) => (s && s.length ? s : undefined),
	});
	const base = {
		sessionId: "sa-abc",
		agent: "worker",
		status: "running",
		elapsed: "2m",
		task: "改 auth",
		cwd: "/repo",
		turns: 7,
		toolCalls: 12,
		// 工具从 7 分钟前开始跑（`lastEventTs` 在 tool start 时刷新）
		lastEventTs: 1_700_000_000_000 - 7 * 60_000,
	};

	test("运行中：head / 任务 / 范围 / 续跑 —— 四行，逐字一致", () => {
		// 这条能打死「去掉 agent 名」的变异：startsWith("●- ") 两个实现都满足，
		// 但整行内容只对得上一个。
		expect(renderStatusBlock({ ...base, lastTool: "bash" }, ctxOf())).toBe(
			[
				"●- worker  2m  bash 7m · 7轮/12工具  sa-abc",
				"  任务: 改 auth",
				"  范围: 未声明（无限制）",
				'  续跑: subagent_continue({ sessionId: "sa-abc", cwd: "/repo", agent: "worker", task: "..." })',
			].join("\n"),
		);
	});

	test("后台完成：不挂续跑行（一批 8 条各带 60 字符命令是纯噪声）", () => {
		const out = renderStatusBlock({ ...base, status: "done", background: true }, ctxOf());
		expect(out).not.toContain("续跑");
		expect(out).toBe(["✓- worker  2m  7轮/12工具  sa-abc", "  任务: 改 auth"].join("\n"));
	});

	test("前台完成：保留续跑行（cwd 在别处没有第二次出现）", () => {
		const out = renderStatusBlock({ ...base, status: "done" }, ctxOf());
		expect(out).toContain("续跑");
	});

	test("卡住：字形换 ◐，尾部给 idle + 点名挂着的工具", () => {
		const stuck = new Map([["sa-abc", { stuck: true, idleMs: 6 * 60_000 }]]);
		const out = renderStatusBlock({ ...base, lastTool: "bash" }, ctxOf(stuck));
		expect(out.split("\n")[0]).toBe("◐- worker  2m  idle 6m · 卡在 bash · 7轮/12工具  sa-abc");
	});

	test("卡住但工具已不在跑（模型卡住）→ 不凭空点名工具", () => {
		const stuck = new Map([["sa-abc", { stuck: true, idleMs: 6 * 60_000 }]]);
		const out = renderStatusBlock({ ...base, lastTool: undefined }, ctxOf(stuck));
		expect(out.split("\n")[0]).toBe("◐- worker  2m  idle 6m · 7轮/12工具  sa-abc");
	});

	test("D3b 并行卡住：lastTool 已被 end(A) 清、B 挂着判卡 → 仍点名卡在 B", () => {
		const stuck = new Map([["sa-abc", { stuck: true, idleMs: 6 * 60_000 }]]);
		const out = renderStatusBlock({ ...base, lastTool: undefined, inflightTools: [{ name: "bash", startedAt: base.lastEventTs }] }, ctxOf(stuck));
		expect(out.split("\n")[0]).toBe("◐- worker  2m  idle 6m · 卡在 bash · 7轮/12工具  sa-abc");
	});

	test("失败：尾部给 stopReason 而不是工具名", () => {
		const out = renderStatusBlock({ ...base, status: "failed", stopReason: "timeout", lastTool: "bash" }, ctxOf());
		expect(out.split("\n")[0]).toBe("✗- worker  2m  timeout · 7轮  sa-abc");
	});

	test("D3b 并行：lastTool 已被 end(A) 清掉、B 还在跑 → 详情行仍印 B 与 B 的时长", () => {
		// lastEventTs 设成 1 秒前：时长若取它会印 1s，必须取 B 的起点（7 分钟前）
		const out = renderStatusBlock(
			{ ...base, lastTool: undefined, lastEventTs: base.lastEventTs + 7 * 60_000 - 1000, inflightTools: [{ name: "bash", startedAt: base.lastEventTs }] },
			ctxOf(),
		);
		expect(out.split("\n")[0]).toBe("●- worker  2m  bash 7m · 7轮/12工具  sa-abc");
	});

	test("任务预览压平换行并截 80 字", () => {
		const out = renderStatusBlock({ ...base, task: "a\nb\n" + "x".repeat(200) }, ctxOf());
		// 压平后是 `a b ` + 200 个 x = 204 字符，截前 80 → `a b ` 占 4，剩 76 个 x
		expect(out).toContain("  任务: a b " + "x".repeat(76) + "...");
		expect(out).not.toContain("\n\n");
	});
});

describe("renderStatusHeader：0 计数不显示、恢复/失败/卡住按需追加", () => {
	test("只有运行+完成", () => {
		expect(renderStatusHeader({ running: 2, done: 1, recovered: 0, failed: 0, cancelled: 0 }, 0)).toBe("子任务: 2 运行中 / 1 完成");
	});

	test("恢复 / 失败 / 卡住 按序追加", () => {
		expect(renderStatusHeader({ running: 1, done: 2, recovered: 3, failed: 4, cancelled: 2 }, 5)).toBe(
			"子任务: 1 运行中 / 2 完成 / 3 恢复 / 4 失败 / 2 已取消 / 5 卡住",
		);
	});
});

describe("statusFocus：footer 只装一条，得挑对", () => {
	const el = (ms: number) => `${Math.round(ms / 60000)}m`;
	/** 固定 now：工具已跑多久要能被断死，用真墙钟会让断言随秒数变。 */
	const NOW = 10_000_000;
	const r = (o: Partial<{ agent: string; lastTool: string; turns: number; sessionId: string; lastEventTs: number; heardEvent: boolean }>) => ({
		agent: "worker",
		lastTool: "bash",
		turns: 7,
		sessionId: "s1",
		lastEventTs: NOW - 5 * 60_000,
		updatedAt: 1000,
		...o,
	});

	test("没有运行中的任务 → 不占位（footer 该干净就干净）", () => {
		expect(statusFocus([], new Map(), el, 16, NOW)).toBeUndefined();
	});

	/** 剥掉 ANSI 再比对文案 —— 颜色是身份通道，不该让文案断言变脆。 */
	const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

	test("卡住的优先 —— 那是唯一需要人动手的状态", () => {
		const stuck = new Map([["s-old", { stuck: true, idleMs: 6 * 60_000 }]]);
		const out = statusFocus(
			[r({ sessionId: "s-new", lastEventTs: 9999 }), r({ agent: "verifier", sessionId: "s-old", lastEventTs: 1 })],
			stuck,
			el,
			16,
			NOW,
		);
		expect(plain(out!)).toBe("◐ verifier 卡 6m");
	});

	test("字形带角色的颜色，且结尾重置（不渗给同行的其它扩展）", () => {
		const out = statusFocus([r({ agent: "verifier" })], new Map(), el, 16, NOW)!;
		expect(out).toContain(`\x1b[38;5;${agentColor("verifier")}m●`);
		// 每个带色的段都必须自己收尾
		expect(out.split("\x1b[0m").length - 1).toBe(1);
	});

	test("同一角色永远同一颜色；不同角色要能分开", () => {
		expect(agentColor("verifier")).toBe(agentColor("verifier"));
		expect(agentColor("worker")).toBe(agentColor("worker"));
		// 8 个常见角色里至少要有 5 种不同颜色（碰撞可以，全撞就不行）
		const names = ["worker", "verifier", "reviewer", "scout", "planner", "lead", "designer", "architect"];
		expect(new Set(names.map(agentColor)).size).toBeGreaterThanOrEqual(5);
	});

	test("可见宽度不受 ANSI 影响（footer 靠它算截断）", () => {
		const out = statusFocus([r({ agent: "worker" })], new Map(), el, 16, NOW)!;
		// 剥掉转义序列后，宽度必须等于 strip 后的字符串宽度
		expect(visibleWidth(out)).toBe(visibleWidth(plain(out)));
	});

	test("没有卡住 → 取最近有活动的那条，带上工具名和它已经跑了多久", () => {
		const out = statusFocus(
			[
				r({ sessionId: "s-old", lastEventTs: NOW - 3_600_000 }),
				r({ agent: "scout", lastTool: "read", sessionId: "s-new", lastEventTs: NOW - 300_000 }),
			],
			new Map(),
			el,
			16,
			NOW,
		);
		// 只印时长不印轮次：挂住的 bash 与正常长构建在轮次上完全一样，「这个数字不该这么大」
		// 是唯一一眼可辨的信号（2026-11-12 实测：bash 挂了 80 分钟，footer 一直是「bash 18轮」）。
		expect(plain(out!)).toBe("● scout read 5m");
	});

	test("D3b 并行：end(A) 已清 lastTool、B 还在跑 → 仍印 B 的名字与 B 自己的时长", () => {
		// lastEventTs 是 100ms 前（end(A) 刚刷过）：时长若取它会印 0s —— 必须来自 B 自己的起点
		const out = statusFocus(
			[{ ...r({ lastTool: undefined, turns: 3, lastEventTs: NOW - 100 }), inflightTools: [{ name: "bash", startedAt: NOW - 5 * 60_000 }] }],
			new Map(),
			el,
			16,
			NOW,
		);
		expect(plain(out!)).toBe("● worker bash 5m");
	});

	test("冷启动（还没跑过工具）→ 说「启动中」，不报 0 轮", () => {
		expect(plain(statusFocus([r({ lastTool: undefined, turns: 0 })], new Map(), el, 16, NOW)!)).toBe("● worker 启动中");
	});

	test("跑过工具、正等模型出下一轮 → 说「思考中」，不能说「启动中」", () => {
		// lastTool 在 tool_execution_end 就清掉，焦点又总落在刚结束工具的那条 ——
		// 以前这里全程显示「启动中」，20 分钟的活看起来像一直没起来
		expect(plain(statusFocus([r({ lastTool: undefined, turns: 3 })], new Map(), el, 16, NOW)!)).toBe("● worker 思考中 3 轮");
	});

	test("首轮还没跑工具，但子进程已经吐过事件 → 也算思考中（启动窗口只有 spawn 那几秒）", () => {
		// turns 在 assistant message_end 才 ++，首轮 thinking 几十秒里一直是 0。
		// 不靠 heardEvent 分，这一段又会谎报「启动中」。
		expect(plain(statusFocus([r({ lastTool: undefined, turns: 0, heardEvent: true })], new Map(), el, 16, NOW)!)).toBe("● worker 思考中");
	});

	test("没收到过任何事件 → 仍是启动中；时刻差不能当判据（续跑时它必然不为 0）", () => {
		// lastEventTs 必须写本次时刻（否则存活闸把活进程当死的），startedAt 又继承旧值，
		// 两者必然不等 —— 拿它们的差推「有没有事件」就恒真。
		expect(plain(statusFocus([r({ lastTool: undefined, turns: 0, lastEventTs: 9e9 })], new Map(), el, 16, NOW)!)).toBe("● worker 启动中");
	});

	test("长 agent 名按显示宽度截断（42 字符的 lead 名会把 footer 挤爆）", () => {
		const out = statusFocus([r({ agent: "example-extremely-long-agent-name-lead" })], new Map(), el, 16, NOW)!;
		const name = plain(out).split(" ")[1]!;
		expect(visibleWidth(name)).toBeLessThanOrEqual(16);
		expect(out).toContain("…");
	});
});

describe("footer 的三语（漏翻一句就得红）", () => {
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
	// stuck: 3 会走进「括号补一句」那条分支 —— 两个分支都要覆盖
	const counts = { running: 2, stuck: 3, done: 1, recovered: 1, failed: 1, cancelled: 2 };

	test("EN：整行一个汉字都没有（默认中文路径反例另行断言）", () => {
		const out = withLang("en", () => footerParts(counts, "● worker thinking"))!;
		expect(out.join(" · ")).not.toMatch(/[\u4e00-\u9fa5]/);
	});

	test("默认中文：同一组计数出中文，且五段都在", () => {
		const out = footerParts(counts, "● worker 思考中");
		expect(out.join(" · ")).toContain("运行中");
		expect(out.join(" · ")).toContain("完成");
		expect(out.join(" · ")).toContain("续跑");
		expect(out.join(" · ")).toContain("失败");
		expect(out.join(" · ")).toContain("已取消");
		expect(out.length).toBe(6);
	});

	test("繁體：不落回简体（「執行中」而非「运行中」）", () => {
		const out = withLang("zh-Hant", () => footerParts(counts))!;
		expect(out.join(" · ")).toContain("執行中");
		expect(out.join(" · ")).toContain("已取消");
	});
});
