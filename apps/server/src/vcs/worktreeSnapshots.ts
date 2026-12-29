// oxlint-disable effecttsgo/node-builtin-import -- part of the isolated worker that deletes worktrees.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const BTRFS_MAGIC = 0x9123683e;
// The root of every Btrfs subvolume, and therefore every snapshot, has this inode number.
const SUBVOLUME_ROOT_INODE = 256;
const RETRIES = 3;

/**
 * A Btrfs subvolume or snapshot inside a worktree has its own device number: its files cannot be
 * renamed out of it (`EXDEV`), but the subvolume itself can be renamed as one. Unlike moving files
 * one by one, that takes any nested mount along and proves nothing about delete permissions, so
 * every moved snapshot is checked before its first file is deleted.
 */
export const worktreeSnapshots = (
  fs: typeof NodeFS,
  refuseMountPoints: (folder: string) => void,
) => {
  const isSnapshot = (folder: string, { dev, ino }: NodeFS.Stats, parentDev: number) =>
    dev !== parentDev &&
    ino === SUBVOLUME_ROOT_INODE &&
    fs.existsSync("/proc/self/mountinfo") &&
    fs.statfsSync(folder).type === BTRFS_MAGIC;

  /** The device to continue with inside `folder`; another filesystem is never entered. */
  const enter = (folder: string, parentDev: number) => {
    const stat = fs.lstatSync(folder);
    if (stat.dev !== parentDev && !isSnapshot(folder, stat, parentDev))
      throw new Error(`'${folder}' is on another filesystem`);
    return stat.dev;
  };

  const assertDeletable = (folder: string, dev: number) => {
    fs.accessSync(folder, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = NodePath.join(folder, entry.name);
      assertDeletable(child, enter(child, dev));
    }
  };

  /** Whether a file is gone already, so the snapshots cannot go back whole. */
  let begun = false;
  let stuck = false;
  const removeFolder = (folder: string, dev: number, retries = RETRIES): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const child = NodePath.join(folder, entry.name);
      if (entry.isDirectory()) removeFolder(child, enter(child, dev));
      else {
        fs.unlinkSync(child);
        begun = true;
      }
    }
    try {
      fs.rmdirSync(folder);
      begun = true;
    } catch (cause) {
      // A process that still had a file open here may have added one.
      if (retries === 0 || (cause as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cause;
      removeFolder(folder, dev, retries - 1);
    }
  };

  /**
   * Deletes `snapshots`, or throws while all are whole. After `beforeFirst` runs and the first
   * file goes, a new mount sets `isStuck` so nothing goes back or deletes into it; other errors
   * leave the rest to the caller's final delete.
   */
  const remove = (snapshots: ReadonlySet<string>, beforeFirst: () => void) => {
    begun = stuck = false;
    const devices = Array.from(snapshots, (folder) => [folder, fs.lstatSync(folder).dev] as const);
    for (const [folder, dev] of devices) {
      refuseMountPoints(folder);
      assertDeletable(folder, dev);
    }
    if (devices.length > 0) beforeFirst();
    try {
      for (const [folder, dev] of devices) removeFolder(folder, dev);
    } catch (cause) {
      if (!begun) throw cause;
      for (const [folder] of devices) {
        try {
          if (fs.existsSync(folder)) refuseMountPoints(folder);
        } catch (mounted) {
          stuck = true;
          throw new Error(
            `${(mounted as Error).message}. The rest was not deleted and is beside it, in '${folder}'`,
            { cause: mounted },
          );
        }
      }
    }
  };

  /** Some snapshot files are deleted and the rest cannot safely go: stop without rollback or further deletion. */
  const isStuck = () => stuck;

  return { isSnapshot, remove, isStuck };
};
