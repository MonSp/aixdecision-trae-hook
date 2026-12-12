// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { runHarnessDecision } from "../decision.mjs";
import { acquireEvidence } from "./evidence.mjs";
import { readJson, statePath, validId, writeOnce } from "./receipts.mjs";
import { sameWorktree, within, worktreeIdentity } from "./worktree.mjs";

const pre = "PreToolUse";
const post = "PostToolUse";
const failed = "PostToolUseFailure";
const handoff = "delivery.before_handoff";
const routes = JSON.parse(await readFile(new URL("../routes.json", import.meta.url), "utf8"));
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unavailable = (status, reason) => ({ status, reason, decisionAttempted: false });

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: pre, permissionDecision: "deny",
    permissionDecisionReason: "aiXdecision handoff check: " + reason } };
}

function feedback(hookEventName, details) {
  return { hookSpecificOutput: { hookEventName,
    additionalContext: "aiXdecision workflow result: " + JSON.stringify(details) } };
}

async function start(project, identity, binding) {
  const path = await statePath(project, "tool-starts", identity.session, identity.call + ".json");
  await writeOnce(path, { ...identity, event: binding.event, worktree: await worktreeIdentity(project) });
}

async function verifyStart(project, identity, binding, worktree) {
  const started = await readJson(await statePath(project, "tool-starts", identity.session, identity.call + ".json"));
  if (started.call !== identity.call || started.tool !== identity.tool || started.session !== identity.session ||
      started.event !== binding.event || !sameWorktree(started.worktree, worktree)) {
    throw new Error("Current tool evidence has no matching worktree observation");
  }
}

async function priorVerification(project, identity, binding, worktree, ref) {
  if (!validId(ref)) throw new Error("Supply the verification_ref returned by the verification tool");
  const record = await readJson(await statePath(project, "verification", identity.session, ref + ".json"));
  if (record.session !== identity.session || record.tool !== binding.verificationTool ||
      record.event !== handoff || record.ref !== ref || !validId(record.call) ||
      !sameWorktree(record.worktree, worktree) || digest(record.evidence) !== record.evidenceSha256) {
    throw new Error("Verification is from a different tool, session or worktree");
  }
  await writeOnce(await statePath(project, "used-verification", identity.session, ref + ".json"),
    { handoffCall: identity.call, verificationCall: record.call });
  return record;
}

async function consume(project, path, receipt) {
  try {
    const script = await realpath(join(project, path));
    if (!within(project, script)) return "failed";
    const result = spawnSync(process.execPath, [script], {
      cwd: project, input: JSON.stringify(receipt), timeout: 5000, maxBuffer: 65536, killSignal: "SIGKILL",
    });
    if (result.error?.code === "ETIMEDOUT") return "timeout";
    return result.status === 0 ? "applied" : "failed";
  } catch {
    return "failed";
  }
}

async function judge(project, identity, input, binding) {
  const deadline = Date.now() + 71_000;
  const before = input.hook_event_name === pre;
  let worktree, evidence, verification, result;
  try {
    worktree = await worktreeIdentity(project);
    if (before) {
      const record = await priorVerification(project, identity, binding, worktree, input.tool_input?.verification_ref);
      evidence = record.evidence;
      verification = { tool: record.tool, call: record.call, ref: record.ref };
    } else {
      await verifyStart(project, identity, binding, worktree);
      if (input.hook_event_name === failed) {
        result = unavailable("tool_failed", "The evidence tool reported a failure.");
      } else {
        ({ evidence } = await acquireEvidence(input, binding, routes[binding.event]));
      }
    }
  } catch {
    result = unavailable("invalid_evidence", "Evidence for this tool call and worktree is missing or no longer current.");
  }
  const suffix = identity.call + "." + input.hook_event_name + ".json";
  const receiptPath = await statePath(project, "receipts", identity.session, suffix);
  await writeOnce(await statePath(project, "decision-starts", identity.session, suffix),
    { ...identity, event: binding.event, worktree });
  const evidenceSha256 = evidence && digest(evidence);
  if (evidence) {
    await writeOnce(await statePath(project, "evidence", identity.session, suffix),
      { ...identity, event: binding.event, worktree, verification, evidence, evidenceSha256 });
    const reserve = binding.consumer ? 17_000 : 12_000;
    const timeout = Math.min(Number(process.env.AIXDECISION_TIMEOUT_MS ?? 20_000), deadline - Date.now() - reserve);
    result = await runHarnessDecision(
      { event: binding.event, evidence },
      { timeoutMs: timeout, requiredChecks: binding.requiredChecks },
    );
    const now = await worktreeIdentity(project).catch(() => null);
    if (!sameWorktree(worktree, now)) {
      const { answer, value, signal, ...attempt } = result;
      result = { ...attempt, status: "stale_worktree", reason: "The worktree changed during the decision." };
    }
  }
  const approved = result.status === "decided" && result.value === true;
  const outcome = before ? (approved ? "continue" : "deny") : "advisory";
  const receipt = { schema: 2, ...identity, hook: input.hook_event_name, event: binding.event,
    outcome, worktree, verification, evidenceSha256, result };
  await writeOnce(receiptPath, receipt);

  if (before) {
    if (!approved) return deny(result.reason ?? "The available evidence does not establish completion.");
    return { hookSpecificOutput: { hookEventName: pre,
      updatedInput: { ...input.tool_input, aixdecision_call_id: identity.call } } };
  }
  let consumer;
  if (binding.consumer) {
    consumer = await consume(project, binding.consumer, receipt);
    await writeOnce(await statePath(project, "consumption", identity.session, suffix),
      { ...identity, event: binding.event, worktree, evidenceSha256, consumer });
  }
  return feedback(input.hook_event_name, { event: binding.event, status: result.status,
    signal: result.signal, value: result.value, consumer });
}

let gatePreTool = true;

async function run(input) {
  const hook = input.hook_event_name;
  if (![pre, post, failed].includes(hook)) return;
  const project = await realpath(process.env.CLAUDE_PROJECT_DIR);
  const config = await readJson(new URL("../../bindings.json", import.meta.url));
  if (config.schema !== 2 || !Array.isArray(config.bindings)) throw new Error("Unsupported Hook configuration");
  const bound = config.bindings.find(row => row.tool === input.tool_name);
  const verifier = config.bindings.find(row => row.verificationTool === input.tool_name);
  gatePreTool = bound?.event === handoff;
  const binding = bound ?? verifier;
  if (!binding) return;
  const identity = { session: input.session_id, call: input.tool_use_id, tool: input.tool_name };
  if (![identity.session, identity.call].every(validId)) throw new Error("Missing native call identity");
  if (bound?.event === handoff && hook === pre) return judge(project, identity, input, binding);
  if (hook === pre) {
    await start(project, identity, binding).catch(() => {});
    return;
  }
  if (verifier) {
    if (hook === failed) return;
    const worktree = await worktreeIdentity(project);
    await verifyStart(project, identity, binding, worktree);
    const { evidence, reference } = await acquireEvidence(input, binding, routes[handoff]);
    if (!validId(reference)) throw new Error("The verification tool must return a unique verification_ref");
    if (evidence.current_revision !== worktree.head) throw new Error("Verification must report the actual Git HEAD");
    await writeOnce(await statePath(project, "verification", identity.session, reference + ".json"),
      { ...identity, event: handoff, ref: reference, worktree, evidence, evidenceSha256: digest(evidence) });
    return feedback(post, { verification_ref: reference, status: "verification_recorded" });
  }
  if (bound.event !== handoff) return judge(project, identity, input, binding);
}

let input;
try {
  const parts = [];
  let length = 0;
  for await (const part of process.stdin) {
    length += part.length;
    if (length > 2 * 1024 * 1024) throw new Error("Native Hook payload exceeds 2 MiB");
    parts.push(part);
  }
  input = JSON.parse(Buffer.concat(parts).toString("utf8"));
  const out = await run(input);
  if (out) console.log(JSON.stringify(out));
} catch {
  if (input?.hook_event_name === pre) {
    if (gatePreTool) console.log(JSON.stringify(deny("The workflow check is unavailable.")));
  } else if ([post, failed].includes(input?.hook_event_name)) {
    console.log(JSON.stringify(feedback(input.hook_event_name, { status: "invalid_evidence" })));
  } else process.exitCode = 2;
}
