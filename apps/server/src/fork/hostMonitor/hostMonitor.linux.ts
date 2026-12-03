// @effect-diagnostics nodeBuiltinImport:off -- Low-allocation synchronous /proc reads and statfs require Node fs APIs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import type { HostMonitorMount } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  formatCommandLine,
  parsePasswd,
  parseProcAuxv,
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
const MAX_PID_READ_ATTEMPTS = 3;
const MOUNT_STAT_CONCURRENCY = 8;
const MOUNT_PROBE_TIMEOUT_MS = 1_000;
const MOUNT_PROBE_TIMEOUT = "1 second";
const MOUNT_STALL_GRACE_TIMEOUT = "250 millis";
const DEFAULT_CLOCK_TICKS = 100;
const DEFAULT_PAGE_SIZE = 4096;
const ARCH_64BIT = new Set(["x64", "arm64", "ppc64", "s390x", "riscv64", "loong64", "mips64el"]);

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
  const arch = yield* HostProcess.Architecture;
  const readOptional = (path: string) =>
    fs.readFileString(path).pipe(Effect.orElseSucceed(() => null));
  const readOptionalBytes = (path: string) =>
    fs.readFile(path).pipe(Effect.orElseSucceed(() => null));
  const [auxvBytes, passwd] = yield* Effect.all(
    [readOptionalBytes(`${procRoot}/self/auxv`), readOptional("/etc/passwd")],
    { concurrency: "unbounded" },
  );
  const auxv =
    auxvBytes === null
      ? { pageSize: null, clockTicks: null }
      : parseProcAuxv(auxvBytes, {
          wordBytes: ARCH_64BIT.has(arch) ? 8 : 4,
          littleEndian: NodeOS.endianness() === "LE",
        });
  const [clockTicks, pageSize] = yield* Effect.all(
    [
      auxv.clockTicks !== null ? Effect.succeed(auxv.clockTicks) : getconf("CLK_TCK"),
      auxv.pageSize !== null ? Effect.succeed(auxv.pageSize) : getconf("PAGESIZE"),
    ],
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
  /**
   * Reads `/proc/<pid>/status` and extracts the real UID. Most status files fit in one `readSync`
   * ending with `\n`, avoiding an extra EOF read syscall while falling back to a full EOF loop for
   * partial reads or files without a trailing newline.
   */
  readPidUid(path: string): number | null {
    let fd: number;
    try {
      fd = NodeFS.openSync(path, NodeFS.constants.O_RDONLY);
    } catch {
      return null;
    }
    try {
      const firstRead = NodeFS.readSync(fd, this.buffer, 0, this.buffer.length, null);
      if (firstRead <= 0) return null;
      if (firstRead < this.buffer.length && this.buffer[firstRead - 1] === 0x0a) {
        const uid = parseProcPidUidBytes(this.buffer, firstRead);
        if (uid !== null) return uid;
      }
      const total = this.readRemaining(fd, firstRead, MAX_READ_BUFFER_BYTES);
      return parseProcPidUidBytes(this.buffer, total);
    } catch {
      return null;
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

interface CachedPidIdentity {
  readonly ino: number;
  readonly ctimeMs: number;
  readonly startTimeTicks: string;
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

function matchesAsciiString(
  bytes: Uint8Array,
  start: number,
  end: number,
  expected: string,
): boolean {
  if (end - start !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[start + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function readProcessFullSync(
  reader: ReusableFileReader,
  stat: MutablePidStat,
  info: LinuxHostInfo,
  pidName: string,
  systemUptimeSeconds: number | null,
  cachedIdentity: CachedPidIdentity | undefined,
  nextPidIdentity: Map<string, CachedPidIdentity>,
): RawProcess | "kthread" | null {
  const base = `${info.procRoot}/${pidName}`;
  let expected = cachedIdentity;

  for (let attempt = 0; attempt < MAX_PID_READ_ATTEMPTS; attempt += 1) {
    let dirBeforeIno: number;
    let dirBeforeCtimeMs: number;
    if (expected !== undefined) {
      dirBeforeIno = expected.ino;
      dirBeforeCtimeMs = expected.ctimeMs;
    } else {
      const dirBefore = statOptionalSync(base);
      if (dirBefore === undefined) {
        return null;
      }
      dirBeforeIno = dirBefore.ino;
      dirBeforeCtimeMs = dirBefore.ctimeMs;
    }

    if (!reader.readPidStat(`${base}/stat`, stat)) {
      return null;
    }
    if (stat.isKernelThread) {
      return "kthread";
    }

    // If a cached identity's startTimeTicks no longer matches, PID was reused before this scan.
    if (
      expected !== undefined &&
      !matchesAsciiString(
        reader.buffer,
        stat.startTicksStart,
        stat.startTicksEnd,
        expected.startTimeTicks,
      )
    ) {
      expected = undefined;
      continue;
    }

    // Extract stat fields before reading status/cmdline overwrites the shared buffer.
    const statPid = stat.pid;
    const ppid = stat.ppid;
    const cpuSeconds = (stat.utime + stat.stime) / info.clockTicks;
    const rssBytes = stat.rssPages * info.pageSize;
    const name = reader.buffer.toString("utf8", stat.nameStart, stat.nameEnd);
    const startTimeTicks =
      expected !== undefined
        ? expected.startTimeTicks
        : reader.buffer.toString("ascii", stat.startTicksStart, stat.startTicksEnd);
    const startedSeconds = Number(startTimeTicks) / info.clockTicks;

    const uid = reader.readPidUid(`${base}/status`);
    const cmdlineText = reader.readString(`${base}/cmdline`, MAX_CMDLINE_READ_BYTES);

    // Confirm `/proc/<pid>` still belongs to the same process directory inode/ctime seen before
    // reading `stat` so a PID reuse window never mixes counters with a replacement's metadata.
    const dirAfter = statOptionalSync(base);
    if (dirAfter === undefined) {
      return null;
    }
    if (dirAfter.ino !== dirBeforeIno || dirAfter.ctimeMs !== dirBeforeCtimeMs) {
      expected = undefined;
      continue;
    }

    nextPidIdentity.set(
      pidName,
      expected !== undefined
        ? expected
        : { ino: dirAfter.ino, ctimeMs: dirAfter.ctimeMs, startTimeTicks },
    );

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
  return null;
}

type MountProbeResult =
  | { readonly kind: "ok"; readonly mount: HostMonitorMount }
  | { readonly kind: "skip" }
  | { readonly kind: "hung" }
  | { readonly kind: "deferred" };

interface InFlightMountProbe {
  promise: Promise<MountProbeResult>;
  phase: "stat" | "statfs" | "done";
  timedOut: boolean;
}

interface MountProbeState {
  readonly inFlight: Map<string, InFlightMountProbe>;
  readonly lastKnownMounts: Map<string, HostMonitorMount>;
  readonly slotWaiters: Set<() => void>;
  progressSeq: number;
}

function maxInFlightMountProbes(): number {
  const parsed = Number(process.env.UV_THREADPOOL_SIZE);
  const poolSize = Number.isInteger(parsed) && parsed > 0 ? Math.min(1024, parsed) : 4;
  // Keep libuv worker threads free for unrelated async I/O (at least 2 free on a 4-thread pool).
  return Math.max(1, Math.min(MOUNT_STAT_CONCURRENCY, poolSize - 2));
}

function notifySlotWaiters(probeState: MountProbeState): void {
  if (probeState.slotWaiters.size === 0) return;
  const waiters = [...probeState.slotWaiters];
  probeState.slotWaiters.clear();
  for (const wake of waiters) wake();
}

function countTimedOutInFlight(probeState: MountProbeState): number {
  let count = 0;
  for (const probe of probeState.inFlight.values()) {
    if (probe.timedOut) count += 1;
  }
  return count;
}

const awaitPromiseInterruptible = <A>(promise: Promise<A>): Effect.Effect<A> =>
  Effect.callback<A>((resume) => {
    let active = true;
    void promise.then((value) => {
      if (active) resume(Effect.succeed(value));
    });
    return Effect.sync(() => {
      active = false;
    });
  });

/**
 * Picks the shortest-path directory mount per device under one shared deadline (plus a short
 * poll-drain grace after main-thread stalls) and caps global in-flight probes below
 * `UV_THREADPOOL_SIZE` so frozen devices cannot stall sampling or starve unrelated async I/O.
 */
const readMounts = Effect.fnUntraced(function* (
  entries: ReadonlyArray<MountEntry>,
  probeState: MountProbeState,
) {
  // `entries` comes shortest path first, so each device's list keeps that order.
  const byDevice = new Map<string, MountEntry[]>();
  const activeMountPoints = new Set<string>();
  for (const entry of entries) {
    activeMountPoints.add(entry.mountPoint);
    const candidates = byDevice.get(entry.majorMinor);
    if (candidates === undefined) byDevice.set(entry.majorMinor, [entry]);
    else candidates.push(entry);
  }
  for (const path of probeState.lastKnownMounts.keys()) {
    if (!activeMountPoints.has(path)) {
      probeState.lastKnownMounts.delete(path);
    }
  }
  if (byDevice.size === 0) {
    return [];
  }

  const maxInFlight = maxInFlightMountProbes();
  const deadlineSignal = yield* Deferred.make<void>();
  let deadlineReached = false;
  const scanProbes = new Set<InFlightMountProbe>();

  const deadlineFiber = yield* Effect.gen(function* () {
    const wallStart = performance.now();
    yield* Effect.sleep(MOUNT_PROBE_TIMEOUT);
    // On real wall clock (not TestClock), allow one poll turn to drain already-completed libuv
    // callbacks after a main-thread stall; if probes progressed, allow one bounded grace window.
    if (performance.now() - wallStart >= MOUNT_PROBE_TIMEOUT_MS / 2) {
      const beforeDrain = probeState.progressSeq;
      yield* awaitPromiseInterruptible(new Promise<void>((resolve) => setImmediate(resolve)));
      if (probeState.progressSeq > beforeDrain) {
        yield* Effect.sleep(MOUNT_STALL_GRACE_TIMEOUT);
      }
    }
    deadlineReached = true;
    for (const probe of scanProbes) {
      if (probe.phase !== "done") {
        probe.timedOut = true;
      }
    }
    yield* Deferred.succeed(deadlineSignal, undefined);
  }).pipe(Effect.forkChild);

  const waitForSlotOrDeadline = (): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      if (deadlineReached) return Effect.succeed(false);
      if (probeState.inFlight.size < maxInFlight) return Effect.succeed(true);
      if (countTimedOutInFlight(probeState) >= maxInFlight) return Effect.succeed(false);
      return Effect.raceFirst(
        Deferred.await(deadlineSignal).pipe(Effect.as(false)),
        Effect.callback<boolean>((resume) => {
          const onRelease = () => {
            probeState.slotWaiters.delete(onRelease);
            resume(Effect.succeed(true));
          };
          probeState.slotWaiters.add(onRelease);
          return Effect.sync(() => {
            probeState.slotWaiters.delete(onRelease);
          });
        }),
      ).pipe(
        Effect.flatMap((gotWakeup) =>
          gotWakeup ? waitForSlotOrDeadline() : Effect.succeed(false),
        ),
      );
    });

  const acquireOrJoinProbe = (
    entry: MountEntry,
  ): Effect.Effect<InFlightMountProbe | "hung" | "deferred"> =>
    Effect.suspend(() => {
      const path = entry.mountPoint;
      const existing = probeState.inFlight.get(path);
      if (existing !== undefined) {
        if (existing.timedOut) return Effect.succeed("hung" as const);
        scanProbes.add(existing);
        return Effect.succeed(existing);
      }
      if (deadlineReached) return Effect.succeed("deferred" as const);
      if (probeState.inFlight.size >= maxInFlight) {
        return waitForSlotOrDeadline().pipe(
          Effect.flatMap((ready) =>
            ready ? acquireOrJoinProbe(entry) : Effect.succeed("deferred" as const),
          ),
        );
      }
      // libuv cannot cancel a started `stat`/`statfs`, so a path gets at most one in flight.
      const probe: InFlightMountProbe = {
        promise: Promise.resolve({ kind: "skip" }),
        phase: "stat",
        timedOut: false,
      };
      probeState.inFlight.set(path, probe);
      scanProbes.add(probe);
      probe.promise = (async (): Promise<MountProbeResult> => {
        let statInfo: NodeFS.Stats | null;
        try {
          statInfo = await NodeFSP.stat(path);
        } catch {
          statInfo = null;
        }
        if (probe.timedOut) {
          return { kind: "hung" };
        }
        if (statInfo === null || !statInfo.isDirectory()) {
          return { kind: "skip" };
        }
        probe.phase = "statfs";
        probeState.progressSeq += 1;
        let stats: NodeFS.StatsFs | null;
        try {
          stats = await NodeFSP.statfs(path);
        } catch {
          stats = null;
        }
        if (probe.timedOut) {
          return { kind: "hung" };
        }
        if (stats === null) {
          return { kind: "skip" };
        }
        const totalBytes = stats.blocks * stats.bsize;
        if (!(totalBytes > 0)) {
          return { kind: "skip" };
        }
        probeState.progressSeq += 1;
        return {
          kind: "ok",
          mount: {
            mountPoint: path,
            device: entry.device,
            totalBytes,
            freeBytes: stats.bavail * stats.bsize,
            usedBytes: Math.max(0, totalBytes - stats.bfree * stats.bsize),
          },
        };
      })().finally(() => {
        probe.phase = "done";
        probeState.inFlight.delete(path);
        notifySlotWaiters(probeState);
      });
      return Effect.succeed(probe);
    });

  const probeMount = (entry: MountEntry): Effect.Effect<MountProbeResult> =>
    acquireOrJoinProbe(entry).pipe(
      Effect.flatMap((acquired) => {
        if (acquired === "hung") return Effect.succeed({ kind: "hung" } satisfies MountProbeResult);
        if (acquired === "deferred") {
          return Effect.succeed({ kind: "deferred" } satisfies MountProbeResult);
        }
        return Effect.raceFirst(
          awaitPromiseInterruptible(acquired.promise),
          Deferred.await(deadlineSignal).pipe(
            Effect.as({ kind: "hung" } satisfies MountProbeResult),
          ),
        );
      }),
    );

  const statDevice = Effect.fnUntraced(function* (candidates: ReadonlyArray<MountEntry>) {
    for (const entry of candidates) {
      const probe = yield* probeMount(entry);
      if (probe.kind === "ok") {
        probeState.lastKnownMounts.set(entry.mountPoint, probe.mount);
        return probe.mount;
      }
      if (probe.kind === "hung") {
        probeState.lastKnownMounts.delete(entry.mountPoint);
        // Stop probing more bind mounts on a device whose probe is already hung or timed out.
        return null;
      }
      if (probe.kind === "deferred") {
        for (const candidate of candidates) {
          const cached = probeState.lastKnownMounts.get(candidate.mountPoint);
          if (cached !== undefined) return cached;
        }
        return null;
      }
      probeState.lastKnownMounts.delete(entry.mountPoint);
    }
    return null;
  });

  const mounts = yield* Effect.forEach(byDevice.values(), statDevice, {
    concurrency: maxInFlight,
  }).pipe(Effect.ensuring(Fiber.interrupt(deadlineFiber)));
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
  const mountProbeState: MountProbeState = {
    inFlight: new Map(),
    lastKnownMounts: new Map(),
    slotWaiters: new Set(),
    progressSeq: 0,
  };
  let kthreadCache = new Map<string, CachedKernelThread>();
  let pidIdentityCache = new Map<string, CachedPidIdentity>();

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
      mounts = yield* readMounts(parseProcMountinfo(mountinfoText ?? ""), mountProbeState);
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
    const nextPidIdentity = includeMetadata ? new Map<string, CachedPidIdentity>() : null;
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
        ? readProcessFullSync(
            reader,
            scratchStat,
            info,
            pidName,
            systemUptimeSeconds,
            pidIdentityCache.get(pidName),
            nextPidIdentity!,
          )
        : readProcessStatOnlySync(reader, scratchStat, info, pidName);
      if (proc === "kthread") {
        // Capture `/proc/<pid>` identity before confirming `PF_KTHREAD` is still set so a user
        // process reusing the PID after the initial `stat` read can never be cached as a kthread.
        const base = `${info.procRoot}/${pidName}`;
        const dirStat = statOptionalSync(base);
        if (
          dirStat !== undefined &&
          reader.readPidStat(`${base}/stat`, scratchStat) &&
          scratchStat.isKernelThread
        ) {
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
    if (nextPidIdentity !== null) {
      pidIdentityCache = nextPidIdentity;
    }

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
