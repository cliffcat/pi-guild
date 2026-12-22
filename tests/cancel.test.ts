/**
 * 取消（cancelled）：目标选择与终态落盘。
 *
 * 接缝：`selectCancelTargets(runs, sel)` 是纯函数；`markRunCancelled` 写台账终态。
 * 抓得住：必须点名 sessionId/batchId；只杀本会话的 running 记录；取消后终态为 cancelled。
 * 抓不住：真进程信号（接线层）。
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { selectCancelTargets } from "../extensions/subagent/cancel.ts";
import { markRunCancelled, persistRun, readRunFromDisk, readRuns, setRunDir, type RunRecord } from "../extensions/subagent/runs.ts";

const rec = (o: Partial<RunRecord> & { sessionId: string }): RunRecord => ({
	agent: "pi-dev-team/worker",
	task: "t",
	cwd: "/tmp",
	status: "running",
	turns: 0,
	toolCalls: 0,
	startedAt: 1,
	updatedAt: 1,
	attempts: 1,
	failures: 0,
	...o,
});

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cancel-"));
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe("selectCancelTargets", () => {
	test("不给 sessionIds 也不给 batchId → 空（不做取消全部）", () => {
		const runs = [rec({ sessionId: "a", parentSessionId: "p" })];
		expect(selectCancelTargets(runs, { parentSessionId: "p" })).toEqual([]);
	});
	test("按 sessionIds 只选本父会话的 running", () => {
		const runs = [
			rec({ sessionId: "a", parentSessionId: "p" }),
			rec({ sessionId: "b", parentSessionId: "p" }),
			rec({ sessionId: "c", parentSessionId: "other" }),
			rec({ sessionId: "d", parentSessionId: "p", status: "done" }),
		];
		const got = selectCancelTargets(runs, { sessionIds: ["a", "c", "d"], parentSessionId: "p" });
		expect(got.map((r) => r.sessionId)).toEqual(["a"]);
	});
	test("按 batchId 选整批，同样受父会话约束", () => {
		const runs = [
			rec({ sessionId: "a", parentSessionId: "p", batchId: "b1" }),
			rec({ sessionId: "b", parentSessionId: "p", batchId: "b1" }),
			rec({ sessionId: "c", parentSessionId: "other", batchId: "b1" }),
		];
		const got = selectCancelTargets(runs, { batchId: "b1", parentSessionId: "p" });
		expect(got.map((r) => r.sessionId)).toEqual(["a", "b"]);
	});
});

describe("markRunCancelled", () => {
	test("running 记录写成 cancelled 终态，且不再被 readRuns 当 running", () => {
		setRunDir(DIR);
		fs.writeFileSync(path.join(DIR, "s1.json"), JSON.stringify(rec({ sessionId: "s1" })));
		const updated = markRunCancelled("s1", "user-cancel");
		expect(updated?.status).toBe("cancelled");
		const disk = readRuns().find((r) => r.sessionId === "s1");
		expect(disk?.status).toBe("cancelled");
		expect(disk?.stopReason).toBe("user-cancel");
	});
	test("已是终态的不覆盖（不把 done 改成 cancelled）", () => {
		setRunDir(DIR);
		fs.writeFileSync(path.join(DIR, "s2.json"), JSON.stringify(rec({ sessionId: "s2", status: "done" })));
		expect(markRunCancelled("s2")).toBeUndefined();
		expect(readRuns().find((r) => r.sessionId === "s2")?.status).toBe("done");
	});
});

describe("跨进程取消保护（persistRun 不冲掉盘上 cancelled）", () => {
	test("写 running 遇到盘上 cancelled 拒绝覆盖；allowOverrideCancelled 放行（新 attempt）", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cancel-guard-"));
		try {
			setRunDir(dir);
			const base = rec({ sessionId: "g1", pid: 4242 });
			// 直接写一份初始 running（先写盘）
			fs.writeFileSync(path.join(dir, "g1.json"), JSON.stringify(base));
			expect(markRunCancelled("g1", "cancelled")?.status).toBe("cancelled");
			// 属主进程周期写 running：被拒，盘上仍是 cancelled
			persistRun({ ...base, status: "running", updatedAt: 99 });
			expect(readRunFromDisk("g1")?.status).toBe("cancelled");
			// 新 attempt（continue）允许覆盖回 running
			persistRun({ ...base, status: "running", updatedAt: 100 }, { allowOverrideCancelled: true });
			expect(readRunFromDisk("g1")?.status).toBe("running");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("源码锁：批次取消在排队成员进场前/推回前/周期写前都有守卫", () => {
		const src = fs.readFileSync(new URL("../extensions/subagent/index.ts", import.meta.url).pathname, "utf-8");
		expect(src).toContain("cancelledBatches.has(opts.batchId)");
		expect(src).toContain("cancelledBatches.add(batchId)");
		expect(src).toContain('readRunFromDisk(sessionId)?.status === "cancelled"');
	});
});
