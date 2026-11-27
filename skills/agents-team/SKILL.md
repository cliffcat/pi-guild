---
name: agents-team
description: 给 pi 接入或维护智能体团队（agents/<team>/ 目录 + index.json 索引 + roleTools 工具白名单）。需要新增团队、判断某团队为什么在终端或语音端看不到、排查角色静默消失、核对团队与索引是否一致时使用。
---

# 接入智能体团队

## 目录约定

```bash
A="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/agents"
```

团队 = `agents/<team>/` 一层子目录，角色 = 里面的 `<role>.md`。扫描器**只下潜一层**。

frontmatter 两个必填：`name` + `description`（缺了这条 md 会被整条跳过，不报错）。

可选能力声明 `requires: vision`：表示这个角色要用 `read` **读图**（截图、设计稿、图表）。模型 `input` 不含 `image` 时派活照跑，但返回文本里有 `model-no-vision` 警告，子 agent 收到的图会被 pi 换成 `(tool image omitted: model does not support images)` 这行文字。取值只认 `vision`，写别的一律忽略并报 `requires-invalid`。只该加在真读图的角色上 —— 「会截图给人看」不算。

## 三层发现与覆盖规则

```
包内 <pkg>/agents（只读，pi update --extensions 会重刷）
  ↓ 被覆盖
user  ~/.pi/agent/agents          ← 最常改的一层
  ↓ 被覆盖
project .pi/agents                 ← 仓库级，随项目走
```

> 包内层只在**装成 npm 包**时存在。直接用源码仓跑时只有 user / project 两层。

- **覆盖粒度是角色，不是团队**（键是 `team/name`）。改包内团队：在 user 层放同名角色文件即可。
- **只改一个角色**：拷那一个文件就够。混合来源的团队会打一条 warn（`team "x" mixes package and user roles (1/6 overridden)`），别以为整团冻住了。
- **整团冻结**：把整个团队目录拷过去，一个都别漏。
- **字段合并**，不是整文件替换：`mergeTeamMeta` 按字段来，`undefined` 和空数组不覆盖已有值。所以只改 `description` 不用把别的字段抄一遍。
- **团队自带的 `skills/` 跟着角色文件走**，派该团队成员时自动 `--skill` 挂载，不要注册成 pi 的全局 skills 资源。

## 为什么某个团队看不见

先查 `channels`，不要先怀疑扩展坏了：

| `channels` 取值 | 在哪些端可见 |
|---|---|
| `["terminal"]` | 终端会话、feishu / wechat 桥、voice-task 后台任务 |
| `["voice"]` | 语音端主会话（`PI_TASK_ORIGIN=voice`） |
| `["terminal","voice"]` | 两端都可见 |

- 缺失或空数组 = **全渠道可见**（fail-open），会打 warn。
- 本端一个可见角色都没有时，`subagent` 一族工具**根本不注册** —— 不是报错，是入口不存在。
- 改了 `channels` 后要**开新会话**（扩展在进程启动时扫描一次）。

## 终端接入

**1. 拷角色与技能** —— 只拷第三方包的 `agents/*.md`（和 `skills/`，如果有）：

```bash
TEAM=my-team
mkdir -p "$A/$TEAM"
cp "/path/to/$TEAM/agents/"*.md "$A/$TEAM/"
[ -d "/path/to/$TEAM/skills" ] && cp -R "/path/to/$TEAM/skills" "$A/$TEAM/skills"
ls "$A/$TEAM"/*.md | wc -l          # 必须是 0 以上，否则拷错层级
```

技能**跟着团队走**（`agents/<team>/skills/`），派该团队成员时自动 `--skill` 挂载，不进全局技能目录。哪些能装、哪些要跳过，见 `references/schema.md` 的「团队自带的 skills 怎么处理」——判据是「能不能在 pi 里真跑」（缺 `soffice`/`lxml`/node 包的不装，要云凭证的不装）。

**2. 写索引** —— 用 `jq` 原子替换，`channels` 必填：

```bash
jq --arg t "$TEAM" '.teams[$t] = {
  title: "人话名",
  description: "接什么活，以及不适合什么",
  category: "engineering", tags: ["dev"], lead: "<frontmatter name>",
  channels: ["terminal"] }' "$A/index.json" > "$A/.index.json.new" \
  && jq empty "$A/.index.json.new" && mv "$A/.index.json.new" "$A/index.json"
```

字段含义与 `description` 的写法要求见 `references/schema.md`——写不好会直接导致调度选错团队。

**3. 补工具白名单**：

```bash
python3 scripts/gen-roletools.py
```

三条分类规则见 `references/schema.md`。第三方角色基本都不带 `tools:`，不补等于全能力。

**4. 验收**：

```bash
cd /tmp && env -u PI_TASK_ORIGIN pi -p --no-mcp --tools subagent_list \
  "调用 subagent_list 工具，把返回内容原样输出，不要加任何解释" | grep -cE "^## [a-z]"
```

完整验收（含 C1 回归、结构体检）见 `references/verify.md`。

## 语音端接入

在上面四步基础上多两步：

**1. 索引改 `channels: ["voice"]`**

```bash
jq --arg t "$TEAM" '.teams[$t].channels = ["voice"]' "$A/index.json" > "$A/.index.json.new" \
  && jq empty "$A/.index.json.new" && mv "$A/.index.json.new" "$A/index.json"
```

**2. app 侧加 `PI_TASK_ORIGIN=voice`** —— 只改 `Sources/<YourApp>/AgentBackend.swift` 的 spawn 处（`env["PI_CHANNEL"] = "voice"` 紧邻）：

```swift
env["PI_CHANNEL"] = "voice"
env["PI_TASK_ORIGIN"] = "voice"
```

**不要用 `setenv` 做进程级设置**（理由见 `references/troubleshooting.md` 第 1 条）。

重建只编调试版：`./build-whisper.sh debug` 或 `./build.sh debug`。

**顺序不能反**：先改索引再上 app 那行。反过来语音端会看到 0 个团队。

## 卸载团队

四步，**第三步最容易漏**——漏了不报错，`roleTools` 里留一堆指向不存在角色的悬空 key。

**1. 删目录**（角色与团队技能一起，`skills/` 在团队目录内）

```bash
TEAM=my-team
rm -rf "$A/$TEAM"
```

**2. 删索引条目**

```bash
jq --arg t "$TEAM" 'del(.teams[$t])' "$A/index.json" > "$A/.index.json.new" \
  && jq empty "$A/.index.json.new" && mv "$A/.index.json.new" "$A/index.json"
```

**3. 清该团队的全部 `roleTools` key**（key 形如 `team/name`，按前缀删）

```bash
jq --arg t "$TEAM" '.roleTools |= with_entries(select(.key | startswith($t + "/") | not))' \
  "$A/index.json" > "$A/.index.json.new" \
  && jq empty "$A/.index.json.new" && mv "$A/.index.json.new" "$A/index.json"
```

**4. 清运行时残留**（可选，不影响功能）

```bash
rm -f ~/.pi/agent/subagent-runs/*.json     # 台账
```

会话文件（`~/.pi/agent/sessions/`）是历史记录，可以留。

**验收**：悬空 key 应为 0

```bash
jq -r '.roleTools|keys[]' "$A/index.json" | while read k; do
  team=${k%%/*}; nm=${k#*/}
  grep -lq "^name: *${nm}$" "$A/$k"/*.md 2>/dev/null || echo "悬空: $k"
done
```

**两个容易忽略的点**：

- 该团队的角色如果引用了 `skills-pi/` 里的**全局**技能（不是团队目录内的），删团队不会带走它们——删前先确认是不是只有这个团在用
- 团队如果被别的团队的角色在正文里点名引用（跨团协作），删掉后那些引用会变成死条文，`grep` 一遍全仓比较稳

## 排查

| 症状 | 先查 |
|---|---|
| 某团队在终端看不到 | `jq '.teams["<t>"].channels' "$A/index.json"` 是不是 `["terminal"]` 或未声明 |
| 某团队在语音端看不到 | 该团队 `channels` 有没有 `"voice"`；app 有没有设 `PI_TASK_ORIGIN` |
| **所有**团队在某个渠道都看不到 | origin 是否被 `PI_CHANNEL` 兜底了——这是线上功能回退级 bug |
| 角色没生效、工具没限制 | `roleTools` 的 key 用的是 `frontmatter.name` 不是文件名 |
| 团队里少了几个人 | 该文件 frontmatter 坏了被静默跳过，跑 `references/verify.md` 的 ⑥ 对账 |
| 改完索引没反应 | `subagent` 工具描述里的团队清单在会话启动时定型，开新会话才更新 |

十条坑的完整清单（含 YAML 冒号、索引 fail-open、`channels: []` 语义、`open -n` 环境继承）见 `references/troubleshooting.md`。

## 硬约束

- 只编调试版：未经明确授权不碰正式版构建
- 改 `index.json` 一律「临时文件 + `jq empty` + `mv`」，半截 JSON 会让索引失效、团队全渠道可见
- 别在 `agents/` 根放非角色 md，会被当成扁平角色
