// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
const unpatchedFs = () =>
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
  process.getBuiltinModule("node:fs");

// A bind mount has the folder's own device number, and deleting would empty the folder it shows.
function refuseMountPoints(fs: typeof NodeFS, targetPath: string) {
  const mounts = "/proc/self/mountinfo";
  if (!fs.existsSync(mounts)) {
    // Only Linux lists its mounts. Elsewhere the device number shows a mounted volume.
    if (fs.lstatSync(targetPath).dev !== fs.lstatSync(NodePath.dirname(targetPath)).dev)
      throw new Error(`'${targetPath}' is on another filesystem`);
    return;
  }
  const real = fs.realpathSync(targetPath);
  const root = `${real}/`;
  for (const line of fs.readFileSync(mounts, "utf8").split("\n")) {
    const mountPoint = line
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (mountPoint === real || mountPoint?.startsWith(root))
      throw new Error(`'${mountPoint}' is a mount point`);
  }
}

// Setting the mode a path already has fails for an immutable or append-only one and for another
// user's, such as a sticky folder. Folder access does not show that these cannot be deleted.
function refuseProtected(fs: typeof NodeFS, path: string, dev: number, stat = fs.lstatSync(path)) {
  if (stat.dev !== dev) throw new Error(`'${path}' is on another filesystem`);
  fs.chmodSync(path, stat.mode);
}

// Every Btrfs subvolume, such as a snapshot, has its own device number without being a mount.
// `refuseMountPoints` tells the two apart, but only on Linux.
const isSubvolumeOrMount = (fs: typeof NodeFS, folder: NodeFS.Stats, parentDev: number) =>
  folder.dev !== parentDev && fs.existsSync("/proc/self/mountinfo");

const holdsFiles = (fs: typeof NodeFS, folder: string): boolean =>
  fs
    .readdirSync(folder, { withFileTypes: true })
    .some((entry) => !entry.isDirectory() || holdsFiles(fs, NodePath.join(folder, entry.name)));

/**
 * Electron 44's rmSync on Windows stops at a read-only file, such as a Git object, and at a hard
 * link to a library another program has loaded, such as one from uv's cache. unlinkSync deletes
 * both. Read-only files are not made writable: that would reach their other hard links.
 */
function deleteTree(target: string) {
  const fs = unpatchedFs();
  const remove = () => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  const unlinkFiles = (path: string) => {
    try {
      const stat = fs.lstatSync(path);
      if (stat.isDirectory()) {
        if (!(stat.mode & 0o200)) fs.chmodSync(path, stat.mode | 0o200);
        for (const name of fs.readdirSync(path)) unlinkFiles(NodePath.join(path, name));
      } else fs.unlinkSync(path);
    } catch (cause) {
      // Another program deleted it first.
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  };
  try {
    remove();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EPERM") throw cause;
    unlinkFiles(target);
    remove();
  }
  if (fs.existsSync(target)) throw new Error(`'${target}' is still there after deleting it`);
}

/** Reftable keeps HEAD in tables instead of its file. Git locks either as `<file>.lock`. */
export const HEAD_FILES = ["HEAD", "reftable/tables.list"] as const;

/** Differs once a worktree's HEAD has moved. */
export function readHeadState(adminDir: string) {
  const fs = unpatchedFs();
  return HEAD_FILES.map((name) => NodePath.join(adminDir, name))
    .map((file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : ""))
    .join(" ");
}

/**
 * Removes a worktree's folder, or puts it back. Everything first moves into a folder beside it,
 * which `mark` names so `undoStoppedRemoval` can finish for a killed worker. If a move fails, it
 * all moves back, except over anything new: that stays, and the older copy is left aside.
 */
export function removeWorktreeContents(
  worktreePath: string,
  mark: string,
  serverPid: number,
  headState?: string,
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
  // A commit made on a detached HEAD since it was saved would go with the worktree. Git's own lock
  // keeps one from landing after the check, and goes with the worktree's metadata.
  let headLock: string | undefined;
  const lockHead = () => {
    if (headState === undefined) return;
    const adminDir = NodePath.dirname(mark);
    const [head, tables] = HEAD_FILES;
    const reftable = fs.existsSync(NodePath.join(adminDir, tables));
    const file = NodePath.join(adminDir, reftable ? tables : head);
    const lock = `${file}.lock`;
    try {
      try {
        // As a link, `undoStoppedRemoval` can tell it from a lock Git holds.
        fs.linkSync(file, lock);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw cause;
        // Not every filesystem has hard links.
        fs.closeSync(fs.openSync(lock, "wx"));
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      throw new Error(`'${worktreePath}' is in use by a Git command`, { cause });
    }
    headLock = lock;
    if (readHeadState(adminDir) !== headState)
      throw new Error(`'${worktreePath}' is on another commit or branch now`);
  };
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  let movingBack = false;
  let leftAside = 0;
  const moveTree = (from: string, to: string, { mode, dev } = fs.lstatSync(from)) => {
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
      const folder = entry.isDirectory() ? fs.lstatSync(source) : undefined;
      // Files cannot be renamed out of a subvolume, but the subvolume itself can be renamed. One
      // without files needs neither, and an empty read-only snapshot would fail `moveWhole`.
      const whole =
        folder !== undefined && isSubvolumeOrMount(fs, folder, dev) && holdsFiles(fs, source);
      // Only a real directory is entered: a link in its place can lead outside the worktree.
      if (existing && (whole || !(folder && existing.isDirectory()))) leftAside++;
      else if (whole && !movingBack) moveWhole(source, target);
      else if (folder && !whole) moveTree(source, target, folder);
      else {
        fs.renameSync(source, target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    if (created) fs.chmodSync(to, mode);
    // `.git` is gone, so no new Git command can start here. The folder itself is still there, so
    // what moves back finds it with the mode it had.
    if (from === worktreePath) lockHead();
    if (leftAside === leftAsideBefore) fs.rmdirSync(from);
  };
  // Deleting what moved as one piece must not stop partway, so whatever would have refused to
  // move refuses here.
  const moveWhole = (from: string, to: string) => {
    refuseMountPoints(fs, from);
    const links: string[] = [];
    const inspect = (directory: string, parentDev?: number) => {
      const folder = fs.lstatSync(directory);
      const dev =
        parentDev === undefined || isSubvolumeOrMount(fs, folder, parentDev)
          ? folder.dev
          : parentDev;
      refuseProtected(fs, directory, dev, folder);
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      for (const entry of entries) {
        const source = NodePath.join(directory, entry.name);
        if (entry.isDirectory()) inspect(source, dev);
        else if (entry.isSymbolicLink())
          links.push(NodePath.join(to, NodePath.relative(from, source)));
        else refuseProtected(fs, source, dev);
      }
    };
    inspect(from);
    stopWithServer();
    // Last, as inspecting a large worktree takes time.
    if (from === worktreePath) lockHead();
    fs.renameSync(from, to);
    for (const link of links) movedLinks.push(link);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const prefix = `${worktreePath}.removing-`;
  const asides: string[] = [];
  try {
    try {
      asides.push(fs.mkdtempSync(prefix));
      // Nothing has moved yet, so a full disk that has no room for the mark needs none.
      fs.writeFileSync(mark, asides[0]!, { flush: true });
      moveTree(worktreePath, asides[0]!);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
      // A full disk has no room for new folders, but renaming what is left as one piece needs none.
      const rest = `${prefix}${process.getBuiltinModule("node:crypto").randomUUID()}`;
      moveWhole(worktreePath, rest);
      asides.push(rest);
    }
  } catch (cause) {
    if (headLock !== undefined) fs.rmSync(headLock, { force: true });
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
  // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
  // Electron 44's rmSync on Windows returns without deleting anything from a tree that holds one.
  for (const link of movedLinks) fs.unlinkSync(link);
  for (const aside of asides) deleteTree(aside);
}

/**
 * Deletes ignored folders that an install or build fills again, or leaves them all as they were.
 * Entries first move into a folder inside theirs, so a file in use on Windows loses nothing and
 * the next cleanup finds a delete that was cut short. On a full disk, what cannot move is deleted
 * where it is, after stricter checks.
 */
export function removeRebuildableFolders(folders: ReadonlyArray<string>) {
  const fs = unpatchedFs();
  const asides: string[] = [];
  const plans: Array<{
    readonly folder: string;
    /** What the next cleanup recognizes a cut-short delete by, so it goes last. */
    readonly aside: string | undefined;
    /** Set when the disk was full: all the folder's names, and those that did not move. */
    readonly full?: { readonly names: ReadonlyArray<string>; readonly rest: ReadonlyArray<string> };
  }> = [];
  const moved: Array<{ readonly from: string; readonly to: string }> = [];
  const links: string[] = [];
  // What marks a folder as deletable stays in place until everything else is gone.
  const tags = new Map<string, number>();
  const isTag = (path: string) => {
    const stat = fs.lstatSync(path);
    if (NodePath.basename(path) !== "CACHEDIR.TAG" || !stat.isFile()) return false;
    tags.set(path, stat.mtimeMs);
    return true;
  };
  const move = (from: string, to: string) => {
    fs.renameSync(from, to);
    moved.push({ from, to });
  };
  const refuseRepository = (directory: string, names: ReadonlySet<string>) => {
    if (names.has(".git") || ["head", "objects", "refs"].every((name) => names.has(name)))
      throw new Error(`'${directory}' is a Git repository`);
  };
  // `dev` is set for what is deleted in place: that must not stop partway, so whatever would
  // refuse to be deleted refuses here.
  const inspect = (
    directory: string,
    dev?: number,
    entries = fs.readdirSync(directory, { withFileTypes: true }),
  ) => {
    refuseRepository(directory, new Set(entries.map((entry) => entry.name.toLowerCase())));
    if (dev !== undefined) {
      refuseProtected(fs, directory, dev);
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
    }
    for (const entry of entries) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(target);
      else if (entry.isDirectory()) inspect(target, dev);
      else if (dev !== undefined) refuseProtected(fs, target, dev);
    }
  };
  try {
    for (const folder of folders) {
      // A folder swapped for a link since it was measured leads somewhere else.
      if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync(folder) !== folder)
        throw new Error(`'${folder}' is not a folder in this worktree`);
      const names = fs.readdirSync(folder);
      let aside: string | undefined;
      let staged = 0;
      try {
        aside = fs.mkdtempSync(NodePath.join(folder, ".removing-"));
        asides.push(aside);
        for (const name of names) {
          const from = NodePath.join(folder, name);
          if (!isTag(from)) move(from, NodePath.join(aside, name));
          staged++;
        }
        plans.push({ folder, aside });
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
        // Sorted, so records of a finished install, such as `.package-lock.json`, go first.
        const rest = names
          .slice(staged)
          .filter((name) => !isTag(NodePath.join(folder, name)))
          .sort();
        // Renaming one entry needs no new folder. The rest stay: in a large folder, renaming them
        // all can run out of space too.
        if (aside === undefined && rest.length > 0) {
          const suffix = process.getBuiltinModule("node:crypto").randomBytes(3).toString("hex");
          const marker = NodePath.join(folder, `.removing-${suffix}`);
          try {
            move(NodePath.join(folder, rest[0]!), marker);
            rest.shift();
            aside = marker;
          } catch (markerCause) {
            // Freeing the disk matters more than marking the folder.
            if ((markerCause as NodeJS.ErrnoException).code !== "ENOSPC") throw markerCause;
          }
        }
        plans.push({ folder, aside, full: { names, rest } });
      }
    }
    // The last look before anything is deleted: a clone made since the folders were measured.
    for (const { folder, aside, full } of plans) {
      if (full === undefined) {
        inspect(aside!);
        continue;
      }
      refuseMountPoints(fs, folder);
      refuseRepository(folder, new Set(full.names.map((name) => name.toLowerCase())));
      fs.accessSync(NodePath.dirname(folder), fs.constants.W_OK | fs.constants.X_OK);
      const deleted = new Set([...full.rest, "CACHEDIR.TAG"]);
      if (aside !== undefined) deleted.add(NodePath.basename(aside));
      inspect(
        folder,
        fs.lstatSync(folder).dev,
        fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => deleted.has(entry.name)),
      );
    }
  } catch (cause) {
    // Something may have written the same name again. That one is newer, so the old one stays aside.
    for (const { from, to } of moved.toReversed())
      if (fs.lstatSync(from, { throwIfNoEntry: false }) === undefined) fs.renameSync(to, from);
    for (const aside of asides) if (fs.readdirSync(aside).length === 0) fs.rmdirSync(aside);
    throw cause;
  }
  // See removeWorktreeContents: moved junctions point nowhere, and rmSync can stop at them.
  for (const link of links) fs.unlinkSync(link);
  for (const { folder, aside, full } of plans) {
    const targets = (full?.rest ?? []).map((name) => NodePath.join(folder, name));
    if (aside !== undefined) targets.push(aside);
    for (const target of targets) deleteTree(target);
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
