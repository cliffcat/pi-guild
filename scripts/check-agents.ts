#!/usr/bin/env bun
// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`check-agents.ts —— 检查 agents/ 与 index.json 的一致性（发布前门）\n用法：无参数。报错说明源 md 没清洗（model: / mcp__ / roleTools）。`);
	process.exit(0);
}

/**
 * 发布前断言。挂 `prepublishOnly`。
 *
 * 只断言**关系**，不钉计数：「5 个角色」「3 个技能」这类魔数一写上就得跟着角色增删改，
 * 改的人会顺手把数改成当前实际值，断言就退化成「记录现状」，什么也保护不了。
 *
 * 断言的东西全部来自真实事故：
 *   model      —— 角色钉了本机私有 provider，别人机器上每次都 `Model "..." not found`
 *   mcp__      —— 别人没有那些 MCP server；而且 `--tools` 出现 mcp__ 前缀会连带
 *                 过滤掉用户自己的 MCP
 *   roleTools  —— 曾因重建索引时丢字段，「配了白名单但完全不生效」
 *   SKILL.md   —— `files` / `.npmignore` 写漏会把团队技能排掉，装出来是个空壳
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
// 解析器住在运行时那一侧（纯函数、有单测与变异）—— 发布门自己错了比它想拦的错更难发现。
import { KNOWN_REQUIRES, normalizeBaseline, normalizeRoleModel, parseRequiresFrontmatter, parseToolsFrontmatter } from "../extensions/subagent/agents.ts";

const ROOT = join(import.meta.dir, "..");
const AGENTS = join(ROOT, "agents");

const errors: string[] = [];
const notes: string[] = [];
const warnings: string[] = [];

/** 子目录 = 团队。软链也算 —— `agents.ts` 的发现逻辑跟着软链走，两边必须同口径，
 * 否则把团队目录链到别处时，运行时正常、发布门却报「团队不存在」。 */
function listTeams(): string[] {
	return readdirSync(AGENTS, { withFileTypes: true })
		.filter((e) => {
			if (e.name.startsWith(".")) return false;
			if (e.isDirectory()) return true;
			if (!e.isSymbolicLink()) return false;
			try {
				return statSync(join(AGENTS, e.name)).isDirectory();
			} catch {
				return false;
			}
		})
		.map((e) => e.name);
}

function listRoles(team: string): string[] {
	return readdirSync(join(AGENTS, team))
		.filter((f) => f.endsWith(".md"))
		.map((f) => f.slice(0, -3));
}

/** 只读 frontmatter 段，正文里出现 `model:` 之类不算。 */
function frontmatter(file: string): string {
	const text = readFileSync(file, "utf-8");
	const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	return m ? m[1] : "";
}

const teams = listTeams();
const roleKeys = new Set<string>();

// ── 1. 机器特定配置不许进包 ──
for (const team of teams) {
	for (const role of listRoles(team)) {
		const fm = frontmatter(join(AGENTS, team, `${role}.md`));
		roleKeys.add(`${team}/${role}`);

		if (/^model\s*:/m.test(fm)) {
			errors.push(`${team}/${role}.md 带 model: —— 别人机器上没有这个 provider`);
		}
		if (/mcp__/.test(fm)) {
			errors.push(`${team}/${role}.md 带 mcp__ 工具 —— 别人没有那些 server，还会连带过滤掉用户自己的 MCP`);
		}
		// requires 里拼错的能力名运行期会被静默忽略（只报一条 requires-invalid），
		// 发布包里的团队不该带着这种声明出去。解析走运行时同一份实现 ——
		// 正则自己写一份会把块状列表 / 带引号的值判成错（四种合法写法实测全误杀）。
		for (const value of parseRequiresFrontmatter(fm) ?? []) {
			if (!KNOWN_REQUIRES.has(value)) {
				errors.push(
					`${team}/${role}.md 的 requires 里有不认识的能力「${value}」（只支持 ${[...KNOWN_REQUIRES].join(" / ")}）`,
				);
			}
		}
	}
}

// ── 2. 索引里的角色都得真实存在（关系闭合）──
interface IndexShape {
	teams?: Record<string, unknown>;
	roleTools?: Record<string, unknown>;
	roleModels?: Record<string, unknown>;
	modelBaseline?: Record<string, unknown>;
}
function readIdx(name: string): IndexShape | null {
	try {
		return JSON.parse(readFileSync(join(AGENTS, name), "utf-8")) as IndexShape;
	} catch (err) {
		// local 不存在是正常的（别人 clone 下来就没有）
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		errors.push(`agents/${name} 读不出来：${(err as Error).message}`);
		return null;
	}
}
// 与运行时一致：两个文件合并，local 覆盖 public
const pub = readIdx("index.json");
const local = readIdx("index.local.json");
const index: IndexShape | null = pub || local
	? {
			teams: { ...(pub?.teams ?? {}), ...(local?.teams ?? {}) },
			roleTools: { ...(pub?.roleTools ?? {}), ...(local?.roleTools ?? {}) },
			roleModels: { ...(pub?.roleModels ?? {}), ...(local?.roleModels ?? {}) },
			modelBaseline: { ...(pub?.modelBaseline ?? {}), ...(local?.modelBaseline ?? {}) },
		}
	: null;

if (index) {
	for (const [key, v] of Object.entries(index.roleTools ?? {})) {
		if (!roleKeys.has(key)) {
			errors.push(`index.json 的 roleTools 指向不存在的角色：${key}`);
		}
		// 空值不是「清空白名单」，而是「没配置」→ 继承全部工具 + MCP，语义与直觉相反。
		// 想收窄：把 md 的 `tools:` 与这一行**一起**改；想放权：把两处**一起**删（闸是单向的，
		// 单删 index 会静默跳过检查）。写成 "" 只会让人以为自己收窄了。
		//
		// 判据按**运行时**的归一口径算（split → trim → filter(Boolean)），不是看原值形状：
		// `[" "]`、`["", ""]`、`", "`、`null` 运行时全都会退化成空列表，只比 `length === 0`
		// 会放过它们（其中 `null` 更狠 —— `null.split` 直接让 discoverAgents 抛，扩展注册失败）。
		const effective =
			typeof v === "string"
				? v.split(",").map((t) => t.trim()).filter(Boolean)
				: Array.isArray(v)
					? v.map((t) => String(t).trim()).filter(Boolean)
					: [];
		if (effective.length === 0) {
			errors.push(
				`index.json 的 roleTools["${key}"] 归一后是空列表（原值 ${JSON.stringify(v)}）—— 它不是「清空」，而是回退到继承全部工具 + MCP`,
			);
		}

		// 只对**进包**的条目要求两处一致：本地业务团队（index.local.json）不进包，
		// 它们的 roleTools 本来就是本机私货，没有随包发布的 md 可对齐。
		if (!(key in (pub?.roleTools ?? {}))) continue;
		// 包里同一个角色有两处声明：md 的 `tools:` 与 index.json 的 roleTools。
		// 运行时 index 优先、md 只是兜底 —— 两处不一致时，**看 md 的人和实际行为会不一样**，
		// 而且改一处不会报错。所以发布前必须逐字对齐（这也让「包里哪些角色只读」能从 md 直接读出来）。
		const [teamName, roleName] = key.split("/");
		const mdPath = join(AGENTS, teamName ?? "", `${roleName ?? ""}.md`);
		if (teamName && roleName && roleKeys.has(key)) {
			const mdList = parseToolsFrontmatter(frontmatter(mdPath));
			if (mdList === undefined) {
				errors.push(
					`index.json 给 ${key} 配了 roleTools，但角色 md 没写 \`tools:\` —— 包内两处声明必须一致（md 是读到的人唯一的线索）`,
				);
			} else {
				if (mdList.join(",") !== effective.join(",")) {
					errors.push(
						`${key} 的 tools 两处不一致：md \`${mdList.join(",")}\` vs index.json \`${effective.join(",")}\`（运行时用 index，md 会误导人）`,
					);
				}
			}
		}
	}
	// 本机私货模型清单绝不能进包：`index.json` 里出现这两项 = 把别人的模型配置发出去。
	for (const field of ["roleModels", "modelBaseline"] as const) {
		const inPub = Object.keys(pub?.[field] ?? {});
		if (inPub.length) errors.push(`index.json 里出现了 ${field}（${inPub.length} 条）—— 它只能住在 index.local.json`);
	}
	// 键必须指向真实角色，且值要能过运行时同一份归一实现（口径分叉 = 闸放的配置在运行时静默失效）。
	for (const [key, raw] of Object.entries(index.roleModels ?? {})) {
		if (!roleKeys.has(key)) errors.push(`index.local.json 的 roleModels 指向不存在的角色：${key}（key 口径是 team/name）`);
		const { issues } = normalizeRoleModel(raw);
		for (const issue of issues) {
			// 合法状态（只配 model / 空条目 / tier+level 并存但已按 level 生效）不挡发布门 ——
			// 方案 T2.8 只要求「键不存在 / 值非法」FAIL。其余打提醒，免得闸一严就没人配。
			const legal = ["roleModels-empty", "roleModels-model-only", "roleModels-conflict"].includes(issue.stage);
			const line = `roleModels["${key}"]：${issue.message}`;
			if (legal) notes.push(line);
			else errors.push(line);
		}
	}
	for (const [key, raw] of Object.entries(index.modelBaseline ?? {})) {
		const { issues } = normalizeBaseline({ [key]: raw });
		for (const issue of issues) errors.push(`modelBaseline["${key}"]：${issue.message}`);
	}
	for (const team of Object.keys(index.teams ?? {})) {
		if (!teams.includes(team)) {
			errors.push(`index.json 声明了不存在的团队：${team}`);
		}
	}
	// ── 包内容闸：两个索引各管一块，别串门 ──
	// 工作区校验（上面那些）保证「我这台机器对不对」；这一段保证「发出去的东西干不干净」。
	// 两件事，闸门方向不同，缺一个就会出现「本地全绿、包里带私货」。
	// 精确断言，不靠团队名反推：`agents/*` 这类通配符、`agents/index.local.json`
	// 直写，都能穿透基于团队名的检查。
	let filesList: string[] = [];
	try {
		filesList = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as { files?: string[] }).files ?? [];
	} catch {
		filesList = [];
	}
	if (filesList.includes("agents/index.local.json")) {
		errors.push(
			"package.json 的 files 里出现了 agents/index.local.json —— 本地私货索引（本机业务团队）会随包发出去",
		);
	}
	// 裸 `skills`（整目录）—— 现在只有 `agents-team` 一个技能所以无害，但往 skills/ 里
	// 加第二个的那天它会自动进包，而脱敏清单不会跟着更新。要求写明具体目录，
	// 让「加技能 = 做一次是否发布的决定」变成必须的动作。
	if (filesList.includes("skills")) {
		errors.push(
			"package.json 的 files 里写了裸 skills 目录 —— 往 skills/ 里加任何技能都会自动进包；写明具体技能目录（skills/<name>）",
		);
	}
	if (filesList.some((f) => f === "agents" || f.includes("*"))) {
		errors.push(
			`package.json 的 files 里有通配或裸目录（${filesList.filter((f) => f === "agents" || f.includes("*")).join(", ")}）—— 会绕过团队白名单，私货目录一起进包`,
		);
	}

	const packedTeams = (() => {
		try {
			const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as { files?: string[] };
			return new Set(
				(pkg.files ?? [])
					.filter((f) => f.startsWith("agents/") && f !== "agents/index.json")
					.map((f) => f.split("/")[1])
					.filter(Boolean),
			);
		} catch {
			return new Set<string>();
		}
	})();
	for (const team of Object.keys(pub?.teams ?? {})) {
		if (!packedTeams.has(team)) {
			errors.push(
				`agents/index.json 声明了团队 "${team}"，但它不在 package.json 的 files 里 —— 发布包会带上没有目录的元数据（团队名/title/description）`,
			);
		}
	}
	// 反向只警告：local 里出现公共团队的键是**合法**的（按字段覆盖本地叫法/别名），
	// 文件本身不进包就不会泄漏。真泄漏由上面那条精确断言挡。
	for (const team of Object.keys(local?.teams ?? {})) {
		if (packedTeams.has(team)) {
			warnings.push(
				`agents/index.local.json 覆盖了公共团队 "${team}" 的字段 —— 允许，但记得这个覆盖只在本机生效`,
			);
		}
	}

	// 反向：真实存在但索引没声明 channels 的团队 —— 只是警告，fail-open 是有意设计
	for (const team of teams) {
		if (!index.teams || !(team in index.teams)) {
			warnings.push(`团队 ${team} 没在 index.json 里声明（会可见于所有渠道）`);
		}
	}
}

// ── 3. 带 skills/ 的团队至少要有一个 SKILL.md ──
for (const team of teams) {
	const skillsDir = join(AGENTS, team, "skills");
	if (!statSync(join(AGENTS, team)).isDirectory()) continue;
	let hasSkills = false;
	try {
		hasSkills = statSync(skillsDir).isDirectory();
	} catch {
		continue;
	}
	if (!hasSkills) continue;

	const found = readdirSync(skillsDir, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.filter((e) => {
			try {
				return statSync(join(skillsDir, e.name, "SKILL.md")).isFile();
			} catch {
				return false;
			}
		});
	if (found.length === 0) {
		errors.push(`${team}/skills/ 下没有任何 SKILL.md —— 技能挂不上子 agent`);
	}
}

// ── 输出 ──
for (const w of warnings) console.warn(`  warn  ${w}`);
if (errors.length > 0) {
	for (const n of notes) console.log(`  note  ${n}`);
for (const e of errors) console.error(`  FAIL  ${e}`);
	console.error(`\n${errors.length} 项不通过，拒绝发布`);
	process.exit(1);
}

console.log(
	`✓ ${teams.length} 个团队 / ${roleKeys.size} 个角色 / ${Object.keys(index?.roleTools ?? {}).length} 条 roleTools 全部通过`,
);
