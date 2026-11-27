/**
 * `_steer/` 的契约：一 session 一目录、wx 独占创建、改名消费、拒绝不截断。
 *
 * 这些全是静默错：写错了模型看到的还是一句像模像样的成功回执。
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	maxSteerTurns,
	steerEnabled,
	STEER_TEXT_MAX,
	nextInjection,
	planTell,
	pruneSteers,
	steerCounts,
	STEER_OPEN_FLAGS,
	takeSteer,
	tellReport,
	undeliveredInRun,
	writeSteer,
	type TellTarget,
} from "../extensions/subagent/steer.ts";

const roots: string[] = [];
function tmpRoot(): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "steer-test-"));
	roots.push(d);
	return d;
}
afterEach(() => {
	for (const d of roots.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const RUN = "run-1";

describe("writeSteer / takeSteer", () => {
	test("写进去、读出来、消费后不再出现", () => {
		const root = tmpRoot();
		const seq = writeSteer(root, RUN, "sa-1", "加一条回滚步骤");
		expect(seq).toBe(1);

		const first = takeSteer(root, RUN, "sa-1");
		expect(first.map((i) => i.text)).toEqual(["加一条回滚步骤"]);

		// 读后即焚：第二次读不到。用 `.consumed` 标记会在这里失败 —— 那正是它被否掉的理由。
		expect(takeSteer(root, RUN, "sa-1")).toEqual([]);
	});

	test("seq 单调递增，且按 seq 顺序返回", () => {
		const root = tmpRoot();
		writeSteer(root, RUN, "sa-1", "a");
		writeSteer(root, RUN, "sa-1", "b");
		writeSteer(root, RUN, "sa-1", "c");
		expect(takeSteer(root, RUN, "sa-1").map((i) => i.text)).toEqual(["a", "b", "c"]);
	});

	test("同一父顺序写多条：seq 单调且内容不丢（真并发见下面「两进程真并发」）", () => {
		const root = tmpRoot();
		// 注意：这**不是**并发测试 —— 同进程顺序调用，去掉 wx 也照样绿。
		// 它只验「顺序写不丢」。wx 的正确性由下面那条多进程用例守。
		const seqs = Array.from({ length: 8 }, (_, i) => writeSteer(root, RUN, "sa-1", `m${i}`));
		expect(new Set(seqs).size).toBe(8);
		const got = takeSteer(root, RUN, "sa-1", 100);
		expect(got.length).toBe(8);
		expect(new Set(got.map((g) => g.text)).size).toBe(8);
	});

	test("一 session 一目录：广播写 N 份互不干扰", () => {
		const root = tmpRoot();
		writeSteer(root, RUN, "sa-1", "broadcast");
		writeSteer(root, RUN, "sa-2", "broadcast");
		// 单播消费不影响另一个 —— 旧稿「共享一个 _broadcast 文件」做不到这点
		expect(takeSteer(root, RUN, "sa-1")).toHaveLength(1);
		expect(takeSteer(root, RUN, "sa-2")).toHaveLength(1);
	});

	test("limit 生效，剩下的留到下一次", () => {
		const root = tmpRoot();
		for (let i = 0; i < 5; i++) writeSteer(root, RUN, "sa-1", `m${i}`);
		expect(takeSteer(root, RUN, "sa-1", 2)).toHaveLength(2);
		expect(steerCounts(root, RUN, "sa-1").pending).toBe(3);
	});

	test("没有目录时返回空数组，不抛", () => {
		expect(takeSteer(tmpRoot(), RUN, "nobody")).toEqual([]);
	});
});

describe("steerCounts / undeliveredInRun", () => {
	test("pending 与 acked 分开计数", () => {
		const root = tmpRoot();
		writeSteer(root, RUN, "sa-1", "a");
		writeSteer(root, RUN, "sa-1", "b");
		takeSteer(root, RUN, "sa-1", 1);
		expect(steerCounts(root, RUN, "sa-1")).toEqual({ pending: 1, acked: 1 });
	});

	test("只报未送达 > 0 的成员", () => {
		const root = tmpRoot();
		writeSteer(root, RUN, "sa-1", "a");
		writeSteer(root, RUN, "sa-2", "b");
		takeSteer(root, RUN, "sa-2");
		expect(undeliveredInRun(root, RUN)).toEqual({ "sa-1": 1 });
	});

	test("run 不存在时返回空对象", () => {
		expect(undeliveredInRun(tmpRoot(), "nope")).toEqual({});
	});
});

describe("nextInjection（子进程侧）", () => {
	test("有指令就注入，并带上「不是原始任务」前缀", () => {
		const root = tmpRoot();
		writeSteer(root, RUN, "sa-1", "只加回滚步骤");
		const dir = path.join(root, "_steer", RUN, "sa-1");
		const r = nextInjection(dir, 0);
		expect(r?.text).toContain("来自主 agent 的增量指令");
		expect(r?.text).toContain("只加回滚步骤");
		expect(r?.used).toBe(1);
	});

	test("没有指令返回 null —— 调用方据此不返回 continue（否则无限续命）", () => {
		const root = tmpRoot();
		const dir = path.join(root, "_steer", RUN, "sa-1");
		expect(nextInjection(dir, 0)).toBeNull();
	});

	test("预算用尽后不再注入", () => {
		const root = tmpRoot();
		const dir = path.join(root, "_steer", RUN, "sa-1");
		writeSteer(root, RUN, "sa-1", "a");
		expect(nextInjection(dir, maxSteerTurns())).toBeNull();
		// 预算没到时照常
		expect(nextInjection(dir, maxSteerTurns() - 1)).not.toBeNull();
	});
});

describe("planTell（写侧决策，纯函数）", () => {
	const running: TellTarget[] = [
		{ sessionId: "sa-1", agent: "worker", batchId: "run-1", startedAt: 0 },
		{ sessionId: "sa-2", agent: "reviewer", batchId: "run-1", startedAt: 0 },
	];
	const base = { message: "加回滚步骤", running, elapsed: (n: number) => `${n}ms`, now: 1000 };

	test("不传 sessionIds / broadcast / dryRun → 报错并回清单", () => {
		const p = planTell(base);
		expect(p.action).toBe("list");
		if (p.action !== "list") throw new Error("unreachable");
		expect(p.error).toBe("no-target");
		expect(p.body).toContain("sa-1");
		expect(p.body).toContain("sa-2");
	});

	test("dryRun 只回清单，不算错误", () => {
		const p = planTell({ ...base, dryRun: true });
		expect(p.action).toBe("list");
		if (p.action !== "list") throw new Error("unreachable");
		expect(p.error).toBeNull();
	});

	test("单播只给指定成员", () => {
		const p = planTell({ ...base, sessionIds: ["sa-2"] });
		expect(p.action).toBe("send");
		if (p.action !== "send") throw new Error("unreachable");
		expect(p.targets.map((t) => t.sessionId)).toEqual(["sa-2"]);
	});

	test("broadcast 才广播 —— 不传就不广播", () => {
		const p = planTell({ ...base, broadcast: true });
		expect(p.action).toBe("send");
		if (p.action !== "send") throw new Error("unreachable");
		expect(p.targets).toHaveLength(2);
	});

	test("超长直接拒绝，不截断", () => {
		const p = planTell({ ...base, sessionIds: ["sa-1"], message: "长".repeat(STEER_TEXT_MAX + 1) });
		expect(p.action).toBe("reject");
		if (p.action !== "reject") throw new Error("unreachable");
		expect(p.reason).toBe("too-long");
	});

	test("恰好上限不拒", () => {
		const p = planTell({ ...base, sessionIds: ["sa-1"], message: "长".repeat(STEER_TEXT_MAX) });
		expect(p.action).toBe("send");
	});

	test("空 message 拒绝", () => {
		const p = planTell({ ...base, sessionIds: ["sa-1"], message: "   " });
		expect(p.action).toBe("reject");
	});

	test("目标不在跑 / 没有 batchId → notDeliverable，不假装成功", () => {
		const p = planTell({ ...base, sessionIds: ["sa-1", "ghost"] });
		expect(p.action).toBe("send");
		if (p.action !== "send") throw new Error("unreachable");
		expect(p.targets.map((t) => t.sessionId)).toEqual(["sa-1"]);
		expect(p.notDeliverable).toEqual(["ghost"]);

		const noBatch = planTell({
			...base,
			running: [{ sessionId: "sa-9", agent: "worker" }],
			sessionIds: ["sa-9"],
		});
		if (noBatch.action !== "send") throw new Error("unreachable");
		expect(noBatch.notDeliverable).toEqual(["sa-9"]);
	});
});

describe("pruneSteers", () => {
	test("过期 run 整目录清掉，未过期的留着", () => {
		const root = tmpRoot();
		writeSteer(root, "old-run", "sa-1", "a");
		writeSteer(root, "new-run", "sa-2", "b");
		// 把 old-run 内文件的 mtime 倒填
		const oldFile = path.join(root, "_steer", "old-run", "sa-1", "0001.md");
		const past = new Date(Date.now() - 48 * 3600_000);
		fs.utimesSync(oldFile, past, past);
		fs.utimesSync(path.dirname(oldFile), past, past);

		pruneSteers(root, Date.now() - 24 * 3600_000);

		expect(fs.existsSync(path.join(root, "_steer", "old-run"))).toBe(false);
		expect(fs.existsSync(path.join(root, "_steer", "new-run"))).toBe(true);
	});

	test("`_steer` 本身是软链时整支跳过（rmSync 会删到目标）", () => {
		const root = tmpRoot();
		const victim = tmpRoot();
		fs.mkdirSync(path.join(victim, "run", "sa"), { recursive: true });
		fs.writeFileSync(path.join(victim, "run", "sa", "0001.md"), "x");
		fs.symlinkSync(victim, path.join(root, "_steer"));

		pruneSteers(root, Date.now() + 1);
		expect(fs.existsSync(path.join(victim, "run", "sa", "0001.md"))).toBe(true);
	});

	test("没建过就不抛", () => {
		expect(() => pruneSteers(tmpRoot(), Date.now())).not.toThrow();
	});
});

describe("路径安全（sessionId 模型可控）", () => {
	test("拒绝路径穿越", () => {
		for (const bad of ["../../../../etc", "..", ".", "a/b", "a\\b", ""]) {
			expect(() => writeSteer(tmpRoot(), RUN, bad, "x")).toThrow();
		}
	});

	test("runId 同样要挡", () => {
		expect(() => writeSteer(tmpRoot(), "../evil", "sa-1", "x")).toThrow();
	});

	test("正常 id 照常工作（uuid / 连字符 / 点）", () => {
		const root = tmpRoot();
		expect(() => writeSteer(root, "run-1", "sa-testrun2-9d95bb1c", "x")).not.toThrow();
		expect(() => writeSteer(root, "run.2", "sa_3", "y")).not.toThrow();
	});
});

describe("加固（安全审查提出）", () => {
	test("_steer 是软链时拒绝写入，不再跟到目标去", () => {
		const root = tmpRoot();
		const victim = tmpRoot();
		fs.mkdirSync(path.join(victim, "x"), { recursive: true });
		fs.symlinkSync(victim, path.join(root, "_steer"));
		expect(() => writeSteer(root, RUN, "sa-1", "x")).toThrow(/不是真目录/);
		// 目标目录必须一个文件都没多出来
		expect(fs.readdirSync(path.join(victim, "x"))).toEqual([]);
	});

	// FIFO 用例放子进程跑 + 硬超时：真挂住了就判失败，而不是把整个 bun test 拖死。
	// （第一版直接在主进程里调，结果 openSync(O_RDONLY) 等写端，测试套件卡死。）
	test("目标位置是 FIFO 时跳过，不永久阻塞", async () => {
		const root = tmpRoot();
		const dir = path.join(root, "_steer", RUN, "sa-1");
		fs.mkdirSync(dir, { recursive: true });
		const fifo = path.join(dir, "0001.md");
		if (Bun.spawnSync(["mkfifo", fifo]).exitCode !== 0) return; // 平台不支持

		const script = `
			import { takeSteer } from ${JSON.stringify(path.join(import.meta.dir, "../extensions/subagent/steer.ts"))};
			const got = takeSteer(${JSON.stringify(root)}, ${JSON.stringify(RUN)}, "sa-1");
			console.log(JSON.stringify(got));
		`;
		const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
		const code = await proc.exited;
		expect(code).toBe(0); // 被 SIGKILL 就不是 0
		expect(await new Response(proc.stdout).text()).toContain("[]");
	});

	test("目标数超上限直接拒，不逐个 mkdir", () => {
		const p = planTell({
			message: "x",
			sessionIds: Array.from({ length: 500 }, (_, i) => `sa-${i}`),
			running: [],
			elapsed: String,
			now: 0,
		});
		expect(p.action).toBe("reject");
		if (p.action !== "reject") throw new Error("unreachable");
		expect(p.reason).toBe("too-many-targets");
	});

	test("回执不让上万 id 灌进上下文", () => {
		const ids = Array.from({ length: 5000 }, (_, i) => `sa-${i}`);
		const out = tellReport([], ids);
		expect(out.length).toBeLessThan(400);
		expect(out).toContain("等 5000 个");
	});

	test("长度按码点算：300 个 emoji 不该被拒（旧实现会误拒）", () => {
		const p = planTell({
			message: "😀".repeat(300),
			sessionIds: ["sa-1"],
			running: [{ sessionId: "sa-1", agent: "w", batchId: RUN }],
			elapsed: String,
			now: 0,
		});
		expect(p.action).toBe("send");
	});

	test("trim 后计长度：尾部空格不算，但正文超了仍拒", () => {
		const running = [{ sessionId: "sa-1", agent: "w", batchId: RUN }];
		const ok = planTell({ message: `${"a".repeat(300)}${" ".repeat(100)}`, sessionIds: ["sa-1"], running, elapsed: String, now: 0 });
		expect(ok.action).toBe("send"); // trim 后正好 300
		const bad = planTell({ message: `${"a".repeat(301)}`, sessionIds: ["sa-1"], running, elapsed: String, now: 0 });
		expect(bad.action).toBe("reject");
	});
});

describe("reviewer 指出的漏项", () => {
	test("空文件（写者刚 wx 还没 write）不消费 —— 否则注入一条空指令且永久丢失", () => {
		const root = tmpRoot();
		const dir = path.join(root, "_steer", RUN, "sa-1");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "0001.md"), ""); // 0 字节窗口
		expect(takeSteer(root, RUN, "sa-1")).toEqual([]);
		// 还留在原地，等写者写完
		expect(fs.existsSync(path.join(dir, "0001.md"))).toBe(true);
		expect(steerCounts(root, RUN, "sa-1").pending).toBe(1);
	});

	test("dotfile 不算 pending（与 takeSteerAt 同口径）", () => {
		const root = tmpRoot();
		const dir = path.join(root, "_steer", RUN, "sa-1");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, ".0001.md.tmp"), "x");
		expect(steerCounts(root, RUN, "sa-1").pending).toBe(0);
	});

	test("broadcast 与 sessionIds 并存 → 报错，不静默广播", () => {
		const p = planTell({
			message: "x",
			broadcast: true,
			sessionIds: ["sa-1"],
			running: [{ sessionId: "sa-1", agent: "w", batchId: RUN }],
			elapsed: String,
			now: 0,
		});
		expect(p.action).toBe("reject");
		if (p.action !== "reject") throw new Error("unreachable");
		expect(p.reason).toBe("ambiguous-target");
	});

	// reviewer 指出：原来那条「并发写」是同进程顺序调用，删掉 wx 也照样过 = 假测试。
	// 真的并发要靠独立进程。
	test("两进程真并发抢 seq，一个都不丢、不覆盖", async () => {
		const root = tmpRoot();
		const script = (tag: string) => `
			import { writeSteer } from ${JSON.stringify(path.join(import.meta.dir, "../extensions/subagent/steer.ts"))};
			for (let i = 0; i < 20; i++) writeSteer(${JSON.stringify(root)}, ${JSON.stringify(RUN)}, "sa-1", "${tag}-" + i);
			console.log("done");
		`;
		const procs = ["p1", "p2", "p3"].map((t) =>
			Bun.spawn(["bun", "-e", script(t)], { stdout: "pipe", stderr: "pipe", timeout: 20_000 }),
		);
		// pipe 必须消费：子进程 stderr 写满 64KB 会堵住不退（同 feed.test.ts 的修正）
		for (const p of procs) void new Response(p.stderr as ReadableStream).text();
		const codes = await Promise.all(procs.map((p) => p.exited));
		expect(codes).toEqual([0, 0, 0]);

		const all = takeSteer(root, RUN, "sa-1", 1000);
		expect(all).toHaveLength(60); // 一个都不能少
		expect(new Set(all.map((a) => a.text)).size).toBe(60); // 一个都不能覆盖
	});

	test("预算按条计也按次计：一次 turn_end 拿不完的留到下次，不会静默丢", () => {
		const root = tmpRoot();
		const dir = path.join(root, "_steer", RUN, "sa-1");
		fs.mkdirSync(dir, { recursive: true });
		for (let i = 1; i <= 10; i++) fs.writeFileSync(path.join(dir, `000${i}.md`), `m${i}`);
		const first = nextInjection(dir, 0);
		expect(first).not.toBeNull();
		expect(first?.used).toBe(maxSteerTurns()); // 一次吞满 8
		// 剩下 2 条还在，下一轮还能拿
		expect(steerCounts(root, RUN, "sa-1").pending).toBe(2);
	});
});

describe("安全复审第二轮", () => {
	// 分两段验，别混成一个假测试（第一版就写成了「测试通过但其实没验到」）：
	//   ① 正常路径：lstat 先把 FIFO 认出来，open 根本不会跑
	//   ② 窄窗口：lstat 与 open 之间被换成 FIFO —— 靠 O_NONBLOCK 保命
	test("① FIFO 在 lstat 阶段就被认出，不进 open", () => {
		const root = tmpRoot();
		const dir = path.join(root, "_steer", RUN, "sa-1");
		fs.mkdirSync(dir, { recursive: true });
		const f = path.join(dir, "0001.md");
		if (Bun.spawnSync(["mkfifo", f]).exitCode !== 0) return;
		expect(() => takeSteer(root, RUN, "sa-1")).not.toThrow();
		expect(takeSteer(root, RUN, "sa-1")).toEqual([]);
	});

	test("② lstat 后被换成 FIFO：实现用的 flag 必须带 O_NONBLOCK", async () => {
		const root = tmpRoot();
		const dir = path.join(root, "_steer", RUN, "sa-1");
		fs.mkdirSync(dir, { recursive: true });
		const f = path.join(dir, "0001.md");
		if (Bun.spawnSync(["mkfifo", f]).exitCode !== 0) return;

		// 直接测底层不变量：同样的 flag 组合（O_RDONLY|O_NOFOLLOW|O_NONBLOCK）
		// 对 FIFO 不阻塞，且 fstat 能认出它不是普通文件。
		// 这是 `takeSteerAt` 里那段 open 的同款写法 —— 单独可测，不依赖竞态时机。
		// 用**实现导出的那组 flag**，不是测试自己拼一个 ——
		// 否则把实现里的 O_NONBLOCK 删掉，这条也照样绿（第一版就是这样）。
		// 放子进程 + 硬超时：真的阻塞时会变成「被 SIGKILL」而不是挂住测试套件。
		const script = `
			import * as fs from "node:fs";
			import { STEER_OPEN_FLAGS } from ${JSON.stringify(path.join(import.meta.dir, "../extensions/subagent/steer.ts"))};
			const fd = fs.openSync(${JSON.stringify(f)}, STEER_OPEN_FLAGS);
			console.log(JSON.stringify({ isFile: fs.fstatSync(fd).isFile() }));
			fs.closeSync(fd);
		`;
		const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
		const code = await proc.exited;
		expect(code).toBe(0); // 137 = 被 SIGKILL（= 阻塞了）
		expect(await new Response(proc.stdout).text()).toContain('"isFile":false');
	});
});

describe("灰度开关与预算 env（按调用点读）", () => {
	const setEnv = (k: string, v: string | undefined) => {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	};
	afterEach(() => {
		delete process.env.PI_SUBAGENT_STEER;
		delete process.env.PI_SUBAGENT_MAX_STEER_TURNS;
	});

	test("PI_SUBAGENT_STEER=0 时 planTell 明确报错，不假装成功", () => {
		setEnv("PI_SUBAGENT_STEER", "0");
		const p = planTell({
			message: "x",
			sessionIds: ["sa-1"],
			running: [{ sessionId: "sa-1", agent: "w", batchId: RUN }],
			elapsed: String,
			now: 0,
		});
		expect(p.action).toBe("reject");
		if (p.action !== "reject") throw new Error("unreachable");
		expect(p.reason).toBe("disabled");
	});

	test("PI_SUBAGENT_STEER=0 时子进程侧也不注入", () => {
		const root = tmpRoot();
		writeSteer(root, RUN, "sa-1", "x");
		const dir = path.join(root, "_steer", RUN, "sa-1");
		setEnv("PI_SUBAGENT_STEER", "0");
		expect(nextInjection(dir, 0)).toBeNull();
		// 而且**不能**把 .md 消费掉 —— 关了只是不发，不是销毁
		expect(fs.existsSync(path.join(dir, "0001.md"))).toBe(true);
	});

	test("判据是 !== \"0\"，不是 Boolean：其它任何值都算开", () => {
		for (const v of [undefined, "1", "true", "yes", ""]) {
			setEnv("PI_SUBAGENT_STEER", v);
			expect(steerEnabled()).toBe(true);
		}
		setEnv("PI_SUBAGENT_STEER", "0");
		expect(steerEnabled()).toBe(false);
	});

	test("PI_SUBAGENT_MAX_STEER_TURNS 控制预算，非法值回落到 8", () => {
		setEnv("PI_SUBAGENT_MAX_STEER_TURNS", "2");
		expect(maxSteerTurns()).toBe(2);
		setEnv("PI_SUBAGENT_MAX_STEER_TURNS", "abc");
		expect(maxSteerTurns()).toBe(8);
		setEnv("PI_SUBAGENT_MAX_STEER_TURNS", "-1");
		expect(maxSteerTurns()).toBe(8);
	});
});

describe("变异存活后补的用例", () => {
	// M97 存活过：原来没有「写→消费→再写」的循环用例，seq 起点漏扫 .ack 测不出来
	test("消费后再写，seq 不回退（不回退就不会覆盖已存在的 .ack）", () => {
		const root = tmpRoot();
		const s1 = writeSteer(root, RUN, "sa-1", "first");
		takeSteer(root, RUN, "sa-1");
		const s2 = writeSteer(root, RUN, "sa-1", "second");
		takeSteer(root, RUN, "sa-1");
		const s3 = writeSteer(root, RUN, "sa-1", "third");

		expect([s1, s2, s3]).toEqual([1, 2, 3]);
		// 三条 .ack 都在，内容各不相同 —— 覆盖的话只剩一条且内容是 third
		const counts = steerCounts(root, RUN, "sa-1");
		expect(counts.acked).toBe(2);
		const dir = path.join(root, "_steer", RUN, "sa-1");
		expect(fs.readFileSync(path.join(dir, "0001.ack"), "utf8")).toBe("first");
		expect(fs.readFileSync(path.join(dir, "0002.ack"), "utf8")).toBe("second");
	});

	// M101 存活过：原用例只用 used == maxTurns（limit=0，slice(0,0) 自然为空），
	// 把显式预算判断删掉照样绿。used > maxTurns 时 limit 为负，slice(0,-3) 会返回
	// 「去掉末尾 3 个」—— 那正是「父一直发、子一直被续命」的路径。
	test("预算：used 正好等于上限、以及 used 超过上限，都必须不注入", () => {
		const root = tmpRoot();
		// **条目数必须大于「超过上限的幅度」**：20 条 + used=25 时 limit=-5，
		// 少了预算判断 `slice(0,-5)` 会返回前 15 条 —— 实测真会注入 3 条。
		// 只放 5 条的话负数 slice 恰好为空，删掉预算判断也测不出来（M101 曾存活）。
		for (let i = 0; i < 20; i++) writeSteer(root, RUN, "sa-1", `m${i}`);
		const dir = path.join(root, "_steer", RUN, "sa-1");

		expect(nextInjection(dir, maxSteerTurns())).toBeNull();
		expect(nextInjection(dir, maxSteerTurns() + 1)).toBeNull();
		expect(nextInjection(dir, maxSteerTurns() + 10)).toBeNull();
		// 而且一条都没被消费 —— 「不发」不等于「销毁」
		expect(steerCounts(root, RUN, "sa-1").pending).toBe(20);
	});
});

describe("软链纵深", () => {
	test("run 层是软链也拒绝（不只 _steer 顶层）", () => {
		const root = tmpRoot();
		const victim = tmpRoot();
		fs.mkdirSync(path.join(root, "_steer"), { recursive: true });
		fs.mkdirSync(path.join(victim, "s"), { recursive: true });
		fs.symlinkSync(victim, path.join(root, "_steer", "run1"));
		expect(() => writeSteer(root, "run1", "sa-1", "x")).toThrow(/不是真目录/);
		expect(fs.readdirSync(path.join(victim, "s"))).toEqual([]);
	});

	test("session 层是软链也拒绝", () => {
		const root = tmpRoot();
		const victim = tmpRoot();
		fs.mkdirSync(path.join(root, "_steer", "run1"), { recursive: true });
		fs.mkdirSync(path.join(victim, "x"), { recursive: true });
		fs.symlinkSync(victim, path.join(root, "_steer", "run1", "sa-1"));
		expect(() => writeSteer(root, "run1", "sa-1", "x")).toThrow(/不是真目录/);
		expect(fs.readdirSync(path.join(victim, "x"))).toEqual([]);
	});
});

describe("首次建目录的并发（EEXIST 必须当正常）", () => {
	// 真 bug 现场：第一版 `ensureRealChain` 用 `if (!lstat) mkdirSync` 建目录，
	// 三个进程同时第一次写同一个 run 时，后两个拿到 EEXIST 直接 exit 1 ——
	// 而这在生产里就是「两个并行 tool call 同时下发 steer，一个报错」。
	test("多进程同时首次建同一 run 目录，全都成功", async () => {
		// **竞态测试天然会漏拍**：只有「两个进程同时 lstat 到不存在、再同时 mkdir」才撞
		// EEXIST。让子进程先各自报到、全部就位后再发令 —— 否则启动时间散开就撞不上
		// （实测 4 进程单轮约 3/4 命中，全量跑还要跟别的测试抢 CPU，命中率更低）。
		const root = tmpRoot();
		const run = "fresh-run";
		const go = path.join(root, "GO");
		const N = 8;
		const script = (tag: string, n: number) => `
			import * as fs from "node:fs";
			import { writeSteer } from ${JSON.stringify(path.join(import.meta.dir, "../extensions/subagent/steer.ts"))};
			// 报到：写完 ready 文件再忙等发令，保证 N 个进程都在同一个起跑线上
			fs.writeFileSync(${JSON.stringify(root)} + "/ready-" + ${n}, "r");
			while (!fs.existsSync(${JSON.stringify(go)})) {}
			writeSteer(${JSON.stringify(root)}, ${JSON.stringify(run)}, "sa-1", "${tag}");
			console.log("ok");
		`;
		const procs = Array.from({ length: N }, (_, i) =>
			Bun.spawn(["bun", "-e", script(String.fromCharCode(97 + i), i)], { stdout: "pipe", stderr: "pipe", timeout: 30_000 }),
		);
		for (const p of procs) void new Response(p.stderr as ReadableStream).text();
		// 等**全部** N 个进程报到，而不是拍一个固定 sleep（负载高时 900ms 不够）
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const ready = fs.readdirSync(root).filter((n) => n.startsWith("ready-")).length;
			if (ready >= N) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		fs.writeFileSync(go, "go");
		const codes = await Promise.all(procs.map((p) => p.exited));
		expect(codes).toEqual(new Array(N).fill(0)); // 任何一个 EEXIST 没接住就会是 1
		expect(steerCounts(root, run, "sa-1").pending).toBe(N);
	});
});
