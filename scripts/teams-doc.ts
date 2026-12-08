// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`teams-doc.ts —— 从 agents/ 重新生成 docs/团队清单.md\n用法：无参数。**会写文件** —— 加 --help 才会只看用法不写。`);
	process.exit(0);
}

/**
 * 从 `agents/index.json` + `agents/index.local.json` + `agents/<team>/` 渲染团队清单。
 *
 * 为什么要有这个：团队清单是**数据**，手抄进文档必然漂移（改前 `docs/索引.md`
 * 写的还是「22 个」，实际 23 个，`check-docs` 一个字都没报）。所以清单只由这里
 * 生成，`check-docs` 拿同一个 `renderTeamDoc()` 比对磁盘上的文档 —— 一处渲染、
 * 两处消费，不会各写一份判据。
 *
 * 两个索引都要读：`pi-dev-team` / `gstack` 只存在于进包的 `index.json`，
 * 只读 `index.local.json` 会把它们渲染成「未分类」。合并口径与运行时
 * `loadAgentIndex` 的 `mergeTeamMeta` 一致（按字段覆盖，空 channels 不覆盖）。
 *
 * 跑法（源码仓内；装成 npm 包后 `docs/` 不在 `files`，不跑这些）：
 *   bun run teams          # 重写 docs/团队清单.md
 *   bun run teams --check  # 只比对，不一致退 1
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
export const TEAM_DOC_PATH = join(ROOT, "docs/团队清单.md");

/** 类目的展示顺序与中文名。新增类目必须落进这里，否则按字母序排在末尾。 */
const CATEGORY_LABEL: Record<string, string> = {
	engineering: "工程开发",
	product: "产品",
	design: "设计",
	data: "数据",
	content: "内容生产",
	marketing: "营销增长",
	business: "经营与专业服务",
	game: "游戏",
	docs: "文档",
	ops: "运维迁移",
};

interface IndexTeam {
	title?: string;
	description?: string;
	category?: string;
	tags?: string[];
	lead?: string;
	channels?: string[];
}

/**
 * 读索引。文件不存在是正常的（项目级通常没有）；**解析失败必须抛** ——
 * 静默吞掉坏 JSON 会让 `check-docs` 拿同一个坏渲染结果自证为绿。
 * 运行时 `readIndexFile` 是 console.error 后按无索引处理，这里是生成器，
 * _fail loud_ 更合适：不能假装一份坏配置渲染出的清单是对的。
 */
function readTeams(file: string): Record<string, IndexTeam> {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw err;
	}
	const parsed = JSON.parse(raw) as { teams?: unknown };
	// `"teams": "oops"` 会让 Object.entries 去枚举字符串、渲染出 0/1 团；
	// 坏配置要在这里喊，别流到渲染阶段变成一份看着正常的清单。
	if (parsed.teams !== undefined && (typeof parsed.teams !== "object" || parsed.teams === null || Array.isArray(parsed.teams))) {
		throw new Error(`${file}: teams 必须是对象（当前 ${typeof parsed.teams}）`);
	}
	return (parsed.teams ?? {}) as Record<string, IndexTeam>;
}

/** 与 `mergeTeamMeta` 同口径：按字段覆盖，`channels` 空数组不覆盖已有声明。 */
function mergeTeams(
	base: Record<string, IndexTeam>,
	over: Record<string, IndexTeam>,
): Record<string, IndexTeam> {
	const merged: Record<string, IndexTeam> = { ...base };
	for (const [key, meta] of Object.entries(over)) {
		const next: IndexTeam = { ...(merged[key] ?? {}), ...meta };
		const channels = meta.channels?.length ? meta.channels : (merged[key]?.channels ?? []);
		if (channels.length) next.channels = channels;
		else delete next.channels;
		merged[key] = next;
	}
	return merged;
}

/** 表格单元格里的 `|` 会破列；所有自由文本字段都要过，不只 description。 */
const cell = (s: string): string => s.replace(/\|/g, "\\|");

/** 团队目录里的角色 = 顶层 `.md`（`skills/` 是随角色挂载的资源，不算角色）。 */
function roleNames(teamDir: string): string[] {
	let entries: string[];
	try {
		entries = readdirSync(teamDir);
	} catch {
		return [];
	}
	// 按 `.md` 名字计数：断链软链也算角色文件（与运行时 `loadAgentFile` 会跳过它
	// 不完全同口径）。清单是「目录里有什么」，不是「这次能不能加载」——故意的。
	return entries
		.filter((f) => f.endsWith(".md") && !f.startsWith("."))
		.map((f) => f.slice(0, -3))
		.sort();
}

export function renderTeamDoc(agentsDir = join(ROOT, "agents")): string {
	// 后层覆盖前层，与 `loadAgentIndex` 一致
	const teams = mergeTeams(
		readTeams(join(agentsDir, "index.json")),
		readTeams(join(agentsDir, "index.local.json")),
	);
	// 隐藏目录不算团队；软链目录要跟 `loadAgentsFromDir` 一样算进来
	// （withFileTypes 对软链返回 false，得追一次 statSync）。
	const onDisk = readdirSync(agentsDir, { withFileTypes: true })
		.filter((e) => {
			if (e.name.startsWith(".")) return false;
			const full = join(agentsDir, e.name);
			return e.isDirectory() || (e.isSymbolicLink() && statSync(full).isDirectory());
		})
		.map((e) => e.name)
		.sort();
	const names = [...new Set([...onDisk, ...Object.keys(teams)])].sort();

	const rows = names.map((name) => ({
		name,
		meta: teams[name] ?? {},
		roles: roleNames(join(agentsDir, name)),
		missingDir: !onDisk.includes(name),
	}));

	const order = Object.keys(CATEGORY_LABEL);
	const catOf = (t: (typeof rows)[number]) => t.meta.category ?? "(未分类)";
	const catRank = (c: string) => {
		const i = order.indexOf(c);
		return i < 0 ? order.length : i;
	};

	const lines: string[] = [
		"# 团队清单",
		"",
		"> 本文件由 `bun run teams` 生成，不要手改。`bun run check-docs` 会比对，手改会红。",
		"> 数据源：`agents/index.json`（进包团队）+ `agents/index.local.json`（本机团队）+ `agents/<team>/` 角色文件。",
		"",
		`共 ${rows.length} 个团队 / ${rows.reduce((n, r) => n + r.roles.length, 0)} 个角色。`,
		"",
		"类目含义：**engineering** 写代码、**product** 定规格、**design** 定界面与体验、",
		"**data** 从数据要结论、**content** 做内容素材、**marketing** 铺量增长变现、",
		"**business** 经营与专业服务、**game** 游戏、**docs** 规范文档、**ops** 运维迁移。",
		"",
	];

	const cats = [...new Set(rows.map(catOf))].sort((a, b) => catRank(a) - catRank(b) || a.localeCompare(b));
	for (const cat of cats) {
		const inCat = rows.filter((r) => catOf(r) === cat).sort((a, b) => a.name.localeCompare(b.name));
		const label = CATEGORY_LABEL[cat] ?? "未分类";
		lines.push(`## ${label}（\`${cat}\`）· ${inCat.length} 团`, "");
		lines.push("| 团队 | 角色数 | lead | channels | 定位 |");
		lines.push("|---|---|---|---|---|");
		for (const r of inCat) {
			const title = cell(r.meta.title ?? "");
			const lead = r.meta.lead ? `\`${cell(r.meta.lead)}\`` : "—";
			const ch = cell((r.meta.channels ?? []).join(" / ") || "全部");
			const desc = cell(r.meta.description ?? "—");
			const flag = r.missingDir ? " ⚠️ 目录缺失" : "";
			lines.push(`| \`${cell(r.name)}\`${flag}<br>${title} | ${r.roles.length} | ${lead} | ${ch} | ${desc} |`);
		}
		lines.push("");

		lines.push("<details><summary>角色</summary>", "");
		for (const r of inCat) {
			const list = r.roles.map((n) => `\`${n}\``).join("、") || "（无角色文件）";
			lines.push(`- \`${r.name}\`：${list}`);
		}
		lines.push("", "</details>", "");
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

if (import.meta.main) {
	const next = renderTeamDoc();
	if (process.argv.includes("--check")) {
		let cur = "";
		try {
			cur = readFileSync(TEAM_DOC_PATH, "utf8");
		} catch {
			console.error("  FAIL  docs/团队清单.md 不存在，跑 `bun run teams` 生成");
			process.exit(1);
		}
		if (cur !== next) {
			console.error("  FAIL  docs/团队清单.md 与 agents/ 不一致，跑 `bun run teams` 重新生成");
			process.exit(1);
		}
		console.log("✓ 团队清单与 agents/ 一致");
	} else {
		writeFileSync(TEAM_DOC_PATH, next);
		console.log(`✓ 已生成 ${TEAM_DOC_PATH}`);
	}
}
