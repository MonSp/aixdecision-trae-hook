// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const maxChangedBytes = 128 * 1024 * 1024;
const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete gitEnv[key];

export const within = (directory, file) => {
  const path = relative(directory, file);
  return path !== "" && !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
};

async function git(project, ...args) {
  const { stdout } = await execute("git", ["-C", project, "-c", "core.fsmonitor=false", ...args],
    { encoding: "buffer", timeout: 3500, maxBuffer: 4 * 1024 * 1024, env: gitEnv });
  return stdout;
}

export async function worktreeIdentity(project) {
  const root = await realpath((await git(project, "rev-parse", "--show-toplevel")).toString().trimEnd());
  if (root !== project && !within(root, project)) throw new Error("Project is outside its Git worktree");
  // Git pathspecs need POSIX separators; relative() yields backslashes on Windows,
  // which would let the runtime state files poison the worktree hash.
  const runtimePath = ":(top,exclude,literal)" + relative(root, join(project, ".claude/aixdecision")).split(sep).join("/");
  const [revision, status, staged] = await Promise.all([
    git(root, "rev-parse", "--verify", "HEAD"),
    git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all",
      "--ignore-submodules=none", "--", ".", runtimePath),
    git(root, "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff",
      "--no-textconv", "-z", "HEAD", "--", ".", runtimePath),
  ]);
  const head = revision.toString().trim();
  const hash = createHash("sha256").update(revision).update(status).update(staged);
  let bytes = 0;
  const expires = Date.now() + 4500;
  for (const entry of status.toString().split("\0").filter(Boolean)) {
    if (Date.now() >= expires) throw new Error("Timed out reading worktree changes");
    const path = join(root, entry.slice(3));
    if (!within(root, path)) throw new Error("Unexpected path from Git status");
    let before;
    try {
      before = await lstat(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      hash.update("missing\0");
      continue;
    }
    const parent = await realpath(dirname(path));
    if (parent !== root && !within(root, parent)) throw new Error("Changed path leaves the worktree");
    hash.update([before.mode, before.size].join(":") + "\0");
    if (before.isSymbolicLink()) {
      hash.update(await readlink(path));
    } else if (before.isFile()) {
      bytes += before.size;
      if (bytes > maxChangedBytes) throw new Error("Git-visible changes exceed 128 MiB");
      const file = await open(path, "r");
      try {
        const current = await file.stat();
        // Windows: lstat reports dev=0 while fstat reports the volume serial, so only
        // treat a non-zero lstat dev as authoritative.
        const sameDevice = before.dev === 0 || current.dev === before.dev;
        if (!sameDevice || current.ino !== before.ino || current.size !== before.size) {
          throw new Error("Worktree changed while opening evidence");
        }
        for await (const data of file.createReadStream({ autoClose: false, end: Math.max(0, before.size - 1) })) {
          if (Date.now() >= expires) throw new Error("Timed out reading worktree changes");
          hash.update(data);
        }
        const after = await file.stat();
        if (after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.size !== before.size) {
          throw new Error("Worktree changed while hashing evidence");
        }
      } finally {
        await file.close();
      }
    } else {
      throw new Error("Unsupported changed worktree entry, such as a dirty submodule");
    }
    hash.update("\0");
  }
  return { root, head, sha256: hash.digest("hex") };
}

export const sameWorktree = (a, b) => Boolean(a && b && a.root === b.root && a.head === b.head && a.sha256 === b.sha256);
