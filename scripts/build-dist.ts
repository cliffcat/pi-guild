#!/usr/bin/env bun
// --help：给 agent 与人都能看见的用法（不看源码就知道怎么跑）。
if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`build-dist.ts —— 构建 dist/ 发布产物（按 package.json 的 files 白名单）\n用法：无参数。**会建目录并写文件** —— 加 --help 才会只看用法不写。`);
	process.exit(0);
}

/**
 * 生成发布产物 `dist/`。发布走 `npm publish ./dist`，本机源码一个字节不动。
 *
 * 为什么要这个目录：本仓同时是「本机运行时」（`~/.pi/agent/agents` 指向这里的 `agents/`，
 * 25 个团队天天在用）与「发布源」（只有 2 个团队该进包）。靠 `files` 白名单过滤，
 * 但白名单是配置不是实物 —— 发布前没人会逐行核对 `npm pack` 的输出。
 * 落成一份能 `ls` 的目录，看得见、能断言。
 *
 * 白名单只有一处真相：`package.json` 的 `files`。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as {
	files: string[];
	scripts?: Record<string, string>;
	[k: string]: unknown;
};

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

for (const entry of pkg.files) {
	const src = join(ROOT, entry);
	if (!existsSync(src)) {
		console.error(`✗ package.json 的 files 里有 "${entry}"，但仓库里不存在`);
		process.exit(1);
	}
	const dest = join(DIST, entry);
	mkdirSync(dirname(dest), { recursive: true });
	cpSync(src, dest, { recursive: true });
}

// 派生 package.json：去掉 `files`（产物里没有私货可选），去掉 `scripts`（全是开发脚本，
// 依赖 tests/ 与仓库根，在 dist 里跑必然失败）。只放一条拦截：绕开 `bun run release`
// 直接 `npm publish ./dist` 时立刻失败 —— 否则全套闸门（测试 / 变异 / 团队白名单）全跳过。
// `release` 自己用 `--ignore-scripts` 发，所以这条不会拦住正路。
const { files: _files, scripts: _scripts, ...shipped } = pkg;
shipped.scripts = {
	prepublishOnly:
		"node -e \"console.error('✗ dist/ 不能直接发布 —— 用 bun run release（它先跑全套闸门再 build 再发）'); process.exit(1)\"",
};
writeFileSync(join(DIST, "package.json"), `${JSON.stringify(shipped, null, 2)}\n`);

// 反向断言：白名单写了几个团队，产物里就只能有几个。
// 这条守的是「有人往 files 里多塞一个团队目录」—— 那种泄露现在无人拦。
const expected = pkg.files
	.filter((f) => f.startsWith("agents/") && f !== "agents/index.json")
	.map((f) => f.split("/")[1] ?? "")
	.filter(Boolean);
const actual = readdirSync(join(DIST, "agents"), { withFileTypes: true })
	.filter((e) => e.isDirectory())
	.map((e) => e.name);
const extra = actual.filter((t) => !expected.includes(t));
const missing = expected.filter((t) => !actual.includes(t));
if (extra.length > 0 || missing.length > 0) {
	console.error(`✗ 产物与白名单不符：多出 [${extra.join(", ")}] 缺少 [${missing.join(", ")}]`);
	process.exit(1);
}

console.log(
	`✓ dist/ 就绪：${pkg.files.length} 个条目，${actual.length} 个团队（${actual.join(", ")}）\n  发布：npm publish ./dist --registry https://registry.npmjs.org`,
);
