/**
 * 同批同角色重复报警（刀 0c）。
 *
 * 用户现场：本来派 3 个，某个角色写了两遍 → 起 4 个进程。
 * `recentDuplicateHint` 只查历史 done，查不到「同一批里的两个槽位」，这里补上那一格。
 * 独立文件：职责与 kill 无关，共处一个文件只为共用测试（评审 S 级指出）。
 */

/** 角色名取短名 —— 台账规范 key 与调用方裸名混用时也能对上（与 runs.ts 同口径）。 */
function shortName(name: string): string {
	return name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
}

/**
 * 同批里同一角色出现几次。只提示不拒绝 —— 盲审 / 盲比取独立样本是正当用法。
 */
export function batchDuplicateWarning(
	tasks: readonly { agent: string; task?: string }[],
): string | null {
	const slots = new Map<string, number[]>();
	tasks.forEach((t, i) => {
		const key = shortName(t.agent);
		const arr = slots.get(key) ?? [];
		arr.push(i + 1);
		slots.set(key, arr);
	});
	const dups = [...slots.entries()].filter(([, v]) => v.length > 1);
	if (dups.length === 0) return null;
	const parts = dups.map(([name, v]) => `「${name}」出现在 ${v.map((n) => `槽 ${n}`).join(" / ")}`);
	return (
		`⚠ 本批同一角色被派了多次：${parts.join("；")}。` +
		`若是有意取独立样本（盲审 / 盲比）忽略这条；否则这是重复派出，会多起进程并可能写同一份文件。`
	);
}
