// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`check-docs.ts —— 检查文档与代码是否一致\n用法：无参数。比 README Module map 行数、docs/索引.md 覆盖、函数名、环境变量。`);
	process.exit(0);
}

/**
 * 文档与代码的一致性断言。
 *
 * 为什么要有这个：`README` 的 Module map 行数、`docs/索引.md` 的文件清单、
 * 文档里写的函数名，全是**会静默漂移**的东西——代码改了文档不动，没人报错，
 * 直到有人照文档去找一个已经不存在的函数。
 *
 * 判据刻意松紧有别：
 *  - 文件存在 / 函数存在 / 环境变量存在 → **严格**（不存在的就是错的）
 *  - 行数 → **超过 30% 偏差才报**（每次小改动都红会让人习惯性无视）
 *
 * 跑法：`bun scripts/check-docs.ts`
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC_DIR = join(ROOT, "extensions/subagent");
const SCRIPTS_DIR = join(ROOT, "scripts");

const errors: string[] = [];
const notes: string[] = [];

const srcFiles = readdirSync(SRC_DIR).filter((f) => f.endsWith(".ts"));
const lineCount: Record<string, number> = {};
const allSource = srcFiles
	.map((f) => {
		const text = readFileSync(join(SRC_DIR, f), "utf-8");
		lineCount[f] = text.split("\n").length;
		return text;
	})
	.join("\n");

/**
 * `scripts/` 也要算：Tuning 表里不只扩展的环境变量。`PI_MUTATION_LOCK_WAIT_MS` 属于
 * 变异脚本，只扫 `extensions/subagent/` 时它会被判成「文档写了但代码没有」——
 * 那是误报，而误报会训练人忽略这道闸。
 */
const scriptsSource = readdirSync(SCRIPTS_DIR)
	.filter((f) => f.endsWith(".ts"))
	.map((f) => readFileSync(join(SCRIPTS_DIR, f), "utf-8"))
	.join("\n");

const readme = readFileSync(join(ROOT, "README.md"), "utf-8");
// `docs/索引.md` 是源码 checkout 里的机制地图。公开仓不带 `docs/` 时它不存在 ——
// 缺了只意味着「少一张地图」，没理由因此红 —— 其余段落不依赖它。
const indexDoc = existsSync(join(ROOT, "docs/索引.md"))
	? readFileSync(join(ROOT, "docs/索引.md"), "utf-8")
	: "";

// ── 1. README 的 Module map：文件名要对，行数偏差不超 30% ──
const declared = [...readme.matchAll(/^(\w+\.ts)\s+\((\d+)\)/gm)];
if (declared.length === 0) {
	errors.push("README 的 Module map 一个文件都没解析出来 —— 格式改了吗？");
}
const declaredNames = new Set(declared.map((m) => m[1]));
for (const m of declared) {
	const name = m[1];
	const n = Number(m[2]);
	if (!srcFiles.includes(name)) {
		errors.push(`README Module map 写了 ${name}，但 extensions/subagent/ 下没有这个文件`);
		continue;
	}
	const real = lineCount[name];
	const drift = Math.abs(real - Number(n)) / real;
	if (drift > 0.3) {
		errors.push(
			`README 说 ${name} 是 ${n} 行，实际 ${real} 行（偏差 ${Math.round(drift * 100)}%）—— 文档该更新了`,
		);
	} else if (drift > 0.15) {
		notes.push(`${name}: README ${n} / 实际 ${real}（小偏差，可接受）`);
	}
}
for (const f of srcFiles) {
	if (!declaredNames.has(f)) errors.push(`extensions/subagent/${f} 存在，但 README 的 Module map 没列它`);
}

// ── 2. docs/索引.md 必须提到每个源文件（有这个文件才查）──
if (indexDoc) {
	for (const f of srcFiles) {
		if (!indexDoc.includes(`extensions/subagent/${f}`)) {
			errors.push(`docs/索引.md 没提到 extensions/subagent/${f} —— 代码地图该更新了`);
		}
	}
}

// ── 3. 文档里写的函数名必须真在源码里 ──
// 反引号里的 camelCase 标识符，带不带 `()` 都算。白名单排除那些「看起来像函数
// 但其实是配置值/模式名」的词 —— 放宽到不带括号是为了能抓到「文档指着一个
// 已被删掉的函数」，那是重构后最常见的一种烂。
// npm 脚本名不是源码函数：按 package.json 的 scripts 自动免检，别靠人手一格一格加
const pkgScripts = Object.keys(
	JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts ?? {},
);
const NOT_FUNCTIONS = new Set([
	"background", "terminal", "voice", "feishu", "wechat", "single", "parallel", "chain",
	"defaultTools", "confirmProjectAgents", "agentScope", "timeoutMs", "waitMs", "thinkingLevel",
	"defaultModel", "defaultProvider", "user", "project", "both", "package",
	...pkgScripts,
]);
const mentioned = new Set(
	[...(readme + indexDoc).matchAll(/`([a-z][A-Za-z0-9_]{5,})(?:\(\))?`/g)]
		.map((m) => m[1])
		.filter((w) => !NOT_FUNCTIONS.has(w)),
);
// 只报「看起来是函数但源码里没有」：出现 `(` 的、或带 3 个以上大写驼峰的
// 函数名也会出现在 scripts/（`renderTeamDoc` 等生成器）：只查扩展源码会把它误判成
// 「文档提到了但代码里没有」。误报会训练人忽略这道闸，所以两处源码一起查。
const missing = [...mentioned].filter((w) => {
	if (allSource.includes(w) || scriptsSource.includes(w)) return false;
	const looksLikeFn = /[a-z][A-Z]/.test(w) || /\(\)/.test(w);
	return looksLikeFn;
});
if (missing.length) {
	errors.push(`文档提到这些函数，但源码里找不到：${missing.join(", ")}`);
}

// ── 4. README 的 Tuning 表里每个环境变量都要在代码里出现 ──
const tuningStart = readme.indexOf("## Tuning");
const tuningEnd = readme.indexOf("\n## ", tuningStart + 5);
const tuning = tuningStart >= 0 ? readme.slice(tuningStart, tuningEnd > 0 ? tuningEnd : undefined) : "";
const envs = new Set([...tuning.matchAll(/`(PI_[A-Z0-9_]+)`/g)].map((m) => m[1]));
for (const e of envs) {
	if (!allSource.includes(e) && !scriptsSource.includes(e)) errors.push(`README 的 Tuning 表写了 ${e}，但源码里没这个变量`);
}

// ── 4b. 反向：代码里读的 PI_* 必须在 Tuning 表里有说明 ──
// 只查一个方向会漏：新增一个环境变量却忘了写表，第 4 段永远绿。
// `PI_CHANNEL` / `PI_CODING_AGENT_DIR` 由 pi 注入，不由本包定义，不归这道闸管。
const PLATFORM_ENVS = new Set(["PI_CHANNEL", "PI_CODING_AGENT_DIR"]);
const readEnvs = new Set(
	[...(allSource + scriptsSource).matchAll(/process\.env\.(PI[A-Z0-9_]+)/g)].map((m) => m[1]),
);
const undocumented = [...readEnvs].filter((e) => !envs.has(e) && !PLATFORM_ENVS.has(e));
if (undocumented.length) {
	errors.push(`代码读了这些环境变量，但 README 的 Tuning 表没写：${undocumented.join(", ")}`);
}

// ── 5. docs/团队清单.md 必须与 agents/ 一致（同一渲染函数，不另写判据） ──
const { renderTeamDoc, TEAM_DOC_PATH } = await import("./teams-doc.ts");
// 公开仓不带 docs/，没有这个文件就跳过 —— 它只是源码 checkout 用的团队索引，不参与打包。
if (existsSync(TEAM_DOC_PATH)) {
	const expected = renderTeamDoc();
	let actual: string | null = null;
	try {
		actual = readFileSync(TEAM_DOC_PATH, "utf8");
	} catch {
		errors.push("docs/团队清单.md 打不开，跑 `bun run teams` 重新生成");
	}
	// 不能用 `if (actual && actual !== expected)`：清单存在但被清空时 `actual === ""`
	// 会短路放过，发布闸假绿。与 `teams-doc.ts --check` 的无条件判据保持一致。
	if (actual !== null && actual !== expected) {
		errors.push("docs/团队清单.md 与 agents/ 不一致，跑 `bun run teams` 重新生成");
	}
}

// ── 6. README 门面上的变异数必须与 MUTANTS 对得上 ──
// 那个数字是「这个包靠不靠得住」的门面证据。加一条变异忘了同步，读者拿到的就是过期的账，
// 而这道闸原本一句都不查 —— 它只查「文档里写的文件/函数/环境变量在不在」。
const mutantSrc = readFileSync(join(SCRIPTS_DIR, "mutation-check.ts"), "utf8");
const mutantIds = new Set([...mutantSrc.matchAll(/\bid: "(M[^"]+)"/g)].map((m) => m[1]));
const claimedDefects = /(\d+) known defects/.exec(readme);
if (!claimedDefects) {
	errors.push("README 里没有「N known defects」这句证据（门面承诺，不能悄悄删）");
} else if (Number(claimedDefects[1]) !== mutantIds.size) {
	errors.push(`README 写 ${claimedDefects[1]} 条变异，mutation-check.ts 里有 ${mutantIds.size} 条`);
}

// ── 4. 每个脚本都要认 --help（用户 2026-12-08：全仓只有 verify-gates 认）──
// 不认的后果是实的：`teams-doc --help` 会重写文档、`build-dist --help` 会建目录、
// `mutation-check --help` 会开跑几分钟的全量变异 —— 「想看看怎么用」变成一次副作用。
// `-lib.ts` 是被 import 的库、没有 main，不在此列。
for (const f of readdirSync(SCRIPTS_DIR).filter((x) => x.endsWith(".ts") && !x.endsWith("-lib.ts"))) {
	const src = readFileSync(join(SCRIPTS_DIR, f), "utf8");
	if (!/--help/.test(src)) {
		errors.push(`scripts/${f} 不认 --help —— 加 --help 会直接干活（可能改盘）`);
	}
}

// ── 输出 ──
for (const n of notes) console.log(`  note  ${n}`);
if (errors.length > 0) {
	for (const e of errors) console.error(`  FAIL  ${e}`);
	console.error(`\n${errors.length} 项不一致，文档落后于代码`);
	process.exit(1);
}
console.log(
	`✓ 文档与代码一致：${srcFiles.length} 个文件 / ${mentioned.size} 个函数名 / ${envs.size} 个环境变量`,
);
