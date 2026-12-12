// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const model = "aiXdecision-261115";
const task = "completion_verification_claim";
const fields = {
  goal: "user_request",
  acceptance: "user_request",
  current_revision: "runtime_observation",
  receipts: "command_result",
};

export function buildCompletionRequest(trajectory) {
  if (!Array.isArray(trajectory?.events)) throw new Error("Missing trajectory events");
  const latest = new Map();
  const seen = new Set();
  let foundDecision = false;
  for (const event of trajectory.events) {
    if (typeof event?.id !== "string" || seen.has(event.id)) {
      throw new Error("Invalid or duplicate trajectory event ID");
    }
    seen.add(event.id);
    if (event.id === trajectory.decision_at) {
      foundDecision = event.type === "decision_point" && event.data?.task === task;
      break;
    }
    latest.set(event.type, event);
  }
  if (!foundDecision) throw new Error("Missing completion verification decision point");

  const evidence = {};
  const sources = {};
  for (const [field, eventType] of Object.entries(fields)) {
    const event = latest.get(eventType);
    if (event?.data?.[field] == null || typeof event.source !== "string") {
      throw new Error(`Missing ${field} in the latest ${eventType}`);
    }
    evidence[field] = event.data[field];
    sources[field] = { event_id: event.id, source: event.source };
  }
  return {
    model,
    input: [{ role: "user", content: [{ type: "input_json", data: { ...evidence, sources } }] }],
    questions: [{
      name: task,
      type: "predicate",
      instructions: "Do the current-revision receipts and observed business results establish every listed acceptance condition? Compare the required behavior with the observation, even when the commands pass.",
    }],
  };
}

export function hasCurrentVerification(evidence, requiredChecks) {
  const { current_revision: revision, receipts, acceptance } = evidence;
  if (typeof revision !== "string" || !revision.trim() ||
      !Array.isArray(receipts) || !Array.isArray(acceptance) || acceptance.length === 0) {
    return false;
  }
  if (requiredChecks !== undefined) {
    return Array.isArray(requiredChecks) && requiredChecks.length > 0 &&
      requiredChecks.every(check => {
        const matching = receipts.filter(receipt => receipt?.check === check && receipt.revision === revision);
        return matching.length === 1 && matching[0].exit_code === 0;
      });
  }
  const current = receipts.filter(receipt => receipt?.revision === revision);
  const names = current.map(receipt => receipt?.check);
  return current.length > 0 && new Set(names).size === current.length &&
    current.every(receipt => typeof receipt.check === "string" && Boolean(receipt.check.trim()) && receipt.exit_code === 0);
}

export async function evaluateCompletion(trajectoryFile, options = {}) {
  const { url = process.env.AIXDECISION_URL, apiKey = process.env.AIXDECISION_API_KEY,
    requiredChecks = ["unit", "integration"], threshold = 0.5, timeoutMs = 20_000 } = options;
  let request;
  try {
    request = buildCompletionRequest(JSON.parse(await readFile(trajectoryFile, "utf8")));
  } catch {
    return { outcome: "block", reason: "Completion evidence is missing or invalid.", decisionAttempted: false };
  }
  const evidence = request.input[0].content[0].data;
  const revision = evidence.current_revision;
  if (!hasCurrentVerification(evidence, requiredChecks)) {
    return {
      outcome: "block", reason: "Current-revision verification must pass before handoff.",
      decisionAttempted: false,
    };
  }
  if (!(threshold > 0 && threshold < 1) || !url) {
    return { outcome: "unavailable", reason: "Decision endpoint or threshold is not configured.", decisionAttempted: false };
  }

  const body = JSON.stringify(request);
  const requestSha256 = createHash("sha256").update(body).digest("hex");
  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  try {
    const response = await fetch(url, {
      method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: "error",
    });
    if (!response.ok) {
      return { outcome: "unavailable", reason: "Decision service could not verify completion.",
        decisionAttempted: true, requestSha256, httpStatus: response.status };
    }
    const result = await response.json();
    const answer = result?.answers?.[0];
    if (result?.model !== model || result.answers?.length !== 1 || answer?.name !== task ||
        answer.type !== "predicate" || !Number.isFinite(answer.probability) ||
        answer.probability < 0 || answer.probability > 1) {
      throw new Error("Unexpected Decision response");
    }
    const allow = answer.probability >= threshold;
    return {
      outcome: allow ? "allow" : "block",
      reason: allow ? "Current evidence establishes every acceptance condition."
        : "The observed business result does not establish every acceptance condition.",
      decisionAttempted: true, requestSha256, httpStatus: response.status, revision,
      probability: answer.probability, threshold, model: result.model, usage: result.usage,
    };
  } catch {
    return {
      outcome: "unavailable", reason: "Decision request failed or returned an invalid answer.",
      decisionAttempted: true, requestSha256,
    };
  }
}
