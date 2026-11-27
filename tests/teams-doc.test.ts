/**
 * 团队清单生成器的契约：跟运行时同口径，异常路径不静默。
 *
 * 为什么单独测：`check-docs` 用**同一个** `renderTeamDoc()` 自证，坏 JSON 被吞时
 * 两侧一起坏、闸照样绿。这几条必须在渲染函数之外独立断言。
 */
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderTeamDoc } from "../scripts/teams-doc.ts";

const mk = (): string => mkdtempSync(join(tmpdir(), "teamsdoc-test-"));
const idx = (d: string, name: string, teams: Record<string, unknown>): void =>
	writeFileSync(join(d, name), JSON.stringify({ teams }));

test("两层索引按字段合并，空 channels 不覆盖已有声明", () => {
	const d = mk();
	idx(d, "index.json", { t1: { title: "PUBLIC", category: "engineering", channels: ["terminal"], lead: "lead-a" } });
	idx(d, "index.local.json", { t1: { title: "LOCAL" } });
	mkdirSync(join(d, "t1"));
	const out = renderTeamDoc(d);
	expect(out).toContain("LOCAL");
	expect(out).toContain("engineering");
	expect(out).toContain("`lead-a`");
	expect(out).toContain("terminal");
});

test("索引解析失败必须抛，不能静默吞（否则 check-docs 自证假绿）", () => {
	const d = mk();
	writeFileSync(join(d, "index.json"), "{ broken");
	mkdirSync(join(d, "t1"));
	expect(() => renderTeamDoc(d)).toThrow();
});

test("teams 不是对象必须抛，不能枚举字符串渲染出幽灵团队", () => {
	const d = mk();
	writeFileSync(join(d, "index.json"), JSON.stringify({ teams: "oops" }));
	mkdirSync(join(d, "t1"));
	expect(() => renderTeamDoc(d)).toThrow(/teams 必须是对象/);
});

test("隐藏目录不算团队，断链软链不崩", () => {
	const d = mk();
	idx(d, "index.json", { t1: { title: "T" } });
	mkdirSync(join(d, "t1"));
	mkdirSync(join(d, ".hidden"));
	symlinkSync("/nonexistent/xxx.md", join(d, "t1", "broken.md"));
	const out = renderTeamDoc(d);
	expect(out).toContain("共 1 个团队");
	expect(out).not.toContain(".hidden");
	expect(out).toContain("`broken`");
});

test("软链团队目录算团队（withFileTypes 不穿透软链，要追一次 stat）", () => {
	const d = mk();
	const real = mk();
	mkdirSync(join(real, "linked"));
	writeFileSync(join(real, "linked", "role.md"), "---\nname: role\ndescription: d\n---\n");
	symlinkSync(join(real, "linked"), join(d, "linked"));
	const out = renderTeamDoc(d);
	expect(out).toContain("共 1 个团队");
	expect(out).toContain("`linked`");
});

test("title / lead / description / channels / 团队名 的竖线都转义，表格不破列", () => {
	const d = mk();
	idx(d, "index.json", { "t|1": { title: "A|B", lead: "l|d", description: "x|y", channels: ["ter|minal"] } });
	mkdirSync(join(d, "t|1"));
	const row = renderTeamDoc(d).split("\n").find((l) => l.startsWith("| `t\\|1`"))!;
	// 5 列 = 6 个未转义分隔符
	expect((row.match(/(?<!\\)\|/g) ?? []).length).toBe(6);
});

test("函数名闸也查 scriptsSource，生成器函数名写进文档不误报", () => {
	const src = readFileSync(join(import.meta.dir, "../scripts/check-docs.ts"), "utf8");
	expect(src).toContain("allSource.includes(w) || scriptsSource.includes(w)");
});

test("空清单不能被 check-docs 短路放过（actual 用 null 哨兵）", () => {
	const src = readFileSync(join(import.meta.dir, "../scripts/check-docs.ts"), "utf8");
	expect(src).toContain("let actual: string | null = null;");
	expect(src).toContain("if (actual !== null && actual !== expected)");
});
