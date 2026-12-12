/**
 * 状态栏的卡死判据必须与告警同源。
 *
 * 实测（2026-12-08 19:0x）：footer 显示「scout 卡 59s」，台账 `stuckAt=None`、
 * 告警一次没响 —— **界面说卡、告警不响**。根因是 `refreshStatusLineInner`
 * 优先读台账（`onDisk.get(id) ?? liveRuns.get(id)`），而台账是节流写的：
 * `lastTool` 会落后于内存。内存里工具还在跑（`toolBusy=true`，不判卡，告警不响是对的），
 * 台账里 `lastTool` 已被清掉（`stuckInfo` 算出卡，footer 误报）。
 *
 * 假警报比不显示更坏 —— 它会让人以为告警机制坏了。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { mergeRunView } from "../extensions/subagent/runs.ts";
import { stuckInfo } from "../extensions/subagent/stuck.ts";

const rec = (over: any = {}) => ({
	status: "running",
	agent: "scout",
	startedAt: Date.now() - 60_000,
	updatedAt: Date.now() - 60_000,
	lastEventTs: Date.now() - 60_000,
	lastTool: undefined as string | undefined,
	turns: 3,
	toolCalls: 3,
	idleWindowMs: 22_500,
	timeoutMs: 90_000,
	...over,
});

describe("mergeRunView：同进程的 run 以内存为准（台账是节流的）", () => {
	test("盘上丢了 lastTool、内存还在跑 → 合并不许判成卡", () => {
		const onDisk = rec({ lastTool: undefined, lastEventTs: Date.now() - 60_000 });
		const live = rec({ lastTool: "bash", lastEventTs: Date.now() - 2_000 });
		const merged = mergeRunView(onDisk as any, live as any)!;
		// 内存说工具刚动过 → 工具在跑、没超预算 → 不是卡
		expect(stuckInfo(merged as any).stuck).toBe(false);
	});

	test("status 仍以盘上为准（别的进程续跑会改它）", () => {
		const onDisk = rec({ status: "done" });
		const live = rec({ status: "running" });
		expect(mergeRunView(onDisk as any, live as any)!.status).toBe("done");
	});

	test("D3b：inflightTools 以内存为准（只在内存 → 读盘侧看不到，D4 sawStream 踩过这个坑）", () => {
		const onDisk = rec({ inflightTools: undefined });
		const live = rec({ inflightTools: [{ id: "x", name: "bash", startedAt: 1 }] });
		expect(mergeRunView(onDisk as any, live as any)!.inflightTools).toEqual([{ id: "x", name: "bash", startedAt: 1 }]);
	});

	test("只有一边有时直接用那一边", () => {
		const live = rec({ status: "running" });
		expect(mergeRunView(undefined, live as any)).toBe(live);
		const disk = rec({ status: "done" });
		expect(mergeRunView(disk as any, undefined)).toBe(disk);
		expect(mergeRunView(undefined, undefined)).toBeUndefined();
	});

	test("两边都没有 lastTool、且静默超窗口 → 该判卡（不能为了修误报把真卡死也灭了）", () => {
		const merged = mergeRunView(
			rec({ lastTool: undefined, lastEventTs: Date.now() - 60_000 }) as any,
			rec({ lastTool: undefined, lastEventTs: Date.now() - 60_000 }) as any,
		)!;
		expect(stuckInfo(merged as any).stuck).toBe(true);
	});
});

describe("接线：footer 必须真的用它（纯函数对了但没接 = 白改）", () => {
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("refreshStatusLineInner 调 mergeRunView", () => {
		const at = src.indexOf("function refreshStatusLineInner");
		const body = src.slice(at, src.indexOf("\n}", at));
		expect(body).toContain("mergeRunView(onDisk.get(id), liveRuns.get(id))");
	});

	test("不许退回「优先读盘」那句（M248 的形态）", () => {
		expect(src).not.toContain("onDisk.get(id) ?? liveRuns.get(id)");
	});
});

describe("静默期也要把 lastTool 写出去（不然 footer 没东西可计时）", () => {
	// 探针实测（2026-12-08 12:56）：派 `sleep 12`，`tool_execution_start` 收到了
	// （toolName=bash），但之后 8 秒 `liveRuns` 里 `lastTool` 一直是空 ——
	// 因为 `syncRun` 有 2 秒写盘节流，而工具执行期间**一个事件都不发**，
	// 没有任何东西去触发下一次写入。footer 于是只能显示「思考中」。
	// 这与 2026-11-12「挂 82 分钟看不见」同源。
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("touch 支持 force 并把它传给 syncRun", () => {
		expect(src).toContain("const touch = (force = false) => {");
		expect(src).toContain("syncRun(undefined, force);");
	});

	test("tool_execution_start / end 都 force（起止那一刻界面必须立刻变）", () => {
		const at = src.indexOf('case "tool_execution_start"');
		const end = src.indexOf('case "tool_execution_end"');
		const afterEnd = src.indexOf("\n\t\t\t\t}", end);
		const startBlock = src.slice(at, end);
		const endBlock = src.slice(end, afterEnd > 0 ? afterEnd : end + 900);
		expect(startBlock).toContain("touch(true)");
		expect(endBlock).toContain("touch(true)");
	});
});

describe("D3b 接线：inflightTools 只给显示用，但必须真的登记、移除、终态清空", () => {
	// 纯函数全对、调用点被摘掉 = 白改（M15 的老教训）
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");
	const at = src.indexOf('case "tool_execution_start"');
	const end = src.indexOf('case "tool_execution_end"');
	const afterEnd = src.indexOf("\n\t\t\t\t}", end);
	const startBlock = src.slice(at, end);
	const endBlock = src.slice(end, afterEnd > 0 ? afterEnd : end + 1500);

	// 守卫 / 按 id 删 / 归零整清都在纯函数里（tests/inflight.test.ts 事件回放）；这里只钉「调用 + 赋值回去」。
	// 旧写法把守卫留在调用点，`if (false)` / `void addInflight(` 全量 1000 pass 照活（事后审查实测）。
	test("start 交给 inflightOnStart 并赋值回去", () => {
		expect(startBlock).toContain("currentResult.inflightTools = inflightOnStart(currentResult.inflightTools, event, Date.now());");
	});

	test("end 交给 inflightOnEnd，且传 bump 之后的计数（顺序反了归零整清永远慢一拍）", () => {
		expect(endBlock).toContain("currentResult.inflightTools = inflightOnEnd(currentResult.inflightTools, event, currentResult.inflightCount);");
		expect(endBlock.indexOf("bumpInflight(currentResult.inflightCount, -1)")).toBeGreaterThan(-1);
		expect(endBlock.indexOf("bumpInflight(currentResult.inflightCount, -1)")).toBeLessThan(endBlock.indexOf("inflightOnEnd("));
	});

	test("footer 调用处把整条 running 记录传进去（M258t 只守 render 内部，守不住这里）", () => {
		const at = src.indexOf("function refreshStatusLineInner");
		const body = src.slice(at, src.indexOf("\n}", at));
		// 形参形状随 footerParts 抽函数变过，语义不变：整条 running 记录 + stuckOf 一起传下去
		expect(body).toContain("statusFocus(runningRuns, stuckOf, formatElapsed)");
	});

	test("卡死 feed 摘要与通知点名用显示层同一个取值（并行时 lastTool 已空）", () => {
		expect(src).toContain("const hangingTool = runningToolOf(currentResult)?.name;");
		expect(src).toContain("stuckTool: hangingTool,");
		expect(src).toContain("${hangingTool ? ` · 卡在 ${hangingTool}` : \"\"}");
	});

	test("shutdown 终态也清（rec 是最后一份 running 快照，不经 syncRun 的 final 分支）", () => {
		expect(src).toContain('stopReason: "shutdown",\n\t\t\t\tinflightTools: undefined,');
	});

	test("终态不残留「还在跑」的工具", () => {
		expect(src).toContain("inflightTools: final ? undefined : currentResult.inflightTools,");
	});

	test("判卡的 state 不许读它（截到 onError：toolCeilingMs 也在范围内）", () => {
		const s = src.indexOf("stuckWatch = watchStuck({");
		const e = src.indexOf("onError:", s);
		expect(s).toBeGreaterThan(0);
		expect(e).toBeGreaterThan(s);
		expect(src.slice(s, e)).not.toContain("inflightTools");
	});

	test("白名单：index.ts 里提到它的每一行都是写入点或注释，没有判据读取", () => {
		const bad = src
			.split("\n")
			.filter((l) => l.includes("inflightTools") && !/^\s*(\/\/|\*)/.test(l))
			.filter(
				(l) =>
					!l.includes("= inflightOnStart(") &&
					!l.includes("= inflightOnEnd(") &&
					!l.includes("inflightTools: final ? undefined : currentResult.inflightTools,") &&
					!l.includes("inflightTools: undefined,"),
			);
		expect(bad).toEqual([]);
	});

	test("白名单：其余模块一个字都不许提它；runs.ts 的两个判据函数也不许读", () => {
		const dir = join(import.meta.dir, "..", "extensions/subagent");
		const allowed = ["result.ts", "runs.ts", "render.ts", "index.ts"];
		const offenders = readdirSync(dir)
			.filter((n) => n.endsWith(".ts") && !allowed.includes(n))
			.filter((n) => readFileSync(join(dir, n), "utf8").includes("inflightTools"));
		expect(offenders).toEqual([]);
		const runs = readFileSync(join(dir, "runs.ts"), "utf8");
		for (const fn of ["function releaseBoundMs(", "function activeScopes("]) {
			const at = runs.indexOf(fn);
			expect(`${fn} ${at > -1}`).toBe(`${fn} true`);
			expect(runs.slice(at, runs.indexOf("\n}\n", at))).not.toContain("inflightTools");
		}
	});
});
