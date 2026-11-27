/**
 * `board.ts` 的行为契约。
 *
 * 重点测三件（其余都是常识）：
 *  - **按码点截断**：按字节切会在中文中间切出 U+FFFD（实测过），而模型读到半个字符
 *    会把它当内容继续推理
 *  - **排自己那节只能按 slot**：并行批里两个 `worker` 是合法的，按角色名排会把别人的
 *    结论一起排掉，Round 2 变成自问自答
 *  - **清理按目录内最新文件的 mtime**：往已有文件里写不更新目录 mtime，用目录自身
 *    会把刚写完的板判成过期
 *
 * 所有 API 都传显式 root —— `RUN_DIR` 是模块加载时求值的，全量 `bun test` 时由先加载
 * 的文件决定（`feed.test.ts` 的注释里踩过这个坑）。
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { installPiMock } from "./pi-mock.ts";

installPiMock();
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-board-test-"));
const RUN = "sa-test-1";

const {
	boardDir,
	slotFile,
	slotPath,
	clipChars,
	ensureBoard,
	readSlot,
	readBoard,
	boardDigest,
	boardDirective,
	relayPlan,
	pruneBoards,
	SECTION_MAX_CHARS,
	DIGEST_MAX_BYTES,
} = await import("../extensions/subagent/board.ts");

beforeEach(() => {
	fs.rmSync(path.join(root, "_board"), { recursive: true, force: true });
});

afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const writeSlot = (slot: string, body: string) => {
	fs.mkdirSync(boardDir(root, RUN), { recursive: true, mode: 0o700 });
	fs.writeFileSync(slotPath(root, RUN, slot), body);
};

describe("路径与命名", () => {
	test("目录是 _board/<runId>/，文件名带消毒", () => {
		expect(boardDir("/r", "sa-1")).toBe("/r/_board/sa-1");
		// ASCII 名字不动（可读，且文件名就是 slot —— 读侧不需要反推）
		expect(slotFile("reviewer#1")).toBe("reviewer#1.md");
		// 有字符被替换时必须带 hash：否则不同名字会撞到同一个文件
		expect(slotFile("a/b c")).toMatch(/^a_b_c-[0-9a-f]{6}\.md$/);
	});

	test("有损消毒不撞车：两个不同的中文角色名不能映射到同一文件名", () => {
		// 「审查员」与「审查者」都是 3 个汉字 → 消毒后都是 ___#1
		expect(slotFile("审查员#1")).not.toBe(slotFile("审查者#1"));
	});

	test("boardDirective 里给出的是绝对路径，且同一 slot 每次生成结果一致（缓存友好）", () => {
		const a = boardDirective("/r", "sa-1", "worker#1");
		const b = boardDirective("/r", "sa-1", "worker#1");
		expect(a).toBe(b); // 静态：不含轮次、不含「回应谁」
		expect(a).toContain("/r/_board/sa-1/worker#1.md");
		expect(a).toContain("2KB");
	});
});

describe("截断按码点", () => {
	test("中文超限时按字符截，不切出替换符 U+FFFD", () => {
		const { body, truncated } = clipChars("中".repeat(SECTION_MAX_CHARS + 500));
		expect(truncated).toBe(true);
		expect(Array.from(body).length).toBeLessThanOrEqual(SECTION_MAX_CHARS + 2); // 可能补了围栏
		// 注：CJK 全在 BMP，`split("")` 截也不会产生 U+FFFD —— 那条断言恒真，已删；
		// 真正能杀「按 code unit 截」的是下面那条 emoji 用例。
	});

	test("不切断代理对（emoji）：按 UTF-16 code unit 切会留下孤立代理", () => {
		// "a" + emoji：按 code unit 截 2000 会落在代理对中间；按码点截不会。
		// 只查末尾 4 个 code unit —— 前面每对都完整，查全部没有额外信息量。
		const { body } = clipChars(`a${"😀".repeat(SECTION_MAX_CHARS)}`);
		const tail = body.slice(-4);
		for (let i = 0; i < tail.length; i++) {
			const c = tail.charCodeAt(i);
			if (c >= 0xd800 && c <= 0xdbff) {
				const next = tail.charCodeAt(i + 1);
				expect(next >= 0xdc00 && next <= 0xdfff).toBe(true); // 孤立的低位缺失 → 红
			}
		}
	});

	test("未闭合的代码块补一行围栏（否则会吃掉后面全部内容）", () => {
		const { body } = clipChars(`\`\`\`ts\n${"x".repeat(SECTION_MAX_CHARS + 10)}`);
		expect(body.trimEnd().endsWith("```")).toBe(true);
	});

	test("不超限就原样返回", () => {
		const s = "短内容";
		expect(clipChars(s)).toEqual({ body: s, truncated: false });
	});
});

describe("读写", () => {
	test("写进去读得回来；空文件与不存在的文件要能区分", () => {
		writeSlot("worker#1", "结论 A");
		expect(readSlot(root, RUN, "worker#1")!.body).toBe("结论 A");

		writeSlot("empty#1", "");
		expect(readSlot(root, RUN, "empty#1")).toMatchObject({ body: "", bytes: 0 });

		expect(readSlot(root, RUN, "nope#1")).toBeNull(); // 不存在 → null，不是空对象
	});

	test("软链拒绝读（同 uid 可以把读引到任意文件）", () => {
		const victim = path.join(root, "victim.txt");
		fs.writeFileSync(victim, "不该被读到");
		fs.mkdirSync(boardDir(root, RUN), { recursive: true });
		fs.symlinkSync(victim, slotPath(root, RUN, "evil#1"));
		expect(readSlot(root, RUN, "evil#1")).toBeNull();
	});

	test("文件名不是经 slotFile 产生的（子 agent 自己起的名）也读得到", () => {
		// 子 agent 可能不严格用给定的路径，自己写 `我的结论.md`。旧实现会拿文件名
		// **反推** slot 再走一遍 slotFile（消毒有损）→ 路径对不上 → 静默读不到。
		fs.mkdirSync(boardDir(root, RUN), { recursive: true });
		fs.writeFileSync(path.join(boardDir(root, RUN), "我的结论#1.md"), "手工写的");
		expect(readBoard(root, RUN).map((e) => e.slot)).toEqual(["我的结论#1"]);
	});

	test("readBoard 只收 .md，忽略别的文件", () => {
		writeSlot("a#1", "A");
		fs.writeFileSync(path.join(boardDir(root, RUN), ".DS_Store"), "junk");
		expect(readBoard(root, RUN).map((e) => e.slot)).toEqual(["a#1"]);
	});

	test("目录不存在 → 空数组（第一次派活的正常路径）", () => {
		expect(readBoard(root, "never-created")).toEqual([]);
	});
});

describe("摘要：排自己 + 总预算", () => {
	test("按 slot 排自己，不误伤同名角色的别人", () => {
		writeSlot("worker#1", "WORKER_ONE");
		writeSlot("worker#2", "WORKER_TWO"); // 同角色并发是合法的
		writeSlot("reviewer#1", "REVIEWER");
		const d = boardDigest(readBoard(root, RUN), { excludeSlot: "worker#1" });
		expect(d).not.toContain("WORKER_ONE");
		expect(d).toContain("WORKER_TWO"); // ⚠️ 按角色名排会把它一起排掉
		expect(d).toContain("REVIEWER");
	});

	test("round-trip 闭环：非 ASCII 角色名的 slot 拿回来就能当 excludeSlot（排得掉自己）", () => {
		writeSlot("审查员#1", "BODY_审查员");
		writeSlot("worker#1", "BODY_worker");
		const entries = readBoard(root, RUN);
		const mine = entries.find((e) => e.body.includes("BODY_审查员"))!;
		expect(mine).toBeDefined();
		const d = boardDigest(entries, { excludeSlot: mine.slot });
		expect(d).not.toContain("BODY_审查员"); // 反推 slot 的旧实现会在这里漏排 → 自问自答
		expect(d).toContain("BODY_worker");
	});

	test("总长不超预算，且超了要说一声", () => {
		for (const s of ["a#1", "b#1", "c#1", "d#1"]) writeSlot(s, "长".repeat(1200));
		const d = boardDigest(readBoard(root, RUN), { maxBytes: 4096 });
		expect(Buffer.byteLength(d, "utf8")).toBeLessThanOrEqual(4096);
		expect(d).toContain("封顶");
	});

	test("预算是**按节均分**，不是先到先得（否则 4 人批第一节就吃光，后面静默消失）", () => {
		// 写侧单节上限 2000 **字符**（中文 6000 **字节**），预算 8192 **字节** ——
		// 先到先得实测只带出 1 节，中继拿到的是「只有一个人发言」的假象
		for (const s of ["worker#1", "verifier#2", "reviewer#3", "planner#4"]) {
			writeSlot(s, "中".repeat(2000));
		}
		const d = boardDigest(readBoard(root, RUN), { excludeSlot: "worker#1" });
		const shown = [...d.matchAll(/### §(\S+)/g)].map((m) => m[1]);
		// 顺序按文件名（planner < reviewer < verifier），不是写入顺序 —— 这里只关心「都在」
		expect([...shown].sort()).toEqual(["planner#4", "reviewer#3", "verifier#2"]);
		expect(Buffer.byteLength(d, "utf8")).toBeLessThanOrEqual(8192);
	});

	test("空板 → 空串，不抛", () => {
		expect(boardDigest(readBoard(root, "none"), {})).toBe("");
	});

	test("默认预算是 8KB", () => {
		for (const s of ["a#1", "b#1", "c#1", "d#1", "e#1", "f#1"]) writeSlot(s, "长".repeat(1500));
		expect(Buffer.byteLength(boardDigest(readBoard(root, RUN)), "utf8")).toBeLessThanOrEqual(DIGEST_MAX_BYTES);
	});
});

describe("复检补的读侧断言", () => {
	test("readBoard 按文件名排序（摘要稳定，不随 readdir 顺序变）", () => {
		for (const s of ["c#1", "a#1", "b#1"]) writeSlot(s, s);
		expect(readBoard(root, RUN).map((e) => e.slot)).toEqual(["a#1", "b#1", "c#1"]);
	});

	test("超过 READ_MAX_BYTES 时只读**头部**（结论在前；读尾部会把结论丢掉）", async () => {
		const { READ_MAX_BYTES } = await import("../extensions/subagent/board.ts");
		writeSlot("big#1", `HEAD_MARK${"x".repeat(READ_MAX_BYTES)}TAIL_MARK`);
		const e = readSlot(root, RUN, "big#1")!;
		expect(e.bytes).toBeGreaterThan(READ_MAX_BYTES);
		expect(e.body).toContain("HEAD_MARK");
		expect(e.body).not.toContain("TAIL_MARK");
	});

	test("ensureBoard 建不出来时返回 false（`_board` 被占成普通文件）", () => {
		const r2 = fs.mkdtempSync(path.join(os.tmpdir(), "pi-board-bad-"));
		fs.writeFileSync(path.join(r2, "_board"), "我不是目录");
		expect(ensureBoard(r2, RUN)).toBe(false);
		fs.rmSync(r2, { recursive: true, force: true });
	});

	// 日志盲区 B7：旧版本以 0644 建的板文件要在建板时收窄到 0600
	test("ensureBoard 把已有板文件收窄到 0600，软链不碰", () => {
		const dir = boardDir(root, RUN);
		fs.mkdirSync(dir, { recursive: true });
		const old644 = path.join(dir, "old#1.md");
		fs.writeFileSync(old644, "旧板");
		fs.chmodSync(old644, 0o644);
		const outside = path.join(root, "board-outside.md");
		fs.writeFileSync(outside, "x");
		fs.symlinkSync(outside, path.join(dir, "link.md"));
		const fresh644 = path.join(root, "fresh-file.md");
		fs.writeFileSync(fresh644, "板外文件不动");
		fs.chmodSync(fresh644, 0o644);

		expect(ensureBoard(root, RUN)).toBe(true);

		expect(fs.statSync(old644).mode & 0o777).toBe(0o600);
		expect(fs.lstatSync(path.join(dir, "link.md")).isSymbolicLink()).toBe(true); // 软链没被 chmod 成文件
		expect(fs.statSync(fresh644).mode & 0o777).toBe(0o644); // 板外文件不收窄
	});

	test("摘要跳过空节", () => {
		writeSlot("empty#1", "   \n  ");
		expect(boardDigest(readBoard(root, RUN), {})).toBe("");
	});

	test("常量绑死（防「自指断言」：改了常量照样绿）", async () => {
		const m = await import("../extensions/subagent/board.ts");
		expect(m.SECTION_MAX_CHARS).toBe(2000);
		expect(m.DIGEST_MAX_BYTES).toBe(8192);
		expect(m.READ_MAX_BYTES).toBe(65536);
	});
});

describe("清理", () => {
	test("过期目录被删、当天的留着、软链不跟", () => {
		const old = path.join(root, "_board", "run-old");
		const fresh = path.join(root, "_board", "run-fresh");
		fs.mkdirSync(old, { recursive: true });
		fs.mkdirSync(fresh, { recursive: true });
		const oldFile = path.join(old, "a.md");
		fs.writeFileSync(oldFile, "旧");
		const past = new Date(Date.now() - 25 * 3600_000);
		fs.utimesSync(oldFile, past, past); // 改**文件**的 mtime

		// 软链不能被跟进去删外部目录
		const outside = path.join(root, "outside");
		fs.mkdirSync(outside);
		fs.writeFileSync(path.join(outside, "keep.txt"), "x");
		fs.symlinkSync(outside, path.join(root, "_board", "run-link"));

		pruneBoards(root, Date.now() - 24 * 3600_000);

		expect(fs.existsSync(old)).toBe(false);
		expect(fs.existsSync(fresh)).toBe(true);
		expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true); // 软链目标没被删
	});

	// 日志盲区 B7：根下散文件（子 agent 没按约定写进 runId 子目录的孤儿结论）也要清
	test("根下过期散文件被清、新鲜散文件留、软链不碰", () => {
		fs.mkdirSync(path.join(root, "_board"), { recursive: true });
		const loose = path.join(root, "_board", "stray#1.md");
		fs.writeFileSync(loose, "孤儿结论");
		const freshLoose = path.join(root, "_board", "fresh#2.md");
		fs.writeFileSync(freshLoose, "新结论");
		const past = new Date(Date.now() - 25 * 3600_000);
		fs.utimesSync(loose, past, past);
		// 根下的软链指向外部文件，不能被 unlink 顺带删掉目标
		const outsideFile = path.join(root, "outside-keep.md");
		fs.writeFileSync(outsideFile, "x");
		fs.symlinkSync(outsideFile, path.join(root, "_board", "loose-link.md"));

		pruneBoards(root, Date.now() - 24 * 3600_000);

		expect(fs.existsSync(loose)).toBe(false);
		expect(fs.existsSync(freshLoose)).toBe(true);
		expect(fs.existsSync(outsideFile)).toBe(true); // 软链目标完好
		expect(fs.lstatSync(path.join(root, "_board", "loose-link.md")).isSymbolicLink()).toBe(true);
	});

	test("用目录内最新文件的 mtime 判过期（往已有文件里写不改目录 mtime）", () => {
		const dir = path.join(root, "_board", "run-touch");
		fs.mkdirSync(dir, { recursive: true });
		const f = path.join(dir, "a.md");
		fs.writeFileSync(f, "旧");
		const past = new Date(Date.now() - 30 * 3600_000);
		fs.utimesSync(f, past, past);
		// 只把**文件**更新成现在，目录 mtime 仍是旧的
		const now = new Date();
		fs.utimesSync(f, now, now);

		pruneBoards(root, Date.now() - 24 * 3600_000);
		expect(fs.existsSync(dir)).toBe(true); // 活着 —— 若用目录 mtime 判就会被误删
	});

	test("目录不存在不抛", () => {
		expect(() => pruneBoards(path.join(root, "nope"), 0)).not.toThrow();
	});
});

describe("复检抓的越界删除（R1）", () => {
	test("`_board` 自身是软链时，清理绝不跟进去删目标里的目录", () => {
		const r2 = fs.mkdtempSync(path.join(os.tmpdir(), "pi-board-link-"));
		const victim = path.join(r2, "victim");
		fs.mkdirSync(path.join(victim, "newsproj"), { recursive: true });
		const inner = path.join(victim, "newsproj", "f.md");
		fs.writeFileSync(inner, "x");
		const past = new Date(Date.now() - 48 * 3600_000);
		fs.utimesSync(inner, past, past);
		fs.symlinkSync(victim, path.join(r2, "_board"));

		pruneBoards(r2, Date.now() - 24 * 3600_000);

		expect(fs.existsSync(inner)).toBe(true); // 目标里的东西一个都不能少
		fs.rmSync(r2, { recursive: true, force: true });
	});

	test("`_board` 自身是软链时不往里建板（mkdirSync 会跟随软链）", () => {
		const r2 = fs.mkdtempSync(path.join(os.tmpdir(), "pi-board-link2-"));
		const victim = path.join(r2, "victim");
		fs.mkdirSync(victim);
		fs.symlinkSync(victim, path.join(r2, "_board"));
		expect(ensureBoard(r2, "sa-x")).toBe(false);
		expect(fs.existsSync(path.join(victim, "sa-x"))).toBe(false);
		fs.rmSync(r2, { recursive: true, force: true });
	});
});

describe("预算算法的边界（复检实测出来的）", () => {
	test("节数扫描：任何 N 都不超预算（原来 N≥18 时会溢，因为漏记截断后缀 4 字节）", () => {
		// 每节都写满 2000 中文字（6000 字节），逼出「每节都被截断」的最坏情形
		for (const n of [1, 2, 4, 8, 16, 20, 24, 31, 40]) {
			fs.rmSync(boardDir(root, RUN), { recursive: true, force: true });
			for (let i = 0; i < n; i++) writeSlot(`w${i}#1`, "中".repeat(2000));
			const d = boardDigest(readBoard(root, RUN));
			expect(Buffer.byteLength(d, "utf8")).toBeLessThanOrEqual(8192);
		}
	});

	test("短节没用完的余额要退给长节（均分是「上限」不是「配额」）", () => {
		writeSlot("a#1", "十个字节的短节"); // 很短
		writeSlot("b#1", "长".repeat(3000)); // 6000 字节，会被截
		const entries = readBoard(root, RUN);
		const d = boardDigest(entries);
		const body = d.slice(d.indexOf("### §b#1"));
		// 短节只占几十字节，剩下的都该给长节 —— 长节至少能拿到 5000 字节
		expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(5000);
	});

	test("小预算也尽力带内容（放得下就不该整节丢掉）", () => {
		writeSlot("tiny#1", "二十个字节的正文");
		const d = boardDigest(readBoard(root, RUN), { maxBytes: 200 });
		expect(d).toContain("### §tiny#1");
		expect(d).toContain("二十个字节");
		expect(Buffer.byteLength(d, "utf8")).toBeLessThanOrEqual(200);
	});

	test("尾注报的节数与实际被截/被略的节数一致", () => {
		for (let i = 0; i < 6; i++) writeSlot(`s${i}#1`, "中".repeat(2000));
		const d = boardDigest(readBoard(root, RUN), { maxBytes: 4000 });
		const m = d.match(/(\d+) 节被截断或略去/);
		expect(m).not.toBeNull();
		const shownCount = [...d.matchAll(/### §/g)].length;
		// 尾注数 = 截断的 + 被略的 ≥ 被略的（露面的那几节也可能被截）
		expect(Number(m![1])).toBeGreaterThanOrEqual(Math.max(1, 6 - shownCount));
	});
});

describe("中继：digest 作为 task 的输入", () => {
	test("排掉自己那节靠台账的 boardSlot，不靠角色名", () => {
		// 并行批里两个 worker 都合法，按名字排会把别人的结论一起排掉
		writeSlot("worker#1", "MINE");
		writeSlot("worker#2", "OTHERS");
		const entries = readBoard(root, RUN);
		const d = boardDigest(entries, { excludeSlot: "worker#1" });
		expect(d).not.toContain("MINE");
		expect(d).toContain("OTHERS");
	});

	test("板不存在时 digest 为空 → 调用方退回普通续跑（不报错）", () => {
		expect(boardDigest(readBoard(root, "no-such-run"))).toBe("");
	});
});

describe("缺人时必须说出来（实测撞到的幻觉源）", () => {
	test("有人没提交结论 → digest 里点名，不静默返回空串", () => {
		// 纯只读角色（无 write/bash）写不了板，它的结论只在自己的回复里。
		// 不点名的话，模型会顺着 task 暗示「看 X 的意见」自己编一份。
		writeSlot("reviewer#2", "REVIEWER 的意见");
		const d = boardDigest(readBoard(root, RUN), {
			excludeSlot: "reviewer#2",
			expectedSlots: ["planner#1", "reviewer#2"],
		});
		expect(d).toContain("planner#1");
		expect(d).toContain("没有提交结论");
		expect(d).not.toContain("REVIEWER 的意见"); // 自己那节照旧排掉
	});

	test("一个人都没交时也要点名（不能返回空串）", () => {
		const d = boardDigest([], { excludeSlot: "a#1", expectedSlots: ["a#1", "b#2"] });
		expect(d).toContain("b#2");
		expect(d).toContain("没有提交结论");
	});

	test("人都到齐 → 不出现「没有提交」这句", () => {
		writeSlot("a#1", "A");
		writeSlot("b#2", "B");
		const d = boardDigest(readBoard(root, RUN), { excludeSlot: "a#1", expectedSlots: ["a#1", "b#2"] });
		expect(d).not.toContain("没有提交结论");
	});
});

describe("relayPlan：中继的三个静默分支都必须说话", () => {
	const entry = (slot: string, body: string) => ({ slot, body, updatedAt: Date.now() });

	test("没传 board → 原样返回，不加任何 note（普通续跑不该被污染）", () => {
		const p = relayPlan({ task: "继续", entries: [], expectedSlots: [] });
		expect(p).toEqual({ task: "继续", note: "" });
	});

	test("板是空的 → 明说「没有别人的结论」，不说的话模型以为中继生效了", () => {
		const p = relayPlan({ task: "继续", board: "b1", entries: [], ownSlot: "worker#1", expectedSlots: [] });
		expect(p.task).toBe("继续"); // 不拼任何东西
		expect(p.note).toContain("这块板是空的");
		expect(p.note).toContain("不要假设");
	});

	test("查不到自己的槽位 → 警告「板里可能有你自己写的」，别把自话当别人", () => {
		// 这是缺输入的镜像：不是没给输入，而是输入冒充了别人。
		const p = relayPlan({
			task: "继续",
			board: "b1",
			entries: [entry("worker#1", "我自己的结论")],
			ownSlot: undefined,
			expectedSlots: ["worker#1"],
		});
		expect(p.note).toContain("排不掉你自己写的那节");
	});

	test("正常中继 → 拼 digest，并告诉模型已经带上了", () => {
		const p = relayPlan({
			task: "接着做",
			board: "b1",
			entries: [entry("reviewer#1", "发现一个竞态"), entry("worker#1", "我自己的")],
			ownSlot: "worker#1",
			expectedSlots: ["worker#1", "reviewer#1"],
		});
		expect(p.task).toContain("接着做");
		expect(p.task).toContain("发现一个竞态");
		expect(p.task).not.toContain("我自己的"); // 排掉自己那节
		expect(p.note).toContain("已把其他成员的结论一并带给它");
	});

	test("该交没交的成员 → digest 里点名，不让模型替它编", () => {
		const p = relayPlan({
			task: "接着做",
			board: "b1",
			entries: [entry("worker#1", "我自己的")],
			ownSlot: "worker#1",
			expectedSlots: ["worker#1", "planner#2"],
		});
		// 只剩 missingNote，也**不能**返回空串 —— 空串会让调用方当成「板空」
		expect(p.task + p.note).toContain("planner#2");
	});
});
