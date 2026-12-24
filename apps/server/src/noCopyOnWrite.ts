// oxlint-disable effecttsgo/node-builtin-import -- the service launcher shares this and runs without an Effect runtime
// The service launcher shares this and runs without an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

const BTRFS_SUPER_MAGIC = 0x9123683e;

export async function onBtrfs(target: string): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Shared with the standalone launcher.
  if (process.platform !== "linux") return false;
  const stats = await NodeFSP.statfs(target).catch(() => undefined);
  return stats?.type === BTRFS_SUPER_MAGIC;
}

const run = (command: string, args: ReadonlyArray<string>) =>
  new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(command, args, (error, stdout) =>
      resolve(error === null ? stdout : undefined),
    );
  });

/**
 * SQLite rewrites pages in place, which fragments copy-on-write files on btrfs. Files created
 * in a No_COW directory inherit the flag, as systemd-journald does for its journals. Node has no
 * ioctl, so this runs chattr. Btrfs refuses reflinks between No_COW and copy-on-write files.
 */
export async function markNoCopyOnWrite(directory: string): Promise<void> {
  if (await onBtrfs(directory)) await run("chattr", ["+C", directory]);
}

/** Btrfs only changes the flag on empty files. */
export async function setNoCopyOnWrite(file: string, enabled: boolean): Promise<void> {
  if (await onBtrfs(file)) await run("chattr", [enabled ? "+C" : "-C", file]);
}

async function hasNoCopyOnWriteFlag(file: string): Promise<boolean | undefined> {
  // lsattr skips symlinks; its first field is the flag string, e.g. "---------------C------".
  const output = await run("lsattr", ["-d", await NodeFSP.realpath(file).catch(() => file)]);
  return output?.trimStart().split(/\s/, 1)[0]?.includes("C");
}

export async function isNoCopyOnWrite(file: string): Promise<boolean> {
  return (await onBtrfs(file)) && ((await hasNoCopyOnWriteFlag(file)) ?? false);
}

/** False off btrfs. Undefined when the flag cannot be read, which must never ask for a rewrite. */
export async function readCopyOnWrite(file: string): Promise<boolean | undefined> {
  if (!(await onBtrfs(file))) return false;
  const flag = await hasNoCopyOnWriteFlag(file);
  return flag === undefined ? undefined : !flag;
}

/** Copies into a new No_COW file. False when the flag or the copy failed; the caller removes the file. */
export async function copyToNoCopyOnWriteFile(
  source: string,
  destination: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { mode } = await NodeFSP.stat(source);
  await NodeFSP.writeFile(destination, "", { flag: "wx", mode: mode & 0o777 });
  await setNoCopyOnWrite(destination, true);
  if (!(await isNoCopyOnWrite(destination))) return false;
  // cp writes into the existing file, which keeps the flag. A reflink would be refused.
  const copied = await new Promise<boolean>((resolve) => {
    NodeChildProcess.execFile("cp", ["--reflink=never", source, destination], { signal }, (error) =>
      resolve(error === null),
    );
  });
  if (!copied) return false;
  // Creation applies the umask.
  await NodeFSP.chmod(destination, mode & 0o777);
  return true;
}
