# pi-guild — 开发约定

给 pi 装一队可观察、可续跑的子智能体。本文件只写长期有效的红线与验证方式；实现细节看 `README.md` 与代码注释，机制地图看 `docs/索引.md`。

## 代码在本仓，数据在旧仓

本仓是公开仓，也是**唯一代码源** —— 改代码、跑闸门、发 npm 都在这里。

`../pi-agent-teams` 私有、没有 remote，只当**数据源**：14 个私货团队、`docs/`、`.learnings/` 留在那儿。本仓的 `docs` 与 `.learnings` 是指回去的软链 —— 读得到，写也落那边，**不要在新仓另建副本**，两份必然漂。

`agents/` 下 11 个公开团队是真目录；其余 14 个是软链，`git ls-files` 看不见。判断「公开了哪些」用 `git ls-files agents/`，不要用 `ls`。

## 本仓即运行时

本仓不是普通库：本机 pi 的团队目录、`subagent` 扩展、`agents-team` 技能直接指向这里，中间没有安装层。**改这里的文件就是改本机运行时。**

1. `agents/*.md` 是数据，改完**下一次派活即生效**，包括已经开始的主会话 —— 没有「重新加载」这一步能拦住。
2. `extensions/*.ts` 是 ES 模块，改完**必须开新会话**，`/reload` 不会重新 import。改坏了 `subagent` 工具会注册失败，终端和语音两个端一起失去派活能力：先 `bun test`，再开新会话真派一次。
3. **本机看不到发布产物。** 本机没装包，只走上面那几个目录，所以「本机跑得通」证明不了「别人装得上」。数包内容用 `npm pack --dry-run --json`，或装到别的 agent 目录里试。
4. **不要为了让本机跑通去改包内的角色或技能，反之亦然。** 自用与发布共用同一份源，见红线「自用源不能兼发布源」。
5. 哪几个目录挂在 pi 上、各自何时生效，见 `docs/索引.md`。

## 红线

| 不许 | 为什么 |
|---|---|
| `dependencies` 里加任何第三方包 | 零依赖是这套代码的卖点，也是它能在任何 pi 环境里跑起来的原因。五个宿主包全在 `peerDependencies` |
| 角色 md 里写本机私有 `model:` 或具体 `mcp__*` | 角色应当**继承** pi 的配置：不写 `tools:` 就走 `defaultTools` + 已装 MCP，不写 `model:` 就跟派活方的模型。写死等于把本机配置塞进包里，别人装上就是 `Model "..." not found` 或引用不存在的 server |
| 把团队全塞进 `files` | `agents/` 里有业务私货。发布只带白名单里的团队 |
| 往 `agents/index.json` 写本机私货团队 | 那个文件进包。私货团队名/title/description 就是一份业务地图。它们属于 `index.local.json`，且 `check-agents` 会双向校验两个文件别串门 |
| 给包内团队写「团队级冻结」语义 | 会挡住「给包内团队加一个自己的角色」。用整目录拷 + 混血告警替代 |
| 改 `spawn` 段时只看包内两个团队 | 那是全局改动，本机全部团队的行为都会变。必须附一份既有团队的退化清单 |

## 改代码的纪律

1. **先分清改的是数据还是代码** —— 两者的生效时机不同，见「本仓即运行时」。
2. **改 `spawn` 段（深度/宽度/工具/env）必须有断言。** 这块的失效是静默的：限制写了、恒真、没人发现。`resolveChildTools`、`ChildSlots`、`childEnv` 抽成纯函数就是为了能被断言钉住。
3. **断言要能被打死。** 加断言后跑 `bun scripts/mutation-check.ts`。存活（exit 1）= 断言是空的，比没断言更坏；锚点过期（exit 2）= 脚本没跟上代码，更新 `from`/`to` 字符串。**改动了被变异覆盖的代码段，必须同步更新锚点**，否则这条保护悄悄失效。
4. **改行为 → 真机验一次。** 单测过 ≠ 行为对。派一个真实子 agent 看输出。
5. **验证前先问「我跑的是新代码吗」。** 进程启动时间早于文件 mtime = 跑的是旧版。
6. **写或改扩展前对照官方契约** —— pi 安装目录下的 `docs/extensions.md`，核心是「Follow the extension contracts」。三条最容易踩：闸类 handler 无法判定时要 fail closed；行为不许依赖渲染（`!ctx.hasUI` 只能拒真正需要交互的那个工具，拒整族会让 `pi -p` / JSON 模式全失能）；`session_shutdown` 要幂等清理（取消 / `/reload` / 会话替换 / 退出收敛到同一条路径）。本仓的对齐状态与有意偏离见本节后面的「与官方扩展契约的关系」。

## 推送前

**推之前逐条看要推什么。** `git log --oneline origin/main..HEAD` 打出来的必须是清单，不是数字 —— 同一个仓常有别的会话 / 子 agent 在干活，它们的提交会在这几分钟里落进 `main`。只数条数（「待推 23 个」）等于把没验过、也不属于本批的东西推上公开仓。

确认三件事再推：①清单里每一条都是本批的（不是就停下来查它是谁、验没验过）；②HEAD 是本批的最后一个提交（不是就说明别人插在后面）；③`bun test` / `typecheck-gate` / `check-docs` 跑的是**当前 HEAD**，不是合并前那个。

## 界面文案与对外产物

1. **给用户看的文案一律三语，默认中文。** 写法固定为 `t(简体, 繁體, English)`（`extensions/subagent/lang.ts`），语言由 `PI_SUBAGENT_LANG=zh|zh-Hant|en` 选，非法值落回 `zh`。不引 i18n 库、不做资源文件、不做 locale 探测与复数规则 —— 这一层要的是「确定」，不是「能无限扩展」。
2. **语言读在调用点，不存模块级常量。** 显示语言是偏好，不是 `MAX_DEPTH` 那类进程级不变量；同 `overflowLimit()` 的先例。存成模块级会让 EN 路径只能靠起子进程才测得到。
3. **范围只到「屏幕上看得到」那层**：footer、状态行、结果摘要、桌面与跨端通知。模型侧（工具描述、错误消息）与诊断类文案保持中文 —— 前者的读者是模型，后者的读者是排障的人，都不是外部用户。
4. **对外产物不写决策者叙事。** CHANGELOG、README、源码注释只写结论与理由，不写「谁拍板」「谁的原话」。CHANGELOG 是唯一不看 diff 就能读的历史，它要回答「改了什么」，不是「谁的决定」。

## 与官方扩展契约的关系

官方契约在 `pi-coding-agent/docs/extensions.md` 的 "Follow the extension contracts"。对齐状态：

| 契约 | 本项目 |
|---|---|
| 工具四要素 + `details` | ✅ |
| `execute()` 失败用 `isError: true`，不假装成功 | ✅ 统一走失败通道，结果里带可续跑的 `sessionId` |
| 大结果截断 + 告诉模型去哪读完整 | ✅ 50KB 截断 + `.out.json` |
| 状态落点（`details` / `appendEntry` / `sendMessage` / 外部存储） | ✅ 外部存储 `subagent-runs/` |
| 行为与渲染解耦 | ✅ 渲染层抛错被 `safeNotify` 兜住 |
| `session_shutdown` 幂等清理 | ✅ 杀子进程 + 删临时文件 + 停轮询，`shuttingDown` 幂等 |
| 闸类 fail closed | ✅ 项目团队确认在无 UI 时拒绝，不是跳过 |
| 工具族 `namespace` | ✅ 五个工具同 `subagent` 命名空间 |
| `annotations` | ⚪ 不声明（默认非只读 + 可能破坏 + 开放世界，对 spawn 进程烧 token 的工具有利） |
| `outputSchema` / `structuredContent` | ⚪ 不做，脚本调用方为 0 |

**一处有意偏离**：`background: true` 在无 UI 会话（`pi -p`、定时任务）里硬拒。官方要求非交互模式也保持可用，但 `pi -p` 的运行时在 prompt 返回后即销毁，`.out.json` 没人写、`sendMessage` 失效 —— 派出去只会烧 token 然后结论消失。**只拒 `subagent` 的 background 参数，`subagent_status` / `subagent_list` / `subagent_continue` 在无 UI 下照常工作。**

## 验证方式

```bash
bun test                      # 单元测试（契约级，不测实现细节）
bun scripts/mutation-check.ts # 用变异证明断言真的抓得住
bun scripts/check-agents.ts   # 发布前门：model / mcp__ / roleTools / SKILL.md
bun run typecheck             # 全量 tsc（typescript@5.9.3）；人看的时候用
bun run typecheck-gate        # 发布门：只判 extensions/subagent 下 0 错，prepublishOnly 第一道
bun run check-docs            # 文档与代码一致性：Module map 行数、索引覆盖、函数名、环境变量
bun run usage                 # 角色使用率：区分真活与探针，看哪些角色从没被派过
```

`typecheck` 的价值不是「全绿」——`tests/` 与 `scripts/` 有一批报错来自缺 `@types/node`（项目零依赖，不装；**具体条数跑一次就知道，别写死**）。判据是 `extensions/subagent/` 下有没有错误：那道闸 2026-10-25 一开就抓出四个从不报错的真 bug（`agentSource` 漏了 `"package"`、`makeDetails` 两处 curried 误用、一个 return 缺 `details`）。

**发布看的是 `typecheck-gate`，不是 `typecheck`。** 它堵的是四条实测出来的假绿路径：

1. **没编却报 0 错** —— tsconfig 被改坏（`include` 指向不存在的路径）时 tsc 只吐一条 `TS18003`，一个文件都没检查。所以先用 `--listFiles` 证明它真编了 `extensions/subagent/index.ts`。
2. **`@ts-nocheck` / `@ts-ignore`** —— 加在文件头，整个文件跳过检查，闸照样印 ✓ 且 tsc 输出里没有任何痕迹。扫源码直接拒（`@ts-ignore` 一并禁：会自检的兄弟 `@ts-expect-error` 严格更好）。
3. **编译器版本漂移** —— `bunx tsc` 会拉到最新 major（实测 7.0.2），同一份代码在不同 major 下报不同的错，门禁忽严忽松比没门禁更坏。版本钉在脚本里，且跑前断言 `tsc --version` 真的是那个版本（bunx 共享缓存被换时 spec 照样解析成功）。
4. **输出被 `maxBuffer` 截断** —— 默认 1MB，tsc 全量输出已 180KB 且 `index.ts` 在 99% 处，再涨几倍就把尾部错误行切掉、留一段「有文件、没错误」。开 64MB 并读 `r.error`。

`check-agents` 在发布前必须过。它报错说明源 md 没清洗 —— 但**不要直接改源 md**：这个仓同时是自用源，删 `model:` 会改掉本机子 agent 的模型。要么打包时生成 dist，要么接受包内角色走默认模型。

## 角色与团队

- 团队 = `agents/<team>/` 一层子目录，扫描器只下潜一层。
- 覆盖粒度是**角色**（`team/name`），不是团队。混合来源的团队会打 warn。
- 团队自带 `skills/` 跟着角色文件走，派该团队成员时自动 `--skill` 挂载，不要注册成 pi 的全局 skills。
- `channels` 决定团队在哪个端可见（`terminal` / `voice` / `mobile`）。判据是 `PI_TASK_ORIGIN`，**不是** `PI_CHANNEL`（后者五个值，会把飞书/微信桥一起藏掉）；漏写 `mobile` 的后果是**整族工具不注册**（网关派活的 origin 就是 `mobile`）。

## 发布

见 `CHANGELOG.md` 与 `README.md`。`0.1.x` 期间允许 breaking；转 `1.0.0` 的条件是工具参数连续两个 minor 没变。
