// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`usage.ts —— 角色使用率：真活 vs 探针，看哪些角色从没被派过\n用法：无参数。--tiers 按生效 tier 分组。`);
	process.exit(0);
}

/**
 * 角色使用率统计。
 *
 * 台账（`~/.pi/agent/subagent-runs/*.json`）里每条派活都记了 `agent`，
 * 但原始数据分不清「真活」和「测试探针」——`worker` 被派 40 次全是
 * 「只回复 OK」「列出你工具里 mcp 开头的」这种验证机制的探针，一次真活都没有。
 * 混在一起看会得出「worker 是主力」的错误结论。
 *
 * 所以这个脚本先按任务文本做一次启发式分流：
 *   探针 = 「只回复 X」「回复 X」「列出你…工具」「sleep N」「记住这个暗号」…
 * 剩下的才算真活。
 *
 * 用途：判断哪个角色该删、该收窄、或者该改 description（长期没被选中
 * 往往不是「不需要」，而是「description 没让人想起它」）。
 *
 * 跑法：`bun scripts/usage.ts`
 */
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RUN_DIR = join(homedir(), ".pi/agent/subagent-runs");

interface Row {
	agent?: string;
	status?: string;
	task?: string;
	turns?: number;
	startedAt?: number;
	/** `--tiers` 用：已配的 tier 与它是否真在干活。 */
	tier?: string;
	thinkingLevel?: string;
	thinkingSource?: string;
}

/** 探针任务的典型开头。命中即视为「测机制」而不是「干活」。 */
const PROBE_PATTERNS = [
	/^只回复/,
	/^回复 [A-Z][A-Z0-9-]*$/,
	/^只列出你/,
	/^列出你/,
	/列出你工具列表/,
	/^用 bash 执行 (sleep|`?echo)/,
	/^记住这个暗号/,
	/^把你收到的/,
	/^用中文回复：多字节/,
	/^回答两件事，不要做别的：①你工具列表/,
	/^统计 .* 下每个 \.ts 文件有多少个 export/, // 我自己写的验证任务
	/^只报告一件事/,
];

const isProbe = (task: string): boolean => PROBE_PATTERNS.some((re) => re.test(task.trim()));

const rows: Row[] = [];
for (const f of readdirSync(RUN_DIR)) {
	if (!f.endsWith(".json") || f.endsWith(".out.json") || f.startsWith("_errors")) continue;
	try {
		const d = JSON.parse(readFileSync(join(RUN_DIR, f), "utf-8")) as Row;
		if (d && typeof d.agent === "string") rows.push(d);
	} catch {
		/* 坏台账跳过 */
	}
}

type Agg = { real: number; probe: number; failed: number; turns: number[] };
const byAgent = new Map<string, Agg>();
for (const r of rows) {
	const a = byAgent.get(r.agent!) ?? { real: 0, probe: 0, failed: 0, turns: [] };
	if (isProbe(r.task ?? "")) a.probe++;
	else {
		a.real++;
		a.turns.push(r.turns ?? 0);
		if (r.status === "failed") a.failed++;
	}
	byAgent.set(r.agent!, a);
}

const median = (xs: number[]): number => {
	if (!xs.length) return 0;
	const s = [...xs].sort((x, y) => x - y);
	return s[Math.floor(s.length / 2)];
};

const entries = [...byAgent.entries()].sort((a, b) => b[1].real - a[1].real || b[1].probe - a[1].probe);

// `--tiers`：给「按实测中位轮次定 tier」提供当天的取数依据。台账只留 24h，
// 所以这是一次快照，不是长期画像 —— 结论要连同日期一起记。
const TIER_EDGES: Array<[number, string]> = [
	[5, "light"],
	[20, "normal"],
	[40, "heavy"],
	[Number.POSITIVE_INFINITY, "deep"],
];
const suggestTier = (median: number): string => TIER_EDGES.find(([edge]) => median < edge)?.[1] ?? "deep";

if (process.argv.includes("--tiers")) {
	const configured = new Map<string, string>();
	for (const r of rows) if (r.agent && r.tier) configured.set(r.agent, r.tier);
	console.log(`台账 ${rows.length} 条（24h 窗口，取数即快照）\n`);
	console.log("角色                              真活  中位轮次  建议tier  已配tier");
	console.log("─".repeat(74));
	for (const [agent, a] of entries) {
		// 零真活的不给建议：`median([])` 是 0，会把它印成 `light`，而页脚同时写着
		// 「没有真活记录的角色不参与分档」—— 自相矛盾，且会诱导人给没跑过的角色配档。
		if (a.real === 0) continue;
		const med = median(a.turns);
		console.log(
			`${agent.padEnd(32)} ${String(a.real).padStart(4)} ${String(med).padStart(9)}  ${suggestTier(med).padEnd(8)}  ${configured.get(agent) ?? "-"}`,
		);
	}
	console.log("\n只有探针、零真活：无真活记录的角色不参与分档（没有行为数据，猜出来的档位没有依据）。");
	process.exit(0);
}

console.log(`台账 ${rows.length} 条\n`);
console.log("角色                              真活  探针  失败  中位轮次");
console.log("─".repeat(66));
for (const [agent, a] of entries) {
	const flag = a.real === 0 ? "  ← 只有探针" : "";
	console.log(
		`${agent.padEnd(32)} ${String(a.real).padStart(4)} ${String(a.probe).padStart(5)} ${String(a.failed).padStart(5)} ${String(median(a.turns)).padStart(8)}${flag}`,
	);
}

const neverReal = entries.filter(([, a]) => a.real === 0).map(([n]) => n);
const neverUsed = rows.length
	? [
			...new Set(
				readdirSync(join(homedir(), ".pi/agent/agents"), { withFileTypes: true })
					.filter((d) => d.isDirectory())
					.flatMap((d) =>
						readdirSync(join(homedir(), ".pi/agent/agents", d.name))
							.filter((f) => f.endsWith(".md"))
							.map((f) => `${d.name}/${f.replace(/\.md$/, "")}`),
					),
			),
		].filter((k) => !byAgent.has(k.split("/")[1]) && !byAgent.has(k))
	: [];

console.log(`\n只有探针、零真活：${neverReal.length ? neverReal.join(", ") : "无"}`);
console.log(`从未被派过：${neverUsed.length} 个角色（分布在 ${new Set(neverUsed.map((k) => k.split("/")[0])).size} 个团队）`);
