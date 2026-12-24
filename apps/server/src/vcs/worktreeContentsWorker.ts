// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
const unpatchedFs = () =>
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
  process.getBuiltinModule("node:fs");

/**
 * Removes a worktree's folder, or leaves it as it was. Deleting in place cannot be undone when
 * it stops partway, so every file is first moved into a folder beside the worktree and each
 * emptied directory removed. A file that cannot move, or a directory a running process keeps
 * writing into, stops that, and everything moves back. Only a folder that is gone is deleted.
 */
export function removeWorktreeContents(worktreePath: string) {
  const fs = unpatchedFs();
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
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
      else {
        fs.renameSync(source, target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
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
      // oxlint-disable-next-line eslint/preserve-caught-error -- the AggregateError below carries both this error and the original
      throw new Error(`could not put back the files moved to '${aside}'`, {
        cause: new AggregateError([cause, restoreCause]),
      });
    }
    throw cause;
  }
  // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
  // Electron 44's rmSync on Windows returns without deleting anything from a tree that holds one.
  for (const link of movedLinks) fs.unlinkSync(link);
  fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  if (fs.existsSync(aside)) throw new Error(`'${aside}' is still there after deleting it`);
}

/**
 * Deletes ignored folders that an install or build fills again, or leaves them all as they were.
 * Each folder's entries first move into a folder inside it. A file in use on Windows stops that
 * with nothing lost, and no installer mistakes a half-deleted folder for a finished install. A
 * delete that is cut short stays inside the ignored folder, where the next cleanup finds it.
 */
export function removeRebuildableFolders(folders: ReadonlyArray<string>) {
  const fs = unpatchedFs();
  const asides: string[] = [];
  const moved: Array<{ readonly from: string; readonly to: string }> = [];
  try {
    for (const folder of folders) {
      const names = fs.readdirSync(folder);
      const aside = fs.mkdtempSync(NodePath.join(folder, ".removing-"));
      asides.push(aside);
      for (const name of names) {
        // The tag is what marks the folder as deletable, so it goes last.
        if (name === "CACHEDIR.TAG") continue;
        const entry = { from: NodePath.join(folder, name), to: NodePath.join(aside, name) };
        fs.renameSync(entry.from, entry.to);
        moved.push(entry);
      }
    }
  } catch (cause) {
    for (const { from, to } of moved.toReversed()) fs.renameSync(to, from);
    for (const aside of asides) fs.rmdirSync(aside);
    throw cause;
  }
  // See removeWorktreeContents: moved junctions point nowhere, and rmSync can stop at them.
  const unlinkLinks = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) unlinkLinks(target);
      else if (entry.isSymbolicLink()) fs.unlinkSync(target);
    }
  };
  for (const [index, folder] of folders.entries()) {
    unlinkLinks(asides[index]!);
    fs.rmSync(asides[index]!, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    if (fs.existsSync(folder)) throw new Error(`'${folder}' is still there after deleting it`);
  }
}
