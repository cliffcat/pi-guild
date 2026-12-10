/**
 * `subagent_list` 的 category 参数 —— 模型真传什么，工具就得答得上来。
 *
 * 来历：2026-12-10 的 saucevoice 会话要「全部团队的角色名」，调了
 * `subagent_list({category:"all"})`（同族 `subagent_status` 就有 `all:true`，参数迁移很自然），
 * 拿到一句「没有匹配的团队。」，于是放弃工具、退回 `ls ~/.pi/agent/agents/` 找角色。
 * 所以这里钉三件事：
 *   1. `"all"` = 不筛（不是「有个叫 all 的类目」）；
 *   2. 合法类目照样筛得准（否则「把 all 当通配」可以顺手删掉过滤）；
 *   3. 类目猜错时回出可用值 —— 静默空结果等于逼模型再猜一轮。
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installPiMock, setAgentDir } from "./pi-mock.ts";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sublist-"));

fs.mkdirSync(path.join(DIR, "agents", "alpha"), { recursive: true });
fs.mkdirSync(path.join(DIR, "agents", "beta"), { recursive: true });
fs.writeFileSync(
	path.join(DIR, "agents", "alpha", "worker.md"),
	"---\nname: worker\ndescription: 搬砖\n---\n\nbody\n",
);
fs.writeFileSync(
	path.join(DIR, "agents", "beta", "runner.md"),
	"---\nname: runner\ndescription: 跑腿\n---\n\nbody\n",
);
fs.writeFileSync(
	path.join(DIR, "agents", "index.json"),
	JSON.stringify({ teams: { alpha: { category: "engineering" }, beta: { category: "design" } } }),
);

// 全程挡掉包内层：execute 里的 discoverAgents 也会往包根看，不挡的话团队集合就是本仓那 25 个。
const savedPkg = process.env.PI_DISABLE_PACKAGE_AGENTS;
process.env.PI_DISABLE_PACKAGE_AGENTS = "1";

afterAll(() => {
	if (savedPkg === undefined) delete process.env.PI_DISABLE_PACKAGE_AGENTS;
	else process.env.PI_DISABLE_PACKAGE_AGENTS = savedPkg;
	fs.rmSync(DIR, { recursive: true, force: true });
});

interface RegisteredTool {
	name: string;
	description?: string;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ content: { type: string; text?: string }[] }>;
}

/** 注册一次，交出 subagent_list 本体。 */
async function listTool(): Promise<RegisteredTool> {
	installPiMock();
	setAgentDir(DIR);
	const tools: RegisteredTool[] = [];
	const noop = () => {};
	const pi = new Proxy(
		{},
		{
			get: (_t, k) => {
				if (k === "registerTool") return (t: RegisteredTool) => tools.push(t);
				return noop;
			},
		},
	);
	const mod = await import("../extensions/subagent/index.ts");
	(mod as unknown as { default: (p: unknown) => void }).default(pi);
	const t = tools.find((x) => x.name === "subagent_list");
	if (!t) throw new Error("subagent_list 没注册");
	return t;
}

async function call(params: Record<string, unknown>): Promise<string> {
	const tool = await listTool();
	const res = await tool.execute("tc", params, undefined, undefined, { cwd: DIR });
	return res.content.map((c) => c.text ?? "").join("\n");
}

describe("subagent_list 的 category", () => {
	test('"all" = 不筛：两个团和它们的角色名都出来', async () => {
		const text = await call({ category: "all" });
		expect(text).toContain("alpha");
		expect(text).toContain("worker");
		expect(text).toContain("beta");
		expect(text).toContain("runner");
		expect(text).not.toContain("没有 category");
	});

	test("合法类目照样筛，而且照样给角色名（反向对照：否则「all 通配」可以顺手把过滤删了）", async () => {
		const text = await call({ category: "design" });
		expect(text).toContain("beta");
		expect(text).toContain("runner");
		expect(text).not.toContain("alpha");
	});

	test("类目猜错 → 回出可用值，而不是一句「没有匹配的团队」", async () => {
		const text = await call({ category: "coding" });
		expect(text).toContain('category="coding"');
		expect(text).toContain("design / engineering");
	});

	test("team 拼错 + category 合法 → 不许把原因归到 category 上（category 此时没参与过滤）", async () => {
		const text = await call({ team: "nope", category: "design" });
		expect(text).toContain("没有匹配的团队: nope");
		expect(text).not.toContain('category="design"');
	});

	test("工具描述里写明合法值与 all（模型没别的途径知道这 10 个类目）", async () => {
		const tool = await listTool();
		// 钉整句前缀：只查 "engineering" 会被回退文案（扫不到索引）也满足，等于空断言
		expect(tool.description).toContain("Valid category values: design / engineering.");
		expect(tool.description).toContain('"all"');
	});
});