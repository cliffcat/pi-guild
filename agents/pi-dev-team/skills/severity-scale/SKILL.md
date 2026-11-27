---
name: severity-scale
description: 全团队统一的严重度口径——Blocker / Major / Nit 三级的定义、判据、以及旧词映射（Critical/Warnings/Suggestions、P0/P1/P2）。G4 审验的任何成员在给 finding 定级前必须先读它，否则收敛判据算不准。
---

# 严重度口径

全团队统一三级。**G4 的任何一个成员给 finding 定级都用这套**，不许各写各的。

## 三级定义

| 级别 | 含义 | 处理 |
|---|---|---|
| **Blocker** | 不改就是错的方向。继续往下走会返工，或已经造成数据/正确性损失 | **必须修**，修完才算该轮通过 |
| **Major** | 能跑，但有明确代价：重复实现、错层、过度设计、边界情况没处理 | **应该修**。不修须走 `ACCEPT` 并经 lead 批准 |
| **Nit** | 风格偏好，不影响正确性与维护成本 | 记录，通常不修 |

## 判据

### 什么算 Blocker

- 声称的行为根本不能用
- 数据会丢、会串、会泄漏
- 同一概念有两份实现且没有单一真源
- 方向错了：新造的东西本来就不该存在，或放错了层
- 计划里留着实施者必须自己拍板的设计决策

### 什么算 Major

- **已声明的不变量 / 回归保护被破坏，但主流程仍可用**
- 边界情况没处理（空、超大、并发、权限拒绝）
- 该复用的没复用，功能重叠
- 抽象层数多于实际变化点
- 注释/文档与代码不符
- 错误信息看不出发生了什么

### 什么算 Nit

- 命名、格式、排版
- 可以更简洁但不影响理解
- 个人偏好的写法

## 硬规矩

1. **不许为凑数编 Nit。** 没找到问题就明说「可以进」或「PASS」。
2. **不许降级换和平。** 觉得评审者定高了，用 `CONTEST` 说理由，不许自己改级别。
3. **一条 finding 一个级别。** 不要写「Blocker 但也可以当 Major」。
4. **级别看后果不看努力。** 「这个改起来很麻烦」不影响定级。

## 旧词映射

历史报告和部分角色 md 用的是别的词，读旧记录时按下表换算：

| 旧词 | 出自 | 旧定义 | → 统一口径 |
|---|---|---|---|
| `Critical` | reviewer（旧） | must fix | **Blocker** |
| `Warnings` | reviewer（旧） | should fix | **Major** |
| `Suggestions` | reviewer（旧） | consider | **Nit** |
| `P0` | verifier（旧） | 声称的行为根本不能用 | **Blocker** |
| `P1` | verifier（旧） | 不变量/边界/回归保护被破坏 | **Major** |
| `P2` | verifier（旧） | **提供的证据是错的或误导的** | **Major** |

**P2 映射到 Major 不是 Nit。** 旧定义是「证据造假」，那是正确性问题：声称验证过但证据站不住，
和「代码有错」同属一类危害。早期版本错映成 Nit，会直接触发下面「假 clean」那条。

**新写的报告一律用 Blocker/Major/Nit。** 映射表只用于读旧记录。

## 断言结果与严重度是两套

`verifier` 的 `PASS` / `FAIL` / `UNVERIFIABLE` 是**断言结果**，不是严重度。
`architect-reviewer` 的 `需要重做` / `需要缩减` / `可以进` 是 **verdict**，也不是严重度。

一条断言可以 `FAIL` 且严重度 `Nit`（比如「文档里少个逗号导致 lint 不过」）。

**所以判 clean 的顺序是：先看 finding 的最高严重度，再看 verdict。**

| 情况 | 该轮算 clean 吗 |
|---|---|
| 有未结 Blocker | ✗ |
| 有未结 Major | ✗ |
| 只有未结 Nit | ✓ |
| verdict = FAIL，但 FAIL 涉及**声称的行为** | ✗（**最低算 Blocker**） |
| verdict = FAIL，且全是 lint / 格式 / 文档类 | ✓ |
| verdict = `INCOMPLETE`（有 UNVERIFIABLE） | ✗（除非已记入未验证清单并经 lead 批准 → `unverified`） |
| verdict = PASS | ✓（但看有没有人 not run） |

`verdict = FAIL` 不等于该轮不 clean。**按严重度判，不按 verdict 判。**
但 `INCOMPLETE` 和 `UNVERIFIABLE` 不适用这条——它们是「没法判」，不是「判了但轻」。

### FAIL 的定级下限（防「跑不通但算 clean」）

`verifier` 给自己的 FAIL 定级时：

| FAIL 的性质 | 严重度 |
|---|---|
| 声称的行为不成立 / 根本没实现 | **Blocker**（不是「最低」，是就是） |
| 已声明的不变量、边界、回归保护被破坏 | **Major** |
| 纯 lint / 格式 / 文档拼写 | 可定 **Nit** |

**涉及声称行为的 FAIL 不允许定 Nit。** 否则「声称做完了、实际跑不通」会因为一句「这个不算严重」
被当成 clean——那正是收敛判据要防的假绿。

### UNVERIFIABLE 不等于 not run

- `not run` = 成员没跑起来（超时/失败）→ 记 `not run`，该轮 not clean
- `UNVERIFIABLE` = 成员跑了，但这条断言无法验证（需生产数据 / 破坏性操作 / 外部依赖）

有 UNVERIFIABLE 断言的轮次**默认 not clean**。要放行必须：记入「未验证清单」+ 写清为什么无法验证 + lead 批准。
不能默默当它不存在。

## 收敛判据怎么用它

`review-convergence` 里的「clean round」= **没有未结的 Blocker 或 Major**。

所以定级直接影响能不能收敛：

- 把真 Blocker 定成 Nit → 该轮假 clean，收敛判据失效
- 把 Nit 定成 Blocker → 永远收敛不了，撞 cap

拿不准的时候定 **Major**，让用户决定修不修，不要自己降成 Nit。

**Major 可以不修，但必须走 `ACCEPT`**（见 `review-convergence` 的分类表），
不能只写一句「接受的风险」就放着——那样它永远是「未结 Major」，收敛永远不到。
