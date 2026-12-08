// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`transcript-index.ts —— 查某个子 agent 会话的转录索引\n用法：bun run transcript <sessionId> | bun run transcript --recent 20`);
	process.exit(0);
}

/**
 * 转写索引查询（`subagent-runs/_index.jsonl` 的读方）。
 *
 * 台账 `.out.json` 24h 就被 prune，而 pi 会话转写（一手证据：每次 toolCall 的完整
 * 参数、每条消息的毫秒时间戳）能活几个月。索引就是为了在 24h 之后还能把
 * sessionId 映射回转写文件。见 `extensions/subagent/runs.ts` 的 `INDEX_FILE` 注释。
 *
 * 用法：
 *   bun run transcript <sessionId>      # 查单个
 *   bun run transcript --recent 20      # 看最近 20 条（不知道 id 时用）
 */
import { lookupTranscript, readRuns } from "../extensions/subagent/runs.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const args = process.argv.slice(2);

function recent(limit: number): void {
	const dir = path.join(getAgentDir(), "subagent-runs");
	let files: string[] = [];
	try {
		files = fs.readdirSync(dir).filter((f) => f === "_index.jsonl" || /^_index\.\d+\.jsonl$/.test(f));
	} catch {
		console.log("(没有转写索引)");
		return;
	}
	const lines: string[] = [];
	for (const f of files.sort()) {
		try {
			lines.push(...fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean));
		} catch {
			/* 跳过 */
		}
	}
	for (const line of lines.slice(-limit)) {
		try {
			const e = JSON.parse(line) as { ts: string; sessionId: string; agent: string; transcriptPath: string };
			const ok = fs.existsSync(e.transcriptPath) ? "✓" : "✗ 已清理";
			console.log(`${e.ts}  ${e.sessionId}  ${e.agent}  ${ok}  ${e.transcriptPath}`);
		} catch {
			/* 坏行跳过 */
		}
	}
	// 目录在但一条索引都没有（功能刚上线 / 本机还没跑过终态）：说一句，别静默空输出。
	if (lines.length === 0) console.log("(索引还是空的 —— 还没有任务在终态时写入过；旧任务看台账)");
}

if (args[0] === "--recent") {
	recent(Math.max(1, Number(args[1] ?? 20) || 20));
} else if (args[0]) {
	const hit = lookupTranscript(args[0]);
	if (!hit) {
		// 索引没有（24h 内建的旧任务 / 从没落过终态）：回落到台账里找
		const run = readRuns().find((r) => r.sessionId === args[0]);
		console.log(run ? `台账里还有这条（status=${run.status}），但没有转写索引 —— 可能早于索引功能上线。` : "查不到这个 sessionId。");
		process.exit(1);
	}
	console.log(`ts:         ${hit.entry.ts}`);
	console.log(`agent:      ${hit.entry.agent}`);
	console.log(`cwd:        ${hit.entry.cwd}`);
	console.log(`transcript: ${hit.entry.transcriptPath}${hit.exists ? "" : "  （文件已被清理）"}`);
} else {
	console.log("用法：bun run transcript <sessionId>  |  bun run transcript --recent 20");
}
