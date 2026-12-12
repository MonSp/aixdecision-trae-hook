// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hasCurrentVerification } from "../aix-completion-verification-claim/scripts/completion-gate.mjs";

const routes = JSON.parse(readFileSync(new URL("./routes.json", import.meta.url), "utf8"));
const defaultModel = "aiXdecision-261115";
const completionEvent = "delivery.before_handoff";

function findRoute(event) {
  return typeof event === "string" && Object.hasOwn(routes, event) ? routes[event] : null;
}

function collectEvidence(trajectory, route) {
  if (!Array.isArray(trajectory?.events)) throw new Error("Missing trajectory events");
  const seen = new Set();
  const latest = new Map();
  let found = false;
  for (const entry of trajectory.events) {
    if (typeof entry?.id !== "string" || seen.has(entry.id)) {
      throw new Error("Invalid or duplicate trajectory event ID");
    }
    seen.add(entry.id);
    if (entry.id === trajectory.decision_at) {
      found = entry.type === "decision_point" && entry.data?.task === route.question.name;
      break;
    }
    latest.set(entry.type, entry);
  }
  if (!found) throw new Error("Decision point does not match this harness event");

  const evidence = {};
  const sources = {};
  for (const [field, eventType] of Object.entries(route.fields)) {
    const entry = latest.get(eventType);
    if (entry?.data?.[field] == null || typeof entry.source !== "string") {
      throw new Error(`Missing ${field} in the latest ${eventType}`);
    }
    evidence[field] = entry.data[field];
    sources[field] = { event_id: entry.id, source: entry.source };
  }
  return { ...evidence, sources };
}

function makeCandidates(evidence, spec) {
  const items = evidence[spec.field];
  if (!Array.isArray(items) || items.length < 2 || items.length > 255) {
    throw new Error("Provide 2–255 candidates");
  }
  const choices = items.map(item => {
    const value = item?.[spec.value];
    const description = item?.[spec.description];
    if ((typeof value !== "string" && typeof value !== "boolean") ||
        (description !== null && typeof description !== "string")) {
      throw new Error("Invalid candidate identifier or description");
    }
    return { value, description };
  });
  if (new Set(choices.map(choice => choice.value)).size !== choices.length) {
    throw new Error("Candidate IDs must be unique");
  }
  return choices;
}

export function buildEvidenceRequest(event, evidence, { model = defaultModel } = {}) {
  const route = findRoute(event);
  if (!route) return null;
  for (const field of Object.keys(route.fields)) {
    if (evidence?.[field] == null || typeof evidence.sources?.[field]?.source !== "string") {
      throw new Error("Missing evidence or source for " + field);
    }
  }
  const question = structuredClone(route.question);
  if (route.candidates) question.choices = makeCandidates(evidence, route.candidates);
  return {
    model,
    input: [{ role: "user", content: [{ type: "input_json", data: evidence }] }],
    questions: [question],
  };
}

export function buildHarnessRequest(message, options) {
  const route = findRoute(message?.event);
  if (!route) return null;
  return buildEvidenceRequest(message.event, collectEvidence(message.trajectory, route), options);
}

function isProbability(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function chooseSignal(route, request, response, threshold) {
  const [question] = request.questions;
  const answer = response?.answers?.[0];
  if (response?.model !== request.model || !Array.isArray(response.answers) ||
      response.answers.length !== 1 || answer?.name !== question.name || answer.type !== question.type) {
    throw new Error("Unexpected Decision answer identity");
  }
  if (question.type === "predicate") {
    if (!isProbability(answer.probability)) throw new Error("Invalid predicate probability");
    const value = answer.probability >= threshold;
    return { answer, value, signal: route.signal[value ? 0 : 1] };
  }
  const scoring = question.type === "score";
  const options = scoring ? question.levels : question.choices;
  const probabilities = answer.probabilities;
  if (!Array.isArray(probabilities) || probabilities.length !== options.length ||
      probabilities.some((item, index) => !isProbability(item?.probability) ||
        (scoring ? item.value !== index || item.label !== options[index].label
          : item.value !== options[index].value)) ||
      Math.abs(probabilities.reduce((sum, item) => sum + item.probability, 0) - 1) > 1e-6) {
    throw new Error("Incomplete or invalid probability distribution");
  }
  const highest = probabilities.reduce((best, item) => item.probability > best.probability ? item : best);
  if (scoring) {
    if (!Number.isFinite(answer.score) || answer.score < 0 || answer.score > options.length - 1 + 1e-6) {
      throw new Error("Invalid score");
    }
    return { answer, value: highest.value, levelLabel: highest.label, signal: route.signal };
  }
  if (!probabilities.some(item => item.value === answer.choice && item.probability === highest.probability)) {
    throw new Error("Choice is outside the ranked candidates");
  }
  return { answer, value: answer.choice, signal: route.signal };
}

export async function runHarnessDecision(message, options = {}) {
  const route = findRoute(message?.event);
  if (!route) return { status: "skipped", decisionAttempted: false };
  const base = { event: message.event, skill: route.skill, decisionAttempted: false };
  const { model = defaultModel, url = process.env.AIXDECISION_URL,
    apiKey = process.env.AIXDECISION_API_KEY, threshold = 0.5, timeoutMs = 20_000,
    requiredChecks, fetchImpl = fetch } = options;
  let request, body;
  try {
    request = Object.hasOwn(message, "evidence")
      ? buildEvidenceRequest(message.event, message.evidence, { model })
      : buildHarnessRequest(message, { model });
    body = JSON.stringify(request, (_key, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid evidence number");
      return value;
    });
  } catch (error) {
    return { ...base, status: "invalid_evidence", reason: error.message };
  }
  const evidence = request.input[0].content[0].data;
  if (message.event === completionEvent && !hasCurrentVerification(evidence, requiredChecks)) {
    return { ...base, status: "blocked", signal: "collect_completion_evidence",
      reason: "Current-revision verification must pass before handoff." };
  }
  if (!url || !(threshold > 0 && threshold < 1) || !Number.isInteger(timeoutMs) || timeoutMs < 1) {
    return { ...base, status: "unavailable", reason: "Invalid Decision endpoint, threshold, or timeout." };
  }

  const attempt = { ...base, model, decisionAttempted: true,
    requestSha256: createHash("sha256").update(body).digest("hex") };
  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const deadline = AbortSignal.timeout(timeoutMs);
  let failure = "network_error";
  try {
    const response = await fetchImpl(url, {
      method: "POST", headers, body, redirect: "error", signal: deadline,
    });
    attempt.httpStatus = response.status;
    failure = "http_error";
    if (!response.ok) throw new Error("Decision endpoint rejected the request");
    failure = "invalid_response";
    const responseBody = await response.json();
    const decision = chooseSignal(route, request, responseBody, threshold);
    return { ...attempt, status: "decided", ...decision, usage: responseBody.usage,
      ...(message.event === completionEvent ? { revision: evidence.current_revision } : {}) };
  } catch {
    return { ...attempt, status: "unavailable", failure: deadline.aborted ? "timeout" : failure,
      reason: "Decision request failed or returned an invalid answer." };
  }
}
