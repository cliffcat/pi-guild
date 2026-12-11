/**
 * D3b：并行工具下 footer / status 详情行要在 `end(A)` 后继续印「B 名 + B 自己的已跑时长」。
 *
 * 真实事件序是**完成序**（`pi -p --mode json` 实测 sleep 20 + sleep 3）：
 * `start(A) start(B) end(B) end(A)` —— 短的先结束。同名并行（两个 bash）是常见形态，
 * 所以必须按 `toolCallId` 建键，按名字删会删错。
 *
 * `inflightTools` **只给显示用**：判卡 / 忙闲 / 占位释放只认 `inflightCount` 与 `lastEventTs`。
 */
import { describe, expect, test } from "bun:test";
import { addInflight, bumpInflight, dropInflight, inflightOnEnd, inflightOnStart, type InflightTool } from "../extensions/subagent/result.ts";
import { runningToolOf } from "../extensions/subagent/render.ts";

describe("inflightTools：按 toolCallId 增删", () => {
	test("start(A) start(B) → 两条，起点各自正确", () => {
		const a = addInflight(undefined, "id-a", "bash", 100);
		const ab = addInflight(a, "id-b", "read", 200);
		expect(ab).toEqual([
			{ id: "id-a", name: "bash", startedAt: 100 },
			{ id: "id-b", name: "read", startedAt: 200 },
		]);
	});

	test("完成序 end(B) 先到 → 只剩 A，且 A 的起点不变（D3b 的核心不变式）", () => {
		const ab = addInflight(addInflight(undefined, "id-a", "bash", 100), "id-b", "bash", 200);
		expect(dropInflight(ab, "id-b")).toEqual([{ id: "id-a", name: "bash", startedAt: 100 }]);
	});

	test("同名并行按 id 删，不按名字：end(A) 只删 A", () => {
		const ab = addInflight(addInflight(undefined, "id-a", "bash", 100), "id-b", "bash", 200);
		expect(dropInflight(ab, "id-a")).toEqual([{ id: "id-b", name: "bash", startedAt: 200 }]);
	});

	test("删光归一成 undefined（与老台账同形）；空值 / 未知 id 不抛", () => {
		const a = addInflight(undefined, "id-a", "bash", 100);
		expect(dropInflight(a, "id-a")).toBeUndefined();
		expect(dropInflight(undefined, "id-x")).toBeUndefined();
		expect(dropInflight(a, "id-x")).toEqual(a);
	});

	test("不原地改：上一份快照（liveRuns 里共用引用）不受影响", () => {
		const a = addInflight(undefined, "id-a", "bash", 100);
		const snap = a;
		addInflight(a, "id-b", "read", 200);
		dropInflight(a, "id-a");
		expect(snap).toEqual([{ id: "id-a", name: "bash", startedAt: 100 }]);
	});

	test("同 id 重复 start 只留最后一份", () => {
		const a = addInflight(addInflight(undefined, "id-a", "bash", 100), "id-a", "bash", 300);
		expect(a).toEqual([{ id: "id-a", name: "bash", startedAt: 300 }]);
	});
});

describe("runningToolOf：footer 与详情行共用的取值", () => {
	test("多个在跑 → 取最早开始的（最可能是挂住的那个），与数组顺序无关", () => {
		const t = runningToolOf({
			inflightTools: [
				{ name: "read", startedAt: 500 },
				{ name: "bash", startedAt: 100 },
				{ name: "grep", startedAt: 300 },
			],
		});
		expect(t).toEqual({ name: "bash", startedAt: 100 });
	});

	test("有 inflightTools 时起点不取 lastEventTs（那是存活判据，任何事件都刷）", () => {
		const t = runningToolOf({ lastTool: undefined, lastEventTs: 9_999, inflightTools: [{ name: "bash", startedAt: 100 }] });
		expect(t).toEqual({ name: "bash", startedAt: 100 });
	});

	test("老台账（无 inflightTools）回落 lastTool + lastEventTs", () => {
		expect(runningToolOf({ lastTool: "bash", lastEventTs: 42 })).toEqual({ name: "bash", startedAt: 42 });
		expect(runningToolOf({ lastTool: "bash", updatedAt: 7 })).toEqual({ name: "bash", startedAt: 7 });
	});

	test("什么都没有 → undefined（交给「思考中 / 启动中」分支）", () => {
		expect(runningToolOf({})).toBeUndefined();
		expect(runningToolOf({ inflightTools: [] })).toBeUndefined();
	});

	test("起点同一毫秒（并行 start 背靠背）→ 取先登记的那个", () => {
		expect(runningToolOf({ inflightTools: [{ name: "bash", startedAt: 100 }, { name: "read", startedAt: 100 }] })?.name).toBe("bash");
	});
});

describe("事件回放：inflightOnStart / inflightOnEnd（守卫与整清都在纯函数里，调用点只剩一行赋值）", () => {
	type S = { count?: number; tools?: InflightTool[] };
	const start = (s: S, ev: Record<string, unknown>, at: number): S => ({
		count: bumpInflight(s.count, 1),
		tools: inflightOnStart(s.tools, ev, at),
	});
	const end = (s: S, ev: Record<string, unknown>): S => {
		const count = bumpInflight(s.count, -1);
		return { count, tools: inflightOnEnd(s.tools, ev, count) };
	};
	const A = { toolCallId: "id-a", toolName: "bash" };
	const B = { toolCallId: "id-b", toolName: "read" };

	test("完成序 start(A) start(B) end(B) → 剩 A、起点不变；end(A) → undefined", () => {
		const s = end(start(start({}, A, 100), B, 200), B);
		expect(s).toEqual({ count: 1, tools: [{ id: "id-a", name: "bash", startedAt: 100 }] });
		expect(end(s, A)).toEqual({ count: 0, tools: undefined });
	});

	test("缺 id 或缺名的 start 不登记（计数照加，显示回落 lastTool）；三种名字写法都认", () => {
		expect(start({}, { toolName: "bash" }, 100).tools).toBeUndefined();
		expect(start({}, { toolCallId: "id-a" }, 100).tools).toBeUndefined();
		expect(start({}, { toolCallId: "id-a", name: "bash" }, 1).tools).toEqual([{ id: "id-a", name: "bash", startedAt: 1 }]);
		expect(start({}, { toolCallId: "id-a", tool: { name: "bash" } }, 1).tools).toEqual([{ id: "id-a", name: "bash", startedAt: 1 }]);
	});

	test("end 缺 id → 按名字删；已结束的工具不霸占显示", () => {
		const s = end(start(start({}, A, 100), B, 200), { toolName: "bash" });
		expect(s.tools).toEqual([{ id: "id-b", name: "read", startedAt: 200 }]);
	});

	test("end 缺 id、同名并行 → 删最早的那个", () => {
		const s = start(start({}, { toolCallId: "x1", toolName: "bash" }, 100), { toolCallId: "x2", toolName: "bash" }, 200);
		expect(end(s, { toolName: "bash" }).tools).toEqual([{ id: "x2", name: "bash", startedAt: 200 }]);
	});

	test("end 缺 id 也缺名、还有别的在跑 → 不乱删", () => {
		const s = start(start({}, A, 100), B, 200);
		expect(end(s, {}).tools).toEqual(s.tools);
	});

	test("计数归零就整个清，即使 id 对不上（残留兜底）", () => {
		expect(end(start({}, A, 100), { toolCallId: "id-unknown", toolName: "grep" })).toEqual({ count: 0, tools: undefined });
	});

	test("同名并行、end 带 id → 按 id 删后起的那个（按名字兜底会删成先起的，这条专抓 id 分支被摘）", () => {
		const s = start(start({}, { toolCallId: "x1", toolName: "bash" }, 100), { toolCallId: "x2", toolName: "bash" }, 200);
		expect(end(s, { toolCallId: "x2", toolName: "bash" }).tools).toEqual([{ id: "x1", name: "bash", startedAt: 100 }]);
	});
});
