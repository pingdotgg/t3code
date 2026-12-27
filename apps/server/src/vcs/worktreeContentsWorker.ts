// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** A record holds the path of one aside; storage cleanup reads only finished records. */
export const REMOVAL_RECORD_EXTENSION = ".aside";

// Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
const unpatchedFs = () =>
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
  process.getBuiltinModule("node:fs");

/**
 * Removes a worktree's folder, or puts it back. Everything first moves into a folder beside it,
 * which `mark` names so `undoStoppedRemoval` can finish for a killed worker. If a move fails, it
 * all moves back, except over anything new: that stays, and the older copy is left aside.
 */
export function removeWorktreeContents(
  worktreePath: string,
  mark: string,
  serverPid: number,
  recordsDir: string,
) {
  const fs = unpatchedFs();
  // A crashed server does not take this process with it, and its successor may already be undoing
  // the move. Leave the rest to that.
  const stopWithServer = () => {
    try {
      process.kill(serverPid, 0);
    } catch {
      process.exit(1);
    }
  };
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  let movingBack = false;
  let leftAside = 0;
  const moveTree = (from: string, to: string) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const leftAsideBefore = leftAside;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      stopWithServer();
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      const existing = movingBack ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
      // Only a real directory is entered: a link in its place can lead outside the worktree.
      if (existing && !(entry.isDirectory() && existing.isDirectory())) leftAside++;
      else if (entry.isDirectory()) moveTree(source, target);
      else {
        fs.renameSync(source, target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    if (created) fs.chmodSync(to, mode);
    if (leftAside === leftAsideBefore) fs.rmdirSync(from);
  };
  // A full disk has no room for new folders, but renaming what is left as one piece needs none.
  // Deleting it must not stop partway, so whatever would have refused to move refuses here.
  const moveWhole = (to: string) => {
    // A bind mount has the worktree's own device number, and deleting would empty the folder it shows.
    const mounts = "/proc/self/mountinfo";
    if (fs.existsSync(mounts)) {
      const root = `${fs.realpathSync(worktreePath)}/`;
      for (const line of fs.readFileSync(mounts, "utf8").split("\n")) {
        const mountPoint = line
          .split(" ")[4]
          ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
        if (mountPoint?.startsWith(root)) throw new Error(`'${mountPoint}' is a mount point`);
      }
    }
    const { dev } = fs.lstatSync(worktreePath);
    // Setting the mode a path already has fails for an immutable or append-only one and for another
    // user's, such as a sticky folder. Folder access does not show that these cannot be deleted.
    const refuseProtected = (path: string) => {
      const stat = fs.lstatSync(path);
      if (stat.dev !== dev) throw new Error(`'${path}' is on another filesystem`);
      fs.chmodSync(path, stat.mode);
    };
    const inspect = (directory: string) => {
      refuseProtected(directory);
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      for (const entry of entries) {
        const source = NodePath.join(directory, entry.name);
        if (entry.isDirectory()) inspect(source);
        else if (entry.isSymbolicLink())
          movedLinks.push(NodePath.join(to, NodePath.relative(worktreePath, source)));
        else refuseProtected(source);
      }
    };
    inspect(worktreePath);
    stopWithServer();
    fs.renameSync(worktreePath, to);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const prefix = `${worktreePath}.removing-`;
  const asides: string[] = [];
  const recordOf = (aside: string) =>
    NodePath.join(recordsDir, `${NodePath.basename(aside)}${REMOVAL_RECORD_EXTENSION}`);
  try {
    try {
      asides.push(fs.mkdtempSync(prefix));
      // Nothing has moved yet, so a full disk that has no room for the mark needs none.
      fs.writeFileSync(mark, asides[0]!, { flush: true });
      moveTree(worktreePath, asides[0]!);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
      const rest = `${prefix}${process.getBuiltinModule("node:crypto").randomUUID()}`;
      moveWhole(rest);
      asides.push(rest);
    }
    // Only a recorded aside is retried by storage cleanup: before this, it may hold some files
    // of a worktree whose other files are still in place, or were never moved back.
    for (const aside of asides) {
      const record = recordOf(aside);
      try {
        fs.mkdirSync(recordsDir, { recursive: true });
        fs.writeFileSync(`${record}.tmp`, aside);
        fs.renameSync(`${record}.tmp`, record);
      } catch (cause) {
        // Deleting is what makes room on a full disk, and a worktree renamed whole cannot move back.
        if (asides.length === 1 && (cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
      }
    }
  } catch (cause) {
    const aside = asides[0];
    if (aside === undefined) throw cause;
    movingBack = true;
    try {
      // First, because the mark is only found through it.
      const gitFile = NodePath.join(aside, ".git");
      const gitTarget = NodePath.join(worktreePath, ".git");
      if (fs.existsSync(gitFile) && !fs.lstatSync(gitTarget, { throwIfNoEntry: false })) {
        fs.mkdirSync(worktreePath, { recursive: true });
        fs.renameSync(gitFile, gitTarget);
      }
      moveTree(aside, worktreePath);
      fs.rmSync(mark, { force: true });
    } catch (restoreCause) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- the AggregateError below carries both this error and the original
      throw new Error(`could not put back the files moved to '${aside}'`, {
        cause: new AggregateError([cause, restoreCause]),
      });
    }
    if (leftAside > 0) {
      throw new Error(
        `kept what was written to '${worktreePath}' during the removal; the older copies are in '${aside}'`,
        { cause },
      );
    }
    throw cause;
  }
  deleteTrees(fs, asides, movedLinks);
  for (const aside of asides) {
    fs.rmSync(recordOf(aside), { force: true });
    fs.rmSync(`${recordOf(aside)}.tmp`, { force: true });
  }
}

/** Deletes a `.removing-*` folder that a removal moved aside but never finished deleting. */
export function removeLeftoverContents(folder: string) {
  const fs = unpatchedFs();
  const links: string[] = [];
  const findLinks = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(target);
      else if (entry.isDirectory()) findLinks(target);
    }
  };
  findLinks(folder);
  deleteTrees(fs, [folder], links);
}

function deleteTrees(
  fs: typeof NodeFS,
  folders: ReadonlyArray<string>,
  links: ReadonlyArray<string>,
) {
  // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
  // Electron 44's rmSync on Windows returns without deleting anything from a tree that holds one.
  for (const link of links) fs.unlinkSync(link);
  for (const folder of folders) {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    if (fs.existsSync(folder)) throw new Error(`'${folder}' is still there after deleting it`);
  }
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
  const links: string[] = [];
  // What marks a folder as deletable stays in place until everything else is gone.
  const tags = new Map<string, number>();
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
        if (name === "CACHEDIR.TAG" && stat.isFile()) {
          tags.set(entry.from, stat.mtimeMs);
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
    if (
      !rest.every(
        (entry) => tags.get(entry) === fs.lstatSync(entry, { throwIfNoEntry: false })?.mtimeMs,
      )
    )
      continue;
    for (const entry of rest) fs.rmSync(entry, { force: true });
    try {
      fs.rmdirSync(folder);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cause;
    }
  }
}
