/**
 * 驻留量上限（D1 / D2 / D7）：stderr、messages、stdout 行缓冲。
 *
 * 三条都是「只增不减」形态，且都**不是**判据类改动 —— 只改内存驻留多少，
 * 不影响任务成败、不影响卡死判定。所以能单独一批做。
 *
 * 判据来源：`docs/未修缺陷修复方案.md` 的 D1 / D2 / D7。
 */
import { describe, expect, test } from "bun:test";
import { appendCapped, appendHead, appendLineCapped, pushMessageCapped } from "../extensions/subagent/result.ts";

describe("appendCapped：stderr 尾部保留（D1）", () => {
	test("短于上限时原样拼接", () => {
		expect(appendCapped("ab", "cd", 10)).toBe("abcd");
	});

	test("超上限时只留尾部（与落盘 slice(-4000) 同方向）", () => {
		expect(appendCapped("abcdef", "ghij", 6)).toBe("efghij");
	});

	test("连续追加后总量恰为上限（不越界）", () => {
		let s = "";
		for (let i = 0; i < 50; i++) s = appendCapped(s, "0123456789", 20);
		expect(s.length).toBe(20);
		// 尾部必须是最新内容，不是最早的
		expect(s.endsWith("0123456789")).toBe(true);
	});

	test("单块本身就超上限 → 只留该块的尾部", () => {
		expect(appendCapped("", "0123456789", 4)).toBe("6789");
	});
});

describe("pushMessageCapped：messages 纯尾部保留（D2）", () => {
	const m = (id: string) => ({ role: "assistant", content: [], id }) as never;

	test("不超上限时原样追加", () => {
		const list: any[] = [m("a"), m("b")];
		pushMessageCapped(list, m("c"), 5);
		expect(list.map((x) => x.id)).toEqual(["a", "b", "c"]);
	});

	test("超上限后丢最早的，总量恰为上限", () => {
		const list: any[] = [m("a"), m("b"), m("c")];
		pushMessageCapped(list, m("d"), 3);
		expect(list.map((x) => x.id)).toEqual(["b", "c", "d"]);
	});

	test("纯度：不保留首条（task 在 SingleResult.task，从不进 messages）", () => {
		const list: any[] = [m("a"), m("b"), m("c"), m("d")];
		pushMessageCapped(list, m("e"), 2);
		expect(list.map((x) => x.id)).toEqual(["d", "e"]);
		expect(list.some((x) => x.id === "a")).toBe(false);
	});

	test("getFinalOutput 仍能拿到最后一条 assistant（尾部保留的前提）", () => {
		const list: any[] = [];
		for (let i = 0; i < 10; i++) pushMessageCapped(list, m(`m${i}`), 3);
		expect(list.at(-1)?.id).toBe("m9");
	});
});

describe("appendLineCapped：stdout 行缓冲上限（D7）", () => {
	test("正常（含换行）不受影响：整行全部切出，buffer 为空", () => {
		const r = appendLineCapped("", '{"a":1}\n{"b":2}\n', 100);
		expect(r.overflowed).toBe(false);
		expect(r.buffer).toBe("");
		expect(r.lines).toEqual(['{"a":1}', '{"b":2}']);
	});

	test("半行留在 buffer 里", () => {
		const r = appendLineCapped("", '{"a":1}\n{"b"', 100);
		expect(r.overflowed).toBe(false);
		expect(r.buffer).toBe('{"b"');
	});

	test("累计超过上限 → 报 overflowed 并清空（不许继续拼）", () => {
		const r = appendLineCapped("x".repeat(90), "y".repeat(20), 100);
		expect(r.overflowed).toBe(true);
		expect(r.buffer.length).toBeLessThanOrEqual(100);
	});

	test("溢出后下一次正常行不会被粘在上一条残渣后面", () => {
		const over = appendLineCapped("x".repeat(90), "y".repeat(20), 100);
		const next = appendLineCapped(over.buffer, '{"ok":1}\n', 100);
		expect(next.overflowed).toBe(false);
		expect(next.buffer).toBe("");
		expect(next.lines).toEqual(['{"ok":1}']);
	});
});

describe("appendLineCapped：溢出不吞掉同一块里的正常行（回归）", () => {
	// 真正的溢出场景：**尾部半行**（不带换行）超上限。带换行的长行是完整行，不算溢出。
	test("完整行 + 超长半行 → 完整行仍然被切出，半行丢弃", () => {
		const r = appendLineCapped("", `{"ok":1}\n${"x".repeat(120)}`, 100);
		expect(r.overflowed).toBe(true);
		expect(r.lines).toEqual(['{"ok":1}']);
		expect(r.buffer).toBe("");
	});
});

describe("appendLineCapped 的消费方契约：完整行必须先被处理（回归）", () => {
	test("溢出时 lines 仍带着同一块里的完整行，调用方不能直接 return 丢掉它们", () => {
		const r = appendLineCapped("", `{"t":"message_end"}\n${"x".repeat(120)}`, 100);
		expect(r.overflowed).toBe(true);
		// 契约：lines 里必须有那条完整事件 —— 调用方先遍历 lines 再判 overflowed
		expect(r.lines).toEqual(['{"t":"message_end"}']);
	});
});

describe("appendHead：stderr 头部保留（D1 的配套，启动失败诊断要用）", () => {
	test("到上限后不再追加", () => {
		let h = "";
		for (let i = 0; i < 10; i++) h = appendHead(h, "abcdefghij", 15);
		expect(h).toBe("abcdefghijabcde");
	});

	test("短于上限时原样拼", () => {
		expect(appendHead("ab", "cd", 10)).toBe("abcd");
	});

	test("只保头部（与 appendCapped 的尾部互补）", () => {
		expect(appendHead("", "0123456789", 4)).toBe("0123");
		expect(appendCapped("", "0123456789", 4)).toBe("6789");
	});
});
