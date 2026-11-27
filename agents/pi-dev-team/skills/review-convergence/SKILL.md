---
name: review-convergence
description: 多轮评审的收敛判据——什么算修好、什么算结案、什么时候停。含 settled/fixed 区分、clean round 定义、连续两轮才收敛、cap 3 轮、not run 不算零发现、churn 检测。由 pi-dev-team-lead 编排 G4 与 worker 回工时加载。
---

# 评审收敛判据

多轮评审最容易烂尾：改完再审、审完又改，没有停止条件。这份是停止条件的定义。

## 每条 finding 先分类

拿到审验结论后，**每条 finding 先归入五类之一，再动手**。不许跳过分类直接改，也不许默默忽略。

### 权限：ACCEPT 只有 lead / 用户能批，审方不能提
| 分类 | 什么时候用 | 要求 |
|---|---|---|
| `FIX` | 批评成立 | 给出改法与位置 |
| `CONTEST` | 批评不准确 | **必须引用评审者能读到的证据**：`path:line` 或仓库里记录的决策。**被审方提的 CONTEST 需要复核，见下** |
| `ESCALATE` | 批评不准确，但证据在所有评审者都读不到的地方（团队惯例、口头决定、外部约束） | 不改。**需 lead 复核**，确认证据确实读不到；不成立则退回 CONTEST 或 FIX |
| `ACCEPT` | 批评成立，但这次不修（**仅 Major**） | 写进「接受的风险」，**必须给理由与重开条件**，且**必须由 lead 或用户批准** |
| `DECLINE` | Nit 级，不值得改 | 写进「接受的风险」 |

**`ACCEPT` 是 Major 的出口，不是逃生口。** 它让「承认问题但这次不修」成为一个**可结算的状态**——
归入 `settled`，不再阻塞收敛。没有它，任何一条不修的 Major 都会让该轮永远 not clean。

### CONTEST 不是免审通道

**ACCEPT 上了锁，CONTEST 也得锁**——否则换个门就能自己结案。

| 谁提的 CONTEST | 怎么才 settled |
|---|---|
| 审方（`reviewer` / `architect-reviewer` / `verifier`） | 直接 settled（它不是在给自己辩护） |
| 被审方（`worker`） | **需 lead 复核一次**。未复核 = 未结 |

**复核不过就失效。** 具体说：

- `worker` 提的 CONTEST，lead 看过证据认为站不住 → **CONTST 失效，该 finding 重开为未结**
- 同一 finding 已有过一次被驳回的 CONTEST，`worker` 不得再用同样证据重提
- 其他评审者在后续轮次对**同一 scope 同一问题**再提：**证据变了或修复被回退 → 必须重开**；
  **无变化的重复提出 → 按 settled 处理，不重开**（否则永远收敛不了）

所以 `settled` 定义里的「不重开」只适用于**已复核过的 CONTEST**，不是任何一句 CONTEST。

### ESCALATE 也要复核

ESCALATE 是 CONTEST 的孪生门：两者都声称「批评不准确」，只是一个说「证据在仓库里」、一个说「证据在仓库外」。

**上了锁的 CONTEST 与没上锁的 ESCALATE 并存 = 换个门就能自己结案。**

| 谁提的 | 怎么才生效 |
|---|---|
| 任何人 | **lead 必须复核**：确认那项证据确实在所有评审者读不到 |

**复核不通过就退回**：证据其实在仓库里 → 降为 `CONTEST`（且走 CONTEST 的复核流程）；
证据不存在 → 该 finding 重开为未结。

复核过的 ESCALATE 计入 `settled`，并记入「待用户处理」清单。

写 CONTEST 时贴的证据必须能让复核人自己验：

| 写法 | 能不能复核 |
|---|---|
| 「`src/x.ts:42` 已经做了这件事」 | ✓ 复核人可以去读那行 |
| 「这是刻意的设计」 | ✗ 无处可查 |
| 「文档里 `docs/y.md:10` 记录了这个决定」 | ✓ |
| 「团队惯例如此」 | ✗ 那是 ESCALATE，不是 CONTEST |

**被审方（`worker`）无权自己结案。** 这是硬规矩。

| 角色 | 能做什么 |
|---|---|
| `worker`（被审方） | 只能提 `ACCEPT-PROPOSAL`，写明理由与重开条件，**等批准** |
| `reviewer` / `architect-reviewer` / `verifier`（审方） | 不能提 ACCEPT，只能定级 |
| `lead` | **批准或驳回**。批准后才算 `settled` |
| 用户 | 随时可驳回任何 ACCEPT |

理由：ACCEPT 会让该轮变 clean，直接决定能不能收敛。**把这个权力给被审方，等于自己给自己发合格证。**

`worker` 写了 `ACCEPT-PROPOSAL` 但 lead 没批 → 状态仍是「未结 Major」，该轮 not clean。

用 `ACCEPT` 必须写清三件事：

1. **为什么不修**（成本 > 收益？影响范围小？要等下个版本？）
2. **什么条件下必须重开**（具体触发条件，不是「以后再看」）
3. **谁批的**（lead / 用户名）

写不出任何一条 → 不允许 `ACCEPT`，要么 `FIX` 要么交人。

**Blocker 不允许 `ACCEPT`。** 它是「不改就是错的方向」，只能 `FIX` 或 `CONTEST`。
（任何级别都不允许把「声称的行为根本不能用」用 ACCEPT 掉。）

## 四条铁律

1. **CONTEST 必须可核查。**「这是有意的」「这是刻意设计」**不是证据**。引不到评审者能读的东西，就老老实实 `FIX` 或 `ESCALATE`。

2. **不要只为满足评审者而加内容。** 人读代码需要才加（注释、文档）。只有零上下文子 agent 需要 → 用 `ESCALATE`。

3. **不许 CONTEST 理解缺口。** 新读者读不懂你的代码，就是代码缺上下文，不是读者水平不行。

4. **你写的就是被审的东西。** 想反驳不等于评审者错了。

## 收敛判据

| 概念 | 定义 |
|---|---|
| **settled** | 被 `CONTEST` / `ESCALATE` / `ACCEPT` / `DECLINE` 过的 finding。**`ESCALATE` / `ACCEPT`、以及被审方提的 `CONTEST` 必须经 lead 复核或批准；审方提的 `CONTEST` 直接 settled**。新评审者无变化地再提 → 不重开；**证据变了或修复被回退 → 必须重开** |
| **unverified** | 已记入未验证清单、且经 lead 批准的 `UNVERIFIABLE` 断言。不阻塞收敛。**涉及声称行为的 UNVERIFIABLE 不得走此出口**——只能退回 `worker` 造可验证路径，或按未结 Major 交人 |
| **fixed** | 改过的 finding。**修好 ≠ 结案**：后续评审者在同一 scope 再提同一问题 → 说明修复失败或被后续编辑重新引入 → **必须重开** |
| **clean round** | 没有未结的 Blocker / Major。Nit 不阻塞。**有成员 not run 的轮次不算 clean** |
| **converged** | 连续两轮 clean。一轮不够——下一个全新评审者会在同一段代码里找到不同的缺口 |
| **churn** | 新 finding 落在已修 scope 上，且回退那次修复能解决它 |
| **cap** | **3 轮**。到顶就停下，把未结项按严重度列出来交人决定 |

## not run 不算零发现

超时 / 失败 / 返回空的成员，本轮标记 `not run`：

1. 先重试一次
2. 再失败就记 `not run`，**绝不能当成「它审了但没问题」**

那会让一轮假 clean 骗过收敛判据。`not run` 的轮次直接判为 not clean。

## cap 为什么是 3 不是 5

审文档用 5 轮合理——每轮只读一个文件。

改代码每轮成本高一个量级：`worker` 要真改、`reviewer` 要读全量 diff、`verifier` 要真跑。**3 轮还收敛不了，说明问题在方案层（回 G2 重新规划）而不是在实现层**，继续磨是浪费。

## 撞到 cap / churn 怎么办

停下，按严重度列出未结项，然后**只问用户一个问题**：

- 接受并继续
- 破例再跑一轮
- 退回 G2 重做方案

不要自己决定「再跑一轮看看」。

## 记录格式

每轮记一张表，跨轮保留：

| # | finding | 分类 | 首见轮次 | 状态 |
|---|---|---|---|---|
| 1 | `<一句话>` | FIX | R1 | fixed → R2 重开（同位置同问题） |
| 2 | `<一句话>` | CONTEST | R1 | settled（证据：`path:line`） |
| 3 | `<一句话>` | ACCEPT | R1 | settled（理由：…；重开条件：…） |
| 4 | `<一句话>` | DECLINE | R1 | settled（接受风险） |

**状态栏写清 `fixed` 还是 `settled`**——这两个混了，收敛判据就失效了。
