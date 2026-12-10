// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Deletes everything in a worktree but its `.git` file, one entry at a time, stopping at the first failure. */
export async function removeWorktreeContents(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs = (
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs")
  ).promises;
  for (const name of await fs.readdir(worktreePath)) {
    if (name !== ".git") {
      await fs.rm(NodePath.join(worktreePath, name), { recursive: true, force: true });
    }
  }
}
