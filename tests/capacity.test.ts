/**
 * 容量规则要进**主 agent 的视野**，不能只在人看的文案里。
 *
 * 2026-12-09 现场：派 5 个任务，第 5 个排队等了 90 秒才起来，主 agent 以为它失败了。
 * 它不知道「任务数上限 8」与「同时最多 4 个进程」是两个数 —— 工具描述里一个字都没写。
 * 改文案只影响人读；模型读的是工具 description 与参数 description。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { backgroundSlotsNote, queuedSlotsNote } from "../extensions/subagent/index.ts";

const src = readFileSync(join(import.meta.dir, "..", "extensions/subagent/index.ts"), "utf8");

describe("工具描述必须说清容量规则", () => {
	test("点明「任务数上限」与「同时进程上限」是两个数", () => {
		expect(src).toContain("up to ${MAX_PARALLEL_TASKS} tasks per batch");
		expect(src).toContain("only ${MAX_CHILDREN} subagent processes run at once");
	});

	test("说清超出的会排队，不会失败（这是最容易被误判成失败的一格）", () => {
		expect(src).toContain("do NOT fail");
	});

	test("给出具体例子：5 个任务 4 槽 = 4 开跑 1 等", () => {
		expect(src).toContain("5-task batch");
	});

	test("指路 subagent_status（主 agent 要看实时容量得知道去哪看）", () => {
		const at = src.indexOf("Capacity: up to");
		const body = src.slice(at, at + 900);
		expect(body).toContain("subagent_status");
	});
});

describe("concurrency 参数描述不许与实际调度矛盾", () => {
	test("点明它与批次大小是两件事", () => {
		expect(src).toContain("separate from the batch size");
	});

	test("说明超过槽位不会提高并行度（否则主 agent 会以为调大就行）", () => {
		expect(src).toContain("cannot increase real parallelism");
	});
});

describe("background 回执要说清「后台额度」与「并发」是两个数（D5）", () => {
	// architect 评审的 Major：派 4 个后台 + concurrency 4，旧文案返回空串 →
	// 回执说「已派出 4 个」，实际第 4 个在 acquire 就被拒。
	const note = (count: number, conc: number, cap = 3) => backgroundSlotsNote(count, conc, cap);

	test("派 4 个后台、上限 3 → 明说会拒 1 个，不能承诺「都会起来」", () => {
		const out = note(4, 4, 3);
		expect(out).toContain("后台并发上限 3");
		expect(out).toContain("会被拒");
		expect(out).not.toContain("不会失败"); // 这句在这里是假话
	});

	test("派 3 个后台、上限 3、并发 2 → 排队 1 个且承诺不失败", () => {
		const out = note(3, 2, 3);
		expect(out).toContain("并发上限 2");
		expect(out).toContain("其余 1 个排队等槽");
		expect(out).toContain("不会失败");
	});

	test("没超额 → 空串", () => {
		expect(note(3, 3, 3)).toBe("");
		expect(note(2, 4, 3)).toBe("");
	});
});

describe("background 回执要当场给出等槽数量", () => {
	// 测行为不测源码文本：把条件改成恒 false 时，那行字还在，「toContain」照样绿
	// （M257 第一版就是这么存活的）。
	const note = (count: number, conc: number) => queuedSlotsNote(count, conc);

	test("5 个任务并发 4 → 说清「其余 1 个排队等槽」并保证不会失败", () => {
		const out = note(5, 4);
		expect(out).toContain("并发上限 4");
		expect(out).toContain("其余 1 个排队等槽");
		expect(out).toContain("不会失败");
	});

	test("不超并发 → 空串（没有等信息不该占篇幅）", () => {
		expect(note(4, 4)).toBe("");
		expect(note(2, 4)).toBe("");
	});

	test("差多少就说多少", () => {
		expect(note(8, 4)).toContain("其余 4 个排队等槽");
	});

	test("回执与调度共用一个 effectiveConcurrency（各写一份必然漂）", () => {
		expect((src.match(/effectiveConcurrency\(/g) ?? []).length).toBeGreaterThanOrEqual(2);
	});
});
