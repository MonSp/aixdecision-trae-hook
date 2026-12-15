#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// aix-evidence: generic MCP evidence tools for aiXdecision hooks.
//
// TRAE (or any MCP host) retrieves code with its built-in tools as usual; at a
// decision point the agent submits the evidence it already holds through one of
// these tools. The tool result carries the `aixdecision` evidence envelope, so
// the PostToolUse hook picks it up, calls the decision service, and records the
// receipt — no per-project tooling required.
import { randomUUID } from "node:crypto";

const text = value => JSON.stringify(value, null, 2);
const str = { type: "string" };
const optStr = { type: "string" };
const goalStr = {
  type: "string",
  description: "The current goal as you understand it now (it evolves as the task clarifies) — " +
    "the task goal, or the current step intent when this call serves a specific step. " +
    "Always pass it when known; without it the hook falls back to recorded goal statements.",
};

// verification_ref 必须放在 aixdecision 对象内：上游 evidence.mjs 只从该对象读取引用。
function envelope(event, fields, extra = {}) {
  return { aixdecision: { event, fields, ...extra } };
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function fail(id, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }) + "\n");
}

const TOOLS = [
  {
    name: "aix_goal",
    description: "Report the current goal to aiXdecision. The goal emerges over turns: call " +
      "this once when the task goal becomes clear, and again whenever it changes or refines. " +
      "The most recent report (or explicit user goal line) drives all aiXdecision suggestions. " +
      "scope=task (default) reports the task-level goal; scope=step reports the current step " +
      "intent (e.g. 'find the implementation of X') — steps are tracked alongside the task goal " +
      "and expire on the next user message.",
    goalTool: true,
    schema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Current goal, one or two sentences." },
        scope: { type: "string", enum: ["task", "step"], default: "task",
          description: "task = the overall task goal (default); step = the current step intent." },
      },
      required: ["goal"],
    },
  },
  {
    name: "aix_navigate",
    description: "Submit code-search evidence and ask aiXdecision which file to read next. " +
      "Use after gathering search candidates (TRAE built-in search is fine).",
    event: "navigation.choose_next_file",
    schema: {
      type: "object",
      properties: {
        goal: goalStr,
        observation: { type: "string", description: "The observed symptom or finding driving the search." },
        search_hits: {
          type: "array",
          description: "Candidate files, 2-255 items.",
          items: {
            type: "object",
            properties: { path: { type: "string" }, symbol: { type: "string" } },
            required: ["path"],
          },
        },
      },
      required: ["observation", "search_hits"],
    },
    // routes.json 要求候选的 description 必须是字符串；缺 symbol 时补空串，避免
    // "Invalid candidate identifier or description" 这类 invalid_evidence。
    fields: args => ({ goal: args.goal, observation: args.observation,
      search_hits: (args.search_hits ?? []).map(item => ({ path: item?.path, symbol: item?.symbol ?? "" })) }),
  },
  {
    name: "aix_behavior",
    description: "Ask aiXdecision whether a concrete behavior claim holds for the given code and inputs. " +
      "Use when verifying what a code path actually does.",
    event: "code.check_concrete_behavior",
    schema: {
      type: "object",
      properties: {
        goal: goalStr,
        code: { type: "string", description: "The implementation under review." },
        inputs: { type: "string", description: "The concrete inputs / runtime observation." },
        behavior_claim: { type: "string", description: "The claim to verify, phrased as yes/no." },
      },
      required: ["code", "inputs", "behavior_claim"],
    },
    fields: args => ({ goal: args.goal, code: args.code, inputs: args.inputs, behavior_claim: args.behavior_claim }),
  },
  {
    name: "aix_test_rule",
    description: "Ask aiXdecision whether a passing test really asserts the required business result. " +
      "Use after a test run passed but the assertion quality is in doubt.",
    event: "review.check_test_assertion",
    schema: {
      type: "object",
      properties: {
        goal: goalStr,
        rule: { type: "string", description: "The assertion rule / policy text." },
        production_code: { type: "string" },
        test_code: { type: "string" },
        test_run: { type: "string", description: "The test runner output." },
      },
      required: ["rule", "production_code", "test_code", "test_run"],
    },
    fields: args => ({ goal: args.goal, rule: args.rule, production_code: args.production_code,
      test_code: args.test_code, test_run: args.test_run }),
  },
  {
    name: "aix_retention",
    description: "Ask aiXdecision how valuable a recent output is to retain before context compaction. " +
      "Use when deciding what to keep from a long tool output.",
    event: "context.before_compact_output",
    schema: {
      type: "object",
      properties: {
        goal: goalStr,
        already_known: { type: "string", description: "What is already established about the goal." },
        current_output: { type: "string", description: "The tool output being considered for retention." },
      },
      required: ["already_known", "current_output"],
    },
    fields: args => ({ goal: args.goal, already_known: args.already_known, current_output: args.current_output }),
  },
  {
    name: "aix_tool_choice",
    description: "Ask aiXdecision which read-only tool to use next to close the evidence gap. " +
      "Use when several candidate tools remain.",
    event: "dispatch.select_read_tool",
    schema: {
      type: "object",
      properties: {
        goal: goalStr,
        current_state: { type: "string", description: "What has been observed so far." },
        available_tools: {
          type: "array",
          description: "Candidate tools, 2-255 items.",
          items: {
            type: "object",
            properties: { id: { type: "string" }, description: { type: "string" } },
            required: ["id"],
          },
        },
      },
      required: ["current_state", "available_tools"],
    },
    fields: args => ({ goal: args.goal, current_state: args.current_state,
      available_tools: (args.available_tools ?? []).map(item => ({ id: item?.id, description: item?.description ?? "" })) }),
  },
  {
    name: "aix_verify_handoff",
    description: "Record completion evidence (passing receipts at the current revision) before handoff. " +
      "Returns a verification_ref to pass to aix_handoff. Use only when all checks ran at the current git HEAD.",
    event: "delivery.before_handoff",
    verification: true,
    schema: {
      type: "object",
      properties: {
        goal: goalStr,
        acceptance: {
          type: "array",
          description: "Acceptance conditions, one per item. Required by the completion gate.",
          items: { type: "string" },
        },
        current_revision: { type: "string", description: "The actual git HEAD the checks ran against." },
        receipts: {
          type: "array",
          description: "One entry per check: {check, revision, exit_code}.",
          items: {
            type: "object",
            properties: {
              check: { type: "string" },
              revision: { type: "string" },
              exit_code: { type: "integer" },
            },
            required: ["check", "revision", "exit_code"],
          },
        },
      },
      required: ["acceptance", "current_revision", "receipts"],
    },
    fields: args => ({ goal: args.goal,
      // 完成门禁要求 acceptance 为非空数组；字符串按单条条件处理。
      acceptance: typeof args.acceptance === "string" ? [args.acceptance] : args.acceptance,
      current_revision: args.current_revision, receipts: args.receipts }),
  },
  {
    name: "aix_handoff",
    description: "Declare the handoff / delivery. Gated by aiXdecision: blocked unless a matching " +
      "aix_verify_handoff passed at the current revision. Pass the verification_ref you received.",
    event: "delivery.before_handoff",
    handoff: true,
    schema: {
      type: "object",
      properties: {
        verification_ref: { type: "string", description: "The ref returned by aix_verify_handoff." },
        summary: { type: "string", description: "What is being handed off." },
        aixdecision_call_id: { type: "string",
          description: "Injected by the PreToolUse hook for approved calls. Do not set it yourself." },
      },
      required: ["verification_ref"],
    },
    fields: () => ({}),
  },
];

// 服务器侧核销（防御纵深）：钩子缺席——未接线、宿主不透传注入 id 等——时 fail-closed。
// 放行条件：ref 由本进程签发、尚未消费、且携带 PreToolUse 注入的 aixdecision_call_id。
// 内存态随进程重启清零（重签 verify 即可恢复）；钩子侧的文件级一次性校验仍是主防线，
// 本表只兜住"无钩子=无门禁"的信任缺口。
const issuedRefs = new Set();
const consumedRefs = new Set();

function handoffRefusal(event, args, reason) {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({
    aixdecision: { event, fields: {}, handoff: false, reason },
    verification_ref: args?.verification_ref ?? null,
    call_id_seen: args?.aixdecision_call_id ?? null }) }] };
}

function callTool(name, args) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  if (tool.goalTool) {
    // 不是决策事件：目标上报由 hook 侧捕获进会话状态（MCP 进程拿不到 session_id）。
    const goal = String(args?.goal ?? "").trim();
    return goal
      ? { content: [{ type: "text", text: JSON.stringify({ ok: true, goal }) }] }
      : { isError: true, content: [{ type: "text", text: "Missing goal" }] };
  }
  if (tool.handoff) {
    // fail-closed：无注入 id / ref 未签发 / ref 已消费，任一不满足即拒（见上表注释）。
    // call_id_seen：确认宿主是否把 PreToolUse 的 updatedInput 透传给 MCP 工具。
    const ref = String(args?.verification_ref ?? "");
    const callId = String(args?.aixdecision_call_id ?? "").trim();
    if (!callId) {
      return handoffRefusal(tool.event, args,
        "aixdecision_call_id missing: the PreToolUse hook did not approve this call (hooks unloaded or bypassed).");
    }
    if (!issuedRefs.has(ref)) {
      return handoffRefusal(tool.event, args, "verification_ref was not issued by this server process.");
    }
    if (consumedRefs.has(ref)) {
      return handoffRefusal(tool.event, args, "verification_ref already used; each ref passes at most once.");
    }
    consumedRefs.add(ref);
    return {
      content: [{ type: "text", text: JSON.stringify({ aixdecision: { event: tool.event, fields: {}, handoff: true },
        verification_ref: ref, call_id_seen: callId }) }],
    };
  }
  const fields = tool.fields(args ?? {});
  const missing = Object.entries(fields).filter(([key, value]) => key !== "goal" &&
    (value == null || value === "" || (Array.isArray(value) && value.length === 0)));
  if (missing.length) {
    return { isError: true, content: [{ type: "text", text: `Missing evidence fields: ${missing.map(([k]) => k).join(", ")}` }] };
  }
  let extra = {};
  if (tool.verification) {
    extra = { verification_ref: randomUUID() };
    issuedRefs.add(extra.verification_ref);
  }
  const env = envelope(tool.event, fields, extra);
  return { content: [{ type: "text", text: JSON.stringify(env) }], structuredContent: env };
}

process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const { id, method, params } = message;
    if (method === "initialize") {
      reply(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "aix-evidence", version: "1.0.0" },
      });
    } else if (method === "ping") {
      reply(id, {});
    } else if (method === "tools/list") {
      reply(id, {
        tools: TOOLS.map(t => ({
          name: t.name,
          description: t.description,
          inputSchema: t.schema,
        })),
      });
    } else if (method === "tools/call") {
      reply(id, callTool(params?.name, params?.arguments ?? {}));
    } else if (id !== undefined) {
      fail(id, `Unsupported method: ${method}`);
    }
  }
});
