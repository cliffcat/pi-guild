// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`check-public.ts —— 公开仓 / 发布包的双门扫描（私货泄露判据）\n用法：无参数。扫 git ls-files 与 dist/ 两处。`);
	process.exit(0);
}

/**
 * 公开前的泄露扫描。两个门一起过。
 *
 * **公开仓门**：`git ls-files` 减去排除项 —— 仓库公开后任何人能读到的文件。
 * **发布门**：`dist/` 里的产物 —— `npm publish` 真正传上去的文件（存在时才扫）。
 *
 * 为什么两个都要：它们不是包含关系。
 *   - 发布包 67 个文件（`package.json` 的 `files` 决定），公开仓 97 个 —— 后者多出
 *     `tests/`、`CHANGELOG.md`、`package.json` 自身这些「不发但公开」的。
 *   - 反过来 `dist/package.json` 是构建时派生的，源码树里没有，只在发布门那一侧。
 * 按「发布什么检查什么」办：两个集合各查一遍，别指望一个覆盖另一个。
 *
 * 这条判断必须变成可执行的东西 —— 脱敏做了三遍、漏了三遍，前两遍都是按「我记得的
 * 私有词」扫，第三遍才想通要按「会公开的文件集」扫。快照对比：
 *   `npm pack` 67 个 vs `git ls-files` 913 个 —— 差 30 倍的 800 多个文件
 *   （25 个团队的角色提示词、`.learnings/`、`index.local.json`）从来没被扫过。
 *
 * 私货团队名从 `agents/index.local.json` 读，不写进这个文件：脚本随包发布，把名单
 * 写进来等于把业务地图塞进包里，比原来泄露得更狠。别人装上跑的时候 local 索引是空的，
 * 这一项自然不扫，不会误报。
 *
 * 不查「私有工具链名」这类无法枚举的东西 —— 那份名单只存在于脑子里，编成列表就是猜。
 * 这一层靠人审，脚本只挡能写成判据的。
 *
 * 跑法：`bun scripts/check-public.ts`（`bun run release` 里在 `build:dist` 之后跑）
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const AGENTS = join(ROOT, "agents");

/** 下面几条正则以字面量形式出现在源码里，扫到自己会自匹配。 */
const SELF = "scripts/check-public.ts";

/** 明确不进公开仓的顶层目录。`agents/` 不在这里，它另有一套「默认全不公开」的白名单。 */
const EXCLUDE_PREFIX = [".learnings/", "docs/"];
const AGENTS_PUBLIC = ["agents/index.json", "agents/pi-dev-team/", "agents/gstack/"];

function trackedFiles(): string[] {
	try {
		return execFileSync("git", ["-c", "core.quotepath=false", "ls-files"], {
			cwd: ROOT,
			encoding: "utf-8",
			maxBuffer: 32 * 1024 * 1024,
		})
			.split("\n")
			.filter(Boolean);
	} catch {
		// 不在 git 仓里 —— `pi install` 装下去之后再跑就是这种情形，没有「公开面」可言
		return [];
	}
}

function isPublic(file: string): boolean {
	if (file.startsWith("agents/")) return AGENTS_PUBLIC.some((k) => file.startsWith(k));
	return !EXCLUDE_PREFIX.some((p) => file.startsWith(p));
}

/** git 跟踪了哪些团队目录 —— 这才是「公开」的判据。 */
function trackedTeams(): Set<string> {
	try {
		const out = execFileSync("git", ["ls-files", "agents/"], { cwd: ROOT, encoding: "utf-8" });
		// 不能用 `^agents\/([^/]+)\/` —— 软链团队在 git 里是一条路径 `agents/<team>`，
		// 后面没有斜杠，要求斜杠会把每一个软链团队都漏掉（它们会被当成私货）。
		// 也不能用 `[^/]+`：字符类里的 `[^/]` 会吃掉换行，一个匹配能跨多行，
		// 于是 `agents/foo\nagents/bar` 被捕获成 `foo\nagents`。排除 `\n` 与 `\r`。
		return new Set([...out.matchAll(/^agents\/([^/\r\n]+)/gm)].map((m) => m[1]));
	} catch {
		return new Set();
	}
}

/** 读一个索引文件的 teams 段。 */
function teamsOf(name: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(readFileSync(join(AGENTS, name), "utf-8")) as {
			teams?: Record<string, unknown>;
		};
		return parsed.teams ?? {};
	} catch {
		return {};
	}
}

const tracked = trackedTeams();
const localTeams = Object.keys(teamsOf("index.local.json"));

/**
 * 本机私货团队名。
 *
 * 判据是「在 local 索引里、且 git 没跟踪」。**不是**「index.json 没声明」——
 * 公开仓里可以有公开但不进 npm 包的团队（靠目录扫描被发现），它们同样住在
 * local 索引里。只看 index.json 会把它们全当成私货，然后对 .gitignore 里的
 * 白名单行报「私货团队名泄露」。
 */
const privateTeams = localTeams.filter((t) => !tracked.has(t));

// 以下两条是防「静默假绿」：这个门的强度完全取决于私货判据有多少条，
// 而它又完全取决于 `git ls-files` —— 那条命令失败时会静默返回空集，
// 判据就从 18 条退化成 4 条，输出依旧是 ✓。
if (tracked.size === 0 && localTeams.length > 0) {
	console.warn(
		`  WARN  git ls-files agents/ 读不到（本机有 ${localTeams.length} 个 local 团队），私货判据已退化成 0 条`,
	);
}
if (privateTeams.length === 0 && localTeams.length > 0) {
	console.log(`· 私货判据跳过：本仓跟踪了 local 索引里的全部 ${localTeams.length} 个团队（不是公开仓）`);
}

function walk(dir: string, prefix = ""): string[] {
	const out: string[] = [];
	try {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const name = String(e.name);
			const rel = prefix ? `${prefix}/${name}` : name;
			if (e.isDirectory()) out.push(...walk(join(dir, name), rel));
			else out.push(rel);
		}
	} catch {
		// 目录读不了就当空的
	}
	return out;
}

const escapes = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CHECKS: { label: string; re: RegExp }[] = [
	// 占位符不算：`/Users/<you>/`、`/Users/.../`、`/Users/someone/` 在文档里是合法的。
	// 末尾斜杠不是必需的 —— `/Users/foo` 单独出现同样泄露。
	{ label: "真实用户目录", re: /\/Users\/(?!<|\.\.\.|someone(?:\/|\b)|you(?:\/|\b))[A-Za-z][\w.-]*/ },
	// 台账 id 形如 sa-mvk3abcde-9d95bb1c。前缀段长度不固定（生成端是随机串），
	// 只锚前 4 位、不要求词边界 —— 真实的 id 后面往往还接着字符。
	{ label: "真实 run id", re: /\bsa-m[a-z0-9]{4,}/ },
	{ label: "内网 IP", re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/ },
	// 苹果序列号 10–12 位、型号编码 `MKGP3CH/A` 形式、机型字符串 `MacBookPro18,3`。
	// 型号不能只写 `\bMKGP3\b` —— 真值是 `MKGP3CH/A`，后面紧跟字母，词边界不成立。
	{ label: "机器序列号", re: /\b(?:C0[0-9A-Z]{8,10}|MKGP[0-9A-Z/]*|MacBookPro\d+,\d+)\b/ },
];
for (const team of privateTeams) {
	CHECKS.push({ label: `私货团队 ${team}`, re: new RegExp(`\\b${escapes(team)}\\b`) });
}

interface Hit {
	file: string;
	line: number;
	what: string;
	label: string;
}

/** 扫一个文件集；`baseDir` 是这些相对路径的根。 */
function scan(baseDir: string, files: string[]): { hits: Hit[]; scanned: number } {
	const hits: Hit[] = [];
	let scanned = 0;
	for (const file of files) {
		if (file === SELF) continue;
		let text: string;
		try {
			if (!statSync(join(baseDir, file)).isFile()) continue;
			text = readFileSync(join(baseDir, file), "utf-8");
		} catch {
			continue;
		}
		if (text.includes("\u0000")) continue; // 二进制不扫
		scanned++;
		const lines = text.split("\n");
		for (const { label, re } of CHECKS) {
			for (let i = 0; i < lines.length; i++) {
				const m = lines[i].match(re);
				if (m) hits.push({ file, line: i + 1, what: m[0], label });
			}
		}
	}
	return { hits, scanned };
}

const failed: string[] = [];

// ── 公开仓门 ──
const publicFiles = trackedFiles().filter(isPublic);
if (publicFiles.length === 0) {
	console.log("· 公开仓门：不在 git 仓里，跳过（装上之后跑属于正常情形）");
} else {
	const { hits, scanned } = scan(ROOT, publicFiles);
	for (const h of hits) failed.push(`公开仓  ${h.file}:${h.line}  ${h.label}「${h.what}」`);
	if (hits.length === 0) {
		console.log(`✓ 公开仓门：${scanned} 个文件 · ${CHECKS.length} 项判据 0 命中`);
	}
}

// ── 发布门 ──
const DIST = join(ROOT, "dist");
if (!existsSync(DIST)) {
	console.log("· 发布门：dist/ 不存在，跳过（先跑 bun run build:dist）");
} else {
	const { hits, scanned } = scan(DIST, walk(DIST));
	for (const h of hits) failed.push(`发布包  dist/${h.file}:${h.line}  ${h.label}「${h.what}」`);
	if (hits.length === 0) {
		console.log(`✓ 发布门：${scanned} 个文件 · ${CHECKS.length} 项判据 0 命中`);
	}
}

if (failed.length > 0) {
	for (const f of failed) console.error(`  FAIL  ${f}`);
	console.error(`\n${failed.length} 处命中，拒绝发布 —— 这些串会随公开仓和 npm 包一起出去`);
	process.exit(1);
}

// 两个门都跳过时给个提示，免得以为它查过了
if (publicFiles.length === 0 && !existsSync(DIST)) {
	console.error("✗ 两个门都没扫到东西（不在 git 仓里，dist/ 也不存在）");
	process.exit(1);
}
