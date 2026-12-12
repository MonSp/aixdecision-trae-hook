# aiXdecision TRAE Hook

English | [简体中文](#中文)

Wire aiXdecision's recurring software-engineering decisions into [TRAE](https://www.trae.cn/): a hook adapter plus an MCP evidence server that let the decision model choose the next file to read, rate output retention for context compaction, review test assertions, check concrete code behavior, pick the next read-only tool, and gate handoff on verified completion.

This repository is the **TRAE client side only**. The aiXdecision decision service and model weights are deployed separately (model: [aiXcoder/aiXdecision-261115](https://huggingface.co/aiXcoder/aiXdecision-261115)); the hook only calls `POST <service>/v1/decisions`.

## Components

| Path | What it is |
| --- | --- |
| `trae-hook.mjs` | TRAE adapter: session env injection, `Decision goal:` recording, tool-name normalization (`RunCommand`/`Exec` → `Shell`, `mcp__<server>__<tool>` suffix matching), host evidence synthesis for built-in tools, per-session runtime dispatch |
| `runtime/` | The aiXdecision hook runtime (evidence envelopes, worktree identity, receipts, one-time handoff gate) |
| `mcp/aix-evidence-server.mjs` | Stdio MCP evidence server: `aix_navigate` / `aix_behavior` / `aix_test_rule` / `aix_retention` / `aix_tool_choice` / `aix_verify_handoff` / `aix_handoff` |
| `install.ps1` | Windows installer: copies the runtime, merges `hooks.json` and the sandbox write permissions |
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

The installer copies `trae-hook.mjs`, `runtime/` and `mcp/` into the TRAE data dir (`~\.trae-cn\aixdecision`), merges the hook entries into `hooks.json`, merges sandbox `readWrite` permissions, and writes `config.json` (never published — see `.gitignore`).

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

Only the delivery gate blocks execution, and each `verification_ref` passes at most once.

## How it works

- **goal**: the adapter records the first line of every user message as a `Decision goal:` marker row; the most recent one is the decision goal.
- **receipts**: one JSON per decision under `<project>\.claude\aixdecision\receipts\<session>\`, with the outcome (`continue`/`advisory`/`deny`/`fail-open`) and the model result; per-call token usage is in `result.usage`.
- **deterministic skips are silent by design**: fewer than two search candidates or output below `minOutputChars` never calls the model.
- **fail-open**: the read gate never bricks reads; every adapter or model failure falls back to normal execution (the delivery gate is the exception — it denies).
- **diagnostics**: `<install>\transcripts\tool-names.log` logs every hook dispatch with the host's actual tool name, the binding matched, and the `tool_input` shape.

## Configuration

`config.json` next to `trae-hook.mjs` holds `url` (the `/v1/decisions` endpoint) and `apiKey`, written by the installer. Environment variables take precedence: `AIXDECISION_URL`, `AIXDECISION_API_KEY`, `AIXDECISION_TIMEOUT_MS` (decision timeout, default 20000 ms).

## Uninstall

Remove the `trae-hook.mjs` entries from `hooks.json`, delete `~\.trae-cn\aixdecision\`, and delete each project's `.claude\aixdecision\bindings.json` (unbound tools never trigger a decision).

## License

Apache-2.0. The `runtime/` directory contains the aiXdecision hook runtime by [aiXcoder](https://huggingface.co/aiXcoder), redistributed under the same license.

---

# 中文

把 aiXdecision 的重复性软件工程决策接进 [TRAE](https://www.trae.cn/)：hook 适配器 + MCP 证据服务器，让决策模型帮你选下一个该读的文件、评估输出保留价值、审查测试断言、判断代码行为、挑选下一个只读工具，并在交付前做完成验证硬门禁。

本仓库只是 **TRAE 客户端侧**。aiXdecision 决策服务与模型权重单独部署（模型：[aiXcoder/aiXdecision-261115](https://huggingface.co/aiXcoder/aiXdecision-261115)）；hook 只负责调用 `POST <服务>/v1/decisions`。

## 组成

| 路径 | 说明 |
| --- | --- |
| `trae-hook.mjs` | TRAE 适配器：会话环境注入、`Decision goal:` 记录、工具名归一（`RunCommand`/`Exec` → `Shell`，`mcp__<server>__<tool>` 后缀匹配）、内置工具的宿主证据合成、按会话分派运行时 |
| `runtime/` | aiXdecision hook 运行时（证据信封、工作树身份、回执、一次性交付门禁） |
| `mcp/aix-evidence-server.mjs` | stdio MCP 证据服务器：`aix_navigate` / `aix_behavior` / `aix_test_rule` / `aix_retention` / `aix_tool_choice` / `aix_verify_handoff` / `aix_handoff` |
| `install.ps1` | Windows 安装脚本：复制运行时、合并 `hooks.json` 与沙箱写权限 |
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

安装脚本把 `trae-hook.mjs`、`runtime/`、`mcp/` 复制到 TRAE 数据目录（`~\.trae-cn\aixdecision`），合并 `hooks.json` 钩子条目与沙箱 `readWrite` 权限，并写入 `config.json`（本地配置，不入库，见 `.gitignore`）。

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

只有交付门禁硬拦截，且同一 `verification_ref` 最多放行一次。

## 运行机制

- **goal**：适配层把每条用户消息的第一行记为 `Decision goal:` 标记行，最近一条是本次决策目标。
- **回执**：每次决策一条 JSON，落在 `<项目>\.claude\aixdecision\receipts\<会话>\`，含 outcome（`continue`/`advisory`/`deny`/`fail-open`）与模型判定；单次 token 用量在 `result.usage`。
- **确定性跳过是设计如此**：检索候选 <2 或输出低于 `minOutputChars` 时不会调用模型。
- **fail-open**：读门禁永不堵死读取，适配器或模型失败一律回退正常执行（交付门禁除外——它 deny）。
- **排查**：`<安装目录>\transcripts\tool-names.log` 记录每次钩子派发的宿主实际工具名、命中的绑定和 `tool_input` 形状。

## 配置

`trae-hook.mjs` 同目录的 `config.json` 存 `url`（`/v1/decisions` 端点）与 `apiKey`，安装脚本写入。环境变量优先：`AIXDECISION_URL`、`AIXDECISION_API_KEY`、`AIXDECISION_TIMEOUT_MS`（决策超时，默认 20000 毫秒）。

## 卸载

从 `hooks.json` 删掉 `trae-hook.mjs` 相关条目，删除 `~\.trae-cn\aixdecision\`，并删除各项目的 `.claude\aixdecision\bindings.json`（没有绑定就不会触发决策）。

## 许可证

Apache-2.0。`runtime/` 目录为 [aiXcoder](https://huggingface.co/aiXcoder) 的 aiXdecision hook 运行时，按同一许可证再分发。
