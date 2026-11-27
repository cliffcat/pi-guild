/**
 * 可观测性层（errlog / runs 的启动自愈）的行为契约。
 *
 * 这组测试挡的是 2026-10-26 那批改动回归 —— 那批把「机制错误能被看见」做出来了，
 * 但也引入过三个静默给错结论的 bug（重试换 sessionId 让 collect 读到失败、
 * 折叠把并发同错压成一条只救一个会话、非白名单条目永不出队挤掉真信号）。
 *
 * 不测的实现细节（有意）：日志的 JSON 字段顺序、本地时间格式、轮转的具体文件名。
 * 测的是「取走即清空」「非白名单也出队」「折叠只压落盘不压上报」「chmod 不穿链接」。
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

// 进程退出兜底：`afterAll` 覆盖不到 kill -9 / 崩溃。这台机器上曾累积过 2814 个
// 残留沙箱（~400MB）。mkdtemp 不带清理回调，所以用 exit 钩子做第二道。
process.on("exit", () => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 尽力而为 */
  }
});
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { installPiMock, setAgentDir } from "./pi-mock.ts";

// 整个文件共用一个 tmp 根，每个用例前清空它。
//
// 台账目录**显式**设（下面的 `setRunDir`），不再依赖「RUN_DIR 在模块加载时按
// getAgentDir() 求值」—— bun test 会并发跑文件，别的测试可能先加载了 runs.ts，
// 那样 RUN_DIR 就绑在别人的 agentDir 上了（实测撞过）。
installPiMock();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-obs-"));
setAgentDir(tmpRoot);
const runDir = path.join(tmpRoot, "subagent-runs");

beforeEach(async () => {
  const { setRunDir } = await import("../extensions/subagent/runs.ts");
  setRunDir(runDir);
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.mkdirSync(runDir, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("takeMechanismErrors", () => {
  test("取走即清空：同一批不会报两次", async () => {
    const { logMechanismError, takeMechanismErrors, resetRecentErrors } = await import(
      "../extensions/subagent/errlog.ts"
    );
    resetRecentErrors();
    logMechanismError("spawn", new Error("boom"), { sessionId: "s1" });

    expect(takeMechanismErrors("s1").length).toBe(1);
    expect(takeMechanismErrors("s1").length).toBe(0);
  });

  test("只领自己会话的", async () => {
    const { logMechanismError, takeMechanismErrors, resetRecentErrors } = await import(
      "../extensions/subagent/errlog.ts"
    );
    resetRecentErrors();
    logMechanismError("spawn", new Error("a"), { sessionId: "s1" });
    logMechanismError("spawn", new Error("b"), { sessionId: "s2" });

    const mine = takeMechanismErrors("s1");
    expect(mine.length).toBe(1);
    expect(mine[0]!.sessionId).toBe("s1");
    // s2 的那条还在，没被 s1 那次取走
    expect(takeMechanismErrors("s2").length).toBe(1);
  });

  test("非白名单 stage 同样出队，不占着环形缓冲", async () => {
    const { logMechanismError, takeMechanismErrors, resetRecentErrors } = await import(
      "../extensions/subagent/errlog.ts"
    );
    resetRecentErrors();
    logMechanismError("stdout-parse", new Error("noise"), { sessionId: "s1" });
    logMechanismError("spawn", new Error("real"), { sessionId: "s1" });

    const hit = takeMechanismErrors("s1");
    // 只报白名单里的那条
    expect(hit.length).toBe(1);
    expect(hit[0]!.stage).toBe("spawn");
    // 但 noise 也被清走了 —— 再查一次是空的，不会攒着挤掉后面的
    expect(takeMechanismErrors("s1").length).toBe(0);
  });

  test("批次级 stage（ui-notify）不上报，但同样出队", async () => {
    const { logMechanismError, takeMechanismErrors, resetRecentErrors } = await import(
      "../extensions/subagent/errlog.ts"
    );
    resetRecentErrors();
    // 白名单只收「必然能归属到某个会话」的 stage —— 播报失败不属于任何一个
    // 任务的失败原因，挂到哪个 result 上都是误导。但它必须出队，
    // 否则刷屏条目会永久占着 50 条环形缓冲。
    logMechanismError("ui-notify", new Error("no session"));
    logMechanismError("spawn", new Error("real"), { sessionId: "s1" });

    const hit = takeMechanismErrors("s1");
    expect(hit.length).toBe(1);
    expect(hit[0]!.stage).toBe("spawn");
    expect(takeMechanismErrors("s1").length).toBe(0);
  });
});

describe("同键折叠", () => {
  test("60 秒内重复只落盘一条，但上报缓冲每次都进", async () => {
    const { logMechanismError, takeMechanismErrors, resetFoldState, resetRecentErrors } = await import(
      "../extensions/subagent/errlog.ts"
    );
    resetFoldState();
    resetRecentErrors();
    const logFile = path.join(runDir, "_errors.log");

    // 两次完全相同、不同会话 —— 模拟并发批次里 4 个任务同撞一个错
    logMechanismError("child-startup", new Error("Model x not found"), { sessionId: "s1" });
    logMechanismError("child-startup", new Error("Model x not found"), { sessionId: "s2" });

    // 落盘只有一条（折叠生效）
    const lines = fs.readFileSync(logFile, "utf8").trim().split("\n");
    expect(lines.length).toBe(1);

    // 但两个会话各自都能领到 —— 折叠只压落盘，不压上报
    expect(takeMechanismErrors("s1").length).toBe(1);
    expect(takeMechanismErrors("s2").length).toBe(1);
  });
});

describe("healRunDirPerms", () => {
  test("文件 600 / 目录 700 / 符号链接跳过（不穿链接改外部文件）", async () => {
    const { healRunDirPerms } = await import("../extensions/subagent/runs.ts");

    const outside = path.join(tmpRoot, "outside.txt");
    fs.writeFileSync(outside, "x", { mode: 0o644 });
    fs.chmodSync(outside, 0o644);

    const aFile = path.join(runDir, "a.json");
    fs.writeFileSync(aFile, "{}", { mode: 0o644 });
    fs.chmodSync(aFile, 0o644);

    // 子目录：不能被 chmod 成 0600（会失去 +x，里面的一切 EACCES）
    const sub = path.join(runDir, "sub");
    fs.mkdirSync(sub, { mode: 0o755 });

    // 符号链接：chmodSync 会跟随，必须跳过
    const link = path.join(runDir, "link.txt");
    fs.symlinkSync(outside, link);

    healRunDirPerms();

    expect(fs.statSync(runDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(aFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(sub).mode & 0o777).toBe(0o700);
    // 关键断言：链接目标不能被改
    expect(fs.statSync(outside).mode & 0o777).toBe(0o644);
  });

  test("目录不存在时不抛（首次运行的正常路径）", async () => {
    const { healRunDirPerms } = await import("../extensions/subagent/runs.ts");
    fs.rmSync(runDir, { recursive: true, force: true });
    expect(() => healRunDirPerms()).not.toThrow();
  });
});

describe("sweepOrphanPromptDirs", () => {
  test("超过「单次派活硬上界」才清，界内的留着（不误删正在跑的）", async () => {
    const { sweepOrphanPromptDirs, ORPHAN_MAX_AGE_MS } = await import("../extensions/subagent/runs.ts");

    const fresh = path.join(os.tmpdir(), `pi-subagent-fresh-${process.pid}`);
    const stale = path.join(os.tmpdir(), `pi-subagent-stale-${process.pid}`);
    fs.mkdirSync(fresh, { recursive: true });
    fs.mkdirSync(stale, { recursive: true });
    // 拨到「上界 + 1 小时」——用常量算，改了 MAX_TIMEOUT_MS 这里自动跟
    const old = new Date(Date.now() - ORPHAN_MAX_AGE_MS - 3600_000);
    const fresh4h = new Date(Date.now() - 4 * 3600_000);
    fs.utimesSync(stale, old, old);
    // 4 小时前的也必须留（旧实现在 6h 线附近会误判，新上界下更不能删）
    fs.utimesSync(fresh, fresh4h, fresh4h);

    sweepOrphanPromptDirs();

    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);

    fs.rmSync(fresh, { recursive: true, force: true });
  });
});

describe("pruneRunFiles 白名单", () => {
  test("只删自己的三类 + 下划线前缀一律保留", async () => {
    const { pruneRunFiles, RUN_RETENTION_MS } = await import("../extensions/subagent/runs.ts");

    const old = new Date(Date.now() - RUN_RETENTION_MS - 60_000);
    const mk = (name: string, body = "{}") => {
      const p = path.join(runDir, name);
      fs.writeFileSync(p, body);
      fs.utimesSync(p, old, old);
      return p;
    };

    const doomed = mk("sa-1.json");
    const kept = mk("note.unknownext"); // 别人的文件：不能删
    const keptUnderscore = mk("_manifest.json"); // 下划线前缀：持久文件，不能删
    const keptLog = mk("_errors.log", "x\n");

    pruneRunFiles();

    expect(fs.existsSync(doomed)).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(keptUnderscore)).toBe(true);
    expect(fs.existsSync(keptLog)).toBe(true);
  });
});

describe("redactForContext（机制错误进上下文前脱敏）", () => {
  test("绝对路径与密钥形态被替换，其余原文保留", async () => {
    const { redactForContext } = await import("../extensions/subagent/errlog.ts");
    const raw = 'Failed at /Users/someone/secret/proj/x.ts key=ghp_abcdefgh1234 token eyJhbGciOiJIUzI1NiJ9';
    const out = redactForContext(raw);
    expect(out).not.toContain("/Users/someone");
    expect(out).not.toContain("ghp_abcdefgh1234");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    // 非敏感部分不能一起吃掉 —— 不然排错时什么都看不见
    expect(out).toContain("Failed at");
  });
});

describe("shouldRetryModelRace（只重试「零副作用」的模型竞态）", () => {
  const mk = (over: Partial<{ turns: number; stderr: string; timedOut: boolean }>) => ({
    agent: "a",
    agentSource: "user" as const,
    task: "t",
    exitCode: 1,
    messages: [],
    stderr: over.stderr ?? "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: over.turns ?? 0 },
    timedOut: over.timedOut,
  });

  test("命中文案 + 零轮次 → 重试", async () => {
    const { shouldRetryModelRace } = await import("../extensions/subagent/result.ts");
    expect(
      shouldRetryModelRace(mk({ stderr: 'Error: Model "x/y" not found. Use --list-models' }) as never, false, false),
    ).toBe(true);
  });

  test("跑过一轮就不重试（有副作用）", async () => {
    const { shouldRetryModelRace } = await import("../extensions/subagent/result.ts");
    expect(
      shouldRetryModelRace(mk({ turns: 1, stderr: 'Model "x/y" not found' }) as never, false, false),
    ).toBe(false);
  });

  test("续跑（resume）不重试 —— 重试会起空会话，上下文全丢", async () => {
    const { shouldRetryModelRace } = await import("../extensions/subagent/result.ts");
    expect(
      shouldRetryModelRace(mk({ stderr: 'Model "x/y" not found' }) as never, true, false),
    ).toBe(false);
  });

  test("已中止 / 已超时不重试（墙钟预算不翻倍）", async () => {
    const { shouldRetryModelRace } = await import("../extensions/subagent/result.ts");
    const r = mk({ stderr: 'Model "x/y" not found' });
    expect(shouldRetryModelRace(r as never, false, true)).toBe(false);
    expect(shouldRetryModelRace({ ...r, timedOut: true } as never, false, false)).toBe(false);
  });
});

describe("startupCause（一轮没跑就死的分类）", () => {
  const mk = (turns: number, stderr: string) => ({ usage: { turns }, stderr }) as never;

  test("模型不可用 / 扩展加载失败 / 命令不存在 / 权限", async () => {
    const { startupCause } = await import("../extensions/subagent/result.ts");
    expect(startupCause(mk(0, 'Error: Model "x/y" not found. Use --list-models'))).toBe("模型不可用");
    expect(startupCause(mk(0, 'Error: Failed to load extension "/x/y.ts"'))).toBe("扩展加载失败");
    expect(startupCause(mk(0, "spawn pi ENOENT"))).toBe("命令或路径不存在");
    expect(startupCause(mk(0, "EACCES: permission denied"))).toBe("权限不足");
  });

  test("跑过轮次就不算启动失败（有副作用，原因归任务本身）", async () => {
    const { startupCause } = await import("../extensions/subagent/result.ts");
    expect(startupCause(mk(3, 'Error: Model "x/y" not found'))).toBe(null);
  });

  test("stderr 为空时返回 null（让调用方落到退出码文案）", async () => {
    const { startupCause } = await import("../extensions/subagent/result.ts");
    expect(startupCause(mk(0, ""))).toBe(null);
    expect(startupCause(mk(0, "   "))).toBe(null);
  });
});

describe("activeScopes — 跨批次闸的占位数据", () => {
	test("只收 running；done / failed 不占位", async () => {
		const { persistRun } = await import("../extensions/subagent/runs.ts");
		const { activeScopes } = await import("../extensions/subagent/runs.ts");
		const base = {
			agent: "w", task: "t", cwd: "/repo", turns: 1, toolCalls: 0,
			startedAt: 1, updatedAt: Date.now(), attempts: 1, failures: 0,
		};
		persistRun({ ...base, sessionId: "sa-a", status: "running", writeScope: ["src/auth"] });
		persistRun({ ...base, sessionId: "sa-b", status: "done", writeScope: ["src/auth"] });
		persistRun({ ...base, sessionId: "sa-c", status: "failed", writeScope: ["src/auth"] });

		const ids = activeScopes().map((s) => s.sessionId);
		expect(ids).toContain("sa-a");
		expect(ids).not.toContain("sa-b");
		expect(ids).not.toContain("sa-c");
		// scope 必须一起带出来 —— 没有它就是一条占位但没声明的记录，闸判不了
		expect(activeScopes().find((s) => s.sessionId === "sa-a")?.writeScope).toEqual(["src/auth"]);
	});
});

describe("pruneRunFiles 顺带清黑板", () => {
	test("过期的板目录被清，当天的留着（_errors.log 不能连带被清）", async () => {
		const { pruneRunFiles, RUN_RETENTION_MS } = await import("../extensions/subagent/runs.ts");
		const boards = path.join(runDir, "_board");
		const stale = path.join(boards, "sa-stale");
		const fresh = path.join(boards, "sa-fresh");
		fs.mkdirSync(stale, { recursive: true });
		fs.mkdirSync(fresh, { recursive: true });
		const f = path.join(stale, "worker#1.md");
		fs.writeFileSync(f, "旧");
		const old = new Date(Date.now() - RUN_RETENTION_MS - 60_000);
		fs.utimesSync(f, old, old);

		// 已有的持久文件不能被连带清掉
		const log = path.join(runDir, "_errors.log");
		fs.writeFileSync(log, "x\n");
		fs.utimesSync(log, old, old);

		pruneRunFiles();

		expect(fs.existsSync(stale)).toBe(false);
		expect(fs.existsSync(fresh)).toBe(true);
		expect(fs.existsSync(log)).toBe(true);
	});
});

describe("stale 降级：stopReason 保持分类 token", () => {
	test('降级一律 stale，不把「卡过」塞进分类字段（那会让精确匹配 stale 的判断静默落空）', async () => {
		const { readRuns, persistRun, STALE_RUNNING_MS } = await import("../extensions/subagent/runs.ts");
		const old = Date.now() - STALE_RUNNING_MS - 60_000;
		const base = { agent: "w", task: "t", cwd: "/r", turns: 1, toolCalls: 0, updatedAt: old, attempts: 1, failures: 0 };
		persistRun({ ...base, sessionId: "sa-stuck2", status: "running", startedAt: old, stuckAt: Date.now() });

		const rec = readRuns().find((r) => r.sessionId === "sa-stuck2")!;
		expect(rec.stopReason).toBe("stale"); // 分类 token 干净
		expect(rec.stuckAt).toBeGreaterThan(0); // 「卡过」这个事实仍在 stuckAt 里
	});
});

/**
 * 失败分类必须写**具体原因**。
 *
 * 这条断言补得很晚：三处 `persistEarlyFailure` 从 `"early-exit"` 改成具体原因时
 * 一个断言都没加 —— 复检把三处都改回 `early-exit`，257 条测试全绿。
 * 而实测的 5 条 failed 全是「角色名猜错」，台账却只显示 early-exit：
 * **分类错了，排查就在错的方向上花时间。**
 */
describe("早期失败的 stopReason 是具体原因，不是笼统的 early-exit", () => {
	test("unknown-agent / cwd-missing / children-limit 各自可辨", async () => {
		const { persistEarlyFailure, loadRun } = await import("../extensions/subagent/runs.ts");
		const base = { task: "t", cwd: "/r", summary: "boom" };
		persistEarlyFailure({ ...base, sessionId: "sa-e1", agent: "nope", stopReason: "unknown-agent" });
		persistEarlyFailure({ ...base, sessionId: "sa-e2", agent: "w", stopReason: "cwd-missing" });
		persistEarlyFailure({ ...base, sessionId: "sa-e3", agent: "w", stopReason: "children-limit" });

		expect(loadRun("sa-e1")!.stopReason).toBe("unknown-agent");
		expect(loadRun("sa-e2")!.stopReason).toBe("cwd-missing");
		expect(loadRun("sa-e3")!.stopReason).toBe("children-limit");
		// 都不该再出现那个笼统值
		for (const id of ["sa-e1", "sa-e2", "sa-e3"]) expect(loadRun(id)!.stopReason).not.toBe("early-exit");
	});

	// 早退同样要记「派活时声明了什么」：三条早退都写台账，缺这几格就等于
	// 「一条声明了 45 分钟的只读派活，在 status 里看起来既没预算也不只读」。
	test("早退也带上 readOnly / timeoutMs / model", async () => {
		const { persistEarlyFailure, loadRun } = await import("../extensions/subagent/runs.ts");
		persistEarlyFailure({
			task: "t", cwd: "/r", summary: "boom", sessionId: "sa-e4", agent: "nope",
			stopReason: "unknown-agent", readOnly: true, timeoutMs: 2_700_000, model: "provider/group/flash-all",
		});
		const rec = loadRun("sa-e4")!;
		expect(rec.readOnly).toBe(true);
		expect(rec.timeoutMs).toBe(2_700_000);
		expect(rec.model).toBe("provider/group/flash-all");
	});
});

describe("pruneRunFiles 的留痕", () => {
  // `prune-run` **不在** `SURFACED_STAGES` 里：清理是全局操作、没有 sessionId，
  // 而 `takeMechanismErrors` 对无归属条目是「谁先领归谁」—— 入白名单会让每批第一个
  // 来取错误的会话捞到一条与它无关的清理失败。所以只能验落盘文件。
  const errLogOf = async () => {
    const { errLogPath } = await import("../extensions/subagent/errlog.ts");
    const f = errLogPath();
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  };

  test("台账目录不存在（ENOENT）→ 不记日志（首次运行天天刷就是噪音）", async () => {
    const { pruneRunFiles, setRunDir } = await import("../extensions/subagent/runs.ts");
    const before = await errLogOf();
    setRunDir(path.join(tmpRoot, "does-not-exist-yet"));
    pruneRunFiles();
    expect(await errLogOf()).toBe(before);
  });

  test("目录读不了（路径上是个文件）→ 落盘一条 prune-run，否则「台账永不清理」查不出来", async () => {
    const { pruneRunFiles, setRunDir } = await import("../extensions/subagent/runs.ts");
    const asFile = path.join(tmpRoot, "not-a-dir");
    fs.writeFileSync(asFile, "x");
    setRunDir(asFile);
    pruneRunFiles();
    const log = await errLogOf();
    expect(log).toContain("prune-run");
    expect(log).toContain("not-a-dir");
    setRunDir(runDir); // 还原，后面的用例还要用
    fs.rmSync(asFile, { force: true });
  });

  test("清理成功 → 一行都不写（成功的清理不是错误）", async () => {
    const { pruneRunFiles, RUN_RETENTION_MS } = await import("../extensions/subagent/runs.ts");
    const { resetFoldState } = await import("../extensions/subagent/errlog.ts");
    // 折叠窗口 60s：前一条用例若在变异体下已写过同 key，本条会被静默压掉 → 变异假存活。
    resetFoldState();
    const old = new Date(Date.now() - RUN_RETENTION_MS - 60_000);
    const doomed = path.join(runDir, "doomed.json");
    fs.writeFileSync(doomed, "{}");
    fs.utimesSync(doomed, old, old);

    const before = await errLogOf();
    pruneRunFiles();

    expect(fs.existsSync(doomed)).toBe(false); // 真的清了，不是没跑
    expect(await errLogOf()).toBe(before);
  });

  test("到期了但删不掉 → 落盘一条（权限 / 磁盘的信号）", async () => {
    const { pruneRunFiles, RUN_RETENTION_MS } = await import("../extensions/subagent/runs.ts");
    const { resetFoldState } = await import("../extensions/subagent/errlog.ts");
    resetFoldState();
    const old = new Date(Date.now() - RUN_RETENTION_MS - 60_000);
    // 非空目录：名字匹配 OURS 白名单，stat 正常，unlink 必报 EPERM/ENOTEMPTY。
    const blocked = path.join(runDir, "blocked.json");
    fs.mkdirSync(blocked);
    fs.writeFileSync(path.join(blocked, "keep"), "x");
    fs.utimesSync(blocked, old, old);

    const before = await errLogOf();
    expect(before).not.toContain('"failed":1'); // 上一条用例只可能写 failed:0
    pruneRunFiles();

    const after = await errLogOf();
    expect(after).toContain('"stage":"prune-run"');
    expect(after).toContain('"failed":1');
    fs.rmSync(blocked, { recursive: true, force: true });
  });
});

describe("internal 的归属：走盘，不进上下文", () => {
  test("在 DISK_ONLY 不在 SURFACED —— 它没有 result 对象，takeMechanismErrors 永不领取", async () => {
    const { DISK_ONLY_STAGES, SURFACED_STAGES } = await import("../extensions/subagent/errlog.ts");
    // execute 直接 reject 的那条路不产生结果对象，而 takeMechanismErrors 只在
    // notify.ts 拿到 result 后调一次 —— 放进 SURFACED 就是「surface 但无人领」，
    // 长住 50 条环形缓冲，溢出时把真信号挤成 droppedCount。
    expect(DISK_ONLY_STAGES.has("internal")).toBe(true);
    expect(SURFACED_STAGES.has("internal")).toBe(false);
  });
});
