/**
 * 渲染层：把 `details` 变成 TUI 组件。
 *
 * 官方契约要求「Keep tool and event behavior independent from rendering so
 * non-interactive modes remain functional」。这一层物理上拿不到派活逻辑，
 * 行为文件也拿不到 TUI 组件 —— 靠 import 图而不是靠人守。
 *
 * 注意：`describeFailure` / `withResumeRef` **不在**这里。它们生成的是
 * model-facing content（进 `content[0].text`），搬进来会让行为反向依赖渲染。
 */
import * as os from "node:os";
import { Container, Markdown, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import { type AgentScope } from "./agents.ts";
import { seqOf } from "./board.ts";
import type { RunStatus } from "./runs.ts";
import { type SingleResult, type SubagentDetails, type UsageStats, formatMillis, getFinalOutput, isFailedResult } from "./result.ts";
import { formatReadLineRange } from "@earendil-works/pi-coding-agent";
import { t } from "./lang.ts";

export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}


export function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
	thinking?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	// 档位紧跟在模型后面（`flash-all:high` 的紧凑写法**不采用**：模型 id 本身含冒号，
	// 会与 `splitThinkingSuffix` 的 lastIndexOf(":") 打架）。
	if (thinking) parts.push(`·${thinking}`);
	return parts.join(" ");
}

/**
 * 整批的完成时刻与墙钟。
 *
 * 并发成员是**同时**跑的，总耗时取首尾差而不是求和 —— 三个各 10 分钟的
 * parallel 任务求和会印出「30 分钟」，比不给更误导人。chain 串行、single 单发
 * 用同一个公式也成立，所以不按模式分支。
 *
 * 措辞必须跟成败一致：印「完成」而实际是 `stop=error`，和那次渲染缺陷
 * 把 401 渲染成绿勾是同一个病。部分失败给 `2/5 失败`，全批失败才说「失败」。
 *
 * 分母用 `exitCode !== -1` 而不是 `finishedAt != null`：`failureResult()`（派错
 * 角色 / cwd 不存在 / 并发超限）是 `exitCode: 1` 但**不写 finishedAt** 的早失败，
 * 拿 finishedAt 当分母会把它们整条踢掉 —— 结果是「✗ 1/2 steps」旁边印「完成」。
 * 首尾时间仍只取有 `finishedAt` 的项（早失败的结束时刻未记录）。
 */
export function finishLine(results: SingleResult[]): string {
	let start = Number.POSITIVE_INFINITY;
	let end = Number.NEGATIVE_INFINITY;
	for (const r of results) {
		if (r.finishedAt == null) continue;
		start = Math.min(start, r.elapsedMs != null ? r.finishedAt - r.elapsedMs : r.finishedAt);
		end = Math.max(end, r.finishedAt);
	}
	if (!Number.isFinite(start) || !Number.isFinite(end)) return "";
	const done = results.filter((r) => r.exitCode !== -1);
	const failed = done.filter(isFailedResult).length;
	const label =
		failed === 0
			? t("完成", "完成", "done")
			: failed === done.length
				? t("失败", "失敗", "failed")
				: t(`${failed}/${done.length} 失败`, `${failed}/${done.length} 失敗`, `${failed}/${done.length} failed`);
	const d = new Date(end);
	const clock = [d.getHours(), d.getMinutes(), d.getSeconds()]
		.map((n) => String(n).padStart(2, "0"))
		.join(":");
	return `${clock} ${label} · ${t("耗时", "耗時", "took")} ${formatMillis(end - start)}`;
}


export function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}


export type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };


export function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}


/**
 * 折叠态：结论在前，轨迹在后。
 *
 * 以前只渲染「轨迹最后 N 条、每条前 3 行」—— 能看到结论纯属运气（子 agent 最后一步
 * 恰好是文本）。最后一步是工具调用时，折叠态里只有一串 grep，主 agent 和人都不知道
 * 它得出了什么。这里直接取 finalOutput，工具轨迹压成最后两条。
 */
export function renderCollapsedRun(
	r: SingleResult,
	theme: any,
	headLines = 6,
	toolCallLimit = 2,
	pendingLabel = "(running...)",
): string {
	const finalOutput = getFinalOutput(r.messages);
	const toolCalls = getDisplayItems(r.messages).filter(
		(item): item is Extract<DisplayItem, { type: "toolCall" }> => item.type === "toolCall",
	);
	let text = "";
	if (finalOutput) {
		const lines = finalOutput.split("\n");
		text += `\n${theme.fg("toolOutput", lines.slice(0, headLines).join("\n"))}`;
		if (lines.length > headLines) {
			text += `\n${theme.fg("muted", `... 其余 ${lines.length - headLines} 行，Ctrl+O 展开`)}`;
		}
	} else if (r.exitCode === -1) {
		text += `\n${theme.fg("muted", pendingLabel)}`;
	} else if (toolCalls.length === 0) {
		text += `\n${theme.fg("muted", "(no output)")}`;
	}
	if (toolCalls.length > 0) {
		const tail = toolCalls.slice(-toolCallLimit);
		text += `\n${tail
			.map((t) => theme.fg("muted", "→ ") + formatToolCall(t.name, t.args, theme.fg.bind(theme)))
			.join("\n")}`;
	}
	return text;
}

export function renderSubagentCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// 并行步没有 task/agent，用成员数与角色名单代替（早先这里直接 .replace 会抛 TypeError）
					const stepLabel = step.tasks
						? `${step.tasks.length} ${t("并发", "並行", "in parallel")} (${step.tasks.map((task) => task.agent).join(", ")})`
						: String(step.agent ?? "?");
					const cleanTask = (step.task ?? "").replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", stepLabel) +
						(step.tasks ? "" : theme.fg("dim", ` ${preview}`));
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		}

export function renderSubagentResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();
			// 后台派活的占位结果永远 exitCode=-1，不能被念成「running...」——
			// 它不会变，只会等一条新消息把结果推回来。
			const backgroundLabel = details.background
				? t("（已派出，完成时会主动推回结果）", "（已派出，完成時會主動推回結果）", "(dispatched; result arrives later)")
				: "(running...)";
			// P5 的第三处口径：**排队中的成员也不能被念成 running**。
			// 标题那行改了、这里没改的那一版，实测界面上并排出现
			// 「0 running, 2 排队」与两行「(running...)」—— 自相矛盾。
			const renderRun = (r: SingleResult, headLines: number) =>
				renderCollapsedRun(
					r,
					theme,
					headLines,
					2,
					// background 优先：它的占位不会更新，说「排队中」等于说「没起来」
					r.exitCode === -1 && r.queued && !details.background
						? t("（排队中，等前面的让出并发槽）", "（排隊中，等前面的讓出並行槽）", "(queued; waiting for a slot)")
						: backgroundLabel,
				);

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				// 后台占位：不是成功也不是失败，别打绿勾。
				const isPending = details.background === true && r.exitCode === -1;
				const icon = isPending
					? theme.fg("dim", "·")
					: isError
						? theme.fg("error", "✗")
						: theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						// 后台占位没有 messages，展开后不能谎报「无输出」。
						container.addChild(new Text(theme.fg("muted", isPending ? backgroundLabel : "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = [formatUsageStats(r.usage, r.model, r.thinkingLevel), finishLine([r])].filter(Boolean).join(" · ");
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				text += renderRun(r, isError ? 3 : 6);
				const usageStr = [formatUsageStats(r.usage, r.model, r.thinkingLevel), finishLine([r])].filter(Boolean).join(" · ");
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]) => {
				const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				// 用 isFailedResult 而不是 exitCode：子 agent 可能内部消化了 API 错误
				// （assistant 消息带 errorMessage、进程正常退出 0），行为侧判失败但这里会显示全绿。
				const successCount = details.results.filter((r) => !isFailedResult(r)).length;
				// 链上还有没跑的步就不敲定结局 —— 否则第 1 步跑完就印「完成」、打绿勾、写 1/1。
				const totalSteps = details.totalSteps ?? details.results.length;
				const reachedEnd =
					details.totalSteps == null || Math.max(0, ...details.results.map((r) => r.step ?? 0)) >= details.totalSteps;
				const failed = details.results.some(isFailedResult);
				// 中途失败也要印时间：失败恰恰是最想知道「死在哪一刻、跑了多久」的场景。
				const timed = reachedEnd || failed ? finishLine(details.results) : "";
				const icon = reachedEnd
					? failed
						? theme.fg("error", "✗")
						: theme.fg("success", "✓")
					: failed
						? theme.fg("error", "✗")
						: theme.fg("warning", "⏳");
				const stepsLabel = `${successCount}/${totalSteps} steps`;

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", stepsLabel),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = !isFailedResult(r) ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model, r.thinkingLevel);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = [formatUsageStats(aggregateUsage(details.results)), timed].filter(Boolean).join(" · ");
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", stepsLabel);
				for (const r of details.results) {
					const rIcon = !isFailedResult(r) ? theme.fg("success", "✓") : theme.fg("error", "✗");
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					text += renderRun(r, 4);
				}
				const usageStr = [formatUsageStats(aggregateUsage(details.results)), timed].filter(Boolean).join(" · ");
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const placeholders = details.results.filter((r) => r.exitCode === -1).length;
				// P5：排队 ≠ 在跑。并发默认 2，派 4 个时后 2 个还没 spawn —— 都画成 ⏳
				// 会让人以为 4 个都在跑（或反过来以为漏派了）。
				// 注意：background 批次的 `onUpdate` 是 undefined（绑在已结束的 toolCallId 上），
				// 占位永不更新 —— 所以它不走 running/queued 这套计数，`isPending` 分支直接说
				// 「已派出 N 个」。下面的图标/正文那几处仍要排除 background（它们对所有成员都跑）。
				const queuedCount = details.results.filter((r) => r.exitCode === -1 && r.queued).length;
				const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
				const failCount = details.results.filter((r) => r.exitCode !== -1 && isFailedResult(r)).length;
				// 后台派活的占位结果永远 exitCode=-1，不能算成「正在跑」——
				// 它不会自己变，只在结果被推回来时才有新消息。
				const isPending = details.background === true && placeholders > 0;
				const isRunning = !details.background && placeholders > 0;
				// 还在跑就不敲定结局：展开态也没有别的地方挡着它。
				const timed = isRunning ? "" : finishLine(details.results);
				const icon = isPending
					? theme.fg("dim", "·")
					: isRunning
						? theme.fg("warning", "⏳")
						: failCount > 0
							? theme.fg("warning", "◐")
							: theme.fg("success", "✓");
				// 抢占：不是「已派出」也不是「全跑完了」—— 是「转后台，剩余会推回」。
				// 不单独说这句的话，用户看到的是 `0/1 tasks`（像失败）或
				// 「已派出」（像从没开始过）。
				const status = details.preempted
					? t(
							`用户发消息，已转后台（${successCount + failCount} 完成 / ${placeholders} 运行中，剩余会推回）`,
							`使用者傳訊，已轉後台（${successCount + failCount} 完成 / ${placeholders} 執行中，剩餘會推回）`,
							`preempted by user message; moved to background (${successCount + failCount} done / ${placeholders} running, rest arrives later)`,
						)
					: isPending
						? t(`已派出 ${placeholders} 个，完成时自动推回`, `已派出 ${placeholders} 個，完成時自動推回`, `${placeholders} dispatched; results arrive later`)
						: isRunning
							? `${successCount + failCount}/${details.results.length} done, ${placeholders - queuedCount} running` +
								(queuedCount > 0 ? t(`, ${queuedCount} 排队`, `, ${queuedCount} 排隊`, `, ${queuedCount} queued`) : "")
							: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = isFailedResult(r) ? theme.fg("error", "✗") : theme.fg("success", "✓");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model, r.thinkingLevel);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = [formatUsageStats(aggregateUsage(details.results)), timed].filter(Boolean).join(" · ");
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						// P5：排队中的（并发池还没轮到）用不同字形 —— 不能画成「在跑」。
						// background 不走这条：它的 queued 是「还没起来」的旧快照，
						// 画成排队比画成已派出更误导（见计数处注释）。
						r.exitCode === -1 && r.queued && !details.background
							? theme.fg("muted", "·")
							: r.exitCode === -1
								? theme.fg("warning", "⏳")
								: isFailedResult(r)
									? theme.fg("error", "✗")
									: theme.fg("success", "✓");
					const displayItems = getDisplayItems(r.messages);
					const queuedTag =
						r.exitCode === -1 && r.queued && !details.background
							? theme.fg("muted", t(" · 排队", " · 排隊", " · queued"))
							: "";
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}${queuedTag}`;
					// 折叠视图也要能看出挂在哪：一行原因，不是只有个 ✗
					if (isFailedResult(r)) {
						const why = r.stopReason === "timeout" ? "timeout" : r.stopReason === "aborted" ? "aborted" : `exit ${r.exitCode}`;
						const step = r.lastTool ? ` @ ${r.lastTool}` : "";
						text += theme.fg("dim", ` (${why}${step})`);
					}
					text += renderRun(r, isFailedResult(r) ? 3 : 6);
				}
				if (!isRunning) {
					const usageStr = [formatUsageStats(aggregateUsage(details.results)), timed].filter(Boolean).join(" · ");
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		}

/**
 * 状态字形。**字形承担状态，颜色只做辅助** —— 无色终端、色弱、`pi -p` 的纯文本里
 * 都还剩信息。选这五个是因为它们都是 1 列宽（`visibleWidth` 实测），换 emoji 人头会崩：
 * `👨‍💻` pi 算 2 列，但终端不支持 ZWJ 时会渲染成 4+ 列，整行错位。
 */
export const STATUS_GLYPH: Record<RunStatus, string> = {
	running: "●",
	done: "✓",
	recovered: "↻",
	failed: "✗",
	cancelled: "⊘",
};

/** 卡住时的字形。`stuck` 不是台账状态而是算出来的视图，所以没有对应的 record 值。 */
export const STUCK_GLYPH = "◐";

/**
 * `subagent_status` 的排序：**卡住 > 还在跑 > 已结束（新的在前）**。
 *
 * `readRuns` 只按 `updatedAt` 倒序 —— 一条静默 80 分钟的任务会沉到列表底部，
 * 而它恰恰是唯一需要人动手的那条。这里按「要不要我管」重排一次。
 */
export function sortRunsForDisplay<T extends { sessionId: string; status: string; updatedAt: number }>(
	runs: readonly T[],
	stuckIds: ReadonlySet<string>,
): T[] {
	const rank = (r: T) => (stuckIds.has(r.sessionId) ? 0 : r.status === "running" ? 1 : 2);
	return [...runs].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
}

/** 一行为什么这么排：状态 + 序号 + 名字 + 耗时 + 动态尾部 + sessionId。 */
export interface RunRowInput {
	sessionId: string;
	agent: string;
	status: string;
	boardSlot?: string;
	elapsed: string;
	/** 已算好的动态尾部（`bash · 3轮/5工具` / `idle 6m · 3轮/2工具` / `stopReason · 5轮`） */
	tail: string;
	stuck: boolean;
}

/**
 * 每个任务的第一行 —— 也是**唯一**必出的一行。
 *
 * 批内序号取自黑板槽位（`worker#2` → `2`）：同批两个 `worker` 靠它区分。
 * 没有板（single / chain 单角色步）就是 `-`，那本来就没有「第几个」的概念。
 */
export function renderRunHeadRow(i: RunRowInput): string {
	const glyph = i.stuck ? STUCK_GLYPH : (STATUS_GLYPH[i.status] ?? "?");
	const seq = seqOf(i.boardSlot);
	// 台账 `agent` 是规范 key（team/name）；行头取短名，21+ 字符的全名会把行宽挤爆。
	// 完整团队归属看 `subagent_list`，不在这里重复。
	const shortName = i.agent.includes("/") ? i.agent.slice(i.agent.lastIndexOf("/") + 1) : i.agent;
	return `${glyph}${seq} ${shortName}  ${i.elapsed}  ${i.tail}  ${i.sessionId}`;
}

/**
 * 「范围」行该不该出现。
 *
 * 只在**声明过**或**还在跑**时出现：跑完又没声明的行挂「未声明（无限制）」是恒定噪声，
 * 一次 status 会把它重复二十遍；而**健康在跑**的那条必须标 —— 不参与写冲突判定的
 * 恰恰是它们。注意不能用 `stuck`：`isStuckNow` 第一行就把非 running 挡掉了，stuck 是
 * running 的真子集，健康在跑的那条会漏。
 */
export function shouldShowScope(status: string, hasScope: boolean): boolean {
	return hasScope || status === "running";
}

/**
 * `subagent_status` 默认只看**本会话**派出的任务。
 *
 * 台账是全局的（`~/.pi/agent/subagent-runs/`）、24 小时、跨进程跨项目。`status` 要回答的
 * 是「**我**这次在等哪些活」，不是「这台机器今天跑过什么」—— 不隔离的话，新开一个窗口
 * 就会看到上个会话的一百多条完成 + 一堆早已没意义的失败（大多只是角色名拼错）。
 *
 * 两条边界：
 * - `parentId` 拿不到（非交互运行时没有 sessionManager）时**全留**。宁可多显示，
 *   也不能因为拿不到 id 就把用户所有任务藏起来 —— 那会让人以为派活失败了。
 * - 老记录没有 `parentSessionId`，于是被滤掉。这不是 bug，是免费的历史清理。
 */
export function filterRunsForSession<T extends { parentSessionId?: string }>(
	runs: readonly T[],
	parentId: string | undefined,
	all: boolean | undefined,
): T[] {
	if (all || !parentId) return [...runs];
	return runs.filter((r) => r.parentSessionId === parentId);
}

/**
 * 渲染 `subagent_status` 一条任务需要的最小记录形状（`RunRecord` 的结构子集）。
 * 不含 `tail` / `stuck` —— 那两个由 `renderStatusBlock` 自己算，调用方传不传都不该能覆盖。
 */
export interface StatusRowRun {
	sessionId: string;
	agent: string;
	status: string;
	boardSlot?: string;
	elapsed: string;
	task: string;
	cwd: string;
	turns: number;
	toolCalls: number;
	lastTool?: string;
	/** 最近一次事件时刻（存活判据）。老台账回落时 `lastTool` 非空 = 该工具开始时刻，用来印已跑时长；新台账取 `inflightTools[].startedAt`（D3b）。 */
	lastEventTs?: number;
	/** D3b：在跑的每个工具（只给显示用，经 `runningToolOf` 读）。 */
	inflightTools?: readonly { name: string; startedAt: number }[];
	updatedAt?: number;
	stopReason?: string;
	background?: boolean;
	stuckAt?: number;
	summary?: string;
	writeScope?: string[];
	/** 因「还在干活」续了几轮。>0 = 跑超了声明预算。 */
	extended?: number;
	/** 只读派活（write / edit 已从子进程摘掉）。 */
	readOnly?: boolean;
	/** 档位与来源：只看档位看不出是用户传的、配置 tier 算的、还是续跑沿用的。 */
	thinkingLevel?: string;
	thinkingSource?: string;
	tier?: string;
}

export interface StatusRowCtx {
	now: number;
	/** `sessionId` → `{ stuck, idleMs }`，由 `stuckInfo` 预先算好（排序也用它，别算两遍）。 */
	stuckOf: ReadonlyMap<string, { stuck: boolean; idleMs: number }>;
	formatElapsed: (ms: number) => string;
	scopeList: (scope: string[] | undefined) => string[] | undefined;
}

/**
 * 一条任务的完整块（2–6 行）。
 *
 * 抽成纯函数不是为了好看，是因为**这里曾经三种变异全部存活**：
 * 去掉 agent 名、去掉「后台完成行不挂续跑命令」的判据、把 `all` 参数写死 —— 没有一个
 * 测试变红。字符串拼装的正确性只能靠"把完整输出断死"来保，而 `startsWith` 断不死。
 */
export function renderStatusBlock(r: StatusRowRun, ctx: StatusRowCtx): string {
	const stuck = ctx.stuckOf.get(r.sessionId) ?? { stuck: false, idleMs: 0 };
	const tool = runningToolOf(r);
	// 第一行要显示的最关键动态信息，按状态取 —— 一屏扫过去靠它判断
	// 「在推进 / 卡住 / 结束了」。
	const tail = stuck.stuck
		// 卡住时点名挂着的那个工具（`runningToolOf`：并行时 `lastTool` 已被 end(A) 清掉，取在跑的那个；纯静默/模型卡住时为空）—— 点名它，
		// 否则「卡了 7 分钟」还得另去告警/feed 里找是哪一步卡的。
		? `idle ${ctx.formatElapsed(stuck.idleMs)}${tool ? ` · 卡在 ${tool.name}` : ""} · ${r.turns}轮/${r.toolCalls}工具`
		: r.status === "running"
			? `${tool ? `${tool.name} ${ctx.formatElapsed(Math.max(0, ctx.now - (tool.startedAt ?? r.updatedAt ?? ctx.now)))} · ` : ""}${r.turns}轮/${r.toolCalls}工具`
			: r.status === "failed"
				? `${r.stopReason ?? "error"} · ${r.turns}轮`
				: `${r.turns}轮/${r.toolCalls}工具`;
	const lines = [
		renderRunHeadRow({
			sessionId: r.sessionId,
			agent: r.agent,
			status: r.status,
			boardSlot: r.boardSlot,
			elapsed: r.elapsed,
			tail,
			stuck: stuck.stuck,
		}),
	];
	// 任务预览压平换行：模型把 sessionId 映射回「哪件活」的唯一线索，不能砍。
	const flat = r.task.replace(/\s+/g, " ");
	lines.push(`  任务: ${flat.length > 80 ? `${flat.slice(0, 80)}...` : flat}`);
	// 曾卡过是历史事实；完成后仍能看出来（stuckAt 已落盘）。
	if (r.stuckAt && !stuck.stuck) lines.push(`  曾卡住: ${ctx.formatElapsed(ctx.now - r.stuckAt)} 前检出`);
	const scope = ctx.scopeList(r.writeScope);
	if (shouldShowScope(r.status, !!scope)) {
		lines.push(`  范围: ${scope ? scope.join(", ") : "未声明（无限制）"}`);
	}
	// 续命是台账里唯一能解释「为什么跑得比声明的久」的字段。
	if (r.extended) lines.push(`  续命: ${r.extended} 轮（已超声明预算）`);
	// 档位 + 来源同印：`high` 单独一个值回答不了「为什么是 high」。
	if (r.thinkingLevel) {
		const from = [r.tier, r.thinkingSource].filter(Boolean).join("/");
		lines.push(`  档位: ${r.thinkingLevel}${from ? ` (${from})` : ""}`);
	}
	if (r.readOnly) lines.push("  只读: write / edit 已摘");
	if (r.summary) lines.push(`  输出: ${r.summary.replace(/\s+/g, " ")}`);
	// 续跑命令只给**还能续**的（卡住 / 失败 / 在跑），后台批跑完的不再挂 ——
	// 一批 8 个完成的行各带一条 60+ 字符不可复制的命令，是纯噪声。
	// 但**前台**任务保留：`cwd` 在别处没有第二次出现，而 `subagent_continue`
	// 的 cwd 必须一致，否则 pi 静默新建空会话（丢上下文，比噪声贵得多）。
	const canResume = stuck.stuck || r.status === "running" || r.status === "failed" || r.status === "cancelled" || !r.background;
	if (r.sessionId && r.cwd && canResume) {
		lines.push(
			`  续跑: subagent_continue({ sessionId: "${r.sessionId}", cwd: "${r.cwd}", agent: "${r.agent}", task: "..." })`,
		);
	}
	return lines.join("\n");
}

/** `subagent_status` 的头部计数。卡住是算出来的，所以单独传。 */
export function renderStatusHeader(
	counts: { running: number; done: number; recovered: number; failed: number; cancelled: number },
	stuckCount: number,
): string {
	const head = [`${counts.running} 运行中`, `${counts.done} 完成`];
	if (counts.recovered) head.push(`${counts.recovered} 恢复`);
	if (counts.failed) head.push(`${counts.failed} 失败`);
	if (counts.cancelled) head.push(`${counts.cancelled} 已取消`);
	if (stuckCount) head.push(`${stuckCount} 卡住`);
	return `子任务: ${head.join(" / ")}`;
}

/**
 * 每个角色一个稳定的 256 色。
 *
 * **颜色给身份，字形给状态** —— 两个通道各管一件事，不打架：颜色一眼分辨「这是谁」，
 * 字形（`● ◐ ✓ ✗`）承担状态，所以色弱 / 无色终端 / `pi -p` 的纯文本里信息不丢。
 *
 * 用 raw ANSI 而不是 theme 的原因：`setStatus` 只吃字符串，`ctx.ui.setWidget` 的
 * factory 形式才拿得到 theme。256 色取中间亮度，深浅主题都读得出来；代价是换主题时
 * 颜色不跟随（可接受 —— 它表达的是身份而不是语义）。
 *
 * 8 个色相已经够区分同时并发的 2–4 个任务；同色只会在 8 个以上同时跑时出现，
 * 那时字形与序号仍然能区分。
 */
const AGENT_COLORS = [208, 39, 141, 84, 214, 203, 45, 170] as const;

/**
 * 角色名 → 稳定的 256 色号。同一个角色永远同一个颜色（跨会话也一样）。
 *
 * 用 FNV-1a 而不是 `(h * 31 + c) | 0` 那种写法：8 是 2 的幂，`31 ≡ 7 (mod 8)` 时
 * 短名字的低位扩散不够 —— 实测那种写法下 `worker`/`verifier` 撞成同色，8 个常见角色
 * 只剩 4 种颜色。FNV-1a 在 137 个真实角色名上铺满 8 色（最大桶 25/137）。
 *
 * 注：颜色只是身份提示，撞色无害（字形与序号仍能区分），所以这里不追求完美哈希。
 */
export function agentColor(agent: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < agent.length; i++) {
		h ^= agent.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return AGENT_COLORS[(h >>> 0) % AGENT_COLORS.length]!;
}

/** 用角色的颜色包一个字形。结尾重置，避免把颜色渗给同行的其它扩展。 */
function colored(agent: string, glyph: string): string {
	return `\x1b[38;5;${agentColor(agent)}m${glyph}\x1b[0m`;
}

/**
 * D3b：此刻该印的那个工具（名字 + 起点）。footer 焦点段与 status 详情行**共用**，口径不分叉。
 *
 * 并行时 `end(A)` 会清 `lastTool`，而 B 还在跑 —— 只看 `lastTool` 会印「思考中」，把
 * 「工具挂死」唯一的人眼信号删掉。有 `inflightTools` 就取**最早开始**的那个（最可能是挂住的），
 * 时长用它自己的起点，**不用 `lastEventTs`**（那是存活判据，任何事件都会刷新它）。
 * 老台账没有 `inflightTools` → 回落 `lastTool + lastEventTs`（原不变量：`render.ts` 字段注释）。
 */
export function runningToolOf(r: {
	lastTool?: string;
	lastEventTs?: number;
	updatedAt?: number;
	inflightTools?: readonly { name: string; startedAt: number }[];
}): { name: string; startedAt?: number } | undefined {
	const list = r.inflightTools;
	if (list?.length) return list.reduce((a, b) => (b.startedAt < a.startedAt ? b : a));
	return r.lastTool ? { name: r.lastTool, startedAt: r.lastEventTs ?? r.updatedAt } : undefined;
}

/**
 * footer 那一段"正在动的证据"。
 *
 * footer 只有一行、还要和 git branch / context 用量抢位置，所以**只装一条**。
 * 挑谁很重要：
 * - **卡住的优先**。那是唯一需要人动手的状态，而它恰恰在「只看计数」时完全看不见
 *   （计数在 20 分钟里一直是 `2 运行中` 一个像素不变 —— 这是「灯不亮」的物理问题）。
 * - 否则取**最近有活动**的那条：`lastTool` 一变就说明它在推进。
 * - 动画解决不了这件事：动画表达的是「UI 在刷新」，卡死的进程动画照样转。
 */
export function statusFocus(
	running: readonly {
		agent: string;
		lastTool?: string;
		turns: number;
		sessionId: string;
		lastEventTs?: number;
		updatedAt: number;
		/** 收到过子进程事件（`RunRecord.heardEvent`）：有它就不算冷启动 */
		heardEvent?: boolean;
		thinkingLevel?: string;
		/** D3b：在跑的每个工具（只给显示用）。 */
		inflightTools?: readonly { name: string; startedAt: number }[];
	}[],
	stuckOf: ReadonlyMap<string, { stuck: boolean; idleMs: number }>,
	formatElapsed: (ms: number) => string,
	maxAgentCols = 16,
	now = Date.now(),
): string | undefined {
	if (running.length === 0) return undefined;
	const stuckOne = running.find((r) => stuckOf.get(r.sessionId)?.stuck);
	const pick = stuckOne ?? [...running].sort((a, b) => (b.lastEventTs ?? b.updatedAt) - (a.lastEventTs ?? a.updatedAt))[0];
	if (!pick) return undefined;
	// 台账 `agent` 是规范 key（team/name），显示取短名：16 列预算装不下 21+ 字符的全名，
	// 硬塞会把区分角色的尾部截掉（`pi-dev-team/revi…`）。同团队同名才需要前缀，
	// 而状态栏一次只显示一条，短名足够。
	const displayAgent = pick.agent.includes("/") ? pick.agent.slice(pick.agent.lastIndexOf("/") + 1) : pick.agent;
	// agent 名可能是 `example-extremely-long-agent-name-lead`（38 字符），截断按**显示宽度**
	// 而不是 length —— 中文与全角字符占 2 列，用 length 会把整段挤歪。
	const name = truncateToWidth(displayAgent, maxAgentCols, "…");
	if (stuckOne) {
		return `${colored(displayAgent, STUCK_GLYPH)} ${name} ${t("卡", "卡", "stuck")} ${formatElapsed(stuckOf.get(stuckOne.sessionId)!.idleMs)}`;
	}
	// `runningToolOf` 为空（`lastTool` 空、也没有在跑的 `inflightTools`）有**三种**含义：
	// 真冷启动（子进程还没吐过任何东西）、首轮模型正在生成（事件已在流，但 turns 还没 ++）、
	// 刚跑完工具等下一轮（≥1 轮）。前两种混成一句「启动中」，整个任务期间就都在说启动中
	// （焦点恰好总落在刚结束工具、活动最新的那条）。首轮那一半看 `heardEvent`：
	// 不能拿 `lastEventTs` 与 `startedAt` 相比 —— 那对是存活判据，续跑时必然不等。
	const heard = pick.heardEvent === true;
	// 工具名与起点取自 `runningToolOf`（D3b：并行时 `end(A)` 后仍是 B 的名字与 B 自己的起点；
	// 老台账回落 `lastTool + lastEventTs`）。**时长必须印出来**：一个挂了 15 分钟的 bash 和正常长构建
	// 在其它字段上完全一样，人眼只能靠「这个数字不该这么大」发现。
	const tool = runningToolOf(pick);
	const toolFor = tool
		? ` ${formatElapsed(Math.max(0, now - (tool.startedAt ?? pick.updatedAt)))}`
		: "";
	const tail = tool
		? `${tool.name}${toolFor}`
		: pick.turns > 0
			? t(`思考中 ${pick.turns} 轮`, `思考中 ${pick.turns} 輪`, `thinking, turn ${pick.turns}`)
			: heard
				? t("思考中", "思考中", "thinking")
				: t("启动中", "啟動中", "starting");
	// 档位只在**单跑**焦点态显示：并行态各成员档位可能不同，焦点段只装得下一条，
	// 挑一个印出来等于给整批贴错标签。
	const lv = running.length === 1 && pick.thinkingLevel ? ` ${pick.thinkingLevel}` : "";
	return `${colored(displayAgent, STATUS_GLYPH.running!)} ${name} ${tail}${lv}`;
}

/**
 * 状态栏轮询要不要继续（P4）。
 *
 * `watchStatusForAWhile` 的 stop timer 到点就停轮询，而**卡住期间的 refresher
 * 正是靠这个轮询在跑** —— 没有事件就没有 `refreshStatusLine`，footer 上的
 * 「卡 5m」会冻在第一次算出的值（用户实测：挂十几分钟还是 5m）。
 *
 * 所以 stop 到点时先问一句：还有 run 在跑吗？在跑就重新 arm，别停。
 */
export function keepWatchingRuns(runs: readonly { status: string }[]): boolean {
	return runs.some((r) => r.status === "running");
}

/**
 * `subagent_list` 摘要模式的一行：团队 + 该团全部角色名。
 *
 * 为什么把角色名放进摘要：不带 team 时原来只返回「N 个团队。要成员明细就传 team。」
 * 模型不逐个调 N 次就查不到角色名，于是凭先验编（`oracle` / `architect` / `debugger`）。
 * 实测全量 147 个角色约 3089 字符 ≈ 883 tokens，只在模型主动调时付一次。
 */
export function teamSummaryLine(i: {
	team: string;
	roles: readonly string[];
	title?: string;
	category?: string;
}): string {
	const head = i.title ? `${i.team} 「${i.title}」` : i.team;
	const cat = i.category ? ` · ${i.category}` : "";
	return `## ${head}${cat} · ${i.roles.length} 人\n  ${i.roles.join(", ")}`;
}
