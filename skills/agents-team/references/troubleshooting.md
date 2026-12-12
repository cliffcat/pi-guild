# 常见坑（按严重度排）

## 1) `origin` 不能拿 `PI_CHANNEL` 兜底 —— 线上功能回退级

`PI_CHANNEL` 不止 voice / terminal：

| 来源 | 值 | 状态 |
|---|---|---|
| 飞书桥（你的桥脚本） | `feishu` | 常驻 |
| 微信桥（你的桥脚本） | `wechat` | 常驻 |
| 网关（手机端 / 云电脑） | `mobile` | 常驻 |

若写成 `PI_TASK_ORIGIN || PI_CHANNEL || "terminal"`，两个桥的 origin 就成了 `feishu` / `wechat`，索引里标 `["terminal"]` 的团队**全被滤掉**。

**同一个坑反向也成立**：`channels` 漏写 `mobile` 时，网关派活（`PI_TASK_ORIGIN=mobile`）会连**整族工具都不注册**（`shouldRegisterTools(0)` 为假）—— 表现是「扩展好像没装」，比返回 Unknown agent 更难查。2026-12-12 实测：25 个团队 `channels` 全是 `["terminal","voice"]`，语音端切网关后派活入口直接消失。

**症状**：`subagent` 返回 `Unknown agent: "x" … Available: none`，`subagent_list` 返回「没有匹配的团队。」——像团队不存在，实际是被过滤光。

**正确写法只有一种**：

```ts
const origin = process.env.PI_TASK_ORIGIN || "terminal";
```

`origin` 与 `channel` 正交：前者是「任务从哪来」，后者是「我是谁（`send_to_channel` 的 from）」。

**守护测试**：`env -u PI_TASK_ORIGIN PI_CHANNEL=feishu pi -p …` 必须仍看到终端团队数（见 `verify.md` ③）。

## 2) 不能 `setenv` 做进程级 origin

主 app 里那种进程级 `setenv(...)`（路径隔离模块里的写法），会波及 app 的**所有**子进程：

| 文件 | 怎么拿环境 | 现在的结果 |
|---|---|---|
| 后台反思模块 | 自己拼：`ProcessInfo.processInfo.environment.merging(["PI_CHANNEL": "terminal"])` | 不设 origin → 兜底 terminal |
| 故障转移模块 | 直接继承：`var env = ProcessInfo.processInfo.environment` | 不设 origin → 兜底 terminal |

两者都落回 terminal 是**想要的**——后台反思、故障转移不该看到生活类团队。进程级 `setenv` 会让它们都拿到 voice，破坏这个行为。

**只改主 app 拉子进程那一处的 spawn env**。

## 3) `channels` 写成字符串 → 权限静默放宽

`"voice,terminal".includes("terminal")` 为真，`"terminal-only".includes("terminal")` 也为真。

代码用 `Array.isArray` 挡住：非数组按「未声明」处理 → **全渠道可见 + warn**。写错不报错，只是权限范围悄悄变大。

## 4) `channels: []` 与不写等价

`agents.ts:281` 把 `channels.length === 0` 也按未声明处理 → **全渠道可见**，不是「谁都不给看」。

想临时藏起一个团队，只能改目录名或挪走文件。

## 5) 索引合并漏字段 → 配置静默失效

`discoverAgents` 合并 user 级与 project 级（`.pi/agents/index.json`）两份索引时，必须逐字段显式写出：`version` / `teams` / `loose` / `roleTools`。

曾漏掉 `roleTools`，表现是「索引里配了白名单但完全不生效」——角色照旧拿全套工具，零报错。靠打点 `keys=version|teams|loose` 才看出来。

合并还是**按团队整对象替换**：项目里给同名团队写一条不带 `channels` 的元数据，就抹掉 user 侧的 `["terminal"]`。

## 6) 坏 frontmatter 会拖垮整个扩展加载

历史行为：`parseFrontmatter` 抛错时整批失败——一个角色都不留，`subagent` / `subagent_list` 全废。现在每个文件独立 `try/catch`（`loadAgentFile`），坏文件只跳过自己。

两条纪律：

- 别把新加的解析逻辑挪到那个 `try` 外面
- **ASCII 冒号 + 空格**出现在未加引号的 description 里会触发：

```yaml
# 错 → Nested mappings are not allowed in compact mappings
description: 把三大报表: 编制、核对

# 对
description: "把三大报表: 编制、核对"
```

注意**全角冒号「：」不会触发**（不是 YAML 映射指示符），排查时别往那儿找。

检测靠 `verify.md` 的 ⑥ 对账。

## 7) 索引 JSON 写坏 = 全渠道可见

`loadAgentIndex` 读失败一律返回 `null`，`teams` 元数据全丢 → 所有团队退回「未声明 channels」→ 语音端立刻看到全部开发团。症状极隐蔽（不报错）。

所以强制原子写（见 `schema.md`）。

## 8) 别在 `agents/` 根放非角色的 md

`agents/` 根目录每个 `.md` 都会被当成**扁平角色**。放说明书、笔记会污染 `loose` 计数、让 `## 无团队` 段落出现，所有对账数字全对不上。

## 9) 数团队别用 `grep -c "^##"`

`subagent_list` 的扁平角色段落标题也是 `## `（`## 无团队（顶层角色）`）。判据统一用 `grep -cE "^## [a-z]"`。

## 10) `roleTools` 的 key 用 frontmatter `name`，不是文件名

派发、`resolveAgent`、`roleTools` 三处都按 `frontmatter.name` 匹配。文件名改了 key 就悬空，白名单静默失效。

查悬空 key 见 `verify.md` 的 ⑦。

## 11) `open -n` 继承启动者环境

从语音会话里启动调试版 app，即便二进制没改过，也会带上调用方的 `PI_TASK_ORIGIN`。

所以「改之前基线是 10 个团队」这个结论要在**干净的终端**里验，别在语音会话里验。

## 12) 验收时不清 `PI_TASK_ORIGIN`

pi 自己不设也不清这个变量，子 agent 又用 `{...process.env}` 继承。在语音会话里跑验收会带着 voice 得到 12 个团队，看起来像 C1 回归。

验收命令一律加 `env -u PI_TASK_ORIGIN`。
