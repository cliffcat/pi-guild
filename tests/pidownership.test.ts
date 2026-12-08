/**
 * pid 复用防护。
 *
 * 台账里的 pid 是「spawn 那一刻」的数字。进程死后内核会把号复用给别的进程，
 * 而台账可能还停在 running（`close` 不触发的那一格：子进程退了、detached 组里
 * 还有孙进程）。此时 `process.kill(-pid, SIGTERM)` 打的是**一个无关进程的整组**。
 *
 * 判据：detached 的子进程自己是组长，`ps -o pgid=` 必须等于 pid。
 * pid 被复用给一个非组长进程时，pgid ≠ pid → 拒绝发信号。
 */
import { describe, expect, test } from "bun:test";
import { pidLooksOurs } from "../extensions/subagent/killtarget.ts";

describe("pidLooksOurs：杀前校验 pid 还是我们的", () => {
	test("detached 且 pgid === pid → 是我们的", () => {
		expect(pidLooksOurs({ pid: 4242, pgid: 4242, actualPgid: 4242 })).toBe(true);
	});

	test("pgid 对不上 → pid 被复用，不许杀", () => {
		expect(pidLooksOurs({ pid: 4242, pgid: 4242, actualPgid: 1 })).toBe(false);
	});

	test("进程已不存在（ps 拿不到 pgid）→ 不许杀", () => {
		expect(pidLooksOurs({ pid: 4242, pgid: 4242, actualPgid: undefined })).toBe(false);
	});

	test("非 detached（pgid 未知）→ 退化为只验 pid 存在", () => {
		// 没有 pgid 记录时无法做组校验，只能信 pid 探活（接线层已经用 kill(pid,0) 验过）
		expect(pidLooksOurs({ pid: 4242, pgid: undefined, actualPgid: 999 })).toBe(true);
	});

	test("pid 本身不合法（0 / 负数 / 非整数）→ 拒绝", () => {
		expect(pidLooksOurs({ pid: 0, pgid: 0, actualPgid: 0 })).toBe(false);
		expect(pidLooksOurs({ pid: -1, pgid: -1, actualPgid: -1 })).toBe(false);
		expect(pidLooksOurs({ pid: 1.5, pgid: 1.5, actualPgid: 1.5 })).toBe(false);
	});
});
