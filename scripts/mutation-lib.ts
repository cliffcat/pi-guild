/**
 * `mutation-check.ts` 的判定逻辑，抽成无副作用纯函数。
 *
 * 为什么抽：这几个判据错了的后果全是**静默错**，而原先只有「读源码文本断言字符串」的
 * 保护 —— 实测把它写死（`crashed: false`、拆掉基线闸、清空信号数组）三条断言照样全绿。
 * 放在这里就能被 `tests/mutation-lib.test.ts` 直接打死。
 */

export interface MutantLike {
	id: string;
	from: string;
	to: string;
	file?: string;
}

export interface RunVerdict {
	survived: boolean;
	crashed: boolean;
	note: string;
}

/**
 * 探活：**只有 `ESRCH` 算死**。
 *
 * `EPERM` = 进程在、但不归你（root 起的长寿进程全中）。拿它当「已死」会把别人的活
 * 目录删掉、把别人的锁接管掉 —— 这是本脚本里唯一不可逆的分支。
 */
export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0); // 只探测，不发信号
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

/**
 * 锁主人到底是不是一个 mutation-check？
 *
 * 旧版只问 `isPidAlive(ownerPid)` —— 只问「这个 pid 活着吗」，不问「它是谁」。于是
 * 一次 `kill -9` 留下的锁 + 那个 pid 被任何无关长寿进程复用 = **永久** exit 4，
 * 而提示语说的是「等它结束」：让人去等一个永远不会结束的东西。
 *
 * 三态而不是两态，因为判不出来时行为必须保守（宁可假红，不能假绿）：
 *   - `"ours"`    → 真的在跑，等它
 *   - `"foreign"` → pid 被无关进程占了，直接接管
 *   - `"unknown"` → 读不到 argv（Windows 无 ps / EPERM），维持旧行为
 */
export type LockOwner = "ours" | "foreign" | "unknown";

export function classifyLockOwner(command: string | null): LockOwner {
	if (command === null) return "unknown";
	// 认 argv 里的脚本名，不认 pid：同机可能有别的 checkout / worktree 在跑同一个脚本，
	// 那也算「ours」—— 争的是整机 CPU，不是哪个目录。
	return command.includes("mutation-check") ? "ours" : "foreign";
}

/**
 * 从 `pi-mutation-<pid>-<random>` 这样的目录名里取 pid。
 * 不是我们的目录（`pi-mutation-lock` / `pi-mutation-abc` / `pi-mutation-..`）返回 null。
 */
export function sweepablePid(name: string, prefix: string): number | null {
	if (!name.startsWith(prefix)) return null;
	const pid = Number.parseInt(name.slice(prefix.length), 10);
	// `parseInt("..")` / `parseInt("abc")` / `parseInt("0")` 都会被这几行挡住
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * `bun test` 输出的失败行。bun 把同一条失败在 stdout 与 stderr 各印一遍 ——
 * 不去重的话「红 1 条」会被写成「红 2 条」，报告里的数字直接翻倍。
 */
export function parseFailed(out: string): string[] {
	const seen = new Set<string>();
	const failed: string[] = [];
	for (const line of out.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("(fail)")) continue;
		const name = trimmed.replace(/^\(fail\)\s*/, "").replace(/\s*\[\d+\.\d+ms\]$/, "");
		if (seen.has(name)) continue;
		seen.add(name);
		failed.push(name);
	}
	return failed;
}

/**
 * 一次变异的判读。三态，不是两态 ——
 *
 * `code !== 0` 不等于「断言抓住了」：变异让模块加载失败、测试进程崩掉时也是非 0，
 * 但一条 `(fail)` 都没有。两态模型会把这种印成「✓ 杀死」配「没有任何测试变红」，
 * 同一屏自相矛盾，还照样计入全杀。
 */
export function classifyRun(code: number, failed: readonly string[]): RunVerdict {
	const survived = code === 0;
	const crashed = !survived && failed.length === 0;
	const note =
		failed.length > 0
			? `红 ${failed.length} 条：${failed[0]}`
			: survived
				? "没有任何测试变红"
				: `exit ${code} 但没有一条 (fail) —— 这是崩溃，不是断言抓住了`;
	return { survived, crashed, note };
}

/**
 * 退出码。7 单列是因为「--only 打错编号」与「全部通过」在旧版里完全不可区分。
 */
export function exitCodeFor(summary: {
	total: number;
	survived: number;
	crashed: number;
	stale: number;
}): number {
	if (summary.total === 0 && summary.stale === 0) return 7;
	if (summary.crashed > 0) return 6;
	if (summary.survived > 0) return 1;
	if (summary.stale > 0) return 2;
	return 0;
}

/**
 * 发布闸语境下的退出码：**「跑不了」不该拦住发布，「判据是空的」才该**。
 *
 * 区别是「重试能不能解决」：
 *   - 4（锁被占）/ 7（--only 打错）是**暂时或调用方**问题 → 降级成警告
 *   - 5（环境缺件）也是跑不了，但它排在 `bun test` 之后 —— 缺 node_modules 时
 *     `bun test` 已经先红了，这里降级不损失任何保护
 *   - 0 / 1 / 2 / 3 / 6 是**确定性**的质量结论 → 照旧硬失败
 *
 * 只给 `--gate` 用；普通调用仍走 `exitCodeFor`，因为人跑的时候需要知道「被占」而不是
 * 一个绿灯。
 */
export function gateExitCode(base: number): number {
	return base === 4 || base === 5 || base === 7 ? 0 : base;
}

/**
 * 启动自检。四种问题都会让结论静默失真：
 *   - 编号重复 → `--only Mxx` 一次跑两条，报告里出现同 id 相反结论
 *   - 锚点重复 → 两「条」变异实际是同一个，全杀数字虚高（M45/M47 就是这么混了几个月）
 *   - `file` 不存在 → 旧代码在 `originals.get(file)!` 抛 TypeError，进程以 exit 1 退出，
 *     被 README 解释成「有存活」，误导判读
 *   - **锚点在同文件里出现多次** → `base.replace()` 只改第一处（不是想钉的那一行），
 *     要么假杀要么假存活。需要多行上下文或独占子串。
 */
export function findMutantProblems(
	mutants: readonly MutantLike[],
	files: readonly string[],
	defaultFile: string,
	/** 目标文件的源码，按文件名索引。传了才做「锚点歧义」检查。 */
	sources?: Readonly<Record<string, string>>,
): string[] {
	const problems: string[] = [];
	const ids = new Set<string>();
	const anchors = new Map<string, string>();
	for (const m of mutants) {
		if (ids.has(m.id)) problems.push(`编号重复：${m.id}`);
		ids.add(m.id);

		const key = `${m.file ?? defaultFile}\u0000${m.from}\u0000${m.to}`;
		const prev = anchors.get(key);
		if (prev) problems.push(`锚点重复：${prev} 与 ${m.id} 改的是同一处`);
		else anchors.set(key, m.id);

		const file = m.file ?? defaultFile;
		if (!files.includes(file)) problems.push(`${m.id} 的 file「${file}」不在源文件列表里`);
		const text = sources?.[file];
		if (text && m.from) {
			const hits = text.split(m.from).length - 1;
			if (hits > 1) problems.push(`锚点歧义：${m.id} 的 from 在 ${file} 出现 ${hits} 次，replace 只会改第一处`);
			if (hits === 0) problems.push(`锚点过期：${m.id} 的 from 在 ${file} 找不到`);
		}
	}
	return problems;
}
