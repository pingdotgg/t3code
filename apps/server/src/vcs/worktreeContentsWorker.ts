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

function makeTreeWritableSync(fs: typeof NodeFS, targetPath: string): void {
  let stats: NodeFS.Stats;
  try {
    stats = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    if ((stats.mode & 0o700) !== 0o700) {
      try {
        fs.chmodSync(targetPath, (stats.mode & 0o7777) | 0o700);
      } catch {}
    }
    let children: string[];
    try {
      children = fs.readdirSync(targetPath);
    } catch {
      return;
    }
    for (const child of children) {
      makeTreeWritableSync(fs, NodePath.join(targetPath, child));
    }
    return;
  }
  if (stats.isFile() && (stats.mode & 0o200) === 0) {
    try {
      fs.chmodSync(targetPath, (stats.mode & 0o7777) | 0o200);
    } catch {}
  }
}

/**
 * Removes a worktree's folder, or leaves it as it was. Deleting in place cannot be undone when
 * it stops partway, so every file is first moved into a folder beside the worktree and each
 * emptied directory removed. A file that cannot move, or a directory a running process keeps
 * writing into, stops that, and everything moves back. Only a folder that is gone is deleted.
 */
export function removeWorktreeContents(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const moveTree = (from: string, to: string) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (entry.isDirectory()) moveTree(source, target);
      else fs.renameSync(source, target);
    }
    if (created) fs.chmodSync(to, mode);
    fs.rmdirSync(from);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const aside = fs.mkdtempSync(`${worktreePath}.removing-`);
  try {
    moveTree(worktreePath, aside);
  } catch (cause) {
    try {
      moveTree(aside, worktreePath);
    } catch (restoreCause) {
      throw new AggregateError(
        [cause, restoreCause],
        `could not put back the files moved to '${aside}'`,
        { cause: restoreCause },
      );
    }
    throw cause;
  }
  try {
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    makeTreeWritableSync(fs, aside);
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  }
}
