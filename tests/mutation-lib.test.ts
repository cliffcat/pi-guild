import { describe, expect, test } from "bun:test";
import {
	classifyLockOwner,
	classifyRun,
	exitCodeFor,
	findMutantProblems,
	gateExitCode,
	isPidAlive,
	parseFailed,
	sweepablePid,
} from "../scripts/mutation-lib.ts";

/**
 * 这些判据原先只被「读源码断言字符串」保护着 —— 实测把它写死（`crashed: false`、
 * 清空信号数组、把 `SUBSCRIPT_DIR` 改回 `ROOT`）三条文本断言照样全绿。这里补的是行为。
 */

describe("isPidAlive —— 唯一不可逆的分支（判错会删别人的活目录）", () => {
	test("自己活着", () => {
		expect(isPidAlive(process.pid)).toBe(true);
	});

	test("EPERM 也算活着：root 起的长寿进程（pid 1）", () => {
		// `kill(1, 0)` 在非 root 下抛 EPERM。把 EPERM 当死 = 删掉别人的活目录 / 接管别人的锁。
		expect(isPidAlive(1)).toBe(true);
	});

	test("不存在的 pid 才算死（ESRCH）", () => {
		expect(isPidAlive(999999)).toBe(false);
	});

	test("0 / 负数 / NaN / 小数 都不当作活 pid", () => {
		// kill(0, 0) 会把信号发给**整个进程组**，漏了这个守卫就等于给自己发送信号
		for (const bad of [0, -1, -99999, Number.NaN, 1.5]) expect(isPidAlive(bad)).toBe(false);
	});
});

describe("sweepablePid —— 从临时目录名里取 pid", () => {
	const P = "pi-mutation-";

	test("正常目录名取得到", () => {
		expect(sweepablePid(`${P}12345-AbCdEf`, P)).toBe(12345);
	});

	test("锁文件不是克隆目录", () => {
		// 误判成 pid 就会把正在用的锁删掉
		expect(sweepablePid(`${P}lock`, P)).toBeNull();
	});

	test("非数字 / 路径穿越 / 零 一律挡下", () => {
		for (const name of [`${P}abc`, `${P}..`, `${P}0`, `${P}-3`, `${P}`]) {
			expect(sweepablePid(name, P)).toBeNull();
		}
	});

	test("别的进程的临时目录不受影响", () => {
		expect(sweepablePid("pi-subagent-obs-123", P)).toBeNull();
	});
});

describe("parseFailed —— bun 把同一条失败印两遍", () => {
	test("同一条在 stdout / stderr 各出现一次，只能算一条", () => {
		// 不去重的话「红 1 条」会被写成「红 2 条」，报告里的数字直接翻倍
		const out = [
			"(fail) 某用例 [0.12ms]",
			"some stack line",
			"(fail) 某用例",
			"(pass) 另一个 [0.01ms]",
		].join("\n");
		expect(parseFailed(out)).toEqual(["某用例"]);
	});

	test("耗时后缀被剥掉，名字可比较", () => {
		expect(parseFailed("  (fail) 用例名 [12.34ms]  \n")).toEqual(["用例名"]);
	});

	test("没有失败行就是空", () => {
		expect(parseFailed("(pass) a\n(pass) b\n")).toEqual([]);
	});
});

describe("classifyRun —— 三态，不是两态", () => {
	test("exit 0 = 变异存活（断言是空的）", () => {
		expect(classifyRun(0, [])).toMatchObject({ survived: true, crashed: false });
	});

	test("非 0 且有失败 = 被杀死", () => {
		const v = classifyRun(1, ["某用例"]);
		expect(v.survived).toBe(false);
		expect(v.crashed).toBe(false);
		expect(v.note).toContain("红 1 条");
	});

	test("非 0 但一条 (fail) 都没有 = 崩溃，不是杀死", () => {
		// 旧版把这种印成「✓ 杀死」配「没有任何测试变红」，同屏自相矛盾还计入全杀
		const v = classifyRun(1, []);
		expect(v.survived).toBe(false);
		expect(v.crashed).toBe(true);
		expect(v.note).toContain("崩溃");
	});
});

describe("exitCodeFor —— 每个码都对应一种可区分的结局", () => {
	test("全杀 = 0", () => {
		expect(exitCodeFor({ total: 84, survived: 0, crashed: 0, stale: 0 })).toBe(0);
	});

	test("有存活 = 1", () => {
		expect(exitCodeFor({ total: 84, survived: 2, crashed: 0, stale: 0 })).toBe(1);
	});

	test("锚点过期 = 2", () => {
		expect(exitCodeFor({ total: 0, survived: 0, crashed: 0, stale: 3 })).toBe(2);
	});

	test("崩溃压过存活：结论无效比「断言空」更严重", () => {
		expect(exitCodeFor({ total: 84, survived: 1, crashed: 1, stale: 0 })).toBe(6);
	});

	test("--only 打错编号 = 7，不能与「全部通过」同码", () => {
		expect(exitCodeFor({ total: 0, survived: 0, crashed: 0, stale: 0 })).toBe(7);
	});
});

describe("findMutantProblems —— 三种让结论静默失真的写法", () => {
	const file = "agents.ts";

	test("干净的清单没有意见", () => {
		expect(findMutantProblems([{ id: "M01", from: "a", to: "b" }], [file], file)).toEqual([]);
	});

	test("编号重复（历史事故：M75–M79 被两组人各用一次）", () => {
		const problems = findMutantProblems(
			[
				{ id: "M01", from: "a", to: "b" },
				{ id: "M01", from: "c", to: "d" },
			],
			[file],
			file,
		);
		expect(problems.some((p) => p.includes("编号重复"))).toBe(true);
	});

	test("锚点重复 = 两条其实是一条，全杀数字虚高（M45/M47）", () => {
		const problems = findMutantProblems(
			[
				{ id: "M01", from: "same", to: "x", file: "render.ts" },
				{ id: "M02", from: "same", to: "x", file: "render.ts" },
			],
			["render.ts"],
			"render.ts",
		);
		expect(problems.some((p) => p.includes("锚点重复"))).toBe(true);
	});

	test("同锚点不同 to 是合法的两条", () => {
		expect(
			findMutantProblems(
				[
					{ id: "M01", from: "same", to: "x" },
					{ id: "M02", from: "same", to: "y" },
				],
				[file],
				file,
			),
		).toEqual([]);
	});

	test("锚点歧义：同一条 from 在目标文件里出现两次，replace 只改第一处", () => {
		const problems = findMutantProblems(
			[{ id: "M01", from: "same", to: "other" }],
			[file],
			file,
			{ [file]: "same and same" },
		);
		expect(problems.some((p) => p.includes("锚点歧义"))).toBe(true);
	});

	test("锚点过期：from 在目标文件里找不到，变异脚本会把它报成存活", () => {
		const problems = findMutantProblems(
			[{ id: "M01", from: "gone", to: "other" }],
			[file],
			file,
			{ [file]: "完全不同的源码" },
		);
		expect(problems.some((p) => p.includes("锚点过期"))).toBe(true);
	});

	test("file 拼错：旧代码会在 originals.get(file)! 抛 TypeError，以 exit 1（= 有存活）退出", () => {
		const problems = findMutantProblems([{ id: "M01", from: "a", to: "b", file: "typo.ts" }], [file], file);
		expect(problems.some((p) => p.includes("不在源文件列表里"))).toBe(true);
	});
});

describe("classifyLockOwner —— pid 活着不等于它是 mutation-check", () => {
	test("argv 里带脚本名 = 我们的", () => {
		expect(classifyLockOwner("bun scripts/mutation-check.ts M03")).toBe("ours");
		// 别的 checkout / worktree 跑同一个脚本也算 ours：争的是整机 CPU，不是哪个目录
		expect(classifyLockOwner("/usr/local/bin/bun /Users/someone/other/scripts/mutation-check.ts")).toBe("ours");
	});

	test("无关进程 = foreign，锁该被接管（旧版会永久阻死发布）", () => {
		// 一次 kill -9 留下的锁 + pid 被任何长寿进程复用 = 旧版永久 exit 4，
		// 而提示语是「等它结束」—— 让人去等一个永远不会结束的东西
		expect(classifyLockOwner("sleep 300")).toBe("foreign");
		expect(classifyLockOwner("-bash")).toBe("foreign");
	});

	test("读不到 argv = unknown，维持旧行为（宁可假红，不能假绿）", () => {
		// Windows 无 ps / 沙箱禁用 ps：这时不该贸然接管别人的锁
		expect(classifyLockOwner(null)).toBe("unknown");
		expect(classifyLockOwner("")).toBe("foreign");
	});
});

describe("gateExitCode —— 发布闸里「跑不了」不该拦住发布", () => {
	test("4/5/7 降级成 0：锁被占、环境缺件、--only 打错，都与产物质量无关", () => {
		for (const code of [4, 5, 7]) expect(gateExitCode(code)).toBe(0);
	});

	test("0/1/2/3/6 原样透传：全杀、存活、锚点过期、基线红、崩溃", () => {
		// 这五个是「判据是空的」或「结论无效」，任何降级都是拿掉保护
		for (const code of [0, 1, 2, 3, 6]) expect(gateExitCode(code)).toBe(code);
	});

	test("1（有变异存活）绝不能被降级 —— 那正是「断言是空的」", () => {
		expect(gateExitCode(1)).toBe(1);
	});
});
