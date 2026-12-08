// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`typecheck-gate.ts —— 发布门：只判 extensions/subagent 下 0 类型错\n用法：无参数。其余目录的报错不计（判据不看）。`);
	process.exit(0);
}

/**
 * typecheck 门禁：只判 `extensions/subagent/` 下有没有类型错误。
 *
 * 为什么不判全绿：`tests/` 与 `scripts/` 有几十条报错来自缺 `@types/node` —— 项目零依赖，
 * 故意不装。为让 tsc 安静而加一个 devDependency，是拿红线换绿灯。
 *
 * 为什么不写进 `bun run typecheck`：那条仍保留全量输出，人看的时候要全量；这道闸是
 * 给 `prepublishOnly` 用的，只回答「能不能发」。
 *
 * 四类假绿灯，都在这里堵住（每一条都是实测出来的，不是推演）：
 *  - **tsconfig 被改坏**（`include` 指向不存在的路径）时 tsc 只吐一条 `TS18003`，一个文件
 *    没检查。光看「有没有 extensions/subagent 开头的错误」会把「没编」当成「0 错」放行。
 *    所以先用 `--listFiles` 证明它真编了那个文件。
 *  - **`@ts-nocheck`** 加在文件头，整个文件跳过检查 —— 闸照样印 ✓。tsc 的输出里没有
 *    任何痕迹，只能扫源码。
 *  - **编译器版本漂移**：`bunx tsc` 会拉到最新 major（实测 7.0.2），同一份代码在不同 major
 *    下报不同的错。版本钉住之后还要**验它真的跑的那个版本**：bunx 的共享缓存被换掉时，
 *    `typescript@5.9.3` 这个 spec 依然解析成功，跑的是别人放进去的编译器。
 *  - **输出被 maxBuffer 截断**：默认 1MB，tsc 全量输出已经 180KB 且 `index.ts` 在 99% 处，
 *    再涨几倍就会把尾部的错误行切掉，留下一段「有文件、没错误」。所以开大 buffer 并读 `r.error`。
 *
 * 跑法：`bun scripts/typecheck-gate.ts`（发布前置链已串）
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC_DIR = join(ROOT, "extensions/subagent");
const TS_VERSION = "5.9.3";
const TS = `typescript@${TS_VERSION}`;
const MAX_BUFFER = 64 * 1024 * 1024;

function die(msg: string): never {
	console.error(msg);
	process.exit(1);
}

// ── 1. 跳过检查的注释：tsc 输出里看不出来，只能扫源码 ──
// `@ts-nocheck` 让整个文件失效；`@ts-ignore` 静默压错，比它会自检的兄弟
// `@ts-expect-error` 严格更差（后者在没错误时会反向报错）。
const SKIP = /^\s*\/\/\s*@ts-(nocheck|ignore)\b/;
const skipped = readdirSync(SRC_DIR)
	.filter((f) => f.endsWith(".ts"))
	.filter((f) => SKIP.test(readFileSync(join(SRC_DIR, f), "utf8")));
if (skipped.length > 0) {
	die(`✗ 这些文件用 @ts-nocheck / @ts-ignore 跳过了类型检查，本闸对它们无意义：\n${skipped.join("\n")}`);
}

const TS_TIMEOUT_MS = 120_000; // bunx 拉包 / 缓存挂住时不能永久等
const spawnTsc = (args: string[]) =>
	spawnSync("bunx", ["-p", TS, ...args], {
		encoding: "utf8",
		cwd: ROOT,
		maxBuffer: MAX_BUFFER,
		timeout: TS_TIMEOUT_MS,
		killSignal: "SIGKILL", // bunx 派生的 tsc 忽略 SIGTERM 时，同步调用仍会不返回
	});

// ── 2. 编译器真的是钉住的那个版本吗 ──
const ver = spawnTsc(["tsc", "--version"]);
if (ver.error?.code === "ETIMEDOUT") die(`✗ 取 tsc 版本超过 ${TS_TIMEOUT_MS / 1000}s，发布闸不等一个挂住的 bunx`);
if (ver.error) die(`✗ 取不到 tsc 版本（${ver.error.message}）`);
const seen = (ver.stdout ?? "").trim();
if (seen !== `Version ${TS_VERSION}`) {
	die(`✗ 跑的不是 ${TS_VERSION}（实际「${seen}」）—— bunx 缓存被换或解析变了，这道闸的结论不可复现`);
}

// ── 3. 真的编了那个文件吗 ──
const r = spawnTsc(["tsc", "--noEmit", "--listFiles"]);
if (r.error?.code === "ETIMEDOUT") die(`✗ tsc 超过 ${TS_TIMEOUT_MS / 1000}s 没跑完，结论不可用`);
if (r.error) die(`✗ tsc 没跑完（${r.error.message}）—— 输出可能被截断，结论不可用`);
// 被信号杀死时 `error` 可能为空但 `status` 是 null；半截输出凑出「0 错」就是假绿。
if (r.status === null) die(`✗ tsc 被信号中断（signal ${r.signal}）—— 输出不完整，结论不可用`);
const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
const lines = out.split("\n");

if (!lines.some((l) => l.trim().endsWith("/extensions/subagent/index.ts"))) {
	die(`✗ tsc 没有检查 extensions/subagent/index.ts（exit ${r.status}），「0 错」不成立：\n${out.slice(0, 1500)}`);
}

// ── 4. 判据 ──
const hits = lines.filter((l) => l.startsWith("extensions/subagent/") && /\berror TS\d+/.test(l));
if (hits.length > 0) {
	die(`✗ extensions/subagent 下 ${hits.length} 个类型错误：\n${hits.join("\n")}`);
}

const all = lines.filter((l) => /\berror TS\d+/.test(l));
console.log(`✓ extensions/subagent 0 错（其余 ${all.length} 条在 tests/scripts，判据不看）`);
