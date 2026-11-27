# 验收命令

`A="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/agents"`

当前基线（2026-10-20）：22 团 / 133 角色；10 个 `["terminal"]` 团 59 人、12 个 `["voice"]` 团 74 人；45 条 `roleTools`；`loose` 为空。

## ① 终端

```bash
cd /tmp && env -u PI_TASK_ORIGIN pi -p --no-mcp --tools subagent_list \
  "调用 subagent_list 工具，把返回内容原样输出，不要加任何解释" | grep -cE "^## [a-z]"
# 期望 10
```

## ② 模拟语音端

```bash
cd /tmp && PI_TASK_ORIGIN=voice pi -p --no-mcp --tools subagent_list \
  "调用 subagent_list 工具，把返回内容原样输出，不要加任何解释" | grep -cE "^## [a-z]"
# 期望 12；terminal 团一个都不应出现
```

## ③ C1 回归（必跑）

```bash
cd /tmp && env -u PI_TASK_ORIGIN PI_CHANNEL=feishu pi -p --no-mcp --tools subagent_list \
  "调用 subagent_list 工具，把返回内容原样输出，不要加任何解释" | grep -cE "^## [a-z]"
# 期望 10。得到 0 就是 origin 用了 PI_CHANNEL 兜底

cd /tmp && env -u PI_TASK_ORIGIN PI_CHANNEL=wechat pi -p --no-mcp --tools subagent_list \
  "调用 subagent_list 工具，把返回内容原样输出，不要加任何解释" | grep -cE "^## [a-z]"
# 同样期望 10
```

## ④ origin 继承

```bash
cd /tmp && PI_TASK_ORIGIN=voice pi -p --no-mcp --tools subagent \
  "调用 subagent 工具一次：mode=single，agent=\"sql-analyst\"，team=\"my-team\"，task=\"用 bash 跑 echo ORIGIN=\$PI_TASK_ORIGIN 和 echo CHANNEL=\$PI_CHANNEL，两条输出原样贴回\""
# 期望 ORIGIN=voice、CHANNEL=terminal
```

**派出的角色必须在当前 origin 下可见**。用 `pi-dev-team` 的 `scout` 验是假阳性——它在语音端本来就不可派，`Unknown agent` 与「过滤生效」分不出来。

## ⑤ 团队目录 vs 索引（零成本，不启 pi）

```bash
for d in "$A"/*/; do t=$(basename "$d")
  ch=$(jq -r --arg t "$t" '.teams[$t].channels // empty | if type=="array" then join("+") else "非数组!" end' "$A/index.json")
  printf "%-34s %-20s %2s 人\n" "$t" "${ch:-<未声明=全渠道>}" "$(ls "$d"*.md 2>/dev/null | wc -l | tr -d ' ')"
done

# 索引有、目录没有 → 空壳
jq -r '.teams|keys[]' "$A/index.json" | while read t; do [ -d "$A/$t" ] || echo "空壳: $t"; done
```

## ⑥ 角色文件数对账

```bash
ls "$A"/*/*.md | wc -l      # 当前 133
```

对不上各团人数之和，就是有文件因 frontmatter 坏了被静默跳过。

## ⑦ roleTools 悬空 key

```bash
jq -r '.roleTools|keys[]' "$A/index.json" | while read k; do
  team=${k%%/*}; nm=${k#*/}
  grep -lq "^name: *${nm}$" "$A/$team"/*.md 2>/dev/null || echo "悬空: $k"
done
```

团队升级删角色后会留垃圾，不报错但也没用。

## ⑧ app 侧真的带上了 origin

不要读进程环境——本机 pi 进程的 `ps eww` 只有 12 字节（就一个 `pi`），读不到任何变量。用功能验证：

```bash
open -n --env APP_PROMPT_ENV='用 bash 跑 echo ORIGIN=$PI_TASK_ORIGIN，原样回给我' \
  build-debug/"<YourApp> Debug".app
# 看语音端回复里是不是 ORIGIN=voice
```

## ⑨ 团队技能是否挂上

技能跟着团队走（`agents/<team>/skills/`），派该团队成员时由 `runSingleAgent` 自动加 `--skill`。两段验证：

**机制层** —— 直接给 pi 挂那个目录，技能应出现：

```bash
env -u PI_TASK_ORIGIN pi -p --no-mcp --skill "$A/<team>/skills" \
  "列出你 available_skills 里的技能名，只输出名字" | grep -c "<skill 前缀>"
# 期望 ≥1
```

**隔离层** —— 不传 `--skill` 时应为 0（证明没漏进全局）：

```bash
env -u PI_TASK_ORIGIN pi -p --no-mcp \
  "列出你 available_skills 里的技能名，只输出名字" | grep -c "<skill 前缀>"
# 期望 0
```

**端到端** —— 派该团队的成员，让它自己报（用**终端团队**测，别用 `channels: ["voice"]` 的团，否则会被过滤掉、看起来像卡死）：

```bash
env -u PI_TASK_ORIGIN pi -p --no-mcp --tools subagent \
  "调用 subagent：agent=\"gstack-investigator\", team=\"gstack\", timeoutMs=60000, task=\"只回复两个字符：收到\""
```

要确认 args 里确实带了 `--skill`，加临时打点最直接：

```ts
if (process.env.SUBAGENT_DEBUG_ARGS) {
	fs.appendFileSync("/tmp/subagent-args.log", `${agent.team}/${agent.name}: ${args.join(" ")}\n`);
}
```

跑完看 `/tmp/subagent-args.log`，应出现 `--skill /Users/....../agents/<team>/skills`。**验完把打点删掉**。

**已踩的坑**：`--skill` 要指向**目录**（`skills/`）；指向单个 skill 目录不生效。另外别用语音端团队在终端测——会被 `channels` 过滤，表现成"找不到角色/卡住"。
