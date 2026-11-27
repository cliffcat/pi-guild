/**
 * 把 pi 宿主模块换成可测的最小实现。
 *
 * `agents.ts` 只用到 pi 的三个符号，所以 mock 面很窄：
 *   CONFIG_DIR_NAME  项目配置目录名
 *   getAgentDir()    user 层根目录（可动态改，方便每个用例用不同 tmp）
 *   parseFrontmatter 从 md 里切出 YAML frontmatter
 *
 * parseFrontmatter 的真实实现支持完整 YAML；这里只支持测试需要的两种写法：
 *   key: value
 *   key: [a, b]
 * 故意不引第三方 YAML 库 —— 测试替身越像被测对象，越测不出真问题。
 */
import { mock } from "bun:test";

let agentDir = "";

export function setAgentDir(dir: string): void {
	agentDir = dir;
}

export function installPiMock(): void {
	mock.module("@earendil-works/pi-coding-agent", () => ({
		CONFIG_DIR_NAME: ".pi",
		getAgentDir: () => agentDir,
		// render.ts 会用到这两个。mock 面不补全的话，另一个测试文件 import
		// render.ts 时会在模块链接期报「Export not found」——而单跑那个文件是好的。
		getMarkdownTheme: () => ({ fg: (_c: string, t: string) => t, bold: (t: string) => t }),
		formatReadLineRange: () => "",
		// `index.ts` 用它在写文件时串行化。mock 面漏了它 → 任何先 installPiMock
		// 再 import index.ts 的测试都会在模块链接期炸「Export not found」，
		// 而报错指向的是宿主 dist，看起来像宿主包的锅。
		withFileMutationQueue: async (_filePath: string, fn: () => Promise<unknown>) => fn(),
		parseFrontmatter: (content: string) => {
			const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
			if (!m) return { frontmatter: {}, body: content };

			const frontmatter: Record<string, unknown> = {};
			for (const line of m[1].split(/\r?\n/)) {
				const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
				if (!kv) continue;
				const [, key, raw] = kv;
				const value = raw.trim();
				if (value === "true" || value === "false") {
					// 宿主用 YAML 解析，`requires: true` 出来是 boolean。mock 若一律当字符串，
					// 「非字符串值」那条分支就永远测不到（假绿）。
					frontmatter[key] = value === "true";
				} else if (value.startsWith("[") && value.endsWith("]")) {
					frontmatter[key] = value
						.slice(1, -1)
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean);
				} else {
					frontmatter[key] = value.replace(/^["']|["']$/g, "");
				}
			}
			return { frontmatter, body: m[2] };
		},
	}));
}
