/**
 * `stuck.ts` 的行为契约：判据、监视器、告警文案。
 *
 * 挡的是「写了判据但永远不触发」和「触发了但全是误报」两种失效：
 *  - 窗口没用 `timeoutMs/4` 收缩 → 30 秒超时的任务到死都不会显示 stuck
 *  - 忽略 `lastTool` → 跑十分钟构建的任务被标成卡死，字段彻底失去可信度
 *  - 老台账缺 `idleWindowMs` 却照样判 → 拿一个默认值去猜，凭空的结论
 */
import { describe, expect, test } from "bun:test";

const { stuckInfo, isStuckNow, stuckPollMs, watchStuck, stuckNoticeText } = await import(
	"../extensions/subagent/stuck.ts"
);
const { idleWindowMs } = await import("../extensions/subagent/result.ts");

/**
 * 卡死检测（升级方案 §2.3）。
 *
 * 这里挡的是「写了判据但永远不触发」和「触发了但全是误报」两种失效：
 *  - 窗口没用 `timeoutMs/4` 收缩 → 30 秒超时的任务到死都不会显示 stuck
 *  - 忽略 `lastTool` → 跑十分钟构建的任务被标成卡死，字段彻底失去可信度
 *  - 老台账缺 `idleWindowMs` 却照样判 → 拿一个默认值去猜，凭空的结论
 */
describe("stuckInfo — 卡死判定", () => {
	const mk = (over: Record<string, unknown> = {}) =>
		({
			sessionId: "sa-x",
			agent: "worker",
			task: "t",
			cwd: "/tmp",
			status: "running" as const,
			turns: 3,
			toolCalls: 2,
			startedAt: 1_000,
			updatedAt: 1_000,
			attempts: 1,
			failures: 0,
			lastEventTs: 1_000,
			idleWindowMs: 60_000,
			...over,
		}) as never;

	test("静默超过窗口 → stuck，并报出已 idle 多久", async () => {
		
		const s = stuckInfo(mk(), 1_000 + 61_000);
		expect(s.stuck).toBe(true);
		expect(s.idleMs).toBe(61_000);
	});

	test("窗口内不算卡住（还在等它出结论）", async () => {
		
		expect(stuckInfo(mk(), 1_000 + 59_000).stuck).toBe(false);
	});

	test("有工具在跑 → 不算卡住（长构建本来就不发事件）", async () => {
		
		expect(stuckInfo(mk({ lastTool: "bash" }), 1_000 + 10 * 60_000).stuck).toBe(false);
	});

	test("工具跑超声明预算 → 算卡住（lastTool 不能永真）", async () => {
		// 现场：`python3 xxx.py --help | head -20` 挂在 poll() 48 分钟，lastTool 一直是 bash，
		// 状态栏全程绿点（长时间只刷新 updatedAt，从来没人报）。
		const r = mk({ lastTool: "bash", timeoutMs: 20 * 60_000 });
		expect(stuckInfo(r, 1_000 + 20 * 60_000 - 1).stuck).toBe(false); // 预算内：还在跑
		expect(stuckInfo(r, 1_000 + 21 * 60_000).stuck).toBe(true); // 超预算：不再算在跑
	});

	test("老台账没有 timeoutMs → 退回旧行为，不凭猜测报卡死", async () => {
		expect(stuckInfo(mk({ lastTool: "bash" }), 1_000 + 120 * 60_000).stuck).toBe(false);
	});

	test("已终态的任务永不 stuck（idle 时长照报）", async () => {
		
		const s = stuckInfo(mk({ status: "done" }), 1_000 + 10 * 60_000);
		expect(s.stuck).toBe(false);
		expect(s.idleMs).toBe(10 * 60_000);
	});

	test("老台账没有 idleWindowMs → 不判（不拿默认值猜）", async () => {
		
		expect(stuckInfo(mk({ idleWindowMs: undefined }), 1_000 + 10 * 60_000).stuck).toBe(false);
	});

	test("没有 lastEventTs 时退回 updatedAt（升级前的记录）", async () => {
		
		const s = stuckInfo(mk({ lastEventTs: undefined }), 1_000 + 61_000);
		expect(s.stuck).toBe(true);
		expect(s.idleMs).toBe(61_000);
	});
});

describe("idleWindowMs — 超时续命与卡死检测共用同一个窗口", () => {
	test("长超时用基准窗口（20 分钟超时 → 5 分钟）", async () => {
		
		expect(idleWindowMs(20 * 60_000, 5 * 60_000)).toBe(5 * 60_000);
	});

	test("短超时按 timeoutMs/4 收缩（30 秒 → 7.5 秒，不会到死都不触发）", async () => {
		
		expect(idleWindowMs(30_000, 5 * 60_000)).toBe(7_500);
	});
});

describe("stuckInfo — 写盘节流地板", () => {
	test("窗口比写盘间隔还短时按 2×间隔判（不拿写盘延迟当卡死）", async () => {
		const { RUN_WRITE_INTERVAL_MS } = await import("../extensions/subagent/runs.ts");
		// timeoutMs=8s → 窗口 2s == 写盘间隔。盘上的 lastEventTs 可以落后一整个间隔，
		// 事件明明在来，读出 stuck 就是纯误报。
		const mk = (idleMs: number) =>
			({
				sessionId: "s", agent: "w", task: "t", cwd: "/tmp", status: "running",
				turns: 1, toolCalls: 0, startedAt: 0, updatedAt: 0, attempts: 1, failures: 0,
				idleWindowMs: 2_000, lastEventTs: 10_000_000 - idleMs,
			}) as never;
		expect(stuckInfo(mk(RUN_WRITE_INTERVAL_MS * 2 - 500), 10_000_000).stuck).toBe(false);
		expect(stuckInfo(mk(RUN_WRITE_INTERVAL_MS * 2 + 500), 10_000_000).stuck).toBe(true);
	});
});

describe("watchStuck — 派活期间的监视器", () => {
	// 用「回调 resolve 一个 promise」代替墙钟等待：CI 上事件循环被饿住时，
	// `await wait(60)` 可能连一次 tick 都没跑到，断言会假红。
	const firstStuck = () =>
		new Promise<{ stop: () => void; bang: Promise<void>; count: () => number }>((resolve) => {
			let calls = 0;
			let bang!: () => void;
			const fired = new Promise<void>((r) => {
				bang = () => {
					calls++;
					r();
				};
			});
			const w = watchStuck({ windowMs: 1, pollMs: 10, state: () => ({ lastEventTs: 0 }), onStuck: bang });
			resolve({ stop: w.stop, bang: fired, count: () => calls });
		});

	test("首次卡死只回调一次（不刷屏）", async () => {
		const w = await firstStuck();
		await w.bang; // 第一次告警到了
		await new Promise((r) => setTimeout(r, 50)); // 再给几轮 tick
		w.stop();
		expect(w.count()).toBe(1);
	});

	test("有工具在跑 → 不回调（长构建不是卡死）", async () => {
		let calls = 0;
		const w = watchStuck({
			windowMs: 1,
			pollMs: 10,
			state: () => ({ lastTool: "bash", lastEventTs: 0 }),
			onStuck: () => {
				calls++;
			},
		});
		await new Promise((r) => setTimeout(r, 80));
		w.stop();
		expect(calls).toBe(0);
	});

	test("stop() 之后不再回调（子进程退了这个定时器必须死）", async () => {
		let calls = 0;
		const w = watchStuck({
			windowMs: 1,
			pollMs: 10,
			state: () => ({ lastEventTs: 0 }),
			onStuck: () => {
				calls++;
			},
		});
		w.stop();
		await new Promise((r) => setTimeout(r, 50));
		expect(calls).toBe(0);
	});

	test("判定间隔随窗口缩放，夹在 1s–15s", () => {
		expect(stuckPollMs(300_000)).toBe(15_000);
		expect(stuckPollMs(20_000)).toBe(5_000);
		expect(stuckPollMs(1_000)).toBe(1_000);
	});
});

describe("toolInProgress — 「在跑」的唯一判据（卡死与续命共用）", () => {
	test("没工具 → 不算在跑", async () => {
		const { toolInProgress } = await import("../extensions/subagent/result.ts");
		expect(toolInProgress(false, 0, 60_000)).toBe(false);
	});

	test("工具在预算内 → 算在跑；超预算 → 不算（一个工具花光整轮预算）", async () => {
		const { toolInProgress } = await import("../extensions/subagent/result.ts");
		expect(toolInProgress(true, 59_000, 60_000)).toBe(true);
		expect(toolInProgress(true, 60_000, 60_000)).toBe(false);
	});

	test("没有预算可依（老台账）→ 退回旧行为，一直算在跑", async () => {
		const { toolInProgress } = await import("../extensions/subagent/result.ts");
		expect(toolInProgress(true, 8 * 60 * 60_000, undefined)).toBe(true);
	});

	test("撞顶那一刻两处不打架：超预算时卡死=true 且续命=grace（不能一边报卡一边续命）", async () => {
		// result.ts:213 明文把「一边判还在干活、一边判卡住」列为禁止项 —— 这正是
		// 两个判据各算一份 `busy` 会撞出的矛盾。这里把两边都用同一输入跑一遍。
		const { toolInProgress, decideTimeoutAction } = await import("../extensions/subagent/result.ts");
		const idle = 21 * 60_000;
		const ceiling = 20 * 60_000;
		expect(
			isStuckNow(
				{ status: "running", lastTool: "bash", lastEventTs: 0, idleWindowMs: 5 * 60_000, hasProgress: true, toolCeilingMs: ceiling },
				idle,
			).stuck,
		).toBe(true);
		expect(
			decideTimeoutAction({ busy: toolInProgress(true, idle, ceiling), idleMs: idle, extensions: 0, maxExtensions: 3, idleJudge: 5 * 60_000 }),
		).toBe("grace");
	});
});

describe("watchStuck — 工具跑超上限也要报", () => {
	test("lastTool 非空但超过 toolCeilingMs → 回调（否则卡在工具里永远没人报）", async () => {
		let calls = 0;
		const w = watchStuck({
			windowMs: 1,
			pollMs: 10,
			// 工具从 0 开始跑，现在已过 5 分钟，上限 1 分钟
			state: () => ({ lastTool: "bash", lastEventTs: 0, hasProgress: true, toolCeilingMs: 60_000 }),
			onStuck: () => {
				calls++;
			},
		});
		await new Promise((r) => setTimeout(r, 80));
		w.stop();
		expect(calls).toBe(1);
	});

	test("工具还没到上限 → 不回调（真长构建不误报）", async () => {
		let calls = 0;
		const w = watchStuck({
			windowMs: 1,
			pollMs: 10,
			state: () => ({ lastTool: "bash", lastEventTs: Date.now(), hasProgress: true, toolCeilingMs: 3_600_000 }),
			onStuck: () => {
				calls++;
			},
		});
		await new Promise((r) => setTimeout(r, 80));
		w.stop();
		expect(calls).toBe(0);
	});
});

describe("stuckNoticeText — 投递延迟要看得出来", () => {
	test("带检出时刻：steer 也要等当前 tool call 跑完，数字是检出那一刻的快照", () => {
		const at = new Date(2026, 10, 4, 16, 22, 51).getTime();
		const t = stuckNoticeText(
			{
				agent: "gstack-qa-lead",
				sessionId: "sa-x",
				cwd: "/tmp",
				idleMs: 5 * 60_000,
				turns: 15,
				toolCalls: 27,
				detectedAt: at,
			},
			(ms) => `${Math.round(ms / 60_000)}m`,
		);
		expect(t).toContain("16:22:51 检出");
	});

	test("没有 detectedAt 时不印括号（不伪造时刻）", () => {
		const t = stuckNoticeText(
			{ agent: "a", sessionId: "s", cwd: "/tmp", idleMs: 60_000, turns: 1, toolCalls: 1 },
			(ms) => `${ms}ms`,
		);
		expect(t).not.toContain("检出）");
	});
});

describe("stuckNoticeText — 告警正文", () => {
	test("说清 idle 多久、没杀它、怎么续跑，并给出 sessionId", () => {
		const t = stuckNoticeText(
			{
				agent: "worker",
				sessionId: "sa-1",
				cwd: "/repo",
				idleMs: 360_000,
				turns: 4,
				toolCalls: 3,
				lastToolDone: "bash",
			},
			(ms) => `${Math.round(ms / 60000)}m`,
		);
		expect(t).toContain("worker");
		expect(t).toContain("6m");
		expect(t).toContain("没有杀它");
		expect(t).toContain("subagent_continue");
		expect(t).toContain("sessionId=sa-1");
	});

	test("卡在工具里时点名那个工具，而不是最后跑完的（会指向上一件事）", () => {
		const t = stuckNoticeText(
			{ agent: "verifier", sessionId: "s", cwd: "/r", idleMs: 300_000, turns: 2, toolCalls: 3, stuckTool: "bash", lastToolDone: "read" },
			(ms) => `${Math.round(ms / 60_000)}m`,
		);
		expect(t).toContain("卡在 bash 里");
		expect(t).not.toContain("最后一个工具");
		// 工具还挂着时 `subagent_continue` 必被双写者闸拒（`releaseBoundMs` 见 lastTool
		// 就保护到孤儿上限）—— 推荐一个必被拒的动作比不推荐更差。
		expect(t).not.toContain("接着用它就 subagent_continue");
		expect(t).toContain("双写者闸拒");
	});
});

describe("hasProgress — 冷启动不算卡死", () => {
	const mk = (over: Record<string, unknown> = {}) =>
		({
			sessionId: "s", agent: "w", task: "t", cwd: "/tmp", status: "running",
			turns: 0, toolCalls: 0, startedAt: 0, updatedAt: 0, attempts: 1, failures: 0,
			idleWindowMs: 60_000, lastEventTs: 0,
			...over,
		}) as never;

	test("0 轮 0 工具：静默再久也不判（这是启动慢，不是卡死）", async () => {
		const { stuckInfo } = await import("../extensions/subagent/stuck.ts");
		expect(stuckInfo(mk(), 10 * 60_000).stuck).toBe(false);
	});

	test("跑过一轮之后静默超窗 → 判卡住", async () => {
		const { stuckInfo } = await import("../extensions/subagent/stuck.ts");
		expect(stuckInfo(mk({ turns: 1 }), 61_000).stuck).toBe(true);
		// 只有工具调用没有完整轮次也算「开始了」
		expect(stuckInfo(mk({ toolCalls: 1 }), 61_000).stuck).toBe(true);
	});
});

describe("watchStuck — 回调抛错不能把进程带走", () => {
	test("onStuck 抛错 → 不冒泡（它在 setInterval 回调里，抛出即未捕获异常）", async () => {
		const seen: unknown[] = [];
		const w = watchStuck({
			state: () => ({ lastTool: undefined, lastEventTs: Date.now() - 10 * 60_000, hasProgress: true }),
			windowMs: 60_000,
			pollMs: 10,
			onStuck: () => {
				throw new Error("boom：回调里任何一环挂掉");
			},
			onError: (err) => seen.push(err),
		});
		await new Promise((r) => setTimeout(r, 60));
		w.stop(); // 不停的话它会一直重试（fired 只有成功才置位，这是有意的）
		// **允许重试**：`fired` 改成成功后置位，就是为了让「写盘失败」不至于把
		// 整条告警链（appendFeed / notifyStuck）永久掐死。刷屏由 errlog 的折叠窗口挡。
		expect(seen.length).toBeGreaterThanOrEqual(1);
		expect(String(seen[0])).toContain("boom");
	});

	test("onError 也没传 → 照样不崩（吞掉）", async () => {
		const w = watchStuck({
			state: () => ({ lastTool: undefined, lastEventTs: Date.now() - 10 * 60_000, hasProgress: true }),
			windowMs: 60_000,
			pollMs: 10,
			onStuck: () => {
				throw new Error("没人接");
			},
		});
		await new Promise((r) => setTimeout(r, 50));
		w.stop();
		// 走到这里就说明没炸
		expect(true).toBe(true);
	});
});

/**
 * D4：`sawStream` 参与 `hasProgress`。
 *
 * 原门控只认 turns / toolCalls —— 首轮收到过事件、但一轮没完成、也没调工具时永不判卡死，
 * 要等超时才被杀（默认 25 分钟），期间状态栏一直「思考中」。
 *
 * **为什么不用 `heardEvent`**：它在 `touch()` 里无条件置位，而 `touch()` 由 `message_start`
 * 调用 —— 非流式网关下 `message_start` 之后可能整段静默，会把长推理误报成卡死。
 * `message_update` 只在 assistant 真的流式产出时触发，语义是「已经开始产出」。
 */
describe("hasProgress — sawStream 也算开始产出（D4）", () => {
	const mk = (over: Record<string, unknown> = {}) =>
		({
			sessionId: "s", agent: "w", task: "t", cwd: "/tmp", status: "running",
			turns: 0, toolCalls: 0, startedAt: 0, updatedAt: 0, attempts: 1, failures: 0,
			idleWindowMs: 60_000, lastEventTs: 0,
			...over,
		}) as never;

	test("0 轮 0 工具但流式输出过 → 静默超窗判卡住", async () => {
		const { stuckInfo } = await import("../extensions/subagent/stuck.ts");
		expect(stuckInfo(mk({ sawStream: true, lastEventTs: 1_000 }), 1_000 + 61_000).stuck).toBe(true);
	});

	test("回归：sawStream 缺省（真冷启动）→ 仍不判", async () => {
		const { stuckInfo } = await import("../extensions/subagent/stuck.ts");
		expect(stuckInfo(mk(), 10 * 60_000).stuck).toBe(false);
	});

	test("回归：sawStream=false 显式写入 → 也不判", async () => {
		const { stuckInfo } = await import("../extensions/subagent/stuck.ts");
		expect(stuckInfo(mk({ sawStream: false }), 10 * 60_000).stuck).toBe(false);
	});

	test("sawStream 不能绕过「有工具在跑」的豁免", async () => {
		const { stuckInfo } = await import("../extensions/subagent/stuck.ts");
		// 工具在预算内 → 不判卡（sawStream 不该覆盖这条）
		const r = mk({ sawStream: true, lastTool: "bash", timeoutMs: 20 * 60_000, lastEventTs: 0 });
		expect(stuckInfo(r, 5 * 60_000).stuck).toBe(false);
	});
});

/**
 * D3a：`inflightCount` 才是「此刻有没有工具在跑」的正确信号。
 *
 * 并行工具下事件序是 `start(A) start(B) end(A) end(B)`（宿主契约
 * `extensions.md:792-796`），`end(A)` 会把 `lastTool` 无条件清空，而 B 还在跑。
 * 三个后果：判卡误报 / 超时 busy 判错（少续命一轮）/ 写范围占位从 85 分钟缩到 10 分钟
 *（B 还在写文件时占位被放行 → 两个任务写同一文件，静默无痕）。
 *
 * **不改 `lastTool` 语义**：它还兼着 footer 的「正在跑什么」，改了会打掉
 * `render.ts:687` 的「lastEventTs 非空时就是该工具开始时刻」不变量（会印 `bash 0s`）。
 */
describe("toolBusyNow + toolInProgress — 并行工具下仍算在跑（D3a）", () => {
	test("inflightCount > 0 → 忙；= 0 → 不忙", async () => {
		const { toolBusyNow } = await import("../extensions/subagent/result.ts");
		expect(toolBusyNow({ inflightCount: 1 })).toBe(true);
		expect(toolBusyNow({ inflightCount: 0 })).toBe(false);
	});

	test("老台账没有 inflightCount → 回落 lastTool（向后兼容）", async () => {
		const { toolBusyNow } = await import("../extensions/subagent/result.ts");
		expect(toolBusyNow({ lastTool: "bash" })).toBe(true);
		expect(toolBusyNow({})).toBe(false);
	});

	test("新记录以 inflightCount 为准，不被 lastTool 干扰", async () => {
		const { toolBusyNow } = await import("../extensions/subagent/result.ts");
		// lastTool 已被 end(A) 清空，但 B 还在跑
		expect(toolBusyNow({ inflightCount: 1, lastTool: undefined })).toBe(true);
		// 反过来：inflight 已归零但 lastTool 还留着（不该再算忙）
		expect(toolBusyNow({ inflightCount: 0, lastTool: "bash" })).toBe(false);
	});

	test("toolInProgress 仍守住预算上限（改了入参形状不等于放开门）", async () => {
		const { toolInProgress } = await import("../extensions/subagent/result.ts");
		expect(toolInProgress(true, 59_000, 60_000)).toBe(true);
		expect(toolInProgress(true, 60_000, 60_000)).toBe(false);
		expect(toolInProgress(false, 0, 60_000)).toBe(false);
		expect(toolInProgress(true, 8 * 60 * 60_000, undefined)).toBe(true);
	});

	test("接缝：并行 end(A) 后 stuckInfo 不判卡（回归原缺陷）", async () => {
		const { stuckInfo } = await import("../extensions/subagent/stuck.ts");
		const r = {
			sessionId: "s", agent: "w", task: "t", cwd: "/tmp", status: "running",
			turns: 2, toolCalls: 3, startedAt: 0, updatedAt: 0, attempts: 1, failures: 0,
			idleWindowMs: 60_000, lastEventTs: 0,
			// 关键：end(A) 清空了 lastTool，但 B 还在跑
			lastTool: undefined,
			inflightCount: 1,
			timeoutMs: 20 * 60_000,
		} as never;
		expect(stuckInfo(r, 10 * 60_000).stuck).toBe(false);
	});

	test("接缝：inflightCount 归零 + 静默超窗 → 判卡（不能因此漏报）", async () => {
		const { stuckInfo } = await import("../extensions/subagent/stuck.ts");
		const r = {
			sessionId: "s", agent: "w", task: "t", cwd: "/tmp", status: "running",
			turns: 2, toolCalls: 3, startedAt: 0, updatedAt: 0, attempts: 1, failures: 0,
			idleWindowMs: 60_000, lastEventTs: 0,
			lastTool: undefined,
			inflightCount: 0,
			timeoutMs: 20 * 60_000,
		} as never;
		expect(stuckInfo(r, 10 * 60_000).stuck).toBe(true);
	});
});

describe("releaseBoundMs — 占位按 inflightCount 判忙闲（D3a ③）", () => {
	test("B 还在跑（lastTool 已清）→ 用 85 分钟宽限，不是 10 分钟", async () => {
		const { releaseBoundMs, ORPHAN_MAX_AGE_MS, IDLE_RELEASE_MS } = await import("../extensions/subagent/runs.ts");
		expect(releaseBoundMs({ inflightCount: 1, turns: 2 })).toBe(ORPHAN_MAX_AGE_MS);
		expect(releaseBoundMs({ inflightCount: 1, turns: 2 })).toBeGreaterThan(IDLE_RELEASE_MS);
	});

	test("老台账没有 inflightCount → 回落 lastTool", async () => {
		const { releaseBoundMs, ORPHAN_MAX_AGE_MS, IDLE_RELEASE_MS } = await import("../extensions/subagent/runs.ts");
		expect(releaseBoundMs({ lastTool: "bash", turns: 2 })).toBe(ORPHAN_MAX_AGE_MS);
		expect(releaseBoundMs({ turns: 2 })).toBe(IDLE_RELEASE_MS);
	});

	test("没跑过活 → 5 分钟（冷启动档不变）", async () => {
		const { releaseBoundMs, COLD_RELEASE_MS } = await import("../extensions/subagent/runs.ts");
		expect(releaseBoundMs({ inflightCount: 0, turns: 0 })).toBe(COLD_RELEASE_MS);
	});
});

describe("bumpInflight — 计数必须能回到 0（D3a 的配套）", () => {
	test("起一个 → 1，结束一个 → 0", async () => {
		const { bumpInflight } = await import("../extensions/subagent/result.ts");
		expect(bumpInflight(undefined, 1)).toBe(1);
		expect(bumpInflight(1, -1)).toBe(0);
	});

	test("并行两个：end(A) 后仍为 1（B 还在跑）", async () => {
		const { bumpInflight } = await import("../extensions/subagent/result.ts");
		let n = bumpInflight(bumpInflight(undefined, 1), 1);
		expect(n).toBe(2);
		n = bumpInflight(n, -1);
		expect(n).toBe(1);
	});

	test("不回声减成负数（事件丢失时不能把计数打成负）", async () => {
		const { bumpInflight } = await import("../extensions/subagent/result.ts");
		expect(bumpInflight(0, -1)).toBe(0);
		expect(bumpInflight(undefined, -1)).toBe(0);
	});
});
