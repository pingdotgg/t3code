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

// The tag marks a folder as deletable and its own ignore file hides it from Git, so both stay in
// place until everything else is gone.
const LAST_ENTRIES = ["CACHEDIR.TAG", ".gitignore"];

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
  const links: string[] = [];
  const last = new Map<string, number>();
  const inspect = (directory: string) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    const names = new Set(entries.map((entry) => entry.name.toLowerCase()));
    if (names.has(".git") || ["head", "objects", "refs"].every((name) => names.has(name)))
      throw new Error(`'${directory}' is a Git repository`);
    for (const entry of entries) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(target);
      else if (entry.isDirectory()) inspect(target);
    }
  };
  try {
    for (const folder of folders) {
      // A folder swapped for a link since it was measured leads somewhere else.
      if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync(folder) !== folder)
        throw new Error(`'${folder}' is not a folder in this worktree`);
      const names = fs.readdirSync(folder);
      const aside = fs.mkdtempSync(NodePath.join(folder, ".removing-"));
      asides.push(aside);
      for (const name of names) {
        const entry = { from: NodePath.join(folder, name), to: NodePath.join(aside, name) };
        const stat = fs.lstatSync(entry.from);
        if (LAST_ENTRIES.includes(name) && stat.isFile()) {
          last.set(entry.from, stat.mtimeMs);
          continue;
        }
        fs.renameSync(entry.from, entry.to);
        moved.push(entry);
      }
    }
    // The last look before anything is deleted: a clone made since the folders were measured.
    for (const aside of asides) inspect(aside);
  } catch (cause) {
    // Something may have written the same name again. That one is newer, so the old one stays aside.
    for (const { from, to } of moved.toReversed())
      if (fs.lstatSync(from, { throwIfNoEntry: false }) === undefined) fs.renameSync(to, from);
    for (const aside of asides) if (fs.readdirSync(aside).length === 0) fs.rmdirSync(aside);
    throw cause;
  }
  // See removeWorktreeContents: moved junctions point nowhere, and rmSync can stop at them.
  for (const link of links) fs.unlinkSync(link);
  for (const [index, folder] of folders.entries()) {
    const aside = asides[index]!;
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
    if (fs.existsSync(aside)) throw new Error(`'${aside}' is still there after deleting it`);
    // Anything written since the move is not what was measured, so it stays with its folder.
    const rest = fs.readdirSync(folder).map((name) => NodePath.join(folder, name));
    if (!rest.every((entry) => last.get(entry) === fs.lstatSync(entry).mtimeMs)) continue;
    for (const entry of rest) fs.rmSync(entry, { force: true });
    try {
      fs.rmdirSync(folder);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cause;
    }
  }
}
