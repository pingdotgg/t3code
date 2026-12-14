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

function prepareTreeRemovableSync(
  fs: Pick<typeof NodeFS, "accessSync" | "lstatSync" | "chmodSync" | "readdirSync" | "constants">,
  targetPath: string,
  makeWritable: boolean,
): () => void {
  fs.accessSync(NodePath.dirname(targetPath), fs.constants.W_OK | fs.constants.X_OK);
  const rootStats = fs.lstatSync(targetPath);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return () => {};
  const chmodded: Array<readonly [string, number]> = [];
  const recordedDirs = new Set<string>();
  const restore = () => {
    for (let index = chmodded.length - 1; index >= 0; index -= 1) {
      const [dir, mode] = chmodded[index]!;
      try {
        fs.chmodSync(dir, mode);
      } catch {}
    }
  };
  const ensureWritable = (dir: string, modeBits: number) => {
    try {
      fs.accessSync(dir, modeBits);
    } catch (error) {
      if (!makeWritable) throw error;
      const stats = fs.lstatSync(dir);
      if (!stats.isSymbolicLink() && stats.isDirectory()) {
        const originalMode = stats.mode & 0o7777;
        try {
          fs.chmodSync(dir, originalMode | 0o700);
          if (!recordedDirs.has(dir)) {
            recordedDirs.add(dir);
            chmodded.push([dir, originalMode]);
          }
        } catch {}
      }
      fs.accessSync(dir, modeBits);
    }
  };
  const stack = [targetPath];
  try {
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: NodeFS.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (!makeWritable) throw error;
        ensureWritable(dir, fs.constants.R_OK | fs.constants.X_OK);
        entries = fs.readdirSync(dir, { withFileTypes: true });
      }
      if (entries.length > 0 || dir === targetPath) {
        ensureWritable(dir, fs.constants.W_OK | fs.constants.X_OK);
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          stack.push(NodePath.join(dir, entry.name));
        }
      }
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

/**
 * Removes a worktree's folder, or leaves it as it was. On POSIX, once directories are confirmed
 * removable, one atomic directory rename detaches the whole tree in O(1) instead of moving every
 * file inside `node_modules` one by one; Windows moves files into a sibling folder so any
 * mid-flight failure can move them back.
 */
export function removeWorktreeContents(
  worktreePath: string,
  options?: { readonly makeWritable?: boolean; readonly fs?: typeof NodeFS },
) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    options?.fs ??
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  const removeAside = (aside: string) => {
    try {
      fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      makeTreeWritableSync(fs, aside);
      fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
    }
  };
  if (NodePath.sep === "/") {
    const restore = prepareTreeRemovableSync(fs, worktreePath, Boolean(options?.makeWritable));
    let aside: string | undefined;
    try {
      aside = fs.mkdtempSync(`${worktreePath}.removing-`);
      const staged = NodePath.join(aside, "tree");
      fs.renameSync(worktreePath, staged);
    } catch (cause) {
      if (aside !== undefined) {
        try {
          fs.rmdirSync(aside);
        } catch {}
      }
      restore();
      throw cause;
    }
    removeAside(aside);
    return;
  }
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
  removeAside(aside);
}
