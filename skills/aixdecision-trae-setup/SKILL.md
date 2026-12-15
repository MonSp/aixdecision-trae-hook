---
name: aixdecision-trae-setup
description: Wire aiXdecision's recurring software engineering checks into a TRAE project. Use when connecting verified handoff, test assertion review, code navigation, output retention, code behavior check, or next read-only tool selection to a real workflow (在 TRAE 项目中接线 aiXdecision 决策钩子). Not for installing the hook runtime or the decision service.
license: Apache-2.0
---

# Wire aiXdecision into a TRAE project

[简体中文](#在-trae-项目中接线-aixdecision)

Connect recurring software engineering decisions to real project events. The hook runtime and the decision service are installed once per machine (the `aixdecision-trae-hook` package); the agent prepares and installs the project binding, and the hook calls aiXdecision at runtime. This skill only writes the project's `.claude/aixdecision/` directory and never changes project code.

Locate the hook runtime directory `<HOOK_DIR>` — the directory holding the `trae-hook.mjs` adapter, whose absolute path appears in the global `hooks.json` hook command; `mcp\` and `runtime\` sit next to it — and start from the wiring template [assets/bindings-full.json](assets/bindings-full.json). Read the skills package `README.md` and `<HOOK_DIR>\runtime\harness\routes.json` for the exact field schemas and failure behavior; each scenario skill documents its own evidence fields.

## Check prerequisites

Stop and report when a check fails; do not write files yet.

1. **Git worktree**: `git rev-parse --show-toplevel` at the project root must succeed — the worktree identity is part of the evidence chain. Without Git only the Read gate works: search/output advisories skip silently and the verification/handoff chain can never approve. Stop unless the user explicitly accepts this degradation.
2. **Decision service**: `AIXDECISION_URL` holds the service's `/v1/decisions` endpoint (adapter default `http://127.0.0.1:8090/v1/decisions`), and `GET <service root>/health` must answer `"status": "ok"`. When the service requires authentication, also provide `AIXDECISION_API_KEY`. If the check fails, ask the user to start the service and retry — deploying it is out of scope here.
3. **MCP evidence server** (needed by the MCP scenarios): check TRAE's MCP settings (Settings → MCP) for `aix-evidence`. When missing, hand the user this registration template, replacing `<HOOK_DIR>` with their install location:
   `{"mcpServers": {"aix-evidence": {"command": "node", "args": ["<HOOK_DIR>\\mcp\\aix-evidence-server.mjs"]}}}`
4. **Node.js 20+** on `PATH` — the adapter, the hook runtime, and the MCP server are all Node scripts.

## Select scenarios and evidence sources

Ask the user once: every scenario (default) or a minimal set. State the difference clearly — only the delivery gate hard-blocks (and each `verification_ref` passes at most once); every other scenario is advisory and never interrupts execution. Deterministic conditions (fewer than two search candidates, output below `minOutputChars`) live in the adapter and skip the decision silently.

| Scenario Skill | Bound event | TRAE trigger | Signal | Mode |
| --- | --- | --- | --- | --- |
| `aix-code-navigation`（代码导航） | `navigation.choose_next_file` | Grep/Glob post + Read pre | `suggest_file` | advisory (opt-in deny) |
| `aix-current-output-retention`（输出保留） | `context.before_compact_output` | Shell/Bash output over the threshold | `rank_retention` | advisory |
| `aix-test-assertion-rule`（测试断言） | `review.check_test_assertion` | MCP `aix_test_rule` | `flag_missing_business_assertion` / `no_assertion_gap_indicated` | advisory |
| `aix-code-predicate`（代码行为） | `code.check_concrete_behavior` | MCP `aix_behavior` | `behavior_holds` / `behavior_not_holds` | advisory |
| `aix-tool-selection`（工具选择） | `dispatch.select_read_tool` | MCP `aix_tool_choice` | `suggest_read_tool` | advisory |
| `aix-completion-verification-claim`（完成验证） | `delivery.before_handoff` | MCP `aix_verify_handoff` → `aix_handoff` | `handoff_evidence_supported` / `collect_completion_evidence` | **hard gate** |

The MCP evidence tools return `{ aixdecision: { event, fields } }` themselves; built-in tools get their evidence synthesized by the adapter through `synth`. A custom evidence tool returns the same envelope mapped onto the fields in `routes.json`, fills `goal` from `historyGoal` only when the tool output lacks it, and handles non-decided receipts with a safe project fallback.

## Plan, apply, and verify

1. **`<project>/.claude/aixdecision/bindings.json`** — copy [assets/bindings-full.json](assets/bindings-full.json) and drop unneeded entries for a minimal wiring. Field notes:
   - `tool` takes a canonical name. Built-ins are `Grep`/`Glob`/`Read`/`Shell`/`Bash`; the adapter normalizes TRAE's host names (`RunCommand`, `Exec`, deferred dispatch names) onto those rows. MCP tools use `mcp_<server>_<tool>`; the adapter matches the exact name or the `<tool>` suffix, so TRAE's `mcp__<server>__<tool>` form hits the same row.
   - `synth` selects the host evidence synthesis for built-ins: `search` (search candidates from Grep/Glob), `output` (output retention on command results), `readgate` (read gate on Read). MCP tools carry their own envelope and need none.
   - `historyGoal` stays `"Decision goal:"` — the **task goal** is the most recent declaration of it, from either source: the agent reports the evolving task goal through the MCP `aix_goal` tool (`scope=task`), or a user message line starting with the marker states it explicitly; whichever is newer wins. The agent can also report the **current step intent** (e.g. "find the implementation of X") with `scope=step`; steps are tracked alongside the task goal (never overwriting it) and expire on the next user message, and evidence goals are composed as `任务: …；当前步骤: …`. With no declaration the adapter falls back to a composite of the session's initial request and its most recent message. Until the agent reports, decision feedback nudges it (at most once per user turn, five per session) to call `aix_goal`.
   - The Read gate is advisory by default; add `"deny": true` to its entry to deny other search hits. `matchInput` names the input field holding the path (`file_path` by default).
   - `minOutputChars` is a deterministic threshold; smaller outputs never trigger a decision (default 200).
   - The delivery binding also sets `verificationTool`; optional `requiredChecks`, `consumer`, and `output` keep the upstream semantics.
2. **`<project>/.claude/aixdecision/.gitignore`**:

   ```
   # Local aiXdecision runtime artifacts
   *
   !.gitignore
   !bindings.json
   ```

   `bindings.json` is the project's wiring configuration and goes into version control (the upstream installer likewise keeps the `--bindings` source file in the project); receipts and other runtime artifacts stay local.
3. To unwire later, remove or rename `bindings.json` — unbound tools never trigger a decision.

Then verify with real tool calls:

1. A cross-file Grep (hits in at least two files) should put a `suggest_file` suggestion into the tool feedback.
2. Reading the suggested file passes; another search hit gets an advisory hint (denied only with `deny: true`); a file outside the candidates is unconstrained.
3. A Shell command whose output exceeds the threshold yields `rank_retention`; a small output triggers nothing.
4. Receipts land in `.claude/aixdecision/receipts/<session_id>/`, one per decision, with `result.status: "decided"` (the read gate records `continue`/`advisory`/`deny`/`fail-open`).
5. When nothing fires, read the tail of `<HOOK_DIR>\transcripts\tool-names.log` — every row logs `tool` (the host's actual name), `matched` (the binding hit), and `inputKeys` (the `tool_input` shape). Deterministic skips stay silent by design. Also exercise a tool failure and a model timeout once: the read gate fails open and advisories degrade gracefully.

## Delivery notes

When wiring completes, tell the user three things:

- **goal rule** (two levels): goals emerge over turns — the agent reports the task goal with `aix_goal` (`scope=task`) once it becomes clear and again whenever it changes or refines, and the current step intent (e.g. "find the implementation of X") with `scope=step`, which expires on the next user message. The most recent task report (or explicit `Decision goal: ...` user line) is the task goal; evidence goals are composed as `任务: …；当前步骤: …`, so small tool calls follow the current step while output retention and handoff stay anchored to the task. Until an `aix_goal` report arrives, decision feedback nudges the agent to make one (once per user turn); with no declaration at all the adapter uses a composite of the initial request and the latest message. The evidence tools also take `goal` directly — pass it whenever known.
- **where receipts live**: `.claude/aixdecision/receipts/<session_id>/*.json`, each carrying the outcome (`continue`/`advisory`/`deny`) and the model result; per-call token usage is `result.usage`, and the decision service appends its usage log to the file named by `AIXDECISION_USAGE_LOG` when that variable is set.
- **delivery gate usage** (when wired): call `aix_verify_handoff` with the acceptance conditions (a non-empty string array), the actual Git `current_revision`, and current-revision receipts shaped `{ check, revision, exit_code }` (unique check names, `exit_code: 0`); each acceptance entry must equal a `check` name **verbatim** — the completion gate matches them pairwise and denies otherwise. It returns the `verification_ref`. Pass that reference unchanged into `aix_handoff`. Insufficient evidence, a stale revision, or a reused reference is denied — each reference passes at most once.

---

# 在 TRAE 项目中接线 aiXdecision

把重复发生的软件工程决策接到真实项目事件上。hook 运行时与决策服务按机器安装一次（`aixdecision-trae-hook` 分发包）；接线由 Agent 准备并写入项目绑定，日常执行由钩子在运行时调用 aiXdecision。本 skill 只写项目的 `.claude/aixdecision/` 目录，不改项目代码。

先定位 hook 运行时安装目录 `<HOOK_DIR>`（`trae-hook.mjs` 适配器所在目录，绝对路径在全局 `hooks.json` 的钩子命令里；`mcp\` 与 `runtime\` 和它同级），以接线模板 [assets/bindings-full.json](assets/bindings-full.json) 为起点。字段规范与失败行为见 skills 包 `README_cn.md` 与 `<HOOK_DIR>\runtime\harness\routes.json`；各场景的证据字段语义见对应场景 Skill。

## 前置检查

任一失败即停下报告，不要继续写文件。

1. **git 工作树**：在项目根执行 `git rev-parse --show-toplevel` 必须成功——worktree 身份是证据链的一部分。非 git 项目只有 Read 门禁可用：搜索/输出类建议静默跳过，完成验证/交付链路拿不到工作树身份（验证记不上、交付一律 deny）。除非用户明确接受这个降级，否则停下。
2. **决策服务**：`AIXDECISION_URL` 传服务的 `/v1/decisions` 地址（适配层默认 `http://127.0.0.1:8090/v1/decisions`），`GET <服务根>/health` 需返回 `"status": "ok"`；服务启用鉴权时还需提供 `AIXDECISION_API_KEY`。不通则提示用户启动决策服务后重试——服务怎么部署不在本 skill 范围内。
3. **MCP 证据服务器**（MCP 场景需要）：检查 TRAE 的 MCP 配置（设置 → MCP）是否注册了 `aix-evidence`。未注册时给出注册模板，`<HOOK_DIR>` 由用户安装位置替换：
   `{"mcpServers": {"aix-evidence": {"command": "node", "args": ["<HOOK_DIR>\\mcp\\aix-evidence-server.mjs"]}}}`
4. **Node.js 20+** 在 `PATH` 上——适配器、hook 运行时和 MCP 服务器都是 Node 脚本。

## 选场景与证据来源

问用户一次：全场景（默认）还是精简。把差异说清——只有交付门禁硬拦截（且同一 `verification_ref` 最多放行一次），其余全是建议，不阻断执行。确定性条件（候选 <2、输出低于 `minOutputChars` 等）留在适配层，静默跳过决策。

| 场景 Skill | 绑定事件 | TRAE 触发来源 | 信号 | 模式 |
| --- | --- | --- | --- | --- |
| `aix-code-navigation`（代码导航） | `navigation.choose_next_file` | Grep/Glob 后置 + Read 前置 | `suggest_file` | 建议（可选硬拦） |
| `aix-current-output-retention`（输出保留） | `context.before_compact_output` | Shell/Bash 输出超阈值 | `rank_retention` | 建议 |
| `aix-test-assertion-rule`（测试断言） | `review.check_test_assertion` | MCP `aix_test_rule` | `flag_missing_business_assertion` / `no_assertion_gap_indicated` | 建议 |
| `aix-code-predicate`（代码行为） | `code.check_concrete_behavior` | MCP `aix_behavior` | `behavior_holds` / `behavior_not_holds` | 建议 |
| `aix-tool-selection`（工具选择） | `dispatch.select_read_tool` | MCP `aix_tool_choice` | `suggest_read_tool` | 建议 |
| `aix-completion-verification-claim`（完成验证） | `delivery.before_handoff` | MCP `aix_verify_handoff` → `aix_handoff` | `handoff_evidence_supported` / `collect_completion_evidence` | **硬门禁** |

MCP 证据工具自行返回 `{ aixdecision: { event, fields } }` 信封；内置工具由适配层按 `synth` 合成证据。自定义取证工具返回映射到 `routes.json` 各字段的同样信封，只在工具输出缺少 `goal` 时按 `historyGoal` 补取，并用项目自己的兜底处理非 decided 回执。

## 计划、安装、验证

1. **`<项目根>/.claude/aixdecision/bindings.json`**——以 [assets/bindings-full.json](assets/bindings-full.json) 为模板，精简接线时删除不需要的条目即可。格式要点：
   - `tool` 用规范名：内置工具是 `Grep`/`Glob`/`Read`/`Shell`/`Bash`，TRAE 的宿主名（`RunCommand`、`Exec`、延迟派发名）由适配层归一到这些绑定行；MCP 工具写 `mcp_<server>_<tool>`，适配层按完全名或 `<tool>` 后缀匹配，TRAE 报告的 `mcp__<server>__<tool>` 命中同一行。
   - `synth` 指定内置工具的宿主证据合成：`search`（Grep/Glob 检索候选）、`output`（命令输出保留）、`readgate`（Read 门禁）。MCP 工具自带信封则不需要。
   - `historyGoal` 保留 `"Decision goal:"`——**任务目标**取"最近一次声明"，声明有两个来源：agent 通过 MCP `aix_goal`（`scope=task`）上报随任务演进的任务目标，或用户消息里以该标记开头的行显式声明；谁更新谁生效。agent 还可用 `scope=step` 上报**当前步骤意图**（如"找到 xxx 的实现"）——步骤单独记录、不覆盖任务目标，随下一条用户发言失效，证据 goal 合成"任务: X；当前步骤: Y"。没有任何声明时，适配层用复合回退目标（初始请求 + 最近一条用户发言）。agent 未上报前，决策反馈会提示它调用 `aix_goal` 上报思考总结出的目标（每轮最多一次、每会话最多 5 次）。
   - Read 门禁默认只提示不拦截；在该条目加 `"deny": true` 才拒绝其它检索候选。`matchInput` 指定入参里存路径的字段（默认 `file_path`）。
   - `minOutputChars` 是确定性阈值，小于它的输出不触发决策（默认 200）。
   - 交付绑定另写 `verificationTool`；可选 `requiredChecks`、`consumer`、`output` 语义与原版一致。
2. **`<项目根>/.claude/aixdecision/.gitignore`**：

   ```
   # Local aiXdecision runtime artifacts
   *
   !.gitignore
   !bindings.json
   ```

   bindings.json 是项目的接线配置，进版本控制（原版安装器同样把 `--bindings` 源文件留在项目里）；回执等运行产物全部留在本地。
3. 之后要停用接线，删掉或改名 `bindings.json` 即可——没有绑定的工具不会触发决策。

用真实工具验证：

1. 跨多文件的 Grep（命中 ≥2 个文件）应在工具反馈里带出 `suggest_file` 建议。
2. 读建议文件放行；读其它检索候选默认只提示（`deny: true` 时拒绝）；候选外文件不受约束。
3. 输出超阈值的 Shell 命令产出 `rank_retention`；小输出不触发。
4. 回执落在 `.claude/aixdecision/receipts/<session_id>/`，每次决策一条，`result.status: "decided"`（Read 门禁记 `continue`/`advisory`/`deny`/`fail-open`）。
5. 没有建议也没有回执时，读 `<HOOK_DIR>\transcripts\tool-names.log` 末尾几行——每行记 `tool`（TRAE 实际工具名）、`matched`（命中的绑定）、`inputKeys`（入参形状）。确定性跳过静默是设计如此。另补测一次工具失败与模型超时：门禁 fail-open、建议正常降级。

## 交付说明

接线完成后告诉用户三件事：

- **goal 规则（双层）**：目标随对话逐渐梳理——agent 在任务目标清晰时调用 `aix_goal`（`scope=task`）上报，变化或修订时再报；当前步骤意图（如"找到 xxx 的实现"）用 `scope=step` 上报，随下一条用户发言失效。最近一次任务上报（或用户显式 `Decision goal: ...` 行）是任务目标；证据 goal 合成"任务: X；当前步骤: Y"——小工具请求跟步骤走，输出保留/交付锚任务。agent 未上报前，决策反馈会提示它交出思考总结出的目标（每轮一次）；完全没有声明时，适配层用"初始请求 + 最近一条发言"复合回退。证据工具也直接接受 `goal` 入参——知道就传。
- **回执在哪**：`.claude/aixdecision/receipts/<session_id>/*.json`，含 outcome（continue/advisory/deny）与模型判定；单次 token 用量在 `result.usage`，决策服务启用 `AIXDECISION_USAGE_LOG`（值为日志文件路径）后还会追加服务端用量日志。
- **交付门禁用法**（如接了）：先 `aix_verify_handoff`（传验收条件字符串数组 + 实际 Git `current_revision` + 形如 `{ check, revision, exit_code }` 的当前版本回执，检查名唯一且 `exit_code: 0`；**每条 acceptance 必须与对应 `check` 名逐字相等**，完成门禁按二者配对判定，不相等即 deny）拿 `verification_ref`，再把它原样传入 `aix_handoff`；证据不足、版本不符或引用重复使用都会被 deny——同一引用最多放行一次。
