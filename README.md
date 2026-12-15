# aiXdecision TRAE Hook

English | [简体中文](#中文)

Wire aiXdecision's recurring software-engineering decisions into [TRAE](https://www.trae.cn/): a hook adapter plus an MCP evidence server that let the decision model choose the next file to read, rate output retention for context compaction, review test assertions, check concrete code behavior, pick the next read-only tool, and gate handoff on verified completion.

This repository is the **TRAE client side only**. The aiXdecision decision service and model weights are deployed separately (service code with batching/NF4/Windows fixes: [MonSp/aiXdecision-4b](https://github.com/MonSp/aiXdecision-4b); model: [aiXcoder/aiXdecision-261115](https://huggingface.co/aiXcoder/aiXdecision-261115)); the hook only calls `POST <service>/v1/decisions`.

## Components

| Path | What it is |
| --- | --- |
| `trae-hook.mjs` | TRAE adapter: session env injection, goal capture (agent `aix_goal` reports and `Decision goal:` lines), tool-name normalization (`RunCommand`/`Exec` → `Shell`, `mcp__<server>__<tool>` suffix matching), host evidence synthesis for built-in tools, per-session runtime dispatch |
| `runtime/` | The aiXdecision hook runtime (evidence envelopes, worktree identity, receipts, one-time handoff gate) |
| `mcp/aix-evidence-server.mjs` | Stdio MCP evidence server: `aix_goal` / `aix_navigate` / `aix_behavior` / `aix_test_rule` / `aix_retention` / `aix_tool_choice` / `aix_verify_handoff` / `aix_handoff` |
| `install.ps1` | Windows installer: copies the runtime into every TRAE data dir, merges `hooks.json`, writes BOM-free JSON, grants sandbox write permissions |
| `skills/aixdecision-trae-setup/` | Skill that writes the per-project binding configuration and verifies the chain |

## Requirements

- Windows, TRAE (data dir `~\.trae-cn` or `~\.trae`), Node.js 20+, Git
- A reachable aiXdecision decision service (`POST /v1/decisions`); bring your own API key when the service runs with `--require-api-key`
- Projects must be Git worktrees — the worktree identity is part of the evidence chain. Without Git only the read gate works.

## Install

```powershell
git clone https://github.com/MonSp/aixdecision-trae-hook.git
cd aixdecision-trae-hook
.\install.ps1 -ServiceUrl http://<decision-host>:8090/v1/decisions -ApiKey <key>
```

The installer copies `trae-hook.mjs`, `runtime/` and `mcp/` into each TRAE data dir (`~\.trae-cn\aixdecision`, `~\.trae\aixdecision` — both when both editions are present; override with `-DataDir`), merges the hook entries into `hooks.json` (hook commands use node's absolute path and the `&` call operator, which the sandbox requires), grants sandbox write permissions for the install dir and explicit `-ProjectDir` paths (each wired project is granted as passed — there is no implicit current-directory default), and writes `config.json` (never published — see `.gitignore`). Re-running the installer updates the install in place: endpoint settings resolve `-ServiceUrl`/`-ApiKey` → `AIXDECISION_URL`/`AIXDECISION_API_KEY` → existing `config.json` → runtime default, so a refresh needs no arguments (and on a refresh `sandbox.json` is left untouched unless `-ProjectDir` is passed). JSON is written without a BOM — PowerShell 5.1's `Set-Content -Encoding UTF8` would break TRAE's and Node's JSON parsing. Pass `-SkipSandboxConfig` to leave `sandbox.json` untouched.

Then register the evidence MCP server in TRAE (Settings → MCP), using the path printed by the installer:

```json
{"mcpServers": {"aix-evidence": {"command": "node", "args": ["C:\\Users\\<you>\\.trae-cn\\aixdecision\\mcp\\aix-evidence-server.mjs"]}}}
```

## Wire a project

Decision policy is **per project**: nothing triggers until the project binds tools to decision events. Install `skills/aixdecision-trae-setup/` into TRAE and ask it to wire the project, or write `<project>\.claude\aixdecision\bindings.json` by hand (start from `skills/aixdecision-trae-setup/assets/bindings-full.json`, field reference in `runtime/harness/claude-code/bindings.example.json`) plus a local-only `.gitignore` in the same directory.

| Scenario | Bound event | Trigger | Mode |
| --- | --- | --- | --- |
| Code navigation | `navigation.choose_next_file` | Grep/Glob post + Read pre | advisory (opt-in deny) |
| Output retention | `context.before_compact_output` | command output over `minOutputChars` | advisory |
| Test assertion review | `review.check_test_assertion` | MCP `aix_test_rule` | advisory |
| Code behavior check | `code.check_concrete_behavior` | MCP `aix_behavior` | advisory |
| Next tool selection | `dispatch.select_read_tool` | MCP `aix_tool_choice` | advisory |
| Verified handoff | `delivery.before_handoff` | MCP `aix_verify_handoff` → `aix_handoff` | **hard gate** |

Only the delivery gate blocks execution, and each `verification_ref` passes at most once. Every `acceptance` entry must equal a `receipts[].check` name verbatim — the completion gate matches them pairwise and denies otherwise.

## How it works

- **goal (two levels)**: goals emerge over turns — the agent reports the **task goal** through the MCP `aix_goal` tool (`scope=task`, default) and the **current step intent** (e.g. "find the implementation of X") with `scope=step`. Step reports are tracked alongside the task goal (never overwriting it) and expire on the next user message. The most recent task declaration — the agent's report or an explicit `Decision goal:` line in a user message — is the task goal; with no declaration at all the adapter falls back to a composite of the session's initial request and its most recent message. Evidence goals are composed as `任务: …；当前步骤: …` so small tool calls follow the current step while output retention and handoff stay anchored to the task. Evidence tools also accept a per-call `goal` (highest priority). Until the agent reports, decision feedback nudges it (once per user turn, five per session) to call `aix_goal`.
- **receipts**: one JSON per decision under `<project>\.claude\aixdecision\receipts\<session>\`, with the outcome (`continue`/`advisory`/`deny`/`fail-open`) and the model result; per-call token usage is in `result.usage`.
- **deterministic skips are silent by design**: the candidate unit is a **file** — only cross-file searches (hits in ≥2 files) trigger navigation; fewer than two candidate files or output below `minOutputChars` never calls the model. Hits shown in the tool output with no suggestion usually mean a single-file search, not a rejected decision.
- **fail-open**: the read gate never bricks reads; every adapter or model failure falls back to normal execution (the delivery gate is the exception — it denies).
- **diagnostics**: `<install>\transcripts\tool-names.log` logs every hook dispatch with the host's actual tool name, the LLM-facing name, the binding matched, and the `tool_input` shape. Set `AIXDECISION_RESP_LOG=1` to also log a truncated `tool_response` sample (`resp` field) — handy for inspecting how host responses are parsed into candidates.

## Troubleshooting

- **Hooks not firing at all**: enable them in TRAE (Settings → Hooks; `global_hooks_enabled` is off by default). `hooks.json` is hot-reloaded — edits take effect without a restart.
- **Hook dispatch log**: `%APPDATA%\Trae\logs\<timestamp>\Modular\agent-hooks.log` (Trae CN: `%APPDATA%\Trae CN\logs\...`) shows every dispatch with Event, Command, stdin, stderr and Exit Code. TRAE runs hooks with `ExecEnv: Sandbox`, where `node` may not be on `PATH` and quoted paths need the `&` call operator — the installer writes the command accordingly.
- **Sandbox blocks hook writes** (`Not allow operate files: ...\transcripts\...`): the hook writes transcripts and receipts — grant write access to the install dir and each wired project's `.claude\aixdecision` in `sandbox.json` (Settings → Sessions → custom sandbox config) and/or `permission\global.json` (`resourceAuthorization.filesystem.readWrite`). The installer merges both; re-run it with `-ProjectDir` after wiring new projects.
- **`Unexpected token` when parsing `config.json`**: it must be UTF-8 **without** BOM (the installer writes it correctly; don't re-save it with PowerShell 5.1 `Set-Content -Encoding UTF8`).
- **MCP tools "only record evidence"**: by design — `aix_navigate` etc. return the evidence envelope; `suggest_file`/`rank_retention` feedback is injected by the PostToolUse hook after the decision service answers. Check the receipts to confirm the decision ran.
- **Search shows hits but no `suggest_file`**: navigation runs on cross-file searches only — the candidate unit is a file. A single-file `content` search (hit lines like `32:text`, no path) yields one candidate and stays silent by design. If candidate parsing looks wrong, set `AIXDECISION_RESP_LOG=1` and check the `resp` sample in `transcripts\tool-names.log`.
- **Two log lines per tool call**: TRAE matches the hook matcher against both `tool_name` and `llm_tool_name` (e.g. `RunCommand`/`Shell`), so one call dispatches twice; the adapter dedupes per `(call, event)` and processes only the first.

## Configuration

`config.json` next to `trae-hook.mjs` holds `url` (the `/v1/decisions` endpoint) and `apiKey`, written by the installer. Environment variables take precedence: `AIXDECISION_URL`, `AIXDECISION_API_KEY`, `AIXDECISION_TIMEOUT_MS` (decision timeout, default 20000 ms), `AIXDECISION_RESP_LOG` (set to `1` to log a truncated `tool_response` sample per dispatch).

## Uninstall

Remove the `trae-hook.mjs` entries from `hooks.json`, delete `~\.trae-cn\aixdecision\`, and delete each project's `.claude\aixdecision\bindings.json` (unbound tools never trigger a decision).

## License

Apache-2.0. The `runtime/` directory contains the aiXdecision hook runtime by [aiXcoder](https://huggingface.co/aiXcoder), redistributed under the same license.

---

# 中文

把 aiXdecision 的重复性软件工程决策接进 [TRAE](https://www.trae.cn/)：hook 适配器 + MCP 证据服务器，让决策模型帮你选下一个该读的文件、评估输出保留价值、审查测试断言、判断代码行为、挑选下一个只读工具，并在交付前做完成验证硬门禁。

本仓库只是 **TRAE 客户端侧**。aiXdecision 决策服务与模型权重单独部署（服务代码，含组批/NF4/Windows 修复：[MonSp/aiXdecision-4b](https://github.com/MonSp/aiXdecision-4b)；模型：[aiXcoder/aiXdecision-261115](https://huggingface.co/aiXcoder/aiXdecision-261115)）；hook 只负责调用 `POST <服务>/v1/decisions`。

## 组成

| 路径 | 说明 |
| --- | --- |
| `trae-hook.mjs` | TRAE 适配器：会话环境注入、goal 捕获（agent `aix_goal` 上报与 `Decision goal:` 行）、工具名归一（`RunCommand`/`Exec` → `Shell`，`mcp__<server>__<tool>` 后缀匹配）、内置工具的宿主证据合成、按会话分派运行时 |
| `runtime/` | aiXdecision hook 运行时（证据信封、工作树身份、回执、一次性交付门禁） |
| `mcp/aix-evidence-server.mjs` | stdio MCP 证据服务器：`aix_goal` / `aix_navigate` / `aix_behavior` / `aix_test_rule` / `aix_retention` / `aix_tool_choice` / `aix_verify_handoff` / `aix_handoff` |
| `install.ps1` | Windows 安装脚本：复制运行时到每个 TRAE 数据目录、合并 `hooks.json`、无 BOM 写 JSON、放行沙箱写权限 |
| `skills/aixdecision-trae-setup/` | 项目接线 skill：写项目级绑定配置并验证链路 |

## 前置条件

- Windows、TRAE（数据目录 `~\.trae-cn` 或 `~\.trae`）、Node.js 20+、Git
- 可访问的 aiXdecision 决策服务（`POST /v1/decisions`）；服务启用 `--require-api-key` 时自备 API key
- 项目必须是 git 工作树——worktree 身份是证据链的一部分；非 git 项目只有读门禁可用

## 安装

```powershell
git clone https://github.com/MonSp/aixdecision-trae-hook.git
cd aixdecision-trae-hook
.\install.ps1 -ServiceUrl http://<决策服务主机>:8090/v1/decisions -ApiKey <key>
```

安装脚本把 `trae-hook.mjs`、`runtime/`、`mcp/` 复制到每个 TRAE 数据目录（`~\.trae-cn\aixdecision`、`~\.trae\aixdecision`——两个版本并存时装两处，`-DataDir` 可显式指定），合并 `hooks.json` 钩子条目（钩子命令用 node 绝对路径 + `&` 调用运算符，沙箱必需），放行安装目录与显式传入的 `-ProjectDir` 路径的沙箱写权限（逐项目传入，不再默认并入当前目录），并写入 `config.json`（本地配置，不入库，见 `.gitignore`）。再次运行安装脚本即原地更新：端点按 `-ServiceUrl`/`-ApiKey` → `AIXDECISION_URL`/`AIXDECISION_API_KEY` → 已有 `config.json` → 运行时默认值取值，重跑无需参数（更新运行不传 `-ProjectDir` 时 `sandbox.json` 保持不动）。JSON 一律无 BOM 写入——PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会破坏 TRAE 与 Node 的 JSON 解析。`-SkipSandboxConfig` 可跳过 `sandbox.json`。

然后在 TRAE（设置 → MCP）注册证据服务器，路径用安装脚本打印的那行：

```json
{"mcpServers": {"aix-evidence": {"command": "node", "args": ["C:\\Users\\<你>\\.trae-cn\\aixdecision\\mcp\\aix-evidence-server.mjs"]}}}
```

## 项目接线

决策策略是**按项目**的：项目没写绑定前，任何工具都不会触发决策。把 `skills/aixdecision-trae-setup/` 装进 TRAE 后让它接线项目，或手工写 `<项目>\.claude\aixdecision\bindings.json`（模板：`skills/aixdecision-trae-setup/assets/bindings-full.json`，字段参考：`runtime/harness/claude-code/bindings.example.json`），同目录放一个只留本地的 `.gitignore`。

| 场景 | 绑定事件 | 触发 | 模式 |
| --- | --- | --- | --- |
| 代码导航 | `navigation.choose_next_file` | Grep/Glob 后置 + Read 前置 | 建议（可选硬拦） |
| 输出保留 | `context.before_compact_output` | 命令输出超 `minOutputChars` | 建议 |
| 测试断言审查 | `review.check_test_assertion` | MCP `aix_test_rule` | 建议 |
| 代码行为判断 | `code.check_concrete_behavior` | MCP `aix_behavior` | 建议 |
| 下一步工具选择 | `dispatch.select_read_tool` | MCP `aix_tool_choice` | 建议 |
| 完成交付 | `delivery.before_handoff` | MCP `aix_verify_handoff` → `aix_handoff` | **硬门禁** |

只有交付门禁硬拦截，且同一 `verification_ref` 最多放行一次。`aix_verify_handoff` 的每条 `acceptance` 必须与 `receipts[].check` 名称逐字相等——完成门禁按配对判定，不相等即 deny。

## 运行机制

- **goal（双层）**：目标随对话逐渐梳理——agent 通过 MCP `aix_goal` 上报**任务目标**（`scope=task`，默认）与**当前步骤意图**（`scope=step`，如"找到 xxx 的实现"）。步骤单独记录、不覆盖任务目标，随下一条用户发言失效。最近一次任务声明（agent 上报或用户消息里的 `Decision goal:` 行）是任务目标；完全没有声明时，适配层用"初始请求 + 最近一条发言"复合回退。证据 goal 合成"任务: X；当前步骤: Y"——小工具请求（导航/读门禁）跟步骤走，输出保留/交付锚任务。证据工具也直接接受 `goal` 入参（优先级最高）。agent 未上报前，决策反馈会提示它交出思考总结出的目标（每轮一次、每会话最多 5 次）。
- **回执**：每次决策一条 JSON，落在 `<项目>\.claude\aixdecision\receipts\<会话>\`，含 outcome（`continue`/`advisory`/`deny`/`fail-open`）与模型判定；单次 token 用量在 `result.usage`。
- **确定性跳过是设计如此**：候选单位是**文件**——只有命中分布在 ≥2 个文件的跨文件检索才触发导航决策；候选文件 <2 或输出低于 `minOutputChars` 时不会调用模型。工具明明显示命中却没有建议，通常是单文件检索，不是决策服务否决。
- **fail-open**：读门禁永不堵死读取，适配器或模型失败一律回退正常执行（交付门禁除外——它 deny）。
- **排查**：`<安装目录>\transcripts\tool-names.log` 记录每次钩子派发的宿主实际工具名、LLM 名、命中的绑定和 `tool_input` 形状。设 `AIXDECISION_RESP_LOG=1` 会附带截断的 `tool_response` 采样（`resp` 字段），可直接核对宿主响应被解析成候选的形状。

## 排障

- **钩子完全不触发**：在 TRAE 设置 → Hooks 打开开关（`global_hooks_enabled` 默认关闭）。`hooks.json` 改完即热加载，无需重启。
- **钩子派发日志**：`%APPDATA%\Trae\logs\<时间戳>\Modular\agent-hooks.log`（Trae CN：`%APPDATA%\Trae CN\logs\...`），逐次记录 Event、Command、stdin、stderr、Exit Code。TRAE 以 `ExecEnv: Sandbox` 执行钩子——沙箱 PATH 里可能没有 `node`，引号路径必须配 `&` 调用运算符，安装脚本生成的命令已按此处理。
- **沙箱拦截写盘**（`Not allow operate files: ...\transcripts\...`）：钩子要写 transcripts 与回执——在 `sandbox.json`（设置 → 会话 → 自定义沙箱配置）和/或 `permission\global.json`（`resourceAuthorization.filesystem.readWrite`）放行安装目录与各项目的 `.claude\aixdecision`。安装脚本两处都会合并；新接线项目后可用 `-ProjectDir` 重跑。
- **`config.json` 报 `Unexpected token`**：必须是 UTF-8 **无 BOM**（安装脚本写入正确；别用 PowerShell 5.1 的 `Set-Content -Encoding UTF8` 重新保存）。
- **MCP 工具"只留痕不建议"**：设计如此——`aix_navigate` 等只返回证据信封，`suggest_file`/`rank_retention` 建议由 PostToolUse 钩子调决策服务后注入工具反馈。可查回执确认决策已执行。
- **检索有命中却无 `suggest_file`**：导航决策只对跨文件检索触发——候选单位是文件，单文件 `content` 检索（命中行是 `行号:文本` 无路径）只会补出 1 个候选，按 <2 静默。候选解析存疑时设 `AIXDECISION_RESP_LOG=1`，看 `transcripts\tool-names.log` 里的 `resp` 采样。
- **一次工具调用记两条日志**：TRAE 的 matcher 同时按 `tool_name` 与 `llm_tool_name` 匹配（如 `RunCommand`/`Shell`），一次调用派发两次钩子；适配层按 `(call, event)` 去重，只处理第一次。

## 配置

`trae-hook.mjs` 同目录的 `config.json` 存 `url`（`/v1/decisions` 端点）与 `apiKey`，安装脚本写入。环境变量优先：`AIXDECISION_URL`、`AIXDECISION_API_KEY`、`AIXDECISION_TIMEOUT_MS`（决策超时，默认 20000 毫秒）、`AIXDECISION_RESP_LOG`（设为 `1` 时每次派发在 `tool-names.log` 附带截断的 `tool_response` 采样）。

## 卸载

从 `hooks.json` 删掉 `trae-hook.mjs` 相关条目，删除 `~\.trae-cn\aixdecision\`，并删除各项目的 `.claude\aixdecision\bindings.json`（没有绑定就不会触发决策）。

## 许可证

Apache-2.0。`runtime/` 目录为 [aiXcoder](https://huggingface.co/aiXcoder) 的 aiXdecision hook 运行时，按同一许可证再分发。
