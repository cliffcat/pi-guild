# pi-guild

Agent teams for [pi](https://pi.dev) — subagents you can watch, and rescue when they fail. Most subagent implementations dispatch and forget; this one keeps a **run ledger** per child process, so you can see what each one is doing *while it runs*, read why it failed, and **resume it in its original session** instead of starting over.

All captures below show the **default** UI language (Chinese). Set `PI_SUBAGENT_LANG=en` for English or `zh-Hant` for Traditional Chinese — the status line, the result panel and desktop notifications follow it. What the model reads (tool descriptions, error messages) does not.

One `subagent_status` call, mid-run — the `◐` row is computed from the ledger while the child is still alive:

```
子任务: 1 运行中 / 1 完成 / 1 卡住

◐- worker  14m  idle 6m · 卡在 bash · 7轮/12工具  <sessionId>
  任务: Audit the auth middleware for retry loops and list every call site
  范围: src/auth, src/http
  续跑: subagent_continue({ sessionId: "<sessionId>", cwd: "/repo", agent: "worker", task: "..." })

✓- reviewer  9m  4轮/9工具  <sessionId>
  任务: Review the diff
  输出: 2 blocking issues: unbounded retry in token refresh; ...
```

Idle time and the tool it is stuck in come from the same ledger the child writes to, so you intervene while it is alive rather than after it dies. The `续跑:` line prints the exact `sessionId` + `cwd` pair `subagent_continue` needs — a mismatched `cwd` silently opens an empty session. A `## 容量` block at the end carries live slot, load and memory readings.

```
subagent            dispatch (single / parallel / chain)
subagent_list       what teams and roles exist
subagent_status     this session's runs: stuck > running > finished (all: true = full 24h ledger)
subagent_tell       push a mid-run instruction to running subagents
subagent_collect    fetch results of background runs
subagent_continue   resume a failed / cancelled run in its original session
subagent_cancel     cancel running runs of this session (sessionIds / batchId) → ledger status=cancelled
```

**Verified by tests, not claims:** `bun run test` → 1011 passing, 0 failing across 38 files. `bun scripts/mutation-check.ts` injects 276 known defects — one per failure mode it guards — and exits non-zero unless every one is caught (a surviving mutant means an assertion is empty). `bun run typecheck-gate` requires 0 type errors under `extensions/subagent/`. All three run on every publish via `prepublishOnly`.

## Install

```bash
pi install npm:pi-guild
pi install ./pi-guild                  # local source: no copy, reopen the session after edits
pi -e ./pi-guild                       # one-off, without installing
```

> `pi -e` loads the extension only — **bundled skills are not loaded** (`/skill:agents-team` will be missing), and spawned children do not inherit `-e`, so subagents cannot see the packaged teams. Use `pi install` for anything you intend to verify.

## Upgrade

```bash
pi update --extensions      # every installed package
pi update npm:pi-guild      # just this one
```

`pi update` on its own updates pi, not packages — that distinction costs a minute the first time you hit it. **Nothing tells you a new version exists:** pi does not check installed packages on startup, so an install that is never updated just stays where it is.

Pin a version and it never moves: `npm:pi-guild@0.1.2` is frozen, pi will not reconcile it with the registry. Install without a version to follow `latest`.

The next launch after an upgrade reads the package's `CHANGELOG.md` and shows what changed.

**`0.x` allows breaking changes.** Tool parameters may change between minors. Read the changelog before upgrading if a workflow depends on this package.

Requires **pi ≥ 1.4.0**. **Platform: macOS and Linux** — verified on macOS only. Windows is untested: dispatch normally reuses the absolute `process.execPath`, but the fallback path spawns `pi` from `PATH` with `shell: false`, which fails on Windows (`pi.cmd`), and the `chmod`-based permissions on run files do not apply there. Desktop notifications are macOS-only (`osascript` + `afplay` — the sound is played separately because macOS 26 silently drops `sound name`); elsewhere `notify` defaults to `off`, and passing it explicitly runs the job and reports the degraded notification instead of failing.

Two teams ship with the package:

| Team | Roles | What it's for |
|---|---|---|
| `pi-dev-team` | lead / scout / planner / worker / architect-reviewer / reviewer / verifier | Daily work: recon → plan → implement → review. `lead` strings the phases together; `architect-reviewer` asks whether the thing should exist at all, `reviewer` whether it is correct |
| `gstack` | lead / security-officer / qa-lead / product-reviewer / investigator / designer | Review and release gatekeeping. Three of the six (lead, qa-lead, investigator) do write — their own prompts ship code and bump versions; `designer` writes design docs |

They're picked to not compete: `pi-dev-team` implements under review, `gstack` audits and — for its QA / debugging roles — ships the fix it found. Only `security-officer` and `product-reviewer` are read-only, and read-only there means "no `write` / `edit` tool", not a sandbox: `bash` is in their list.

```js
subagent({ agent: "scout", team: "pi-dev-team", task: "Map how auth is wired" })
subagent({ tasks: [{ agent: "reviewer", team: "pi-dev-team", task: "Review the diff" }, { agent: "verifier", team: "pi-dev-team", task: "Prove the tests run" }]})
```

## Choosing a mode

The tool does **not** read your task text and guess. Mode is fixed by which argument you pass:

| You pass | Mode |
|---|---|
| `agent` + `task` | single — one child |
| `tasks: [...]` | parallel — independent children at once |
| `chain: [...]` | chain — each step gets the previous result via `{previous}` |

Both name forms are accepted: `agent: "reviewer"` works while no other visible team uses that role, and `team/role` (also `team-role`) always resolves; a name that repeats across teams is refused with the qualified candidates printed paste-ready.

Children never see their siblings — each receives only its own task, and sharing is explicit (`{previous}` in a chain, the `_board/` directory when resuming). So the decision lives with the dispatcher, before the call:

1. **Can I just do it?** One file, one command, a few seconds — do it inline. Spawning costs a cold start and ~300 MB.
2. **Is this one job or several?** Split only where the parts don't need each other.
3. **Dependencies:** none → parallel; a later step needs an earlier conclusion → chain; one isolated job → single. For staged work that needs a decision midway, hand it to `pi-dev-team-lead` and verify the result yourself.
4. **Pick roles by responsibility** (scout reads, reviewer judges, worker runs), then cap resources: concurrency defaults to 2, and read-only work gets `readOnly`.

## Adding your own teams

Teams live in `agents/<team>/<role>.md`, discovered in three layers — later overrides earlier, **per role**, not per team:

```
<package>/agents/    read-only, refreshed on pi update
~/.pi/agent/agents/  yours
<project>/.pi/agents/ project-local
```

To change one role from a bundled team, drop that one file into your layer; to freeze a whole team, copy the whole directory. Mixing is allowed and logged once (`team "pi-dev-team" mixes package and user roles`). A role is a markdown file with frontmatter:

```yaml
---
name: reviewer
description: Reviews diffs for correctness, security, maintainability
tools: read, grep, find, ls, bash
---
You are a reviewer. ...
```

`tools:` is an optional whitelist. A role that needs to **see images** adds `requires: vision`; the target model's `input` is checked at dispatch, and a text-only model yields a `model-no-vision` warning instead of a failed dispatch (only `vision` is understood; anything else is `requires-invalid`). `agents/index.json` is optional metadata (team titles, `channels`, `roleTools`, `category` for `subagent_list({ category })` — pass `"all"` or omit it to list every team; an unknown value answers with the valid ones instead of an empty list) — directories are the source of truth. Your own metadata goes in `agents/index.local.json`, merged on top but **not** in `files`, so it never ships.

## Scope

**Registered per channel, hidden when empty.** Each team declares `channels` in `agents/index.json` (`terminal`, `voice`, `mobile`, or any combination); a session only sees teams whose `channels` include its `PI_TASK_ORIGIN` (default `terminal`). If nothing is visible on a channel, the `subagent*` tools aren't registered at all — a half-visible tool family is worse than none. Filtering is by `PI_TASK_ORIGIN`, **not** `PI_CHANNEL`: the latter has four values (`voice` / `terminal` / `feishu` / `wechat`) and would hide the chat-bridge teams. A role filtered out by channel is named back by the dispatch precheck, the single-agent path and `subagent_list`, so a channel mismatch never reads as a broken index.

## Tools and model: inherited from pi

A role only declares what it wants to **narrow**. Everything else follows your pi config:

| Role declares | Child process gets |
|---|---|
| nothing | your `defaultTools` + your MCP servers + your current model |
| `tools: read, grep, find, ls` | exactly those — **and no MCP**, because a `--tools` allowlist without an `mcp__` entry stops MCP tools from being declared |
| `model: x/y` | that model; omit it and the child follows the model of the session that dispatched it |

Shipped read-only roles (`reviewer`, `verifier`, `scout`, `planner`, gstack's `security-officer` / `product-reviewer`) declare a list without `write` / `edit` and therefore get no MCP either — the intended trade, since a reviewer shouldn't be able to push a branch. `worker` and gstack's `designer` declare nothing on purpose: they write, so they inherit everything you have. For the seven shipped roles that appear in both places, the list lives in the role md's `tools:` and in `agents/index.json`'s `roleTools` — the index wins at runtime, the md is what a human reads, and `bun run check` fails when the two disagree. At the nesting ceiling the extension passes `--exclude-tools subagent,subagent_*`, so recursive dispatch dies there even when the tool set is inherited. **Nothing in the shipped teams points at a private model or a specific MCP server** — that's what makes the package installable on someone else's machine.

**Per-dispatch overrides.** A role file ships in the package, so it must not pin a private model. Pass the difference at call time — arguments win over the role, the role wins over your session, and all three work at the top level and per task in `tasks[]` / `chain[]`:

| Argument | Effect |
|---|---|
| `model` | `--model` for this child, inherited by `subagent_continue`. Use it to lift a 60-turn adversarial review instead of writing `model:` into a role that ships. Blank or malformed values are ignored |
| `thinking` | `--thinking` level, applied whenever you pass it. Omitted, the child inherits the dispatcher's level. Setting only a model does **not** suppress that level |
| `readOnly` | `--exclude-tools write,edit`. `bash` stays: reviewers and verifiers run `git diff` and the test suite through it. Use it instead of writing "read only, do not edit files" into the task text — prose cannot stop `bash` |

> **Note** — `readOnly` and `writeScope` are least-privilege defaults, not sandboxes. `bash` (any redirect or `sed -i`) and every `mcp__*` tool survive; gstack's `qa-lead` gets the `mcp` gateway, and that gateway has **no per-server scope** — it reaches every configured server, including the ones that push code. `readOnly` does travel down the tree: a child dispatched from a read-only run is read-only too and cannot widen itself. What `subagent_status` shows is a ledger field, not a proof: any same-uid process can rewrite it.

**Per-role defaults (this machine only).** `agents/index.local.json` — **not shipped** — maps a `team/name` to a `tier` (`light`/`normal`/`heavy`/`deep`, relative to the model's `anchor`) or a direct `level`, and `modelBaseline` sets that anchor, so changing the model edits one line and the role table never moves. Misconfiguration surfaces in the dispatch result (`roleModels-unknown-key`) instead of dying silently.

**Long tasks: use `taskFile`, not a giant `task` string.** Nested escaped quotes (`\"`) are how this breaks: the argument JSON gets truncated mid-string and **the entire tool call fails**, taking every task in the batch with it.

```js
subagent({ agent: "reviewer", task: "Review these points: 1. \"foo\" 2. ... 2600 chars ..." })  // ✗ long brief inline
subagent({ agent: "reviewer", taskFile: "briefs/review.md" })                      // ✓ write it, pass the path
```

`task` and `taskFile` are mutually exclusive; relative paths resolve against `cwd`. A missing file fails the whole batch with the member name and the path it tried — synchronously in every mode, including `background: true`, because the expansion runs at the tool entry before any dispatch. Works in all three modes; guards are a 256 KB cap (the task becomes a child-process **argv** entry; macOS `ARG_MAX` is 1 MB), NUL-byte reject (`spawn` throws on NUL in argv) and empty-body reject. Aim for `task` under ~800 characters.

> **Note** — The truncation itself has **not been reproduced on this machine** — the configured 128k output budget swallows a 6300-char task fine. The failure we *did* see was `Invalid arguments for tool "subagent": Unexpected token 'a'` on a call whose `"notify"` value had lost its quotes — consistent with truncation, but not proof. `taskFile` helps regardless: it removes a large, escape-heavy string from the arguments, which is where the risk lives.

## Interrupting a batch mid-run

A **multi-task parallel** `subagent` call runs in the background by default in interactive sessions (terminal TUI and the voice app's RPC session both count as interactive): the dispatch returns session IDs immediately and results are pushed back at the next turn boundary. A **single** task still blocks the turn — that is pi's design: steering messages only land at turn boundaries. Non-interactive runs (`pi -p`, bridges) stay synchronous because they have no push-back channel. Three ways out of a synchronous turn:

**1. Preemption (single-task foreground only).** Type while a foreground batch has run longer than `PI_SUBAGENT_PREEMPT_AFTER_MS` (default 30s) and the tool returns **early** with a partial result, the turn ends, and your message is read immediately. The members keep running in background and push their results back at the next turn boundary — unless you already fetched them with `subagent_collect`. Only fires in `ctx.mode === "tui"`: RPC and the voice app have no keyboard, so `hasPendingMessages()` there means something else.

**2. Mid-run instructions.** `subagent_tell` writes an instruction to a running member; it lands at that member's next `turn_end` without restarting it. Only **still-running** members receive it (a finished one shows up in `notDeliverable`); `message` is capped at 300 characters, counted in Unicode code points and rejected rather than truncated; `broadcast` and `sessionIds` are mutually exclusive. It reads like `subagent_tell({ sessionIds: ["sa-..."], message: "跳过集成测试，先跑单测" })`. Steering **adds** to the original task, it does not replace it — measured on a real run, the child executed both paths (7/7 turns); to stop an old direction you have to kill and re-dispatch.

**3. Stopping a running batch.** `Ctrl+Option+K` (`ctrl+alt+k`) in the TUI is the primary binding (no built-in conflict); `/kill-subagents` is the keyboard-free fallback for any mode. It reads the process IDs written to each run's ledger at spawn time (so background batches are reachable too), verifies via `ps -o pgid=` that the PID is still the process-group leader it recorded (a recycled PID is skipped rather than signalled), kills the group (SIGTERM, then SIGKILL after 5s for survivors), and reports exactly how many it signalled — including the session IDs it could not reach. When it cannot reach a process it says so explicitly with the session ID — it never reports "nothing to kill" while a task is still alive.

## Concurrent writes and stuck runs

**Write scopes.** Give each task in a batch a `writeScope` (path prefixes) and overlapping scopes are **rejected before anything spawns**:

```js
subagent({ tasks: [
  { agent: "worker",   task: "Rewire the session store", writeScope: ["src/auth"] },
  { agent: "verifier", task: "Cover the same paths",     writeScope: ["src/auth/login.ts"] },
]})
// rejected before any file is written: the parallel batch overlaps — worker and verifier both write src/auth
```

Overlap means one prefix covers the other at a path boundary: `src/auth` collides with `src/auth/login.ts`, not with `src/authx`. Scopes are anchored to each task's `cwd`, any `..` collapses to "whole repo", and a malformed `writeScope` already in the ledger is treated as "whole repo". Only tasks **inside one concurrent batch** are compared — chain steps run one after another. Across batches the check reads the ledger, so it sees runs written by other pi processes, and refuses a dispatch whose scope overlaps something still running. A task with no `writeScope` is unrestricted, and `subagent_status` marks it `范围: 未声明（无限制）`.

This is a **pre-dispatch** check, not a sandbox and not a security boundary: the reservations live in a ledger any same-uid process — including a child agent with `bash` — can rewrite, and tampering is silent (delete an entry and its reservation disappears). Real write interception needs a guard extension inside the child (P3, not built). Two batches in the same event-loop tick both read an empty ledger (TOCTOU); `subagent_continue` skips the gate on purpose.

**Names and cwds are checked before anything spawns.** A batch with one unparseable role name, or a `cwd` that is not a directory, is **rejected whole** in milliseconds — because a parallel batch is one `await`, so a member that dies at 0 ms is only reported when its siblings finish (measured once at 18 minutes). The rejection names the offending slot (`tasks[1]：…`) and lists paste-ready candidates. Single mode is exempt: it returns in the same turn with a ledger row and a resume handle.

**Stuck runs.** A run is `stuck` when it is still running, has produced no event for longer than its idle window, no tool is in progress, and it got past its first turn (a 3–10 s cold start is not "stuck"). "A tool is in progress" is bounded: once the silent time reaches the run's own `timeoutMs`, the tool no longer counts. The window is `min(5 min, timeoutMs / 4)` with a floor of twice the ledger write interval — 5 minutes at the default timeout, 60 seconds at `timeoutMs: 240000`. Nothing is killed by the detector, but a stuck run shows up in `subagent_status` (`◐2 verifier  8m  idle 6m · 3轮/2工具`) and the main agent gets one `sendMessage` when it is detected (`⚠ 子任务疑似卡住…**没有杀它**`), so a background run that goes quiet reaches you instead of waiting for a poll. `stuckAt` is written to the ledger, so `曾卡住: 5m 前检出` survives the run; the notification fires once.

**`timeoutMs` is a per-round budget, not a cap — and it's reported.** A run still making progress gets up to 3 extra rounds, each as long as the original, then a 5-minute grace; the real worst case is `timeoutMs × 4 + 5 min`. Every extension is written where the caller sees it: `extended` in the ledger, `run.extend` in the feed, `续命: N 轮` in `subagent_status`, `[已续 N 轮…]` in the result text.

## Logs and retention

Five files under `~/.pi/agent/subagent-runs/`, each with its own lifetime — and they are not interchangeable:

| File | Lifetime | What it is |
|---|---|---|
| `<sessionId>.json` | 24h | Ledger: status, turns, last tool, declared budget, **token usage** (input/output/cacheRead), `batchId`. 2-second overwrite — the disk holds the last frame, not a history |
| `<sessionId>.aN.out.json` | 24h | Full output, usage, stderr tail, `transcriptPath`, and **`errorMessage`** — the last assistant's own error; `output` is the mid-run progress line on failure, `errorMessage` is *why it died*. 0600, redacted on write |
| `_feed.jsonl` | forever | Activity timeline: `run.start` / `run.end` / `run.extend` / `run.stuck` / `run.reject` / `run.retry` / `gate.reject` / `deliver.fail`. Human-facing only — no code makes decisions from it |
| `_errors.log` | 1MB × 3 shards | Mechanism errors (spawn failed, ledger unwritable, notification undeliverable). Rotates to `<name>.<ts>-<pid>` so two processes never overwrite each other's evidence |
| `_index.jsonl` | forever (4MB shards) | `sessionId → transcript path`. The ledger dies in 24h; the pi session transcript lives for months. `bun run transcript <sessionId>` reads it |

**A crashed pi leaves a stale `running` record.** After 90 minutes with no update the ledger is rewritten to `failed/stale` on the next read. `stale` means "nobody updated this for 90 minutes", **not** "the process is dead": a background child is its own process group and can still finish after the parent pi is killed. Read the transcript before deleting anything. The ledger's `usage` **accumulates across resume attempts** while `.aN.out.json`'s is **per-attempt only**, so aggregate per role or batch from the ledger (filter by `batchId`) and never by summing `.out.json` files. **Secrets are redacted before they hit disk.** The task text lands on disk in three places (ledger, `_errors.log`, the feed's `run.start` summary), all through `redactForDisk` (token prefixes, `Bearer`/`Basic`, 32+ character random strings); a hit count is recorded (`taskRedacted` / `redacted`). The 32+ rule is deliberately trigger-happy — bare commit hashes get replaced too. `.out.json` holds the child's **output**, not the task, so it is not redacted; it is 0600 and pruned in 24h. What a child reads also lands in the **parent session transcript**, which pi writes 0644 with no retention policy — clean up after sensitive work.

## Tuning

| Env var | Default | Meaning |
|---|---|---|
| `PI_SUBAGENT_MAX_DEPTH` | `2` | Nesting depth. At the ceiling the `subagent*` tools are *removed from the child*, not denied after a call |
| `PI_SUBAGENT_MAX_CHILDREN` | `4` | Concurrent children **per process** — not a global cap. Background runs cap at `max - 1` so one slot is always reservable for foreground dispatch |
| `PI_SUBAGENT_DEPTH` | `0` | Set by the extension when spawning; don't set it yourself |
| `PI_TASK_ORIGIN` | `terminal` | Which channel this session counts as. Decides which teams are visible |
| `PI_SUBAGENT_READONLY` | unset | Set by the extension when a `readOnly` dispatch spawns. A child inherits it and **cannot widen itself** |
| `PI_DISABLE_PACKAGE_AGENTS` | unset | Set to anything to skip the package-level `agents/` layer (tests use this) |
| `PI_MUTATION_LOCK_WAIT_MS` | `600000` | How long `mutation-check` waits for another instance before giving up (exit 4) |
| `PI_SUBAGENT_PREEMPT` | `1` | Foreground preemption master switch. `0` = off |
| `PI_SUBAGENT_PREEMPT_AFTER_MS` | `30000` | How long a foreground batch must have run before an interruption can preempt it. `0` = immediately |
| `PI_SUBAGENT_OVERFLOW` | `0` | Extra slots **only** when the child limit is hit *and* a preempted batch is still running. Default `0` caps the machine at 4 concurrent children; set `4` to opt in to up to 8. |
| `PI_SUBAGENT_STEER` | `1` | Mid-run instruction channel master switch. `0` = `subagent_tell` refuses to write |
| `PI_SUBAGENT_STEER_DIR` | set by extension | Where a child looks for pending instructions. Don't set it yourself |
| `PI_SUBAGENT_MAX_STEER_TURNS` | `8` | How many instructions one child may receive. `0` = inject nothing |
| `PI_SUBAGENT_ROLE_MODELS` | `on` | `on` / `no-default` / `off`. `no-default` keeps `roleModels` but skips the per-model default level; `off` ignores the config layer. Unknown values fail open |
| `PI_SUBAGENT_LANG` | `zh` | UI language for the status line, the result panel and desktop notifications: `zh` / `zh-Hant` / `en`. Any other value (including `zh-CN`, `zh_TW`, `en-US`) falls back to `zh` — no locale detection. Read per call, so changing it needs no restart. Diagnostics and model-facing tool descriptions stay Chinese |
| `PI_CHANNEL_SENDER` | `~/.pi/agent/channel-sender.mjs` | ESM module exporting `sendToChannel`, used for cross-channel broadcast. Missing module → desktop notification only, dispatching unaffected |

`PI_SUBAGENT_MAX_CHILDREN` is a **per-process** limit; each child is a separate pi process with its own counter. Background dispatches get `max - 1` of those slots (one is kept for foreground, so dispatching 4 background tasks rejects the 4th rather than locking the session out for up to 85 minutes). By default `PI_SUBAGENT_OVERFLOW=0`, so a layer caps at **4** children (depth 2 worst case: `4 + 4×4 = 20` processes). If you opt in to `PI_SUBAGENT_OVERFLOW=4`, per layer it's `4 + 4 = 8`, and depth 2 worst case becomes `8 + 8×8 = 72` processes (~14 GB median, ~45 GB peak) — do that only on a machine with headroom. `PI_SUBAGENT_MAX_DEPTH=1` caps a layer at its own limit.

The default of **4 was calibrated on an 8-core / 16 GB Apple Silicon machine** — dispatching 4 at once once pushed load past 7 and froze the terminal. That number is a floor for weak hardware, not a recommendation for strong hardware: on a box with more cores and more RAM, raising it is the intended move (`PI_SUBAGENT_MAX_CHILDREN=8`). It does not auto-detect: macOS reports no usable free-memory figure, so any automatic guess would be as arbitrary as the constant.

## Architecture

Four design choices carry most of the behavior:

- **One composition root, pure leaves.** `extensions/subagent/index.ts` owns I/O and wiring; the other 19 files are leaves whose imports point one way only (see Module map). Nine of them (`scope`, `preempt`, `release`, `overflow`, `killtarget`, `cancel`, `batchdup`, `dispatchmode`, `lang`) are zero-I/O and unit-testable without spawning anything.
- **The ledger is the truth, not memory.** Every run writes `~/.pi/agent/subagent-runs/<sessionId>.json` (throttled 2 s, forced on terminal events), full output goes to `<sessionId>.aN.out.json`, parallel conclusions to `_board/<runId>/`, and status transitions to `_feed.jsonl`. Any pi process can read the ledger — `subagent_status`, `subagent_collect`, `subagent_continue` and `subagent_cancel` work across sessions/processes.
- **Children are real pi sessions.** Each member is spawned as `pi --session-id sa-…` in its own process group; the parent consumes its event stream. Status is `running | done | recovered | failed | cancelled`. A failed or cancelled run keeps its session, so `subagent_continue` resumes with the same `sessionId` + `cwd`.
- **Gates over promises.** `typecheck-gate` (TS pinned at 5.9.3, 0 errors under `extensions/subagent/`), `check-docs`, `check-public`, `bun test`, and a mutation suite (276 seeded defects — every one must make a test fail) run on each publish. Model-facing text stays Chinese; user-visible UI copy is read per call (`zh` / `zh-Hant` / `en`).

### Dispatch lifecycle

```text
 parent agent ── subagent({ tasks | chain }) ───────────────────────────┐
      │                                                                │
      ▼                                                                │
 [agents.ts] discover teams → resolve role/tools/model/scope           │
             write-scope gate → concurrency slots (MAX_CHILDREN) ◀─────┘
      │
      ▼ spawn  pi --session-id sa-…   (detached, own process group)
 ┌─────────────────────────────────────────────────────────────────┐
 │ child pi ── events (message / tool / status) ──▶ liveRuns       │
 │     │                                    │                      │
 │     │ throttled 2 s, forced on terminal  ▼                      │
 │     └────────────────────────▶ <sessionId>.json   (ledger)      │
 │                                  ├─ _feed.jsonl   (run.*)       │
 │                                  ├─ _board/<runId>/ (parallel)  │
 │                                  └─ .aN.out.json  (full output) │
 └─────────────────────────────────────────────────────────────────┘
      │
      ├─ done / recovered / failed / cancelled
      │    └─▶ status + summary + run.end ─▶ subagent_collect
      │                                      └▶ queueWake (background)
      ├─ stuck watcher ─▶ notify parent; subagent_tell steers mid-run
      └─ exit / crash / timeout ─▶ status finalized in ledger (2 s stale rewrite)
```

### Cancelling runs

```text
 subagent_cancel({ sessionIds | batchId })
      │
      ▼  [cancel.ts] selectCancelTargets
      │      this parent session only · status === running · empty target → error
      ▼  [index.ts] cancelOneRun   (shared with /kill-subagents)
   pid alive? ──no──▶ ledger still running & older than 5 s? ──▶ mark cancelled
      │ yes
      ▼  pgid === pid ?   argv contains --session-id <sessionId> ?   (pid-reuse guard)
      │
      ├─ SIGTERM to -pgid ──▶ cancelledRuns latch ──▶ ledger status = cancelled
      ├─ +5 s still alive ──▶ SIGKILL to -pgid
      └─ batch latch ──▶ queued members (not yet spawned) return cancelled, no spawn
      │
   late writes/results are dropped everywhere:
     · syncRun re-reads the disk ledger before every write — cancelled is sticky
       (only an explicit subagent_continue / resume may clear it)
     · queueWake / drainWake drop cancelled members
     · .out.json and subagent_collect show `cancelled`
```

## Module map

One file, one job; arrows are the **only** allowed import directions.
```
result.ts    (577)   outcome model, silent window  ← zero I/O, anyone may depend on it
scope.ts     (306)   write-scope gate: in-batch + cross-batch, path anchoring  ← zero I/O
agents.ts    (1547)  who may be dispatched + argv + precheck + child interpreter  → result
errlog.ts    (515)   mechanism error log + disk redaction + folding  ← zero repo deps
runs.ts      (1250)  ledger / full output / transcript index / stale rewrite / scope table  → result, errlog
stuck.ts     (261)   stuck criteria / watcher / entry lines / notice text  → runs
feed.ts      (312)   activity feed: envelope / normalize / merge / append+read  → errlog, runs
board.ts     (469)   parallel conclusions on disk: one file per member  → errlog, runs
steer.ts     (522)   parent → child instructions: one dir per session, wx create, rename consume  → runs
preempt.ts   (157)   preemption registry + tick decision + partial-result text  ← zero I/O
release.ts   (57)    batch registration release: drained / force  ← zero I/O
overflow.ts  (147)   shouldOverflow / overflowLimit / capacityText  ← zero I/O
killtarget.ts (53)   kill target by ledger pid + pid-reuse guard  ← zero I/O
cancel.ts    (28)    cancel target selection: this parent session + running only  ← zero I/O
batchdup.ts  (34)   in-batch duplicate role warning  ← zero I/O
dispatchmode.ts (25) effectiveBackground: parallel default + hasUI guard  ← zero I/O
lang.ts      (29)     UI language switch: zh / zh-Hant / en, read per call  ← zero I/O
notify.ts    (248)   desktop notifications  → result, errlog, lang
render.ts    (962)   TUI rendering  → result, agents, lang
index.ts     (5769)  dispatch + retry + seven tool registrations + wiring  → all
concurrency.ts (57)  concurrency pool: one failure doesn't lose its siblings' results
```

## Development

```bash
bun run test                  # unit tests; bare `bun test` also sweeps the agents/ playwright suites
bun scripts/mutation-check.ts # prove the tests actually catch regressions
bun run typecheck-gate        # types in extensions/subagent (gate: 0 errors)
bun run check-docs            # docs consistency, incl. generated team inventory
bun run release               # all gates + build:dist + npm publish ./dist
```

`agents/` holds 25 teams in this repo; only `pi-dev-team` and `gstack` ship, and `build:dist` turns that into a directory you can `ls` (one extra team and it exits 1). `bun run typecheck` is not judged green — `tests/` and `scripts/` have dozens of errors from the deliberately absent `@types/node`; `typecheck-gate` judges only `extensions/subagent/`, with TypeScript pinned at `5.9.3`. `bun run verify` is a manual tool, not a gate: it spawns real subagents (tokens, 1–3 minutes per case) to prove `stuck` / `cross` / `feed` / `board` actually fire on real processes. `mutation-check` runs in a throwaway clone (`$TMPDIR/pi-mutation-<pid>-*`), because this repo doubles as a pi runtime that a starting pi imports.

## Uninstall
`pi remove npm:pi-guild` (git: / npm: installs). Your `~/.pi/agent/agents/` is never touched — the package only reads its own bundled directory, so removing it removes the tools, not your data. License: MIT.
