// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** A record holds the path of one aside; storage cleanup reads only finished records. */
export const REMOVAL_RECORD_EXTENSION = ".aside";

/**
 * Removes a worktree's folder, or leaves it as it was. Deleting in place cannot be undone when
 * it stops partway, so every file is first moved into a folder beside the worktree and each
 * emptied directory removed. A file that cannot move, or a directory a running process keeps
 * writing into, stops that, and everything moves back. Only a folder that is gone is deleted.
 */
export function removeWorktreeContents(worktreePath: string, recordsDir: string) {
  const fs = nodeFs();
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
  let record: string;
  try {
    moveTree(worktreePath, aside);
    // Only a recorded aside is retried by storage cleanup: before this, it may hold some files
    // of a worktree whose other files are still in place, or were never moved back.
    fs.mkdirSync(recordsDir, { recursive: true });
    record = NodePath.join(recordsDir, `${NodePath.basename(aside)}${REMOVAL_RECORD_EXTENSION}`);
    fs.writeFileSync(`${record}.tmp`, aside);
    fs.renameSync(`${record}.tmp`, record);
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
  deleteTree(fs, aside, movedLinks);
  fs.rmSync(record, { force: true });
}

/** Deletes a `.removing-*` folder that a removal moved aside but never finished deleting. */
export function removeLeftoverContents(folder: string) {
  const fs = nodeFs();
  const links: string[] = [];
  const findLinks = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(target);
      else if (entry.isDirectory()) findLinks(target);
    }
  };
  findLinks(folder);
  deleteTree(fs, folder, links);
}

// Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
const nodeFs = () =>
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
  process.getBuiltinModule("node:fs");

function deleteTree(fs: typeof NodeFS, folder: string, links: ReadonlyArray<string>) {
  // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
  // Electron 44's rmSync on Windows returns without deleting anything from a tree that holds one.
  for (const link of links) fs.unlinkSync(link);
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  if (fs.existsSync(folder)) throw new Error(`'${folder}' is still there after deleting it`);
}
