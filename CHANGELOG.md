# Changelog

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- **界面语言可切：默认中文，可选繁體 / English**（`PI_SUBAGENT_LANG`，2026-12-12）：宿主 pi 的 UI 是英文，而状态栏、结果摘要、桌面通知原本硬编码中文，外部用户装上去是中英混排。改法刻意**不做 i18n**：不引库、不做资源文件、不做 locale 探测、不做复数/日期规则 —— 只加一个 `lang.ts`（29 行，`t(简体, 繁體, english)` + `lang()`），取值只认 `zh` / `zh-Hant` / `en` 三个字面量，其余（`zh-CN` / `zh_TW` / `en-US` / 大写）一律落回 `zh`。
  - **语言读在调用点**（`t()` 函数体内），不是模块级 `const` —— 现有 11 个 `PI_SUBAGENT_*` 里只有 `MAX_DEPTH` / `MAX_CHILDREN` 那批「进程级不变量」才在模块级读，显示语言是偏好；同 `overflowLimit()` 的先例。副作用是改 env 不用重启进程，测试可在同一进程内切语言。
  - **范围只有「屏幕上看得到」那层**：footer 计数（`index.ts`）+ 状态焦点 / 结束行 / 派活头 / 折叠行（`render.ts`）+ 通知标题与批次汇总（`notify.ts`），共 25 处。`subagent_status` 明细块、诊断类（`osascript` 不可用 / 通道未送达 / 机制错误）、`channel-sender` 跨端分支**不翻** —— 后两类的用户本来就没有 `channel-sender.mjs`，翻了是纯自用成本。模型侧工具描述与错误消息（约 200 条）也不在本次范围。
  - **子进程不显式继承**：`childEnv` 已经 `...base` 全量展开，多写一行等于声称子进程行为依赖它 —— 而它只在父进程的 TUI 里渲染。
  - **三语措辞按三方独立评审（翻译 / 英文母语 / 术语一致性）改过一轮**：繁體「並發」→「並行」（繁中「並發」是并发症）、简体「用时」对齐「耗时」；英文 `pushed back` → `arrives later`（英文里 push back 是「反驳」）、`timeout` → `timed out`、`2 parallel` → `2 in parallel`、`{n} failed` → `{n} not done`（该数是 `isFailedResult` 的结果，含 timeout/aborted，与中文「未完成」外延一致）、`done in {n} turns` → `done after {n} turn(s)`（原来 1 轮会印 `1 turns`）。术语统一：在跑一律「运行中 / 執行中 / running」，续跑成功一律「续跑 / 續跑 / recovered」。中文排版：全角括号、数字与量词之间留空格。
  - 断言：`tests/render.test.ts` 三条 + `tests/notify.test.ts` 两条，全部测**性质**（有没有汉字、非法值是否落回简体、EN 会不会把 footer 撑爆），不断言「期望英文串是什么」——后者是把新文案抄进测试，同义反复。默认中文路径下 197 处既有中文断言**零改动**，全部继续绿。

- **派活的渠道与运行面留痕**（观察期判据可观测性，2026-12-11）：`docs/待办.md` 的观察期有三条判据「不可查」—— 不是没做到，是字段从没落盘。动手前三角色评估（planner / architect-reviewer / verifier）定方向，动手后三角色对抗复检（reviewer / gstack-investigator / doc-auditor）改掉了四个真问题，落成零 schema 改动的两处 feed：
  - `dispatch.context`（`index.ts` 的 `run.start` 落点旁）：`origin=<渠道> mode=<tui|rpc|json|print>`。**记 `mode` 不记 `hasUI`** —— pi 的 `ExtensionContext` 里 `hasUI` 在 TUI 与 RPC 都是 `true`，语音端恰恰落 `true`，和「有没有人看着」正相反；`mode` 信息严格更多，一个字段同时答「语音端派过活吗」与「无 UI 场景跑过吗」。值来自模块级 `currentDispatchContext`，照 `currentParentSessionId` 的先例在三处 `execute` 入口设一次、`runSingleAgentOnce` 读一次存常量（不新增传参链，也不现读 ctx —— `/new` 之后会变）。
  - `notify.attempt`（`notify.ts` 的 `pushSummary` spool 分支）：`channel=… from=… ok=… chars=… runs=…`，带 `runId`。之前**只有失败记** `notify-channel`，成功是静默路径 —— 而「播报有没有发出去」正是判据问的，且成功是常态。
  **`depth` 必须与 `mode` 一起读**（复检抓到的 A 级问题）：子 agent 一律 `--mode json -p` 启动（`agents.ts` 的 `buildChildArgs`），所以 depth≥2 的派活天然是 `mode=json` —— 单看 `mode` 会把「子 agent 派孙 agent」误判成「无 UI 一次性调用」，判据拿到相反结论。`depth=0 且 mode∈{json,print}` 才是真无 UI。
  **复检改掉的另外三处**：①`ctx?.mode ?? "tui"` 的兜底是死代码（`ctx` 不可能 undefined，同函数里 `ctx.cwd` 都没用 `?.`），而且兜底值 `tui` 恰好是判据要否定的那一档 —— 改成 `ctx.mode`；②渠道与运行面从模块级变量搬进 `DispatchDefaults`（模块变量的死穴：后台批次 / 并行的后续成员几分钟后才进 `runSingleAgentOnce`，那会儿早被下一次 `execute` 覆盖；本仓 `DispatchDefaults` 的注释原文就写着「没有模块级全局变量的先例」）；③`notify.sent` 改名 `notify.attempt` 并带 `runId`（`ok=false` 时也叫 sent 语义不对，且没有关联字段就无法与 `run.stuck` join，判据承诺的查法物理上做不到）。
  **没动 `RunRecord`**：三个角色都指向同一条 —— `render.ts` / `result.ts` / `scripts/usage.ts` 里搜 `origin|hasUI|channel` 零命中，今天没有任何消费方；`mergeRunView` 的契约也只覆盖「节流会落后的那几个字段」，静态字段本就是 `{...onDisk}` 透传，加进去反而破坏那条注释。顺带记下两个失真点（未修，属既有行为）：`childEnv` 把 `PI_TASK_ORIGIN` 硬封 `terminal`（`agents.ts:1046`，所以 depth≥2 恒 terminal）、`subagent_continue` 用续跑方的 ctx 建 `dispatchDefaults`（`:5213`）。断言：`tests/wiring.test.ts` 三条；锚点 M259i / M259j。

### Changed

- **后台派活上限独立一档**（D5，2026-12-10）：`ChildSlots.acquire(kind)` 分前台/后台两个计数，后台最多 `MAX_CHILDREN - 1`（默认 3），总预算不变、永远给前台留一格。此前 parallel >1 默认后台，派 4 个后台任务就锁死整个会话最长 85 分钟，而五个 subagent 工具里没有 kill —— 主 agent 侧无出口。kind 在 acquire 那一刻定死，被抢占的前台批次**仍算前台**（不做跨池转移）。`subagent_status` 多印一项「后台 x/3」，后台额度满时的错误文案点明是哪一档（旧文案说「已达上限 4」会误导）。**后台永远不借溢出槽**（3 后台 + 1 前台时 `slotsUsed` 已到总数，借了就把保留位吃光）；**派活回执**改用 `backgroundSlotsNote` 分开说「后台额度」与「并发」——超额时明说会被拒，不再是「都会起来，不会失败」。工具描述与 README 同步写出这个限制。

### Fixed

- **stderr 被算成「有进展」**（2026-12-11）：`index.ts` 的 stderr 回调里写的是 `touch()`，它无条件刷 `currentResult.lastActivityAt`，而台账 `lastEventTs` 取的就是它 —— 三处判据都读那个值：`stuck.ts` 的 `idleMs`（判卡）、`armTimeout` 的续命、`releaseBoundMs` 的占位档。后果是 `toolCeilingMs`（专为「工具挂死」加的上限）被 stderr 单方面架空：一个吐着警告但永不返回的工具会被当成「一直在动」。而 `runs.ts` 对 `lastEventTs` 的注释本来就写着「stderr 不算：它只 append 进日志，不代表模型在出东西」—— 代码与自己的文档相反。改成 `syncRun()`：自带 `updatedAt: now`，台账新鲜度 / stale 降级 / 双写者闸全不受影响，只是不再伪造「进展」；`heardEvent` 也不再被 stderr 推进（那只服务于「启动中 / 思考中」的分辨）。
  **可达性（2026-12-11 修正）**：通道是通的，代理写进 fd 2 的字节确实到达父进程、落在 `.out.json` 的 `stderr` 里（91 条输出里 12 条非空，全部是探针实验产生的）。生产环境 79 条为空，是因为 pi 在工具执行期间本来就不写 stderr —— 唯一的常驻写入是子进程启动时那条 `Warning: No project session found ...`，它被 `stripSessionNoise` 过滤成空串，但**过滤后仍会走到回调**。所以 `touch()` 每次子进程启动都会刷一次 `lastActivityAt`：窗口短、量小，不是「持续架空」，但确实与「stderr 不算进展」的定调相反。断言 `tests/wiring.test.ts`（改回 `touch()` 就红）；锚点 M259h。
- **并行工具下 footer 把还在跑的工具印成「思考中」**（D3b，2026-12-11；原推迟，四角色复判改为修）：真实事件序是完成序 `start(A) start(B) end(B) end(A)`，`end` 清 `lastTool` 后 footer 与 `subagent_status` 详情行退回「思考中 N轮」，窗口 = 最慢工具的剩余时长，无上限。D3a 之后工具在跑时判卡被有意豁免，footer 的工具时长是「工具挂死」唯一的人眼信号，这个窗口正好把它删掉。新增 `inflightTools`（按 `toolCallId` 建键，同名并行按名字删会删错），**只给显示用**，经 `runningToolOf()` 取最早开始的那个，时长用它自己的起点；进台账与 `mergeRunView`，终态清空，老台账回落 `lastTool + lastEventTs`。`lastTool` / `lastEventTs` / `inflightCount` 语义不动（否掉的 D′ 方案要停推 `lastActivityAt`，会碰判卡、占位闸、续跑双写闸三处存活判据）。真机：sleep 5 + sleep 40 并行，sleep 5 结束后 footer 与详情行从 `bash 8s` 连续增长到 `bash 38s`。守卫、按 id 删、计数归零整清都在纯函数 `inflightOnStart` / `inflightOnEnd` 里，调用点只剩一行赋值。原因是事后审查实测：守卫放在调用点时，`if (false)` 这类变异全量 1000 pass 照样活。卡住分支同步改用它点名：详情行「卡在 X」、`run.stuck` feed、卡死通知 `stuckTool`。不改的话，B 挂住时这三处都不点名，通知还会推荐一定会被双写者闸拒掉的 `subagent_continue`。shutdown 和 stale 降级两条终态路径也补上了清空。另加读取白名单断言：判据代码一个字都不许读它。`tests/inflight.test.ts`（含事件回放）、status / runview 新用例；锚点改写 M194 / M247 / M258v，新增 M258q–z、M259a–g（共 17 条）；mutation 268/268。
- **`subagent_list({ category })` 把 `"all"` 当不存在的类目**（2026-12-10 真机：saucevoice 会话想拿全部角色名，传了 `category:"all"` —— 同族 `subagent_status` 就有 `all:true`，参数迁移很自然 —— 拿回「没有匹配的团队。」，于是放弃工具退回 `ls agents/` 看目录）。三处一起修：① `"all"`/空串/大小写变体 = 不筛（`"all"` 列为保留词，团队真把 category 写成它也永不列为合法值）；② 工具描述写出**合法类目值**（取自启动时已有的 `bootIndex`，不再二次扫盘；之前描述里一个值都不给，模型只能编）；③ 类目猜错时回可用值清单而不是静默空串，且 `team` 与 `category` 同给时按 team 归因（原来会自相矛盾地说「没有 design，可用值含 design」）。按类目筛也走摘要行、带全部角色名（原先只给「N 人」的头，等于让模型再猜一轮）。`tests/sublist.test.ts` 5 条，三处分别变异均被杀。
- **并行工具下的忙闲判据**（D3a，2026-12-10）：并行事件序 `start(A) start(B) end(A) end(B)` 导致 `end(A)` 清空 `lastTool` 而 B 还在跑，三个后果 —— 误判卡死 / 超时 `busy` 判错（少续命一轮）/ 写范围占位从 `ORPHAN_MAX_AGE_MS`（490 分钟）缩到 `IDLE_RELEASE_MS`（10 分钟）（B 还在写文件时放行，静默撞车）。新增 `inflightCount` + `toolBusyNow`；三个判据点（`stuck.ts` 的 `toolBusy`、`index.ts` 的 `busy`、`releaseBoundMs`）与状态降级、`mergeRunView` 全部改用它，老台账回落 `lastTool`。**`lastTool` 语义没动**（footer 仍显示「正在跑什么」，不碰 `render.ts` 的时间不变量）。
- **冷启动卡死门控**（D4，2026-12-10）：`hasProgress` 只认 `turns`/`toolCalls`，首轮流式过但一轮没完成、也没调工具的 run 永不判卡死。新增 `sawStream`（只在 `message_update` 置位，**不用 `heardEvent`** —— 它 `message_start` 就置位，非流式网关会把长推理误报成卡死）。实测 29 条 `run.stuck` 全部有进展，这条路径此前从没触发过。
- **子进程驻留量上限**（`docs/未修缺陷修复方案.md` 的 D1/D2/D6/D7，2026-12-10）：
  - `stderr` 内存无上限 → `appendCapped` + `STDERR_CAP=4000`（与落盘 `slice(-4000)` 同值，不留死容量）
  - `messages` 内存无上限 → `pushMessageCapped` + `MESSAGES_CAP=200`（纯尾部；`.out.json` 本来就不存 messages，不丢盘上证据）
  - `stderr` 缺 `StringDecoder`（中文报错落在 64KB pipe 边界被切成 U+FFFD）→ 补上，与 stdout 同款
  - `stdout` 行缓冲无上限 → `appendLineCapped` + `STDOUT_LINE_CAP=8MB`，超限丢弃并记一条 `stdout-parse`（**先处理同块的完整行再判溢出**，否则超长半行之前的 `message_end` 会被连带丢掉）
  - 顺带：启动失败诊断改用独立的 `appendHead`（stderr 只保尾会让第一行真因丢失）
  验收：`bun test` 982 pass / 0 fail（新增 `tests/buffer.test.ts` 17 条）；
  `mutation-check` 250/250（新增 M258a-p）；`typecheck-gate` 0 错；`check-docs` 一致。
- **派齐哨兵不再把排队成员报成「从未启动」**：后台 parallel 也走并发池（默认 2、上限 4），
  派 8 个时后 6 个在 60 秒那刻还没 spawn —— 原文的 `neverStartedSessionIds` 只看台账有没有，
  于是把正常排队的 6 个全报成「60 秒内从未启动」，与回执「排队不会失败」自相矛盾。
  新增纯函数 `parityMissing(planned, pending, ledger, concurrency)`：并发池按序启动
  （已完成 D 个 → 最多拉起 D+C 个），只报「该起来却没起来」的；哨兵改调它。
  5 条新测试（红→绿）+ 2 个变异锚点 M252a/M252b 钉住。
- **软链 `.learnings` 仓的沉淀提醒补回**：2026-12-08 用 `[ ! -L .learnings ]` 修掉
  「每次提交都被误拦」时把提醒一起跳过了。现在真目录走原判据（可拦），软链看目标仓
  有没有未提交的 `.learnings` 改动 —— 有就提醒去那边提交，**不拦本仓提交**。

### 补记（0.2.0 已合入但 CHANGELOG 漏写）

- **kill 靶子不筛 `preemptedBatches`**：`killPreemptedBatches` 用 `readRuns()` 读盘 +
  `killTargets(onDisk, livePids)`，台账里**任意 running 的 run**都在靶子里 —— 后台批次
  从没被抢占过也必须能杀。此前只记了「按 pid 精准定位」，漏了这条语义。
- **appendEntry 卡死告警可见**（`req-3352`，`/entrycheck` 真机验）：界面出现
  「⚠ 子任务卡住：…」+ sessionId 行；session JSONL 里是 `type=custom` / 无 `content`，
  **不进模型上下文**。此前只在「卡死告警走两条通道」里泛述，没记这个验收结论。

## [0.2.0] — 2026-12-08

### Changed（默认行为变化）

- **multi-task parallel 默认后台**：交互会话里派 2 个以上任务立即返回 session ID，结果完成时自动推回；single 与非交互（`pi -p` / 桥）保持同步。工具描述与回执文案同步更新，不再邀请轮询。
- **默认关闭溢出槽**：`PI_SUBAGENT_OVERFLOW` 默认 `0`，单层并发上限 4（原来 8）。需要更多人显式设 `4` opt-in。
- **kill 按台账 pid 精准定位**：pid/pgid 在 spawn 那一刻写进台账（Ctrl-C 打断也不丢），后台批次也能杀。杀前用 `ps -o pgid=` 校验 pid 没被系统复用（复用则跳过并报出 sessionId，绝不误杀无关进程）。`/kill-subagents` 把「杀了几个 / 没杀成哪些」回投给模型，不再只发 UI 通知。

### Added

- **每个脚本都认 `--help`**：此前全仓 10 个脚本只有 `verify-gates` 认，其余把 `--help` 当普通参数**直接干活** —— `teams-doc --help` 会重写文档、`build-dist --help` 会建目录、`mutation-check --help` 会开跑几分钟的全量变异。`check-docs` 加了判据防回退。
- **重复派出提示**：同批里同一角色出现多次会在回执最前面报警（带槽位号）；历史同类任务的重复提示从「≥2 次」改为「第 2 次就提示」。
- **卡死告警走两条通道**：`appendEntry` 写进对话流（持久、可见、**不进模型上下文**，靠新注册的 `registerEntryRenderer` 渲染）+ `sendMessage(deliverAs: followUp)` 送模型上下文。不再用 steer（parallel 整批阻塞期内 drain 不到，且不写 `_steeringMessages`，连抢占都不触发）。代价是主 agent 连续干活时模型侧那条会排到本轮结束 —— 这是被接受的取舍，不是被推翻。
- **角色名防错层**：派错角色名（60–70% 的失败率来自 `oracle` / `architect` / `tester` 这类）现在有三道保护 —— 预检给「把 agent 改成 X」的可抄改法（唯一高置信候选时才给，不硬凑）、`subagent_list` 摘要直接列出每个团队的全部角色名、工具描述点名常见错名。single 与 batch 两条路径共用同一判据。
- **排队 ≠ 在跑**：并发池还没领到的成员画 `·` + 「排队」标记，标题分开报 `N running, M 排队`，正文说「排队中」而不是 `(running...)`。此前一律画 `⏳`，4 个任务看起来全在跑 —— 这是「只派了 1 个 / 漏派了」误判的来源。

### Fixed

- **README 的升级说明**：`pi update` 升的是 pi 不是包；装了带版本号的 spec 会被钉死，永远不更新；`0.x` 期间允许 breaking 变化。
- **footer 卡住不刷新（P4，三层叠在一起）**：①轮询到点就停 → `keepWatchingRuns` 还有 run 在跑就续命；②`watchStatusForAWhile` **只在终态调用**，run 期间从没启动过轮询 → 改为 spawn 后就开；③`tool_execution_start`/`end` 不 force 写盘 —— 而工具执行期间子进程一个事件都不发（`sleep 12` = 12 秒零输出），`syncRun` 的 2 秒节流让 `lastTool` 永远写不进 `liveRuns` → 起止各 `touch(true)`。症状：footer 全程只显示「思考中」，`bash 12s` 那段永远出不来。
- **footer 说卡、告警不响**：状态栏原来优先读台账（`syncRun` 节流写，`lastTool` 落后），而告警读内存 —— 内存里工具在跑（不判卡，正确），台账里已清空（算出卡，误报）。`mergeRunView` 合成一条：status 取盘上（别的进程续跑会改），`lastTool`/`lastEventTs` 取内存。假警报比不显示更坏 —— 会让人以为告警机制坏了。
- **发布门的判据此前会静默退化**：`check-public.ts` 的私货判据条数由 `git ls-files agents/` 决定 —— 正则要求尾斜杠会漏掉软链团队、字符类 `[^/]` 跨行捕获、命令失败被吞成空集，三者都让判据条数变小而输出仍是 ✓。同时补上 5 类此前漏网的泄露形态（型号编码、10 位序列号、无尾斜杠的用户目录、短的台账 id、`10.x` 网段）。

## [0.1.2] — 2026-11-27

### Added

- **平台声明**：README 明确只支持 macOS / Linux。Windows 未验证 —— 兜底派活路径在那边会找不到 `pi.cmd`，跑活记录文件的 `chmod` 权限位也不生效。
- **`requires: vision` 能力声明**：角色 md 可以声明「我要读图」。派活时按目标模型的 `input` 判定 —— 声明了但模型不收图时，返回文本里有一条 `model-no-vision` 警告（派活照跑，pi 会把图换成占位文字，子 agent 看得到）。取值只认 `vision`，拼错报 `requires-invalid` 并忽略（第三方 md 可能用 `requires:` 表示别的含义）。出厂两个团队的 13 个角色都不需要它：`gstack-designer` 判的是代码与规范，不是截图。
- **`PI_CHANNEL_SENDER` 环境变量**：跨端播报的集成点改为外部传入 —— 指向一个导出 `sendToChannel` 的 ESM 模块。默认位置在 pi 自己的配置域内；找不到模块就静默降级成「只发系统通知」，派活不受影响。

### Fixed（脱敏第一遍遗漏的本机痕迹）

上一版只按「已知关键词」清，漏掉了已卸载扩展的残留名与真实运行 id。这版改成从产物里提词反向判定：

- **跨端播报不再写死私有目录**：旧写法在别人机器上指向不存在的路径，`try/catch` 静默吞掉，功能空转且无提示。现在由 `PI_CHANNEL_SENDER` 指定，默认落在 pi 配置域内。
- 团队技能文档里的桥脚本路径改为中性描述。
- **真实运行 id 换成占位符**：README、源码注释、两处测试数据、本文件历史记录，共 5 处。
- **已卸载扩展的残留名称**换成中性描述，5 处。
- 一个团队角色文档里的真实用户主目录路径换成占位符。
- 测试数据里的真实用户名换成通用占位，2 处。
- **`requires` 的解释器在发布门与运行时共用一份**：行内注释、引号包着的键名、CRLF 行尾三种写法
  此前会把合法角色文件判成「不认识的能力」，`prepublishOnly` 直接红；反向还能放过非法值。

### Fixed（脱敏第三遍：随包发布的技能文档）

前两遍按「记得的私有词」扫 npm 包，漏了随 `skills/` 一起发布的文档正文。这遍改成从产物里提词反向判定：

- 技能文档里 7 处私有 app 的源码文件名与构建产物名，换成中性指代（`<YourApp>` / 「主 app 的 spawn 处」）。机制说明保留 —— 讲的是「进程级 `setenv` 为什么污染所有子进程」，去掉的只是「那是谁的哪个文件」。
- 测试里拿真实业务团队名当夹具的 7 处，换成虚构团队名；真实模型 id 与 Homebrew 路径换成通用值。
- 本文件历史记录里的业务团队名 6 处换成泛化描述；发布门报错文案里的团队数量去掉。
- README 三处指向 `docs/` 的链接删除 —— `docs/` 不在包里，对读包的人是死链。

### Added（公开前泄露扫描闸）

- **`scripts/check-public.ts`**：两个门一起过。公开仓门扫「仓库公开后任何人能读到的文件」（`git ls-files` 减去不公开的目录，97 个），发布门扫 `dist/` 产物（`npm publish` 真正传上去的，68 个）。两个集合不是包含关系 —— 前者多 `tests/` 与本文件，后者多派生的 `dist/package.json`，所以各扫一遍。判据 4 条固定（真实用户目录 / 台账 run id / 内网 IP / 机器序列号）加私货团队名若干；后者从本机私货索引读，**不写进脚本** —— 它随包发布，写名单等于把业务地图塞进包里。不查私有工具链名：那份名单无法枚举，靠人审。
- **`release` 链里 `build:dist` 排在 `check-public` 之前**：扫产物的闸必须跟在产出它的命令后面，否则扫的是上一版旧产物。
- **`check-agents` 加一条 `files` 白名单断言**：写裸 `skills` 目录就报错，并把它改成精确路径 —— 否则往 `skills/` 里加第二个技能的那天，它会自动进包而没人拦。

## [0.1.1] — 2026-11-27

### Changed（脱敏：把本机 provider 名换成通用示例）

- 本机 provider 名 → 通用示例 `provider` / `provider-hr`，共 31 处：源码注释（`result.ts` / `agents.ts` / `index.ts`）、`subagent` 工具 `model` 参数的 description 示例、`README.md` 的 `modelBaseline` 配置示例、`CHANGELOG` 历史记录、`tests/` 的测试数据。**零逻辑变更** —— `stripDynamicProvider` 判的是 `provider.endsWith("-hr")`，代码里从来没有出现过具体 provider 名。
- 动因：0.1.0 上线后复查发现「工具参数说明 + README 配置示例」里写死了本机路由组 id，属于本机配置痕迹（无凭据、无域名）。801 条测试与 typecheck-gate 结果与 0.1.0 完全一致。

## [0.1.0] — 2026-11-27

### Published（首发上线）

- **`pi-guild@0.1.0` 已上 npm**，`latest` 指向它，67 个文件 / 376 kB / shasum `8a86e5f0…`。一条命令发布：`bun run release`（typecheck-gate → 801 测试 → check-agents → check-docs → build:dist → `npm publish ./dist --ignore-scripts`）。
- **发布物与源码分离**：本仓同时是本机运行时（25 个团队）与发布源（2 个团队）。`scripts/build-dist.ts` 按 `package.json` 的 `files` 白名单生成 `dist/`，产物里多一个团队目录就 exit 1；本机源码一个字节不动。`dist/package.json` 派生时去掉 `files` 与开发脚本，只留一条会 `exit 1` 的 `prepublishOnly` —— 绕开 `release` 直接发 dist 会被拦。
- **npm 侧两个坑**：① `npm publish` 返回 `+ pkg@ver` 之后还要等约 3 分钟 tarball 才可下载，期间 registry 只有 `0.0.0-stage` 占位包，而 `npm stage list` 为空、`npm stage publish` 报 409 —— 这四条全是假信号，判成功只认 `dist-tags.latest` 指向目标版本且 tarball 返回 200；② tarball 未就绪时 `npm i` 会命中本地缓存并装出完整包，验证「别人能不能装」必须 `--cache` 指到干净目录。
- **未做**：`repository` 字段留空（GitHub 仓库尚未建）；`0.0.0-stage` 占位版本未清（无害）。`1.0.0` 条件未满足（工具参数连续两个 minor 没变）。

### Fixed（发布闸：`bun test` 作用域扫进了团队自带技能）

- **现场（2026-11-27）**：`prepublishOnly` 与 `mutation:gate` 的基线都跑裸 `bun test`（仓库根），而 `agents/<team>/skills/<skill>/scripts/*.test.mjs` 是某个团队自带技能的测试（playwright 真实截图，单条 2–5 秒、5 秒超时）。这些用例在负载下 flake：同一工作区连跑两次，第一次 9 红 4 error，第二次 25 条全 pass —— 发布闸随机变红，且红的原因不在本包代码里。
- **第二层代价**：即使基线偶然全绿，每条变异也要多跑 25 条外部测试（约 30 秒），197 条变异多花约 1.6 小时，还会把「测试自己 flake」误记成「变异被杀死」。
- **修法三处**：`package.json` 的 `test` 限定 `bun test tests/`；`scripts/mutation-check.ts` 的 `Bun.spawn(["bun","test"])` 同步加 `tests/` 参数；`tests/wiring.test.ts` 那条源文断言改为钉住 `"tests/"` 参数，防止改回去。
- **实测**：`bun run test` 801 条 / 3.9 秒（原全仓 815 条 / 33.7 秒）；`mutation:gate` **197/197 被杀死、exit 0**（约 13 分钟）。
- **顺带补发布元数据**：`engines.bun >= 1.1`、keyword `pi-extension`（npm 搜索「pi extension」时能命中）。`repository` 留空 —— GitHub 仓库还没建，建好后填。

### Fixed（角色名：裸名与 team/role 两种写法都可用）

- **现场（2026-11-14）**：模型看到 `acp_delegate` 的裸角色名（`reviewer` / `researcher` / `worker` / `planner` / `oracle`），直呼 `subagent({ agent: "reviewer" })` 得到 `Unknown agent`。`resolveAgent` 其实**本来就接受裸名**（可见池里唯一时），但三条反馈全把名字渲染成 `team/role` —— 工具 schema 只写 `"Name of the agent to invoke"`，候选列表也是清一色 `team/role` —— 读的人自然得出「只能这么写」。
- **schema 写明两种写法**（`index.ts`）：`agent` / `tasks[].agent` / `chain[].agent` 三处描述改为 `a bare role name (e.g. "reviewer") when it is unique across teams, or "team/role" when several teams share that role`。
- **候选列表写成「能直接抄的形态」**（`availableNames`）：可见池里唯一的角色给裸名，重名的才带 `team/role`（裸名会被判 ambiguous，点名一个用不了的写法比不点名更坏）。指定 `team` 时全给裸名 —— team 已经消歧义。
- **排序与分档仍按完整 `team/role`**：显示层去前缀后，`key.startsWith(want)` 那一档（模型把 team 名当角色名写）会静默失效。行拆成 `{key, label}`，判据用 `key`、输出用 `label`。
- **测试**：`tests/agents.test.ts` 新增三条（唯一名渲染裸名 / 重名渲染 `team/role` / 指定 team 全裸名），并把 10 处候选断言从 `team/role` 形态改为角色名形态（其中行 84–85 合并为一条精确断言）；`tests/precheck.test.ts` 的 team 内候选断言同步。**新增变异 M209（候选名全部渲染裸名）/ M210（重名计数退化恒 1），均被杀死**；M176 锚点随排序重构更新，重跑仍被杀死。`tests/wiring.test.ts` 新增一条源文守卫：三处 `agent` 参数描述都得含 `a bare role name (e.g. "reviewer")` 与 `"team/role" when several teams share that role`、且旧文案计数为 0 —— 复检实测：把三段描述整段回退成 `"Name of the agent to invoke"` 时 800 条测试全绿。
- **真机**（新进程，终端 origin）：`subagent({agent:"reviewer",team:"pi-dev-team"})` 派出并读回 `function availableNames(agents: AgentConfig[], wanted: string, team?: string): string`；`subagent({agent:"qa"})`（该名两个团队都有）报 `Agent "qa" is ambiguous ("design-team/qa", "media-team/qa"). Pass team to disambiguate.` —— 即「裸名能用」与「重名被拒且给出可粘贴的候选」两条都在真派活里成立。
- **已知取舍**：若将来另一个团队也加一个同名角色，`agent: "reviewer"` 会从「能派」变成「ambiguous 直接拒」；这是有意的 fail-closed（静默挑一个比拒绝更坏），候选里会直接给出带 team 的写法。
- **⚠️ 生效时机**：改的是 `extensions/*.ts`，**必须开新会话**，`/reload` 不会重新 import。

### Fixed（渠道闸：被隐藏的团队不再被读成「索引缺失」）

- **现场（2026-11-14，语音端）**：语音端派 `reviewer` 报 `Unknown agent: "reviewer". Available: …`，模型据此得出「`pi-dev-team` / `gstack` 不在索引里，目录丢了」。两个团队目录与角色 md 都在，真因是 `agents/index.json` 里它们的 `channels` 只有 `terminal`，被 `PI_TASK_ORIGIN=voice` 整团滤掉了 —— 而过滤是静默的。
- **两个团队开给语音端**（`agents/index.json`）：`pi-dev-team`、`gstack` 的 `channels` 各加 `voice`。这一步是产品选择，不是机制修复。
- **过滤不再静默**：`discoverAgents` 返回新增 `hiddenByOrigin`（被本渠道滤掉的角色）；`filterByOrigin` 的 visible / hidden 严格互补，`ignoreOrigin`（续跑）下恒空。
- **报错说清是哪一种**：`unknownAgentReasons` 新增第 4 参 `hidden`；指定 `team` 且整团被隐藏时**先**报「team 存在、本渠道不可见」（否则 `availableNames` 会吐出「该团队没有任何角色（检查 team 名对不对）」，与后半句自相矛盾）；名字命中隐藏池时点名 `team/name`。single 路径由纯函数 `hiddenAgentNote` 生成英文补充说明（含同名跨团与「整团隐藏 + 角色名拼错」两种形态）。
- **`subagent_list` 报隐藏团队**：尾部注记由纯函数 `hiddenTeamsNote` 生成（按团分组计数，顶层角色单列）；指定一个隐藏 / 不存在的 `team` 时不再返回空字符串。
- **归一化只有一处**：诊断路径原先自己拼 `(process.env.PI_TASK_ORIGIN || "terminal").trim()`，现统一走 `currentOrigin()`。
- **测试**：`tests/agents.test.ts` 新增 hiddenByOrigin 上报 / ignoreOrigin 为空 / 预检两条文案 / `hiddenAgentNote` 四条 / `hiddenTeamsNote` 一条；`tests/wiring.test.ts` 钉住 `hiddenByOrigin` 接线与 `hiddenAgentNote` 调用点。**新增变异 M203（hiddenByOrigin 恒空）/ M204（预检不查隐藏池）/ M205（运行时漏接线）/ M206（预检不先判整团隐藏）/ M207（single 不报整团隐藏）/ M208（list 不报隐藏团队），均被杀死。**
- **⚠️ 生效时机**：`agents/index.json` 是数据，下一次派活即生效；`extensions/*.ts` **必须开新会话**（或重启语音端），`/reload` 不会重新 import。

### Fixed（机制日志：噪音降下来，空指向补上）

- **现场（2026-11-13，`_errors.log` 235 行 / 13 天）**：59%（98 行）是 `prune-run` 的「删除 N 个，失败 0 个」—— 成功的清理被当成错误记；而台账失败时写的那句「见 `subagent-runs/_errors.log`」**从未有过对应记录**（`finally` 拿不到异常对象），7 条内部失败无迹可查。
- **`prune-run` 只在真的删不掉时落盘**（`runs.ts`）：成功清理不是错误。原来的 message 内嵌 `removed/failed` 计数，而折叠 key 是 `stage\0message` —— 计数一变就不命中，等于完全没折叠，噪音必然累积。`removed` 仍进 `detail` 供对账；「清理真的在跑」由测试断言钉住（`tests/observability.test.ts` 的白名单用例）。
- **`internal` 补上真来源**（`index.ts`）：`runSingleAgentOnce` 加 `catch`，异常仍原样 `throw`（调用方行为不变），落盘前由纯函数 `shouldLogInternalError(finalized, err)` 判两个豁免 —— 终态三处已写完（之后炸的是 `emitUpdate` / `watchStatusForAWhile` 这类外部回调）不记，`isStaleCtxError`（`/reload` 后的契约内收尾）不记。parallel 路径上它与 `concurrency.ts` 的 `mapWithConcurrencyLimit` 各记一条，**故意保留**：这边带原始栈与 `sessionId`，那边带 batch 槽位。
- **`internal` 登记进 `DISK_ONLY_STAGES`**：这条路不产生结果对象，而 `takeMechanismErrors` 只在拿到 result 后调 —— 进 `SURFACED_STAGES` 就是「surface 但无人领取」，长住 50 条环形缓冲，溢出时把真信号挤成 `droppedCount`。
- **stale ctx 的「见日志」也补掉了**：`/reload` / `/new` 后的契约内收尾故意不落盘，但 `finally` 的 `!finalized` 补写分支仍硬编码着「见 subagent-runs/_errors.log」—— 又一个空指针。现在那条异常在 catch 里记下 `unloggedCause`，三处文案（台账 / `.out.json` / feed）都改成分叉：落盘了才说见日志，没落盘就写「会话收尾 stale ctx，未记日志」。`task` 也补进 `internal` 的落盘上下文（同族的 `spawn` / `stuck-watch` 都带）。
- **测试**：`tests/observability.test.ts` 新增「清理成功一行都不写 / 删不掉才写（非空目录造 EPERM）/ `internal` 在 DISK_ONLY 不在 SURFACED」；`tests/precheck.test.ts` 新增 `shouldLogInternalError` 四条（含 throw 字符串）；`tests/wiring.test.ts` 新增**接线守卫**（`logMechanismError("internal"` 调用点、`unloggedCause` 分叉）—— 第一轮复检实测：把 catch 里那两行整段删掉，785 条测试全绿。**新增变异 M197（prune 退回成功也记）/ M198（删掉 finalized 守卫）/ M199（`internal` 掉出 DISK_ONLY）/ M200（删掉 catch 里的落盘调用）/ M201（finally 文案硬编码回见日志）/ M202（stale ctx 的赋值行删掉），均被杀死。**
- **⚠️ 生效时机**：改的是 `extensions/*.ts`，**必须开新会话**，`/reload` 不会重新 import。

### Fixed（卡死检测：一个永不返回的工具不再算「正在跑」）

- **现场（2026-11-12 真机）**：子 agent 里一条 `python3 tests/mutation_check.py --help | head -20` 跑了 **80+ 分钟**（那个脚本没有 argparse，`--help` 被当未知参数忽略，直接整跑 180 条变异）。期间：footer 一直是 `🟢 verifier bash 18轮` 绿点，`stuck` 告警一次没响，台账要等到 85+ 分钟才知道该收。
- **根因**：`lastTool` 在 `tool_execution_start` 设、`tool_execution_end` 才清，所以它只证明「最后一个事件是工具开始」。而 `isStuckNow` 遇到 `lastTool` 非空就直接返回 not-stuck —— 卡在 `poll()` 的 python、等 stdin 的脚本、被 SIGSTOP 的子进程，全部被当成「长构建，别误报」。
- **判据加上限**：`isStuckNow` 新增 `toolCeilingMs`（= 台账的 `timeoutMs`，老台账缺它则退回旧行为）—— 一个工具花光整轮声明预算就不再算「在跑」。工具已跑时长直接用 `now - lastEventTs`，因为 `lastEventTs` 本来就在 tool start 刷新，**不新增台账字段**。`stuckInfo`（读盘）与 `watchStuck`（实时）两处同源。
- **时长印出来**：footer 焦点从 `bash 18轮` 改成 `bash 80m`（挂住的工具与正常长构建在轮次上完全一样，时长是唯一一眼可辨的信号）；`subagent_status` 行改成 `bash 7m · 7轮/12工具`，卡住时 `idle 7m · 卡在 bash · 7轮/12工具`。无工具时仍是`思考中 7轮`。
- **「有工具在跑」抽成唯一判据 `toolInProgress`**（`result.ts`）：卡死检测（`isStuckNow`）与**超时续命（`decideTimeoutAction` 的 `busy`）共用同一个上限**。原来续命那边是 `Boolean(lastTool)` —— 工具挂死时一边报「卡住」一边继续续命、一直续到孤儿上限，正是 `result.ts` 明文禁止的矛盾。现在一个工具花光整轮声明预算：报卡 + 不再续命，宽限后收尾（默认约 25 分钟），不再拖到 85 分钟。
- **告警的行动指引按形态分叉**：工具还挂着时 `subagent_continue` 与重派会被双写者闸拒（`releaseBoundMs` 见 `lastTool` 非空就保护到孤儿上限）—— 原来那句「要接着用它就 continue」在这批新检出的**唯一**可达形态下是必被拒的假出口，现在改成「等它超时收尾再续」。工具已不在跑（模型卡住）那条路保持 continue。
- **告警点名挂着的工具**：新增 `StuckNotice.stuckTool`（`currentResult.lastTool`），文案从「最后一个工具 X」改成「卡在 X 里」—— `lastToolDone` 是最后**跑完**的，卡死时指向的是上一件事。feed 的 `run.stuck` 摘要同步带上它。
- **测试**：`tests/stuck.test.ts` 新增「工具跑超声明预算 → 算卡住 / 预算内不算 / 老台账无 `timeoutMs` 退回旧行为」+ `watchStuck` 两条（超限回调 / 未超不回）+ 告警文案点名在跑的工具 + 告警不再推荐必被拒的 continue + 纯函数 `toolInProgress` 四条（含「撞顶那一刻卡死与续命不打架」）；`tests/status.test.ts` 的 `statusFocus` 与 `renderStatusBlock` 逐字断言补上时长与「卡在 bash」；`tests/wiring.test.ts` 钉住 `busy: toolInProgress(` 不退回 `Boolean(lastTool)`。**变异 M14 锚点随新代码更新，新增 M14b（上限退回永真）/ M194（footer 不印时长）/ M195（`toolInProgress` 去掉上限）/ M196（续命另算一份 busy）。**
- **⚠️ 生效时机**：改的是 `extensions/*.ts`，**必须开新会话**，`/reload` 不会重新 import。
- **已知限制**：单条工具超过 `timeoutMs` 会被判卡**且**不再续命 → 宽限 5 分钟后收尾（默认 25 分钟）。真需要 20 分钟以上的单条命令（大构建）请显式传更大的 `timeoutMs`。续命不再延长单工具上限（`timeoutMs×(1+extended)` 不行 —— 那会把撞顶那一秒的矛盾留着，而且挂死的东西也能靠续命洗白）。

### Fixed（后台回推：collect 交付过的不再推一遍）

- **根因（2026-11-10 真机，批 `<run-id>`，4 个成员里重复 3 次）**：`queueWake` 在**成员完成那一刻**就把正文和去重判定一起写死送进 `sendMessage(..., { deliverAs: "followUp" })`，而 `followUp` 要等父 agent 这一轮彻底停才投。台账 + 主会话转写的时间线：reviewer 14:55:55 完成入队 → 主 agent 在**同一个 run** 里 14:58:35 `subagent_collect` 拿到结论 → run 结束 14:59:14 followUp 才把同一份结论投进上下文。同一条推送里的「⚠ 这批还有 1 个在跑」也是 2.5 分钟前的旧账（那一刻 `subagent_status` 已报 `0 运行中 / 4 完成`）。报告给的两处怀疑（flush 不复查 / `finishedAt` 两源）都只是同一根因的分支：**判据的时间点在投递之前**。
- **推的时机挪到回合边界**：`parentRunActive`（`agent_start` 置 true、`agent_settled` 置 false —— **不用 `agent_end`**：run 结束到 settle 之间还有重试退避 / 自动压缩，那段窗口里推会把新一轮插进宿主正在做的收尾工作）为 true 时 debounce（400ms）只入队不推；真推在 `turn_end`（`outcome === "completed"` 且 `toolResults.length === 0`，即 agent 正要停、`followUp` 在下一个 run 开头被 drain）或 `agent_settled`（`!aborted`）。`aborted`（Esc）不推 —— 不能在用户按 Esc 之后自己把 agent 叫起来；以 `error` 收尾的 run 没有那个空 `toolResults` 的 `turn_end`，由 settle 兜底。`/new` 清缓冲与标志（残留 `parentRunActive = true` 会永久挡住推送）。**aborted 时还要停 debounce 定时器**：只 `return` 的话 400ms 后那个 timer 看到 `parentRunActive` 已被 settle 翻成 false，照样 `sendMessage` 把用户刚按 Esc 停掉的 agent 叫起来。
- **投递那一刻按盘上的键复查 `deliveredSessions`**：`wakeKey` 取 `.out.json` 里的 `finishedAt`（与 collect 同源），内存值只作兜底 —— 早退 / 崩溃兜底路径压根没走 P3 那行赋值，键会是 `id#0`。**入队即认领**（同一键不会在一条消息里出现两遍）；「推成功才算交付」做不了：pi 1.5.2 的 `sendMessage` 返回 `void`、投递失败走宿主的 `extension_error`（异步），扩展侧 catch 不到 —— 结论的保底是 `.out.json` + `subagent_collect`，`deliver.fail` 只在宿主将来改成同步抛时才会写。
- **pending 计数按批次求和**：一把缓冲里可能混着几个批次（一条消息并行派两次），原来只取「启动计时器的那个批次」会漏掉另一批的在跑人数；现在且是投递那一刻的现算值。
- **工具陷阱顺手补上**：`bun run mutation M188 M189 …` 原来用 `args.find(...)` 取编号，多传的**静默丢掉只跑第一个**——「多条变异都被杀死」这种结论就是靠一条命令取证写进 CHANGELOG 的，等于自己造了条假绿通道。现在多传直接报错退出（要逐个跑或跑全量）。
- **测试**：新增 `tests/wake.test.ts` 五条**行为**测试（debounce 窗口里被 collect 取走 → flush 不推 / 在跑时压住、边界才真推（带反向对照）/ 在跑时被取走 → 边界也不推 / `error`·`aborted` 的 run 不推）+ `tests/preempt.test.ts` 六条源码断言；`queueWake` 导出供行为测试。变异 **M188–M193 均被杀死**（M111 的锚点随缩进更新）。
- **⚠️ 生效时机**：改的是 `extensions/*.ts`，**必须开新会话**，`/reload` 不会重新 import。旧会话里仍走旧时序（还会重复推）。
- **已知限制**：`aborted`（Esc）留在缓冲里的条目要等到下一次 `turn_end` / settle 才推（故意 —— 不能借回推把被中止的 agent 叫醒）。结论仍在 `.out.json`，`subagent_collect` 随时可取。

### Fixed（后台派活的拒绝不再是假回执）

- **根因（2026-11-10 真机）**：`background: true` 的派活里 `runSubagentInvocation` 是**不 await** 的（`startBackgroundInvocation` 只挂了 `void task.catch(...)`）。它内部的入口拒绝（`task` 与 `taskFile` 同时传、空正文、读不到 `taskFile`）是 **`return` 一个 `isError: true` 的结果**，属于正常 resolve —— `.catch` 永不触发，结果被丢弃。主 agent 收到「已后台派出 N 个任务」的**成功回执**，而台账 / `_feed.jsonl` / `_errors.log` 三处一条不写，`subagent_status` 显示 0 运行中。四个后台任务就这样静默消失，事后只能靠回放会话才看得出「派出去了但被拒了」。
- **把 `taskFile` 展开抽成纯函数 `expandTaskFiles(params, cwd)`**（三模式全覆盖：`tasks[]` / `chain` / `chain[].tasks[]` / `agent`），在 **`execute` 入口、`startBackgroundInvocation` 之前**调一次；拒绝走 `noteGateReject(..., "task-file", ...)` 同时落 feed 与 errlog，返回 `isError: true`。`runSubagentInvocation` 内保留同一调用做幂等兜底（展开成功后清掉 `taskFile`，二次调用不误报互斥）。单模式分支只在 `tasks[]` / `chain` 都为空时才展开顶层 `agent` —— 否则「顶层多余 `agent` 配 `tasks[]`」这类旧代码一直容忍的写法会被拒成「single x：任务正文是空的」（复检实测抓住的回归，M167 钉住）。
- **同族的两处 `Canceled` 一并收口**：项目 agent 确认被拒后原来返回**不带 `isError`** 的结果 —— 模型当成「已派出」继续等结论；后台那处还落在 `backgroundBatches.set` 之后，批次登记永不释放（`subagent_status` 留一条幽灵 running）。现在两处都带 `isError: true`，确认逻辑整体挪到批次登记之前。前台并行超 `MAX_PARALLEL_TASKS` 的 return 也补了 `isError`（同一个上限原先两个口径）。
- **`startBackgroundInvocation` 自己的三处入口拒绝补上落痕**（无 UI / 模式不唯一 / 超 `MAX_PARALLEL_TASKS`）：它们同样一个成员都没派出去，原来只返回 `isError`，事后仍只能在会话回放里找。现在统一走 `noteGateReject`（stage `background-no-ui` / `background-mode` / `background-too-many`），与 `dispatch-precheck` / `task-file` 结构一致 —— 「拒绝必须留痕」这才是一条真口径，不是某一族的特例。
- **`countStatuses` 抽成一处**：`subagent_status` 里原来两份同形状的计数累加（status 空结果提示 / 头部统计），加第五种状态时漏改一处不会报错。
- **`startBackgroundInvocation` 自己的三处入口拒绝补上落痕**（无 UI / 模式不唯一 / 超 `MAX_PARALLEL_TASKS`）：它们同样一个成员都没派出去，原来只返回 `isError`，事后仍只能在会话回放里找。现在统一走 `noteGateReject`（stage `background-no-ui` / `background-mode` / `background-too-many`），与 `dispatch-precheck` / `task-file` 结构一致 —— 「拒绝必须留痕」这才是一条真口径，不是某一族的特例（M168 钉着）。
- **`countStatuses` 抽成一处**：`subagent_status` 里原来两份同形状的计数累加（status 空结果提示 / 头部统计），加第五种状态时漏改一处不会报错。
- **`subagent_status` 查 `status="running"` 时不再说「本会话没有任务记录」**：那是「过滤后为空」，不是「没派过」。现在报真实计数（`本范围有 2 条记录，但没有 status="running" 的（运行中 0 / 完成 2 …）`），去掉 `status` 可看全部 —— 这句话 2026-11-10 又一次把人引向「派了没落地」的错误结论。
- **登记闸补第三种写法**：`tests/logging.test.ts` 原来只扫 `logMechanismError("x"` 与 `stage: "x"`，`noteGateReject` 的**第三参**（透传 stage）结构性看不见 —— 新 stage 漏登记也全绿。现在加正则；`"task-file"` 同时补进 `DISK_ONLY_STAGES`（删掉登记实测能让闸变红）。
- **对外可见的文案变化**：`{agent: "x"}` 不传正文时，报错从 `Invalid parameters. Provide exactly one mode.` 变成 `single x：任务正文是空的。`；`{agent, task: "   "}` 从「照发空白正文」变成拒绝。方向更具体，但如果脚本里匹配旧文案要一并改。
- **测试**：`tests/taskfile.test.ts`（11 条：纯函数三模式/幂等/空正文/读不到文件 + `{agent}+tasks[]` 不被误拒 + execute 层「后台拒绝必须是 `isError`、不是『已后台派出』」+ feed/errlog 双落痕 + background 三处入口拒绝也落痕 + 确认框早于批次登记 + 两处 `Canceled` 都带 `isError`）；`tests/status-exec.test.ts` 一条改成断言真实计数；`tests/preempt.test.ts` 的窗口从 500 魔数改成 `guard → if (params.background)`。**变异 M165 / M166 / M167 / M168 均被杀死，全量 173/173、exit 0。**
- **⚠️ 生效时机**：改的是 `extensions/*.ts`，**必须开新会话**，`/reload` 不会重新 import。旧会话里派活走的仍是旧代码。

### Fixed（失败结果：原因与已做的工作都不再丢）

- **根因（2026-11-08 实测）**：子 agent 跑了 131 轮把活干完，最后一个 LLM 请求撞 300 秒 `httpIdleTimeoutMs` 硬上限 → `stopReason=error`。主 agent 最终只拿到一句 `Request timed out.` —— 131 轮读过什么、改到哪一步，一个字都没有。两处**独立**缺陷叠加：
  1. **`.out.json` 从来没有 `errorMessage` 字段**。transcript 里明明有 `errorMessage = 'Request timed out.'`（`durationMs=300025`），`writeStoredOutput` 没传。`subagent_collect` 与后台回投都优先读 `stored.output`，而它是 `getFinalOutput()` 捞到的**中间轮进度话**（`注册完成。现在跑夹具。`）—— 原因与进度**各丢一半**。
  2. **`getResultOutput` 的失败分支是短路**：`errorMessage || stderr || getFinalOutput()`。有原因就永远走不到 output，前台四条派活路径（chain 单步 / parallel 汇总 / 前台单发 / `subagent_continue`）全中招。
- **`StoredOutput` 加 `errorMessage?: string`**，落盘前过 `redactForDisk`。理由不是「现在有泄漏」，而是它是 `JSON.stringify(providerErrorBody)`（实测最长 1565 字、带整段网关响应），而上游一旦回显 key 就直接进盘 —— 同仓 `persistRun` 的 task、errlog 的 message 都过，这是第三条通道。
- **`getResultOutput` 改成「原因 + 进度」都拼**：`[shownReason, progress].filter(Boolean).join("\n\n")`。`status` 保持 `failed`（它确实没交结论，改判 `done` 会让 `notify.ts` 的 critical 档静默不再通知），TUI 图标/计数/播报全不动 —— `docs/索引.md` 那条「成败措辞跟 `isFailedResult` 一致」的不变量继续成立。
- **后台回投改成 `if (failed)` 无条件补原因**：旧版 `if (failed && !body && stderr)` 只在 body 空时补，而「有 stale 进度话」恰恰是最常见的情况，于是原因全丢。原因前置 + `WAKE_OUTPUT_CAP` 截尾，保证原因必活。
- **collect 的 `why` 行用 `errorMessage` 而不是裸 `stopReason`**，并截 200 字（`why` 在 body 的 20KB 帽外，不截会把头部撑成几 KB）。
- **新增纯函数 `describeErrorReason`（`result.ts`）**：abort 家族整句锚定 → 「已中断」，其余原样。覆盖六种真实形态（pi 宿主 dist + 真实台账抽的）：`Request was aborted.`（`APIUserAbortError` 默认值，**带句号**）/ `The operation was aborted[.]`（undici / DOMException）/ `Aborted`（`RetrySleepAbortError`）/ `Request aborted by user|client` / `Aborted after N retry attempt(s)`。**非字符串返回 `undefined` 不抛** —— 台账是外部可写的磁盘 JSON，一个手改坏的 `.out.json` 不能让整个 `subagent_collect` 挂掉。`describeFailure`（`index.ts:405`）同步接上，否则人话化只生效一半。
- **测试**：`tests/agents.test.ts` 6 条（abort 家族 12 个变体 / 真原因透传 / 不误伤 `tool aborted by peer` / 非字符串 7 种值不抛 / 空值 / 句号与空白）；`tests/wiring.test.ts` 4 条源码锁（`getResultOutput` 在 `index.ts`，单测进不去）。**变异 M182 / M183 均被杀死，全量 165/165、exit 0**。
- **⚠️ 生效时机**：改的是 `extensions/*.ts`，**必须开新会话**，`/reload` 不会重新 import。旧会话里验真机行为看到的仍是修复前的输出。

### Fixed（闸门与测试的 spawn 墙钟上限）

- **根因**：`scripts/mutation-check.ts` 的 `runTests()` 起 `bun test` 没有墙钟上限。M19 变异（`watchStuck` 被换成空对象）让测试跑完后留着未清定时器，进程不退出 —— 全量变异 / `prepublishOnly` 永久挂在 99% CPU，现象只有「没输出」。干净 HEAD 上同样复现，与本批之前的团队改动无关。
- **`runTests()` 两层墙钟**：`TEST_TIMEOUT_MS`（90s，Bun 发 SIGTERM）+ 同点触发的自己的计时器（置 `timedOut` 并 SIGKILL）+ `Promise.race` 到点 reject（+8s 宽限）。第二层管的是「Bun 的 SIGTERM 被忽略 / 孙进程握着 stdout 管道让 `.text()` 等不到 EOF」—— 只加 `timeout` 不算硬上限。超时判据**只认自己的计时器标志**，不用 exit code（测试自己 `exit(143)` 会假红），也不解析 bun 的汇总行。两个计时器都在 `finally` clear。超时压成 `crashed`（结论无效，exit 6）；基线闸同样判超时、spawn 同步抛错也 `cleanup()`；信号 handler 移到基线 `await` **之前**并补 SIGKILL 升级。
- **其余 spawn 点补齐**：`typecheck-gate.ts` 两处 `spawnSync("bunx")` 加 120s 上限 + `killSignal: SIGKILL` + 识别 `ETIMEDOUT` / `status===null`（半截输出凑「0 错」是假绿）；`verify-gates.ts` 主 spawn 用 killTimer + SIGKILL 升级 + `error` handler + done 层兜底，另两处 `spawnSync` 补 `killSignal: SIGKILL`，轮询里的 `descendants()` 在 `ps` 超时/失败时返回空并让 `verifyStuck` 明确 fail（不拿半截进程树去冻）；`mutation-check.ts` 取锁那次 `ps` 补 5s；`tests/steer.test.ts` 4 处、`tests/feed.test.ts` 1 处 `Bun.spawn` 按各自耗时加 10s/20s/30s，删掉与平台上限冲突的手工 5s kill，两处未消费的 stderr pipe 补 reader。
- **`tests/wiring.test.ts` 新增扫描断言**：`scripts/` 与 `tests/` 里每个 spawn 必须带 timeout 或等价 killTimer；`verify-gates` 的 `spawn("pi")` 单独断言 `budget` / killTimer / SIGKILL / error handler；Bun.spawn 与 spawnSync 两处 options 块**都**按 `});` 截断避免邻近 timeout 蒙混（删掉有 500 字符裸窗口的重复辅助函数）；一次性 `mkfifo` 探测按命令名显式豁免；另钉住「裸 `spawn(` 全仓只允许 verify-gates 一处、`Bun.spawn(cmdVar)` 零处」，防新形态绕过数组字面量正则。删 runTests 的 timeout、删 killTimer、删 SIGKILL 升级、删 settled、删 giveUp、架空 `budget`、插无 timeout 的 spawnSync、新增裸 spawn 都实测能让断言红。
- **M19 变异体修正**：旧的 `to: "... void ("` 让 `index.ts` 加载异常、注册测试全部 5s 超时、整套测试跑不完 —— 全量变异每次都报一条 `crashed`，`prepublishOnly` 永远 exit 6。改成语法合法的 `const _unused = ({` 后，M19 7 秒被 `wiring.test.ts` 的 `count("watchStuck(")` 正确判红。**全量 163/163 被杀死，exit 0**。
- **实测**：M19 单条变异 7 秒被杀死；M160 正常变异 9–13 秒被杀死；`bun test` 722 绿；全量 `mutation:gate` 163/163、exit 0（改动计时器逻辑后重跑两次仍保持）。三轮不同角色对抗复检（reviewer + verifier，含最终 diff 复核）发现已逐条判完并修完；静态推演的 A 级「spawnSync 孙进程持管道会挂死」经实测推翻（2s 被 SIGKILL 收掉）。

### Fixed（对抗复检后的生成器加固）

- **`scripts/teams-doc.ts` 与运行时同口径**：两层索引按字段合并（`channels` 空数组不覆盖已有声明，与 `mergeTeamMeta` 一致）；坏索引 fail-loud 不再静默吞（否则 `check-docs` 用同一渲染函数自证假绿）；过滤 `.` 开头目录、断链 `.md` 软链不崩；`title` / `lead` / `description` 的 `|` 全转义。
- **`scripts/check-docs.ts` 函数名闸也查 `scripts/`**：此前只扫 `extensions/subagent/`，生成器函数名一旦写进文档就误报「源码里找不到」。
- **`scripts/check-docs.ts` 空清单不再假绿**：`actual` 改用 `null` 哨兵，清单存在但被清空时 `actual &&` 会短路放过、发布闸打印全绿。与 `teams-doc.ts --check` 的无条件判据统一。
- **`cell()` 补齐 `channels` / 团队名**，`teams` 非对象直接抛，软链团队目录追一次 `statSync` 计入，注释口径与 README「两条→三条」一并校正。
- **`tests/teams-doc.test.ts` 8 条断言**：覆盖字段合并、坏 JSON / 非对象 teams、隐藏目录 / 断链软链 / 软链团队、五处竖线转义、函数名闸与空清单哨兵；空清单与 channels 带竖线都做过真实复现。
- **装包路径**：README 标注 `bun run teams` / `check-docs` 只在源码仓跑；**不**把 `docs/` 加进 `files`（会把 23 个本机私货团队元数据发进 npm 包）。

### Changed（本机团队：全端可见 + 类目重划 + 生成式清单）

- **`agents/index.local.json` 里一批 voice-only 团队 `channels` 加 `terminal`**：终端会话里 `product-director` 等角色此前被 `filterByOrigin` 整团滤掉，派活必回 `unknown`、`subagent_list` 也查不到（截图里那个「派错 agent」的根因）。现在本机 23 个团队全端可见；包内 `pi-dev-team` / `gstack` 保持 `terminal` only。
- **`category` 重划为 10 个职责类目**：原先 12 个团把渠道 `voice` 误当类目写。现 engineering 6 / marketing 5 / business 3 / content 3 / data 2 / design 2 / product·game·docs·ops 各 1。品牌类团队归 marketing 的证据：自带三份 skill 全部自报 `category: marketing`，角色路由表把执行类工作转给一个执行型团队（同域「判 / 做」分立，设计域也有同款拆法）。
- **新增生成式清单 `docs/团队清单.md`**：`scripts/teams-doc.ts` 一个渲染函数同时供 `bun run teams`（生成）与 `bun run check-docs`（比对）使用；读 `index.json` + `index.local.json` 两层，顺序与运行时 `loadAgentIndex` 一致。`docs/索引.md` 去掉「当前 22 个」这类手写常量。手改清单、删清单、改配置不重生成，都会让 `check-docs` 变红（两种变异实测）。

### Added（派活预检：确定性早退拦在 spawn 之前）

- **新增 `unknownAgentReasons`（`agents.ts`）+ `dispatchPrecheck`（`index.ts`）**：parallel / chain / background-parallel 批次在**任何 spawn 之前**先校验每个成员的角色名能否解析、声明的 cwd 是否存在，任一不过就**整批拒绝**，毫秒级返回。
- **修的事故**：2026-11-07 一次 3 成员 parallel 里，`gstack/macos-developer` 不存在（那是 pi 的 skill 名，不是团队角色），0ms 就 `unknown-agent` 失败 —— 但主 agent 被 `await` 卡着，`onUpdate` 不进上下文、turn 内 `sendMessage` 投不进去，**干等 18 分 01 秒整批结束**才知道。长任务批次下就是干等几十分钟才知道有个成员根本没出生。
- **接线两处**：前台 `runSubagentInvocation` 入口（`modeCount` 校验之后、项目确认弹框之前）；background `startBackgroundInvocation` 的 **`MAX_PARALLEL_TASKS` 之后、`items` 之前** —— 后者锁死位置，落在 `backgroundBatches.set` 之后会让批次登记永不释放（没有成员会 `onTaskDone` → 主 agent 收不到回推、status 里幽灵 running）。
- **background 的 single 豁免预检**：后台 single 也是 `items` 一项，一并拦会让失败变成无台账、无 `.out.json`、无回推的静默（比原缺陷更难查）；豁免后走 `failEarly` 三留痕 + `queueWake` 回推。
- **判定同源**：名字判定直接调 `resolveAgent`（不另写匹配），cwd 判定与 `normalizeCwd` 同源且**不做任何运行时没做的归一** —— 替运行时展开 `~` 会放行运行时必拒的路径，正好制造「预检说 OK、spawn 却 cwd-missing」的漂移。
- **文案带槽位 label**（`tasks[2]` / `chain[1].tasks[0]`，复用 taskFile 展开段的既有格式）：扁平数组不带槽位的话，主 agent 会按错误编号去改参数。team 内候选全列；未指定 team 的全局候选按公共前缀相似度排序后取前 10 + 指路 `subagent_list`。
- **`noteGateReject` 加可选 `stage` 参数**（默认仍是 `scope-gate`，既有调用零变化），预检传 `dispatch-precheck` —— 错挂到 scope-gate 名下就是重演「台账说谎、排查方向全错」那次事故。
- **顺手修**：`modeCount !== 1` 的「Invalid parameters」返回值此前**没有 `isError: true`**，模型会把「一个都没派出去」当成功。
- **同源修正（对抗复检揪出的误拒）**：`chain[i].tasks[j]` 的 cwd 只取 `t.cwd` —— 运行时并行步 `runSingleAgent(…, t.cwd, …)` 根本不读 `step.cwd`，预检写 `t.cwd ?? st.cwd` 会把「step.cwd 坏、成员没写 cwd」这种本来能跑完的批**误拒**。同理 `chain[i]` 的 `agent` 只在**没有并行成员**时才纳入（有 `tasks` 时运行时 `continue`，从不读它）。
- **cwd 判定改 `statSync().isDirectory()`**：`existsSync` 对普通文件也返回 true，而 `spawn({cwd: 文件})` 抛 `ENOTDIR` —— 那正是本批要消灭的「0ms 死、拖整批」。
- **内层预检可被外层跳过**（`prechecked`）：background 在 `backgroundBatches.set` **之后**才调 `runSubagentInvocation`，内层再拒一次就没有任何成员触发 `onTaskDone` → 批次登记永不释放、`queueWake` 永久挂起、`subagent_status` 幽灵 running。
- **`dispatch-precheck` 登记进 `DISK_ONLY_STAGES`**：它经 `noteGateReject` 的 `stage` 参数变量透传，`tests/logging.test.ts` 的扫描闸只认字面量，结构性看不见 —— 不登记等于闸被绕过且无信号。
- **生效时机**：`extensions/subagent/*.ts` 是 ES 模块 —— 改完**必须开新会话**（`/reload` 与 resume 都不重新 import）。本机 `~/.pi/agent/extensions/subagent` 软链指向本仓，改这里即改运行时。
- **行为变更（不只是顺手修）**：`modeCount !== 1` 的「Invalid parameters」返回值补了 `isError: true`，对模型而言「一个都没派出去」从成功变错误。revert 本批时会一起回退，单独记一笔以免误以为是预检带的。
- 断言：`unknownAgentReasons` 单测 14 条（放行 / 未知名 / 歧义 / fallbackTeam / 槽位覆盖 / 多坏槽位 / 封顶+相似度 / team 内不封顶 / 四种斜杠形态含 `agents/<team>/<role>` / 空错名 / tier1 包含 / tier2 key 前缀 / 反向包含 tier1 挤满 / 多段都命中取最长）+ **`tests/precheck.test.ts` 19 条行为测试**（`dispatchSlots` 摊平 7 条含两条误拒反例、`dispatchPrecheck` 名字 + cwd 8 条含「cwd 是文件」）+ wiring 7 条（两处接线、实参、isError、stage、**background 预检在 `backgroundBatches.set` 之前**、single 豁免带上下文锚点、内层可跳过）+ 变异 10 条（M170 预检恒返空 / M171 不认 team / M172 cwd 判定失效 / M173 cwd 回落 step.cwd / M174 内层不跳 / M175 ident 退回标题行 / M176 候选排序退化成字典序 / M177 角色名段退回裸 split.pop / M178 ident 截断删掉 / M179 池裁判只取第一命中）。
- **空断言修复**：初版的「isError」与「single 豁免」两条实测是空的（删掉对应代码 685 条仍全绿，由审查角色用真实存活变异实验揪出）；现改成带上下文的块匹配，并新增 `tests/precheck.test.ts` 让 cwd 判定与摊平有行为覆盖（此前整段删除无人发现）。

### Changed（台账 `agent` 口径统一成规范 key）

- **`RunRecord.agent` / `.out.json` / 错误日志 / `notifyStuck` 一律记 `team/name`**，不再记调用方原文。实测（63 条台账）里 `reviewer` 24 条 + `pi-dev-team/reviewer` 1 条是同一个人，`usage` 因此分成两行、`roleModels` 的键也对不上。定义只有一处 `canonicalName`（`index.ts` 的 `runSingleAgentOnce` 内，`resolveAgent` 之后），回落值 = **team 前缀 + 传入名**，所以「指定了 team 但角色名写错」也记得准。
- **删掉 `label()`**，全换 `agents.ts` 的 `agentKey()` —— 同一份逻辑的两处实现，只留一处。
- **早退路径一并改**：`failEarly`（角色名错 / cwd 错 / 槽位满）与 `unknown-agent` 的 return 都走 `canonicalName`。
- **placeholders 故意保持传入名**（未解析的占位，只进工具返回值）。
- **`recentDuplicateHint` 两侧改取短名比较**：台账记 `team/name` 但调用方（`duplicateNote` / parallel / chain）传裸名，直接相等会让**裸名调用方永不命中**（实测裸名占 24/25，是主流）。短名化与改动前语义一致：跨团队同名角色本来就没区分。
- **渲染层取短名**：`statusFocus` 与 `renderRunHeadRow` 显示 `name` 而不是全名 —— `maxAgentCols=16` 装不下 21 字符，硬塞会把区分角色的尾部截成 `pi-dev-team/revi…`。颜色哈希也用短名，改名前后颜色不变。
- **历史条目不回填**：台账 24h 轮转（`RUN_RETENTION_MS`），一天内自然消失。看到裸名记录先看 `startedAt`。
- 顺带删一处死分支：`run.preempt` 的 summary 原写 `${ids.length || "?"}`，但 `ids.length === 0` 前面已 return，`?` 永不可达。
- **后台崩溃补写也走规范 key**（`execute` 层重新 `discoverAgents` + `resolveAgent` + `agentKey`，纯读）；此前它把裸名写进 `.out.json`，是第三套口径。`_board` 槽位故意保留参数名（会落进文件名，改了打断在跑的中继）。
- **回落补齐**：传入名本身带斜杠时不加 team 前缀，否则拼出 `pi-dev-team/gstack/reviewer` 三重键。
- 断言三层：`agentKey` 纯函数单测（3 case）+ `wiring` 精确计数 16 与整行白名单（覆盖完整性，M161 靠它）+ `duplicate` 跨口径两条（行为）。变异 +5（M160 定义塌成原名 / M161 台账回退 / M162 `.out.json` 回退 / M163 全名比较 / M164 崩溃兜底不包 try），147 → 152。
- **变异自检补两条**：`findMutantProblems` 现在读源码数 `from` 出现次数，>1 报「锚点歧义」、=0 报「锚点过期」。顺带揪出并修好 4 条历史歧义锚点（M07 / M60 / M155 / M103 —— 它们的 `from` 在目标文件里各出现 2 次，`base.replace()` 一直只改第一处）。M162 的双 `to:`（TS1117，会生成语法非法代码被误判成「杀死」）一并修掉。

### Added（角色配置面：按角色配模型 / 思考档）

- `agents/index.local.json` 新增 `roleModels`（`{model?, level?, tier?}`，key 口径 `team/name`）与 `modelBaseline`（按模型的 `anchor` + 可选 `default`）。**不进包**（`check-agents` 反向断言 `index.json` 里这两项必须为空）。
- 优先级：参数 > 续跑台账 > `roleModels.level` > `tier` 换算 > 默认档 > 派活方 > 不传。`tier`（light/normal/heavy/deep）在 baseline 锚点上做偏移，**偏移先饱和**再交给子进程 clamp —— 不饱和会算出七档外的值，clamp 把它当非法值直接返回 `off`，思考被静默关掉。
- 默认规则**不做结构推断**：`modelBaseline[model].default`（缺省 = `anchor`）说了算；表里没有的模型给了 `reasoning:true` 就 `high`，查不到能力就回落派活方并记 `thinking-default-unresolved`。实测按「档位表缺 low」推「便宜模型」会把 `gpt-5.5-pro` 一类判成 Flash 类。
- 开关 `PI_SUBAGENT_ROLE_MODELS`：`on` / `no-default` / `off`（未知值 fail-open）。`off` 只关配置面，不恢复旧的钉模型行为。
- 配错可见性：`model-invalid` / `roleModels-invalid` / `roleModels-conflict` / `roleModels-unknown-key` / `modelBaseline-invalid` 进 `SURFACED_STAGES` —— 配错在**派活返回文本里**就能看到（真机验过：幽灵 key 直接出现在结果里）。
- `chain` 三条出口与后台播报补 `mechanismNote`：以前唯一不接的是这两条路，白名单 stage 在 chain / background 上从来没露过面。
- `bun run usage --tiers`：按当天台账给「建议 tier / 已配 tier」，24h 窗口内取数即快照，不写死任何统计值。
- 变异 +5（roleModels 整表被忽略 / tier 偏移写反 / 偏移不饱和 / baseline 键不剥 `-hr` / 合并漏字段），144/144 全杀。

### Added（可见性：这一档是谁定的）

- 结果行印 `model ·档位`；`subagent_status` 每行印 `档位: high (heavy/tier)`；状态行只在**单跑**焦点态印档位（并行态各成员档位可能不同，焦点段只装得下一条，挑一个印等于给整批贴错标签）。
- `KNOWN_STAGES` 登记闸：源码里出现的每个 stage 必须在白名单或只落盘表里，否则 `tests/logging.test.ts` 红 —— 防「写了日志忘了登记」。
- 台账 / `.out.json` 记 `thinkingLevel` / `thinkingSource` / `tier` / `roleModelsMode`：只看档位回答不了「为什么是这个档」。

### Changed（思考档：钉了模型不再丢档，来源可查）

- **删 `pinnedModel`**：以前只要传了 `--model`（工具参数或角色 md），派活方的 `thinkingLevel` 就整段丢掉、回落 pi 默认 —— 配模型等于配「思考跟 pi 全局走」。现在模型与档位是两条独立的链。
- **解析顺序抽成纯函数** `agents.ts:resolveModelThinking`（本仓惯例：能被单测与变异钉住）。顺序 = 参数 > 续跑台账 > `roleModels.level` > tier 换算 > 默认档 > 派活方 > 不传；`source` 记**实际生效的那一级**（`param`/`resume`/`level`/`tier`/`default`/`ctx`/`none`）。
- **台账与 `.out.json` 记 `thinkingSource` / `roleModelsMode`**：光有 `thinkingLevel` 回答不了「为什么是这个档」—— 续跑（`resume`）与用户传参在 argv 上完全同形。
- 新增开关 `PI_SUBAGENT_ROLE_MODELS`（三态 `on` / `no-default` / `off`；未知值 fail-open）。**注意它现在只关配置面，关不回「钉模型吞档」那条旧行为** —— B2 的配置面接上后才真正生效；要回到改前语义用 `git revert`。
- 工具描述与 README 去掉「unless a model is pinned」——契约文本跟实现同批改，否则模型会按旧契约推理档位归属。
- 变异补 4 条：开关被绕过、续跑来源记成 `param`、`pinnedModel` 复活、模型形状不校验（137/137 全杀）。

### Added（主 agent → 子 agent 中途指令通道，S1）

`subagent_tell`：主 agent 可以在子 agent 跑到一半时下发增量指令，**不打断、不重启、已做的工作不作废**。子 agent 在它当前这一轮结束时读到，纳入下一轮。

- **通道**：`_steer/<batchId>/<childSessionId>/<seq>.md` —— 一 session 一目录（不是共享广播文件）。父写、子消费、`renameSync` 成 `<seq>.ack`。广播 = 父给每个目标各写一份，物理隔离。
- **两处必须这么写**：`writeFileSync({flag:"wx"})` 独占创建（`max(seq)+1` 在同一个父并行发多个 tell 时会静默覆盖）；`STEER_OPEN_FLAGS` 必须带 `O_NONBLOCK` —— `lstat` 与 `open` 之间被换成 FIFO 时，`openSync(O_RDONLY)` 会永久阻塞，而这段跑在 `turn_end` 同步回调里，一挂就是整个 agent loop 停住。`O_NOFOLLOW` 只挡软链，**不挡这个**。
- **注入语义是「纳入」不是「覆盖」**：真机实测子 agent 会两条路都跑（原指令 7 次 / steer 7 次），还会主动质疑「这不是用户本人发的」。要彻底停旧方向得配 kill 重派。
- `turn_end` handler 判 `event.outcome !== "completed"` 才注入 —— error/abort 的轮照样触发 `turn_end` 但 `continue` 被忽略，不判就会先把 `.md` 改名成 `.ack`（记账「已送达」）而指令永远进不了模型，父 agent 拿到一句假回执。
- 灰度：`PI_SUBAGENT_STEER=0` 关通道（判据 `!== "0"`，`Boolean("0")` 是 true）、`PI_SUBAGENT_MAX_STEER_TURNS`（默认 8）。**都按调用点读 env** —— 模块级捕获后改配置要重启进程，与「≤1 分钟止血」冲突。
- 未送达对账接在**四条结果路径**（parallel / chain 成功 / chain 失败 / single）。只接 parallel 时单派（最常见）丢指令完全无声。
- 新增 `bun run verify steer`，**判据分两层**：机制层（`.ack` 出现 / `customType=steer` 恰好 1 条 / 正文完整）进退出码；「模型是否服从 steer」只作观测不进退出码 —— 同一份输入实测两轮分别是执行 7 次和 0 次，那是模型行为不是缺陷。
- 变异补 9 条锚点（`wx`→`w`、去掉 `O_NONBLOCK`、去掉空串早退、seq 起点漏扫 `.ack`、`seg` 不挡 `..`、长度按 UTF-16、开关用 `Boolean`、预算不判、`assertRealDir` 不判软链）。改这些之前 84 条变异**一条都没覆盖新代码**。
- **首次建目录必须接 `EEXIST`**：三个进程同时第一次写同一个 run 时，`lstat` 说「不存在」→ `mkdirSync` 抛 EEXIST → 生产里就是「并行下发 steer 必有一个失败」。这是多进程并发测试抓出来的真 bug，单进程测试永远看不到。
- **软链防护是逐层建目录**（`ensureRealChain`），不是一次 `mkdirSync(recursive)` —— `recursive` 对已存在的软链是**跟随**的，三次 `lstat` 与一次 recursive mkdir 之间的窗口足够把 `_steer`、run、session 任一层换成软链，之后父进程就在任意位置 `mkdir` + 写文件。逐层建 + 建完复核把窗口压到单层。

### Added（段 A：插话抢占，S2）

前台 `subagent` 派活期间用户插话不再憋到整批结束：

- **触发**：模块级单 poller（200ms 一拍）+ **边沿触发** —— 只认 `hasPendingMessages()` 的 false→true 翻变，不是水位。判水位的话，开批前就排着的 followUp 会让它在门槛整点无条件抢占。门槛 `PI_SUBAGENT_PREEMPT_AFTER_MS`（默认 30 秒，0 = 插话即抢）。
- **动作**：`execute` 外层 `Promise.race([work, preempted])`，内层 `runSingleAgentOnce` 一行不改 —— 它是单个子进程的结算者，抢占时必须照常跑完（动它会让真结束时终态不写）。
- **抢占后**：部分结果标 `preempted: true` + 「本批未完成」文案 + 在跑成员清单；这批转后台语义（`backgroundBatches` 补登记），成员各自结束时 `queueWake` 回推。
- **只在 `ctx.mode === "tui"` 且 `!ctx.isIdle()` 时活动** —— `ctx.hasUI` 在 RPC 也是 true，语音端没有人在打字会被误抢。
- **真实现真机验证**（隔离副本放宽 `ctx.mode` 判据，其余代码逐字相同；RPC 模式驱动）：`subagent` 工具启动后 5 秒插话 → **工具 5028ms 就返回**（原本要等 worker 的 `sleep 60`）→ 返回正文含「抢占，非失败」+「已完成 0 个、在跑 1 个」+ `subagent_collect` 指引 → 3 秒后主 agent 回答「2.」→ **60 秒后 worker 真跑完并回推**「sleep 60 跑完，退出码 0」。<br>**回推链闭环**（`preemptedBatches` → `onTaskDone` → `handlePreemptDone` → `queueWake` → `sendMessage`）。<br>⚠ 门槛用的是 `PI_SUBAGENT_PREEMPT_AFTER_MS=3000`，**不是默认 30 秒** —— 默认值下要跑满 30 秒才会抢，那条没单独验。
- **A1 零变更已验（三方结构 diff）**：S2 开 / S2 + `PREEMPT=0` / `e0d6203`（S2 前）三份代码跑同一条派活，12 个结构字段逐一致（`mode`/`agentScope`/`background`/`preempted`/`exitCode`/`result` 的 18 个键等），feed `run.preempt` 三份都是 0。**正文不参与比较** —— 子 agent 是 LLM，同一任务措辞每次都不同（191/235/243 字），拿正文 diff 会把模型波动误判成行为变更。
- **转后台 P 系列补丁（P0/P3/P4/P6，评审批 1）**：
  - **P0 防 GC**：抢占的 `work` 进 `inflightBackground`（add 在 race 前，`finally` 摘除）。否则 race 返回后 Promise 链被 GC，子进程 stdout 没人读，5 秒内 EPIPE 静默死亡（仓库实测过的死法）。
  - **P3 单一真源**：`writeStoredOutput` 返回 `finishedAt`，`currentResult.finishedAt` 用同一个值（原来内存里再 `Date.now()` 一次，两次取时间同毫秒就可能相等，`deliveryKey` 在 collect 与 queueWake 两路各算各的 → 同一条结论推两遍）。`deliveryKey` 导出供 A5 单测；抢占路径的 done 成员也标 `deliveredSessions`。
  - **P4 改判**：读 pi 源码（`pi-agent-core/dist/agent-loop.js`）证实 steering 在每个 `turn_end` 后必 drain、run 结束残留下轮开头补收 —— **父侧没有可丢的窗口**，原「指纹比对」方案不成立。真窗口在子侧：最后一条 steer 写在成员最后一次 LLM 调用之后 → 无人消费但 feed 已记 `steer.sent`。修法：`run.end` 时数 `.pending`，>0 在 summary 加「⚠ N 条指令未消费（写在结束之后，已作废）」；tell 侧 `planTell` 本就拒已结束成员（不写文件）。不删残留文件 —— resume 会正常消费，删了反而丢指令。
  - **P6 台账**：抢占分支显式 `persistRun({...rec, background: true})`，台账与 tool result 不再矛盾（A4 可验）。
### S3：溢出增量 + 容量读数（批 3）

`MAX_CHILDREN` 默认 4。4 个员工正开会时老板加一件活，老大想新拉一个人 ——
槽满，只能等。这批给一条**有条件的**放行通道。

- **只对 `children-limit` 一条闸放行。** 其余四道（`cwd-missing` / `unknown-agent` /
  `writeScope` / `readOnly`+`MAX_DEPTH`）放行就是真事故：跑不起来的路径、不存在的角色、
  两个 agent 互相覆盖、只读边界失守。
- **放行条件三条全满足**：槽已满 **且** 确有被抢占批次在后台 **且** 溢出槽没用完。
  没有抢占却槽满 = 用户就是想要 8 个并发，照旧拒 —— 那不是「加人」。
  上限 `PI_SUBAGENT_OVERFLOW=4`（`=0` 关；原 2 是防 pi 早期 bug，1.5.0 已修）。
- **加减点与 `childSlots` 同一处且互斥**：溢出那次根本没 acquire 成功，
  所以 `finally` 里是 `if (usedOverflow) overflowUsed-- else childSlots.release()`。
  写成一个分支漏掉任一侧都是硬伤：只增不减 → 溢出能力用一次就永久消失；
  两边都减 → 常驻槽被永久让出一个。
- **容量读数**（`capacityText`）进 `subagent_status`：在跑数 / 槽占用 / 溢出占用 /
  被抢占批次数 / loadavg / 两个内存估算口径。**macOS 不给内存数值** ——
  `os.freemem()` 只算纯空闲页，同一时刻报 0.6% 而系统报 38%，给假数据比不给更坏。
- 溢出槽**归零**时记一条 `gate.overflow.restored`（增量能力恢复），
  借位时记 `gate.overflow.borrow` —— 两种含义拆成两个 kind，按 kind 筛不会混。
- **不额外记拒绝事件**：`failEarly` 内部已经有 `run.reject`（C4 就在），
  再补一条 `gate.reject` 是同一事件记两遍（parallel 派 4 个被拒 = 8 条），
  而且 scope 闸那条有 60s 折叠、这条没有 → 重试就刷屏。

**补做的对抗评审抓出 5 条，已修**（这批提交前漏了评审，事后补）：
- `gate.reject` 与既有 `run.reject` 记同一事件且不折叠 → 删掉新增的那条。
- `overflowUsed` 漏减后**没有复位点**（`/new` 不换进程）→ `session_start` 复位；
  且不再用 `Math.max(0, …)` 掩盖漂移，负值时 `logMechanismError`。
- `capacityText` 三处误导：把「本层子进程数」印在 `系统：` 前缀下（会被读成整机
  pi 进程数）、loadavg 不印核数（`load 8` 在 16 核是空闲、4 核是过载）、
  跑满那档 `| 0` 截断（4.96 印成 4 GB）。全部改掉。
- `MAX_DEPTH` 的最坏进程预算按旧账写（4+16=20）。溢出落地后是
  (4+4)×(1+8)=72，注释改为新账并点明 `shouldOverflow` 不看 DEPTH。
- 一条「契约常量」`capacityReadingShape` 只有测试读自己、实现根本不引用 ——
  典型的打不死断言。删掉，改断源码不起 `ps`/`pgrep`。
- 空串 env（`export PI_SUBAGENT_OVERFLOW=`）会 `Number("")=0` 静默关掉溢出 →
  空串/纯空白走默认值。

**日志覆盖（同批补齐，否则事后查不出来）**：
- `run.kill` 现在带成员 sessionId 清单 + 进程数；kill 两条路都失败时
  `logMechanismError("shortcut-kill")`，notify 里报失败数 —— 原来 `catch {}` 吞掉，
  用户看到「已发出 SIGTERM 给 N 个」而实际一个没杀。
- 台账新增 `RunRecord.detached`：「为什么这个成员 kill 不掉」的答案往往就是它
  （非 detached 时 `process.kill(-pid)` 打的是不存在的组）。
- `steer.left_pending` 提成独立 feed kind（原来混在 `run.end` 的 summary 里 grep 不到）。

### Fixed（变异测试汇总行的分母，2026-11-05）

- 汇总行原来印 `${跑到的 - 存活 - 崩溃}/${跑到的}`，**分母不含锚点过期（未执行）的那批** ——
  于是当时印出 `126/126 被杀死` 而 `exit=2` 同时成立（129 条定义、3 条锚点过期没跑），
  提交信息照着抄成「全杀」。
  改成：分母是全表定义总数（`--only` 时是那一条），三类「没被证明」——
  存活（断言空）/ 崩溃（结论无效）/ 未执行（锚点过期）——同屏同行可见。
  这条闸是 `prepublishOnly` 的一环，它假绿等于发布链假绿。

### 段 A 配套：kill 快捷键（A6）+ 前台 detached（批 2）

抢占之后用户能插话，但**停不掉**已转后台的批次 —— 这批补上出口。

- **`Ctrl+Option+K`（`ctrl+alt+k`）+ `/kill-subagents`** 两个入口（`ctrl+k` 是内置的 `tui.editor.deleteToLineEnd`，pi 拒绝注册冲突快捷键）：只杀**真被抢占**的批次。
  靶子表 `preemptedProcs` 在 spawn 时就登记（那时只知道「可被抢」），
  所以消费端必须再查 `preemptedBatches.has(batchId)` —— 只按 size 过滤会把
  正常在跑的前台批次一起端掉，而 feed 还宣称「杀掉被抢占批次」。
  杀前验活 `exitCode/signalCode`，SIGTERM → 5 秒后 SIGKILL。
  **SIGKILL 那一刀不验活、且两刀都遍历快照**：`onProc` 挂的 `on("exit")` 会把成员
  从同一个 Set 里删掉，直接遍历 `procs` 时 5 秒后的 timer 面对的往往是空集合 ——
  「子 agent 本体退了、detached 组里孙进程忽略 SIGTERM」这一格就永远等不到 SIGKILL。
  `-pid` 打组失败兜 `proc.kill`（成员没 detached 时不在自己进程组）；
  登记删键放在 SIGKILL 之后（这 5 秒内再按一次不能报「无可杀」而进程还活着）。
  feed 摘要按**真实入口名**记（`/kill-subagents` 触发不许冒充按键触发）。
  代价面：SIGKILL 无条件发意味着 5 秒内 pgid 被回收复用时可能误杀无关组，
  记在 `docs/已知问题.md` 第 31b 条（未消除）。
- **preemptable 前台 `detached: true`**：让 `killProc` 的 `-pid` 整组杀有意义
  （bash 起的孙进程才会跟着死）。只覆盖「TUI + 开关开 + 非 idle」；RPC / 语音端 /
  非 preemptable 路径一律原样（A1 承诺）。**修正一个早先的误判**：`detached`
  字段本来就存在（RunOpts / spawn / killProc 全链支持），本批不是「全仓 spawn
  语义变更」，只是多传一个 true。
- **`onProc` 透传链**：spawn 后把 proc 上报给批次层，**四条调用路径全接**
  （chain 并行步 / chain 单角色步 / parallel / single）。chain 两条漏传过 ——
  漏了不只是「杀不到」，`-pid` 打不存在的组会静默失效，而 UI 已经宣布「5 秒后强制」。
- 登记自摘用 **`exit`** 不用 `close`：detached 组的孙进程继承 stdout 管道时
  `close` 可能永不触发，登记表就永远摘不掉。

**本批未做**：真按一次 kill 键（`Ctrl+Option+K` / `/kill-subagents`）的端到端（需要 TUI 键盘；detached 组长 / 登记表被填 /
`-pid` 整组语义已分别验证，只差「一次按键真的杀掉」这一环）。

- 本批**未做**：溢出增量与容量读数（S3）。所以 S2 的判据只有 A1 与 A2（P6 已随评审批 1 补上）。（原记「kill 快捷键（A6）、`detached: true` 未做」已过期：两者都在本节的「段 A 配套」里交付了。）

### Fixed（转后台批次释放，2026-11-05 真实数据巡检）

真实使用（本机其他 pi 进程）撞出来的问题，不是探针造的。

- **`releasePreemptedIfDrained` 的判据从 `liveRuns.status` 换成 `backgroundBatches`**：
  旁证在并发下会提前变真 —— 多个成员在同一个 libuv tick 内 `close` 时，先跑的那个
  `onTaskDone` 看到的另外两个可能**已经是 `done`**，于是误判「都回来了」、立刻删掉
  `preemptedBatches`。窄窗口，真实存在。
- ⚠ **别把它当成某次「丢结论」的根因**。初版这么写过，复核 feed 实录后推翻：
  真实 parallel 批次的成员结束时间差 71s / 47s（`10a828d4`），而 Node 在不同 tick 的
  `close` 之间会先排干微任务 —— 旧判据在那些批次上本来是对的。真正原因**未定位**，
  挂在 `docs/待办.md`，曾计划加三个临时 feed 事件等复现；2026-11-21 因探针从未
  部署且断点结构已失配，按接受风险关闭，详见 `docs/待办.md` 该节。
- **释放不能挂在「推送成功」的副作用上**（这条是修上面那个判据时自己引入的，比原问题更糟）：
  `queueWake` 的去重早退在摘登记之前 → 被 `deliveredSessions` 挡掉的成员永远留在
  `backgroundBatches`；成员 `fn` 抛错时 `onTaskDone` 根本不会被调（`mapWithConcurrencyLimit`
  返回 `sessionId: ""` 的失败结果）→ 同样残留 → `preemptedBatches` 永不清 →
  **S3 溢出闸被永久放开**。三处一起修：摘登记提前到去重之前、批次收口
  `finally` 用 `forceReleaseBatch` 兜底、抢占返回处补一次释放。
- **逻辑抽进 `extensions/subagent/release.ts`**（零 I/O、两张表注入）：
  写在 `index.ts` 里单测跑不起来，测试只能「在本地重新实现一遍同样的逻辑再断言它」——
  那种测试把产品代码换回 bug 版也照样绿。
- **`stale ctx` 不记错误日志**：`/reload` / `/new` / 会话替换后旧 `ctx` 失效是 pi 的
  **契约内行为**（`loader.js` 的 `invalidate()`），不是缺陷。识别后安静收尾，
  三张表照样清 —— 否则 `_errors.log` 被这类噪音填满，真错误反被淹掉。

### Added（`taskFile` —— 长任务走文件，避免 JSON 被截断）

**真实事故**（2026-11-05，多个窗口复现）：模型把 2600+ 字的 task 塞进 JSON，
里面还有 12 个转义引号 → 输出预算耗尽时 JSON 被截在半截（`"notify": all`
少个引号）→ **整个 tool call 解析失败**，一个成员的错拖垮整批。
pi 在 schema 校验**之前**就 `JSON.parse` 失败，扩展拿不到参数，没法在 handler
里补救 —— 只能在源头减少长字符串。

- 新增 `taskFile` 参数（`tasks[]` 成员与单模式都支持）：正文写进文件，
  JSON 里只留一个短路径，转义风险归零。
- `task` 与 `taskFile` 互斥；相对路径按 `ctx.cwd` 解析；读不到文件整批失败
  并报出成员名与尝试的路径。
- `task` 描述改成「目标 ≤800 字」，超长内容引导走 `taskFile`。
- 抽 `resolveTaskText` 单一实现，**在 `runSubagentInvocation` 入口统一展开
  三种模式**（`agent`+task / `tasks[]` 成员 / `chain` 步与 `chain[].tasks[]` 成员），
  且在 `dupNote` 之前 —— 去重要拿展开后的正文。
- 从 `resolveTaskText` 一并补的护栏：256 KB 上限（正文进子进程 argv，
  macOS `ARG_MAX` 是 1 MB）、NUL 字节拒绝（`spawn` 会直接抛
  `ERR_INVALID_ARG_VALUE`）、空正文拒绝（空任务花的钱一样，结论是幻觉）。
- **第一版是错的**：只接在「单模式」与「后台 items」两处，前台 parallel
  拿到 `undefined`，崩在 `redactForDisk` 的 `.replace` 上，报错完全不指向
  taskFile；chain 三条路各自崩/报错/忽略。评审 + 真机双重复现，本批修掉，
  并补了能真跑 `tasks[]` 的行为测试（原来那两条只断言源码字符串，抓不到）。

**真机验证**：291 字节的 brief（含反引号、中文引号、反斜杠）走 `taskFile`，
子 agent 正确执行并返回 `TASKFILE-OK`；`task` 长度在台账里只有 8（路径）。

### Fixed（`subagent_tell` 可发现性）

真实数据：`run.preempt` 触发 18 次（用户经常插话打断），`steer.sent` **0 次** ——
功能能用、机制验证全绿，但模型根本不知道有它。

- `subagent` 与 `subagent_status` 的工具描述各加一句引导，写清三个硬约束
  （只有仍在跑的成员收得到 / `broadcast: true` 才全员 / `message ≤300 字`）。
- `subagent_tell` 补进 `session_start` 的「必须激活」清单 —— 两条描述都在引导模型调它，
  而 active set 里没有就是自相矛盾（`/new`、会话替换、别的扩展 `setActiveTools` 后
  模型会读到一个看不见的工具名）。
- 审查抓出并修掉的 A 级：`foregroundHandles` 声明了但从没 `set` —— poller 里 `get` 恒 undefined，抢占从头到尾不触发，而纯函数单测全绿。防线是「事件 → 容器变化」状态机表 + 一条读写配对断言。

### Changed（包名）

- **`pi-agent-teams` → `pi-guild`**。`pi-agent-teams` 在 npm 上已被他人占用（0.4.2 / 2026-05-19，maintainer `buihongduc132`，功能高度相似），本地 0.1.0 既无权限也低于线上版本，`npm publish` 必 403。README 里那条 `pi install npm:pi-agent-teams` 装到的会是别人的包 —— 这不是「被覆盖」，是装错而且不报错。
- 顺带一个可以当**免费自检**用的信号：改名之前 `package.json` 的 `name` 是 `pi-agent-teams` 而 `npm pack` 产物叫 `pi-agent-teams-0.1.0.tgz`；改名后两者一致（`pi-guild-0.1.0.tgz`）。**产物名与 `name` 对不上，就是包名在 registry 上已被占用的指纹。**
- 本地目录名保持 `pi-agent-teams`（包名与目录名解耦，`~/.pi/agent` 下三条软链指向这个路径，改目录代价真实、收益为零）。README 里 `./pi-agent-teams` 那两行保留 —— 本地路径确实还叫这个。

### Fixed（pi 1.5.0 类型退化）

- **枚举参数改用 `EnumParam`（`Type.Unsafe`）**：`StringEnum`（pi-ai）返回的是 `@earendil-works/pi-schema` 的 `Schema<T>` —— 开放索引签名 + 自己的品牌键，**不带** typebox 的 `~kind` / `~unsafe`，所以本仓的 `Static<>` 匹配不到它，静默退化成 `unknown`（pi 1.5.0 起 `extensions/subagent/index.ts` 16 处报错）。同文件里 `Type.String` 那些同源的推导正常，只有这个外来 schema 类型中招。**语义等价**：`enum` / `required` / 校验结论全一致；唯一字节差别是可选参数不再泄漏非标准的 `~optional: true`。
- **`bun run typecheck-gate` 进 `prepublishOnly`（第一道）**：只判 `extensions/subagent/` 下有没有错 —— `tests/` 与 `scripts/` 那几十条来自缺 `@types/node`，项目零依赖故意不装，为让 tsc 安静而加 devDependency 是拿红线换绿灯。原来 `prepublishOnly` 不跑类型检查，等于这道闸从没拦过发布。
- `tests/registration.test.ts` 补一条：五个枚举参数的 JSON Schema 仍是 `enum` 数组、不含 `anyOf` —— 防的是「为了修类型改写成 `Type.Union`」，类型一样好看，模型看到的枚举描述却从 `enum` 变 `anyOf`，而测试全绿。

### Changed（变异测试改为临时克隆隔离）

`scripts/mutation-check.ts` 不再原地改 `extensions/subagent/*.ts`。每一轮都在 `$TMPDIR/pi-mutation-*` 的一次性克隆里改文件、跑 `bun test`，跑完（或 Ctrl-C、或抛错）删掉整个目录 —— **源仓一个字节不动**。

为什么非改不可：本仓在这台机器上同时是 pi 的运行时（`~/.pi/agent/extensions/subagent` 指向这里），原地变异期间开 pi 会报 `Failed to load extension … Unexpected token, expected ";"`，而 `kill -9` / 断电绕得过 `finally` 和信号 handler，变异体永久留在工作区 —— 两次都真撞到了，其中一次连 `cp -R` 备份都拷到了变异体。

随之删除：`*.mutation-backup` 备份与 `recoverStaleBackups()` 自愈 —— 源仓不再被写，它们防的问题不存在了。

保留但换了位置的锁：单实例闸仍在（两套 `bun test` 并行会互相拖慢带真实计时的用例，让变异「因为机器吵」被误杀），但锁文件移到 `$TMPDIR/pi-mutation-lock`，源仓仍然零写入。**它只防自撞，不保证结论可信** —— 同时跑的 `bun test` / 子 agent / `bun run verify` 它一概挡不住，计时确定性得靠测试自己放宽窗口。

### Fixed（两轮对抗复检打出来的）

- **Ctrl-C 从未生效**（实测推翻）：变异循环是同步 `Bun.spawnSync`，事件循环被焊死一整个测试周期，信号 handler 只能排在 `process.exit()` 之后 —— `kill -INT` 被吞、脚本照跑到底。改异步 `Bun.spawn` + `await proc.exited`，信号路径 `child?.kill()` 带走子进程；退出码改成 128+信号号（SIGHUP 129 / SIGINT 130 / SIGTERM 143）。
- **`EPERM` 被当成进程已死**：`process.kill(pid, 0)` 对 root 起的进程抛 `EPERM`（进程活着）。旧代码 catch 一网打尽当残留 —— 会删掉别人的活目录、接管别人的锁。实测：锁里写 `1`（launchd）旧版照常开跑，新版正确拒绝（exit 4）。修法：只有 `ESRCH` 算死。
- **残留清扫排在取锁之后**：残留锁里的 pid 被无关进程复用后，取锁直接 exit 4，sweep 永远跑不到 → 18MB 死克隆永久滞留、只能手工删。把 sweep 提到取锁之前（它对 pid 的判断本来就是独立的）。
- **崩溃被当成「杀死」**：`survived: code === 0`，变异若让模块加载失败 / 测试进程崩，`code !== 0` 且一条 `(fail)` 都没有 → 报告印「✓ 杀死」配「没有任何测试变红」，同屏自相矛盾还计入全杀。加第三态「⚠ 崩溃」+ exit 6。
- **`--only` 打错编号退 0**：空结果与「全部通过」不可区分。现在 exit 7。
- **`M75–M79` 各出现两次**（历史事故，`229f5f6` 起）：两个文件各用了一套编号，后果是 `--only M75` 静默跑两条、同屏可能出现同 id 相反结论。`render.ts` 那组改成 `M89–M93`（`M84` 已被 main 上的 thinking 枚举变异占用），启动时断言编号唯一。`docs/索引.md` 里原本引用的就是 render 那组，已同步。
- **拷贝清单反过来写**：原来是「拷这 6 项」的白名单，新顶层目录忘了加就会让测试在缺东西的克隆里跑（`agents/` 缺了更糟：包内角色层静默关闭）。改成「整个工作区减去 `.git` / `node_modules` / `.codegraph` / `subagent-runs` / `*.tgz`」，新增目录默认被拷进去。顺带：`ALL_FILES` 改成扫目录下所有 `.ts`，新增源文件自动可变异。
- **目录软链会让隔离失效**：若 `extensions/subagent` 变成目录软链，变异里的 `writeFileSync` 会穿透写回真仓。启动时 `lstatSync` 断言。

### Fixed（卡死告警投递迟到 50 分钟）

`deliverAs` 选错了模式，告警在队列里排了 50 分钟才到。

实测时间轴：08:22:51 检出卡死 → 08:42:26 子任务 timeout → 08:49:22 续跑完成 → **09:12:54 告警才投递**，就在我整轮结束的最后一条消息之后 33ms。等它到时，那个任务早已结束，告警完全失去意义。

根因是三个 `deliverAs` 模式的语义被记混了：

| 模式 | 实际投放时机 |
|---|---|
| `steer` | 当前这批 tool call 跑完、下次 LLM 调用前（`agent-loop.js:191`，每轮 drain） |
| `followUp` | **整个 turn 结束、agent 要停了**（`:197`，注释就是 `// Agent would stop here`） |
| `nextTurn` | 等下次用户输入 |

旧代码写的是 `followUp`，注释却写着「followUp 要等到下次有人说话」—— 那是 `nextTurn` 的语义。实际效果是：主 agent 连续干活时，`followUp` 一条都投不出去。

- 卡死告警改 `steer`。仍受限（父 agent 阻塞在 `subagent` tool call 里时 steer 也进不来），但最迟在 tool call 返回那一刻投放 —— 这一例能早 26 分钟。
- 告警正文加检出时刻（`（16:22:51 检出）`）：`steer` 也要等当前 tool call 跑完，数字是检出那刻的快照，读者得能看出它有多旧。
- 后台结果通知保留 `followUp` —— 那个**应该**等 agent 停，不该打断正在干的活。两者的区别是「告警时间敏感、结果不敏感」。

补两条断言：告警段必须含 `deliverAs: "steer"` 且不含 `followUp`；带 `detectedAt` 时正文含检出时刻。都实测能被打死。

### Changed（发布闸：mutation 的 exit 4/5/7 不再误杀 publish）

三个角色对抗讨论（qa-lead 站「拿掉出闸」、system-architect 站「留闸」、investigator 当裁判）后的结论：**不是拿掉，是修语义**。

- **新增 `bun run mutation:gate`（`--gate`）**：把退出码 4（锁被占）/ 5（环境缺件）/ 7（`--only` 打错）降级成 0，因为它们说的是「跑不了」，与产物质量无关；**0/1/2/3/6 仍硬失败**，那五个才是「判据是空的」或「结论无效」。`prepublishOnly` 改走这一条。
- **锁改辨身份 + 会等**：旧版只问 `isPidAlive(ownerPid)` —— 一次 `kill -9` 的残留锁 + pid 被任何无关长寿进程复用 = **永久** exit 4，而提示语说「等它结束」，让人去等一个永远不会结束的东西（system-architect 实测复现）。现在用 `ps -o command=` 看锁主人 argv：真在跑就等（`PI_MUTATION_LOCK_WAIT_MS`，默认 10 分钟），pid 被复用就接管。实测：塞一个无关 `sleep` 的 pid 进锁 → 旧版立刻 exit 4 撒谎，新版打印「不是 mutation-check（pid 被复用），接管」并照常跑完；真并发时打印「⏳ 等它结束…」→「✓ 等到锁了」。
- **`prepublishOnly` 顺序**：`npm pack --dry-run` 提到最前（`files` 写坏 1 秒红，而不是 2 分钟后才红），mutation 仍压最后。
- **`check-docs` 也扫 `scripts/`**：`PI_MUTATION_LOCK_WAIT_MS` 属于变异脚本，只扫 `extensions/subagent/` 时会被误报成「文档写了但代码没有」——误报会训练人忽略这道闸。

一个被否掉的方案值得记：**exit 5 其实不构成发布风险**。缺 `node_modules` 时 `bun test` 自己就 exit 1，`prepublishOnly` 在 `test` 那一步就断了，根本到不了 mutation。qa-lead 一度把它当主要论据，实测后撤回。

### Fixed（第三轮对抗复检：故障调查 + 测试策略）

- **文本断言双向失效**（实测）：`tests/wiring.test.ts` 那三条只查源码里有没有某串字符 —— 把 `crashed` 写死 `false`、拆掉基线闸、清空信号数组，三条照样全绿。把判定逻辑抽成无副作用的 `scripts/mutation-lib.ts`，新增 `tests/mutation-lib.test.ts`（24 条），并逐个实测能被打死（EPERM 分支、crashed 判定、去重各改一处 → 立刻红）。
- **`红 N 条` 是实际的两倍**：bun 把同一条失败在 stdout 与 stderr 各印一遍，旧代码直接拿行数当条数。`parseFailed` 去重后才对。
- **`M45` 与 `M47` 是同一个变异**（同 file / 同 from / 同 to，历史上混了几个月，84 条只有 83 条不同）：删掉 M47；自检同时查编号重复与锚点重复。
- **`file:` 拼错会以 exit 1 退出**：`originals.get(file)!` 抛 TypeError，而 1 的含义是「有变异存活」，判读直接反了。启动自检拦下并 exit 5。
- **锚点过期给不出文件**：原来只有 id + why，人还得自己回去找是哪一段。现在带上文件名与找不到的那段原文。
- **基线不绿但测试没跑起来时输出是空的**：模块加载失败 / 语法错时一条 `(fail)` 都没有，旧版只印标题加一个空行。现在带上输出尾部 8 行。
- **崩溃态丢掉了原文**：变异造成语法错时，唯一线索是那几行报错，现在附在 note 里。
- 运行期加进度行（`[37] M42 runs.ts`）—— 两分钟里旧版只印一行 header，卡住时看不出跑到哪。
- `bun test` 子进程带 `PI_MUTATION_CHILD=1`，将来若有测试想 spawn 本脚本可以直接跳过，而不是撞全局锁拿一个 exit 4 再猜原因。

行为变化提醒：

- **Ctrl-C 现在真的能中断**。原实现的 `bun test` 走 `Bun.spawnSync`，事件循环被焊死整个测试周期，信号 handler 永远排不到 —— 实测 `kill -INT` 被吞、脚本照跑到底（旧版的 SIGINT handler 于是从未生效过，当时靠下次启动的自愈兜底）。现已改异步 spawn，并带走子进程。
- **在 git worktree 里跑**要先 `ln -s <主仓>/node_modules ./node_modules`（零依赖项目，宿主模块走 peerDependency）。缺失时脚本直接 exit 5 并说明，不会拖到基线闸才报一片「Cannot find module」。
- 每次运行多一次目录拷贝（~30MB，工作区全量减 `.git`）—— 白名单换掉后不再需要「新目录记得加」，代价是毫秒级。
- `tests/wiring.test.ts` 的两条「变异脚本自愈」断言换成盯新机制并新增一条：`SUBAGENT_DIR` 从 `WORK` 派生 / `cwd: WORK` / 无 `BACKUP_SUFFIX` / 无 `Bun.spawnSync(` / 删目录前先 unlink `node_modules` 软链。

### ⚠ 升级注意（日志盲区批次）

**一条行为变化**：`subagent_continue` 中途抛异常时，`subagent_collect` 现在返回**本次的错误**，不再回落到上一 attempt 的旧结论。以前那种回落看起来像「续跑成功但结论没变」，是本次要消灭的静默失效。如果你的脚本依赖「失败时拿到上一次的结论」，要自己从 `.aN.out.json` 读。

**磁盘上的新文件**：`subagent-runs/_index.jsonl`（sessionId → 转写路径，永不自动清理，4MB 分片留 3 份）。不想要就删，下次终态会重建。

**凭旧名字叫子 agent 的**：`_errors.log` 的轮转分片从 `.1/.2/.3` 改成了 `<name>.<ts>-<pid>`。有脚本按固定后缀读旧分片的要改成 glob（旧文件不会被删，仍读得到）。

**某团队角色改名**（仅本机 `index.local.json`，不在本仓）：把 `team-qa` / `team-pm` 这类带团队前缀的旧名去掉前缀，其余七名同理。旧名会报 `Unknown agent`。

### Fixed（日志盲区：四角色审查 + 三角色方案审核后实施）

方案与证据链：[`docs/日志盲区方案.md`](docs/日志盲区方案.md)。写入原语本身没有问题（行不撕裂、tmp+rename、0600），修的是四类信息缺口：

- **resume 异常的终态口径**：`subagent_continue` 中途抛异常时，feed 说 failed 而台账永停 running、`.out.json` 不落 —— 现在三处一起补写 `failed/internal`。【语义变化】resume 失败的 `subagent_collect` 返回本次错误，不再回落到上一 attempt 的旧结论。
- **崩溃僵尸回写**：`readRuns` 的 90 分钟 stale 降级原来只改内存视图（pi 被 SIGKILL / 掉电后盘上永远 running）。现在回写 `failed/stale` + `staleAt`；回写前重读盘上现状（不覆盖窗口内刚写入的真终态）、独立 pid tmp、失败静默。**stale ≠ 进程已死**：后台子进程是 detached 组，父 pi 崩溃后它可能仍在跑。
- **用量落盘**：`RunRecord.usage`（input/output/cacheRead）随 `syncRun` 写入，feed `run.end` 带 `out=N tok`。`.out.json` 24h 就被 prune，之前「按天/项目/角色聚合 token」24h 后就没数据。cost 不记 —— 本机自定义模型零定价，上游恒为 0。
- **落盘脱敏**：`redactForDisk`（密钥前缀 / Bearer / URL query token / 32+ 随机串）接进台账、`.out.json` 路径、`_errors.log` 的 message / task / detail / **stack**（先脱敏再截断，stack 头三行含原始 Error message 是最容易漏的出口）、`_feed.jsonl` 全 kind、折叠 flush 汇总行；去重判据两侧同脱敏（否则含密钥的任务永远漏报重复提示）。命中数落 `taskRedacted` / `redacted`，且随续跑继承（`syncRun` 补传，否则续跑一次痕迹清零）。
- **shutdown 补 feed 终态**、**queueWake 记投递失败的那批**（原来记的是 Map 残余）+ `deliver.fail` 事件、**failEarly 三类上时间线**（`run.reject`）、**model-race 重试上时间线**（`run.retry`）。
- **`_errors.log` 轮转多进程安全**：固定 `.1/.2/.3` 会让双进程轮转互相覆盖证据，改成 `<name>.<ts>-<pid>` 并清扫超代分片；轮转失败写 stderr（原来 `catch {}` 与注释相反）。tmpdir 兜底副本同轮转。
- **权限**：黑板文件（含根下散文件）收 0600 并在 `pruneBoards` 清过期散文件；`writeStoredOutput` 写路径顺手 chmod 子 agent 会话转写 0600。
- **其他**：`pruneRunFiles` 记录删除/失败计数；折叠计数在 `session_shutdown` flush；机制错误缓冲溢出计数进 `mechanismNote`；feed 超长行截断后复检；`mapWithConcurrencyLimit` 的异常带上 agent/task 归属；**sessionId 形状校验统一**（`SAFE_SESSION_ID` 进 persistRun / loadRun / readStoredOutput / outputPath / writeStaleTerminal，原为口径不一致——工具入参侧本已有闸，属一致性而非漏洞）。
- **`mapWithConcurrencyLimit` 抽到 `concurrency.ts`**：扩展入口 import 即注册工具没法单测，抽出后带 5 条行为单测（顺序保持 / 兄弟不丢 / 归属字段 / 限流峰值 / 空数组）。

### Added（日志盲区）

- **`RunRecord.batchId` / `FeedEntry.batchId`**：一次 tool call 一个批次号，并行成员与 chain 各步共用（**含 continue**：续跑继承 `prior.batchId`，否则台账与 feed 口径分裂），事后能把「同一批」串起来。
- **`subagent-runs/_index.jsonl` + `bun run transcript <sessionId>`**：台账 24h prune，而 pi 会话转写能活几个月 —— 补上 sessionId → 转写的持久映射（读侧容忍转写已被清理；`--recent N` 不知道 id 时用）。
- **`RunRecord.usage`**（input / output / cacheRead，跨 attempt 累加）：token 聚合第一次有了 24h 之后还能用的数据源。`cost` 故意不记 —— 本机自定义模型零定价，上游恒为 0。
- **`tests/logging.test.ts`（29 条）+ `tests/concurrency.test.ts`（5 条）**：方案 21 条全部有测试覆盖。其中 stale 回写的「放弃分支」断言用 `updatedAt` 而不是 `status` —— 那两个分支在 status 上同值，用 status 断言等于恒真（实测删掉防护代码测试仍绿）。

### Added（派活过程的四个可优化点）

三条来自「回头看真实台账」而不是读代码：59 个 run 全都跑同一个**路由组** id（`provider/group/flash-all`，同 id 不等于同底层模型，没有质量反证）、71% 的 run 实际用时超声明预算（最长 54 分钟 / 声明 20 分钟 = 2.7×）而主 agent 一无所知、6 个 run 在重复同一件事作盲比。

> 订正：最初报的「超 10 倍」是错的 —— 那是把台账的 `idleWindow`（= min(5min, timeoutMs/4)）当成了 `timeoutMs` 算出来的。

- **`readOnly` 参数**（三模式均可声明）：子进程用 `--exclude-tools write,edit` 摘掉两个直接改文件的工具。台账里 37/67 条 task 靠写一句「只读，不要改文件」来要只读，而只读角色的 `bash` 照样能写 —— 散文不是约束。`bash` 故意留着：reviewer / verifier 的 `git diff`、跑测试全靠它。真机验过两条路：带 `--tools` 白名单与继承默认集时，`write` / `edit` 都真的从子进程工具表里消失。
- **`model` / `thinking` 参数**：按次抬档 / 降档，优先级 `参数 > 角色 md > 派活方`。角色 md 不写 `model:` 是有意的（角色随包发布，写死本机模型 = 别人装上就报 `Model not found`），所以重活想要更强的模型只能走参数。
- **续命不再无声**：`timeoutMs` 从来不是硬上限（合法上界 = `timeoutMs × 4 + 5min`），但续了几轮只活在一个闭包局部变量里。提示里直接给「声明预算 X / 实际用时 Y」，调用方不用自己换算。现在写进台账（`extended` / `timeoutMs` / `attemptStartedAt`）、活动流（`run.extend`）、`subagent_status`（「续命: N 轮」）与结果正文（`[已续 N 轮…]`）；schema 描述也从 “Wall-clock limit” 改成实话。
- **重复派活提示**：派活前拿 `cwd` + 角色 + task 比对近 6 小时台账，前缀 120 字相同或 3-gram ≥0.55（归一后不足 40 字的短任务只认前缀，否则「审 A.swift」与「审 B.swift」会互相命中）即命中；**已有 2 次 done**（即第三次派同一件事）就在结果开头挂一行「已派过 N 次，上次结论开头是…」—— 第二次不提是故意的：改完再复核是正当用法。**只提示不拒绝** —— 抗重复核是正当用法。

### Fixed（第二轮对抗审查，三个角色报的 P1）

- **只读不跨层**：`readOnly` 只写进本次 spawn 的 argv，子 agent 一句 `subagent({agent:"worker", …})` 派个孙子就拿到 write/edit。现在 `childEnv` 传 `PI_SUBAGENT_READONLY=1`，子进程侧取「本层声明 || 继承」，**只能收窄不能放宽**（变异 M73/M74 钉住）。
- **续跑静默换档**：`readOnly` 继承了、`model` / `thinking` 没继承 —— 而 pi 只在**没传** `--model` 时才从会话恢复模型，`dispatchDefaults.model` 总有值，所以一个用 `model: X` 跑了 62 轮的验收任务续跑即换模型。现在台账记 `thinkingLevel`，`subagent_continue` 两者都接上。
- **续命在长任务的主路径上不报**：`queueWake` 的后台回投头与 `subagent_collect` 的块头都只有「N 轮」，`extended` 拿在手里没用。两处补 `已续 N 轮超预算`。
- **`model` 值不校验**：空串/纯空白会被 `buildChildArgs` 静默跳过，子进程回落到 pi 的默认模型（不是派活方的）；带空格的值同样不该当模型传。抽成纯函数 `validModelSpec`，`--model` 只接受 `[\w./:-]+`（变异 M71/M72）。
- **`thinking` 描述与实现相反**：文档说「要配 model 才有意义」，实现是无条件生效；真正的静默格是反方向 —— 钉了模型又不传 thinking 时谁的档都不继承。描述与 README 已按实现改写。
- **只读有两个来源**：工具集读 `opts.readOnly`、台账读 `opts ?? prior`，只改一处状态栏就会撒谎。现在算一次 `readOnly`（含继承），三处（argv、提示词、台账）共用。
- **续跑的只读提示被跳过**：`readOnlyNote` 原来跟着时间预算一起在 `resume` 时跳过，上下文压缩后约束就没了。现在续跑也加。
- **占位文案的时钟**：`activeScopes` 传的是任务线首次 `startedAt`，续跑后「已经写了 N 分钟」会把两次派活之间的空档算进去。改用 `attemptStartedAt`。

### Fixed（第三、四轮对抗审查）

- **续命注记的精度**：`Math.round(ms/60_000)` 会把 4s 预算印成「声明预算 0 分钟」、把默认 20 分钟续一轮印成两个相等的 20 分钟 —— 「已续 1 轮」却两个数一样，正好把这句提示变成废话。改成毫秒级（`result.ts:budgetNote`，`4s` / `20m20s` / `1h05m`）。
- **坏台账能拖垮整个进程**：`tasksLookSame` 遇到非字符串 `task`、`recentDuplicateHint` 遇到非字符串 `summary` 都会抛 `TypeError` 冒到派活入口 —— 一条外部可写的坏记录 = 本进程之后所有派活全失败。两处补守卫（变异 M75）。
- **台账回放不校验**：`subagent_continue` 把台账里的 `model` / `thinkingLevel` 直接回放。空串 `model` 会静默回落到 pi 默认模型（正是这批要修的病灶换个入口），垃圾 `thinkingLevel` 会让子进程启动失败。两者都过校验（`validThinkingLevel`，变异 M77）。
- **角色 md 的空 `model:`**：`model:` 写空行会得到 `""`，`stripDynamicProvider("")` 返回 `""`，`if (model)` 跳过 → 静默回落到 pi 默认模型。现在角色与派活方的模型都过 `validModelSpec`。
- **续跑路径的全文本与重复提示**：续跑成功/失败正文补封顶；单任务失败正文补上重复派活提示（原来只有成功路径带）。

### Fixed（评审遗留四条，逐条核对后修 3 条）

| 缺陷 | 处理 |
|---|---|
| `getFinalOutput` 只取第一段文本 | **修**：一段 assistant 消息里的 text 可以分多段（工具调用前后各一段），只留第一段会把后面的结论静默丢掉 —— 而 `output` 是主 agent 唯一看得到的。抽样 400 个会话还没出现过多段，所以这是防将来的静默丢内容（变异 M78）。 |
| `roleTools` 空值反转（`""` / `[]` → 继承全部工具 + MCP） | **修成「响亮」**：`buildChildArgs` 会跳过空数组（否则等于把子进程工具全关），所以「清空」这个语义根本表达不出来 —— 那就别再让它静默。运行时抽了唯一归一口径 `normalizeToolList`（`\\"\\"` / `[]` / `[" "]` / `null` 全算空，`null` 以前会直接让发现流程抛、扩展注册失败），命中就写一条 `roleTools-empty` 机制日志；发布门 `check-agents` 按**同一口径**报错（变异 M80）。<br>刻意没把这条日志接进 `SURFACED_STAGES`：`applyRoleTools` 跑在发现期、没有 sessionId，接进去会被挂到本批**随机一个**任务的结果上 —— 归因错比沉默更坏。 |
| `PerTaskTimeout` 无上限 | **修**：补 `maximum: MAX_TIMEOUT_MS`。不封的话一条 `tasks[]` / `chain` 任务能声明 24 小时墙钟，而孤儿 prompt 目录清扫（`ORPHAN_MAX_AGE_MS`）正是按这个上界推的 —— 超出部分的任务还在跑，自己的临时目录就被判孤儿清掉了。<br>⚠️ 第一版**没落地**（替换没匹配上、门禁照绿），是第五轮审查对着源码抓出来的；现在有接线断言钉住三处超时参数都有上界（变异 M79）。 |
| 重试只认 model-race | **不修**：`shouldRetryModelRace` 的三条排除（resume / timedOut / aborted）正好是「重试会有副作用」的三种情况，再加宽会掩盖真错误并重复烧钱。启动期其他失败有 `startupCause` 分类 + `subagent_continue` 通道，够用。 |

### Fixed（包内角色的工具白名单两处不一致）

`agents/index.json` 的 `roleTools` 与角色 md 的 `tools:` 是同一件事的两份声明，运行时 index 优先、md 只是给人看的兜底。两处不一致不会报错，于是：

- **`pi-dev-team-lead` 与 `gstack-lead` 被砍到只有 `subagent` + `subagent_list`** —— 能派活，却没有 `subagent_status` / `subagent_collect` / `subagent_continue`。负责编排的角色读不到自己派出去的东西，这是真 bug（两处都已补齐）。
- gstack 的 `gstack-lead` / `gstack-qa-lead` / `gstack-investigator` 有 index 声明但 md 里没写 —— 打开角色文件的人看到的权限比实际宽。
- `gstack-security-officer` / `gstack-product-reviewer` 补了 md 声明（与 index 一致）。

`bun run check` 现在对**进包**的 roleTools 逐字比对两处（本地业务团队不进包，不参与）。这条闸第一次跑就抓出了上面四条，自己也踩了一次假阳：md 用 `[a, b]` 或块状列表写 `tools:`（运行时都合法）会被判成不一致 —— 三种写法现在都认。

### Fixed（三个「干活型」角色的白名单被砍过头）

正文逐行核出来的矛盾 —— 白名单让它们做不成自己宣称的工作：

| 角色 | 正文要求 | 补上 |
|---|---|---|
| `gstack-qa-lead` | L40「Fix — Apply fixes」、L86「Bump VERSION」、L88「Commit」、L107「console errors / page load times」、L138「smoke tests against production」 | `write, edit, mcp` |
| `gstack-investigator` | L29「Implement — edit only the files directly implicated」、L43「Write to a checkpoint file」 | `write, edit` |
| `gstack-lead` | L261「❌ 禁止只在对话里输出而不落盘」、L152「mkdir -p deliverables/gstack」 | `write` |

`mcp` 而不是 `mcp__*`：白名单里任何 `mcp__` 前缀都会过滤掉用户自己的 server（`check-agents` 早就拦这一点），而 `mcp` 网关是可移植的 —— 真机验过 `--tools read,bash,mcp` 下网关能列出全部 server 并调用。

代价写实：**网关没有 server 级作用域**，`mcp` = 全部 server（含能推代码的那些）。判定接受的理由是「不是新的能力类别」：`qa-lead` 的正文本来就把 `commit → push → PR` 写进 ship 流程，而它的 `bash` 早就能 `git push`；同理 `write` / `edit` 相对 `bash` 也不是能力扩张。要真收窄只能写 `tool_call` 层的权限闸，已记进 `docs/已知问题.md`。顺带补上 `gstack-qa-lead` 缺的三个 `subagent_*`（与两个 lead 同一个 bug）。

顺带把 README 里那段改准：真只读的是 `reviewer` / `verifier` / `scout` / `planner` / `security-officer` / `product-reviewer`；`lead` / `qa-lead` / `investigator` 的正文自己就要改代码、改 VERSION、commit，给它们只读白名单等于让自称的工作流做不成（`investigator` 的矛盾本轮已解，旧条目从 `docs/已知问题.md` 换成 mcp 网关边界那一节）。

### Fixed（发布门自己的解析器进了单测）

`check-agents` 里那段「md `tools:` 三种写法都认」的解析器原来只活在脚本里，`bun test` 覆盖不到 —— 删掉它测试全绿，而它是权限声明的唯一守门人。抽成 `agents.ts` 的 `parseToolsFrontmatter`（脚本直接 import），补 5 条断言 + 变异 M83。

### Added（同批，接线守卫）

- `tests/wiring.test.ts` 新增三组：四个新能力全是「参数从入口传到 spawn」这一类，而纯函数测试与它们的变异证明不了这件事（把三处 `readOnly:` 整行删掉，344 条测试全绿 —— 实测）。用折行归一的源码视图钉住 6 个 readOnly 传递点、4 个 model/thinking 点、4 处续命出口、3 处重复提示出口。

### Fixed（同一批）

- **输出封顶不齐**：单任务与 chain / 续跑的成功路径都直接返回全文，只有并行有 50KB 护栏；失败正文（single / chain / 续跑）也都没封 —— 一个子 agent 的长产出（或长 stderr）能把主 agent 的上下文一口吃掉。现在四条路径、成功与失败一致。
- **`notify` 的默认值自相矛盾**：schema 写 `default: "off"`，描述与实现（`defaultNotifyMode`）却是「TTY = all」。删掉 `default`，只留描述。
- **`subagent_status` 教人轮询**：它写着「every 2-3 minutes poll」，而 `subagent` 写着「finish your turn instead of polling」—— 两套说明书要求两个相反动作。

### Added（footer 焦点段带彩色身份字形）

`⚡ FULL · 3 运行中 · gstack-secu… 启动中` —— 前面那个 ⚡ 是别的扩展的，我们这段只有文字。
现在补上：

```
· 3 运行中 · ● verifier read 7轮          ● 用角色的稳定色（256 色，8 个色相）
· 3 运行中 · ◐ verifier 卡 6m            卡住换 ◐，颜色仍是身份
```

**颜色给身份，字形给状态** —— 两个通道各管一件事。所以色弱、无色终端、`pi -p` 的纯文本
里信息一点不丢（字形和文字都在）。确认过宿主：`setStatus` 原样存储，footer 的
`sanitizeStatusText` 只处理 `\r\n\t`，`truncateToWidth` 是 ANSI 感知的，所以能渲染且不破截断。

`agentColor()` 用 FNV-1a（137 个真实角色名上铺满 8 色）。名字截断从 12 列放宽到 16。

### Fixed（2026-10-28 二轮）

- **footer 焦点段一直说「启动中」**：`lastTool` 在 `tool_execution_end` 就清空，而焦点挑的是「最近有活动」那条 —— 恰好总是刚结束工具、`lastTool` 为空的那条，于是整个任务期间都在显示启动中。现在按事件分流：有工具→工具名、跑过一轮→「思考中 N轮」、收到过子进程事件但首轮还没跑完→「思考中」、真冷启动→「启动中」。为此台账新增 `heardEvent`（本次运行是否收到过事件）—— 不从 `lastEventTs`/`startedAt` 反推，那对是存活判据，续跑时必然不等。
- **board 路径穿越**：`board: ".."` 能逃出 `_board/` 读到台账目录本身（`.`/`-` 都在旧字符集 `[-\w.]` 里）。锁死 `makeSessionId` 的真实形状 `/^sa-[a-z0-9]+-[a-z0-9]{8}$/` —— 生产侧 runId 只有这一个来源。

### Added

- `subagent` / `subagent_list` / `subagent_status` / `subagent_collect` / `subagent_continue` 五个工具
- 三种派活模式：`single`、`parallel`、`chain`（支持 `{previous}` 串联）
- 运行台账：每个子进程一条记录，含轮次、工具调用、最后工具、失败历史
- 失败续跑：`subagent_continue` 在原会话里接着做，保留已读文件与上下文
- 后台模式：`background: true` 派完即返，结果完成后推回主 agent
- 深度限制：`PI_SUBAGENT_MAX_DEPTH`（默认 2），到顶把 `subagent*` 工具从子进程摘掉
- 并发闸：`PI_SUBAGENT_MAX_CHILDREN`（默认 4），每进程一个计数器
- 通道分流：团队按 `channels` 声明（`terminal` / `voice`）出现在对应端
- 两个随包团队：`pi-dev-team`（侦察→规划→实施→审验）、`gstack`（审查与发布把关）
- `agents-team` 技能：教用户接入与维护自己的团队
- 项目文档体系：`README.md` 入口 + `docs/索引.md`（机制地图）+ `docs/待办.md`
- `.learnings/` 分三类记账：`LEARNINGS.md`（经验）/ `ERRORS.md`（事故现场）/ `FEATURE_REQUESTS.md`（能力诉求），领域由 `taxonomy.json` 的 `prefix_map` 声明，`INDEX.md` 由脚本生成

### Changed（2026-10-27 `subagent_status` 的显示：字形 + 序号 + 排序）

设计评审（critique-reviewer / designer / gstack-designer）后的最小实现 —— 只改文本输出，不动 TUI：

- **状态改用 1 列字形**（`●` 运行 / `◐` 卡住 / `✓` 完成 / `↻` 恢复 / `✗` 失败）。实测这五个都是 1 列宽，换 emoji 人头会崩对齐：`👨‍💻` pi 算 2 列，但终端不支持 ZWJ 时会渲染成 4+ 列
- **每任务压成 2–6 行**（原 4–5 行）：状态/序号/名字/耗时/动态尾部/sessionId 合并到一行；**后台**完成的任务不再挂「续跑」长命令（前台保留 —— `cwd` 在别处没有第二次出现，而它不一致会让 `subagent_continue` 静默开空会话）
- **批内序号**取自黑板槽位（`worker#2` → `2`），同批两个 `worker` 靠它区分
- **动态尾部按状态取**：运行中显示 `lastTool · 轮/工具`，卡住显示 `idle 时长`，失败显示 `stopReason`
- **排序改成「卡住 > 运行 > 已结束」**：原来只按 `updatedAt` 倒序，一条静默 80 分钟的任务会沉到列表底部 —— 而它恰恰是唯一需要人动手的那条（真机验过）
- 「范围」行只在声明过或还在跑时出现，不再给二十条历史重复同一句「未声明（无限制）」

**没做的**：动画。它表达的是「UI 在刷新」不是「agent 在干活」—— 卡死的进程动画照样转，正好是我们最不该给的假信号。真信号是内容在变（`lastTool` / 轮次 / 耗时）。

#### 台账按会话隔离（新会话不再看到上个会话的历史）

`subagent_status` 现在默认**只显示本会话派出的任务**，`all: true` 才看全量 24 小时台账。

起因：台账是全局的（`~/.pi/agent/subagent-runs/`）、24 小时、跨进程跨项目。重开一个窗口，
`status` 会显示上个会话的 108 条完成 + 5 条失败 —— 那些失败大多只是角色名拼错，早没意义了。
它回答的应该是「**我**这次在等哪些活」，不是「这台机器今天跑过什么」。

实现：`RunRecord` 加 `parentSessionId`（派活时从 `ctx.sessionManager.getSessionId()` 取），
`filterRunsForSession()` 纯函数做过滤。两条边界：
- **拿不到 parentId 时全留** —— 非交互运行没有 `sessionManager`，返回空会让人以为派活失败了
- 老记录没有这个字段，于是被滤掉 —— 不是 bug，是免费的历史清理

#### 对抗验收抓到的两个真问题（已修）

`verifier` 复检这批 diff 时报出：

1. **回归**：「范围」行的条件写成了 `scope || stuck.stuck`，而 `stuck` 是 `running` 的**真子集**（`isStuckNow` 第一行就挡掉非 running）—— 于是**健康在跑、未声明 scope** 的任务整行消失，而 README 还承诺它会显示。修成 `scope || status === "running"`。
2. **排序零回归保护**：`tests/` 里没有任何断言覆盖排序分支，`mutation-check` 也没锚点 —— 删掉那行不会有测试变红。

为此把逻辑抽成 `render.ts` 的纯函数（`sortRunsForDisplay` / `renderRunHeadRow` / `shouldShowScope` / `renderStatusBlock` / `renderStatusHeader` / `filterRunsForSession`）：不抽就只能写污染生产台账的测试。新增 `tests/status.test.ts`（26 例）与 M40–M50 十一条变异锚点（含三条抽纯函数之前**全部存活**的：去 agent 名 / 去后台判据 / 把 `all` 写死）。

### Changed（2026-10-27 三视角裁决：做 3 件、关掉 6 条门）

`security / product / backend` 三视角审「P0 的待决清单」后：

- **修失败分类**（唯一被真实使用观测到的失败）：5 条 failed 全是「角色名猜错」，台账却一律写 `stopReason: early-exit` —— 具体原因只在 `.out.json` 里。改成 `unknown-agent` / `cwd-missing` / `children-limit`
- **卡死检出加跨进程留痕**：`run.stuck` 写进活动流。`sendMessage` 在无 UI 会话（`pi -p` / 定时任务）里可能没人消费，嵌套时也只到本层 —— 现在至少事后能在时间线里查到
- **stale 降级保留卡死痕迹**：`stopReason` 变成 `stale·曾检出卡死`。状态名 `failed` 的语义是「任务失败」而不是「卡住了」，而第一次告警没人消费时，这是唯一的残留信号
- **README 降级定位**：写清写范围闸「**不是安全边界**」—— 台账任何同 uid 进程（含带 bash 的子 agent）都能改，它是协调用的提醒，不做隔离也不做认证
- **`docs/已知问题.md` 新增「确定不做」节**：跨进程推送卡死告警 / 台账 HMAC / 大小写折叠 / 行为级守卫 / 抽 `preDispatchGate` / `dispatch.py` 对齐 —— 六条各自带「重开需要什么证据」。并记下 product 的警告：这 9 条里 7 条的读者只有维护者自己，是「机制审机制」在自我供料
- **复核后的修正（qa + security 各抓到硬伤）**：
  - **撤回 `stale·曾检出卡死`**：`stuckAt` 是**续跑继承**的，分不清哪一轮卡过（会把上一轮痕迹算到这一轮）；而分类 token 里塞中文会让 `=== "stale"` 这类判断静默落空。`stuckAt` 本来就落盘、`subagent_status` 已有「曾卡住」行 —— 纯冗余 + 第二个真相源
  - **补断言**：三处失败分类 + `run.stuck` 原本**可删而全绿**（改的是可观测性字段，不改变控制流）。两头各钉一环：`persistEarlyFailure` 存值（局部契约）+ `wiring` 守卫三处传的是具体原因（接线）。四个变异逐个验证全杀
  - **改掉文档里一句假话**：「`mergeFeeds` 已在同一视图里查到调度 tick」—— 那个视图生产代码里**不存在**（只有 `verify-gates` 和手工 `jq`）
  - **HMAC 那条理由重写**：原文「密钥必须同目录」是个**假设被当成事实**；改成分三支（同目录 / env 注入 / Keychain）并补回触发信号；「24h 全拒」也只是策略选择，不是必然
  - **README 补「篡改是静默的」**：删台账条目 → 占位凭空消失 → 闸按「没人占」放行；改掉 `writeScope` → 永不拦。原文只说 "no authentication"，读者容易以为「至少会响一声」
  - 方案 §2.4 的 kind 词表补 `run.stuck`；已知问题新增 38（交互侧仍显示「退出码 1」，pre-existing）
- **D1 已验证**：`verify stuck --timeout-ms 300000`（75 秒窗口）跑通 —— `stuckPollMs` 在窗口 ≥60s 时恒为 15s，与默认 5 分钟窗口同节拍，不必真等 5 分钟

### Added（2026-10-27 子代理协作升级 P2：并行结论落盘，原称「共享黑板」）

- **`board.ts`：一人一文件的黑板**。`_board/<runId>/<slot>.md`，每个并行成员只写自己那个文件。**不是一块共享文件** —— 三视角评审 + 实测：8 个并发 `bash echo >>` 在 1KB 干净、≥2KB 时 248/800 坏；8 个并发各 append 一节时「8 个标题全在前 8 行、正文逐行轮转混进 331 行别人的内容」，文件完全合法但归属全错；子 agent 手里的 `write` 是覆盖写，一个 write 就把别人已落盘的节抹掉。一人一文件后三条同时消失
- **注入走已有 prompt 文件**（不新增 flag，静态文本命中前缀缓存）；顺手修了一个真缺陷：原来 `if (agent.systemPrompt.trim())` 才生成 prompt 文件，**没写 systemPrompt 的角色会连黑板约定一起丢**
- **`boardDigest` 按 slot 排自己那节**（不能按角色名 —— 并行批里两个 `worker` 是合法的）
- **`pruneBoards`**：`pruneRunFiles` 对 `_` 前缀是整目录跳过，靠它永远清不到 `_board/`；新增独立清理，判据用**目录内最新文件的 mtime**（往已有文件里写不更新目录 mtime，用目录的会把刚写完的板误删）
- **`bun run verify board`**：报「几个成员写了 / 几个成员」的命中率 —— 这是 P2 唯一依赖模型行为的环节，不当布尔门禁用
- **三视角复审（system-architect / product-reviewer / backend）后的收窄**：
  - **中继改成「指针」而不是「payload」**：不让父 agent 把别人的结论摘进 task（4 成员 × 3 轮 = 12 份拷贝），而是在 task 里写一句「先 read 那个目录」，成员自己读
  - **注入文案诚实化**：并行成员几乎同时启动，开工那一刻板上是空的 —— 原来写「开工前先 read」等于让模型读空目录，还会诱导锚定（对抗式评审恰恰要求互相看不见）
  - **修 `boardDigest` 预算单位错配**（真 bug）：写侧单节 2000 **字符**（中文 6000 **字节**），预算 8192 **字节** —— 先到先得实测 4 人批只带出 1 节，另 2 节静默消失。改成按节均分
  - 删掉 chain 的板路径 `onUpdate`（chain 最终 content 只有 `previousOutput`，那段到不了模型眼前）
  - `readBoard` / `boardDigest` 标为 `@unwired` 并记入已知问题 37（保留理由：踩过 `O_NOFOLLOW`/FIFO/有损文件名/读头部四个坑；下一个 minor 仍无消费者就删）
  - 不加第六个工具、不把 digest 内联进结果（p90 返回体 42KB 已贴 50KB 截断线，尾巴正好被切）
- **中继落地（方案 §2.1 的 Round N）**：`subagent_continue` 新增可选 `board` 参数 —— 传板 runId，工具侧把**别人的结论**（按台账新增的 `boardSlot` 精确排掉自己那节）拼进 task。这是「父 agent 不搬内容」与「成员一定看到」的折中：父只做判断（选谁、回应什么），拼装交给工具。真机验过：verifier 续跑时看到 worker#1 的结论并指出路径写法差异
- **修：缺人时必须点名**（模拟时实测撞到的幻觉源）—— 纯只读角色（`planner` 只有 `read,grep,find,ls`，连 bash 都没有）写不了板，它的结论只在自己的回复里；中继时别人收到的 digest 里没有它，而模型不会说「我没看到他的意见」，会顺着 task 暗示**自己编一份**（实测：reviewer 声称「planner 的方案已解决两个风险」，而板上根本没有 planner 的文件）。`boardDigest` 新增 `expectedSlots`：缺谁就点名「以下成员没有提交结论，不要假设他们的观点」。注入文案也补了「只有 bash 就用 `cat >` 重定向；两者都没有就跳过写盘」
- 测试 256 例、变异 35 个（M30–M35）
- **代码审（qa + backend）抓到的三处事故**：
  - **`bun test` 在 HEAD 上是红的**（一条新断言写成了写入顺序，而 `readBoard` 按文件名排序）—— 提交者用 `bun test | tail -2` 只看到 expect 计数，`0 fail` 那行被截掉了
  - **`mutation-check` 没有基线闸**：基线红时任何变异都被那条红测试「免费杀死」，35/35 毫无意义。已加：基线不绿直接 exit 3
  - **`boardDigest` 两个记账 bug**：① 漏记截断后缀 `" …"` 的 4 字节 → N≥18 时超预算（实测 N=31 超 54B）；② 均分是硬上限不退余量 → 「10 字节 + 6000 字节」时短节白占 4000 字节，实测浪费 49.8%。改成「剩余预算 ÷ 剩余节数」+ 记实际拼接字节。修后 1–40 节全部 ≤ 8192，长节从 4039B 拿到 8090B
- **security + qa 代码审后的修正**：
  - **`_board` 自身是软链时越界递归删**（实测：`_board -> victim` 时 victim 里的目录被 `rmSync` 整棵删掉）。`ensureBoard` / `pruneBoards` 各加一道 lstat 闸
  - **读侧 round-trip 断裂**：`readBoard` 拿文件名反推 slot 再走 `slotFile()`（消毒有损）→ 子 agent 自己起的中文文件名静默读不到。改成直接读 readdir 拿到的文件名
  - `slotFile` 有损消毒会撞车（`审查员#1` 与 `审查者#1` 都变 `___#1`）→ 有字符被替换时补短 hash
  - `boardRunId` 续跑不继承（与上一轮 `writeScope` 同一个坑）
  - 读超限时改成读**头部**（黑板是结论文档、结论在前；feed 才是时间线读尾部）
  - `ensureBoard` 显式 `chmod 0700`（`mkdirSync` 的 mode 只在创建时生效，而 `healRunDirPerms` 不递归）
  - 读文件改用 `O_NOFOLLOW` 一次打开 + `fstat`（`lstat`→`stat`→`read` 三趟之间目标可被换成 FIFO，`readFileSync` 会永久阻塞）
  - 补接线守卫（6 处接线全删原本 233 条全绿，第三次复发）；补读侧断言（排序 / 尾部读 / 常量绑死 / 空节 / 越界删）；emoji 用例从 1999 条恒真断言瘦到只查末尾

### Added（2026-10-27 子代理协作升级 P1：活动流）

- **`feed.ts` 活动流**：`subagent-runs/_feed.jsonl`，append-only、只记**状态迁移**（`run.start` / `run.end` / `gate.reject`），不记工具与消息事件 —— `message_update` 是流式 delta，按事件落盘会每 token 一行。`_` 前缀已被 `pruneRunFiles` 保护、`healRunDirPerms` 自动 0600
- **两源归一**：`normalizeEntry` 把调度层的 `{type, action, target_id, cost_tokens}` 拼成 `<domain>.<verb>`（那边零改动），`mergeFeeds` 按 `timestamp` 归并成一条时间线。**不物理合并文件** —— 三视角评审：本仓是发布包、两边需要相反的保留策略、量级差 15–60 倍
- **`bun run verify feed`**：真机断言一次派活留下 start/end、同 runId、时序、4KB 行长、跨源合并正确
- 四条不变量进 `bun test`（行完整性 / 计数守恒 / 追加不覆盖 / `timestamp` 齐备），变异 M22–M24 钉住覆盖写、漏换行、丢 timestamp
- **多角色复检（security / platform / qa）后的修正**：
  - `_feed.jsonl` 加**软链闸**（同 uid 可预置软链把活动流引到任意可写文件；`errlog.ts` 早有这道闸，feed 漏了）
  - 异常路径在 `finally` 里补 `run.end` —— 否则抛异常时永久留下一条悬空 `run.start`，读者会当成「还在跑」
  - `readFeed` 判 `isFile()`（对 FIFO 调 `readFileSync` 会永久阻塞）+ 超 8MB 只读尾部
  - 跨源域名隔离：调度侧的行不能冒充 `run.*` / `gate.*` / `batch.*`
  - 控制字符扩到 C0/C1（含 ESC）—— 这些字段会被人类工具直接打印
  - 执行侧不再填 `costTokens`（那是上下文占用，不是成本）
  - `gate.reject` 60 秒内折叠（主 agent 重试会灌满不轮转的文件）
  - `verify feed` 用 sessionId 绑定本次派活（原来只看时间窗，别的进程写入会造成假绿）
  - `tests/wiring.test.ts` 补活动流接线守卫；补 7 条复检指出的空断言；变异扩到 M29

### Added（2026-10-26 子代理协作升级 P0）

- **写范围闸 `writeScope`**：并行批（含 chain 同一步的成员）里任意两个任务的路径前缀重叠时，**派活前拒绝**并报出「谁与谁、撞在哪个路径」。重叠判定卡在 `/` 边界（`src/auth` 撞 `src/auth/login.ts`，不撞 `src/authx`）；不同 `cwd` 的两个任务永不互比（两个仓库可以都有 `src/auth`）；scope 里出现 `..` 一律归一成「整仓」（否则会变成一条恒不触发的声明）；`writeScope` 被传成字符串时按「未声明」处理，不按字符迭代。未声明 scope 的任务不参与判定，由 `subagent_status` 标 `范围: 未声明（无限制）`。三处入口都接（并行批 / chain **进门预检** / background 入口），漏掉 background 那处会让被拒批次静默消失
- **卡死检测**：台账记 `lastEventTs` 与 `idleWindowMs`，`subagent_status` 对有活没干完、且无工具在跑、且静默超过窗口的任务标 `[stuck] · 已 idle 6m`。窗口复用超时续命的比例 `min(5 分钟, timeoutMs/4)`；只标记不杀，仍可 `subagent_continue`
- **跨批次写范围闸**：同批次的闸只能看这一次派活内部。现在派活前还会比一遍台账里 `status === "running"` 的声明（另一批、另一个终端会话），重叠就拒绝并报「谁占着、占了多少分钟」。数据源就是台账，不另建注册表；闸只在本批任何成员 spawn 之前判一次，所以不会被自己第一步挡住。single 模式也支持顶层 `writeScope`。已知上限：两批在同一事件循环间隙内发起时（TOCTOU）都会放行；`subagent_continue` 故意不过这道闸（续跑的就是占位那条任务）
- **卡死主动告警**：检出即 `sendMessage` 推给主 agent（每任务一次，不刷屏），不用等谁去 poll `subagent_status`。根因是卡死期间没有任何事件、`syncRun` 不会被触发——必须自己起定时器，这正是「卡死看不见」的机制原因
- **「曾卡住」留痕**：`stuckAt` 落盘，任务收尾后 `subagent_status` 仍显示 `曾卡住: 5m 前检出`
- **`timeoutMs` 加了 `minimum: 1`**（三个 schema：任务级 / 批级 / continue）：0 或负数会让静默窗口变成 0，任何刚起步的任务立刻被判卡死
- **判据补一条「已有产出」**：真机撞到——`timeoutMs: 12000` 时窗口压到 4 秒，子进程冷启动（spawn + 首个响应 3–10 秒）被报成卡住（0 轮 0 工具）。冷启动不是卡死，真起不来归超时/启动失败
- **拆出 `scope.ts` / `stuck.ts`**：写范围闸与卡死检测原来会分别堆进 `agents.ts` 和 `runs.ts`/`index.ts`。`index.ts` 已 2600+ 行，新能力一律独立成模块，入口只留接线
- `scripts/verify-gates.ts`（`bun run verify stuck|cross`）：把两道闸的真机验证做成可复跑的工具 —— `stuck` 用 `SIGSTOP` 冻住真子进程的进程子树造真实静默（不用等 5 分钟，窗口随 `--timeout-ms` 缩放），`cross` 起两个独立 pi 进程争同一块路径。**不进 `prepublishOnly`**：它烧 token、每个用例 1–3 分钟，而门禁要能跑在每次提交上
- **四视角对抗复检（security / system / platform / QA）后的修正**：
  - scope **绝对化**再比较 —— 之前 `["src/auth"]` 与 `["/repo/src/auth"]` 永不重叠，而模型最自然的写法就是从工具结果里抄绝对路径；这是**所有平台**的静默放行，不只 Windows
  - **chain 单角色步也能声明 `writeScope`**（之前结构上不支持，等于「按拒绝文案说的改成 chain 两步」反而绕开闸）
  - 任务摊平抽成 `collectScopedTasks`（纯函数）—— 它原来在 `index.ts`，函数体换成 `return []` 后 188 条测试全绿
  - holder 侧坏 `writeScope` 按**整仓**占位（判定不了就当他占着一切），之前是「坏记录能把自己的占位洗掉」
  - `readRuns` 读不到时 `activeScopes()` 返回 `null`，跨批闸据此**拒**而不是放行（契约要求闸类 fail closed）
  - `readRuns` 的僵尸降级对**有工具在跑**的记录用更宽上界 —— 长构建期间 `updatedAt` 冻结，按 90 分钟判会把活着的任务降级成 stale，它的跨批占位随之消失
  - 告警里的 `lastToolDone` / `agent` 压成单行 + 截断（子进程可控字段会进一条**开新轮**的消息）
  - `notifyStuck` 随 `session_start` 重绑、`session_shutdown` 置空（`/new` 后旧 runtime 的 `pi` 已作废）
  - 跨批闸拒绝时写 `_errors.log`（`scope-gate`），不再「拒了但盘上无痕」
  - `prepublishOnly` 串上 `mutation`；mutation 收到 SIGINT/SIGTERM 也会还原源码
- `scripts/mutation-check.ts` 支持逐条指定被变异文件（新增 M12–M21：写范围边界、卡死窗口、忙碌豁免、闸调用点被摘、续跑丢 scope、跨批 cwd 分组、监视器去重、监视器没挂上），并修掉「只还原 agents.ts」导致的多文件变异残留
- `tests/wiring.test.ts` 接线守卫：`index.ts` 是扩展入口，import 它会注册工具，纯函数测试碰不到它 —— 删掉一处闸调用时 154 条测试原本会全绿。现在源码计数守「三处闸 + 两处 scope 透传 + 卡死两字段」，变异 M15 / M16 证明确实抓得住

### Fixed（2026-10-25 五轮对抗审查）

- **被信号杀死的子进程曾被判成「成功」**：`close` 回调拿 `code ?? 0`，而 SIGTERM/SIGKILL/OOM 时 `code` 是 `null`。`session_shutdown` 杀子进程时这条路径必被触发——被自己杀掉的子任务会在台账里留下「完成」
- **中文输出会静默丢整条消息**：解析子进程 stdout 用 `data.toString()`，按各自 chunk 独立解码，汉字落在 64KB 边界被切成两半 → `U+FFFD` → JSON 解析失败。改用 `StringDecoder`
- **`PI_TASK_ORIGIN` 写错时整族工具静默消失**：`"Voice"` / `"voice "` 会让所有声明 `channels` 的团队被滤掉，连 `status/collect/continue` 都不注册。改成归一化 + 非法值报错
- **SIGKILL 门禁用 `proc.exitCode` 判断进程组**：detached 组里子进程退了、孙进程还活着时会跳过强杀 → 孤儿 + `await` 悬挂 → 槽位永久泄漏
- **`Promise.all` 一个任务失败会弃掉兄弟结果**：改用 `allSettled`，跑完再抛第一个错
- **`--model` 指向扩展动态注册的 provider 时子 agent 偶发 `Model not found`**：`pi --model X` 在扩展注册前解析，`stripDynamicProvider()` 把 `*-hr` 降级回源 provider。剥离下沉在 `buildChildArgs`（`--model` 的唯一出口），调用方漏剥不再等于派活全挂；顺带修掉传 `undefined` 时的 `TypeError`（少判空）
- **续跑会覆盖原会话的 `.out.json`**：一次 `children-limit` 就能把原始结论永久冲掉。改成按 attempt 分文件（`.a1` / `.a2`），历史都留着
- **`sessionExists` 不校验 cwd**：pi 按 cwd 分目录存会话，全局搜会让「A 目录能续的 id」在 B 目录也判定存在 → pi 静默开空会话（失忆）
- **`subagent_collect` 只收 background + 10 分钟窗口**：想找回一次前台失败的结果永远捞不到。改成最近 1 小时内本进程派过的，不分前后台
- **`deliveredSessions` 只增不清**：键用 `sessionId`，续跑复用 → 后台失败后续跑成功的结果**永远推不回来**。改成 `sessionId#finishedAt`
- **台账与 `.out.json` 是 0644**：多用户 Linux 上完整输出全机可读。统一 0600、目录 0700
- **`emitUpdate` 每条事件全量重序列化**：26 轮的长任务后段 O(n²) 卡顿。节流 500ms + 收尾 force

### Changed

- **工具与模型默认继承 pi 的配置**：角色不写 `tools:` 就走 `defaultTools` + 已装 MCP；不写 `model:` 就跟派活方的模型。只有刻意收窄的角色（只读的 reviewer / verifier / scout / planner）才声明白名单
- **扩展拆成七个文件**（`index` / `agents` / `result` / `runs` / `render` / `notify` / `errlog`），依赖单向无环。官方契约的分层（行为 / 渲染 / 状态 / 通知 / 清理）在文件层面落地
- 新增 `session_shutdown` 幂等清理：杀子进程组 + SIGKILL 升级 + 删临时文件
- 新增机制错误日志 `subagent-runs/_errors.log`（1MB 轮转留三代），只记「扩展自己出错」，业务失败仍走台账
- 新增 `bun run typecheck`：基线是 `extensions/subagent` 下 0 错误

### 索引拆两个文件

`agents/index.json` 进包，只含包里真有的团队；`agents/index.local.json` 装本机私货团队，`files` 白名单不含它。加载时 local 覆盖 public，自用行为不变。

拆的理由：一个文件既发布又装 20 多个私货团队，等于每次 `npm pack` 都把这些团队的名字、title、description 一起发出去（实测 15.8 kB，21 个团队没有目录、44 条 roleTools 指向不存在的角色）。拆开之后不依赖「发版时记得清理」。

`check-agents` 同步加双向闸门：公共索引的团队必须在 `files` 里，本地索引的团队不能在 `files` 里。

### 设计取舍

- **工具与模型默认继承 pi 的配置**：角色不写 `tools:` 就走你的 `defaultTools` + 已装 MCP；不写 `model:` 就跟派活方的模型。只有刻意收窄的角色（只读的 reviewer / verifier / scout / planner）才声明白名单，代价是拿不到 MCP——这是有意的（审查角色不该能开浏览器）
- **角色名容错**：`team/role` 与 `team-role` 两种写法都能解析，前缀形式只认最长团队名且**不回退**——回退会静默派给错误团队的角色
- **白名单默认收窄**：没配 `tools` 时给 7 个基础工具，不是默认全量。递归能力必须由角色显式申请
- **硬超时看进展**：撞墙钟时如果还有工具在跑或最近有事件，最多再续 3 轮；纯 wall-clock 会硬砍有进展的长任务
- **零第三方依赖**：五个宿主包全在 `peerDependencies`

### 首发说明

首个可发布骨架。API 在 `0.1.x` 期间仍可能 breaking。
- **第三轮复检打回的 P1**：后台崩溃兜底里的 `discoverAgents` 跑在 `.catch()` 内、无保护 —— 畸形索引（`{"teams":{"x":null}}`）让它自己抛 `UNHANDLED_REJECTION`，`.out.json` / `onTaskDone` / 通知全部不执行（改动前这条路径是无条件写的）。已包 `try/catch` + 登记 `crash-discovery` stage，回落值与内层同口径（带斜杠原样 / 裸名补 team 前缀）。M164 钉住它。
