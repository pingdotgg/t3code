// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Restores owner permissions without following symlinks so read-only caches (e.g. 0500) can be removed. */
export async function makeTreeWritable(
  fs: Pick<typeof NodeFS.promises, "lstat" | "chmod" | "readdir">,
  targetPath: string,
): Promise<void> {
  let stats: Awaited<ReturnType<typeof NodeFS.promises.lstat>>;
  try {
    stats = await fs.lstat(targetPath);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    if ((stats.mode & 0o700) !== 0o700) {
      await fs.chmod(targetPath, (stats.mode & 0o7777) | 0o700).catch(() => {});
    }
    let children: string[];
    try {
      children = await fs.readdir(targetPath);
    } catch {
      return;
    }
    for (const child of children) {
      await makeTreeWritable(fs, NodePath.join(targetPath, child));
    }
    return;
  }
  if (stats.isFile() && (stats.mode & 0o200) === 0) {
    await fs.chmod(targetPath, (stats.mode & 0o7777) | 0o200).catch(() => {});
  }
}

/** Deletes everything in a worktree but its `.git` file, one entry at a time, stopping at the first failure. */
export async function removeWorktreeContents(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs = (
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs")
  ).promises;
  for (const name of await fs.readdir(worktreePath)) {
    if (name === ".git") continue;
    const entryPath = NodePath.join(worktreePath, name);
    try {
      await fs.rm(entryPath, { recursive: true });
    } catch {
      await makeTreeWritable(fs, entryPath);
      await fs.rm(entryPath, { recursive: true });
    }
  }
}
