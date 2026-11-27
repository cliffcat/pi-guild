/**
 * 视觉能力：`requires: vision` 的判定与上报。
 *
 * 全部是「配错了会静默」的类型：
 *   - `input` 缺省就当支持 → 纯文本模型也会被派去读图，子 agent 收到占位符才发现在白干
 *   - 查不到当不支持 → registry 慢一步就把正常模型全标红
 *   - 检查恒不报 → 声明白写
 *
 * ⚠️ `index.ts` 在模块链接期就会读宿主与 agent 目录（`runs.ts` 的 `RUN_DIR`），
 * 必须先 `installPiMock()` 再动态 import。静态 import 会让本文件变成「谁先导入谁定宿主」
 * 的顺序依赖（`registration.test.ts` 踩过，见 `d85a0f5`）。
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentConfig } from "../extensions/subagent/agents.ts";
import { installPiMock, setAgentDir } from "./pi-mock.ts";

const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-vision-"));
installPiMock();
setAgentDir(AGENT_DIR);

const { modelFacts, visionIssues } = await import("../extensions/subagent/index.ts");

afterAll(() => {
	fs.rmSync(AGENT_DIR, { recursive: true, force: true });
});

const role = (requires?: string[]) =>
	({
		name: "probe",
		team: "t",
		description: "",
		systemPrompt: "",
		source: "user",
		filePath: "/tmp/probe.md",
		requires,
	}) as unknown as AgentConfig;

const registryOf = (models: Array<{ provider: string; id: string; reasoning?: boolean; input?: string[] }>) => ({
	modelRegistry: { getAvailable: () => models },
});

describe("modelFacts — 一次遍历导出两个判定", () => {
	const ctx = registryOf([
		{ provider: "p", id: "both", reasoning: true, input: ["text", "image"] },
		{ provider: "p", id: "text-only", reasoning: false, input: ["text"] },
		{ provider: "p", id: "bare", reasoning: false },
	]);

	test("input 含 image → true；只含 text / 缺省 → false", () => {
		const { visionOf } = modelFacts(ctx);
		expect(visionOf("p/both")).toBe(true);
		expect(visionOf("p/text-only")).toBe(false);
		expect(visionOf("p/bare")).toBe(false);
	});

	test("查不到的模型是 unknown，不是 false（查不到 ≠ 不支持）", () => {
		expect(modelFacts(ctx).visionOf("p/nope")).toBe("unknown");
		expect(modelFacts(ctx).capabilityOf("p/nope")).toBe("unknown");
	});

	test("`-hr` 后缀按剥壳后的原键查（键约定只有一份）", () => {
		// 剥的是 **provider 段** 的后缀（`p-hr/both` → `p/both`），不是 id 段
		expect(modelFacts(ctx).visionOf("p-hr/both")).toBe(true);
		expect(modelFacts(ctx).visionOf("p/both-hr")).toBe("unknown");
	});

	test("registry 抛错 → 两个判定都回落 unknown，不崩", () => {
		const bad = {
			modelRegistry: {
				getAvailable: () => {
					throw new Error("nope");
				},
			},
		};
		expect(modelFacts(bad).visionOf("p/both")).toBe("unknown");
		expect(modelFacts(bad).capabilityOf("p/both")).toBe("unknown");
	});

	test("没有 modelRegistry → unknown", () => {
		expect(modelFacts({}).visionOf("p/both")).toBe("unknown");
	});
});

describe("visionIssues — 只在「声明了 + 明确不支持」时报", () => {
	test("没声明 requires → 不报", () => {
		expect(visionIssues(role(), "p/m", () => false)).toEqual([]);
	});

	test("声明了 vision、模型确实不支持 → 报一条 model-no-vision", () => {
		const issues = visionIssues(role(["vision"]), "p/m", () => false);
		expect(issues).toHaveLength(1);
		expect(issues[0].stage).toBe("model-no-vision");
		expect(issues[0].detail).toEqual({ agent: "t/probe", model: "p/m" });
	});

	test("模型支持 / 查不到 / 没有探测函数 / 没有模型值 → 全都不报", () => {
		expect(visionIssues(role(["vision"]), "p/m", () => true)).toEqual([]);
		expect(visionIssues(role(["vision"]), "p/m", () => "unknown")).toEqual([]);
		expect(visionIssues(role(["vision"]), "p/m", undefined)).toEqual([]);
		expect(visionIssues(role(["vision"]), undefined, () => false)).toEqual([]);
	});
});
