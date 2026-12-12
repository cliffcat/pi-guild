/**
 * 谁能被派、以及派出去时参数长什么样。
 *
 * 三层职责，都在这一文件里：
 *  1. **发现**（`discoverAgents` / `loadAgentIndex` / `loadAgentsFromDir`）—— 包内 / user / project 三层合并
 *  2. **策略**（`filterByOrigin` / `applyRoleTools` / `resolveAgent`）—— 哪端可见、拿什么工具、名字怎么解析
 *  3. **argv**（`resolveChildTools` / `childExcludeTools` / `buildChildArgs` / `childEnv`）—— 拼给子进程的参数
 *
 * 结果模型与结局判定**不在**这里，在 `result.ts`（零 I/O 的那层）。
 * 分层规矩见 README 的「模块地图」。
 */
import {
	type AgentScope,
	type UsageStats,
	isFailedResult,
	getFinalOutput,
	EMPTY_USAGE,
} from "./result.ts";
export type { AgentScope };

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Message } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { logMechanismError } from "./errlog.ts";

export interface AgentConfig {
	name: string;
	description: string;
	/** 团队名（agents/ 下的子目录名）；顶层扁平文件为 undefined */
	team?: string;
	tools?: string[];
	model?: string;
	/** `index.local.json` 的 `roleModels[key]`，已在合并期归一（非法值不落这里，落 `roleModelIssues`）。 */
	roleModel?: RoleModel;
	/**
	 * 配置期发现的问题，**留到派活时再上报** —— 发现期没有 sessionId，
	 * `logMechanismError` 进不了 `SURFACED_STAGES`（谁先领归谁，会挂到别的任务上）。
	 */
	roleModelIssues?: ConfigIssue[];
	/** 角色声明的能力需求（frontmatter `requires:`），已滤掉不认识的值。 */
	requires?: string[];
	/**
	 * `requires` 里不认识的值。与 `roleModelIssues` 同构：发现期只攒不报
	 * （那会儿没有 sessionId），派活时进返回文本。
	 */
	requiresIssues?: ConfigIssue[];
	/** 该角色生效的 tier（= `roleModel.tier`，给台账与 `usage --tiers` 用） */
	tier?: ThinkingTier;
	systemPrompt: string;
	source: "user" | "project" | "package";
	filePath: string;
}

/** 团队的元数据。目录只能扫出「有哪些文件」，标题/分类/适合干什么得靠索引。 */
export interface TeamMeta {
	/** 中文名或人话名，如「AICoding 架构专家团」 */
	title?: string;
	/** 播报用的短别名（2-4 字），语音端直接念这个，避免「gstack 工程工作流」这种带英文的长名字 */
	alias?: string;
	/** 一句话说明适合接什么活 —— 模型选团队主要看这句 */
	description?: string;
	/** 分组，如 engineering / design / data / content */
	category?: string;
	tags?: string[];
	/** 团队主理人的角色名（agents/<team>/ 下的文件名，不含 .md） */
	lead?: string;
	/**
	 * 该团队在哪些渠道可见（对照 `PI_TASK_ORIGIN`，如 terminal / voice / mobile）。
	 * 三者都对不上时整族工具不注册 —— 网关派活设的是 `mobile`，漏了它语音端会连入口都没有。
	 * 不写 = 所有渠道可见（向后兼容）。
	 */
	channels?: string[];
}

/**
 * `agents/index.json` 的结构。目录是真相（有哪些角色），索引只补元数据；
 * 索引里写了但目录没有的团队会被忽略，目录里有但索引没写的仍可用（title 退回目录名）。
 */
export interface AgentIndex {
	version?: number;
	teams?: Record<string, TeamMeta>;
	/** 顶层扁平角色的元数据，key 是角色名 */
	loose?: Record<string, TeamMeta>;
	/**
	 * 工具白名单覆盖。key 是 `team/name`（顶层角色用 `name`），value 是逗号分隔字符串
	 * 或数组。优先级高于角色 md 的 frontmatter —— 第三方团队的 md 不方便改，
	 * 集中在这里配更省事，团队包升级也不会被覆盖。
	 */
	roleTools?: Record<string, string | string[]>;
	/**
	 * 按角色配模型 / 思考档。key 口径与 `roleTools` 相同（`team/name`，顶层角色用 `name`）。
	 * **短变体不是 key** —— 写 `gstack/qa-lead` 永不命中（实际 `gstack/gstack-qa-lead`），
	 * 这类错配靠 `roleModels-unknown-key` 上报，别指望它自己撞上。
	 */
	roleModels?: Record<string, unknown>;
	/**
	 * 按模型的档位锚点。`anchor` 给 tier 换算，`default` 给未配 tier/level 的角色。
	 * 字符串简写 = 两者同值。**这是替代「按模型能力自动判 Flash 类」的显式声明** ——
	 * 结构推断实测不可靠（pi 目录里 119 个「无 low」模型包含 gpt-5.5-pro 这类强模型）。
	 */
	modelBaseline?: Record<string, string | { anchor: string; default?: string }>;
}

/**
 * 读一层目录的索引。**两个文件**：
 *  - `index.json`       随包发布的公共部分（只含包里真有的团队）
 *  - `index.local.json` 本机私货，`files` 白名单不含它，所以不会进包
 *
 * 分开的理由很实：一个文件既要发布又装本机 20 多个私货团队，等于每次
 * `npm pack` 都把这些团队的名字、title、description 一起发出去。
 * 结构上拆开就不依赖「发版时记得清理」。
 */
export function loadAgentIndex(dir: string): AgentIndex | null {
	const main = readIndexFile(path.join(dir, "index.json"));
	const local = readIndexFile(path.join(dir, "index.local.json"));
	if (!main && !local) return null;
	// 后层覆盖前层，按字段合并（mergeTeamMeta 里 undefined / 空数组不覆盖）
	return {
		version: 1,
		teams: mergeTeamMeta(main?.teams, local?.teams),
		loose: mergeTeamMeta(main?.loose, local?.loose),
		roleTools: { ...(main?.roleTools ?? {}), ...(local?.roleTools ?? {}) },
		roleModels: { ...(main?.roleModels ?? {}), ...(local?.roleModels ?? {}) },
		modelBaseline: { ...(main?.modelBaseline ?? {}), ...(local?.modelBaseline ?? {}) },
	};
}

/** 读单个索引文件。不存在是正常的；读不了或解析失败要喊出来。 */
function readIndexFile(file: string): AgentIndex | null {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf-8");
	} catch (err) {
		// 文件不存在是正常的（项目级通常没有索引）；其它读取错误要喊出来
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			console.error(`[subagent] 读不了 ${file}: ${(err as Error).message} —— 按无索引处理`);
		}
		return null;
	}
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object") return parsed as AgentIndex;
		console.error(`[subagent] ${file} 不是 JSON 对象 —— 按无索引处理`);
		return null;
	} catch (err) {
		// 索引存在但坏了。后果是所有团队退回「未声明 channels」= 全渠道可见，
		// 属于静默的权限放宽，必须喊出来。
		console.error(
			`[subagent] ${file} 解析失败（${(err as Error).message}）—— 所有团队将按「未声明 channels」处理，即全渠道可见`,
		);
		return null;
	}
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
	/** user 级索引；项目级索引合并进来（同名团队以 project 为准） */
	index: AgentIndex | null;
	/**
	 * `roleModels` 里指向不存在角色的 key。**必须在不过 origin 过滤的全集里判** ——
	 * 拿过滤后的 agents 判，voice-only 团队的角色在 terminal 派活时会被冤枉成「不存在」。
	 */
	roleModelUnknownKeys: string[];
	/**
	 * 存在、但当前渠道（`channels` 不含 origin）看不见的角色。
	 *
	 * 报错与列表拿它解释「为什么派不出」：不区分「不存在」与「本渠道隐藏」时，
	 * 模型拿到 `Unknown agent` + 一串别的团队名，会自己编出「索引里没这个团队」——
	 * 实测在语音端连续发生，排查方向从第一天就是错的。
	 */
	hiddenByOrigin: AgentConfig[];
}

/**
 * Raw agent frontmatter. Values are `unknown` because `parseFrontmatter` runs a
 * real YAML parser, so any scalar or collection can appear here.
 *
 * A type alias rather than an interface: `parseFrontmatter` constrains its
 * parameter to `Record<string, unknown>`, and only an alias picks up the
 * implicit index signature that satisfies it.
 */
type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	requires?: unknown;
};

/**
 * 本包认识的能力需求。加新能力时，这里与 `index.ts` 的 `modelFacts` 判定要一起扩 ——
 * 只在一边加，要么声明了不生效，要么校验器认不出。
 */
export const KNOWN_REQUIRES = new Set(["vision"]);

/**
 * Normalize a frontmatter `tools` value to a list of tool names.
 *
 * Both spellings are valid YAML and both are in use:
 *
 *     tools: read, bash        # string
 *     tools: [read, bash]      # array
 *
 * so accept either. Anything else (a number, a map, a nested list) yields no
 * tools rather than throwing: this runs inside agent discovery, where a single
 * bad file must not take down every other agent in the same directory.
 */
function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

/** 读单个角色文件。frontmatter 缺 name/description 的直接跳过。 */
function loadAgentFile(
	filePath: string,
	source: "user" | "project" | "package",
	team?: string,
): AgentConfig | null {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch {
		return null;
	}

	// 第三方团队包里常见不严格 YAML（description 里带 ": " 会变成嵌套映射）。
	// 一个坏文件不该让整个扩展加载失败 —— 跳过它，继续发现其它角色。
	let frontmatter: AgentFrontmatter;
	let body: string;
	try {
		({ frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content));
	} catch {
		return null;
	}

	if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
		return null;
	}

	// `requires` 只留本包认识的能力：第三方角色可能用这个名字表示依赖包（见
	// security 评审），不认识的静默丢弃比拒绝派活安全 —— 但要让用户看得到写错了。
	const requires = parseToolList(frontmatter.requires);
	const knownRequires = requires?.filter((r) => KNOWN_REQUIRES.has(r));
	const unknownRequires = requires?.filter((r) => !KNOWN_REQUIRES.has(r)) ?? [];
	// `parseToolList` 只收字符串，`requires: true` / `requires: [1]` 会被静默丢掉 ——
	// 那是「写错了」而不是「没写」，得说一声。
	const rawRequires = frontmatter.requires;
	const nonStringRequires = (
		Array.isArray(rawRequires)
			? rawRequires.filter((v) => typeof v !== "string")
			: rawRequires === undefined || typeof rawRequires === "string"
				? []
				: [rawRequires]
	).map((v) => JSON.stringify(v));
	const requiresIssues = [...nonStringRequires, ...unknownRequires];

	return {
		name: frontmatter.name,
		description: frontmatter.description,
		...(team ? { team } : {}),
		tools: parseToolList(frontmatter.tools),
		model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
		...(knownRequires?.length ? { requires: knownRequires } : {}),
		...(requiresIssues.length
			? {
					requiresIssues: requiresIssues.map((value) => ({
						stage: "requires-invalid",
						message: `角色 ${frontmatter.name} 的 requires 值「${value}」不认识（只支持 ${[...KNOWN_REQUIRES].join(" / ")}），已忽略`,
						detail: { role: frontmatter.name, value },
					})),
				}
			: {}),
		systemPrompt: body,
		source,
		filePath,
	};
}

/**
 * 扫一个 agents 目录。两层结构：
 *
 *   <dir>/<role>.md            → 顶层角色，team 为 undefined（现有扁平写法）
 *   <dir>/<team>/<role>.md     → 团队角色，team = 子目录名
 *
 * 只下潜一层：团队里的子目录（references/、templates/ 之类）一律不看。
 * 以 . 开头的目录跳过，留给工具自己的隐藏文件。
 */
function loadAgentsFromDir(dir: string, source: "user" | "project" | "package"): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		const full = path.join(dir, entry.name);

		// 顶层扁平角色
		if (entry.name.endsWith(".md") && (entry.isFile() || entry.isSymbolicLink())) {
			const agent = loadAgentFile(full, source);
			if (agent) agents.push(agent);
			continue;
		}

		// 子目录 = 团队，只下潜一层。
		// 用 isDirectory() 而不是 entry.isDirectory()：后者对符号链接返回 false，
		// 团队目录若是软链（像 skills 那样链到共享区）会被整目录漏掉。
		if (entry.name.startsWith(".")) continue;
		if (!entry.isDirectory() && !(entry.isSymbolicLink() && isDirectory(full))) continue;

		let subEntries: fs.Dirent[];
		try {
			subEntries = fs.readdirSync(full, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const sub of subEntries) {
			if (!sub.name.endsWith(".md")) continue;
			if (!sub.isFile() && !sub.isSymbolicLink()) continue;
			const agent = loadAgentFile(path.join(full, sub.name), source, entry.name);
			if (agent) agents.push(agent);
		}
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/**
 * 合并两层索引的元数据。
 *
 * 直接 `{...user, ...project}` 是**整对象覆盖**：项目里给同名团队写一条不带
 * `channels` 的元数据，就会把 user 侧的 `["terminal"]` 抹掉——该团队在原本
 * 不该出现的渠道上复活。所以按字段合并，`undefined`/空数组不覆盖已有值。
 */
function mergeTeamMeta(
	user: Record<string, TeamMeta> | undefined,
	project: Record<string, TeamMeta> | undefined,
): Record<string, TeamMeta> {
	const merged: Record<string, TeamMeta> = { ...(user ?? {}) };
	for (const [key, meta] of Object.entries(project ?? {})) {
		const base = merged[key] ?? {};
		const next: TeamMeta = { ...base, ...meta };
		// channels 特殊：缺省或空数组都不该覆盖已有声明
		const channels = meta.channels && meta.channels.length > 0 ? meta.channels : base.channels;
		if (channels && channels.length > 0) next.channels = channels;
		else delete next.channels;
		merged[key] = next;
	}
	return merged;
}

/**
 * 包根 = 向上找到的、带 `pi` 字段的 package.json 所在目录。
 *
 * 不用 `dirname(import.meta.url)` 直接当包根：源码仓里入口在
 * `extensions/subagent/index.ts`，包根在它上面两级；装成 npm 包后布局可能再变。
 * 找 package.json 对两种布局都成立。
 */
function findPackageRoot(): string | null {
	let dir = path.dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 8; i++) {
		try {
			const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
				pi?: unknown;
			};
			if (pkg?.pi) return dir;
		} catch {
			/* 没有或读不了，继续往上 */
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

/** 两个目录是不是同一个（软链穿透后比较）。自用时包内 agents 常软链到 user 层。 */
function isSameDir(a: string, b: string): boolean {
	try {
		return fs.realpathSync(a) === fs.realpathSync(b);
	} catch {
		return false;
	}
}

export function discoverAgents(
	cwd: string,
	scope: AgentScope,
	opts?: { ignoreOrigin?: boolean; packageRoot?: string | null },
): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	// 包内层：只在「装成包」时才有意义。自用场景下包内 agents 常软链到 user 层
	// （同一个目录），跳过它 —— 否则 746 个文件要扫两遍，同一角色出现两个 source。
	// 包根可显式指定：测试要能造一个假包根来验证三层合并的顺序。
	// 不指定时才向上找（`PI_DISABLE_PACKAGE_AGENTS` 兜住「测试别碰真实仓库」）。
	const pkgRoot =
		opts?.packageRoot !== undefined
			? opts.packageRoot
			: process.env.PI_DISABLE_PACKAGE_AGENTS
				? null
				: findPackageRoot();
	const pkgAgentsDir = pkgRoot ? path.join(pkgRoot, "agents") : null;
	const usePackageLayer = !!pkgAgentsDir && fs.existsSync(pkgAgentsDir) && !isSameDir(pkgAgentsDir, userDir);

	const packageAgents = scope !== "user" || usePackageLayer
		? usePackageLayer
			? loadAgentsFromDir(pkgAgentsDir!, "package")
			: []
		: [];
	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents = scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");

	// key 带团队前缀：不同团队可以有同名角色，不能互相覆盖
	const agentMap = new Map<string, AgentConfig>();

	// 低 → 高：包内 → user → project，后写覆盖先写
	for (const agent of packageAgents) agentMap.set(agentKey(agent), agent);
	if (scope === "both" || scope === "user") {
		for (const agent of userAgents) agentMap.set(agentKey(agent), agent);
	}
	if (scope === "both" || scope === "project") {
		for (const agent of projectAgents) agentMap.set(agentKey(agent), agent);
	}

	const packageIndex = usePackageLayer ? loadAgentIndex(pkgAgentsDir!) : null;
	const userIndex = scope === "project" ? null : loadAgentIndex(userDir);
	const projectIndex =
		scope === "user" || !projectAgentsDir ? null : loadAgentIndex(projectAgentsDir);
	// 合并两层索引。注意每个字段都要显式带上 —— 这里漏过一个 roleTools，
	// 表现为「索引里配了工具白名单但完全不生效」，打点 keys=version|teams|loose 才看出来。
	const index: AgentIndex | null =
		packageIndex || userIndex || projectIndex
			? {
					version: 1,
					teams: mergeTeamMeta(mergeTeamMeta(packageIndex?.teams, userIndex?.teams), projectIndex?.teams),
					loose: mergeTeamMeta(mergeTeamMeta(packageIndex?.loose, userIndex?.loose), projectIndex?.loose),
					roleTools: {
						...(packageIndex?.roleTools ?? {}),
						...(userIndex?.roleTools ?? {}),
						...(projectIndex?.roleTools ?? {}),
					},
					roleModels: {
						...(packageIndex?.roleModels ?? {}),
						...(userIndex?.roleModels ?? {}),
						...(projectIndex?.roleModels ?? {}),
					},
					modelBaseline: {
						...(packageIndex?.modelBaseline ?? {}),
						...(userIndex?.modelBaseline ?? {}),
						...(projectIndex?.modelBaseline ?? {}),
					},
				}
			: null;

	// 续跑已有任务时不过滤来源：终端派的活在这边接着做，靠的是 sessionId 而不是
	// 「当前渠道能不能看见这个团队」。只对「新派活」限制可见性。
	const allAgents = Array.from(agentMap.values());
	const filtered = opts?.ignoreOrigin
		? { visible: allAgents, hidden: [] as AgentConfig[] }
		: filterByOrigin(allAgents, index);
	const agents = filtered.visible;
	applyRoleTools(agents, index);
	// **按未过滤的全集归一**：配置是数据，不该因为当前通道看不见就被判成「键不存在」。
	const roleModelUnknownKeys = applyRoleModels(allAgents, index);
	return { agents, projectAgentsDir, index, roleModelUnknownKeys, hiddenByOrigin: filtered.hidden };
}

/** 已打过「未声明 channels」告警的团队；进程内每团只提示一次。 */
const warnedTeams = new Set<string>();

/** 当前渠道。`PI_TASK_ORIGIN` 的归一化只许出现在这里 —— 报错文案与过滤必须同一口径。 */
export function currentOrigin(): string {
	return (process.env.PI_TASK_ORIGIN || "terminal").trim().toLowerCase();
}

/**
 * 按 `PI_TASK_ORIGIN` 过滤角色。origin 缺省为 terminal。
 *
 * 绝不能拿 `PI_CHANNEL` 兜底：它除了 voice / terminal 还有 feishu / wechat / mobile
 * （飞书桥、微信桥、网关在跑），拿它兜底会把它们全滤光。
 *
 * 未声明 channels 的团队与顶层角色一律保留（fail-open，向后兼容）；
 * 团队的默认可见会打一条 warn，让「忘了声明」和「有意全渠道可见」分得开。
 * 空数组 / 非数组值同样按未声明处理 —— 写错配置不应让团队静默消失。
 */
function filterByOrigin(
	agents: AgentConfig[],
	index: AgentIndex | null,
): { visible: AgentConfig[]; hidden: AgentConfig[] } {
	// 容错：这个 env 最常见的输入错误是大小写与多余空格（"Voice" / "voice "）。
	// 不做归一时，它们会把**所有声明了 channels 的团队**一起滤掉，然后
	// shouldRegisterTools 看到 0 就把整族工具关掉 —— 表现是「扩展好像没装」，
	// 而日志里一个字都没有（warnedTeams 只对未声明 channels 的团队喊）。
	const origin = currentOrigin();
	const visible: AgentConfig[] = [];
	const hidden: AgentConfig[] = [];
	for (const agent of agents) {
		const meta = agent.team ? index?.teams?.[agent.team] : index?.loose?.[agent.name];
		const channels = meta?.channels;
		if (!Array.isArray(channels) || channels.length === 0) {
			if (agent.team && !warnedTeams.has(agent.team)) {
				warnedTeams.add(agent.team);
				console.warn(
					`[subagent] team "${agent.team}" has no channels declared — visible on every channel`,
				);
			}
			visible.push(agent);
			continue;
		}
		// channels 侧也归一：有人在 index.json 里写 "Voice" 不该让整团消失
		if (channels.some((c) => String(c).trim().toLowerCase() === origin)) {
			visible.push(agent);
			continue;
		}
		hidden.push(agent);
	}
	return { visible, hidden };
}

/** 把索引里的 roleTools 覆盖到已发现角色上（索引优先于 md frontmatter）。 */
/**
 * `roleTools` 值的归一：数组逐项 / 字符串按逗号切，去空白、去空条目。
 * 返回 `null` = 归一后为空（= 「未配置」，不是「清空」）。
 *
 * 单独抽出来是因为两个消费者（运行时与发布门 `check-agents`）必须同口径 ——
 * 判据不一致时，闸放过的配置在运行时会变成另一种行为。
 */
export function normalizeToolList(raw: unknown): string[] | null {
	const list: unknown[] =
		Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : raw == null ? [] : [raw];
	const tools = list.map((t) => String(t).trim()).filter(Boolean);
	return tools.length > 0 ? tools : null;
}

function applyRoleTools(agents: AgentConfig[], index: AgentIndex | null): void {
	const map = index?.roleTools;
	if (!map) return;
	for (const agent of agents) {
		const key = agent.team ? `${agent.team}/${agent.name}` : agent.name;
		const raw = map[key];
		if (raw === undefined) continue;
		// 值与 `check-agents` 的判据同源：`null` / 数字 / `[" "]` 这类都要归一成「空」，
		// 不能让 `null.split` 把整个发现流程抛掉（那条路径会让扩展注册失败）。
		const tools = normalizeToolList(raw);
		// 注意：这里的空值语义与 `teams` **相反**。
		// `teams.channels: []` 不覆盖（mergeTeamMeta 回退到 base）；
		// 而 `roleTools[key]: ""` / `[]` 会走到下面的 `agent.tools = undefined`，
		// 即「没配白名单」→ 继承 defaultTools + 全部 MCP。别把它当「清空」用。
		//
		// 语义没法在这种情况下辩出「清空」来（`buildChildArgs` 会跳过空数组，否则等于把
		// 子进程工具全关），所以把它**变响**：留一条机制日志，发布门（check-agents）直接报错。
		// 静默放宽权限是最坏的一种安静。
		if (tools === null) {
			logMechanismError(
				"roleTools-empty",
				new Error(`roleTools["${key}"] 是空值 → 按「未配置」处理，继承全部工具 + MCP；想收窄请改角色 md 的 tools:`),
				{ agent: agent.name },
			);
			agent.tools = undefined;
			continue;
		}
		agent.tools = tools;
	}
}

/** 角色在索引里的 key。`roleTools` / `roleModels` 都按这个口径，短变体不算 key。 */
export function agentKey(a: Pick<AgentConfig, "team" | "name">): string {
	return a.team ? `${a.team}/${a.name}` : a.name;
}

/**
 * 预检：这批任务里的名字都能解析吗？
 *
 * 与运行时 `resolveAgent` **同源** —— 两处各写一份判定就会漂移：预检说 OK、spawn 时
 * 却 `unknown-agent`，那是最坏的一种闸（假绿）。所以这里只调 `resolveAgent`，不另写匹配。
 *
 * 为什么需要它：parallel / chain 的 `execute` 被 `await` 占满整个 turn，`onUpdate` 只画 UI
 * 不进上下文，`sendMessage` 也要等 turn 边界才 drain。于是**一个 0ms 就死掉的成员要拖到
 * 兄弟跑完才被告知**（2026-11-07 实测：3 成员批，一个角色名写错，主 agent 干等 18 分钟）。
 * 确定性错误重试无意义，唯一有用的动作是**在 spawn 之前就拒**。
 *
 * 纯查表、零 I/O（cwd 存在性在接线层判 —— 那需要文件系统，进了这里就不再是纯函数）。
 */
export function unknownAgentReasons(
	agents: AgentConfig[],
	tasks: { label: string; agent: string; team?: string }[],
	fallbackTeam?: string,
	hidden: AgentConfig[] = [],
): { label: string; reason: string }[] {
	const out: { label: string; reason: string }[] = [];
	for (const t of tasks) {
		const team = t.team ?? fallbackTeam;
		const lookup = resolveAgent(agents, t.agent, team);
		if (lookup.agent) continue;
		if (lookup.ambiguous?.length) {
			out.push({
				label: t.label,
				reason: `"${t.agent}" 有歧义，命中多个角色：${lookup.ambiguous.map((a) => `"${agentKey(a)}"`).join(", ")}。加上 team 参数指定是哪一个。`,
			});
			continue;
		}
		// 「名字写错」与「团队在本渠道隐藏」是两件事。不区分时，预检只会说没有该角色 /
		// 该团队没有任何角色，读的人自然得出「目录/索引坏了」—— 语音端实测过。
		// team 有值且整团被隐藏时**先**判它：否则 availableNames 会返回「该团队没有
		// 任何角色（检查 team 名对不对）」，与同一句后半的「团队存在」自相矛盾。
		if (team && hidden.some((a) => a.team === team)) {
			const there = resolveAgent(hidden, t.agent, team);
			out.push({
				label: t.label,
				reason: `team "${team}" 在 origin "${currentOrigin()}" 不可见（index.json 的 channels 不含它）—— 团队${there.agent ? `与角色 "${t.agent}" 都` : "本身"}存在，只是本渠道派不出，不是索引缺失`,
			});
			continue;
		}
		const hiddenHit = hidden.length > 0 ? resolveAgent(hidden, t.agent, team) : {};
		if (hiddenHit.agent) {
			out.push({
				label: t.label,
				reason: `没有角色 "${t.agent}"。可用：${availableNames(agents, t.agent, team)}；它其实是 "${agentKey(hiddenHit.agent)}" —— 该团队在 origin "${currentOrigin()}" 不可见（index.json 的 channels 不含它），角色和团队都存在，不是索引缺失`,
			});
			continue;
		}
		out.push({
			label: t.label,
			reason: `没有角色 "${t.agent}"${team ? `（team=${team}）` : ""}。可用：${availableNames(agents, t.agent, team)}`,
		});
	}
	return out;
}

/** 候选列表上限：只对**未指定 team** 的全局候选生效，且按相关度排序后截断。 */
const AVAILABLE_NAMES_CAP = 10;

/**
 * 从可能带 team / 多余段的名字里挑出「最像真实角色名」的那一段。
 *
 * 模型真实会吐这几种形态，裸 `split("/").pop()` 在它们身上都会失效：
 *  - `reviewer/`、`pi-dev-team/reviewer/` → 尾段是空串 → 全部候选同档、排序退化
 *  - `agents/<team>/<role>`（README 与工具 schema 都这么写团队位置）→ 取到 `role` 是对的，
 *    但按「倒数第二段」的规则会取到 team 名
 *  - `team/role/extra` → 取到 `extra` → 正确答案不出现（实测台账 602 条 agent 名 +
 *    errlog 里 0 条 ≥2 斜杠，这个形态**没有真实证据**，但也没理由让它更差）
 *
 * 所以不猜位置，**拿候选池当裁判**：逐段查该段是否正好是池里某个角色名；多段都命中时
 * 取**最长**的（更具体）；都不命中就退回最后一段（错名拼错时也还能按相似度排）。
 * 这样 `agents/big/qqq-plumber` 与 `big/qqq-plumber/extra` 两种都能挑对。
 */
function rolePartOf(name: string, poolRoles?: Set<string>): string {
	// 不 `filter(Boolean)`：池裁判那步已经用 `poolRoles.has(p)` 把空段排除了，
	// 兜底的 `.pop()` 对尾斜杠拿到空串时 `hits` 必然已命中（否则池里没有该角色，
	// 任何段都无意义）。加 filter 只改中间量、不改结果 —— 删掉后 5 个手工变异仍全杀。
	const parts = name.toLowerCase().split("/");
	// `"".split("/")` 是 `[""]`（length 1）→ 走下一行返回空串；不存在 length 0 的输入，
	// 所以不需要单独的「空串守卫」（加了也测不出来，按 LRN-010 的判据删掉）。
	if (parts.length === 1) return parts[0];
	if (poolRoles) {
		const hits = parts.filter((p) => poolRoles.has(p));
		if (hits.length > 0) return hits.reduce((a, b) => (b.length > a.length ? b : a));
	}
	return parts[parts.length - 1];
}

/**
 * 候选角色列表。指定 team 时**全列**（团队内通常 5-10 个，全列才叫「可操作」）；
 * 全局时按与错名的相似度排序后取前 10 —— 前 10 个随机角色对改错名零帮助。
 *
 * ⚠️ 相似度必须拿**角色名部分**（`key` 去掉 `team/`）算，不能拿完整 key：所有 key
 * 都以各自的 team 前缀开头，拿全串算时公共前缀的差异全落在 team 名上、对角色名零贡献，
 * 排序退化成字典序（实测把 `roleOf` 换成全 key，两条用例立即变红）。
 *
 * 效果实测（本机 145 角色，426 个真实错拼）：删中间字符 / 删末字符命中 100%，
 * 相邻换位 99%。典型例：`verifer` → `pi-dev-team/verifier` 排第 1。
 *
 * 判据：角色名前缀 > 角色名包含 > 完整 key 前缀 > 其他。不做编辑距离（收益不抵实现）。
 */
/**
 * single 路径「未知角色」的补充说明（英文，进模型看的结果里）。
 * 被渠道隐藏的角色和团队都要点名，否则读的人会把渠道问题当成索引损坏。
 */
export function hiddenAgentNote(hidden: AgentConfig[], agentName: string, team?: string): string {
	if (hidden.length === 0) return "";
	const origin = currentOrigin();
	const hit = resolveAgent(hidden, agentName, team);
	if (hit.agent) {
		return ` It exists as "${agentKey(hit.agent)}", but that team is not visible on origin "${origin}" — dispatch it from a channel listed in its index.json \`channels\`.`;
	}
	if (hit.ambiguous?.length) {
		return ` It exists as ${hit.ambiguous.map((a) => `"${agentKey(a)}"`).join(", ")}, none of them visible on origin "${origin}".`;
	}
	if (team && hidden.some((a) => a.team === team)) {
		return ` Team "${team}" is not visible on origin "${origin}" — the team exists, it just isn't dispatchable from this channel.`;
	}
	return "";
}

/**
 * `subagent_list` 尾部的「本渠道不可见」注记。列表里完全看不到时，read 的人会以为它们不存在。
 */
export function hiddenTeamsNote(hidden: AgentConfig[]): string {
	const groups = new Map<string, number>();
	for (const a of hidden) {
		const k = a.team || "(顶层角色)";
		groups.set(k, (groups.get(k) ?? 0) + 1);
	}
	if (groups.size === 0) return "";
	const list = [...groups].map(([t, n]) => `${t}（${n} 人）`).join("、");
	return `\n\n当前渠道（origin "${currentOrigin()}"）另有 ${groups.size} 个团队/角色组不可见：${list}。它们在别的渠道可用，把渠道名写进 index.json 的 channels 即可。`;
}

function availableNames(agents: AgentConfig[], wanted: string, team?: string): string {
	const pool = team ? agents.filter((a) => a.team === team) : agents;
	if (pool.length === 0) return team ? `该团队没有任何角色（检查 team 名对不对）` : "none";
	// 候选要写「能直接抄的那个形态」：可见池里唯一的名字给裸角色名（清一色 team/role 会让模型
	// 以为只能这么写 —— 实测它把 ACP 的裸 reviewer/researcher 当成这里的角色名，报 Unknown agent），
	// 重名的必须带 team 前缀，裸名会判歧义。
	const dup = new Map<string, number>();
	for (const a of pool) dup.set(a.name, (dup.get(a.name) ?? 0) + 1);
	// 排序与分档必须基于**完整 key**：裸名展示后，`key.startsWith("gstack")` 那一档（模型把 team
	// 名当角色名写）会失效 —— 只在显示层去前缀，判定层保留原名。
	// `team ||` 不是死代码：同一 team 内若有两个同名角色（两源混血 / 同目录重复定义），`dup` > 1，
	// 不给它短路就会把已由 team 消歧的名字又补回前缀。
	const rows = pool.map((a) => ({
		key: agentKey(a),
		label: team || dup.get(a.name) === 1 ? a.name : agentKey(a),
	}));
	if (team || rows.length <= AVAILABLE_NAMES_CAP) {
		const poolRoles = new Set(pool.map((a) => a.name.toLowerCase()));
		const guess = bestGuess(rows, rolePartOf(wanted, poolRoles));
		return (
			rows.map((r) => r.label).join(", ") +
			(guess ? `\n**把 agent 改成 "${guess}"，其余参数不用动就能重派。**` : "")
		);
	}

	// 候选池当裁判：挑出最像真实角色名的那一段（见 rolePartOf 的注释）。
	const poolRoles = new Set(pool.map((a) => a.name.toLowerCase()));
	const want = rolePartOf(wanted, poolRoles);
	// 输入是真实 key（`team/role`），尾段就是角色名 —— 不需要池裁判（传了也测不出来）。
	const roleOf = (key: string): string => key.toLowerCase().split("/").pop() ?? "";
	const commonPrefix = (a: string, b: string): number => {
		let i = 0;
		while (i < a.length && i < b.length && a[i] === b[i]) i++;
		return i;
	};
	// 分档只是粗筛，真正的胜负在同档内的公共前缀长度（`implementr` → `implementer`）。
	//
	// **只留三档，且每档都有能单独打死它的用例**（详见 tests/agents.test.ts）：
	//  - 删掉「角色名前缀」那一档时测试仍绿，因为前缀蕴含包含、两者同档、只改档位号
	//    → 那是真冗余，已删。
	//  - **但 `want.includes(role)`（反向包含）不能删**：删了会让短角色名（`qa`）
	//    从 tier 0 跨过 tier 1 掉到 tier 2，构造「tier 1 挤满前 10 位」时顺序就变了。
	//    第一版判错过一次，补了「tier1 挤满」用例才看得见。
	//  - tier 0：角色名包含错名（或反之）—— 覆盖前缀与反向两种
	//  - tier 1：完整 key 前缀 —— 模型把 team 名当角色名写时（`gstack` 当角色名传）
	//  - tier 2：都不沾
	const rank = (key: string): number => {
		const role = roleOf(key);
		if (role.includes(want) || want.includes(role)) return 0;
		if (key.toLowerCase().startsWith(want)) return 1;
		return 2;
	};
	const sorted = [...rows].sort((a, b) => {
		const byRank = rank(a.key) - rank(b.key);
		if (byRank !== 0) return byRank;
		// 同档内按角色名公共前缀长度倒序（`implementr` → `implementer` 胜出）
		const byPrefix = commonPrefix(roleOf(b.key), want) - commonPrefix(roleOf(a.key), want);
		if (byPrefix !== 0) return byPrefix;
		return a.label.localeCompare(b.label);
	});
	const shown = sorted.slice(0, AVAILABLE_NAMES_CAP).map((r) => r.label);
	const guess = bestGuess(rows, want);
	return (
		`${shown.join(", ")} …（共 ${rows.length} 个，用 subagent_list 看全部）` +
		// 只丢一个候选清单，模型要从 7 个里自己挑 → 实测重试 2-5 轮。
		// 有唯一高置信候选时直接把改法写出来（用户报的 60-70% 出错率主要烧在这）。
		(guess ? `\n**把 agent 改成 "${guess}"，其余参数不用动就能重派。**` : "")
	);
}

/**
 * 错名的修复建议 —— **single 与 batch 两条路径共用**。
 *
 * 为什么抽出来：两条路径各写一份文案，实测漂成了
 * 「batch 有『改成 X』、single 只给 Available 列表」—— 用户换个模式又踩一遍。
 *
 * 返回带换行的整句，或空串（没有高置信候选时宁可不建议）。
 */
export function agentFixSuggestion(
	pool: readonly { name: string; team?: string }[],
	want: string,
	team?: string,
): string {
	if (!want) return "";
	const rows = pool.filter((a) => !team || a.team === team).map((a) => ({
		key: a.team ? `${a.team}/${a.name}` : a.name,
		label: a.team ? `${a.team}/${a.name}` : a.name,
	}));
	const guess = bestGuess(rows, want);
	return guess ? `\n**把 agent 改成 "${guess}"，其余参数不用动就能重派。**` : "";
}

/**
 * 唯一高置信候选 —— 只在前缀 / 包含关系成立且**只有一个**命中时给。
 *
 * 为什么不做编辑距离：`tester` / `verifier` 这类语义相近但字面无关的错名，编辑距离也
 * 选不出正确答案，硬凑只会把模型引到错角色上。宁可不建议。
 *
 * 判据与 `availableNames` 的排序同源（角色名前缀 > 包含），只是这里额外要求唯一。
 */
function bestGuess(rows: readonly { key: string; label: string }[], want: string): string | null {
	if (!want) return null;
	const roleOf = (key: string): string => key.toLowerCase().split("/").pop() ?? "";
	const hits = rows.filter((r) => {
		const role = roleOf(r.key);
		return role.startsWith(want) || role.includes(want) || want.includes(role);
	});
	if (hits.length !== 1) return null;
	const only = hits[0]!;
	// 错名本身太短（`qa`）时「包含」关系几乎处处成立，不猜。
	if (want.length < 3) return null;
	return only.label;
}

/**
 * 把 `roleModels` 归一后挂到角色上。返回**指向不存在角色**的 key 列表。
 *
 * 传 `allAgents`（未过 origin 过滤）而不是 `agents`：voice-only 团队的角色在 terminal
 * 派活时会被冤枉成「键不存在」，而那条 stage 在白名单里 —— 每次派活都会刷进返回文本。
 */
export function applyRoleModels(agents: AgentConfig[], index: AgentIndex | null): string[] {
	const map = index?.roleModels;
	if (!map) return [];
	const byKey = new Map(agents.map((a) => [agentKey(a), a]));
	const unknown: string[] = [];
	for (const [key, raw] of Object.entries(map)) {
		const agent = byKey.get(key);
		if (!agent) {
			unknown.push(key);
			continue;
		}
		const { roleModel, issues } = normalizeRoleModel(raw);
		if (roleModel) {
			agent.roleModel = roleModel;
			if (roleModel.tier) agent.tier = roleModel.tier;
		}
		if (issues.length) agent.roleModelIssues = [...(agent.roleModelIssues ?? []), ...issues];
	}
	return unknown;
}

/**
 * 按名称找角色。指定 team 时只在该团队里找；不指定时全局找，
 * 多个同名角色（不同团队）不猜，返回候选让调用方报错。
 *
 * 精确名永远优先。失败后只试两种无损拆法：`team/role` 与 `<team>-<role>`。
 * 模型看到「Team name = subdirectory under agents/」就会把 team 拼进名字里，
 * 实测 9 次派活因此整个失败（2026-10-25 台账）。不猜后缀模糊匹配：歧义风险大于收益。
 */
export function resolveAgent(
	agents: AgentConfig[],
	name: string,
	team?: string,
): { agent?: AgentConfig; ambiguous?: AgentConfig[] } {
	const scoped = team ? agents.filter((a) => a.team === team) : agents;
	const hits = scoped.filter((a) => a.name === name);
	if (hits.length === 1) return { agent: hits[0] };
	if (hits.length > 0) return { ambiguous: hits };

	// 变体命中也必须统一判歧义。只取第一个唯一命中，在 team 名互为前缀时会静默派给
	// 错误团队的角色：`gstack-qa-reviewer` 意图是 gstack-qa/reviewer，但 gstack-qa 下
	// 没有 reviewer，就会落到 gstack/qa-reviewer 并成功返回 —— 排序只是推迟，不是阻止。
	// 所以收集全部变体的命中，去重后统一裁决。
	const matched = new Set<AgentConfig>();
	for (const v of nameVariants(name, scoped)) {
		for (const a of scoped) {
			if (a.team === v.team && a.name === v.name) matched.add(a);
		}
	}
	const found = [...matched];
	if (found.length === 1) return { agent: found[0] };
	if (found.length > 1) return { ambiguous: found };
	return {};
}

/**
 * `pi-dev-team/reviewer` / `pi-dev-team-reviewer` → { team, name }。
 *
 * 前缀形式只认**最长**的 team 名，且**不回退到更短的**。回退会静默派错团队：
 * `gstack-qa-reviewer` 意图是 gstack-qa/reviewer，若 gstack-qa 下没这个角色，
 * 回退就会落到 gstack/qa-reviewer 并“成功”——错得没有任何告警。
 */
function nameVariants(name: string, scoped: AgentConfig[]): { team: string; name: string }[] {
	const slash = name.indexOf("/");
	if (slash > 0) return [{ team: name.slice(0, slash), name: name.slice(slash + 1) }];

	const teams = [...new Set(scoped.map((a) => a.team).filter((t): t is string => !!t))].sort(
		(a, b) => b.length - a.length,
	);
	for (const t of teams) {
		if (name.startsWith(`${t}-`)) return [{ team: t, name: name.slice(t.length + 1) }];
	}
	return [];
}

/**
 * 算出子进程该拿哪些工具。
 *
 * 返回 `null` = **不传 `--tools`**，让子进程继承 pi 的默认选择（settings.json 的
 * `defaultTools` + 已装 MCP）。这才是「跟着 pi 的配置走」：用户在自己机器上
 * 配了什么，子 agent 就有什么，不需要为每个角色再写一遍。
 *
 * 显式写了 `tools:` 的角色才收窄；到顶时摘掉 `subagent*`——模型不会去用一个
 * 不在手里的工具，比调用后失败干净。
 */
export function resolveChildTools(
	agentTools: string[] | undefined,
	depth: number,
	maxDepth: number,
): string[] | null {
	if (!agentTools?.length) return null;
	const atCeiling = depth + 1 >= maxDepth;
	const tools = agentTools
		.map((t) => t.trim())
		.filter(Boolean)
		.filter((t) => !(atCeiling && t.startsWith("subagent")));
	// 摘光了（角色只配了 subagent*）→ 退回继承，别给空 allowlist（空串会让
	// pi 把工具全关掉，子 agent 什么都干不了）
	return tools.length === 0 ? null : tools;
}

/**
 * 到顶且走继承时要排除的工具。`--tools` 只管「声明哪些」，继承来的默认集里
 * 仍带着 `subagent*`，所以必须用 `--exclude-tools` 显式摘。
 *
 * `readOnly` 再摘掉两个**直接改文件**的工具。它不能摘 `bash` —— 只读角色
 * （reviewer / verifier）的 `git diff`、跑测试全靠 bash。
 * shortcut: bash 仍可写文件，只读不是沙箱而是「少了一条最顺手的改文件路径」，
 * 等 pi 侧有只读 bash 或文件系统级限制再收紧。
 */
export function childExcludeTools(depth: number, maxDepth: number, readOnly = false): string | null {
	const excludes: string[] = [];
	if (depth + 1 >= maxDepth) excludes.push("subagent", "subagent_*");
	if (readOnly) excludes.push("write", "edit");
	return excludes.length === 0 ? null : excludes.join(",");
}

/**
 * 每进程的子进程槽位。满了立即失败 —— 不能排队：队长占着槽等自己的成员，
 * 排队会让两层互锁（所有槽被 depth-1 占住，depth-2 永远排不到）。
 *
 * 单拎出来是为了能断言 count 的增减，而不是只能靠「跑一遍看看」。
 * 用完必须 release，且必须在 finally 里（exit / kill / 超时 / abort 四条路径共用一条出口）。
 */
export class ChildSlots {
	private live = 0;
	private background = 0;
	constructor(private readonly max: number) {}

	/**
	 * 拿槽。满了返回 false（不增加计数）。
	 *
	 * `kind` 在**这一刻**定下，之后不变 —— 被抢占的前台批次仍算前台（它是同一批次的任务，
	 * 不做跨池转移）。
	 *
	 * 后台单独一档上限 `max - 1`，永远给前台留一格：不然派 4 个后台任务就把整个会话
	 * 的派活锁死最长 85 分钟，而 subagent 五个工具里没有 kill，主 agent 侧无出口。
	 * 总预算不变（仍是 `max`）。
	 */
	acquire(kind: "foreground" | "background" = "foreground"): boolean {
		if (this.live >= this.max) return false;
		if (kind === "background" && this.background >= Math.max(0, this.max - 1)) return false;
		this.live++;
		if (kind === "background") this.background++;
		return true;
	}

	release(kind: "foreground" | "background" = "foreground"): void {
		if (this.live > 0) this.live--;
		if (kind === "background" && this.background > 0) this.background--;
	}

	get size(): number {
		return this.live;
	}

	/** 其中有多少是后台。`capacityReading` / `subagent_status` 用它报两个数。 */
	get backgroundSize(): number {
		return this.background;
	}
}

/**
 * 子进程的 env。两件事必须显式写：
 *  - PI_CHANNEL 封成 terminal：继承父进程会让语音端起出的子 agent 回投 voice 时
 *    from === to，被 spool 直接拒掉
 *  - PI_SUBAGENT_DEPTH 逐层 +1：不递增就等于没有深度限制
 */
export function childEnv(
	depth: number,
	base: NodeJS.ProcessEnv = process.env,
	readOnly = false,
	steerDir?: string | null,
): Record<string, string | undefined> {
	// PI_TASK_ORIGIN 也要封成 terminal：只封 PI_CHANNEL 的话，从 voice 会话派出的
	// 子进程会同时持有 `PI_CHANNEL=terminal` 与 `PI_TASK_ORIGIN=voice` ——
	// 团队按后者过滤（拿到 voice 的 12 个团），而播报按前者走（推到桌面通知）。
	// 两个变量在一个进程里指向两个通道，等于身份分裂。
	const env: Record<string, string | undefined> = {
		...base,
		PI_CHANNEL: "terminal",
		PI_TASK_ORIGIN: "terminal",
		PI_SUBAGENT_DEPTH: String(depth + 1),
		// 只读必须**沿子树传下去**：子 agent 自己也能调用 `subagent` 派孙子，
		// 而孙子的 spawn 只读当次参数 —— 不传的话一句「worker，去改」就把只读绕了。
		// 继承方只能收窄不能放宽（调用方未声明时取这里），所以不会把写入能力偷回来。
		// `PI_SUBAGENT_ROLE_MODELS` 不在这里归位：它随 `...base` 原样继承，这是**刻意**的 ——
		// 父关掉配置面时整棵子树都该退到同一条链，否则孙 agent 会按父没在用的规则定档。
		PI_SUBAGENT_READONLY: readOnly ? "1" : undefined,
		// 子 agent 读自己的指令目录用的是这个绝对路径。不传的话子进程里
		// 的 turn_end handler 拿不到路径 —— 段 B 整条通道断在第一步。
		PI_SUBAGENT_STEER_DIR: steerDir ?? undefined,
	};
	// 守卫身份必须跟着父进程走，不能靠 PI_CHANNEL：
	// 子 agent 的 PI_CHANNEL 被上面封成了 terminal，而守卫按「terminal = 人在跟前」放行，
	// 于是语音端派出的子 agent 等于裸奔（2026-11-15 实测：voice 里能读凭据的子 agent 不拦）。
	// 父在无人值守身份下（voice / PI_TOOL_GUARD=1|strict|frozen），子进程一律给 explicit 档，
	// 档位取父的（frozen 严于 strict 严于 1），只升不降。
	const parentGuard = base.PI_TOOL_GUARD;
	const parentChannel = base.PI_CHANNEL || "terminal";
	const parentVoice = parentChannel === "voice";
	// mobile 同样是远程入口：子 agent 的 PI_CHANNEL 被封成 terminal 后也必须带守卫，
	// 否则手机端用一次 subagent 就绕过审批（2026-12-04 P0-4 复审）。
	const parentMobile = parentChannel === "mobile";
	if (parentVoice || parentMobile || ["1", "strict", "frozen"].includes(parentGuard ?? "")) {
		env.PI_TOOL_GUARD = parentGuard === "frozen" || parentGuard === "strict" ? parentGuard : "1";
	}
	// 显式 undefined 会变成字符串 "undefined" 传给子进程，显式删掉。
	if (!readOnly) delete env.PI_SUBAGENT_READONLY;
	if (!steerDir) delete env.PI_SUBAGENT_STEER_DIR;
	return env;
}

/** 本通道没有可见角色时不注册这族工具：工具在手、团队全空是「入口看得见、点进去全是错」。 */
export function shouldRegisterTools(visibleAgentCount: number): boolean {
	return visibleAgentCount > 0;
}

/**
 * 日志里 detail 单值截断。`args` 里躺着 `Task: <完整正文>`（实测 2.8–4.5 KB），
 * 不截的话外层那个 240 字上限等于没有，还可能把密钥全文落盘。
 */
export function truncateDetailArg(value: string, max = 200): string {
	return value.length > max ? `${value.slice(0, max)}…(${value.length}B)` : value;
}

/**
 * 工具参数里按次指定的模型能不能直接进 `--model`。
 *
 * 空串 / 纯空白 / 带奇怪字符一律当「没传」：`buildChildArgs` 的 `if (model)` 会
 * 静默跳过空串，子进程于是回落到 **pi 的 settings 默认模型**（不是派活方的）——
 * 静默换档比报错难查。
 */
export function validModelSpec(s: string | undefined): string | undefined {
	const t = s?.trim();
	return t && /^[\w./:-]+$/.test(t) ? t : undefined;
}

/**
 * 读 frontmatter 文本里的一个列表字段，**四种合法写法都认**：逗号串、`[a, b]` 流式序列、
 * 块状列表、带引号的值。运行时（`parseToolList`）前三种都接受，只认一种会把正确的文件判成错。
 *
 * 放在这里而不是 `scripts/check-agents.ts`：它要能被单测与变异钉住 ——
 * 发布门自己错了，比它想拦的那个错更难发现。
 *
 * ⚠ 用 `[ \t]*` 而不是 `\s*`：`\s` 会吃掉换行，把块状列表的第一项 `- read` 当成值。
 */
function parseListField(fm: string, key: string): string[] | undefined {
	// key 容忍引号（`"requires": x` 是合法 YAML，运行时 YAML 解析认它），元字符要转义 ——
	// 眼下 key 都是字面量，但 `requires-v2` 之类以后加进来会静默失配。
	const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const m = new RegExp(`^["']?${k}["']?[ \\t]*:[ \\t]*(.*)$`, "m").exec(fm);
	if (!m) return undefined;
	// **先剥行内注释再判流式序列**：`[vision]  # c` 若先剥括号，`]$` 锚不到末尾，
	// 剩下的 `vision]` 会被当成能力名 —— 发布门误杀合法写法。
	// shortcut: 引号里的 `#` 也会被剥（`"a # b"` → `"a`）；角色 md 里没这种写法，
	// 真出现时改成「引号外扫描」。
	const raw = (m[1] ?? "").replace(/\s+#.*$/, "").trim();
	const clean = (t: string) =>
		t
			.replace(/\s+#.*$/, "")
			.trim()
			.replace(/^["']|["']$/g, "")
			.trim();
	if (raw.startsWith("[")) {
		return raw.replace(/^\[|\]$/g, "").split(",").map(clean).filter(Boolean);
	}
	if (raw) return raw.split(",").map(clean).filter(Boolean);
	// 块状列表：紧跟 value 的、以 `- ` 开头的连续行
	const items: string[] = [];
	// `\r?\n`：CRLF 行尾的 `\r` 会让 `(.+)$` 失配（`.` 不吃 `\r`），块状列表整段读成空。
	for (const line of fm.slice((m.index ?? 0) + m[0].length).split(/\r?\n/)) {
		// 值后面紧跟换行，所以第一行必然空 —— 只在还没开始时跳过空行。
		if (items.length === 0 && line.trim() === "") continue;
		const hit = /^\s*-\s*(.+)$/.exec(line);
		if (!hit) break;
		items.push(clean(hit[1] ?? ""));
	}
	return items.filter(Boolean);
}

export function parseToolsFrontmatter(fm: string): string[] | undefined {
	return parseListField(fm, "tools");
}

/** 同 `parseToolsFrontmatter`，给 `scripts/check-agents.ts` 用 —— 发布门与运行时同源。 */
export function parseRequiresFrontmatter(fm: string): string[] | undefined {
	return parseListField(fm, "requires");
}

/**
 * 环境变量里的只读标记。
 *
 * 只认 `"1"` 是错的：人手工 export 时写的几乎总是 `true`，而拼错一个值的后果是
 * **静默放宽**（子 agent 拿回 write/edit），不是报错。
 */
export function envReadOnly(v: string | undefined): boolean {
	return /^(1|true|yes|on)$/i.test((v ?? "").trim());
}

/** pi 允许的思考档。用来校验从台账回放的字符串 —— 台账是外部可写的 JSON。 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** 角色语义档。偏移表在 B2 接上（换模型时 tier 不动，只改 modelBaseline）。 */
export type ThinkingTier = "light" | "normal" | "heavy" | "deep";

/** 台账里的 thinkingLevel 是裸字符串：回放前必须过枚举，否则坏台账会让 `--thinking garbage` 报错。 */
export function validThinkingLevel(s: string | undefined): (typeof THINKING_LEVELS)[number] | undefined {
	return THINKING_LEVELS.find((l) => l === s);
}

/**
 * `PI_SUBAGENT_ROLE_MODELS` 三态。
 *
 * - `on`（缺省）：配置面（roleModels）+ 默认规则全开
 * - `no-default`：只跳过「未配角色按 baseline 默认档」那一层，`tier` / `level` 照常
 * - `off`（或 `0`）：全不生效，链退化为 `参数 > 派活方 > undefined`，等于改前的非钉模型路径
 *
 * 按**字符串白名单**判而不是 `!== "0"`：三态下那个写法要靠二次判断，`Boolean("0")`
 * 是 true 的坑本仓踩过。未知值一律 fail-open（拼错 = 全开），与 `PI_SUBAGENT_PREEMPT` 同向。
 */
export type RoleModelsMode = "on" | "no-default" | "off";
export function roleModelsMode(raw: string | undefined = process.env.PI_SUBAGENT_ROLE_MODELS): RoleModelsMode {
	const v = (raw ?? "").trim().toLowerCase();
	if (v === "off" || v === "0") return "off";
	if (v === "no-default") return "no-default";
	return "on";
}

/** 配置期发现的问题。stage 与 §5 日志面一一对应；`detail` 只放短标量（落盘不截断）。 */
export interface ConfigIssue {
	stage: string;
	message: string;
	detail?: Record<string, unknown>;
}

/** `roleModels[key]` 归一后的形状。 */
export interface RoleModel {
	model?: string;
	level?: ThinkingLevel;
	tier?: ThinkingTier;
}

export const THINKING_TIERS = ["light", "normal", "heavy", "deep"] as const;

/**
 * tier 的偏移。`light` 更浅、`deep` 更深；换算 = `anchor + 偏移`，**必须饱和**。
 *
 * 不饱和的话 `anchor=max` + `deep` 会算出七档之外的串，`clampThinkingLevel` 见到
 * 未知值走 `availableLevels[0]` —— 对裁掉低档的模型就是 `off`，**思考被静默关掉**。
 */
export const TIER_OFFSET: Record<ThinkingTier, number> = { light: -1, normal: 0, heavy: 1, deep: 2 };

/** `anchor + 偏移` → 合法档位（夹在 `THINKING_LEVELS` 索引范围内）。 */
export function tierToLevel(anchor: ThinkingLevel, tier: ThinkingTier): { level: ThinkingLevel; clamped: boolean } {
	const idx = THINKING_LEVELS.indexOf(anchor) + TIER_OFFSET[tier];
	const bounded = Math.max(0, Math.min(THINKING_LEVELS.length - 1, idx));
	return { level: THINKING_LEVELS[bounded]!, clamped: bounded !== idx };
}

/** `modelBaseline` 归一后的形状。 */
export interface BaselineEntry {
	anchor: ThinkingLevel;
	default?: ThinkingLevel;
}

/**
 * `roleModels[key]` 的归一与校验。**住运行时侧**（不是 `check-agents`）：
 * 发布门只跑在本机，本机 clone 下来根本不跑；而且解析器住这里才能被单测与变异钉住。
 */
export function normalizeRoleModel(raw: unknown): { roleModel: RoleModel | null; issues: ConfigIssue[] } {
	const issues: ConfigIssue[] = [];
	if (raw === null || raw === undefined) {
		return {
			roleModel: null,
			issues: [{ stage: "roleModels-empty", message: "roleModels 条目为空 → 按「未配置」处理", detail: {} }],
		};
	}
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return {
			roleModel: null,
			issues: [{ stage: "roleModels-invalid", message: "roleModels 条目不是对象 → 按「未配置」处理", detail: { value: String(raw) } }],
		};
	}
	const o = raw as Record<string, unknown>;
	const out: RoleModel = {};
	// 拼错字段名（`tiers` / `thinkLevel`）是最常见的一类错配：不报就等于「配了没生效」。
	for (const k of Object.keys(o)) {
		if (!["model", "level", "tier"].includes(k)) {
			issues.push({ stage: "roleModels-invalid", message: `roleModels 里有未知字段「${k}」→ 已忽略`, detail: { field: k } });
		}
	}

	if (o.model !== undefined) {
		const v = typeof o.model === "string" ? validModelSpec(o.model) : undefined;
		if (!v) {
			issues.push({ stage: "roleModels-invalid", message: "roleModels.model 形状非法 → 已丢弃", detail: { field: "model", value: String(o.model) } });
		} else out.model = v;  // **不在这里剥 `-hr`**：剥壳信息要留给 modelOriginal 做证据
	}

	const level = validThinkingLevel(typeof o.level === "string" ? o.level : undefined);
	if (o.level !== undefined && !level) {
		issues.push({ stage: "roleModels-invalid", message: "roleModels.level 不在七档内 → 已丢弃", detail: { field: "level", value: String(o.level) } });
	}
	const tier =
		typeof o.tier === "string" && (THINKING_TIERS as readonly string[]).includes(o.tier)
			? (o.tier as ThinkingTier)
			: undefined;
	if (o.tier !== undefined && !tier) {
		issues.push({ stage: "roleModels-invalid", message: "roleModels.tier 不在四类内 → 已丢弃", detail: { field: "tier", value: String(o.tier) } });
	}
	if (level) out.level = level;
	if (tier) out.tier = tier;

	// 两个同时写：取 level（精确压过语义），但必须留痕 —— 静默取一个是最难查的错配。
	if (level && tier) {
		issues.push({ stage: "roleModels-conflict", message: "tier 与 level 同时写 → 取 level", detail: { tier, level } });
	}
	if (!out.model && !out.level && !out.tier) return { roleModel: null, issues };
	// 只钉模型、没有档位：合法，但要知道「它不会改变档位继承」。
	if (out.model && !out.level && !out.tier) {
		issues.push({ stage: "roleModels-model-only", message: "只配了 model、没有 tier/level → 档位仍按默认规则", detail: {} });
	}
	return { roleModel: out, issues };
}

/** `modelBaseline` 的归一。键先剥 `-hr`（用户在 models.json 里看到的就是那个名字）。 */
export function normalizeBaseline(raw: Record<string, unknown> | undefined): {
	baseline: Record<string, BaselineEntry>;
	issues: ConfigIssue[];
} {
	const baseline: Record<string, BaselineEntry> = {};
	const issues: ConfigIssue[] = [];
	for (const [key, v] of Object.entries(raw ?? {})) {
		const name = stripDynamicProvider(key.trim());
		const entry: unknown = typeof v === "string" ? { anchor: v } : v;
		const anchor = validThinkingLevel(
			typeof (entry as { anchor?: unknown })?.anchor === "string" ? (entry as { anchor: string }).anchor : undefined,
		);
		const dflt = validThinkingLevel(
			typeof (entry as { default?: unknown })?.default === "string" ? (entry as { default: string }).default : undefined,
		);
		if (!name || !anchor) {
			issues.push({ stage: "modelBaseline-invalid", message: `modelBaseline["${key}"] 的 anchor 不在七档内 → 整条丢弃`, detail: { key, value: String(v) } });
			continue;
		}
		if ((entry as { default?: unknown }).default !== undefined && !dflt) {
			issues.push({ stage: "modelBaseline-invalid", message: `modelBaseline["${key}"].default 不在七档内 → 回落到 anchor`, detail: { key, field: "default", value: String((entry as { default: unknown }).default) } });
		}
		baseline[name!] = dflt ? { anchor, default: dflt } : { anchor };
	}
	return { baseline, issues };
}

/** 这一档是谁定的。台账/结果里用它回答「为什么是这个档」，`param` 与 `resume` 必须分开。 */
export type ThinkingSource = "param" | "resume" | "level" | "tier" | "default" | "ctx" | "none";

export interface ModelThinkingInput {
	/** 工具参数。续跑时由调用方置空（值走 resume*），否则来源会被误记成 param。 */
	paramsModel?: string;
	paramsLevel?: string;
	/** 续跑回放的台账值。 */
	resumeModel?: string;
	resumeLevel?: string;
	/** 角色 md 的 `model:`。 */
	agentModel?: string;
	/** 派活方当前会话。 */
	dispatchModel?: string;
	dispatchLevel?: string;
	/** 归一后的 `roleModels[key]`（`applyRoleModels` 产出）。 */
	roleModel?: RoleModel;
	/** 归一后的 `modelBaseline`。 */
	baseline?: Record<string, BaselineEntry>;
	/** 目标模型是否声明了 reasoning。**惰性回调**：模型名由本函数算出，能力只能之后再查。 */
	capability?: (model: string | undefined) => "reasoning" | "none" | "unknown";
	mode: RoleModelsMode;
}

export interface ModelThinkingResult {
	model?: string;
	/** 剥 `-hr` 之前用户实际写的名字。子进程报 `Model not found` 时日志里的名字必须能对上配置。 */
	modelOriginal?: string;
	thinkingLevel?: ThinkingLevel;
	source: ThinkingSource;
	tier?: ThinkingTier;
	/** 本次解析发现的配置问题。调用方带 sessionId 上报（发现期上报会挂错任务）。 */
	issues: ConfigIssue[];
}

/**
 * 把「本次派活拿到的 model/档位」拆成参数与续跑两路。
 *
 * 续跑时调用方把台账值塞进同一个 `opts.model/opts.thinkingLevel`；不拆的话
 * `source` 一律记成 `param` —— 台账里会写着一个用户从没传过的值，而且分不出
 * 「他改挡了」与「系统 sticky」。单独成函数就是为了能断言：两个三元写反时，
 * 链本身完全正常，只有来源错，没有这条测试就一点信号都没有。
 */
export function splitResumeInputs(opts: {
	resume?: boolean;
	model?: string;
	thinkingLevel?: string;
}): Pick<ModelThinkingInput, "paramsModel" | "paramsLevel" | "resumeModel" | "resumeLevel"> {
	const resume = opts.resume === true;
	return {
		paramsModel: resume ? undefined : opts.model,
		paramsLevel: resume ? undefined : opts.thinkingLevel,
		resumeModel: resume ? opts.model : undefined,
		resumeLevel: resume ? opts.thinkingLevel : undefined,
	};
}

/**
 * 未配 tier/level 的角色用哪一档。**单独成函数**：这一格最容易做错
 * （「有没有 baseline」、「capability 到底是查不到还是 reasoning:false」），
 * 方案 T1.2 要求它有自己的靶，不该埋进解析链里。
 *
 * - 模型在 `modelBaseline` 里 → 用它的 `default`（缺省 = `anchor`）
 * - 不在表里但声明了 reasoning → `high`
 * - 查不到能力 / `reasoning:false` → 无意见（`level` 为空，由调用方回落 ctx）
 */
export function defaultLevelFor(
	model: string | undefined,
	baseline: Record<string, BaselineEntry> | undefined,
	capability: ((m: string | undefined) => "reasoning" | "none" | "unknown") | undefined,
): { level?: ThinkingLevel; why: "baseline-default" | "baseline-anchor" | "capability-high" | "unresolved" } {
	const entry = model ? baseline?.[model] : undefined;
	if (entry) {
		return entry.default
			? { level: entry.default, why: "baseline-default" }
			: { level: entry.anchor, why: "baseline-anchor" };
	}
	const cap = capability?.(model) ?? "unknown";
	if (cap === "reasoning") return { level: "high", why: "capability-high" };
	return { why: "unresolved" };
}

/**
 * 模型与思考档的唯一解析点。抽成纯函数才能被单测与变异钉住 —— 内联在
 * `runSingleAgentOnce` 里时，现有覆盖只有 `tests/wiring.test.ts` 的源码字符串匹配，
 * 等于把判据建在缩进和措辞上。
 *
 * 顺序（每一级都可回落到下一级，`source` 记「实际生效的那一级」）：
 *   model:    参数 > 续跑台账 > roleModels.model > 角色 md > 派活方
 *   thinking: 参数 > 续跑台账 > roleModels.level > tier换算 > 默认档 > 派活方 > 不传
 */
export function resolveModelThinking(i: ModelThinkingInput): ModelThinkingResult {
	const issues: ConfigIssue[] = [];
	const pick = (raw: string | undefined, field: string): string | undefined => {
		if (raw === undefined) return undefined;
		const v = validModelSpec(raw);
		// 只有「给了值但形状不对」才报；空串/缺省是正常状态，报了就是每批刷噪音。
		if (!v && String(raw).trim()) {
			issues.push({ stage: "model-invalid", message: `${field} 的模型值形状非法 → 已丢弃`, detail: { field, value: String(raw) } });
		}
		return v;
	};

	const requestedModel =
		pick(i.paramsModel, "param") ??
		pick(i.resumeModel, "resume") ??
		// `roleModels.model` 是**只钉模型、不动档位**的那一格：配了就一定生效，
		// 否则它就是一条永远读不到的配置（reviewer 实测出来的死字段）。
		(i.mode === "off" ? undefined : pick(i.roleModel?.model, "roleModel"));
	const chosen = requestedModel ?? pick(i.agentModel, "role") ?? pick(i.dispatchModel, "ctx");
	const model = stripDynamicProvider(chosen);
	const modelOriginal = chosen && chosen !== model ? chosen : undefined;

	// off 态：配置面整段不参与，但仍要过枚举（坏配置不能变成 `--thinking garbage`）。
	const off = i.mode === "off";
	const roleModel = off ? undefined : i.roleModel;
	const tier = roleModel?.tier;

	// 档位非法要留痕：静默回落最坏的一种是「用户以为设了」。
	for (const [raw, field] of [[i.paramsLevel, "param"], [i.dispatchLevel, "ctx"]] as const) {
		if (raw !== undefined && !validThinkingLevel(raw)) {
			issues.push({ stage: "thinking-invalid", message: `${field} 的档位不在七档内 → 已丢弃`, detail: { field, raw: String(raw) } });
		}
	}
	if (i.resumeLevel !== undefined && !validThinkingLevel(i.resumeLevel)) {
		issues.push({ stage: "thinking-resume-invalid", message: "台账回放的档位不在七档内 → 已重算", detail: { raw: String(i.resumeLevel) } });
	}

	// 续跑沿用的是台账档位。若它与「按现在的配置重算」不同，用户改配置后看到的
	// 就是「没反应」—— 必须留一条，否则这永远是排查题。
	const resumeLevel = validThinkingLevel(i.resumeLevel);
	if (resumeLevel) {
		const recomputed = resolveModelThinking({ ...i, resumeLevel: undefined, resumeModel: undefined });
		if (recomputed.thinkingLevel && recomputed.thinkingLevel !== resumeLevel) {
			issues.push({
				stage: "thinking-resume-sticky",
				message: `续跑沿用台账档位「${resumeLevel}」，但按当前配置会算成「${recomputed.thinkingLevel}」`,
				detail: { old: resumeLevel, new: recomputed.thinkingLevel, source: recomputed.source },
			});
		}
	}

	const direct: Array<[ThinkingLevel | undefined, ThinkingSource]> = [
		[validThinkingLevel(i.paramsLevel), "param"],
		[validThinkingLevel(i.resumeLevel), "resume"],
		[validThinkingLevel(roleModel?.level), "level"],
	];
	for (const [level, source] of direct) {
		if (level) return { model, modelOriginal, thinkingLevel: level, source, tier, issues };
	}

	// tier → baseline 锚点 + 偏移。缺 baseline 是**合法但失效**的状态：tier 无声地不起作用，
	// 所以必须留痕（`modelBaseline-missing`），否则半年后没人解释得出「为什么 tier 没生效」。
	if (tier) {
		const entry = model ? i.baseline?.[model] : undefined;
		if (!entry) {
			if (model && (i.capability?.(model) ?? "unknown") === "unknown") {
				issues.push({
					stage: "model-unknown",
					message: `角色配了 tier「${tier}」，但模型 ${model} 既不在 modelBaseline、也查不到 → 档位没有依据`,
					detail: { where: "baseline", tier, model },
				});
			}
			issues.push({
				stage: "modelBaseline-missing",
				message: `角色配了 tier「${tier}」但 modelBaseline 里没有 ${model ?? "（未知模型）"} → 这个 tier 不生效`,
				detail: { tier, model },
			});
		} else {
			const { level, clamped } = tierToLevel(entry.anchor, tier);
			if (clamped) {
				issues.push({
					stage: "thinking-clamped-range",
					message: `anchor「${entry.anchor}」${TIER_OFFSET[tier] >= 0 ? "+" : ""}${TIER_OFFSET[tier]} 越界 → 饱和到「${level}」`,
					detail: { anchor: entry.anchor, tier, level },
				});
			}
			return { model, modelOriginal, thinkingLevel: level, source: "tier", tier, issues };
		}
	}

	// 默认档：只给「没配 tier/level」的角色。`no-default` 关的就是这一层。
	if (i.mode === "on") {
		const dflt = defaultLevelFor(model, i.baseline, i.capability);
		if (dflt.level) {
			const ctxLevel = validThinkingLevel(i.dispatchLevel);
			if (ctxLevel && ctxLevel !== dflt.level) {
				issues.push({
					stage: "thinking-ctx-overridden",
					message: `默认档「${dflt.level}」覆盖了派活方的「${ctxLevel}」`,
					detail: { rule: dflt.level, ctx: ctxLevel, model, why: dflt.why },
				});
			}
			return { model, modelOriginal, thinkingLevel: dflt.level, source: "default", tier, issues };
		}
		if (model) {
			issues.push({
				stage: "thinking-default-unresolved",
				message: `模型 ${model} 不在 modelBaseline 里、也没有可用的能力判定 → 档位回落到派活方`,
				detail: { model, why: i.capability === undefined ? "capability-unknown" : (i.capability(model) === "none" ? "reasoning-off" : "capability-unknown") },
			});
		}
	}

	const ctx = validThinkingLevel(i.dispatchLevel);
	if (ctx) return { model, modelOriginal, thinkingLevel: ctx, source: "ctx", tier, issues };

	// 整条链全空：不传 --thinking（子进程走 pi 默认）。每批都会出现，只落盘。
	issues.push({ stage: "thinking-none", message: "模型与档位四个来源全空 → 不传 --thinking", detail: { model } });
	return { model, modelOriginal, source: "none", tier, issues };
}

/**
 * 把 `*-hr` 这类**由扩展动态注册**的 provider 降级回源 provider。
 *
 * 子 agent 是独立 pi 进程，`--model X` 在**扩展注册 provider 之前**就被解析。
 * 主会话被 provider 切换扩展切到 `provider-hr` 后，派活方 `ctx.model` 就是这个名，
 * 原样传下去子进程必报 `Model "provider-hr/..." not found`、`turns=0` 秒退 ——
 * 而主会话自己好好的，表现为「派活偶发失败、重试又好了」。
 *
 * 剥在 `buildChildArgs` 内部而不是只靠调用方：`--model` 只有这一个出口，
 * 漏一处就是派活全挂（2026-10-26 实测漏过一次）。幂等，调用方多剥一层无害。
 */
export function stripDynamicProvider(model: string | undefined): string | undefined {
	if (!model || !model.includes("/")) return model;
	const [provider, ...rest] = model.split("/");
	if (!provider.endsWith("-hr")) return model;
	return [provider.slice(0, -"-hr".length), ...rest].join("/");
}

export interface ChildArgInput {
	sessionId: string;
	model?: string;
	thinkingLevel?: string;
	/** `null` = 不传 `--tools`，继承 pi 的默认选择 */
	tools: string[] | null;
	/** `null` = 不到顶，不排除任何工具 */
	excludes: string | null;
	promptPath?: string | null;
	skillDir?: string | null;
	task: string;
}

/**
 * 拼子进程的 argv。抽出来是因为这段是 4.1 的主战场 —— 参数顺序、空值跳过、
 * 白名单与排除的先后，错了只有真派活才看得出来。
 */
export function buildChildArgs(i: ChildArgInput): string[] {
	const args: string[] = ["--mode", "json", "-p", "--session-id", i.sessionId];
	const model = i.model && stripDynamicProvider(i.model);
	if (model) args.push("--model", model);
	if (i.thinkingLevel) args.push("--thinking", i.thinkingLevel);
	// 空数组也是 truthy：不挡的话会拼出 `--tools ""`，等于把子进程的工具全关掉
	if (i.tools && i.tools.length > 0) args.push("--tools", i.tools.join(","));
	if (i.excludes) args.push("--exclude-tools", i.excludes);
	if (i.skillDir) args.push("--skill", i.skillDir);
	if (i.promptPath) args.push("--append-system-prompt", i.promptPath);
	args.push(`Task: ${i.task}`);
	return args;
}

export interface PiInvocationInput {
	/** `process.argv[1]` —— 当前跑的是哪个脚本 */
	currentScript: string | undefined;
	/** `process.execPath` —— 用哪个解释器 */
	execPath: string;
	/** 路径存在性探测。注入是为了能测「解释器已被删」这条真实路径 */
	exists: (p: string) => boolean;
	/** 要传给 pi 的参数（已由 `buildChildArgs` 拼好） */
	args: string[];
}

/**
 * 决定用哪个可执行文件拉起子 pi 进程。
 *
 * **两个路径都得验活，缺一不可**：`argv[1]`（跑的是哪个脚本）和 `execPath`
 * （用哪个解释器）是两个独立路径，只验前者就会拼出 `spawn <已删除的解释器>`。
 * 2026-11-08 实测踩过：Homebrew 把 node 从 26.3.0 升到 26.13.0_2，旧目录被删，
 * 而活着的 pi 进程 `process.execPath` 仍指向旧路径 —— 所有从它派出的子 agent 全部
 * `spawn /opt/homebrew/Cellar/node/26.3.0/bin/node ENOENT`，静默、无提示。
 *
 * 解释器不在时退回 `PATH` 里的 `pi`（shim，自己会找当前解释器）。
 */
export function resolvePiInvocation(i: PiInvocationInput): { command: string; args: string[] } {
	const { currentScript, execPath, exists, args } = i;
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	const execAlive = exists(execPath);

	// 脚本和解释器都在 → 原样复用（bun 单文件可执行里 argv[1] 是虚拟路径，走不到这）
	if (currentScript && !isBunVirtualScript && exists(currentScript) && execAlive) {
		return { command: execPath, args: [currentScript, ...args] };
	}

	// 解释器活着但不是 node/bun（pi 自己的可执行文件）→ 直接调它，不带脚本
	// shortcut: 判据只认 node/bun 两个名字，且依赖 toLowerCase —— Windows 上
	// 大小写变体（NODE.EXE）、非标准解释器路径名（pkg、deno、nvm shim）没有断言钉住。
	// 出现第一个 Windows / 非标准运行时用户时补测并收紧正则。
	const execName = execPath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (execAlive && !isGenericRuntime) {
		return { command: execPath, args };
	}

	// 其余一律退回 PATH 里的 pi：解释器被删、脚本被删、或本就是通用运行时
	return { command: "pi", args };
}
