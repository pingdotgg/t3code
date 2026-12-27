// oxlint-disable effecttsgo/node-builtin-import -- Inspect directory entries without following links and compare bigint inode identities.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  APP_STORAGE_PATH,
  HostStorageError,
  type HostStorageAnalysis,
  type HostStorageEntry,
  type HostStorageManageInput,
} from "@t3tools/contracts/resourceTelemetry";
import { isMacTccProtectedPath } from "@t3tools/shared/macFullDiskAccess";
import { isNetworkPath } from "@t3tools/shared/path";

export interface Volume {
  readonly mount: string;
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly fullDiskAccess?: boolean;
  readonly privatePaths: readonly string[];
  readonly protectedRoots: readonly string[];
  readonly mounts: readonly string[];
}

const MAX_ENTRIES = 4096;
const MAX_RESULTS = 200;

export function within(parent: string, child: string) {
  const relative = NodePath.relative(parent, child);
  return (
    !relative ||
    (relative !== ".." &&
      !relative.startsWith(".." + NodePath.sep) &&
      !NodePath.isAbsolute(relative))
  );
}

function refuse(message: string): never {
  throw new HostStorageError({ message });
}

function revision(info: NodeFS.BigIntStats) {
  return [info.dev, info.ino, info.ctimeNs, info.size].join("-");
}

export async function metadata(file: string) {
  return NodeFSP.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

function insideVolume(volume: Volume, file: string) {
  return (
    NodePath.isAbsolute(file) &&
    !isNetworkPath(file) &&
    !file.includes("\0") &&
    within(volume.mount, file) &&
    !volume.privatePaths.some((root) => within(root, file)) &&
    !volume.mounts.some(
      (mount) => mount !== volume.mount && within(volume.mount, mount) && within(mount, file),
    )
  );
}

export async function directory(volume: Volume, value: string) {
  if (!insideVolume(volume, value) || NodePath.resolve(value) !== value)
    refuse("Choose a folder on the selected disk.");
  const root = await NodeFSP.realpath(value);
  if (root !== value || !(await NodeFSP.stat(root)).isDirectory())
    refuse("Choose a real folder on the selected disk.");
  return root;
}

export function editable(volume: Volume, file: string) {
  const systemDrive = NodePath.parse(volume.home).root === volume.mount;
  return (
    insideVolume(volume, file) &&
    file !== volume.mount &&
    (!systemDrive || within(volume.home, file)) &&
    !within(file, volume.home) &&
    !file
      .split(NodePath.sep)
      .some((name) => /^(?:\.git|\.Trash(?:-\d+)?|\$recycle\.bin)$/i.test(name)) &&
    !volume.protectedRoots.some((root) => within(file, root)) &&
    !volume.privatePaths.some((root) => within(file, root)) &&
    !volume.mounts.some((mount) => within(file, mount))
  );
}

export async function canChange(volume: Volume, file: string, info: NodeFS.BigIntStats) {
  if (!editable(volume, file) || info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
    return false;
  if ((await NodeFSP.realpath(file)) !== file) return false;
  return !info.isDirectory() || !(await metadata(NodePath.join(file, ".git")));
}

// A native recursive size query crosses mount boundaries. Walk in process at those
// boundaries and on Windows, where fast-folder-size requires an extra executable.
async function walk(volume: Volume, dir: string, signal: AbortSignal) {
  const key = (file: string) => (volume.platform === "win32" ? file.toLowerCase() : file);
  const excluded = new Set([...volume.mounts, ...volume.privatePaths].map(key));
  const skipTcc =
    volume.platform === "darwin" &&
    volume.fullDiskAccess === false &&
    !isMacTccProtectedPath(dir, volume.home);
  const pending = [dir];
  let bytes = 0;
  let partial = false;
  let remaining = 100_000;
  while (pending.length) {
    const current = pending.pop()!;
    for await (const entry of await NodeFSP.opendir(current)) {
      signal.throwIfAborted();
      if (--remaining < 0) return { bytes, partial: true };
      const file = NodePath.join(current, entry.name);
      if (entry.isSymbolicLink() || excluded.has(key(file))) continue;
      if (skipTcc && file !== dir && isMacTccProtectedPath(file, volume.home)) {
        partial = true;
        continue;
      }
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile()) bytes += Number((await metadata(file))?.size ?? 0n);
    }
  }
  return { bytes, partial };
}

export async function folderSize(volume: Volume, dir: string, signal: AbortSignal) {
  if (
    volume.platform === "win32" ||
    (volume.platform === "darwin" && volume.fullDiskAccess === false) ||
    volume.mounts.some((mount) => within(dir, mount)) ||
    volume.privatePaths.some((root) => within(dir, root))
  ) {
    return walk(volume, dir, signal);
  }
  // fast-folder-size ships CommonJS with an ESM default declaration.
  const { default: library } = await import("fast-folder-size");
  const measure = typeof library === "function" ? library : library.default;
  return new Promise<{ bytes: number; partial: boolean }>((resolve) => {
    measure(dir, { signal }, (error, size) => {
      if (error || size === undefined || !Number.isSafeInteger(size) || size < 0) {
        resolve({ bytes: 0, partial: true });
      } else resolve({ bytes: size, partial: false });
    });
  });
}

// The disk browser must never list private files or offer edits inside the app directory.
export async function analyzeStoragePath(
  volume: Volume,
  value: string,
  config: { baseDir: string; stateDir: string; worktreesDir: string; secretsDir: string },
  signal: AbortSignal,
): Promise<HostStorageAnalysis> {
  if (value === APP_STORAGE_PATH) {
    const { baseDir, stateDir, worktreesDir, secretsDir } = config;
    const base = await analyzeDirectory(
      { ...volume, privatePaths: [stateDir, worktreesDir] },
      baseDir,
      signal,
    );
    const state = await analyzeDirectory(
      { ...volume, privatePaths: [secretsDir] },
      stateDir,
      signal,
    );
    const totalBytes = base.totalBytes + state.totalBytes;
    const database = state.entries.reduce(
      (sum, entry) =>
        /^state(?:v2)?\.sqlite(?:-wal|-shm)?$/.test(entry.name) ? sum + entry.bytes : sum,
      0,
    );
    const attachments = state.entries.find((item) => item.name === "attachments")?.bytes ?? 0;
    const logs = state.entries.find((item) => item.name === "logs")?.bytes ?? 0;
    const caches = base.entries.find((item) => item.name === "caches")?.bytes ?? 0;
    return {
      mount: volume.mount,
      path: baseDir,
      parent: null,
      entries: [],
      totalBytes,
      partial: base.partial || state.partial,
      appData: {
        database,
        attachments,
        logs,
        caches,
        other: totalBytes - database - attachments - logs - caches,
      },
    };
  }
  if (value !== config.worktreesDir && within(config.worktreesDir, value)) {
    const root = await directory(
      { ...volume, privatePaths: [config.stateDir, config.secretsDir] },
      value,
    );
    if (!(await metadata(NodePath.join(root, ".git")))?.isFile()) refuse("Choose a Git worktree.");
    const size = await folderSize(
      volume,
      root,
      AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
    );
    return {
      mount: volume.mount,
      path: root,
      parent: null,
      entries: [],
      totalBytes: size.bytes,
      partial: size.partial,
    };
  }
  return analyzeDirectory(volume, value, signal);
}

export async function analyzeDirectory(
  volume: Volume,
  value: string,
  signal: AbortSignal,
): Promise<HostStorageAnalysis> {
  const root = await directory(volume, value);
  const skipTcc =
    volume.platform === "darwin" &&
    volume.fullDiskAccess === false &&
    !isMacTccProtectedPath(root, volume.home);
  const entries: HostStorageEntry[] = [];
  let partial = false;
  let scanned = 0;
  const folders: number[] = [];
  for await (const item of await NodeFSP.opendir(root)) {
    signal.throwIfAborted();
    if (++scanned > MAX_ENTRIES) {
      partial = true;
      break;
    }
    const file = NodePath.join(root, item.name);
    if (item.isSymbolicLink() || !item.name.trim() || !insideVolume(volume, file)) continue;
    if (skipTcc && isMacTccProtectedPath(file, volume.home)) {
      partial = true;
      continue;
    }
    const info = await metadata(file).catch(() => null);
    if (!info || (!info.isFile() && !info.isDirectory())) {
      partial = true;
      continue;
    }
    const change = await canChange(volume, file, info).catch(() => false);
    if (info.isDirectory()) folders.push(entries.length);
    entries.push({
      name: item.name,
      path: file,
      directory: info.isDirectory(),
      bytes: info.isFile() ? Number(info.size) : 0,
      revision: change ? revision(info) : null,
    });
  }
  const deadline = AbortSignal.timeout(120_000);
  let next = 0;
  async function measureNext() {
    while (next < folders.length && !deadline.aborted) {
      signal.throwIfAborted();
      const index = folders[next++]!;
      const entry = entries[index]!;
      const size = await folderSize(
        volume,
        entry.path,
        AbortSignal.any([signal, deadline, AbortSignal.timeout(45_000)]),
      ).catch(() => null);
      if (!size || size.partial) partial = true;
      if (size) entries[index] = { ...entry, bytes: size.bytes };
    }
  }
  await Promise.all([measureNext(), measureNext()]);
  signal.throwIfAborted();
  entries.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  return {
    mount: volume.mount,
    path: root,
    parent: root === volume.mount ? null : NodePath.dirname(root),
    totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    partial: partial || deadline.aborted || entries.length > MAX_RESULTS,
    entries: entries.slice(0, MAX_RESULTS),
  };
}

export async function planStorageChange(volume: Volume, input: HostStorageManageInput) {
  const file = input.path;
  if (!editable(volume, file) || NodePath.resolve(file) !== file) refuse("This item is protected.");
  const info = await metadata(file);
  if (!info || revision(info) !== input.revision || !(await canChange(volume, file, info))) {
    refuse("This item has changed or is protected. Scan the folder again.");
  }
  if (input.action === "trash") {
    return { file, directory: info.isDirectory(), target: null };
  }
  const dest = input.destination;
  if (!dest) refuse("Choose a destination.");
  if (
    input.action === "rename" &&
    (!dest.trim() ||
      dest === "." ||
      dest === ".." ||
      /[/\\]|\p{Cc}/u.test(dest) ||
      NodePath.basename(dest) !== dest ||
      (volume.platform === "win32" &&
        (/[<>:"|?*]|[. ]$/.test(dest) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(dest))))
  ) {
    refuse("Enter a single file or folder name.");
  }
  const target =
    input.action === "rename"
      ? NodePath.join(NodePath.dirname(file), dest)
      : NodePath.join(await directory(volume, dest), NodePath.basename(file));
  if (!editable(volume, target) || within(file, target))
    refuse("Choose another destination on this disk.");
  if (await metadata(target)) refuse("An item with that name already exists.");
  return { file, directory: info.isDirectory(), target };
}
