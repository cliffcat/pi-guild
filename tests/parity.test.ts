/**
 * 派齐校验（`req-20261208135615-0827` 的另一半）。
 *
 * 已有的一半：前台 `Parallel: X/N succeeded` + 每项失败详情；background 回执逐个列
 * sessionId；成员失败走 `onTaskDone` → `queueWake` 推回。
 *
 * **缺的这一半**：成员**从未在台账出现**时没人报。`backgroundBatches` 的 Set 只在
 * `onTaskDone` 里删除，如果某成员压根没起来（闸拒后没走 failEarly、进程 spawn 前就崩、
 * 或将来新增的早退路径），它永远留在 Set 里，而 Set 里有多少人**没有任何出口**。
 * 主 agent 拿到「已派出 4 个」照样往下走 —— 这正是用户报的「4 派 1 不报警」。
 *
 * 判据（需求原文）：「派出的成员数与请求数不符时当场报错或告警」「一分钟内被报出来」。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { neverStartedSessionIds } from "../extensions/subagent/runs.ts";

describe("neverStartedSessionIds：谁根本没起来", () => {
	test("台账里一条都没有 → 全部算没起来", () => {
		expect(neverStartedSessionIds(["a", "b", "c"], [])).toEqual(["a", "b", "c"]);
	});

	test("只有一条有记录 → 剩下两条点名", () => {
		const ledger = [{ sessionId: "a", status: "running" }];
		expect(neverStartedSessionIds(["a", "b", "c"], ledger)).toEqual(["b", "c"]);
	});

	test("全都在台账里（含已完成的）→ 空（不许把跑完的报成没起来）", () => {
		const ledger = [
			{ sessionId: "a", status: "done" },
			{ sessionId: "b", status: "failed" },
		];
		expect(neverStartedSessionIds(["a", "b"], ledger)).toEqual([]);
	});

	test("顺序按传入的计划顺序（报出来要能对上槽位）", () => {
		const ledger = [{ sessionId: "b", status: "running" }];
		expect(neverStartedSessionIds(["a", "b", "c"], ledger)).toEqual(["a", "c"]);
	});

	test("重复的 sessionId 只报一次", () => {
		expect(neverStartedSessionIds(["a", "a"], [])).toEqual(["a"]);
	});
});

describe("接缝：background 必须先登记再起哨兵（否则哨兵看不到自己那批）", () => {
	// 与 M142 同族的时序坑：`backgroundBatches.set` 之前 return 就是幽灵 running。
	// 哨兵挂在 set 之后，才能读到这一批的成员清单。
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("startBackgroundInvocation 里有派齐哨兵", () => {
		const at = src.indexOf("async function startBackgroundInvocation");
		const end = src.indexOf("\n}\n", src.indexOf("void task", at));
		const body = src.slice(at, end > 0 ? end : at + 12000);
		expect(body).toContain("parityMissing");
	});
});

describe("哨兵的清理契约（M253）", () => {
	// 哨兵 timer unref 了，进程能退；但 `/new` 换会话后它还会跑一次，
	// 那时 `pi` runtime 已作废 —— 推回只会抛错或投给不存在的会话。
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("哨兵首行判 shuttingDown（官方契约：session_shutdown 要幂等清理）", () => {
		const at = src.indexOf("const parityTimer = setTimeout(");
		expect(at).toBeGreaterThan(0);
		const body = src.slice(at, src.indexOf("PARITY_SENTINEL_MS", at));
		expect(body).toContain("if (shuttingDown) return;");
	});

	test("哨兵自己抛错不能变成未捕获异常", () => {
		const at = src.indexOf("const parityTimer = setTimeout(");
		const body = src.slice(at, src.indexOf("PARITY_SENTINEL_MS", at));
		expect(body).toContain('logMechanismError("parity-sentinel"');
	});
});

describe("background 占位的源头（回归的根）", () => {
	// 渲染层已经兜住了，但源头不该制造脏数据：`queued` 的语义是「并发池还没轮到」，
	// 后台批次的占位**永远不会被更新**，标了就是一个永久谎话。
	const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

	test("startBackgroundInvocation 的 placeholders 不设 queued", () => {
		const at = src.indexOf("const placeholders: SingleResult[] = items.map(");
		expect(at).toBeGreaterThan(0);
		const body = src.slice(at, src.indexOf("// 不绑 execute 的 signal", at));
		expect(body).not.toContain("queued: true");
	});
});

/**
 * 排队中的成员不是「从未启动」。
 *
 * 后台批次也走并发池（`mapWithConcurrencyLimit`，默认 2、上限 4）。派 8 个时
 * 后 6 个在 60 秒哨兵那一刻可能压根还没 spawn —— 台账里自然没有它们。
 * 旧判据（`neverStartedSessionIds` 只看台账）会把它们全报成「从未启动」，
 * 与回执里那句「其余 N 个排队等槽 —— 它们会依次起来，不会失败」自相矛盾。
 *
 * 并发池**按数组顺序**启动（`nextIndex++`），所以某刻已启动的必然是前缀：
 * 已完成 D 个 → 最多拉起 D + C 个，再往后的都在排队。
 */
import { parityMissing } from "../extensions/subagent/runs.ts";

describe("parityMissing：排队中的成员不算「从未启动」", () => {
	const ids8 = ["a", "b", "c", "d", "e", "f", "g", "h"];

	test("8 派 2、台账空 → 只报该起来的前 2 个，后 6 个在排队", () => {
		expect(parityMissing(ids8, ids8, [], 2)).toEqual(["a", "b"]);
	});

	test("8 派 2、前 2 个在跑 → 都在排队，一个都不报", () => {
		const ledger = [
			{ sessionId: "a", status: "running" },
			{ sessionId: "b", status: "running" },
		];
		const pending = ["c", "d", "e", "f", "g", "h"];
		expect(parityMissing(ids8, pending, ledger, 2)).toEqual([]);
	});

	test("8 派 2、前 2 个 done、第 3 个在跑 → 第 4 个该起了没起，报它", () => {
		const ledger = [
			{ sessionId: "a", status: "done" },
			{ sessionId: "b", status: "done" },
			{ sessionId: "c", status: "running" },
		];
		const pending = ["d", "e", "f", "g", "h"];
		// 已完成 2 → 可拉起 2+2=4 个，前 4 个里只有 d 缺失
		expect(parityMissing(ids8, pending, ledger, 2)).toEqual(["d"]);
	});

	test("4 派 1（原始故障）：只起来 1 个 → 另外 3 个全报", () => {
		const ids4 = ["a", "b", "c", "d"];
		const ledger = [{ sessionId: "a", status: "running" }];
		expect(parityMissing(ids4, ids4, ledger, 4)).toEqual(["b", "c", "d"]);
	});

	test("已经跑完回来的不再报（旧缺陷的回归）：b 完成且已移出 pending", () => {
		const ledger = [
			{ sessionId: "a", status: "running" },
			{ sessionId: "b", status: "done" },
		];
		// b 跑完已从 backgroundBatches 摘掉
		const pending = ["a", "c", "d"];
		expect(parityMissing(["a", "b", "c", "d"], pending, ledger, 2)).toEqual(["c"]);
	});
});
