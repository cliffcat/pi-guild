# index.json 结构与写它的规矩

## 完整形状

```jsonc
{
  "version": 1,
  "teams": {
    "<team 目录名>": {
      "title": "人话名",                    // subagent_list 里显示；缺省显示目录名
      "alias": "短别名",                     // 2-4 字，语音播报念它（「任务已派给 X 去干活」）
      "description": "接什么活 + 不适合什么", // 决定调度准确率，见下
      "category": "engineering",           // subagent_list 的 category 参数按它过滤
      "tags": ["dev"],                     // 自由标签，不参与过滤
      "lead": "<frontmatter name>",        // 团队主理人，仅展示
      "channels": ["terminal"]             // 可见渠道，对照 PI_TASK_ORIGIN
    }
  },
  "loose": { "<顶层角色 name>": { "channels": ["terminal"] } },
  "roleTools": { "<team>/<role name>": "read, grep, find, ls, bash" }
}
```

| 字段 | 漏写后果 |
|---|---|
| `title` | 显示目录名，不影响调度 |
| `alias` | 语音播报会念 `title`（可能带英文，如「gstack 工程工作流」）；写了就念它 |
| `description` | 团队还在，但会被相邻团队抢走任务 |
| `category` | 归入「未分类」，按 category 过滤时查不到 |
| `channels` | **全渠道可见** + 一条 warn（每进程每团队一次） |

## `description` 决定调度准确率

实测 8 题调度测试：`gstack` 一开始没提「安全审计」，OWASP+STRIDE 那道题被另一个架构类团队抢走，得分 7/8；补上独占能力后 8/8。

写法三条：

1. 写**独占能力**——别的团队做不到的那件事
2. 写**不适合什么**——拦住会被强描述吸过来的相邻任务
3. 不写「轻量工坊」「一站式」「全流程」这类谁都能套的定位词

## `channels` 的取值

| 写法 | 含义 |
|---|---|
| `["terminal"]` | 只在终端可见 |
| `["voice"]` | 只在语音端可见 |
| `["terminal", "voice"]` | 两端都可见 |
| 不写 | **全渠道可见** + warn |
| `[]` | **与不写等价**——全渠道可见，不是「谁都不给看」 |
| 写成字符串 `"terminal"` | 按未声明处理（`Array.isArray` 守卫）→ 全渠道可见 + warn |

## `roleTools` 三条规则

key = `团队目录名/角色的 frontmatter name`（顶层角色直接用 name）。value 用逗号分隔字符串或数组。

| 判据（按角色名后缀） | 工具 | 理由 |
|---|---|---|
| `*-lead` | `read, grep, find, ls, bash, subagent, subagent_list` | 只编排不落地；给 `subagent` 才可能嵌套 |
| `*reviewer` / `*auditor` / `*audit` / `*investigator` / `*analyst` / `*officer` | `read, grep, find, ls, bash` | 只出意见；`bash` 用来跑验证 |
| 其余（`*writer` / `*designer` / `*engineer` / `*specialist`…） | **不配置** | 实现类，产出要落文件 |

**索引优先于角色 md 的 `tools:`**，第三方包升级不会丢配置。

### 生成脚本的边界

`scripts/gen-roletools.py` 对命中的 key **无条件覆盖**。如果某角色手工改过白名单（比如 `sql-analyst` 名字带 analyst 被判只读，但你希望它能写），**下次重跑会被抹回**。要保留例外就得在脚本里加排除名单，别一边手工改一边当成幂等。

**`bash` 能写文件**，白名单只防模型顺手用 `write`/`edit`，不是沙箱。

## 写索引的硬规矩

- 用「同目录临时文件 + `jq empty` + `mv`」原子替换。pi 随时可能在读，半截 JSON 会让 `loadAgentIndex` 返回 null → 团队**全渠道可见**
- 手工编辑后先 `jq . "$A/index.json" > /dev/null` 再落盘
- 校验所有 channels 都是数组：

```bash
jq '.teams|to_entries[]|select((.value.channels|type)!="array")|.key' "$A/index.json"   # 期望空
```

## 工具描述里的团队上限

`MAX_DESC_TEAMS = 20`（`extensions/subagent/index.ts`）。超出按字母序取前 20，其余靠 `subagent_list` 查。终端 10 + 语音 12 分开计数，都不撞线。

注意：`index.json` 改动**下一次工具调用就生效**，但 `subagent` 工具描述里那份 Teams 清单**在会话启动时定型**——新增团队要在描述里看到，得开新会话。

## 团队自带的 skills 怎么处理

**专用技能跟着团队走，不进全局技能目录。**

落点：`agents/<team>/skills/<skill>/`，和角色 md 同级。`runSingleAgent` 派该团队成员时
自动加 `--skill <团队>/skills`，**只有这个团队的成员能看到它们**。

好处很实在：删团队就是 `rm -rf agents/<team>/`，技能跟着一起清，不留残余。放全局目录
的话删团队后得记得逐个清理，迟早留垃圾。

`~/.pi/agent/skills-pi/` 只放 **Pi 自己的技能**（如 `agents-team`），不混第三方的东西。

**筛选四条**（按能不能在 pi 里真跑）：

| 判据 | 动作 |
|---|---|
| 0 脚本（纯提示词） | 拷进团队目录 |
| 带脚本，只用标准库或本机已有的包 | 拷进团队目录 |
| 依赖未安装的外部件（`soffice` / `lxml` / node 包） | 不拷，记待办 |
| 需要云凭证或扩权（腾讯云 CAM、`sts:AssumeRole`） | 不拷 |

**装完验证**：

```bash
# 该团队的成员能看到
pi -p --no-mcp --skill ~/.pi/agent/agents/<team>/skills "列出技能名" | grep <skill>
# 不传 --skill 时应为 0（证明没漏进全局）
pi -p --no-mcp "列出技能名" | grep -c <skill>
```

**踩过的实例**（2026-10-20，45 团下载包）：42 个团队技能全部只被 1 个团队引用，最初
全塞进 `skills-pi` 导致全局技能清单从 95 涨到 138。改为按团队归位后 `skills-pi` 只剩
`agents-team` 一个，技能清单回到 96。

不拷的那批：几个云服务团队（需要云凭证 + CAM 扩权）、
`docx` / `pptx`（`lxml` + `soffice` 本机都没有）、`humanizer`（与共享区重名）、
`libtv-skill` / `wechat-article-search`（node `cheerio` 等外部包）。

注意 `--skill` 要指向**目录**（`skills/`），指向单个 skill 目录不生效。
