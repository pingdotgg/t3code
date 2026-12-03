// @effect-diagnostics nodeBuiltinImport:off -- Low-allocation synchronous /proc reads and statfs require Node fs APIs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import type { HostMonitorMount } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  formatCommandLine,
  parsePasswd,
  parseProcDiskstatsBytes,
  parseProcMeminfoBytes,
  parseProcMountinfo,
  parseProcPidStatBytes,
  parseProcPidUidBytes,
  parseProcStatBytes,
  type HostSampleScope,
  type MountEntry,
  type MutablePidStat,
  type RawHostSample,
  type RawProcess,
  type RawVitals,
} from "./hostMonitor.logic.ts";

const INITIAL_READ_BUFFER_BYTES = 16_384;
const MAX_READ_BUFFER_BYTES = 1_048_576;
const MAX_CMDLINE_READ_BYTES = 8_192;
const PROCESS_BATCH_SIZE = 64;
const MOUNT_STAT_CONCURRENCY = 8;
const DEFAULT_CLOCK_TICKS = 100;
const DEFAULT_PAGE_SIZE = 4096;

export interface LinuxHostInfo {
  readonly procRoot: string;
  readonly clockTicks: number;
  readonly pageSize: number;
  readonly users: ReadonlyMap<number, string>;
}

export type HostSampler = (scope?: HostSampleScope) => Effect.Effect<RawHostSample>;

const getconf = Effect.fn("HostMonitor.getconf")(function* (name: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* spawner
    .string(ChildProcess.make("getconf", [name], { stdin: "ignore", stderr: "ignore" }))
    .pipe(
      Effect.timeout("2 seconds"),
      Effect.orElseSucceed(() => ""),
    );
  const value = Number(output.trim());
  return Number.isInteger(value) && value > 0 ? value : null;
});

export const resolveLinuxHostInfo = Effect.fn("HostMonitor.resolveLinuxHostInfo")(function* (
  procRoot = "/proc",
) {
  const fs = yield* FileSystem.FileSystem;
  const readOptional = (path: string) =>
    fs.readFileString(path).pipe(Effect.orElseSucceed(() => null));
  const [clockTicks, pageSize, passwd] = yield* Effect.all(
    [getconf("CLK_TCK"), getconf("PAGESIZE"), readOptional("/etc/passwd")],
    { concurrency: "unbounded" },
  );
  return {
    procRoot,
    clockTicks: clockTicks ?? DEFAULT_CLOCK_TICKS,
    pageSize: pageSize ?? DEFAULT_PAGE_SIZE,
    users: parsePasswd(passwd ?? ""),
  } satisfies LinuxHostInfo;
});

/**
 * Reuses one fixed `Buffer` across synchronous `/proc` reads, growing up to `MAX_READ_BUFFER_BYTES`
 * only when a larger file such as `mountinfo` exceeds the current capacity.
 */
class ReusableFileReader {
  buffer: Buffer;

  constructor(initialBytes = INITIAL_READ_BUFFER_BYTES) {
    this.buffer = Buffer.allocUnsafe(initialBytes);
  }

  private readRemaining(fd: number, startOffset: number, maxBytes: number): number {
    let offset = startOffset;
    while (offset < maxBytes) {
      if (offset === this.buffer.length) {
        const nextSize = Math.min(maxBytes, this.buffer.length * 2);
        if (nextSize <= this.buffer.length) break;
        const grown = Buffer.allocUnsafe(nextSize);
        this.buffer.copy(grown, 0, 0, offset);
        this.buffer = grown;
      }
      const toRead = Math.min(this.buffer.length - offset, maxBytes - offset);
      const bytesRead = NodeFS.readSync(fd, this.buffer, offset, toRead, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset;
  }

  readBytes(path: string, maxBytes = MAX_READ_BUFFER_BYTES): number {
    let fd: number;
    try {
      fd = NodeFS.openSync(path, NodeFS.constants.O_RDONLY);
    } catch {
      return -1;
    }
    try {
      return this.readRemaining(fd, 0, maxBytes);
    } catch {
      return -1;
    } finally {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors after read failure.
      }
    }
  }

  readString(path: string, maxBytes = MAX_READ_BUFFER_BYTES): string | null {
    const length = this.readBytes(path, maxBytes);
    return length < 0 ? null : this.buffer.toString("utf8", 0, length);
  }

  /**
   * Reads `/proc/<pid>/stat` directly into `out`. Most kernel stat lines fit in one `readSync`
   * ending with `\n`, avoiding an extra EOF read syscall while still falling back to a full EOF
   * loop for partial reads or files without a trailing newline.
   */
  readPidStat(path: string, out: MutablePidStat): boolean {
    let fd: number;
    try {
      fd = NodeFS.openSync(path, NodeFS.constants.O_RDONLY);
    } catch {
      return false;
    }
    try {
      const firstRead = NodeFS.readSync(fd, this.buffer, 0, this.buffer.length, null);
      if (firstRead <= 0) return false;
      if (
        firstRead < this.buffer.length &&
        this.buffer[firstRead - 1] === 0x0a &&
        parseProcPidStatBytes(this.buffer, firstRead, out)
      ) {
        return true;
      }
      const total = this.readRemaining(fd, firstRead, MAX_READ_BUFFER_BYTES);
      return parseProcPidStatBytes(this.buffer, total, out);
    } catch {
      return false;
    } finally {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function isPositivePidName(name: string): boolean {
  const length = name.length;
  if (length === 0) return false;
  let nonZero = false;
  for (let i = 0; i < length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 48 || code > 57) return false;
    if (code !== 48) nonZero = true;
  }
  return nonZero;
}

function readProcPidNamesSync(procRoot: string): string[] {
  let names: string[];
  try {
    names = NodeFS.readdirSync(procRoot);
  } catch {
    return [];
  }
  const pids: string[] = [];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]!;
    if (isPositivePidName(name)) pids.push(name);
  }
  return pids;
}

interface CachedKernelThread {
  readonly ino: number;
  readonly ctimeMs: number;
}

function statOptionalSync(path: string): NodeFS.Stats | undefined {
  try {
    return NodeFS.statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function readProcessStatOnlySync(
  reader: ReusableFileReader,
  stat: MutablePidStat,
  info: LinuxHostInfo,
  pidName: string,
): RawProcess | "kthread" | null {
  if (!reader.readPidStat(`${info.procRoot}/${pidName}/stat`, stat)) {
    return null;
  }
  if (stat.isKernelThread) {
    return "kthread";
  }
  const name = reader.buffer.toString("utf8", stat.nameStart, stat.nameEnd);
  const startTimeTicks = reader.buffer.toString("ascii", stat.startTicksStart, stat.startTicksEnd);
  return {
    pid: stat.pid,
    ppid: stat.ppid,
    startTimeTicks,
    uid: null,
    user: null,
    name,
    command: name,
    uptimeSeconds: null,
    cpuSeconds: (stat.utime + stat.stime) / info.clockTicks,
    rssBytes: stat.rssPages * info.pageSize,
  };
}

function readProcessFullSync(
  reader: ReusableFileReader,
  stat: MutablePidStat,
  info: LinuxHostInfo,
  pidName: string,
  systemUptimeSeconds: number | null,
): RawProcess | "kthread" | null {
  const base = `${info.procRoot}/${pidName}`;
  if (!reader.readPidStat(`${base}/stat`, stat)) {
    return null;
  }
  if (stat.isKernelThread) {
    return "kthread";
  }

  // Extract stat fields before reading status/cmdline overwrites the shared buffer.
  const statPid = stat.pid;
  const ppid = stat.ppid;
  const cpuSeconds = (stat.utime + stat.stime) / info.clockTicks;
  const rssBytes = stat.rssPages * info.pageSize;
  const name = reader.buffer.toString("utf8", stat.nameStart, stat.nameEnd);
  const startTimeTicks = reader.buffer.toString("ascii", stat.startTicksStart, stat.startTicksEnd);
  const startedSeconds = Number(startTimeTicks) / info.clockTicks;

  const statusLen = reader.readBytes(`${base}/status`);
  const uid = statusLen < 0 ? null : parseProcPidUidBytes(reader.buffer, statusLen);
  const cmdlineText = reader.readString(`${base}/cmdline`, MAX_CMDLINE_READ_BYTES);

  return {
    pid: statPid,
    ppid,
    startTimeTicks,
    uid,
    user: uid === null ? null : (info.users.get(uid) ?? String(uid)),
    name,
    command: formatCommandLine(cmdlineText ?? "", name),
    uptimeSeconds:
      systemUptimeSeconds === null ? null : Math.max(0, systemUptimeSeconds - startedSeconds),
    cpuSeconds,
    rssBytes,
  };
}

/**
 * One mount per device: the shortest-path mount that is a directory, so `/` leads its device and a
 * single-file bind mount such as `/etc/hosts` is skipped.
 */
const readMounts = Effect.fnUntraced(function* (entries: ReadonlyArray<MountEntry>) {
  const statDevice = Effect.fnUntraced(function* (candidates: ReadonlyArray<MountEntry>) {
    for (const entry of candidates) {
      const isDirectory = yield* Effect.promise(() =>
        NodeFSP.stat(entry.mountPoint)
          .then((info) => info.isDirectory())
          .catch(() => false),
      );
      if (!isDirectory) continue;
      const stats = yield* Effect.promise(() => NodeFSP.statfs(entry.mountPoint).catch(() => null));
      if (stats === null) continue;
      const totalBytes = stats.blocks * stats.bsize;
      if (!(totalBytes > 0)) continue;
      return {
        mountPoint: entry.mountPoint,
        device: entry.device,
        totalBytes,
        freeBytes: stats.bavail * stats.bsize,
        usedBytes: Math.max(0, totalBytes - stats.bfree * stats.bsize),
      } satisfies HostMonitorMount;
    }
    return null;
  });

  // `entries` comes shortest path first, so each device's list keeps that order.
  const byDevice = new Map<string, MountEntry[]>();
  for (const entry of entries) {
    const candidates = byDevice.get(entry.majorMinor);
    if (candidates === undefined) byDevice.set(entry.majorMinor, [entry]);
    else candidates.push(entry);
  }
  const mounts = yield* Effect.forEach(byDevice.values(), statDevice, {
    concurrency: MOUNT_STAT_CONCURRENCY,
  });
  return mounts
    .filter((mount) => mount !== null)
    .toSorted((left, right) => left.mountPoint.localeCompare(right.mountPoint));
});

/**
 * Builds a low-allocation Linux `/proc` sampler with a single reused read buffer. Idle scopes
 * skip `mountinfo`, `statfs`, `uptime`, `status`, and `cmdline`; active scopes read live process
 * metadata and mounts on every scan with no metadata cache. Callers must serialize invocations so
 * the shared buffer is never accessed concurrently.
 */
export function makeLinuxSampler(info: LinuxHostInfo): HostSampler {
  const reader = new ReusableFileReader();
  const scratchStat: MutablePidStat = {
    pid: 0,
    nameStart: 0,
    nameEnd: 0,
    ppid: 0,
    isKernelThread: false,
    utime: 0,
    stime: 0,
    startTicksStart: 0,
    startTicksEnd: 0,
    rssPages: 0,
  };
  const hostname = NodeOS.hostname();
  const fallbackCpuCount = NodeOS.availableParallelism();
  const fallbackTotalMem = NodeOS.totalmem();
  let kthreadCache = new Map<string, CachedKernelThread>();

  const statPath = `${info.procRoot}/stat`;
  const diskstatsPath = `${info.procRoot}/diskstats`;
  const meminfoPath = `${info.procRoot}/meminfo`;
  const uptimePath = `${info.procRoot}/uptime`;
  const mountinfoPath = `${info.procRoot}/self/mountinfo`;

  const readVitalsSync = (
    clock: Clock.Clock,
  ): { readonly vitals: RawVitals; readonly vitalsMonoMs: number } => {
    const statLen = reader.readBytes(statPath);
    const cpu =
      statLen < 0 ? { overall: null, cores: [] } : parseProcStatBytes(reader.buffer, statLen);
    const diskLen = reader.readBytes(diskstatsPath);
    const disk = diskLen < 0 ? null : parseProcDiskstatsBytes(reader.buffer, diskLen);
    // Record vitals time right after reading /proc/stat and /proc/diskstats.
    const vitalsMonoMs = Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
    const memLen = reader.readBytes(meminfoPath);
    const memory =
      memLen < 0
        ? { totalBytes: null, availableBytes: null, activeBytes: null, cacheBytes: null }
        : parseProcMeminfoBytes(reader.buffer, memLen);
    return {
      vitalsMonoMs,
      vitals: {
        hostname,
        platform: "linux",
        cpuCount: cpu.cores.length || fallbackCpuCount,
        cpu,
        memoryTotalBytes: memory.totalBytes ?? fallbackTotalMem,
        memoryAvailableBytes: memory.availableBytes,
        memoryActiveBytes: memory.activeBytes,
        memoryCacheBytes: memory.cacheBytes,
        disk,
      },
    };
  };

  const sampleFull = Effect.fnUntraced(function* (scope: Exclude<HostSampleScope, "vitalsOnly">) {
    const clock = yield* Clock.Clock;
    const includeVitals = scope === "fullIdle" || scope === "full";
    const includeMetadata =
      scope === "full" || scope === "processesOnly" || scope === "metadataOnly";
    const metadataOnly = scope === "metadataOnly";

    let vitals: RawVitals | null = null;
    let vitalsMonoMs: number | null = null;
    if (includeVitals) {
      const read = readVitalsSync(clock);
      vitals = read.vitals;
      vitalsMonoMs = read.vitalsMonoMs;
    }

    let mounts: ReadonlyArray<HostMonitorMount> | null = null;
    if (includeMetadata) {
      const mountinfoText = reader.readString(mountinfoPath);
      mounts = yield* readMounts(parseProcMountinfo(mountinfoText ?? ""));
    }

    let systemUptimeSeconds: number | null = null;
    if (includeMetadata) {
      const uptimeText = reader.readString(uptimePath);
      const uptime = Number(uptimeText?.trim().split(/\s+/)[0]);
      systemUptimeSeconds = Number.isFinite(uptime) ? uptime : null;
    }
    const pidNames = readProcPidNamesSync(info.procRoot);
    // Record process time after mount probing and right when reading /proc/<pid>/stat.
    const processesMonoMs = metadataOnly
      ? null
      : Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
    const processes: RawProcess[] = [];
    const nextKthreads = new Map<string, CachedKernelThread>();
    let batchReads = 0;
    for (let i = 0; i < pidNames.length; i += 1) {
      const pidName = pidNames[i]!;
      const cachedKthread = kthreadCache.get(pidName);
      if (cachedKthread !== undefined) {
        const dirStat = statOptionalSync(`${info.procRoot}/${pidName}`);
        if (
          dirStat !== undefined &&
          dirStat.ino === cachedKthread.ino &&
          dirStat.ctimeMs === cachedKthread.ctimeMs
        ) {
          nextKthreads.set(pidName, cachedKthread);
          continue;
        }
      }
      const proc = includeMetadata
        ? readProcessFullSync(reader, scratchStat, info, pidName, systemUptimeSeconds)
        : readProcessStatOnlySync(reader, scratchStat, info, pidName);
      if (proc === "kthread") {
        const dirStat = statOptionalSync(`${info.procRoot}/${pidName}`);
        if (dirStat !== undefined) {
          nextKthreads.set(pidName, { ino: dirStat.ino, ctimeMs: dirStat.ctimeMs });
        }
      } else if (proc !== null) {
        processes.push(proc);
      }
      batchReads += 1;
      if (batchReads >= PROCESS_BATCH_SIZE && i + 1 < pidNames.length) {
        batchReads = 0;
        // Yield to the event loop between batches so scans never stall request handling.
        yield* Effect.yieldNow;
      }
    }
    kthreadCache = nextKthreads;

    return {
      vitalsMonoMs,
      processesMonoMs,
      vitals,
      mounts,
      processes,
      hasMetadata: includeMetadata,
      ...(metadataOnly ? { metadataOnly: true } : {}),
    } satisfies RawHostSample;
  });

  const sample: HostSampler = (scope: HostSampleScope = "full") => {
    if (scope === "vitalsOnly") {
      return Effect.clockWith((clock) =>
        Effect.sync(() => {
          const { vitals, vitalsMonoMs } = readVitalsSync(clock);
          return {
            vitalsMonoMs,
            processesMonoMs: null,
            vitals,
            mounts: null,
            processes: null,
            hasMetadata: false,
          } satisfies RawHostSample;
        }),
      );
    }
    return sampleFull(scope);
  };

  return sample;
}
