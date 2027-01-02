// oxlint-disable effecttsgo/node-builtin-import -- the launcher must survive unloadable server versions, so it uses Node built-ins without Effect
// oxlint-disable effecttsgo/global-timers -- the launcher has no Effect runtime; its kill grace, lock retries and polls are plain timers
// The launcher must survive unloadable server versions; use Node built-ins without Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { acquireServiceSelectionLock } from "./cloud/serviceSelectionLock.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./cloud/userManagerOom.ts";
import { windowsPowerShellPath, windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { fileSystemBlockSize } from "./fileSystemBlockSize.ts";
import { isNoCopyOnWrite, markNoCopyOnWrite, onBtrfs, setNoCopyOnWrite } from "./noCopyOnWrite.ts";

import type {
  PendingServiceUpdate,
  ServiceLauncherChildMessage,
  ServiceLauncherContext,
  ServiceLauncherParentMessage,
  ServiceState,
  ServiceUpdateRecord,
} from "./cloud/serviceProtocol.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherChildMessage,
  isExactServiceVersion,
  parseLegacyServiceState,
  decodeServiceUnit,
  disabledServiceTask,
  encodeServiceTask,
  parseServiceState,
  LIST_SCHEDULED_TASKS_SCRIPT,
  schtasksArgsForRegisteredName,
  schtasksMayNeedRegisteredName,
  serviceTaskIsDisabled,
  serviceUnitBaseDirOf,
  serviceUnitLogPathOf,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_LOCK_FILE,
  SERVICE_SERVING_LOCK_FILE,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
  SERVICE_UNIT_ENV,
  systemdUnitDirectoryOf,
} from "./cloud/serviceProtocol.ts";
import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";

const HANDOFF_DELAY_MS = 2_000;
// The client stops listening after 30s. Leave time to persist the selection and send acceptance.
const UPDATE_REPLY_TIMEOUT_MS = 30_000;
const UPDATE_SELECTION_BUDGET_MS = UPDATE_REPLY_TIMEOUT_MS - 5_000;
/**
 * Restarts whenever the trial reports it is still migrating: migrations scale with the database,
 * and a missed window rolls back the database, so the next attempt would pay the same cost.
 */
const PREPARED_TIMEOUT_MS = 30 * 60_000;
const TERMINATE_GRACE_MS = 5_000;
// Keep SQLite startup and journaling from turning a full filesystem into a restart loop.
const MIN_SERVICE_START_FREE_BYTES = 64 * 1024 ** 2;
const DISK_SPACE_RETRY_MS = 30_000;
// A CLI command that has the database open finishes within the busy timeout servers use.
const DATABASE_LOCK_WAIT_MS = 5_000;
// A replacement started by a handoff waits up to two minutes for the stopping launcher.
const LOCK_RETRY_MS = 500;
const LOCK_ATTEMPTS = 240;
// Match contracts' SERVER_EXIT_CODE_STATE_DIR_OWNED without depending on Effect.
const STATE_DIR_OWNED_EXIT_CODE = 78;
const STATE_DIR_OWNER_POLL_MS = 30_000;

type TerminalStatus = "committed" | "rolled-back" | "failed";
type ChildRole = "active" | "trial";

interface ManagedChild {
  readonly version: string;
  role: ChildRole;
  readonly process: NodeChildProcess.ChildProcess;
}

const runtimePaths = (baseDir: string, version: string) => {
  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const executableName = process.platform === "win32" ? "t3.exe" : "t3";
  return {
    versionDir,
    entryPath: NodePath.join(versionDir, executableName),
    sentinelPath: NodePath.join(versionDir, ".install-complete"),
  };
};

const runtimeSpawnArguments = (paths: ReturnType<typeof runtimePaths>) => ({
  command: paths.entryPath,
  args: ["serve"],
});

function isRegularFile(fd: number): boolean {
  try {
    return NodeFS.fstatSync(fd).isFile();
  } catch {
    return false;
  }
}

const MAX_PENDING_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Node writes to a regular file synchronously, so a server whose output is the log file freezes
 * while the filesystem stalls one append. It gets a pipe instead, drained here without backpressure;
 * output beyond the cap is dropped while a write is stuck.
 */
function appendOutput(source: NodeJS.ReadableStream, fd: number): void {
  let pending: Array<Buffer> = [];
  let pendingBytes = 0;
  let writing = false;
  const flush = (): void => {
    writing = pending.length > 0;
    if (!writing) return;
    const chunk = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    // Best effort, like the launcher's own diagnostics: a failed append drops that output.
    NodeFS.write(fd, chunk, flush);
  };
  source.on("data", (chunk: Buffer) => {
    if (pendingBytes + chunk.length > MAX_PENDING_OUTPUT_BYTES) return;
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (!writing) flush();
  });
}

/**
 * The unit or launch agent that `t3 service install` wrote. Its program names
 * the runtime that ran the install, and a remote update never replaces it, so
 * after a commit the launcher points it at the committed runtime. Otherwise the
 * next start lands on a runtime that nothing in the service state records.
 */
export interface ServiceUnit {
  readonly path: string;
  /** systemd and Task Scheduler keep a loaded copy; launchd re-reads the plist at bootstrap. */
  readonly reload: () => Promise<void>;
}

const runWindowsTool = (command: string, args: ReadonlyArray<string>) =>
  NodeUtil.promisify(NodeChildProcess.execFile)(command, args, {
    windowsHide: true,
    timeout: 30_000,
  });

async function runSchtasks(...args: ReadonlyArray<string>): Promise<{ readonly stdout: string }> {
  const schtasks = windowsSystem32Path(process.env, "schtasks.exe");
  try {
    return await runWindowsTool(schtasks, args);
  } catch (cause) {
    if (!schtasksMayNeedRegisteredName(args)) throw cause;
    const listed = await runWindowsTool(windowsPowerShellPath(process.env), [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      LIST_SCHEDULED_TASKS_SCRIPT,
    ]).catch(() => undefined);
    const registeredArgs = schtasksArgsForRegisteredName(args, listed?.stdout ?? "");
    if (registeredArgs === undefined) throw cause;
    return await runWindowsTool(schtasks, registeredArgs);
  }
}

/**
 * Registering replaces the task, so one the CLI disabled to keep the service stopped is
 * registered disabled. The caller holds the unit lease, as the CLI does to disable it.
 */
export async function registerServiceTask(
  unitPath: string,
  taskName: string,
  schtasks: (...args: ReadonlyArray<string>) => Promise<{ readonly stdout: string }> = runSchtasks,
): Promise<void> {
  const registered = await schtasks("/Query", "/TN", taskName, "/XML");
  const unit = decodeServiceUnit(await NodeFSP.readFile(unitPath));
  const task = serviceTaskIsDisabled(registered.stdout) ? disabledServiceTask(unit) : unit;
  // Always a copy: an older launcher may have saved the unit as UTF-8, which schtasks misreads.
  const taskPath = `${unitPath}.${process.pid}.register`;
  try {
    await NodeFSP.writeFile(taskPath, encodeServiceTask(task));
    await schtasks("/Create", "/XML", taskPath, "/TN", taskName, "/F");
  } finally {
    await NodeFSP.rm(taskPath, { force: true });
  }
}

// The manager's environment can differ from the one it gives services (environment.d).
async function readSystemdUnitDirectory(): Promise<string | undefined> {
  try {
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
      "busctl",
      [
        "--user",
        "--json=short",
        "get-property",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "UnitPath",
      ],
      { timeout: 5_000 },
    );
    const { data } = JSON.parse(stdout) as { readonly data?: unknown };
    return Array.isArray(data) && data.every((entry) => typeof entry === "string")
      ? systemdUnitDirectoryOf(data)
      : undefined;
  } catch {
    return undefined;
  }
}

async function serviceUnitFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ServiceUnit | undefined> {
  const unitName = env[SERVICE_UNIT_ENV]?.trim();
  if (!unitName) return undefined;
  if (unitName.endsWith(".xml")) {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (!localAppData) return undefined;
    const path = NodePath.win32.join(localAppData, "t3code", unitName);
    const taskName = serviceTaskName(env.USERDOMAIN ?? "", env.USERNAME ?? "");
    return { path, reload: () => registerServiceTask(path, taskName) };
  }
  const home = env.HOME?.trim();
  if (!home) return undefined;
  if (unitName.endsWith(".plist")) {
    return {
      path: NodePath.join(home, "Library", "LaunchAgents", unitName),
      reload: () => Promise.resolve(),
    };
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const unitDir =
    (await readSystemdUnitDirectory()) ??
    NodePath.join(
      xdgConfigHome && NodePath.isAbsolute(xdgConfigHome)
        ? xdgConfigHome
        : NodePath.join(home, ".config"),
      "systemd",
      "user",
    );
  return {
    path: NodePath.join(unitDir, unitName),
    reload: async () => {
      await new Promise<void>((resolve, reject) => {
        NodeChildProcess.spawn("systemctl", ["--user", "daemon-reload"], {
          stdio: "ignore",
          timeout: 30_000,
        })
          .once("error", reject)
          .once("exit", (code, signal) =>
            code === 0
              ? resolve()
              : reject(new Error(`systemctl --user daemon-reload exited with ${code ?? signal}`)),
          );
      });
      await new Promise<void>((resolve) => {
        NodeChildProcess.spawn("/bin/sh", ["-c", RESTORE_OOMD_WATCH_SCRIPT], {
          stdio: "ignore",
          timeout: 30_000,
        })
          .once("error", () => resolve())
          .once("exit", () => resolve());
      });
    },
  };
}

// systemd's ExecStart value, or the plist string or task argument before __service-launcher.
// Only the version segment changes, so quoted or escaped paths stay as rendered.
// The launch agent's PATH names a versions directory without the executable; leave it.
const SERVICE_UNIT_PROGRAMS = [
  /^(ExecStart=.*?[\\/]runtime[\\/]versions[\\/])([^\\/\s"]+)([\\/]t3)(?=["\s])/m,
  /(<string>[^<]*?[\\/]runtime[\\/]versions[\\/])([^\\/<]+)([\\/]t3<\/string>\s*<string>__service-launcher<\/string>)/,
  /(<Arguments>--headless "[^"<]*?[\\/]runtime[\\/]versions[\\/])([^\\/"<]+)([\\/]t3\.exe" "__service-launcher")/,
] as const;
const SERVICE_UNIT_LAUNCHER_COPY =
  /[\\/]runtime[\\/]launcher[\\/]t3<\/string>\s*<string>__service-launcher<\/string>/;

/**
 * The unit contents with their program pointed at `version`'s runtime. A unit
 * already at that version or a newer one is returned unchanged: `t3 update`
 * may have repointed it to a later version while this commit was in flight.
 */
function repointServiceUnit(contents: string, version: string): string {
  for (const program of SERVICE_UNIT_PROGRAMS) {
    const match = program.exec(contents);
    if (match === null) continue;
    const [, prefix = "", current = "", suffix = ""] = match;
    if (isExactServiceVersion(current) && compareExactServiceVersions(current, version) >= 0) {
      return contents;
    }
    return contents.replace(program, () => `${prefix}${version}${suffix}`);
  }
  return contents;
}

/**
 * A launch agent's contents with its program on the fixed launcher copy, or `undefined` for
 * any other unit. TCC keys the agent's privacy grants to that path, so a versioned program
 * moves there once instead of changing with every update.
 */
function launcherCopyServiceUnit(contents: string, version: string): string | undefined {
  const program = SERVICE_UNIT_PROGRAMS[1];
  const match = program.exec(contents);
  if (match === null) return SERVICE_UNIT_LAUNCHER_COPY.test(contents) ? contents : undefined;
  const [, prefix = "", current = "", suffix = ""] = match;
  if (isExactServiceVersion(current) && compareExactServiceVersions(current, version) > 0) {
    return undefined;
  }
  return contents.replace(
    program,
    () => `${prefix.replace(/versions[\\/]$/, "launcher")}${suffix}`,
  );
}

export const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const SERVICE_LOG_CHECK_INTERVAL_MS = 10 * 60_000;

/**
 * The service manager holds the log open for appending, so it is copied aside and emptied in
 * place rather than renamed. The copy is best effort: on a full disk the truncate frees space.
 */
export async function boundServiceLog(logPath: string): Promise<void> {
  const size = await NodeFSP.stat(logPath).then(
    (stats) => stats.size,
    () => 0,
  );
  if (size <= SERVICE_LOG_MAX_BYTES) return;
  const archivePath = `${logPath}.1`;
  const pendingArchivePath = `${archivePath}.tmp`;
  await NodeFSP.copyFile(logPath, pendingArchivePath)
    .then(() => NodeFSP.rename(pendingArchivePath, archivePath))
    .catch(() => NodeFSP.rm(pendingArchivePath, { force: true }).catch(() => undefined));
  await NodeFSP.truncate(logPath, 0).catch(() => undefined);
}

async function serviceLogPath(
  options: LauncherOptions,
  serviceUnit: ServiceUnit | undefined,
): Promise<string | undefined> {
  if (options.logFile !== undefined) return options.logFile;
  if (serviceUnit === undefined) return undefined;
  const contents = await NodeFSP.readFile(serviceUnit.path)
    .then(decodeServiceUnit)
    .catch(() => undefined);
  return contents === undefined ? undefined : serviceUnitLogPathOf(contents);
}

const DB_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER = ".restore-pending";
// Another server used the database after this backup.
const OWNER_MARKER = ".used-by-owner";

const databaseBackupDir = (baseDir: string, updateId: string) =>
  NodePath.join(baseDir, "runtime", "db-backup", updateId);

const databaseBackupFile = (backupDir: string, suffix: (typeof DB_FILE_SUFFIXES)[number]) =>
  NodePath.join(backupDir, suffix === "" ? "database" : `database${suffix}`);

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

const MANAGED_SERVICE_ENV_NAMES = new Set([
  "PATH",
  "T3CODE_HOME",
  "T3_BOOT_SERVICE_UNIT",
  SERVICE_LAUNCHER_CONTEXT_ENV,
]);

export async function readServiceEnvironment(
  baseDir: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const environment = { ...inherited };
  let contents: string;
  try {
    contents = await NodeFSP.readFile(NodePath.join(baseDir, SERVICE_ENV_FILE), "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return environment;
    throw cause;
  }
  // Windows PowerShell 5.1 saves UTF-8 with a byte order mark; the CLI's TextDecoder drops it too.
  if (contents.startsWith("\uFEFF")) contents = contents.slice(1);
  for (const [name, value] of Object.entries(NodeUtil.parseEnv(contents))) {
    if (
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
      !MANAGED_SERVICE_ENV_NAMES.has(name.toUpperCase())
    ) {
      environment[name] = value;
    }
  }
  return environment;
}

// Opened read-write: Windows refuses to flush a handle without write access.
async function syncFile(filePath: string): Promise<void> {
  const handle = await NodeFSP.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Fsync makes renames durable; Windows returns EPERM and NTFS journals them itself.
async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

// `cp` reports a full disk only in its message.
function cpFailure(
  args: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<{ readonly code?: "ENOSPC" } | undefined> {
  const env = { ...process.env, LC_ALL: "C" };
  return new Promise((resolve) => {
    NodeChildProcess.execFile("cp", args, { signal, env }, (error, _stdout, stderr) => {
      if (error === null) resolve(undefined);
      else resolve(/No space left|quota exceeded/i.test(stderr) ? { code: "ENOSPC" } : {});
    });
  });
}

const runCp = async (args: ReadonlyArray<string>, signal?: AbortSignal) =>
  (await cpFailure(args, signal)) === undefined;

// macOS fs.copyFile clone flags fall back to full copies.
async function copyDatabaseFile(
  source: string,
  destination: string,
  signal?: AbortSignal,
  fallback: (source: string, destination: string, signal?: AbortSignal) => Promise<void> = (
    source,
    destination,
  ) => NodeFSP.copyFile(source, destination),
): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  // cp -c replaces files and breaks hard links; copy into hard-linked destinations instead.
  const hardLinked =
    platform === "darwin" &&
    ((await NodeFSP.stat(destination).catch(() => undefined))?.nlink ?? 1) > 1;
  const args =
    platform === "darwin" && !hardLinked
      ? ["-c", source, destination]
      : platform === "linux"
        ? ["--reflink=auto", source, destination]
        : undefined;
  if (args !== undefined && (await runCp(args, signal))) return;
  signal?.throwIfAborted();
  await fallback(source, destination, signal);
}

const GIB = 1024 ** 3;
const COPY_CHUNK_BYTES = 4 * 1024 ** 2;
// Cloned backups still need headroom for trial writes and migrations to diverge.
const CLONED_BACKUP_MIN_HEADROOM_BYTES = GIB;
const CLONED_BACKUP_HEADROOM_FRACTION = 0.1;
// A btrfs reflink was measured to add about 110 bytes of metadata per extent of the source file.
const REFLINK_METADATA_BYTES_PER_EXTENT = 144;
// The smallest btrfs block, so a file never has more extents than this many bytes each.
const MIN_EXTENT_BYTES = 4096;
// While the online backup holds its snapshot, the live WAL and its copy can each reach the server's 128 MiB gate.
const ONLINE_BACKUP_WAL_HEADROOM_BYTES = 2 * 128 * 1024 ** 2;

async function statDatabaseFiles(dbPath: string): Promise<ReadonlyArray<NodeFS.Stats>> {
  const stats: Array<NodeFS.Stats> = [];
  // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
  const resolved = await NodeFSP.realpath(dbPath);
  for (const suffix of DB_FILE_SUFFIXES) {
    const stat = await NodeFSP.stat(`${resolved}${suffix}`).catch((cause: unknown) => {
      if (suffix !== "" && (cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw cause;
    });
    if (stat !== undefined) stats.push(stat);
  }
  return stats;
}

// cp -c silently copies across volumes; require one device matching the APFS system volume's filesystem type.
async function backupCanClone(dbPath: string, backupRoot: string): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  if (platform === "darwin") {
    const [backupDirectory, backupFs, systemFs] = await Promise.all([
      NodeFSP.stat(backupRoot),
      NodeFSP.statfs(backupRoot),
      NodeFSP.statfs("/"),
    ]);
    if (backupFs.type !== systemFs.type) return false;
    return (await statDatabaseFiles(dbPath)).every(
      (source) => source.dev === backupDirectory.dev && source.nlink === 1,
    );
  }
  if (platform !== "linux") return false;
  // Reflinking the database itself takes as long as the backup on fragmented files, so reflink
  // small files from its directory instead; btrfs refuses reflinks across differing No_COW flags.
  const resolved = await NodeFSP.realpath(dbPath);
  const noCopyOnWrite = new Set<boolean>();
  for (const suffix of DB_FILE_SUFFIXES) {
    const source = `${resolved}${suffix}`;
    if (suffix !== "" && !(await pathExists(source))) continue;
    noCopyOnWrite.add(await isNoCopyOnWrite(source));
  }
  const probeName = `.clone-probe-${NodeCrypto.randomUUID()}`;
  const probes: Array<string> = [];
  try {
    for (const enabled of noCopyOnWrite) {
      const source = NodePath.join(NodePath.dirname(resolved), `${probeName}-${enabled}`);
      const destination = NodePath.join(backupRoot, `${probeName}-${enabled}`);
      probes.push(source, destination);
      await NodeFSP.writeFile(source, "", { flag: "wx", mode: 0o600 });
      await setNoCopyOnWrite(source, enabled);
      // Larger than a block, so btrfs cannot store it inline.
      await NodeFSP.writeFile(source, NodeCrypto.randomBytes(64 * 1024));
      if (!(await runCp(["--reflink=always", source, destination]))) return false;
    }
    return true;
  } finally {
    for (const probe of probes) await NodeFSP.rm(probe, { force: true }).catch(() => undefined);
  }
}

// Btrfs reports free data space through statfs, but a reflink copies one extent reference per
// extent into metadata, which fills up first once every chunk is allocated. Read it from sysfs.
async function readBtrfsMetadataFreeBytes(directory: string): Promise<number | undefined> {
  if (!(await onBtrfs(directory))) return undefined;
  const target = await NodeFSP.realpath(directory);
  let source: string | undefined;
  let mountPointLength = -1;
  for (const line of (await NodeFSP.readFile("/proc/self/mountinfo", "utf8")).split("\n")) {
    const [fields, tail] = line.split(" - ");
    const [fsType, device] = tail?.split(" ") ?? [];
    const mountPoint = fields
      ?.split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      );
    if (fsType !== "btrfs" || device === undefined || mountPoint === undefined) continue;
    const inside =
      target === mountPoint ||
      target.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`);
    // Later entries mount over earlier ones at the same point.
    if (inside && mountPoint.length >= mountPointLength) {
      source = device;
      mountPointLength = mountPoint.length;
    }
  }
  if (source === undefined) return undefined;
  const deviceName = NodePath.basename(await NodeFSP.realpath(source));
  const sysfs = "/sys/fs/btrfs";
  const readNumber = async (...segments: ReadonlyArray<string>) =>
    Number((await NodeFSP.readFile(NodePath.join(sysfs, ...segments), "utf8")).trim());
  for (const fsid of await NodeFSP.readdir(sysfs)) {
    if (!(await pathExists(NodePath.join(sysfs, fsid, "devices", deviceName)))) continue;
    let unallocated = 0;
    for (const device of await NodeFSP.readdir(NodePath.join(sysfs, fsid, "devices"))) {
      unallocated += (await readNumber(fsid, "devices", device, "size")) * 512;
    }
    for (const kind of ["data", "metadata", "system"]) {
      unallocated -= await readNumber(fsid, "allocation", kind, "disk_total");
    }
    const metadata = (name: string) => readNumber(fsid, "allocation", "metadata", name);
    const [total, diskTotal, used, reserved, pinned, mayUse] = await Promise.all([
      metadata("total_bytes"),
      metadata("disk_total"),
      metadata("bytes_used"),
      metadata("bytes_reserved"),
      metadata("bytes_pinned"),
      metadata("bytes_may_use"),
    ]);
    if (![total, diskTotal, used, reserved, pinned, mayUse, unallocated].every(Number.isFinite))
      return undefined;
    // Unallocated space can become new metadata chunks, at the metadata profile's ratio.
    const growable = diskTotal > 0 ? (Math.max(0, unallocated) * total) / diskTotal : 0;
    return total - used - reserved - pinned - mayUse + growable;
  }
  return undefined;
}

/** Undefined when filefrag is missing, fails or is aborted: a size-based guess would refuse updates that fit. */
export async function countExtents(
  file: string,
  command = "filefrag",
  signal?: AbortSignal,
): Promise<number | undefined> {
  const output = await new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(command, [file], { signal }, (error, stdout) =>
      resolve(error === null ? stdout : undefined),
    );
  });
  const found = output?.match(/: (\d+) extents? found\s*$/)?.[1];
  return found === undefined ? undefined : Number(found);
}

async function readCloneMetadataSpace(
  dbPath: string,
  backupRoot: string,
  signal?: AbortSignal,
): Promise<{ readonly free: number; readonly needed: number } | undefined> {
  const free = await readBtrfsMetadataFreeBytes(backupRoot);
  if (free === undefined) return undefined;
  const maxExtents = (await statDatabaseFiles(dbPath)).reduce(
    (total, file) => total + Math.ceil(file.size / MIN_EXTENT_BYTES),
    0,
  );
  const maxNeeded = maxExtents * REFLINK_METADATA_BYTES_PER_EXTENT;
  // Counting reads every extent's metadata, which on a fragmented file and a slow disk can outlast the request.
  if (free >= maxNeeded) return { free, needed: maxNeeded };
  const resolved = await NodeFSP.realpath(dbPath);
  let extents = 0;
  for (const suffix of DB_FILE_SUFFIXES) {
    const file = `${resolved}${suffix}`;
    if (suffix !== "" && !(await pathExists(file))) continue;
    const count = await countExtents(file, "filefrag", signal);
    if (count === undefined) return undefined;
    extents += count;
  }
  return { free, needed: extents * REFLINK_METADATA_BYTES_PER_EXTENT };
}

export interface BackupSpaceProbe {
  readonly readFreeBytes: (directory: string) => Promise<number>;
  readonly canClone: (dbPath: string, backupRoot: string) => Promise<boolean>;
  readonly cloneBlocksReads: (dbPath: string) => Promise<boolean>;
  /** Undefined when the filesystem keeps no separate metadata space the check can read. */
  readonly readCloneMetadataSpace: (
    dbPath: string,
    backupRoot: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly free: number; readonly needed: number } | undefined>;
}

const filesystemBackupSpaceProbe: BackupSpaceProbe = {
  readFreeBytes: async (directory) => {
    const stats = await NodeFSP.statfs(directory);
    return stats.bavail * fileSystemBlockSize(stats);
  },
  canClone: backupCanClone,
  cloneBlocksReads,
  readCloneMetadataSpace: (dbPath, backupRoot, signal) =>
    readCloneMetadataSpace(dbPath, backupRoot, signal).catch(() => undefined),
};

// A new update request means the previous server got through startup. A local install can
// clear the update record, so identify retained snapshots by name, never by exclusion.
async function removeAbandonedBackupCopies(backupRoot: string): Promise<void> {
  for (const entry of await NodeFSP.readdir(backupRoot)) {
    if (!entry.endsWith(".staging") && !entry.endsWith(".retained")) continue;
    await NodeFSP.rm(NodePath.join(backupRoot, entry), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

// The Linux 6.x minor version, by filesystem magic, from which reads of a file run during a clone of
// it. Before it, XFS holds the file's I/O lock exclusively (fixed in 6.7) and btrfs locks the source
// range (fixed in 6.10) through the clone, so every read waits for all of it. Kernels with the fix
// backported (XFS on 6.1.128, RHEL 9) look the same.
const CLONE_READS_FIXED_IN_MINOR = new Map([
  [0x58465342, 7], // XFS
  [0x9123683e, 10], // btrfs
]);

async function cloneBlocksReads(dbPath: string): Promise<boolean> {
  const fixedIn = CLONE_READS_FIXED_IN_MINOR.get((await NodeFSP.statfs(dbPath)).type);
  if (fixedIn === undefined) return false;
  const [major = 0, minor = 0] = NodeOS.release()
    .split(".")
    .map((part) => Number.parseInt(part));
  return major < 6 || (major === 6 && minor < fixedIn);
}

/** Check before stopping the server so full disks refuse updates without an outage. */
export async function databaseBackupBlocker(
  baseDir: string,
  dbPath: string,
  probe: Partial<BackupSpaceProbe> = {},
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { readFreeBytes, canClone, readCloneMetadataSpace } = {
    ...filesystemBackupSpaceProbe,
    ...probe,
  };
  const backupRoot = NodePath.join(baseDir, "runtime", "db-backup");
  await NodeFSP.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  if (await isNoCopyOnWrite(dbPath)) await markNoCopyOnWrite(backupRoot);
  await removeAbandonedBackupCopies(backupRoot);
  const [files, free, metadata] = await Promise.all([
    statDatabaseFiles(dbPath),
    readFreeBytes(backupRoot),
    readCloneMetadataSpace(dbPath, backupRoot, signal),
  ]);
  // Unlike a missing filefrag, a retry can finish: the aborted count leaves extents it read in the page cache.
  if (metadata === undefined && signal?.aborted) {
    return "Checking that the database backup fits took too long. The server was not stopped. Retry the update.";
  }
  const size = files.reduce((total, file) => total + file.size, 0);
  const gb = (bytes: number) => (bytes / GIB).toFixed(1);
  // Only a reflink copies every extent reference; a full copy writes few, large extents.
  if (
    metadata !== undefined &&
    metadata.free < metadata.needed &&
    (await canClone(dbPath, backupRoot))
  ) {
    const mb = (bytes: number) => Math.ceil(bytes / 1024 ** 2);
    return `Not enough free filesystem metadata space to back up the database before updating: ${mb(metadata.needed)} MB needed, ${mb(metadata.free)} MB free. Free up disk space and try again. The server was not stopped.`;
  }
  const fullCopyBytes = size * 1.05 + ONLINE_BACKUP_WAL_HEADROOM_BYTES;
  if (free >= fullCopyBytes) return undefined;
  const clonedBytes = Math.max(
    CLONED_BACKUP_MIN_HEADROOM_BYTES,
    size * CLONED_BACKUP_HEADROOM_FRACTION,
  );
  const needed = (await canClone(dbPath, backupRoot)) ? clonedBytes : fullCopyBytes;
  if (free >= needed) return undefined;
  return `Not enough free disk space to back up the database before updating: ${gb(needed)} GB needed, ${gb(free)} GB free. Free up disk space and try again. The server was not stopped.`;
}

// fs.copyFile cannot be cancelled. Both files are closed before this rejects, as Windows cannot
// remove a directory while a file in it is open.
async function copyInChunks(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  await using input = await NodeFSP.open(source, "r");
  await using output = await NodeFSP.open(destination, "w");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  while (true) {
    signal?.throwIfAborted();
    const { bytesRead } = await input.read(buffer, 0, buffer.length);
    if (bytesRead === 0) return;
    await output.writeFile(buffer.subarray(0, bytesRead));
  }
}

// A child-process copy: closing any descriptor this process opens on the database drops the snapshot's POSIX locks.
async function copyWithoutOpening(
  source: string,
  destination: string,
  signal?: AbortSignal,
  cpFlags: ReadonlyArray<string> = [],
): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  if (process.platform === "win32") return copyInChunks(source, destination, signal);
  const failure = await cpFailure([...cpFlags, source, destination], signal);
  if (failure !== undefined) {
    throw Object.assign(new Error(`cp ${[...cpFlags, source].join(" ")} failed.`), failure);
  }
}

// Copies or reflinks the main file while the server runs; an open read transaction stops SQLite
// resetting the WAL, which `finish` copies after the stop and which overrides any page the copy
// caught mid-checkpoint. Leave out `-shm`: its backfill count could make SQLite trust pages from a
// partial checkpoint.
async function startOnlineDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
  signal: AbortSignal,
  log: (line: string) => void,
  probe: Partial<BackupSpaceProbe> = {},
): Promise<(() => Promise<void>) | undefined> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (await pathExists(backupDir)) return undefined;
  const { canClone, cloneBlocksReads } = { ...filesystemBackupSpaceProbe, ...probe };
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  let clone: boolean;
  try {
    clone = await canClone(pending.dbPath, NodePath.dirname(backupDir));
    // macOS `cp -c` clones a file in one step, so the offline backup clones it after the stop.
    if (clone && (platform !== "linux" || (await cloneBlocksReads(pending.dbPath))))
      return undefined;
  } catch {
    return undefined;
  }
  const NodeSqlite = await import("node:sqlite").catch(() => undefined);
  if (NodeSqlite === undefined) return undefined;

  // Reopen the copy as rollback would, with a fresh WAL index. A full integrity_check would
  // read the entire history again while the server is down.
  const databaseHead = (filename: string) => {
    const db = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
    try {
      return db
        .prepare(`
          SELECT page_count, (SELECT MAX(sequence) FROM orchestration_events) AS sequence
          FROM pragma_page_count
        `)
        .get();
    } finally {
      db.close();
    }
  };

  const stagingDir = `${backupDir}.staging`;
  const discardStaging = () =>
    NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  const fallBack = async (cause: unknown) => {
    await discardStaging();
    // A stop aborts the copy; the offline backup then sees the abort and leaves the update pending.
    if (signal.aborted) return undefined;
    log(
      `[service-launcher] Copying the database while the server runs failed; backing it up offline: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    return undefined;
  };
  let snapshot: InstanceType<typeof NodeSqlite.DatabaseSync> | undefined;
  // SQLite keeps -wal beside the resolved file, not beside a symlink to it.
  let dbPath = pending.dbPath;
  const mainCopy = databaseBackupFile(stagingDir, "");
  let snapshotSize: number;
  const release = () => {
    try {
      snapshot?.close();
    } catch {}
    snapshot = undefined;
  };
  try {
    await discardStaging();
    await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
    dbPath = await NodeFSP.realpath(pending.dbPath);
    snapshot = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const mode = String(snapshot.prepare("PRAGMA journal_mode").get()?.journal_mode);
    if (mode.toLowerCase() !== "wal") throw new Error(`journal_mode is ${mode}, not wal.`);
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    const startedAt = performance.now();
    log(
      "[service-launcher] Backing up the database before the update. The server keeps running until the copy finishes.\n",
    );
    if (clone) await checkpointUpToSnapshot(NodeSqlite.DatabaseSync, dbPath, signal);
    // A checkpoint mid-copy can truncate the file to the snapshot's page count when a vacuum shrank it.
    const pages = snapshot
      .prepare("SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size")
      .get();
    snapshotSize = Math.min((await NodeFSP.stat(dbPath)).size, Number(pages?.bytes));
    // The space check only covers a clone, so a failed one must not become a full copy here.
    await copyWithoutOpening(dbPath, mainCopy, signal, clone ? ["--reflink=always"] : []);
    await syncFile(mainCopy);
    signal.throwIfAborted();
    log(
      `[service-launcher] Copied the database in ${((performance.now() - startedAt) / 1000).toFixed(1)}s. Stopping the server to finish the update.\n`,
    );
  } catch (cause) {
    release();
    return fallBack(cause);
  }
  return async () => {
    try {
      const wal = `${dbPath}-wal`;
      if (!(await pathExists(wal)))
        throw new Error("the WAL disappeared while the snapshot was open.");
      const walCopy = databaseBackupFile(stagingDir, "-wal");
      await copyWithoutOpening(wal, walCopy, signal);
      await syncFile(walCopy);
      release();
      // The WAL can supply both page one and the latest event even if older pages are missing.
      if ((await NodeFSP.stat(mainCopy)).size < snapshotSize) {
        throw new Error("The database copy is shorter than the original.");
      }
      const live = databaseHead(dbPath);
      const copy = databaseHead(mainCopy);
      if (
        !live ||
        !copy ||
        live.page_count !== copy.page_count ||
        live.sequence !== copy.sequence
      ) {
        throw new Error("The backup does not match the stopped database.");
      }
      await NodeFSP.rm(databaseBackupFile(stagingDir, "-shm"), { force: true });
      await syncDirectory(stagingDir);
      await NodeFSP.rename(stagingDir, backupDir);
      await syncDirectory(NodePath.dirname(backupDir));
    } catch (cause) {
      release();
      await fallBack(cause);
    }
  };
}

// No checkpoint can pass the held snapshot, so once one reaches it none writes the main file
// mid-copy: on XFS one waiting behind the reflink stalls every reader. Best effort, as the WAL
// overrides pages. A second connection, as SQLite won't checkpoint in a read transaction; closing it
// while the snapshot is open is safe because SQLite keeps the descriptor for the snapshot's locks.
async function checkpointUpToSnapshot(
  DatabaseSync: typeof import("node:sqlite").DatabaseSync,
  dbPath: string,
  signal: AbortSignal,
): Promise<void> {
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(dbPath, { timeout: 5_000 });
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
    // A reader on an older snapshot or a concurrent checkpoint can stop one short. Under steady
    // writes, frames past the snapshot keep it from ever reporting done, so it runs all attempts.
    for (let attempt = 0; attempt < 10 && !signal.aborted; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 100));
      const result = checkpoint.get();
      if (result?.busy === 0 && result.log === result.checkpointed) return;
    }
  } catch {
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// A read transaction stops another process (a `t3` CLI command) closing the database from
// checkpointing past the snapshot and deleting the WAL mid-copy. Leave out `-shm`, as the online
// backup does: its backfill count could make SQLite trust pages the copy caught mid-checkpoint.
async function openDatabaseSnapshot(
  dbPath: string,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  // Another process opening or closing the database holds its locks briefly; wait as servers do.
  const snapshot = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    return snapshot;
  } catch (cause) {
    snapshot.close();
    // SQLITE_NOTADB: nothing SQLite can lock, so copy the files as they are.
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 26) return undefined;
    throw cause;
  }
}

// Preserve completed backups; restarted trials may already have changed the live database.
async function backupDatabaseOnce(
  baseDir: string,
  pending: PendingServiceUpdate,
  signal: AbortSignal,
  locked = false,
): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (await pathExists(backupDir)) return;

  const stagingDir = `${backupDir}.staging`;
  await NodeFSP.rm(stagingDir, { recursive: true, force: true });
  await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  try {
    // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
    const dbPath = await NodeFSP.realpath(pending.dbPath);
    // The caller's exclusive lock also refuses a snapshot, and it keeps everything in the main file.
    const snapshot = locked ? { close: () => undefined } : await openDatabaseSnapshot(dbPath);
    try {
      for (const suffix of DB_FILE_SUFFIXES) {
        signal.throwIfAborted();
        if (suffix === "-shm" && snapshot !== undefined) continue;
        const source = `${dbPath}${suffix}`;
        if (suffix !== "" && !(await pathExists(source))) continue;
        const destination = databaseBackupFile(stagingDir, suffix);
        await copyDatabaseFile(
          source,
          destination,
          signal,
          snapshot === undefined ? undefined : copyWithoutOpening,
        );
        await syncFile(destination);
      }
    } finally {
      snapshot?.close();
    }
    await syncDirectory(stagingDir);
    await NodeFSP.rename(stagingDir, backupDir);
    await syncDirectory(NodePath.dirname(backupDir));
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

export const restoreMarkerPath = (baseDir: string, updateId: string) =>
  NodePath.join(databaseBackupDir(baseDir, updateId), RESTORE_MARKER);

const databaseRestorePending = (baseDir: string, pending: PendingServiceUpdate) =>
  pathExists(restoreMarkerPath(baseDir, pending.id));

// Another server's writes leave the migrations alone unless it was newer than fromVersion. False
// when SQLite cannot read either file: only the earlier backup is then known to run fromVersion.
async function sameMigrationsAsBackup(baseDir: string, pending: PendingServiceUpdate) {
  const NodeSqlite = await import("node:sqlite").catch(() => undefined);
  if (NodeSqlite === undefined) return false;
  const head = (dbPath: string) => {
    try {
      using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
      return Number(
        db.prepare("SELECT max(migration_id) AS id FROM effect_sql_migrations").get()?.id,
      );
    } catch (error) {
      const code = (error as { readonly errcode?: unknown }).errcode;
      // SQLITE_ERROR and SQLITE_NOTADB: it has no migrations table.
      return code === 1 || code === 26 ? 0 : Number.NaN;
    }
  };
  return (
    head(pending.dbPath) === head(databaseBackupFile(databaseBackupDir(baseDir, pending.id), ""))
  );
}

// Syncs again when the marker exists: an earlier attempt may have failed before its sync.
async function markDatabaseBackup(backupDir: string, marker: string): Promise<void> {
  const handle = await NodeFSP.open(NodePath.join(backupDir, marker), "a", 0o600);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(backupDir);
}

// Resolve symlink targets even if a crashed cp -c left the final target missing.
async function restoreTarget(path: string): Promise<string> {
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    try {
      return await NodeFSP.realpath(current);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    const link = await NodeFSP.readlink(current).catch((cause: unknown) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EINVAL") return undefined;
      throw cause;
    });
    if (link === undefined) return current;
    // Do not normalize .. before following directory symlinks; match filesystem resolution.
    current = NodePath.isAbsolute(link)
      ? link
      : `${await NodeFSP.realpath(NodePath.dirname(current))}${NodePath.sep}${link}`;
  }
  throw new Error(`Too many symbolic links resolving ${path}.`);
}

// SQLite lets a database leave WAL mode only when no other connection holds state for it. One
// that is open but has not read yet does not count: under exclusive locking mode, which keeps
// the lock with no gap, it waits on its busy timeout and continues on the restored file.
// "busy": another process keeps the database open. undefined: SQLite cannot lock it at all.
async function lockDatabase(dbPath: string): Promise<(() => void) | "busy" | undefined> {
  if (!(await pathExists(dbPath))) return undefined;
  const NodeSqlite = await import("node:sqlite").catch(() => undefined);
  if (NodeSqlite === undefined) return undefined;
  const deadline = performance.now() + DATABASE_LOCK_WAIT_MS;
  for (;;) {
    let db: InstanceType<typeof NodeSqlite.DatabaseSync> | undefined;
    try {
      const opened = new NodeSqlite.DatabaseSync(dbPath);
      db = opened;
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode === "delete") {
        // A database that was already in rollback-journal mode is not locked until here.
        db.exec("BEGIN EXCLUSIVE");
        return () => opened.close();
      }
      db.close();
    } catch (error) {
      db?.close();
      // SQLITE_BUSY and SQLITE_LOCKED; node:sqlite reports extended codes whose low byte is the primary code.
      const code = (error as { readonly errcode?: unknown }).errcode;
      if (typeof code !== "number" || ((code & 0xff) !== 5 && (code & 0xff) !== 6))
        return undefined;
    }
    if (performance.now() >= deadline) return "busy";
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The lock on the staged copy can leave a journal that SQLite would replay over the next copy.
async function removeStagedRestore(staged: string): Promise<void> {
  for (const suffix of [...DB_FILE_SUFFIXES, "-journal"]) {
    await NodeFSP.rm(`${staged}${suffix}`, { force: true });
  }
}

// The update's id keeps the cleanup from removing a file this restore did not create.
const stagedRestorePath = async (pending: PendingServiceUpdate) =>
  `${await restoreTarget(pending.dbPath)}.restore-${pending.id}`;

// Fold the backup's WAL into the staged copy, so the restored database is one file. A process
// that still has the old files open can delete `<db>-wal` by path when it closes.
async function applyStagedWal(staged: string): Promise<void> {
  const NodeSqlite = await import("node:sqlite");
  const db = new NodeSqlite.DatabaseSync(staged);
  try {
    const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (result?.busy !== 0) throw new Error(`Could not apply the WAL to ${staged}.`);
  } finally {
    db.close();
  }
  // The last connection to close deletes the WAL and its index. SQLite leaves an empty WAL
  // beside a database that is not in WAL mode; that file holds nothing.
  const left = await NodeFSP.stat(`${staged}-wal`).catch(() => undefined);
  if (left !== undefined && left.size > 0) throw new Error(`The WAL beside ${staged} remained.`);
  for (const suffix of ["-wal", "-shm"] as const) {
    await NodeFSP.rm(`${staged}${suffix}`, { force: true });
  }
}

const allocatedBytes = ({ size, blocks }: NodeFS.Stats) => Math.min(size, blocks * 512);

function isOutOfSpace(error: unknown): boolean {
  const { code, errcode } = error as { readonly code?: unknown; readonly errcode?: unknown };
  // SQLite reports a full disk as SQLITE_FULL; extended codes keep the primary code in the low byte.
  return (
    code === "ENOSPC" ||
    code === "EDQUOT" ||
    (typeof errcode === "number" && (errcode & 0xff) === 13)
  );
}

// Each retry would otherwise fill the disk before failing. Allocated sizes are a lower bound, so
// this does not refuse a copy that fits on a filesystem that compresses.
async function assertRoomToRestore(
  mainBackup: string,
  mainTarget: string,
  reclaimed = 0,
): Promise<void> {
  const { canClone, readFreeBytes } = filesystemBackupSpaceProbe;
  const directory = NodePath.dirname(mainTarget);
  const files = await statDatabaseFiles(mainBackup);
  const needed = files.reduce((total, file) => total + allocatedBytes(file), 0) - reclaimed;
  const free = await readFreeBytes(directory);
  if (free >= needed || (await canClone(mainBackup, directory).catch(() => true))) return;
  throw Object.assign(new Error(`${needed} bytes needed, ${free} bytes available`), {
    code: "ENOSPC",
  });
}

// False when another process can still write to the database: nothing was changed, retry later.
async function restoreDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
  log: (line: string) => void,
): Promise<boolean> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (!(await pathExists(backupDir))) return true;

  // Mark before live writes so recovery cannot boot a partial restore.
  await markDatabaseBackup(backupDir, RESTORE_MARKER);
  if (await stateDirOwned(baseDir)) return false;
  // No server can start on the database between the copy of its writes and the restore.
  const owner = await tryAcquireSqliteLock(
    NodePath.join(baseDir, "userdata", "server-owner.sqlite"),
    250,
  ).catch(() => null);
  if (owner === undefined) return false;
  try {
    return await restoreUnownedDatabase(baseDir, pending, log);
  } finally {
    owner?.close();
  }
}

// Copying over files another process holds lets it write stale pages into the restore. Under
// SQLite's lock no such process exists, so copy in place. Otherwise rename new files into place:
// the holder keeps the old inodes, and SQLite skips its close-time checkpoint and WAL delete
// once the file it opened has moved.
async function restoreUnownedDatabase(
  baseDir: string,
  pending: PendingServiceUpdate,
  log: (line: string) => void,
): Promise<boolean> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  // SQLite keeps -wal and -shm beside the resolved database file, not beside a symlink to it.
  const mainTarget = await restoreTarget(pending.dbPath);
  const mainBackup = databaseBackupFile(backupDir, "");
  if (!(await pathExists(mainBackup))) {
    throw new Error(
      `Cannot restore ${mainTarget}. The main database is missing from ${backupDir}. Stop the service and preserve that folder, ${mainTarget}, and its -wal and -shm files. Recover the matching backup before restarting.`,
    );
  }
  const directories = new Set([NodePath.dirname(pending.dbPath), NodePath.dirname(mainTarget)]);
  const removeSidecars = async () => {
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      await NodeFSP.rm(`${mainTarget}${suffix}`, { force: true });
      await NodeFSP.rm(`${pending.dbPath}${suffix}`, { force: true });
    }
  };
  const walBackup = databaseBackupFile(backupDir, "-wal");
  const staged = await stagedRestorePath(pending);
  await removeStagedRestore(staged);
  // A crashed macOS clone can leave no live database to keep.
  const keepLive =
    (await pathExists(NodePath.join(backupDir, OWNER_MARKER))) && (await pathExists(mainTarget));
  const liveBytes = keepLive
    ? (await statDatabaseFiles(mainTarget)).reduce((total, file) => total + allocatedBytes(file), 0)
    : 0;
  if (keepLive) await assertRoomToRestore(mainBackup, mainTarget, -liveBytes);
  // A new name each time: an earlier copy can hold writes that the live database no longer has.
  const keepLiveDatabase = async (locked: boolean) => {
    const id = `${pending.id}.before-rollback-${NodeCrypto.randomUUID()}`;
    await backupDatabaseOnce(baseDir, { ...pending, id }, new AbortController().signal, locked);
    log(
      `[service-launcher] Another server used this database during the update. Kept it in ${databaseBackupDir(baseDir, id)} before restoring the pre-update database.\n`,
    );
  };

  // Windows file locks are mandatory, and this lock is untested there: copy in place as before.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const lock = process.platform === "win32" ? undefined : await lockDatabase(mainTarget);
  if (keepLive && lock === "busy") return false;
  // Replacing the file in one step keeps the live database whole until its copy is published.
  if (lock !== "busy" && !(keepLive && lock !== undefined)) {
    const copyWal = async () => {
      if (!(await pathExists(walBackup))) return;
      await copyDatabaseFile(walBackup, `${mainTarget}-wal`);
      // Sync the WAL under the lock: once released, a process that writes and closes deletes it.
      await syncFile(`${mainTarget}-wal`);
    };
    try {
      if (keepLive) await keepLiveDatabase(false);
      await removeSidecars();
      const replaced = await NodeFSP.stat(mainTarget).catch(() => undefined);
      await assertRoomToRestore(
        mainBackup,
        mainTarget,
        replaced === undefined ? 0 : allocatedBytes(replaced),
      );
      if (lock === undefined) {
        // SQLite could not take a lock (not a database, a full disk), and nothing shows another
        // process: copy in place as before. The rename below needs room for a second copy.
        await copyDatabaseFile(mainBackup, mainTarget);
        await copyWal();
      } else {
        // The main file goes last: a copy that falls back to this process closes a descriptor
        // on it, which drops the lock, and macOS `cp -c` replaces the file the lock is on.
        // Empty the old file first, so the WAL has the space a main-file-first copy frees. Not
        // on macOS: a connection left on an emptied old file would delete the WAL beside it.
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
        if (process.platform !== "darwin") await runCp(["/dev/null", mainTarget]);
        await copyWal();
        await copyDatabaseFile(mainBackup, mainTarget);
      }
    } finally {
      lock?.();
    }
    await syncFile(mainTarget);
    for (const directory of directories) await syncDirectory(directory);
    return true;
  }

  using _lock = { [Symbol.dispose]: () => (lock === "busy" ? undefined : lock?.()) };
  await assertRoomToRestore(mainBackup, mainTarget);
  // Match the live file's mode and btrfs No_COW flag, which a copy in place keeps.
  const { mode } = await NodeFSP.stat(mainTarget);
  await NodeFSP.writeFile(staged, "", { flag: "wx", mode: mode & 0o777 });
  await setNoCopyOnWrite(staged, await isNoCopyOnWrite(mainTarget));
  try {
    await copyDatabaseFile(mainBackup, staged);
    // Creation applies the umask and a fallback copy takes the backup's mode.
    await NodeFSP.chmod(staged, mode & 0o777);
    if (await pathExists(walBackup)) {
      await copyDatabaseFile(walBackup, `${staged}-wal`);
      await applyStagedWal(staged);
    }
    await syncFile(staged);
    // The lock follows the file through the rename: a process that opens the restored database
    // waits until the leftovers below are gone, so the cleanup cannot remove a WAL it started.
    const unlockStaged = await lockDatabase(staged);
    if (typeof unlockStaged !== "function") throw new Error(`Could not lock ${staged}.`);
    try {
      if (keepLive) await keepLiveDatabase(true);
      // Rename into the symlink target; renaming over the link would replace it. The trial's
      // database stays in place until here, so no process finds the path empty and creates one.
      await NodeFSP.rename(staged, mainTarget);
      // The trial's WAL and journal would replay into the restored database.
      await removeSidecars();
    } finally {
      unlockStaged();
    }
  } catch (error) {
    // A leftover copy would hold the free space the next start waits for. The retry starts over.
    await removeStagedRestore(staged).catch(() => undefined);
    throw error;
  }
  for (const directory of directories) await syncDirectory(directory);
  return true;
}

async function discardDatabaseBackup(
  baseDir: string,
  updateId: string,
  removeStaging: (stagingDir: string) => Promise<void> = (stagingDir) =>
    NodeFSP.rm(stagingDir, { recursive: true, force: true }),
): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, updateId);
  const stagingDir = `${backupDir}.staging`;
  // Recovery trusts the published directory as a complete snapshot while the update is pending.
  if (await pathExists(backupDir)) {
    await NodeFSP.rename(backupDir, stagingDir);
    await syncDirectory(NodePath.dirname(backupDir));
  }
  await removeStaging(stagingDir).catch(() => undefined);
}

export async function readServiceState(filePath: string): Promise<ServiceState> {
  const contents = await NodeFSP.readFile(filePath, "utf8");
  const state = parseServiceState(contents) ?? adoptLegacyServiceState(contents);
  if (state === undefined) throw new Error("Service state is invalid or unsupported.");
  return state;
}

// An older coordinator can write protocol 2 beside a newer runtime. Adopt
// only its install record, in memory: rewriting it outside the selection lock
// could replace state a concurrent install wrote after this read.
function adoptLegacyServiceState(contents: string): ServiceState | undefined {
  const legacy = parseLegacyServiceState(contents);
  return legacy && { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: legacy.activeVersion };
}

export async function writeServiceState(filePath: string, state: ServiceState): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  await replaceFileDurably(filePath, `${JSON.stringify(state, null, 2)}\n`);
}

async function replaceFileDurably(filePath: string, contents: string | Uint8Array): Promise<void> {
  const directory = NodePath.dirname(filePath);
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await NodeFSP.rename(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function readStateContents(statePath: string): Promise<string | undefined> {
  return NodeFSP.readFile(statePath, "utf8").catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
}

/** The runtime the service unit starts, else the newest complete one. */
async function installedRuntimeVersion(
  baseDir: string,
  serviceUnit: ServiceUnit | undefined,
): Promise<string | undefined> {
  const unit =
    serviceUnit &&
    (await NodeFSP.readFile(serviceUnit.path)
      .then(decodeServiceUnit)
      .catch(() => undefined));
  const unitVersion =
    unit === undefined
      ? undefined
      : SERVICE_UNIT_LAUNCHER_COPY.test(unit)
        ? (
            await NodeFSP.readFile(
              NodePath.join(serviceLauncherDir(baseDir), ".install-complete"),
              "utf8",
            ).catch(() => "")
          ).trim()
        : SERVICE_UNIT_PROGRAMS.map((program) => program.exec(unit)?.[2]).find(
            (version) => version !== undefined,
          );
  if (
    unitVersion !== undefined &&
    isExactServiceVersion(unitVersion) &&
    (await runtimeExists(baseDir, unitVersion))
  ) {
    return unitVersion;
  }
  const entries = await NodeFSP.readdir(NodePath.join(baseDir, "runtime", "versions")).catch(
    () => [],
  );
  let newest: string | undefined;
  for (const version of entries) {
    if (
      isExactServiceVersion(version) &&
      (newest === undefined || compareExactServiceVersions(version, newest) > 0) &&
      (await runtimeExists(baseDir, version))
    ) {
      newest = version;
    }
  }
  return newest;
}

// Without the state file every start would fail; select the installed runtime again.
async function recoverServiceState(
  baseDir: string,
  statePath: string,
  serviceUnit: ServiceUnit | undefined,
): Promise<string> {
  const release = await acquireServiceSelectionLock(statePath);
  try {
    const written = await readStateContents(statePath);
    if (written !== undefined) return written;
    const activeVersion = await installedRuntimeVersion(baseDir, serviceUnit);
    if (activeVersion === undefined) {
      throw new Error("Service state is missing and no installed runtime was found.");
    }
    await writeServiceState(statePath, { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion });
    return NodeFSP.readFile(statePath, "utf8");
  } finally {
    release();
  }
}

async function runtimeExists(baseDir: string, version: string): Promise<boolean> {
  const paths = runtimePaths(baseDir, version);
  try {
    const [entry, sentinel] = await Promise.all([
      NodeFSP.stat(paths.entryPath),
      NodeFSP.readFile(paths.sentinelPath, "utf8"),
    ]);
    return entry.isFile() && sentinel.trim() === version;
  } catch {
    return false;
  }
}

function terminalUpdate<S extends TerminalStatus>(input: {
  readonly pending: PendingServiceUpdate;
  readonly status: S;
  readonly reason?: string;
}): Exclude<ServiceUpdateRecord, PendingServiceUpdate> & { readonly status: S } {
  return {
    id: input.pending.id,
    fromVersion: input.pending.fromVersion,
    targetVersion: input.pending.targetVersion,
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

function sendMessage(
  child: NodeChildProcess.ChildProcess,
  message: ServiceLauncherParentMessage,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.connected || child.send === undefined) {
      reject(new Error("service child IPC is disconnected."));
      return;
    }
    child.send(message, (error) => (error === null ? resolve() : reject(error)));
  });
}

function waitForExit(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function terminateChild(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
  overIpc: boolean,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (overIpc) {
    await sendMessage(child, { type: "stop" }).catch(() => child.kill(signal));
  } else {
    child.kill(signal);
  }
  const force = setTimeout(() => child.kill("SIGKILL"), TERMINATE_GRACE_MS);
  try {
    await waitForExit(child);
  } finally {
    clearTimeout(force);
  }
}

/** Task Scheduler names are machine-wide, so each Windows account runs its own task. */
export const serviceTaskName = (domain: string, userName: string) => `t3code-${domain}-${userName}`;

export const serviceLauncherLockPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_LAUNCHER_LOCK_FILE);

/** The launch agent's program lives here, not in a versioned directory, so its path never changes. */
export const serviceLauncherDir = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", "launcher");

/**
 * Copies `entryPath` into `launcherDir` as the program for `version`. Each file is renamed over its
 * predecessor, so the program never goes missing and a running launcher keeps its old inode.
 */
export async function publishServiceLauncher(
  launcherDir: string,
  entryPath: string,
  version: string,
): Promise<void> {
  await NodeFSP.mkdir(launcherDir, { recursive: true });
  const staging = await NodeFSP.mkdtemp(NodePath.join(launcherDir, ".staging-"));
  try {
    const entry = NodePath.join(staging, NodePath.basename(entryPath));
    const sentinel = NodePath.join(staging, ".install-complete");
    // cp -c clones on APFS and copies where it cannot; fs.copyFile never clones on macOS.
    if (!(await runCp(["-c", "-p", entryPath, entry]))) {
      await NodeFSP.rm(entry, { force: true });
      await NodeFSP.copyFile(entryPath, entry);
      await NodeFSP.chmod(entry, (await NodeFSP.stat(entryPath)).mode);
    }
    await NodeFSP.writeFile(sentinel, `${version}\n`);
    await NodeFSP.rename(entry, NodePath.join(launcherDir, NodePath.basename(entryPath)));
    await NodeFSP.rename(sentinel, NodePath.join(launcherDir, ".install-complete"));
  } finally {
    await NodeFSP.rm(staging, { recursive: true, force: true });
  }
}

/** Moves the launcher copy to `version` unless it is already there or newer, as for repointing. */
async function refreshServiceLauncher(baseDir: string, version: string): Promise<void> {
  const launcherDir = serviceLauncherDir(baseDir);
  const current = (
    await NodeFSP.readFile(NodePath.join(launcherDir, ".install-complete"), "utf8").catch(() => "")
  ).trim();
  if (isExactServiceVersion(current) && compareExactServiceVersions(current, version) >= 0) return;
  await publishServiceLauncher(launcherDir, runtimePaths(baseDir, version).entryPath, version);
}

// An exclusive SQLite transaction, like the server's owner lock: the OS drops it when the holder dies.
async function tryAcquireSqliteLock(
  lockPath: string,
  busyTimeoutMs = 0,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(lockPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN EXCLUSIVE;`);
    return db;
  } catch (cause) {
    db.close();
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return undefined;
    throw cause;
  }
}

export async function serviceLauncherIsRunning(lockPath: string): Promise<boolean> {
  if (!NodeFS.existsSync(lockPath)) return false;
  const lock = await tryAcquireSqliteLock(lockPath);
  lock?.close();
  return lock === undefined;
}

const servingLockPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_SERVING_LOCK_FILE);

/** Whether a launcher has, or is about to start, a server for this home. An idle one does not. */
export const serviceLauncherIsServing = (baseDir: string): Promise<boolean> =>
  serviceLauncherIsRunning(servingLockPath(baseDir)).catch(() => false);

/** Resolves once no launcher holds the lock; the caller bounds the wait through `signal`. */
export async function waitForServiceLauncherExit(
  lockPath: string,
  signal: AbortSignal,
): Promise<void> {
  while (await serviceLauncherIsRunning(lockPath)) {
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Mirror acquireServerOwnership: the lock, then a live pre-lock server-runtime.json owner;
// leave other failures for server startup to report.
export async function stateDirOwned(baseDir: string): Promise<boolean> {
  const stateDir = NodePath.join(baseDir, "userdata");
  const lock = await tryAcquireSqliteLock(NodePath.join(stateDir, "server-owner.sqlite")).catch(
    () => null,
  );
  if (lock === null) return false;
  if (lock === undefined) return true;
  lock.close();
  let record: unknown;
  try {
    record = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stateDir, "server-runtime.json"), "utf8"),
    );
  } catch {
    return false;
  }
  if (typeof record !== "object" || record === null || "ownerId" in record) return false;
  const pid = "pid" in record ? record.pid : undefined;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EPERM")) return false;
  }
  const recordedAt = Date.parse(
    "startedAt" in record && typeof record.startedAt === "string" ? record.startedAt : "",
  );
  if (!Number.isFinite(recordedAt)) return true;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  const { command, args, env } = legacyOwnerStartTimeCommand(pid, platform, process.env);
  const output = await new Promise<string | undefined>((resolve) =>
    NodeChildProcess.execFile(
      command,
      args,
      { env: { ...process.env, ...env }, timeout: 2_000, maxBuffer: 16_384 },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    ),
  );
  return legacyOwnerStartedBeforeRecord(output, recordedAt, platform);
}

const stopMarkerPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_STOP_MARKER_FILE);
const restartPendingPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_RESTART_PENDING_FILE);

export class Launcher {
  readonly #baseDir: string;
  readonly #statePath: string;
  #state: ServiceState;
  #child: ManagedChild | null = null;
  #timer: NodeJS.Timeout | undefined;
  #transitions: Promise<void> = Promise.resolve();
  #stopRequested = false;
  readonly #stopSignal = new AbortController();
  #stopping = false;
  #done = false;
  readonly #completion = Promise.withResolvers<void>();
  readonly #backupSpaceProbe: Partial<BackupSpaceProbe> | undefined;
  readonly #readStartFreeBytes: ((directory: string) => Promise<number>) | undefined;
  readonly #serviceUnit: ServiceUnit | undefined;
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #stateDirOwnerPollMs: number;
  #stateDirFreeProbes = 0;
  readonly #output: number | undefined;
  readonly #writeLog: ((line: string) => void) | undefined;
  readonly #onChildSpawn: ((child: NodeChildProcess.ChildProcess) => void) | undefined;
  readonly #removeBackupStaging: ((stagingDir: string) => Promise<void>) | undefined;
  readonly #lockPath: string | undefined;
  #servingLock: { readonly close: () => void } | undefined;
  readonly #stopChildOverIpc: boolean;

  constructor(
    baseDir: string,
    state: ServiceState,
    options: {
      readonly backupSpaceProbe?: Partial<BackupSpaceProbe>;
      readonly readStartFreeBytes?: (directory: string) => Promise<number>;
      readonly serviceUnit?: ServiceUnit;
      readonly environment?: Readonly<NodeJS.ProcessEnv>;
      readonly stateDirOwnerPollMs?: number;
      /** Launcher and server output, for managers that cannot redirect it. */
      readonly output?: number;
      readonly writeLog?: (line: string) => void;
      readonly onChildSpawn?: (child: NodeChildProcess.ChildProcess) => void;
      readonly removeBackupStaging?: (stagingDir: string) => Promise<void>;
      /** Makes this the only launcher for its home; a replacement waits for the one stopping. */
      readonly lockPath?: string;
      /** Windows `kill()` is TerminateProcess, which skips the server's shutdown finalizers. */
      readonly stopChildOverIpc?: boolean;
    } = {},
  ) {
    this.#baseDir = baseDir;
    this.#stateDirOwnerPollMs = options.stateDirOwnerPollMs ?? STATE_DIR_OWNER_POLL_MS;
    this.#backupSpaceProbe = options.backupSpaceProbe;
    this.#readStartFreeBytes = options.readStartFreeBytes;
    this.#serviceUnit = options.serviceUnit;
    this.#environment = { ...(options.environment ?? process.env) };
    this.#output = options.output;
    this.#writeLog = options.writeLog;
    this.#onChildSpawn = options.onChildSpawn;
    this.#removeBackupStaging = options.removeBackupStaging;
    this.#lockPath = options.lockPath;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
    this.#stopChildOverIpc = options.stopChildOverIpc ?? process.platform === "win32";
    this.#statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    this.#state = state;
  }

  async run(): Promise<void> {
    const onSigterm = () => void this.stop("SIGTERM");
    const onSigint = () => void this.stop("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    try {
      const lock =
        this.#lockPath === undefined ? undefined : await this.#acquireLock(this.#lockPath);
      try {
        // The launcher that held the lock may have moved the state since main read it.
        if (lock !== undefined) this.#state = await readServiceState(this.#statePath);
        // A stop that arrived before this point leaves nothing to start or recover.
        if (!this.#stopRequested) this.#enqueue(() => this.#recover());
        await this.#completion.promise;
      } finally {
        if (lock !== undefined) {
          // Releasing the lock says this launcher is done with the home.
          await this.#transitions.catch(() => undefined);
          lock.close();
        }
      }
    } finally {
      this.#releaseServing();
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    }
  }

  async #acquireLock(lockPath: string): Promise<{ readonly close: () => void } | undefined> {
    for (let attempt = 1; !this.#stopRequested; attempt++) {
      const lock = await tryAcquireSqliteLock(lockPath);
      if (lock !== undefined) return lock;
      if (attempt >= LOCK_ATTEMPTS) {
        throw new Error("Another T3 Code service launcher still runs for this T3 home.");
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
    return undefined;
  }

  // Advisory: without it an SSH launch may start its own server, as it does beside no service.
  async #claimServing(): Promise<void> {
    // An SSH launch probes this lock for a moment; wait out that probe.
    this.#servingLock ??= await tryAcquireSqliteLock(servingLockPath(this.#baseDir), 250).catch(
      () => undefined,
    );
  }

  #releaseServing(): void {
    this.#servingLock?.close();
    this.#servingLock = undefined;
  }

  #terminate(child: NodeChildProcess.ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
    return terminateChild(child, signal, this.#stopChildOverIpc);
  }

  #discardDatabaseBackup(updateId: string): Promise<void> {
    return discardDatabaseBackup(this.#baseDir, updateId, this.#removeBackupStaging);
  }

  // Diagnostics are best-effort: a full log filesystem must not stop the launcher waiting for space.
  #log(line: string): void {
    try {
      if (this.#writeLog !== undefined) this.#writeLog(line);
      else if (this.#output === undefined) process.stderr.write(line);
      else NodeFS.writeSync(this.#output, line);
    } catch {}
  }

  #enqueue(transition: () => Promise<void>): void {
    this.#transitions = this.#transitions
      .then(transition, transition)
      .catch((cause: unknown) =>
        this.#fatal(cause instanceof Error ? cause : new Error(String(cause))),
      );
  }

  async #fatal(error: Error): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    this.#stopping = true;
    this.#clearTimer();
    const child = this.#child?.process;
    this.#child = null;
    if (child !== undefined) await this.#terminate(child);
    this.#completion.reject(error);
  }

  async stop(signal: NodeJS.Signals): Promise<void> {
    // Write synchronously on signal receipt; a terminating child needs the marker in its finalizer.
    try {
      NodeFS.writeFileSync(stopMarkerPath(this.#baseDir), "", { mode: 0o600 });
    } catch {}
    if (this.#stopRequested || this.#stopping) {
      await this.#completion.promise.catch(() => undefined);
      return;
    }
    this.#stopRequested = true;
    this.#stopSignal.abort();
    this.#clearTimer();
    this.#enqueue(async () => {
      // Let in-progress updates start replacements first; replacements observe the marker and own pre-activation tunnel cleanup.
      this.#stopping = true;
      // An exit-78 transition queued before this one may have started the owner poll.
      this.#clearTimer();
      const child = this.#child?.process;
      this.#child = null;
      if (child !== undefined) await this.#terminate(child, signal);
      this.#done = true;
      this.#completion.resolve();
    });
    await this.#completion.promise.catch(() => undefined);
  }

  #clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #serviceStartDiskSpaceBlocker(): Promise<string | undefined> {
    const databasePath =
      this.#state.update?.status === "pending"
        ? this.#state.update.dbPath
        : NodePath.join(this.#baseDir, "userdata", "statev2.sqlite");
    const resolvedDatabasePath = await restoreTarget(databasePath).catch(() => databasePath);
    const readFreeBytes = this.#readStartFreeBytes ?? filesystemBackupSpaceProbe.readFreeBytes;
    const freeBytes = async (directory: string): Promise<number> => {
      try {
        return await readFreeBytes(directory);
      } catch (cause) {
        const parent = NodePath.dirname(directory);
        if ((cause as NodeJS.ErrnoException).code === "ENOENT" && parent !== directory) {
          return freeBytes(parent);
        }
        return Number.POSITIVE_INFINITY;
      }
    };
    const available = await Promise.all([
      freeBytes(this.#baseDir),
      freeBytes(NodePath.dirname(resolvedDatabasePath)),
    ]);
    const free = Math.min(...available);
    return free < MIN_SERVICE_START_FREE_BYTES
      ? `T3 Code needs at least ${MIN_SERVICE_START_FREE_BYTES} bytes free before starting the server; ${free} bytes available.`
      : undefined;
  }

  async #deferForDiskSpace(retry: () => Promise<void>): Promise<boolean> {
    const reason = await this.#serviceStartDiskSpaceBlocker();
    if (reason === undefined) return false;
    this.#waitForDiskSpace(reason, retry);
    return true;
  }

  #waitForDiskSpace(reason: string, retry: () => Promise<void>): void {
    // A stop during the probe or the restore must not arm a retry that outlives it.
    if (this.#stopRequested) return;
    this.#clearTimer();
    this.#releaseServing();
    this.#log(`[service-launcher] ${reason} Waiting for free space before retrying.\n`);
    this.#timer = setInterval(
      () =>
        this.#enqueue(async () => {
          if (this.#child !== null || this.#stopping) return;
          if ((await this.#serviceStartDiskSpaceBlocker()) !== undefined) return;
          this.#clearTimer();
          await this.#claimServing();
          await retry();
        }),
      DISK_SPACE_RETRY_MS,
    );
  }

  async #selectState(next: ServiceState, requestedAt?: number): Promise<void> {
    const release = await acquireServiceSelectionLock(this.#statePath);
    try {
      const selected = await readServiceState(this.#statePath);
      const restartPending = restartPendingPath(this.#baseDir);
      // A local install that deferred its restart selects its version and leaves the marker;
      // an update to exactly that version takes over the restart with the usual trial.
      const takesOverDeferredInstall =
        next.update?.status === "pending" &&
        selected.update === undefined &&
        selected.activeVersion === next.update.targetVersion &&
        (await NodeFSP.readFile(restartPending, "utf8").catch(() => undefined))?.trim() ===
          next.update.targetVersion;
      // Local installs replace the selection and clear its update record. An old
      // launcher must not restore its own selection when asked to update again.
      if (
        !takesOverDeferredInstall &&
        (selected.activeVersion !== this.#state.activeVersion ||
          selected.update?.id !== this.#state.update?.id ||
          selected.update?.status !== this.#state.update?.status)
      ) {
        throw new Error("Service selection changed. Restart the service before updating.");
      }
      // Cleanup of a retained database or waiting for the selection lock can outlast the request.
      if (
        requestedAt !== undefined &&
        performance.now() - requestedAt >= UPDATE_SELECTION_BUDGET_MS
      ) {
        throw new Error(
          "Preparing the update took too long. The server was not stopped. Retry the update.",
        );
      }
      await writeServiceState(this.#statePath, next);
      this.#state = next;
      if (takesOverDeferredInstall) {
        await NodeFSP.rm(restartPending, { force: true }).catch(() => undefined);
      }
    } finally {
      release();
    }
  }

  async #recover(): Promise<void> {
    await this.#claimServing();
    // Clear old stop markers to preserve future tunnels; clear restart-pending only for the awaited version to avoid CLI races.
    await NodeFSP.rm(stopMarkerPath(this.#baseDir), { force: true }).catch(() => undefined);
    const restartPending = restartPendingPath(this.#baseDir);
    try {
      const release = await acquireServiceSelectionLock(this.#statePath);
      try {
        const selected = await readServiceState(this.#statePath);
        const awaitedVersion = await NodeFSP.readFile(restartPending, "utf8").catch(
          () => undefined,
        );
        const awaited = awaitedVersion?.trim();
        if (
          selected.activeVersion === this.#state.activeVersion &&
          selected.update?.id === this.#state.update?.id &&
          selected.update?.status === this.#state.update?.status &&
          awaited !== undefined &&
          isExactServiceVersion(awaited) &&
          compareExactServiceVersions(awaited, this.#state.activeVersion) <= 0
        ) {
          await NodeFSP.rm(restartPending, { force: true });
        }
      } finally {
        release();
      }
    } catch (error) {
      process.stderr.write(
        `[service-launcher] Could not clear ${restartPending}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    const update = this.#state.update;
    if (update?.status !== "pending") {
      if (update?.status === "committed") {
        await this.#discardDatabaseBackup(update.id).catch(() => undefined);
      } else if (update !== undefined) {
        // Recovery can land between recording the rollback and renaming the snapshot.
        await this.#retainDatabaseBackup(update.id, update.reason ?? update.status);
      }
      try {
        await this.#startChild(this.#state.activeVersion, "active", update);
      } finally {
        if (update !== undefined) await this.#repointServiceUnit(this.#state.activeVersion);
      }
      return;
    }
    if (await databaseRestorePending(this.#baseDir, update)) {
      await this.#returnToPrevious(update, "failed", "rollback-interrupted");
      return;
    }
    if (!(await runtimeExists(this.#baseDir, update.targetVersion))) {
      await this.#returnToPrevious(update, "failed", "target-runtime-missing");
      return;
    }
    await this.#startTrial(update);
  }

  async #startTrial(pending: PendingServiceUpdate): Promise<void> {
    if (await this.#deferForDiskSpace(() => this.#startTrial(pending))) return;
    try {
      // A retry must not undo the owner's writes, but once the database is migrated only the
      // earlier backup can run fromVersion again.
      if (
        (await pathExists(
          NodePath.join(databaseBackupDir(this.#baseDir, pending.id), OWNER_MARKER),
        )) &&
        (await sameMigrationsAsBackup(this.#baseDir, pending))
      ) {
        await this.#discardDatabaseBackup(pending.id);
      }
      await backupDatabaseOnce(this.#baseDir, pending, this.#stopSignal.signal);
    } catch (error) {
      // A stop aborts the copy and leaves the update pending for the next start.
      if (this.#stopRequested) return;
      this.#log(
        `[service-launcher] Backing up the database before the update failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      await this.#returnToPrevious(pending, "failed", "db-backup-failed");
      return;
    }
    if (this.#stopRequested) return;
    try {
      await this.#startChild(pending.targetVersion, "trial", pending);
    } catch {
      await this.#returnToPrevious(pending, "failed", "candidate-start-failed");
    }
  }

  async #startChild(version: string, role: ChildRole, update?: ServiceUpdateRecord): Promise<void> {
    if (this.#stopping) return;
    if (
      await this.#deferForDiskSpace(() =>
        role === "trial" && update?.status === "pending"
          ? this.#startTrial(update)
          : this.#startChild(version, role, update),
      )
    )
      return;
    if (!(await runtimeExists(this.#baseDir, version))) {
      throw new Error(`Selected t3@${version} runtime is missing or incomplete.`);
    }
    if (this.#stopping) return;
    const paths = runtimePaths(this.#baseDir, version);
    const context: ServiceLauncherContext = {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: version,
      ...(update === undefined ? {} : { update }),
      waitsForMigrations: true,
    };
    const spawnArguments = runtimeSpawnArguments(paths);
    const appendStdout = this.#output === undefined && isRegularFile(1);
    const appendStderr = this.#output === undefined && isRegularFile(2);
    const child = NodeChildProcess.spawn(spawnArguments.command, spawnArguments.args, {
      env: { ...this.#environment, [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) },
      stdio:
        this.#output === undefined
          ? ["inherit", appendStdout ? "pipe" : "inherit", appendStderr ? "pipe" : "inherit", "ipc"]
          : ["ignore", this.#output, this.#output, "ipc"],
    });
    this.#onChildSpawn?.(child);
    if (child.stdout !== null) appendOutput(child.stdout, 1);
    if (child.stderr !== null) appendOutput(child.stderr, 2);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      child.once("error", onError);
      child.once("spawn", () => {
        child.removeListener("error", onError);
        child.on("error", (error) => this.#enqueue(() => Promise.reject(error)));
        resolve();
      });
    });
    if (this.#stopping) {
      await this.#terminate(child);
      return;
    }

    const managed: ManagedChild = {
      version,
      role,
      process: child,
    };
    this.#child = managed;
    child.on("message", (value) => {
      const message = decodeServiceLauncherChildMessage(value);
      if (message === undefined) return;
      const receivedAt = performance.now();
      this.#enqueue(() => this.#handleMessage(managed, message, receivedAt));
    });
    child.once("exit", (code, signal) =>
      this.#enqueue(() => this.#handleExit(managed, code, signal)),
    );

    if (role === "trial") this.#armPreparedTimeout(managed);
  }

  #armPreparedTimeout(child: ManagedChild): void {
    this.#clearTimer();
    this.#timer = setTimeout(
      () => this.#enqueue(() => this.#handlePreparedTimeout(child)),
      PREPARED_TIMEOUT_MS,
    );
  }

  async #handleMessage(
    child: ManagedChild,
    message: ServiceLauncherChildMessage,
    receivedAt: number,
  ): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    if (message.type === "request-update") {
      await this.#handleUpdateRequest(child, message, receivedAt);
      return;
    }
    if (message.type === "migrating") {
      const pending = this.#state.update;
      if (
        child.role === "trial" &&
        pending?.status === "pending" &&
        pending.id === message.updateId
      ) {
        this.#armPreparedTimeout(child);
      }
      return;
    }
    await this.#handlePrepared(child, message.updateId);
  }

  async #handleUpdateRequest(
    child: ManagedChild,
    message: Extract<ServiceLauncherChildMessage, { readonly type: "request-update" }>,
    receivedAt: number,
  ): Promise<void> {
    // Replies have no request id. A late rejection could reach a subsequent retry.
    const reject = async (reason: string) => {
      if (performance.now() - receivedAt < UPDATE_REPLY_TIMEOUT_MS) {
        await sendMessage(child.process, { type: "update-rejected", reason }).catch(
          () => undefined,
        );
      }
    };
    if (child.role !== "active") {
      await reject("Only the active server can request an update.");
      return;
    }
    if (child.version !== this.#state.activeVersion) {
      await reject("The requesting server is not the selected active version.");
      return;
    }
    if (this.#state.update?.status === "pending") {
      await reject("Another server update is already pending.");
      return;
    }
    if (!isExactServiceVersion(message.targetVersion)) {
      await reject("The requested target is not an exact version.");
      return;
    }
    if (compareExactServiceVersions(message.targetVersion, child.version) <= 0) {
      await reject("Remote updates must select a newer server version.");
      return;
    }
    if (!NodePath.isAbsolute(message.dbPath)) {
      await reject("The requested database path is not absolute.");
      return;
    }
    if (!(await runtimeExists(this.#baseDir, message.targetVersion))) {
      await reject("The requested target runtime is missing or incomplete.");
      return;
    }
    // Failed checks must refuse updates rather than stop the server with unknown backup capacity.
    const backupBlocker = await databaseBackupBlocker(
      this.#baseDir,
      message.dbPath,
      this.#backupSpaceProbe,
      AbortSignal.timeout(
        Math.max(0, Math.ceil(UPDATE_SELECTION_BUDGET_MS - (performance.now() - receivedAt))),
      ),
    ).catch(
      (error: unknown) =>
        `Could not check that the database backup fits before updating: ${error instanceof Error ? error.message : String(error)}. The server was not stopped.`,
    );
    if (!child.process.connected) return;
    if (backupBlocker !== undefined) {
      await reject(backupBlocker);
      return;
    }

    const pending: PendingServiceUpdate = {
      id: NodeCrypto.randomUUID(),
      fromVersion: child.version,
      targetVersion: message.targetVersion,
      dbPath: message.dbPath,
      status: "pending",
    };
    const next: ServiceState = { ...this.#state, update: pending };
    try {
      await this.#selectState(next, receivedAt);
    } catch (error) {
      await reject(error instanceof Error ? error.message : String(error));
      return;
    }
    await sendMessage(child.process, { type: "update-accepted", updateId: pending.id }).catch(
      () => undefined,
    );
    this.#timer = setTimeout(() => this.#enqueue(() => this.#beginTrial(child)), HANDOFF_DELAY_MS);
  }

  async #beginTrial(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "active" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    // Anything thrown outside its own fallback still leaves the offline backup to run.
    const finishOnlineBackup = await startOnlineDatabaseBackup(
      this.#baseDir,
      pending,
      this.#stopSignal.signal,
      (line) => this.#log(line),
      this.#backupSpaceProbe,
    ).catch(() => undefined);
    this.#child = null;
    await this.#terminate(child.process);
    await finishOnlineBackup?.();
    await this.#startTrial(pending);
  }

  async #handlePrepared(child: ManagedChild, updateId: string): Promise<void> {
    const pending = this.#state.update;
    if (
      child.role !== "trial" ||
      pending?.status !== "pending" ||
      pending.id !== updateId ||
      pending.targetVersion !== child.version
    ) {
      if (child.role === "trial" && pending?.status === "pending") {
        await this.#returnToPrevious(pending, "rolled-back", "invalid-prepared", child);
        return;
      }
      throw new Error("Trial child reported prepared for an unexpected update.");
    }
    this.#clearTimer();
    const committed = terminalUpdate({ pending, status: "committed" });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.targetVersion,
      update: committed,
    };
    await this.#selectState(next);
    child.role = "active";
    // The commit is already durable, so answer before the cleanup: the trial waits only
    // 30 seconds for this reply, and dropping the backup can take longer than that.
    try {
      await sendMessage(child.process, { type: "committed", updateId: committed.id }).catch(
        () => undefined,
      );
    } finally {
      await this.#discardDatabaseBackup(committed.id).catch(() => undefined);
      await this.#repointServiceUnit(committed.targetVersion);
    }
  }

  // Selection is durable before this best-effort unit reconciliation.
  async #repointServiceUnit(version: string): Promise<void> {
    const unit = this.#serviceUnit;
    if (unit === undefined) return;
    try {
      const release = await acquireServiceSelectionLock(unit.path);
      try {
        // The installer writes state before the unit under this lease. Do not
        // acquire its state lease here: the installer takes that lease first.
        const selected = await readServiceState(this.#statePath);
        if (
          selected.activeVersion !== this.#state.activeVersion ||
          selected.update?.id !== this.#state.update?.id ||
          selected.update?.status !== this.#state.update?.status
        ) {
          return;
        }
        const contents = decodeServiceUnit(await NodeFSP.readFile(unit.path));
        const installedBaseDir = serviceUnitBaseDirOf(contents);
        const real = (dir: string) => NodeFSP.realpath(dir).catch(() => NodePath.resolve(dir));
        if (
          installedBaseDir === undefined ||
          (await real(installedBaseDir)) !== (await real(this.#baseDir))
        ) {
          return;
        }
        const launchAgent = launcherCopyServiceUnit(contents, version);
        if (launchAgent !== undefined) await refreshServiceLauncher(this.#baseDir, version);
        const repointed = launchAgent ?? repointServiceUnit(contents, version);
        if (repointed !== contents) {
          await replaceFileDurably(
            unit.path,
            unit.path.endsWith(".xml") ? encodeServiceTask(repointed) : repointed,
          );
        }
        // A previous rename may have succeeded before reload failed.
        await unit.reload();
      } finally {
        release();
      }
    } catch (error) {
      process.stderr.write(
        `[service-launcher] Could not point ${unit.path} at t3@${version}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  async #handlePreparedTimeout(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "trial" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    await this.#returnToPrevious(pending, "rolled-back", "prepared-timeout", child);
  }

  async #handleExit(
    child: ManagedChild,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    this.#child = null;
    if (code === STATE_DIR_OWNED_EXIT_CODE) {
      await this.#idleWhileStateDirOwned();
      return;
    }
    if (child.role === "trial") {
      this.#clearTimer();
      const pending = this.#state.update;
      if (pending?.status !== "pending") {
        throw new Error("Trial child exited without matching pending state.");
      }
      await this.#returnToPrevious(
        pending,
        "rolled-back",
        `candidate-exited:${String(code ?? signal ?? "unknown")}`,
      );
      return;
    }

    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      await this.#startTrial(pending);
      return;
    }
    if (
      await this.#deferForDiskSpace(() =>
        this.#startChild(child.version, "active", this.#state.update),
      )
    )
      return;
    throw new Error(`Active child exited unexpectedly (${String(code ?? signal ?? "unknown")}).`);
  }

  // Stay idle until the lock frees to avoid supervisor restart loops. A pending update resumes its
  // trial, since the other owner may have migrated the database past fromVersion. Exit 78 comes
  // before the child opens the database. The next trial decides whether the backup is still needed.
  async #idleWhileStateDirOwned(resume?: () => Promise<void>): Promise<void> {
    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      try {
        await markDatabaseBackup(databaseBackupDir(this.#baseDir, pending.id), OWNER_MARKER);
      } catch (error) {
        if (!isOutOfSpace(error)) throw error;
        this.#waitForDiskSpace(
          "No room to record that another server uses this T3 home during an update.",
          () => this.#idleWhileStateDirOwned(resume),
        );
        return;
      }
    }
    this.#releaseServing();
    this.#log(
      "[service-launcher] Another T3 Code server owns this T3 home. This service starts again once it stops.\n",
    );
    this.#stateDirFreeProbes = 0;
    // The interval also keeps Node alive: signal listeners alone do not.
    this.#timer = setInterval(
      () => this.#enqueue(() => this.#reclaimStateDir(resume)),
      this.#stateDirOwnerPollMs,
    );
  }

  async #reclaimStateDir(resume?: () => Promise<void>): Promise<void> {
    if (this.#stopRequested) {
      this.#clearTimer();
      return;
    }
    if (this.#timer === undefined || this.#child !== null) return;
    const owned = await stateDirOwned(this.#baseDir);
    // A stop during the probe clears the timer.
    if (this.#timer === undefined) return;
    // A relaunching desktop app frees the home for a few seconds; leave it that gap.
    this.#stateDirFreeProbes = owned ? 0 : this.#stateDirFreeProbes + 1;
    if (this.#stateDirFreeProbes < 2) return;
    this.#clearTimer();
    await this.#claimServing();
    this.#log("[service-launcher] The T3 home is free again. Starting the server.\n");
    const update = this.#state.update;
    if (resume !== undefined) await resume();
    else if (update?.status === "pending") await this.#startTrial(update);
    else await this.#startChild(this.#state.activeVersion, "active", update);
  }

  // Only a durable rollback can retire the snapshot from crash recovery.
  async #retainDatabaseBackup(updateId: string, reason: string): Promise<void> {
    const backupDir = databaseBackupDir(this.#baseDir, updateId);
    const retained = `${backupDir}.retained`;
    try {
      await NodeFSP.rename(backupDir, retained);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.#log(`[service-launcher] Could not mark ${backupDir} for cleanup after rollback.\n`);
      }
      return;
    }
    this.#log(
      `[service-launcher] Update failed (${reason}). Kept the pre-update database in ${retained} until the next update request.\n`,
    );
  }

  async #returnToPrevious(
    pending: PendingServiceUpdate,
    status: "rolled-back" | "failed",
    reason: string,
    child?: ManagedChild,
  ): Promise<void> {
    if (child !== undefined) {
      this.#child = null;
      await this.#terminate(child.process);
    }
    // A crash can leave a staged copy that holds the space the check below waits for.
    await stagedRestorePath(pending)
      .then(removeStagedRestore)
      .catch(() => undefined);
    const retry = () => this.#returnToPrevious(pending, status, reason);
    if (await this.#deferForDiskSpace(retry)) return;
    try {
      if (!(await restoreDatabaseBackup(this.#baseDir, pending, (line) => this.#log(line)))) {
        await this.#idleWhileStateDirOwned(retry);
        return;
      }
    } catch (error) {
      if (!isOutOfSpace(error)) throw error;
      this.#waitForDiskSpace(
        `No room to restore the database after a failed update: ${error instanceof Error ? error.message : String(error)}.`,
        retry,
      );
      return;
    }
    const outcome = terminalUpdate({ pending, status, reason });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.fromVersion,
      update: outcome,
    };
    await this.#selectState(next);
    await this.#retainDatabaseBackup(pending.id, reason);
    try {
      await this.#startChild(next.activeVersion, "active", outcome);
    } finally {
      await this.#repointServiceUnit(next.activeVersion);
    }
  }
}

/** Task Scheduler cannot set variables or redirect output, so a Windows task passes them as flags. */
export interface LauncherOptions {
  readonly baseDir?: string | undefined;
  readonly logFile?: string | undefined;
  readonly serviceUnit?: string | undefined;
}

export async function main(options: LauncherOptions = {}): Promise<void> {
  const baseDir = options.baseDir ?? process.env.T3CODE_HOME;
  if (baseDir === undefined || baseDir.trim() === "") {
    throw new Error("T3CODE_HOME is required by the T3 Code service launcher.");
  }
  const output =
    options.logFile === undefined ? undefined : NodeFS.openSync(options.logFile, "a", 0o600);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const windows = process.platform === "win32";
  let logTimer: NodeJS.Timeout | undefined;
  // A failed stderr write (ENOSPC on a redirected log) is emitted asynchronously; without a listener it is fatal.
  process.stderr.on("error", () => undefined);
  try {
    // What the service manager started the launcher with. It locates the unit; service.env
    // changes only what the server gets.
    const managerEnvironment = {
      ...process.env,
      T3CODE_HOME: baseDir,
      ...(options.serviceUnit === undefined ? {} : { [SERVICE_UNIT_ENV]: options.serviceUnit }),
    };
    const environment = await readServiceEnvironment(baseDir, managerEnvironment);
    const statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    const serviceUnit = await serviceUnitFromEnvironment(managerEnvironment);
    const contents =
      (await readStateContents(statePath)) ??
      (await recoverServiceState(baseDir, statePath, serviceUnit));
    let state = parseServiceState(contents);
    if (state === undefined) {
      state = adoptLegacyServiceState(contents);
      if (state === undefined) throw new Error("Service state is invalid or unsupported.");
      if (!(await runtimeExists(baseDir, state.activeVersion))) {
        throw new Error(`Selected t3@${state.activeVersion} runtime is missing or incomplete.`);
      }
    }
    const logPath = await serviceLogPath(options, serviceUnit);
    if (logPath !== undefined) {
      await boundServiceLog(logPath);
      logTimer = setInterval(
        () => void boundServiceLog(logPath),
        SERVICE_LOG_CHECK_INTERVAL_MS,
      ).unref();
    }
    const launcher = new Launcher(baseDir, state, {
      environment,
      ...(serviceUnit === undefined ? {} : { serviceUnit }),
      ...(output === undefined ? {} : { output }),
      ...(windows ? { lockPath: serviceLauncherLockPath(baseDir) } : {}),
    });
    // Ending a scheduled task kills its console host without a signal; the console read fails instead.
    const watchConsole = windows && process.stdin.isTTY === true;
    const onConsoleLost = () => void launcher.stop("SIGTERM");
    if (watchConsole) {
      process.stdin.on("error", () => undefined);
      process.stdin.once("close", onConsoleLost);
      process.stdin.resume();
    }
    try {
      await launcher.run();
    } finally {
      if (watchConsole) {
        process.stdin.off("close", onConsoleLost);
        process.stdin.destroy();
      }
    }
  } catch (cause) {
    if (output !== undefined) {
      NodeFS.writeSync(
        output,
        `[service-launcher] ${cause instanceof Error ? cause.message : String(cause)}\n`,
      );
    }
    // Agents the server left behind keep the console host, and so the task, running; ending it
    // lets the next repeating trigger start the service again.
    if (windows && options.serviceUnit !== undefined) {
      const taskName = serviceTaskName(process.env.USERDOMAIN ?? "", process.env.USERNAME ?? "");
      await runSchtasks("/End", "/TN", taskName).catch(() => undefined);
    }
    throw cause;
  } finally {
    clearInterval(logTimer);
    if (output !== undefined) NodeFS.closeSync(output);
  }
}
