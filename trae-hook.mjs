// SPDX-License-Identifier: Apache-2.0
// TRAE adapter for the aiXdecision hook runtime (harness/claude-code/hook.mjs).
//
// TRAE compatibility shims, in one place:
// * SessionStart injects AIXDECISION_URL into the session env file (TRAE_ENV_FILE).
// * UserPromptSubmit records each prompt as a transcript row named after the session,
//   because TRAE provides no `transcript_path`. A line starting with the `historyGoal`
//   marker ("Decision goal:") is an explicit goal statement: the most recent one wins
//   and stays effective until a later one revises it (goals emerge over turns). Without
//   any explicit line the goal falls back to a composite of the session's initial
//   request and its most recent message.
// * PreToolUse / PostToolUse delegate the tested hook.mjs unchanged, injecting the
//   synthetic transcript path. PostToolUseFailure does not exist in TRAE and is skipped.
// * Built-in tools can be bound per project (bindings with a `synth` field) through a
//   small host evidence adapter:
//   - Grep/Glob PostToolUse -> navigation.choose_next_file: parse search hits into
//     search_hits candidates and cache them per session.
//   - Shell/Bash PostToolUse -> context.before_compact_output: map the command output
//     into `current_output` (the README `output`-mapping example) and skip small outputs.
//   - Read PreToolUse -> a read gate: after a search, the decision model picks the next
//     file to read and the suggestion is advisory by default; a binding with
//     `"deny": true` upgrades it to a PreToolUse deny for other search hits. Files
//     outside the candidate set are not constrained, and any adapter or model
//     failure opens the gate (reads are never bricked).
//
// Decision policy is project-level, per the upstream methodology: only tools bound in
// the project's .claude/aixdecision/bindings.json trigger decisions, and the machine
// default runtime/bindings.json stays empty. Each dispatch spawns a per-session
// runtime view so concurrent projects never see each other's bindings.
import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, cp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const runtimeDir = join(here, "runtime");
const transcriptsDir = join(here, "transcripts");
const GOAL_MARKER = "Decision goal:";
const EMPTY_BINDINGS = JSON.stringify({ schema: 2, bindings: [] });

const { runHarnessDecision } = await import(pathToFileURL(join(runtimeDir, "harness", "decision.mjs")).href);
const { statePath, writeOnce } = await import(pathToFileURL(join(runtimeDir, "harness", "claude-code", "receipts.mjs")).href);

// Machine-specific endpoint settings live in config.json next to this file
// (written by install.ps1); environment variables take precedence.
// BOM-tolerant: PowerShell 5.1 writes UTF-8 with BOM, which JSON.parse rejects.
const config = existsSync(join(here, "config.json"))
  ? JSON.parse((await readFile(join(here, "config.json"), "utf8")).replace(/^\uFEFF/, ""))
  : {};
const DECISION_URL = process.env.AIXDECISION_URL ?? config.url ?? "http://127.0.0.1:8090/v1/decisions";
const API_KEY = process.env.AIXDECISION_API_KEY ?? config.apiKey ?? "";

// ---- host evidence adapter for built-in tools ----

function responseText(toolResponse) {
  if (typeof toolResponse === "string") return toolResponse;
  if (Array.isArray(toolResponse)) {
    return toolResponse.map(block => (typeof block === "string" ? block
      : block?.type === "text" ? String(block.text ?? "") : "")).join("\n");
  }
  if (toolResponse && typeof toolResponse === "object") {
    // 宿主可能把工具结果包成 MCP content 块：不解包直接 JSON.stringify 会让
    // 行解析拿到转义的 "path1\npath2" 单行，files_with_matches 恒 0 候选。
    if (Array.isArray(toolResponse.content)) {
      return toolResponse.content.map(block => (typeof block === "string" ? block
        : block?.type === "text" ? String(block.text ?? "") : "")).join("\n");
    }
    for (const key of ["content", "stdout", "output", "text"]) {
      if (typeof toolResponse[key] === "string") return toolResponse[key];
    }
    try { return JSON.stringify(toolResponse); } catch { return ""; }
  }
  return "";
}

const normalizePath = value => String(value ?? "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
// 候选值来自工具输出（常为相对路径），file_path 为绝对路径，按尾段比较。
const sameFile = (a, b) => {
  const x = normalizePath(a);
  const y = normalizePath(b);
  return x === y || x.endsWith("/" + y) || y.endsWith("/" + x);
};
const pathLike = value => /[\\/]/.test(value) || /^[^\s:]+\.[A-Za-z0-9_]+$/.test(value);
// files_with_matches 输出是裸路径，可能带 Windows 盘符（D:\...），冒号不能当分隔符。
// 空格行、行号开头（216-// 注释）与"路径-行号-内容"（path-3-import…）都是 -A 上下文行，
// 曾被当候选污染状态（barePath 过宽）。
const barePath = value => value.length < 260 &&
  !/\s/.test(value) &&
  !/^\d+[-:]/.test(value) &&
  !/^[^\s]*\.[A-Za-z0-9_]+-\d+-/.test(value) &&
  /^(?:[A-Za-z]:[\\/])?[^:*?"<>|]+$/.test(value) && pathLike(value);

// tool-names.log 的 tool_response 采样（AIXDECISION_RESP_LOG 开启），截断防爆日志。
function respSample(value) {
  if (value == null) return null;
  try { return JSON.stringify(value).slice(0, 2000) ?? null; } catch { return null; }
}

// 真实 tool_response 有两种形状会让纯文本解析拿到 0 候选（issue #1）：
//   1. files_with_matches：路径在结构化 results[].file_path，content 只是摘要；
//   2. 单文件 content 搜索：命中行是"行号:文本"（无路径），results 为空，文件只在
//      tool_input.path。两条路都补过后仍无候选才真正跳过。
function parseSearchCandidates(text, toolResponse, toolInput) {
  const seen = new Set();
  const candidates = [];
  const add = (value, description) => {
    const path = String(value ?? "").trim();
    if (!path) return;
    const key = normalizePath(path);
    if (seen.has(key)) return;
    seen.add(key);
    // routes.json 的候选规范：search_hits 条目为 { path, symbol }
    candidates.push({ path, symbol: String(description ?? "").trim().slice(0, 100) });
  };
  // ① 结构化 results：条目取 file_path ?? path ?? file（也兼容纯字符串行）
  const structured = toolResponse && typeof toolResponse === "object" && !Array.isArray(toolResponse)
    && Array.isArray(toolResponse.results) ? toolResponse.results : [];
  for (const row of structured) {
    const path = typeof row === "string" ? row : row?.file_path ?? row?.path ?? row?.file;
    if (typeof path === "string" && path.trim()) {
      const symbol = typeof row === "string" ? null : row?.symbol ?? row?.description;
      add(path, symbol ?? (path.split(/[\\/]/).filter(Boolean).pop() ?? ""));
    }
    if (candidates.length >= 40) break;
  }
  // ② 纯文本行（path:line:text 或裸路径）——结构化 results 缺失时的回退
  if (!candidates.length) {
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      let path = null;
      let description = "";
      const hit = line.match(/^(.+?):(\d+):(.*)$/);
      if (hit && pathLike(hit[1])) {
        path = hit[1].trim();
        description = hit[3].trim();
      } else if (barePath(line)) {
        path = line;
        description = line.split(/[\\/]/).filter(Boolean).pop() ?? "";
      }
      if (!path) continue;
      add(path, description);
      if (candidates.length >= 40) break;
    }
  }
  // ③ content 模式且 match_lines > 0 仍无候选：单文件命中，文件在 tool_response/tool_input
  if (!candidates.length && toolResponse?.output_mode === "content"
    && Number(toolResponse?.match_lines ?? 0) > 0) {
    const single = toolResponse?.file_path ?? toolInput?.path ?? toolInput?.file_path;
    if (typeof single === "string" && single.trim()) {
      add(single, single.split(/[\\/]/).filter(Boolean).pop() ?? "");
    }
  }
  return candidates;
}

const stateFile = sessionId => join(transcriptsDir, sessionId + ".state.json");

async function readState(sessionId) {
  try { return JSON.parse(await readFile(stateFile(sessionId), "utf8")); } catch { return {}; }
}

async function writeState(sessionId, state) {
  await writeFile(stateFile(sessionId), JSON.stringify(state), { mode: 0o600 });
}

// 目标双层：
// ① 任务目标——最近一次声明生效：agent 通过 MCP `aix_goal`（scope=task）上报（hook 侧捕获
//   进会话状态），或用户在消息里写显式 `Decision goal:` 行；谁更新谁生效（目标随对话逐渐
//   澄清）。无任何声明时复合回退——初始请求 + 最近一条发言（起点与当前焦点都在）。
// ② 当前步骤——agent 用 `aix_goal`（scope=step）上报的单步意图（如"找到 xxx 的实现"），
//   不覆盖任务目标，随下一条用户发言失效。
// 证据 goal 合成两层（"任务: X；当前步骤: Y"）：小工具请求（导航/读门禁）跟步骤走，
// 输出保留/交付锚任务。返回 { goal, source }，source ∈ agent | marker | composite（任务目标的来源）。
async function goalAndSource(sessionId) {
  let marker = null;
  try {
    const data = (await readFile(join(transcriptsDir, sessionId + ".jsonl"), "utf8")).slice(-256 * 1024);
    for (const row of data.split("\n").reverse()) {
      if (!row.trim()) continue;
      let message;
      try { message = JSON.parse(row); } catch { continue; }
      const content = message?.message?.content;
      const blocks = typeof content === "string" ? [content] : Array.isArray(content)
        ? content.filter(part => part?.type === "text").map(part => part.text) : [];
      const line = blocks.join("\n").split("\n").find(text => text.startsWith(GOAL_MARKER));
      const value = line?.slice(GOAL_MARKER.length).trim();
      if (value) {
        marker = { value: value.slice(0, 4096), at: Date.parse(message.at ?? "") || 0 };
        break;
      }
    }
  } catch { /* no transcript */ }
  const state = await readState(sessionId);
  const agent = state.agentGoal
    ? { value: String(state.agentGoal).slice(0, 4096), at: Date.parse(state.agentGoalAt ?? "") || 0 }
    : null;
  // 同时存在时取更新的一条；时间戳缺失的历史行视为最早。
  const declared = [marker, agent].filter(Boolean).sort((a, b) => b.at - a.at)[0];
  const source = declared ? (declared === agent ? "agent" : "marker") : "composite";
  const task = declared ? declared.value : compositeGoal(state.firstLine, state.lastLine);
  const step = state.stepGoal ? String(state.stepGoal).slice(0, 4096) : null;
  const goal = step ? (task ? `任务: ${task}；当前步骤: ${step}` : `当前步骤: ${step}`) : task;
  return { goal, source };
}

const transcriptGoal = async sessionId => (await goalAndSource(sessionId)).goal;

// 目标提示：目标不是 agent 自己上报时，借决策反馈请它用 aix_goal 上报思考总结出的
// 目标。每轮用户发言最多一次、每会话最多 5 次——不理会就不再唠叨。
const GOAL_NUDGE = "aiXdecision goal 提示: 请调用 aix_goal（需注册 aix-evidence MCP）上报你思考总结出的当前任务目标（scope=task）；单步意图（如\"找到 xxx 的实现\"）用 scope=step 上报，任务或步骤变化时再报一次。";

async function goalNudge(sessionId, source) {
  if (source === "agent") return null;
  const state = await readState(sessionId);
  const turn = state.promptCount ?? 0;
  if (state.goalNudgedFor === turn || (state.goalNudgeCount ?? 0) >= 5) return null;
  await writeState(sessionId, {
    ...state, goalNudgedFor: turn, goalNudgeCount: (state.goalNudgeCount ?? 0) + 1,
  }).catch(() => {});
  return GOAL_NUDGE;
}

// 把提示并进上游反馈的 additionalContext；其它输出形态（如失败信封）不动。
function appendNudge(stdout, nudge) {
  try {
    const out = JSON.parse(stdout.trim());
    const hook = out?.hookSpecificOutput;
    if (hook && typeof hook === "object") {
      hook.additionalContext = hook.additionalContext ? hook.additionalContext + "\n" + nudge : nudge;
      return JSON.stringify(out) + "\n";
    }
  } catch { /* 不是单条 JSON 反馈，原样透传 */ }
  return stdout;
}

function compositeGoal(first, last) {
  const initial = String(first ?? "").trim();
  const current = String(last ?? "").trim();
  if (!initial && !current) return null;
  const goal = initial && current && initial !== current
    ? `初始请求: ${initial}；当前指示: ${current}`
    : `当前任务: ${initial || current}`;
  return goal.slice(0, 4096);
}

function denyOutput(reason) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: reason } };
}

function advisoryOutput(context) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context } };
}

// TRAE 的工具命名与 Claude Code 不同：命令执行类可能叫 RunCommand/Exec，MCP 工具
// 经 DeferExecuteTool 派发时 hook 侧看到的是派发器名，真实工具名在 tool_input 里。
const SHELL_NAMES = new Set(["shell", "bash", "runcommand", "run_command", "exec", "executecommand", "terminal"]);
const DEFERRED_DISPATCH = /^(defer_?execute_?tool|defertool|call_?tool|tool_?call)$/i;

function incomingToolName(input) {
  const raw = String(input.tool_name ?? "");
  const inner = input.tool_input?.toolName ?? input.tool_input?.tool_name ?? input.tool_input?.name;
  return DEFERRED_DISPATCH.test(raw) && typeof inner === "string" ? inner : raw;
}

// 返回命中的绑定行；bound=false 表示这是 verificationTool（上游按它自己匹配）。
// TRAE 的 MCP 工具名形如 mcp__<server>__<tool>，绑定表里写的是 mcp_<server>_<tool>，
// 因此按"完全相等 → 后缀 aix_navigate"两级匹配。
function resolveBinding(input, bindings) {
  const raw = incomingToolName(input);
  const names = new Set([raw.toLowerCase()]);
  const nested = raw.match(/^mcp__.+?__(.+)$/);
  if (nested) names.add(nested[1].toLowerCase());
  const matches = (value, candidates) => {
    const item = String(value ?? "").toLowerCase();
    return candidates.some(name => item === name || item.endsWith("_" + name));
  };
  const byTool = bindings.find(row => names.has(String(row.tool).toLowerCase()));
  if (byTool) return { binding: byTool, name: byTool.tool, bound: true };
  if ([...names].some(name => SHELL_NAMES.has(name))) {
    const shell = bindings.find(row => SHELL_NAMES.has(String(row.tool).toLowerCase()));
    if (shell) return { binding: shell, name: shell.tool, bound: true };
  }
  const bySuffix = bindings.find(row => row.tool && matches(row.tool, [...names]));
  if (bySuffix) return { binding: bySuffix, name: bySuffix.tool, bound: true };
  const verifier = bindings.find(row => row.verificationTool && matches(row.verificationTool, [...names]));
  if (verifier) return { binding: verifier, name: verifier.verificationTool, bound: false };
  return null;
}

// runtime 的工作树身份强依赖 Git；非 git 项目只保留门禁与候选缓存，
// 不把 Post 建议委托给 runtime（否则每次工具调用都注回 invalid_evidence 噪音）。
async function inGitWorktree(project) {
  return new Promise(resolve => {
    execFile("git", ["-C", project, "rev-parse", "--show-toplevel"], { timeout: 3500 },
      error => resolve(!error));
  });
}

// Read gate: after Grep/Glob produced candidates, the model picks the next file to
// read. A different search hit gets the suggestion — advisory by default, denied only
// when the binding explicitly sets `"deny": true`. Anything else passes. Fail-open on
// every error or non-decided result.
async function readGate(input, binding, project) {
  const state = await readState(input.session_id);
  const candidates = Array.isArray(state.candidates) ? state.candidates : [];
  const requested = input.tool_input?.[binding.matchInput ?? "file_path"]
    ?? input.tool_input?.file_path ?? input.tool_input?.path;
  if (candidates.length < 2 || typeof requested !== "string" || !requested) return null;
  const inCandidates = candidates.some(item => sameFile(item.path, requested));
  if (!inCandidates) {
    // 不在检索候选内：本次搜索门禁不约束该读取。
    await writeState(input.session_id, { ...state, reads: [...(state.reads ?? []), requested].slice(-50) }).catch(() => {});
    return null;
  }
  const { goal, source } = await goalAndSource(input.session_id);
  if (!goal) return null;
  const evidence = {
    goal,
    observation: `请求读取文件: ${requested}；会话已读: ${(state.reads ?? []).slice(-8).join(", ") || "无"}`,
    search_hits: candidates,
    sources: {
      goal: { event_id: input.session_id, source: "TRAE transcript user message" },
      observation: { event_id: input.tool_use_id, source: "TRAE PreToolUse tool_input" },
      search_hits: { event_id: input.session_id, source: "TRAE Grep/Glob tool_response" },
    },
  };
  const result = await runHarnessDecision({ event: binding.event, evidence },
    { url: DECISION_URL, apiKey: API_KEY, timeoutMs: 8000 });
  const approved = result.status === "decided" && sameFile(result.value, requested);
  const blocking = binding.deny === true;
  const outcome = approved ? "continue"
    : result.status !== "decided" ? "fail-open"
    : blocking ? "deny" : "advisory";
  try {
    await writeOnce(await statePath(project, "receipts", input.session_id, input.tool_use_id + ".PreToolUse.json"), {
      schema: 2, session: input.session_id, call: input.tool_use_id, tool: input.tool_name,
      hook: "PreToolUse", event: binding.event, outcome, gate: "read-next-file",
      result: { status: result.status, signal: result.signal, value: result.value },
    });
  } catch { /* 回执写入失败不影响工具执行 */ }
  const reads = outcome === "deny" ? state.reads ?? []
    : [...(state.reads ?? []), requested].slice(-50);
  const next = approved
    ? candidates.filter(item => !sameFile(item.path, requested))
    : candidates;
  await writeState(input.session_id, { ...state, reads, candidates: next }).catch(() => {});
  const nudge = await goalNudge(input.session_id, source);
  if (approved || result.status !== "decided") return nudge ? advisoryOutput(nudge) : null;
  const suggestion = `aiXdecision 代码导航: 检索候选中最直接的下一项读取是 ${result.value}（当前请求: ${requested}）。`;
  const text = suggestion + (blocking
    ? "请先读取建议文件；如确需读取其它文件，可用 Grep 重新检索刷新候选后重试。"
    : "建议优先读取该文件；如确需读取其它文件可继续。") + (nudge ? "\n" + nudge : "");
  return blocking ? denyOutput(text) : advisoryOutput(text);
}

async function handleBuiltin(input, binding, project, configText) {
  if (binding.synth === "readgate") {
    if (input.hook_event_name !== "PreToolUse") return null;
    const gate = await readGate(input, binding, project).catch(() => null);
    return gate ? { code: 0, stdout: JSON.stringify(gate) + "\n" } : null;
  }
  const delegateable = await inGitWorktree(project);
  if (input.hook_event_name === "PreToolUse") return delegateable ? delegate(input, configText) : null; // tool-starts 记录，供 Post 配对

  const text = responseText(input.tool_response);
  const goal = await transcriptGoal(input.session_id);
  if (binding.synth === "search") {
    const candidates = parseSearchCandidates(text, input.tool_response, input.tool_input);
    const state = await readState(input.session_id);
    if (candidates.length) await writeState(input.session_id, { ...state, candidates }).catch(() => {});
    if (candidates.length < 2 || !delegateable || !goal) return null; // 候选不足/非 git 项目/无目标，静默跳过
    input.tool_response = { aixdecision: { event: binding.event, fields: {
      goal,
      observation: `检索参数 ${JSON.stringify(input.tool_input ?? {}).slice(0, 300)}；命中 ${candidates.length} 个候选文件`,
      search_hits: candidates,
    } } };
    return delegate(input, configText);
  }
  if (binding.synth === "output") {
    if (text.trim().length < (binding.minOutputChars ?? 200)) return null; // 输出过小，不值得评估
    if (!delegateable || !goal) return null;
    const state = await readState(input.session_id);
    input.tool_response = { aixdecision: { event: binding.event, fields: {
      goal,
      already_known: `当前目标: ${goal}；已读文件: ${(state.reads ?? []).slice(-8).join(", ") || "无"}`
        + `；检索候选 ${(state.candidates ?? []).length} 个`,
      current_output: text.length > 6000 ? text.slice(0, 6000) + "\n...(截断)" : text,
    } } };
    return delegate(input, configText);
  }
  return null;
}

// MCP 取证信封缺 goal 时补上。上游 historyGoal 回退只看最近一条用户消息，无显式标记
// 行时取不到目标；这里直接用适配层的 sticky/复合目标填入信封（工具自带 goal 时不覆盖）。
async function withGoal(input) {
  const goal = await transcriptGoal(input.session_id).catch(() => null);
  if (!goal) return;
  const patch = node => {
    const fields = node?.aixdecision?.fields;
    if (fields && typeof fields === "object" && fields.goal == null) fields.goal = goal;
  };
  const patchText = text => {
    if (typeof text !== "string" || !text.trim().startsWith("{")) return text;
    try {
      const obj = JSON.parse(text);
      patch(obj);
      return JSON.stringify(obj);
    } catch { return text; }
  };
  const resp = input.tool_response;
  if (typeof resp === "string") {
    input.tool_response = patchText(resp);
  } else if (Array.isArray(resp)) {
    for (const block of resp) {
      if (block && typeof block === "object" && typeof block.text === "string") block.text = patchText(block.text);
    }
  } else if (resp && typeof resp === "object") {
    patch(resp);
    if (resp.structuredContent && typeof resp.structuredContent === "object") patch(resp.structuredContent);
    if (Array.isArray(resp.content)) {
      for (const block of resp.content) {
        if (block && typeof block === "object" && typeof block.text === "string") block.text = patchText(block.text);
      }
    }
  }
}

async function delegate(input, configText) {
  // Per-session runtime view: the upstream hook reads bindings relative to its own
  // file, so each session gets its own runtime copy and bindings to keep concurrent
  // projects from seeing each other's policy.
  const sessionRuntime = join(transcriptsDir, input.session_id + ".runtime");
  const sessionHook = join(sessionRuntime, "harness", "claude-code", "hook.mjs");
  if (!existsSync(sessionHook)) {
    const tmp = sessionRuntime + "." + randomUUID();
    await cp(runtimeDir, tmp, { recursive: true });
    try {
      await rename(tmp, sessionRuntime); // atomic claim; a concurrent dispatch may win
    } catch {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
  const staged = join(sessionRuntime, "bindings." + randomUUID() + ".json");
  await writeFile(staged, configText ?? EMPTY_BINDINGS);
  await rename(staged, join(sessionRuntime, "bindings.json"));
  const run = await new Promise(resolve => {
    const child = spawn(process.execPath, [sessionHook], {
      stdio: ["pipe", "pipe", "inherit"],
      // The decision endpoint is fixed on this machine; pass it directly so the
      // dispatch works even when the SessionStart env injection was blocked.
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: input.projectDir,
        AIXDECISION_URL: DECISION_URL,
        ...(API_KEY ? { AIXDECISION_API_KEY: API_KEY } : {}),
      },
    });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.on("close", code => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
  return run;
}

async function main() {
  await mkdir(transcriptsDir, { recursive: true });
  const chunks = [];
  for await (const part of process.stdin) chunks.push(part);
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const event = input.hook_event_name;

  if (event === "SessionStart") {
    const envFile = process.env.TRAE_ENV_FILE ?? process.env.CLAUDE_ENV_FILE;
    if (envFile) {
      await appendFile(envFile,
        `AIXDECISION_URL=${DECISION_URL}\n` +
        (API_KEY ? `AIXDECISION_API_KEY=${API_KEY}\n` : "") +
        "AIXDECISION_TIMEOUT_MS=20000\n");
    }
    return;
  }

  if (event === "UserPromptSubmit") {
    await mkdir(transcriptsDir, { recursive: true });
    const prompt = String(input.prompt ?? "");
    const firstLine = (prompt.split("\n").find(line => line.trim()) ?? "").trim().slice(0, 2000);
    // 记录原始发言，不自动打 goal 标记——显式 `Decision goal:` 行由 transcriptGoal 识别
    // （sticky），无标记时用 firstLine/lastLine 组成复合回退目标。
    const row = {
      type: "user", sessionId: input.session_id, uuid: randomUUID(), at: new Date().toISOString(),
      message: { role: "user", content: [{ type: "text", text: prompt.slice(0, 4096) }] },
    };
    await appendFile(join(transcriptsDir, input.session_id + ".jsonl"), JSON.stringify(row) + "\n");
    const state = await readState(input.session_id);
    await writeState(input.session_id, {
      ...state,
      firstLine: state.firstLine ?? firstLine,
      lastLine: firstLine,
      promptCount: (state.promptCount ?? 0) + 1,
      // 新一轮发言使旧的单步意图失效（步骤随任务推进变化，残留会误导导航）。
      stepGoal: null, stepGoalAt: null,
    }).catch(() => {});
    return;
  }

  if (event !== "PreToolUse" && event !== "PostToolUse") return;

  // TRAE 对同一次调用会派发两次钩子：matcher 同时按 tool_name 与 llm_tool_name 匹配
  // （如 RunCommand 的 llm 名是 Shell，"RunCommand"/"Shell" 两个条目都命中）。按
  // (call, event) 抢占去重，只处理第一次；抢占写失败时照常处理（宁重复不漏）。
  if (input.tool_use_id) {
    const claimDir = join(transcriptsDir, "dispatches");
    try {
      await mkdir(claimDir, { recursive: true });
      await writeFile(join(claimDir, input.tool_use_id + "." + event + ".done"), "1", { flag: "wx" });
    } catch (error) {
      if (error?.code === "EEXIST") return;
    }
  }

  const rawProject = process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
  // statePath 严格比较 realpath(path) === path；Windows 下盘符大小写不一致会让回执写入抛错。
  const project = await realpath(rawProject).catch(() => rawProject);
  // Project-level policy: the project's bindings are the only decision policy;
  // without them no tool is bound and no decision runs.
  const projectBindings = join(project, ".claude", "aixdecision", "bindings.json");
  const configText = existsSync(projectBindings)
    ? (await readFile(projectBindings, "utf8")).replace(/^\uFEFF/, "")
    : EMPTY_BINDINGS;
  let bindings = [];
  try { bindings = JSON.parse(configText).bindings ?? []; } catch { /* 无效项目配置：不绑定任何工具 */ }

  const transcript = join(transcriptsDir, input.session_id + ".jsonl");
  if (existsSync(transcript)) input.transcript_path = transcript;
  input.projectDir = project;

  const rawTool = String(input.tool_name ?? "");
  // 延迟派发（DeferExecuteTool 等）下 rawTool 是派发器名，真名在 tool_input 里；
  // goal 捕获用重构后的名字，与 resolveBinding 同源。
  const resolvedTool = incomingToolName(input);
  const match = resolveBinding(input, bindings);
  // 诊断：记录 TRAE 实际传入的工具名（含 llm_tool_name 别名），便于发现命名差异。
  // AIXDECISION_RESP_LOG 开启时附带截断的 tool_response 采样（resp 字段），排查候选
  // 解析问题可直接看到宿主响应的真实形状。
  await appendFile(join(transcriptsDir, "tool-names.log"),
    JSON.stringify({ at: new Date().toISOString(), hook: event, call: input.tool_use_id ?? null,
      tool: rawTool, llm: input.llm_tool_name ?? null, matched: match?.binding.tool ?? null,
      inputKeys: Object.keys(input.tool_input ?? {}).slice(0, 12),
      // 响应形状（顶层键/类型）常驻记录：候选解析为 0 时靠它定位宿主的 tool_response 形态。
      ...(input.tool_response == null ? {}
        : Array.isArray(input.tool_response)
          ? { respShape: "array", respLen: input.tool_response.length, elemType: typeof input.tool_response[0] }
          : typeof input.tool_response === "object"
            ? { respShape: "object", respKeys: Object.keys(input.tool_response).slice(0, 12) }
            : { respShape: typeof input.tool_response }),
      ...(process.env.AIXDECISION_RESP_LOG ? { resp: respSample(input.tool_response) } : {}) }) + "\n")
    .catch(() => {});
  if (match) input.tool_name = match.bound ? match.binding.tool : match.binding.verificationTool;
  // TRAE 把 MCP 工具参数包在 tool_input.args（实测）或 params/arguments 下；上游门禁
  // 按扁平 tool_input.verification_ref 读取，这里逐层提升到顶层（已有的键不覆盖）。
  for (let depth = 0; depth < 3; depth++) {
    const ti = input.tool_input;
    if (!ti || typeof ti !== "object") break;
    const key = ["args", "params", "arguments"]
      .find(name => ti[name] && typeof ti[name] === "object" && !Array.isArray(ti[name]));
    if (!key) break;
    const inner = ti[key];
    if (Object.keys(inner).every(name => name in ti)) break;
    input.tool_input = { ...inner, ...ti };
  }
  // agent 目标反馈：aix_goal 不是决策事件，只把 agent 在执行中上报的目标写进会话状态
  // （MCP 进程拿不到 session_id，hook 侧知道）。scope=task（默认）是任务目标；scope=step
  // 是单步意图，单独记录、不覆盖任务目标，随下一条用户发言失效。
  // 分隔符放宽到任意下划线/斜杠：宿主直名 mcp__s__aix_goal、绑定表风格 mcp_s_aix_goal
  // 都命中；延迟派发（DeferExecuteTool）下必须用 resolvedTool，rawTool 必漏。
  if (/(^|[_/])aix_?goal$/i.test(resolvedTool)) {
    const goal = String(input.tool_input?.goal ?? input.tool_input?.args?.goal
      ?? input.tool_input?.params?.goal ?? "").trim();
    const scope = String(input.tool_input?.scope ?? input.tool_input?.args?.scope
      ?? input.tool_input?.params?.scope ?? "task").toLowerCase();
    if (goal && input.session_id) {
      const state = await readState(input.session_id);
      await writeState(input.session_id, scope === "step"
        ? { ...state, stepGoal: goal.slice(0, 4096), stepGoalAt: new Date().toISOString() }
        : { ...state, agentGoal: goal.slice(0, 4096), agentGoalAt: new Date().toISOString() },
      ).catch(() => {});
    }
    return;
  }
  // TRAE 可能对同一次工具调用触发多次 Post 钩子；上游回执用 writeOnce 写入，第二次会
  // 冲突并落进 catch，输出 {"status":"invalid_evidence"} 噪音。已有回执就静默跳过。
  if (event === "PostToolUse" && match) {
    const done = join(project, ".claude", "aixdecision", "receipts", input.session_id,
      input.tool_use_id + ".PostToolUse.json");
    if (existsSync(done)) return;
  }
  const builtin = match?.bound && match.binding.synth ? match.binding : null;
  if (!builtin && match && event === "PostToolUse") await withGoal(input);
  const run = builtin ? await handleBuiltin(input, builtin, project, configText)
    : match ? await delegate(input, configText) : null;
  if (run?.stdout?.trim()) {
    let stdout = run.stdout;
    // Post 反馈里附 goal 提示（目标非 agent 上报时；每轮一次，goalNudge 内部限频）。
    if (event === "PostToolUse") {
      const { source } = await goalAndSource(input.session_id).catch(() => ({ source: "composite" }));
      const nudge = await goalNudge(input.session_id, source).catch(() => null);
      if (nudge) stdout = appendNudge(stdout, nudge);
    }
    process.stdout.write(stdout);
  }
  process.exitCode = run?.code ?? 0;
}

main().catch(() => { /* never block the agent on adapter failure */ });
