// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem has no statfs query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import type { HostMonitorMount } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  parsePasswd,
  parseProcDiskstats,
  parseProcMeminfo,
  parseProcMountinfo,
  parseProcPidStat,
  parseProcPidUid,
  parseProcStat,
  formatCommandLine,
  type MountEntry,
  type RawHostSample,
  type RawProcess,
} from "./hostMonitor.logic.ts";

const PROCESS_READ_CONCURRENCY = 16;
const MOUNT_STAT_CONCURRENCY = 8;
const DEFAULT_CLOCK_TICKS = 100;
const DEFAULT_PAGE_SIZE = 4096;

export interface LinuxHostInfo {
  readonly procRoot: string;
  readonly clockTicks: number;
  readonly pageSize: number;
  readonly users: ReadonlyMap<number, string>;
}

type ReadOptional = (path: string) => Effect.Effect<string | null>;

/** Resolves to `null` on any read error: a process can exit or hide its files between calls. */
const makeReadOptional = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const readOptional: ReadOptional = (path) =>
    fs.readFileString(path).pipe(Effect.orElseSucceed(() => null));
  return readOptional;
});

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
  const readOptional = yield* makeReadOptional;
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

const readProcess = Effect.fnUntraced(function* (
  readOptional: ReadOptional,
  info: LinuxHostInfo,
  pid: number,
  systemUptimeSeconds: number | null,
) {
  const base = `${info.procRoot}/${pid}`;
  const statText = yield* readOptional(`${base}/stat`);
  const stat = statText === null ? null : parseProcPidStat(statText);
  if (stat === null || stat.isKernelThread) return null;
  const [statusText, cmdlineText] = yield* Effect.all(
    [readOptional(`${base}/status`), readOptional(`${base}/cmdline`)],
    { concurrency: "unbounded" },
  );
  const uid = statusText === null ? null : parseProcPidUid(statusText);
  const startedSeconds = Number(stat.startTimeTicks) / info.clockTicks;
  return {
    pid: stat.pid,
    ppid: stat.ppid,
    startTimeTicks: stat.startTimeTicks,
    uid,
    user: uid === null ? null : (info.users.get(uid) ?? String(uid)),
    name: stat.name,
    command: formatCommandLine(cmdlineText ?? "", stat.name),
    uptimeSeconds:
      systemUptimeSeconds === null ? null : Math.max(0, systemUptimeSeconds - startedSeconds),
    cpuSeconds: (stat.utime + stat.stime) / info.clockTicks,
    rssBytes: stat.rssPages * info.pageSize,
  } satisfies RawProcess;
});

/**
 * One mount per device: the shortest-path mount that is a directory, so `/` leads its device and a
 * single-file bind mount such as `/etc/hosts` is skipped.
 */
const readMounts = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  entries: ReadonlyArray<MountEntry>,
) {
  const statDevice = Effect.fnUntraced(function* (candidates: ReadonlyArray<MountEntry>) {
    for (const entry of candidates) {
      const isDirectory = yield* fs.stat(entry.mountPoint).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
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

export const makeLinuxSampler = Effect.fn("HostMonitor.makeLinuxSampler")(function* (
  info: LinuxHostInfo,
) {
  const fs = yield* FileSystem.FileSystem;
  const readOptional = yield* makeReadOptional;
  const listPids = fs.readDirectory(info.procRoot).pipe(
    Effect.map((names) => names.filter((name) => /^\d+$/.test(name)).map(Number)),
    Effect.orElseSucceed((): number[] => []),
  );
  return Effect.gen(function* () {
    const [statText, diskstatsText] = yield* Effect.all(
      [readOptional(`${info.procRoot}/stat`), readOptional(`${info.procRoot}/diskstats`)],
      { concurrency: "unbounded" },
    );
    // Rates use the time these counters were read, so slow mounts or many processes cannot skew them.
    const monoMs = Number((yield* Clock.monotonicTimeNanos) / 1_000_000n);
    const [meminfoText, uptimeText, mountinfoText, pids] = yield* Effect.all(
      [
        readOptional(`${info.procRoot}/meminfo`),
        readOptional(`${info.procRoot}/uptime`),
        readOptional(`${info.procRoot}/self/mountinfo`),
        listPids,
      ],
      { concurrency: "unbounded" },
    );
    const uptime = Number(uptimeText?.trim().split(/\s+/)[0]);
    const systemUptimeSeconds = Number.isFinite(uptime) ? uptime : null;
    const [mounts, processes] = yield* Effect.all(
      [
        readMounts(fs, parseProcMountinfo(mountinfoText ?? "")),
        Effect.forEach(pids, (pid) => readProcess(readOptional, info, pid, systemUptimeSeconds), {
          concurrency: PROCESS_READ_CONCURRENCY,
        }),
      ],
      { concurrency: "unbounded" },
    );
    const cpu = parseProcStat(statText ?? "");
    const memory = parseProcMeminfo(meminfoText ?? "");
    return {
      monoMs,
      hostname: NodeOS.hostname(),
      platform: "linux",
      cpuCount: cpu.cores.length || NodeOS.availableParallelism(),
      cpu,
      memoryTotalBytes: memory.totalBytes ?? NodeOS.totalmem(),
      memoryAvailableBytes: memory.availableBytes,
      memoryActiveBytes: memory.activeBytes,
      memoryCacheBytes: memory.cacheBytes,
      mounts,
      disk: diskstatsText === null ? null : parseProcDiskstats(diskstatsText),
      processes: processes.filter((process) => process !== null),
    } satisfies RawHostSample;
  });
});
