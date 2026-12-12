// SPDX-License-Identifier: Apache-2.0
import { basename } from "node:path";
import { open } from "node:fs/promises";

const historyBytes = 256 * 1024;
const plainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

function envelope(output) {
  if (typeof output === "string") {
    try { return envelope(JSON.parse(output)); } catch { return []; }
  }
  if (Array.isArray(output)) return output.flatMap(block => block?.type === "text" ? envelope(block.text) : []);
  if (!plainObject(output) || output.isError === true) return [];
  if (plainObject(output.aixdecision)) return [output.aixdecision];
  const structured = envelope(output.structuredContent);
  return structured.length ? structured : envelope(output.content);
}

async function previousUserGoal(input, marker) {
  const file = input.transcript_path;
  if (typeof file !== "string" || basename(file) !== input.session_id + ".jsonl") return null;
  let rows;
  let handle;
  try {
    handle = await open(file, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const size = Math.min(stat.size, historyBytes);
    const data = Buffer.alloc(size);
    const start = stat.size - size;
    const { bytesRead } = await handle.read(data, 0, size, start);
    rows = data.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) rows.shift();
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
  for (const row of rows.reverse()) {
    let message;
    try { message = JSON.parse(row); } catch { continue; }
    if (message.type !== "user" || message.message?.role !== "user" || message.isMeta || message.isSidechain) continue;
    if (message.sessionId !== undefined && message.sessionId !== input.session_id) continue;
    const content = message.message.content;
    const blocks = typeof content === "string" ? [content] : Array.isArray(content)
      ? content.filter(part => part?.type === "text").map(part => part.text) : [];
    if (!blocks.some(text => typeof text === "string" && text.trim())) continue;
    const line = blocks.join("\n").split("\n").find(text => text.startsWith(marker));
    const value = line?.slice(marker.length).trim();
    return value && value.length <= 4096 ? { value, event_id: message.uuid ?? input.session_id } : null;
  }
  return null;
}

export async function acquireEvidence(input, binding, route) {
  const outputs = envelope(input.tool_response);
  if (outputs.length > 1) throw new Error("Multiple aiXdecision evidence objects in one tool result");
  const packet = outputs[0];
  if (packet && (packet.event !== binding.event || !plainObject(packet.fields))) {
    throw new Error("Tool evidence does not match this decision event");
  }
  const evidence = {};
  const sources = {};
  for (const field of Object.keys(route.fields)) {
    let value = packet?.fields?.[field];
    let source = input.tool_name + ".tool_response";
    let eventId = input.tool_use_id;
    if (field === binding.output?.field) {
      value = binding.output.path.reduce((item, key) => item && Object.hasOwn(item, key) ? item[key] : null,
        input.tool_response);
    }
    if (value == null && field === "goal" && binding.historyGoal) {
      const goal = await previousUserGoal(input, binding.historyGoal);
      value = goal?.value;
      eventId = goal?.event_id;
      source = "Claude Code transcript user message";
    }
    if (value == null) throw new Error("Missing evidence field: " + field);
    evidence[field] = value;
    sources[field] = { event_id: eventId, source };
  }
  const reference = packet?.verification_ref;
  return { evidence: { ...evidence, sources }, reference };
}
