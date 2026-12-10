/**
 * 溢出增量的行为契约（S3）。
 *
 * 这些断言**必须能被打死** —— 对应变异 M124-M127。
 * 「看似合理但恒真」的断言在本仓栽过多次，所以每条都写清「删掉哪一行会红」。
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	capacityText,
	overflowExhaustedReason,
	overflowLimit,
	shouldOverflow,
	DEFAULT_OVERFLOW_LIMIT,
	PROC_MEM_MID_MB,
	PROC_MEM_PEAK_MB,
} from "../extensions/subagent/overflow.ts";

const base = { slotsUsed: 4, maxChildren: 4, preemptedBatches: 1, overflowUsed: 0, limit: 4 };

describe("shouldOverflow —— 放行条件", () => {
	test("槽满 + 有抢占批次 + 溢出未用尽 → 放行", () => {
		expect(shouldOverflow(base)).toBe(true);
	});

	test("槽没满 → 不放（走正常 acquire 就够了）", () => {
		expect(shouldOverflow({ ...base, slotsUsed: 3 })).toBe(false);
	});

	test("没有抢占批次 → 不放（那不是加人，是拿 8 个槽跑 8 个 bun test）", () => {
		expect(shouldOverflow({ ...base, preemptedBatches: 0 })).toBe(false);
	});

	test("溢出用尽 → 不放（边界：3/4 放，4/4 拒）", () => {
		expect(shouldOverflow({ ...base, overflowUsed: 3 })).toBe(true);
		expect(shouldOverflow({ ...base, overflowUsed: 4 })).toBe(false);
	});

	test("limit=0（PI_SUBAGENT_OVERFLOW=0 关闭）→ 恒不放，即使槽满且有抢占", () => {
		expect(shouldOverflow({ ...base, limit: 0 })).toBe(false);
	});
});

describe("overflowLimit —— 按调用点读 env", () => {
	const orig = process.env.PI_SUBAGENT_OVERFLOW;
	const restore = () => {
		if (orig === undefined) delete process.env.PI_SUBAGENT_OVERFLOW;
		else process.env.PI_SUBAGENT_OVERFLOW = orig;
	};

	test("=0 关（`Boolean(\"0\")` 是 true 那个坑）", () => {
		process.env.PI_SUBAGENT_OVERFLOW = "0";
		expect(overflowLimit()).toBe(0);
		restore();
	});

	test("=2 生效", () => {
		process.env.PI_SUBAGENT_OVERFLOW = "2";
		expect(overflowLimit()).toBe(2);
		restore();
	});

	test("未设 → 默认 0（控制进程数，显式 opt-in 才开）", () => {
		delete process.env.PI_SUBAGENT_OVERFLOW;
		expect(overflowLimit()).toBe(DEFAULT_OVERFLOW_LIMIT);
		expect(DEFAULT_OVERFLOW_LIMIT).toBe(0);
		restore();
	});

	// 默认值改成 0 之后，「空串走默认」与 `Number("")=0` 结果相同 → 原断言成了同义反复
	// （评审实测：删掉 trim 判据照样 18 pass）。trim 判据的判别力改由下面两条承担。
	test("带空格的合法值被 trim 后认出来", () => {
		process.env.PI_SUBAGENT_OVERFLOW = " 4 ";
		expect(overflowLimit()).toBe(4);
		restore();
	});

	test("只有空白 → 落回默认", () => {
		process.env.PI_SUBAGENT_OVERFLOW = "   ";
		expect(overflowLimit()).toBe(DEFAULT_OVERFLOW_LIMIT);
		restore();
	});

	test("非法值 → 落回默认（现在是 0 = 安全侧）", () => {
		process.env.PI_SUBAGENT_OVERFLOW = "abc";
		expect(overflowLimit()).toBe(DEFAULT_OVERFLOW_LIMIT);
		restore();
	});
});

describe("capacityText —— 主 agent 的决策依据", () => {
	const c = {
		running: 2,
		slotsUsed: 2,
		maxChildren: 4,
		overflowUsed: 1,
		overflowLimit: 4,
		preemptedBatches: 1,
		loadavg: [1.2, 3.4, 5.6] as [number, number, number],
		cores: 10,
		piProcs: 3,
		memoryApplicable: false,
	};

	test("macOS 不给内存**数值**（说明文字里出现「可用内存」四个字不算）", () => {
		const mac = capacityText(c, "darwin");
		expect(/可用内存 \d/.test(mac)).toBe(false);
		// 必须解释为什么 —— 否则下一个人会把它「修」回来
		expect(mac).toContain("偏差 60 倍");
	});

	test("即使 freeGb 有值，macOS 也不印（判据是平台，不是「有没有值」）", () => {
		// 反向防线：如果哪天有人把条件简化成 `if (freeGb !== undefined) 印`，
		// 而 capacityReading 又在 darwin 上传了 freemem，这个用例会红。
		const mac = capacityText({ ...c, memoryApplicable: false, freeGb: 9.9 }, "darwin");
		expect(/可用内存 \d/.test(mac)).toBe(false);
	});

	test("Linux 给内存读数", () => {
		const linux = capacityText({ ...c, memoryApplicable: true, freeGb: 8.2 }, "linux");
		expect(linux).toContain("可用内存 8.2 GB");
	});

	test("必给的三项：在跑数 / 槽占用 / loadavg", () => {
		const t = capacityText(c, "darwin");
		expect(t).toContain("本轮 2 个在跑");
		expect(t).toContain("常驻 2/4");
		expect(t).toContain("load 1.20 / 3.40 / 5.60（10 核）");
	});

	test("有抢占批次与溢出时都要露出来（隐含状态会让主 agent 误判）", () => {
		const t = capacityText(c, "darwin");
		expect(t).toContain("溢出 1/4");
		expect(t).toContain("1 个被抢占批次在后台");
	});

	test("内存估算给**两个口径**（只给乐观值会让主 agent 按 1.6GB 决策而实际 5GB）", () => {
		const t = capacityText(c, "darwin");
		expect(t).toContain(`${PROC_MEM_MID_MB}MB`);
		expect(t).toContain(`${PROC_MEM_PEAK_MB}MB`);
	});
});

describe("overflowExhaustedReason —— 拒了要说清出路", () => {
	test("点出上限、溢出上限、还有几批在跑，并给三条出路", () => {
		const r = overflowExhaustedReason({ maxChildren: 4, limit: 4, preemptedBatches: 2 });
		expect(r).toContain("上限 4");
		expect(r).toContain("溢出槽也满了");
		expect(r).toContain("2 个被抢占批次");
		// 两个入口都要在文案里 —— 只说键位等于把 RPC / 键盘被吃掉的场景丢给用户自己猜
		expect(r).toContain("Ctrl+Option+K");
		expect(r).toContain("/kill-subagents");
	});
});

describe("读数实现约束（断源码，不断常量）", () => {
	test("容量读数不起外部进程（起 ps / pgrep = IO，会给测量本身加噪声）", () => {
		// 原来这里断的是一个 `capacityReadingShape` 常量 —— 那玩意儿只有测试读自己，
		// `capacityReading()` 根本不引用它，所以「打不死的断言」。改成直接断源码。
		const src = readFileSync(
			new URL("../extensions/subagent/index.ts", import.meta.url).pathname,
			"utf-8",
		);
		const fn = src.slice(src.indexOf("function capacityReading()"));
		const body = fn.slice(0, fn.indexOf("\n}") + 2);
		expect(body).not.toMatch(/execSync|spawnSync|child_process/);
		// 必须真的从 os 取，不是编数
		expect(body).toContain("os.loadavg()");
		expect(body).toContain("os.cpus().length");
	});
});

describe("shouldOverflow — 后台永远不借溢出槽（D5 配套）", () => {
	const base = { slotsUsed: 4, maxChildren: 4, preemptedBatches: 1, overflowUsed: 0, limit: 4 };

	test("同样槽满 + 有被抢占批次：前台可借，后台不可", async () => {
		const { shouldOverflow } = await import("../extensions/subagent/overflow.ts");
		expect(shouldOverflow({ ...base, kind: "foreground" })).toBe(true);
		expect(shouldOverflow({ ...base, kind: "background" })).toBe(false);
	});

	test("不传 kind → 按前台处理（老调用点行为不变）", async () => {
		const { shouldOverflow } = await import("../extensions/subagent/overflow.ts");
		expect(shouldOverflow(base)).toBe(true);
	});
});
