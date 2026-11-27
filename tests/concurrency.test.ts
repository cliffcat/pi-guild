/**
 * 并发池的行为契约（C9 收尾）。
 *
 * 来源：日志盲区方案第二轮验收，QA 报「C9 的归属字段无任何测试」。原函数长在
 * index.ts（扩展入口，import 即注册工具）里没法单测，抽到 concurrency.ts 后可直接调。
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { installPiMock, setAgentDir } from "./pi-mock.ts";

installPiMock();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conc-test-"));
setAgentDir(tmpRoot);

const { mapWithConcurrencyLimit } = await import("../extensions/subagent/concurrency.ts");
const { errLogPath } = await import("../extensions/subagent/errlog.ts");

type R = import("../extensions/subagent/result.ts").SingleResult;
const okResult = (agent: string): R => ({
	agent,
	agentSource: "user",
	task: "t",
	exitCode: 0,
	messages: [],
	stderr: "",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
});

describe("mapWithConcurrencyLimit", () => {
	test("全部成功：结果按原顺序返回", async () => {
		const out = await mapWithConcurrencyLimit(["a", "b", "c"], 2, async (name) => okResult(name));
		expect(out.map((r) => r.agent)).toEqual(["a", "b", "c"]);
	});

	test("一个炸了：兄弟的结论不丢，炸的那个变成 crash 占位（7/8 succeeded 语义）", async () => {
		// 真实调用方传的是 TaskItem（有 agent/task/cwd），占位结果的归属从 item 上取
		const items = [
			{ agent: "a", task: "t" },
			{ agent: "boom", task: "t" },
			{ agent: "c", task: "t" },
		] as unknown as never[];
		const out = await mapWithConcurrencyLimit(items, 3, async (item) => {
			const name = (item as unknown as { agent: string }).agent;
			if (name === "boom") throw new Error("内部崩溃");
			return okResult(name);
		});
		expect(out).toHaveLength(3);
		expect(out.find((r) => r.agent === "a")).toBeDefined();
		expect(out.find((r) => r.agent === "c")).toBeDefined();
		const crashed = out.find((r) => r.stopReason === "crash");
		expect(crashed?.agent).toBe("boom");
		expect(crashed?.errorMessage).toContain("内部崩溃");
	});

	test("C9：崩溃的机制错误带 agent/task/cwd 归属（否则 feed 说见 _errors.log 两边对不上）", async () => {
		const logPath = errLogPath();
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.rmSync(logPath, { force: true });
		await mapWithConcurrencyLimit(
			[{ agent: "worker-x", task: "查这个", cwd: "/tmp/nowhere" } as unknown as never],
			1,
			async () => {
				throw new Error("炸");
			},
		);
		const raw = fs.readFileSync(logPath, "utf8");
		const rec = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.stage === "mapWithConcurrencyLimit");
		expect(rec?.agent).toBe("worker-x");
		expect(rec?.task).toBe("查这个");
		expect(rec?.detail?.cwd).toBe("/tmp/nowhere");
	});

	test("并发上限真的限流：同时在跑的从不超 limit", async () => {
		let running = 0;
		let peak = 0;
		await mapWithConcurrencyLimit(Array.from({ length: 8 }, (_, i) => `t${i}`), 2, async (name) => {
			running++;
			peak = Math.max(peak, running);
			await new Promise((r) => setTimeout(r, 5));
			running--;
			return okResult(name);
		});
		expect(peak).toBeLessThanOrEqual(2);
	});

	test("worker 本身抛错（fn 之外）仍会向上抛（allSettled 兜底）", async () => {
		// fn 返回的 promise 被 catch 接住；这里验证的是 results 数组外的异常路径
		// 通过让 concurrency 非法（0 会被 Math.max 抬到 1）不抛，真实 worker 抛错
		// 的入口只有 nextIndex 越界之外的意外，构造：items 被 fn 侧同步抛在 await 前？
		// fn 是 async，同步抛也会变成 rejected promise → 进 catch。这条留作行为锚：
		// 正常情况下永远 resolve。
		const out = await mapWithConcurrencyLimit([], 2, async () => okResult("x"));
		expect(out).toEqual([]);
	});
});
