// SPDX-License-Identifier: Apache-2.0
import { link, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { sameWorktree, worktreeIdentity } from "./worktree.mjs";

export const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value);
export const readJson = async path => JSON.parse(await readFile(path, "utf8"));

export async function statePath(project, section, session, file) {
  let path = project;
  for (const name of [".claude", "aixdecision", section, session]) {
    path = join(path, name);
    try { await mkdir(path, { mode: 0o700 }); } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (await realpath(path) !== path) throw new Error("Evidence and receipts require local directories");
  }
  return join(path, file);
}

export async function writeOnce(path, value) {
  const tmp = path + "." + randomUUID();
  await writeFile(tmp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
  try { await link(tmp, path); } finally { await rm(tmp, { force: true }); }
}

export async function takeHandoffApproval(project, { tool, session, call, verificationRef }) {
  if (![session, call, verificationRef].every(validId)) throw new Error("Missing current handoff identity");
  project = await realpath(project);
  const path = await statePath(project, "receipts", session, call + ".PreToolUse.json");
  const receipt = await readJson(path);
  if (receipt.schema !== 2 || receipt.hook !== "PreToolUse" || receipt.event !== "delivery.before_handoff" ||
      receipt.tool !== tool || receipt.session !== session || receipt.call !== call ||
      receipt.verification?.ref !== verificationRef || receipt.outcome !== "continue" ||
      receipt.result?.status !== "decided" || receipt.result.value !== true ||
      !sameWorktree(receipt.worktree, await worktreeIdentity(project))) {
    throw new Error("The current handoff has no applicable approval");
  }
  await writeOnce(await statePath(project, "used-handoffs", session, call + ".json"), { verificationRef });
  return receipt;
}
