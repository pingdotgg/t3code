// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const BTRFS_MAGIC = 0x9123683e;
// The root of every Btrfs subvolume, and therefore every snapshot, has this inode number.
const SUBVOLUME_ROOT_INODE = 256;
const SNAPSHOT_DELETE_RETRIES = 3;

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
function refuseProtected(fs: typeof NodeFS, path: string, dev: number) {
  const stat = fs.lstatSync(path);
  if (stat.isSymbolicLink()) return;
  if (stat.dev !== dev) throw new Error(`'${path}' is on another filesystem`);
  fs.chmodSync(path, stat.mode);
}

function isBtrfsSnapshot(
  fs: typeof NodeFS,
  folder: string,
  stat: Pick<NodeFS.Stats, "dev" | "ino">,
  parentDev: number,
) {
  return (
    stat.dev !== parentDev &&
    stat.ino === SUBVOLUME_ROOT_INODE &&
    fs.existsSync("/proc/self/mountinfo") &&
    fs.statfsSync(folder).type === BTRFS_MAGIC
  );
}

function openDirNoFollow(
  fs: typeof NodeFS,
  openPath: string,
  logicalPath: string,
  parentDev: number | undefined,
  expectedIdentity?: { readonly dev: number; readonly ino: number },
) {
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(openPath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isDirectory()) throw new Error(`'${logicalPath}' is not a directory`);
    if (
      expectedIdentity !== undefined &&
      (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino)
    )
      throw new Error(`'${logicalPath}' changed before deletion`);
    if (
      parentDev !== undefined &&
      stat.dev !== parentDev &&
      !isBtrfsSnapshot(fs, openPath, stat, parentDev)
    )
      throw new Error(`'${logicalPath}' is on another filesystem`);
    const pinned = `/proc/self/fd/${fd}`;
    // Traversing via `/proc/self/fd/<fd>` keeps Linux pinned to this directory if a parent swaps to a symlink.
    const dir = fs.existsSync(pinned) ? pinned : logicalPath;
    if (dir === logicalPath && fs.realpathSync(logicalPath) !== logicalPath)
      throw new Error(`'${logicalPath}' is not a folder in this worktree`);
    return { fd, dir, stat };
  } catch (cause) {
    fs.closeSync(fd);
    throw cause;
  }
}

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

/**
 * Removes a worktree's folder, or puts it back. Everything first moves into a folder beside it,
 * which `mark` names so `undoStoppedRemoval` can finish for a killed worker. If a move fails, it
 * all moves back, except over anything new: that stays, and the older copy is left aside.
 */
export function removeWorktreeContents(worktreePath: string, mark: string, serverPid: number) {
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
  // Where each Btrfs subvolume snapshot that moved as one is now, with its `(dev, ino)` identity.
  const movedWhole = new Map<string, { readonly dev: number; readonly ino: number }>();
  let movingBack = false;
  let leftAside = 0;
  let snapshotDeleteBegun = false;
  let snapshotStuck = false;
  const assertSnapshotDeletable = (
    openPath: string,
    logicalPath: string,
    parentDev?: number,
    expectedIdentity?: { readonly dev: number; readonly ino: number },
  ) => {
    const { fd, dir, stat } = openDirNoFollow(
      fs,
      openPath,
      logicalPath,
      parentDev,
      expectedIdentity,
    );
    try {
      refuseMountPoints(fs, dir);
      fs.fchmodSync(fd, stat.mode);
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const childOpen = NodePath.join(dir, entry.name);
        const childLogical = NodePath.join(logicalPath, entry.name);
        if (entry.isDirectory()) assertSnapshotDeletable(childOpen, childLogical, stat.dev);
        else if (!entry.isSymbolicLink()) refuseProtected(fs, childOpen, stat.dev);
      }
    } finally {
      fs.closeSync(fd);
    }
  };
  const removeSnapshotFolder = (
    openPath: string,
    logicalPath: string,
    parentDev: number | undefined,
    removeSelf: () => void,
    expectedIdentity?: { readonly dev: number; readonly ino: number },
    retries = SNAPSHOT_DELETE_RETRIES,
  ): void => {
    const { fd, dir, stat } = openDirNoFollow(
      fs,
      openPath,
      logicalPath,
      parentDev,
      expectedIdentity,
    );
    try {
      refuseMountPoints(fs, dir);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const childOpen = NodePath.join(dir, entry.name);
        const childLogical = NodePath.join(logicalPath, entry.name);
        if (entry.isDirectory()) {
          removeSnapshotFolder(childOpen, childLogical, stat.dev, () => {
            fs.rmdirSync(childOpen);
            snapshotDeleteBegun = true;
          });
        } else {
          fs.unlinkSync(childOpen);
          snapshotDeleteBegun = true;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    try {
      removeSelf();
    } catch (cause) {
      // A process that still had a file open here may have added one.
      if (retries === 0 || (cause as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cause;
      removeSnapshotFolder(
        openPath,
        logicalPath,
        parentDev,
        removeSelf,
        expectedIdentity,
        retries - 1,
      );
    }
  };
  const removeSnapshotRoot = (
    folder: string,
    identity: { readonly dev: number; readonly ino: number },
  ) => {
    const parentPath = NodePath.dirname(folder);
    const { fd, dir } = openDirNoFollow(fs, parentPath, parentPath, undefined);
    try {
      const target = NodePath.join(dir, NodePath.basename(folder));
      const stat = fs.lstatSync(target);
      if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino)
        throw new Error(`'${folder}' changed before deletion`);
      fs.rmdirSync(target);
      snapshotDeleteBegun = true;
    } finally {
      fs.closeSync(fd);
    }
  };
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
      const tracked = movedWhole.get(source);
      // Only a real directory is entered: a link in its place can lead outside the worktree.
      // A snapshot that moved whole cannot be merged into a newer folder of the same name.
      if (existing && (tracked !== undefined || !(entry.isDirectory() && existing.isDirectory())))
        leftAside++;
      else if (tracked !== undefined || (folder && isBtrfsSnapshot(fs, source, folder, dev))) {
        if (tracked === undefined) refuseMountPoints(fs, source);
        fs.renameSync(source, target);
        movedWhole.set(target, tracked ?? { dev: folder!.dev, ino: folder!.ino });
      } else if (folder?.isDirectory()) moveTree(source, target, folder);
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
    refuseMountPoints(fs, worktreePath);
    const { dev } = fs.lstatSync(worktreePath);
    const inspect = (directory: string) => {
      refuseProtected(fs, directory, dev);
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      for (const entry of entries) {
        const source = NodePath.join(directory, entry.name);
        if (entry.isDirectory()) inspect(source);
        else if (entry.isSymbolicLink())
          movedLinks.push(NodePath.join(to, NodePath.relative(worktreePath, source)));
        else refuseProtected(fs, source, dev);
      }
    };
    inspect(worktreePath);
    stopWithServer();
    fs.renameSync(worktreePath, to);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const prefix = `${worktreePath}.removing-`;
  const asides: string[] = [];
  let unmarked = false;
  try {
    try {
      asides.push(fs.mkdtempSync(prefix));
      // Nothing has moved yet, so a full disk that has no room for the mark needs none.
      fs.writeFileSync(mark, asides[0]!, { flush: true });
      moveTree(worktreePath, asides[0]!);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
      // A snapshot already moved out cannot join what is left, so everything goes back.
      if (movedWhole.size > 0) throw cause;
      const rest = `${prefix}${process.getBuiltinModule("node:crypto").randomUUID()}`;
      moveWhole(rest);
      asides.push(rest);
    }
    // Delete moved snapshots first, while everything else can still roll back whole.
    if (movedWhole.size > 0) {
      const snapshotFolders = [...movedWhole.entries()];
      for (const [folder, identity] of snapshotFolders)
        assertSnapshotDeletable(folder, folder, undefined, identity);
      // A partly deleted snapshot must not come back, so stop undo from here on.
      fs.rmSync(mark, { force: true });
      unmarked = true;
      try {
        for (const [folder, identity] of snapshotFolders) {
          removeSnapshotFolder(
            folder,
            folder,
            undefined,
            () => removeSnapshotRoot(folder, identity),
            identity,
          );
        }
      } catch (cause) {
        if (!snapshotDeleteBegun) throw cause;
        snapshotStuck = true;
        for (const [folder] of snapshotFolders) {
          try {
            if (fs.existsSync(folder)) refuseMountPoints(fs, folder);
          } catch (mounted) {
            throw new Error(
              `${(mounted as Error).message}. The rest was not deleted and is beside it, in '${folder}'`,
              { cause: mounted },
            );
          }
        }
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new Error(
          `${detail}. The rest was not deleted and is beside it, in '${asides[0]!}'`,
          { cause },
        );
      }
    }
  } catch (cause) {
    if (snapshotStuck) throw cause;
    const aside = asides[0];
    if (aside === undefined) throw cause;
    movingBack = true;
    // Nothing was deleted after all, so a stopped rollback can still be finished by `undoStoppedRemoval`.
    if (unmarked) {
      try {
        fs.writeFileSync(mark, aside, { flush: true });
      } catch {
        // A full disk takes no note, and the files still go back.
      }
    }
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
