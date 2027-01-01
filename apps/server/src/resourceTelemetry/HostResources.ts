// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import { hostCpuPercent, reportedCpuPercent } from "./hostCpu.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostDiskIoSnapshot,
  type HostDiskSnapshot,
  type HostGpuSnapshot,
  type HostNetworkSnapshot,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type HostPressureLevel,
  type HostPressureSevereSince,
  type HostProcessEntry,
  type HostResourcesSnapshot,
  CALM_HOST_PRESSURE,
  HOST_PRESSURE_KINDS,
  hostPressureRanking,
} from "@t3tools/contracts/resourceTelemetry";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { hasMacFullDiskAccess, isMacTccProtectedPath } from "@t3tools/shared/macFullDiskAccess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Config from "../config.ts";
import { fileSystemBlockSize } from "../fileSystemBlockSize.ts";
import { macAgentUsage } from "./Model.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import { readWindowsFixedDrivesNative, type WindowsFixedDrive } from "./windowsFixedDrives.ts";

export class HostResources extends Context.Service<
  HostResources,
  {
    readonly read: Effect.Effect<HostResourcesSnapshot>;
    /** Only for explicit storage operations. May access protected macOS volumes. */
    readonly readStorage: Effect.Effect<HostResourcesSnapshot>;
    readonly readWithGpu: Effect.Effect<HostResourcesSnapshot>;
    /** Lightweight instantaneous snapshot (1s cache) for Thread Details machine load. */
    readonly readLiveWithGpu: Effect.Effect<HostResourcesSnapshot>;
    /** High-frequency btop-grade snapshot (per-core CPU, temps, GPU sensors, disk/net I/O, processes). */
    readonly readDetailed: Effect.Effect<HostResourcesSnapshot>;
    /** Changes only; samples while someone listens. */
    readonly pressure: Stream.Stream<HostPressure>;
    /**
     * The latest pressure, sampling once when nobody listens. An `unmeasured` kind reads `none`
     * only because nothing here measures it.
     */
    readonly readPressure: Effect.Effect<
      HostPressure & { readonly unmeasured: ReadonlyArray<HostPressureKind> }
    >;
  }
>()("t3/resourceTelemetry/HostResources") {}

interface HostCpuSample {
  readonly speed?: number;
  readonly times: {
    readonly user: number;
    readonly nice: number;
    readonly sys: number;
    readonly idle: number;
    readonly irq: number;
  };
}

interface HostStatfsSample {
  readonly blocks: number;
  readonly bsize: number;
  readonly frsize?: number;
  readonly bavail: number;
}

type GpuReading = Pick<
  Awaited<ReturnType<typeof import("systeminformation").gpu>>[number],
  | "name"
  | "model"
  | "vendor"
  | "utilizationGpu"
  | "memoryUsed"
  | "memoryTotal"
  | "vram"
  | "vramDynamic"
  | "temperatureGpu"
  | "powerDraw"
  | "powerLimit"
  | "clockCore"
  | "clockMemory"
  | "fanSpeed"
>;

type CpuTempReading = Pick<
  Awaited<ReturnType<typeof import("systeminformation").cpuTemperature>>,
  "main" | "max"
>;

type MemReading = Pick<
  Awaited<ReturnType<typeof import("systeminformation").mem>>,
  "cached" | "buffcache" | "swaptotal" | "swapused"
>;

type FsStatsReading = Awaited<ReturnType<typeof import("systeminformation").fsStats>>;
type NetworkStatsReading = Awaited<ReturnType<typeof import("systeminformation").networkStats>>;
type ProcessesReading = Awaited<ReturnType<typeof import("systeminformation").processes>>;

export const HostSystemProbes = Context.Reference<{
  readonly statfs: (path: string) => Promise<HostStatfsSample>;
  readonly realpath: (path: string) => Promise<string>;
  readonly fullDiskAccess?: (homeDir: string, platform: NodeJS.Platform) => Promise<boolean>;
  readonly cpus: () => ReadonlyArray<HostCpuSample>;
  readonly totalmem: () => number;
  readonly freemem: () => number;
  readonly cpu: () => Promise<{ readonly manufacturer: string; readonly brand: string }>;
  readonly gpu: () => Promise<ReadonlyArray<GpuReading>>;
  readonly time: () => Promise<{ readonly uptime: number } | null>;
  readonly cpuTemperature?: () => Promise<CpuTempReading>;
  readonly mem?: () => Promise<MemReading>;
  readonly fsStats?: () => Promise<FsStatsReading>;
  readonly networkStats?: () => Promise<NetworkStatsReading>;
  readonly processes?: () => Promise<ProcessesReading>;
  readonly loadavg: () => ReadonlyArray<number>;
  readonly availableParallelism: () => number;
}>("t3/resourceTelemetry/HostResources/HostSystemProbes", {
  defaultValue: () => ({
    statfs: (path) => NodeFSP.statfs(path),
    realpath: (path) => NodeFSP.realpath(path),
    fullDiskAccess: (homeDir, platform) => hasMacFullDiskAccess(homeDir, platform),
    cpus: () => NodeOS.cpus(),
    totalmem: () => NodeOS.totalmem(),
    freemem: () => NodeOS.freemem(),
    cpu: async () => (await import("systeminformation")).cpu(),
    gpu: async () => (await import("systeminformation")).gpu(),
    time: async () => (await import("systeminformation")).time(),
    cpuTemperature: async () => (await import("systeminformation")).cpuTemperature(),
    mem: async () => (await import("systeminformation")).mem(),
    fsStats: async () => (await import("systeminformation")).fsStats(),
    networkStats: async () => (await import("systeminformation")).networkStats(),
    processes: async () => (await import("systeminformation")).processes(),
    loadavg: () => NodeOS.loadavg(),
    availableParallelism: () => NodeOS.availableParallelism(),
  }),
});

// The library's probes have no cancellation API. A timeout releases the caller
// but the next sample must not start another copy while that probe is still running.
function boundedHardwareProbe<T>(probe: () => Promise<T>) {
  let pending = false;
  return Effect.promise(async () => {
    if (pending) return undefined;
    pending = true;
    try {
      return await probe();
    } catch {
      return undefined;
    } finally {
      pending = false;
    }
  }).pipe(
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
}

function hardwareName(vendor: string, model: string) {
  const make = vendor.trim();
  const name = model.trim();
  const prefix = name.toLowerCase().startsWith(make.toLowerCase()) ? "" : make;
  return `${prefix} ${name}`.trim().slice(0, 128).trimEnd();
}

function finiteNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safeNonNegInt(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function gpuSnapshot(gpu: GpuReading, index: number): HostGpuSnapshot {
  const bytes = (mib: number | null | undefined) => {
    if (mib == null || mib < 0) return null;
    const value = Math.round(mib * 1024 ** 2);
    return Number.isSafeInteger(value) ? value : null;
  };
  const utilization = gpu.utilizationGpu;
  const total = bytes(gpu.memoryTotal) || (gpu.vramDynamic ? null : bytes(gpu.vram)) || null;
  const used = bytes(gpu.memoryUsed);
  const temperatureC = finiteNumber(gpu.temperatureGpu);
  const powerWatts = finiteNumber(gpu.powerDraw);
  const powerLimitWatts = finiteNumber(gpu.powerLimit);
  const clockCoreMhz = safeNonNegInt(gpu.clockCore);
  const clockMemoryMhz = safeNonNegInt(gpu.clockMemory);
  const fanRaw = finiteNumber(gpu.fanSpeed);
  const fanSpeedPercent =
    fanRaw !== null && fanRaw >= 0 && fanRaw <= 100 ? Math.round(fanRaw) : null;
  return {
    name: hardwareName(gpu.vendor, gpu.name?.trim() || gpu.model) || `GPU ${index + 1}`,
    utilization:
      typeof utilization === "number" && utilization >= 0 && utilization <= 100
        ? utilization / 100
        : null,
    usedMemoryBytes: used !== null && total !== null && used > total ? null : used,
    totalMemoryBytes: total,
    ...(temperatureC !== null ? { temperatureC: Math.round(temperatureC * 10) / 10 } : {}),
    ...(powerWatts !== null && powerWatts >= 0
      ? { powerWatts: Math.round(powerWatts * 10) / 10 }
      : {}),
    ...(powerLimitWatts !== null && powerLimitWatts > 0
      ? { powerLimitWatts: Math.round(powerLimitWatts * 10) / 10 }
      : {}),
    ...(clockCoreMhz !== null && clockCoreMhz > 0 ? { clockCoreMhz } : {}),
    ...(clockMemoryMhz !== null && clockMemoryMhz > 0 ? { clockMemoryMhz } : {}),
    ...(fanSpeedPercent !== null ? { fanSpeedPercent } : {}),
  };
}

function computePerCoreUtilization(
  before: ReadonlyArray<HostCpuSample> | null,
  after: ReadonlyArray<HostCpuSample>,
): ReadonlyArray<number> | undefined {
  if (!before || before.length !== after.length || after.length === 0) return undefined;
  const cores: Array<number> = [];
  for (let i = 0; i < after.length; i += 1) {
    const prev = before[i]!.times;
    const curr = after[i]!.times;
    const prevTotal = prev.user + prev.nice + prev.sys + prev.idle + prev.irq;
    const currTotal = curr.user + curr.nice + curr.sys + curr.idle + curr.irq;
    const totalDelta = currTotal - prevTotal;
    const idleDelta = curr.idle - prev.idle;
    if (totalDelta <= 0 || idleDelta < 0) {
      cores.push(0);
    } else {
      cores.push(Math.max(0, Math.min(1, 1 - idleDelta / totalDelta)));
    }
  }
  return cores;
}

function averageCpuFrequencyMhz(cpus: ReadonlyArray<HostCpuSample>): number | null {
  let sum = 0;
  let count = 0;
  for (const cpu of cpus) {
    if (typeof cpu.speed === "number" && Number.isFinite(cpu.speed) && cpu.speed > 0) {
      sum += cpu.speed;
      count += 1;
    }
  }
  return count > 0 ? Math.round(sum / count) : null;
}

function normalizeDiskIo(stats: FsStatsReading | undefined): HostDiskIoSnapshot | null {
  if (!stats) return null;
  const readBps = safeNonNegInt(stats.rx_sec);
  const writeBps = safeNonNegInt(stats.wx_sec);
  if (readBps === null && writeBps === null) return null;
  return {
    readBytesPerSec: readBps ?? 0,
    writeBytesPerSec: writeBps ?? 0,
  };
}

function normalizeNetworkStats(
  stats: NetworkStatsReading | undefined,
): ReadonlyArray<HostNetworkSnapshot> {
  if (!stats || stats.length === 0) return [];
  const rows: Array<HostNetworkSnapshot> = [];
  for (const entry of stats) {
    const iface = entry.iface?.trim();
    if (!iface || iface === "lo" || iface === "lo0") continue;
    const rxTotal = safeNonNegInt(entry.rx_bytes) ?? 0;
    const txTotal = safeNonNegInt(entry.tx_bytes) ?? 0;
    const rxSec = safeNonNegInt(entry.rx_sec) ?? 0;
    const txSec = safeNonNegInt(entry.tx_sec) ?? 0;
    rows.push({
      iface: iface.slice(0, 48),
      rxBytesPerSec: rxSec,
      txBytesPerSec: txSec,
      rxTotalBytes: rxTotal,
      txTotalBytes: txTotal,
    });
  }
  rows.sort(
    (a, b) =>
      b.rxBytesPerSec + b.txBytesPerSec - (a.rxBytesPerSec + a.txBytesPerSec) ||
      b.rxTotalBytes + b.txTotalBytes - (a.rxTotalBytes + a.txTotalBytes),
  );
  return rows.slice(0, 6);
}

function normalizeTopProcesses(
  procs: ProcessesReading | undefined,
  perCore: boolean,
): {
  readonly processCount?: number;
  readonly runningProcessCount?: number;
  readonly topProcesses: ReadonlyArray<HostProcessEntry>;
} {
  if (!procs || !Array.isArray(procs.list)) {
    return { topProcesses: [] };
  }
  const byCpu = [...procs.list].sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0)).slice(0, 12);
  const byMem = [...procs.list].sort((a, b) => (b.memRss ?? 0) - (a.memRss ?? 0)).slice(0, 12);
  const merged = new Map<number, (typeof procs.list)[number]>();
  for (const proc of [...byCpu, ...byMem]) {
    if (!merged.has(proc.pid)) merged.set(proc.pid, proc);
    if (merged.size >= 16) break;
  }
  const topProcesses: Array<HostProcessEntry> = [];
  for (const proc of merged.values()) {
    const pid = safeNonNegInt(proc.pid);
    const name = proc.name?.trim();
    if (pid === null || !name) continue;
    const cpuPercent =
      typeof proc.cpu === "number" && Number.isFinite(proc.cpu) && proc.cpu >= 0
        ? Math.round((perCore ? hostCpuPercent(proc.cpu) : reportedCpuPercent(proc.cpu)) * 10) / 10
        : 0;
    // systeminformation reports memRss in KiB.
    const memoryBytes = safeNonNegInt((proc.memRss ?? 0) * 1024) ?? 0;
    const user = proc.user?.trim();
    const state = proc.state?.trim();
    topProcesses.push({
      pid,
      name: name.slice(0, 64),
      ...(user ? { user: user.slice(0, 32) } : {}),
      cpuPercent,
      memoryBytes,
      ...(state ? { state: state.slice(0, 24) } : {}),
    });
  }
  const processCount = safeNonNegInt(procs.all);
  const runningProcessCount = safeNonNegInt(procs.running);
  return {
    ...(processCount !== null ? { processCount } : {}),
    ...(runningProcessCount !== null ? { runningProcessCount } : {}),
    topProcesses,
  };
}

// Linux CPU list syntax, as in Cpus_allowed_list: "0-3,8,10-11".
function parseCpuList(list: string): ReadonlySet<number> | null {
  const cpus = new Set<number>();
  for (const range of list.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(range.trim());
    if (!match) return null;
    for (let cpu = Number(match[1]); cpu <= Number(match[2] ?? match[1]); cpu++) cpus.add(cpu);
  }
  return cpus;
}

// os.cpus() compacts online CPUs, so its indices are not CPU ids; /proc/stat lines are keyed.
function pinnedCpu(stat: string, allowed: ReadonlySet<number>) {
  const cpu = { idle: 0, total: 0, count: 0, ids: "" };
  for (const [, id, fields] of stat.matchAll(/^cpu(\d+) (.+)$/gm)) {
    if (!allowed.has(Number(id))) continue;
    const counters = (fields ?? "").trim().split(/\s+/).map(Number);
    const at = (index: number) => counters[index] ?? 0;
    // user nice system idle iowait irq softirq steal
    const idle = at(3) + at(4);
    cpu.idle += idle;
    cpu.total += idle + at(0) + at(1) + at(2) + at(5) + at(6) + at(7);
    cpu.count++;
    cpu.ids += `${id},`;
  }
  return cpu.count > 0 ? cpu : null;
}

function readCpu(getCpus: () => ReadonlyArray<HostCpuSample>) {
  const cpus = getCpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length, ids: "" };
}

interface CpuLimit {
  /** CPUs the cgroup's cpu.max allows, and the cgroup's usage_usec. */
  readonly quota: number | null;
  readonly usage: number | null;
}

/** CPU time so far on the CPUs the server may use, and what its own cgroup has used of its quota. */
type CpuReading = ReturnType<typeof readCpu> &
  CpuLimit & {
    /** Cgroups above the server's that have a cpu.max, by path: their limit holds the server too. */
    readonly ancestors: ReadonlyMap<string, CpuLimit>;
    readonly at: number;
  };

/**
 * Share of CPU time idle between two readings. A cgroup at its quota has none left however idle
 * the host is, so the smallest share among the host, the server's cgroup and those above it counts.
 */
function cpuIdleBetween(before: CpuReading | null, after: CpuReading | null): number | null {
  if (
    before === null ||
    after === null ||
    after.at - before.at > CPU_SAMPLE_MAX_AGE_MS ||
    before.count !== after.count ||
    before.ids !== after.ids ||
    after.total <= before.total ||
    after.idle < before.idle
  ) {
    return null;
  }
  const elapsedMicros = (after.at - before.at) * 1000;
  const idleUnder = (earlier: CpuLimit | undefined, limit: CpuLimit) =>
    limit.quota === null ||
    limit.usage === null ||
    earlier === undefined ||
    earlier.usage === null ||
    elapsedMicros <= 0
      ? 1
      : 1 - (limit.usage - earlier.usage) / elapsedMicros / Math.min(limit.quota, after.count);
  return Math.max(
    0,
    Math.min(
      (after.idle - before.idle) / (after.total - before.total),
      idleUnder(before, after),
      ...Array.from(after.ancestors, ([path, limit]) =>
        idleUnder(before.ancestors.get(path), limit),
      ),
    ),
  );
}

function darwinAvailableMemory(output: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  const free = /^Pages free:\s+(\d+)\./m.exec(output)?.[1];
  const purgeable = /^Pages purgeable:\s+(\d+)\./m.exec(output)?.[1];
  const fileBacked = /^File-backed pages:\s+(\d+)\./m.exec(output)?.[1];
  if (!pageSize || !free || !purgeable || !fileBacked) return null;
  // Inactive pages include anonymous ones macOS must compress or swap before reuse; file-backed
  // already includes speculative pages, which vm_stat leaves out of free.
  const available = (Number(free) + Number(purgeable) + Number(fileBacked)) * Number(pageSize);
  return Number.isSafeInteger(available) && Number(pageSize) > 0 ? available : null;
}

/** A PSI file's `some` or `full` average over 10 or 60 s, in percent. */
function psiAverage(text: string, kind: "some" | "full", window: "avg10" | "avg60"): number | null {
  const value = new RegExp(`^${kind} .*\\b${window}=(\\d+(?:\\.\\d+)?)`, "m").exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

export interface PressureSample {
  /** Linux PSI avg10 percentages for memory: the host's, or the server cgroup's without the slice. */
  readonly memorySome: number | null;
  readonly memoryFull: number | null;
  readonly agentsMemoryFull: number | null;
  /** Linux available memory share: host MemAvailable/MemTotal, tightened by any server cgroup limit. */
  readonly memoryAvailableShare: number | null;
  /** macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
  readonly darwinMemoryLevel: number | null;
  /** Linux PSI avg60 percentages; a minute, so a build's burst is not an overload. */
  readonly cpuSome: number | null;
  readonly ioFull: number | null;
  /** One-minute load average per CPU, where PSI is missing. */
  readonly loadPerCpu: number | null;
  /** Share of CPU time idle since the previous sample. */
  readonly cpuIdle: number | null;
  readonly diskFreeBytes: number | null;
  readonly diskTotalBytes: number | null;
}

export interface PressureLevels {
  readonly memory: HostPressureLevel;
  readonly cpu: HostPressureLevel;
  readonly io: HostPressureLevel;
  readonly disk: HostPressureLevel;
}

export const CALM: PressureLevels = { memory: "none", cpu: "none", io: "none", disk: "none" };

const RANK = { none: 0, elevated: 1, severe: 2 } as const;
// A level is left only well below where it was entered, so it does not flicker.
const EXIT_RATIO = 0.4;
const SATURATED_CPU_IDLE = 0.1;
const SHORT_MEMORY_SHARE = 0.1;
const GiB = 1024 ** 3;

const worst = (levels: ReadonlyArray<HostPressureLevel>): HostPressureLevel =>
  levels.reduce((left, right) => (RANK[right] > RANK[left] ? right : left), "none");

function grade(
  previous: HostPressureLevel,
  value: number | null,
  elevated: number,
  severe: number,
): HostPressureLevel {
  if (value === null) return "none";
  const holds = (level: HostPressureLevel, threshold: number) =>
    value >= (RANK[previous] >= RANK[level] ? threshold * EXIT_RATIO : threshold);
  if (holds("severe", severe)) return "severe";
  return holds("elevated", elevated) ? "elevated" : "none";
}

const cpuPsiLevel = (previous: HostPressureLevel, cpuSome: number) =>
  grade(previous, cpuSome, 25, 60);

const cpuLoadLevel = (previous: HostPressureLevel, loadPerCpu: number) =>
  grade(previous, loadPerCpu, 1.5, 3);

/**
 * Waiting work counts as CPU overload only while the CPUs are nearly all busy, with the same
 * hysteresis. Load also counts disk waits, and host PSI also counts a cgroup outside T3 held at
 * its own cpu.max.
 */
function whileCpusBusy(
  previous: HostPressureLevel,
  level: HostPressureLevel,
  idle: number,
): HostPressureLevel {
  const busy = (at: HostPressureLevel) =>
    idle < (RANK[previous] >= RANK[at] ? SATURATED_CPU_IDLE / EXIT_RATIO : SATURATED_CPU_IDLE);
  if (level === "severe" && busy("severe")) return "severe";
  return level !== "none" && busy("elevated") ? "elevated" : "none";
}

function diskLevel(previous: HostPressureLevel, free: number, total: number): HostPressureLevel {
  const below = (level: HostPressureLevel, limit: number) =>
    free < (RANK[previous] >= RANK[level] ? limit * 1.25 : limit);
  if (below("severe", Math.min(5 * GiB, total * 0.05))) return "severe";
  return below("elevated", Math.min(20 * GiB, total * 0.15)) ? "elevated" : "none";
}

/**
 * `full` means every task waited. The agents slice is throttled first, so it gets looser
 * thresholds. Host PSI also rises for a cgroup outside T3 stalled at its own limit, so it counts
 * only while memory is short. An unreadable kind keeps its level.
 */
export function nextPressureLevels(
  previous: PressureLevels,
  sample: PressureSample,
): PressureLevels {
  const memoryRead =
    sample.memorySome !== null ||
    sample.memoryFull !== null ||
    sample.agentsMemoryFull !== null ||
    sample.darwinMemoryLevel !== null;
  // No hysteresis: a raised memory level must not hold this gate open.
  const hostMemoryCounts =
    sample.memoryAvailableShare === null || sample.memoryAvailableShare < SHORT_MEMORY_SHARE;
  const memory = memoryRead
    ? worst([
        hostMemoryCounts
          ? grade(previous.memory, sample.memorySome, 10, Number.POSITIVE_INFINITY)
          : "none",
        hostMemoryCounts ? grade(previous.memory, sample.memoryFull, 2, 10) : "none",
        grade(previous.memory, sample.agentsMemoryFull, 5, 20),
        sample.darwinMemoryLevel === null
          ? "none"
          : sample.darwinMemoryLevel >= 4
            ? "severe"
            : sample.darwinMemoryLevel >= 2
              ? "elevated"
              : "none",
      ])
    : previous.memory;
  const cpu =
    sample.cpuSome !== null
      ? sample.cpuIdle === null
        ? cpuPsiLevel(previous.cpu, sample.cpuSome)
        : whileCpusBusy(previous.cpu, cpuPsiLevel(previous.cpu, sample.cpuSome), sample.cpuIdle)
      : sample.loadPerCpu !== null && sample.cpuIdle !== null
        ? whileCpusBusy(previous.cpu, cpuLoadLevel(previous.cpu, sample.loadPerCpu), sample.cpuIdle)
        : previous.cpu;
  const io = sample.ioFull === null ? previous.io : grade(previous.io, sample.ioFull, 10, 30);
  const disk =
    sample.diskFreeBytes === null || sample.diskTotalBytes === null
      ? previous.disk
      : diskLevel(previous.disk, sample.diskFreeBytes, sample.diskTotalBytes);
  return { memory, cpu, io, disk };
}

const PRESSURE_INTERVAL = "5 seconds";
const MAC_MEMORY_WARNING_BYTES = 8 * 1024 ** 3;
// Sampling stops while nobody listens; after a longer gap a problem may have cleared and returned.
const EPISODE_GAP_MS = 30_000;
const MAX_UNREAD_PRESSURE_SAMPLES = 6;
const HEAVIEST_AGENT_COUNT = 3;
const CPU_SAMPLE_MAX_AGE_MS = 30_000;
// Below a quarter core is idle noise (keepalives, epoll wakeups), not CPU overload.
const MIN_REPORTED_CPU_CORES = 0.25;

/** Up to about an eighth coarser, so ordinary growth does not push an update every sample. */
function roundCoarsely(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const step = 2 ** Math.max(20, Math.floor(Math.log2(bytes)) - 3);
  return Math.ceil(bytes / step) * step;
}

/** Half a core below two cores, whole cores above; below a quarter core reads as 0. */
function roundCores(cores: number): number {
  if (!Number.isFinite(cores) || cores < MIN_REPORTED_CPU_CORES) return 0;
  return cores < 2 ? Math.round(cores * 2) / 2 : Math.round(cores);
}

/** Ranked by exact size: rounding first would tie close agents and could drop the largest. */
function heaviestAgents(
  agents: ReadonlyArray<HostPressureAgent>,
  by: "memory" | "cpu",
): ReadonlyArray<HostPressureAgent> {
  const size = (agent: HostPressureAgent) =>
    by === "memory" ? agent.memoryBytes : (agent.cpuCores ?? 0);
  const included = (agent: HostPressureAgent) =>
    by === "memory" ? agent.memoryBytes > 0 : (agent.cpuCores ?? 0) >= MIN_REPORTED_CPU_CORES;
  return agents
    .filter(included)
    .toSorted((left, right) => size(right) - size(left))
    .slice(0, HEAVIEST_AGENT_COUNT)
    .map((agent) => ({
      ...agent,
      memoryBytes: roundCoarsely(agent.memoryBytes),
      cpuCores: agent.cpuCores === null ? null : roundCores(agent.cpuCores),
    }));
}

const CGROUP_ROOT = "/sys/fs/cgroup";
const MAX_REPORTED_DISKS = 16;
// Node's default libuv threadpool has 4 workers; cap uncancelable native FS probes at 2 primary
// (for baseDir + worktreesDir) + 1 optional so stalled mounts never starve pressure checks or `/proc` I/O.
const MAX_IN_FLIGHT_PRIMARY_PROBES = 2;
const MAX_IN_FLIGHT_OPTIONAL_PROBES = 1;

export interface DiscoveredMount {
  readonly mount: string;
  readonly label?: string;
  readonly isT3Storage: boolean;
  readonly isWslDrive?: boolean;
}

const LINUX_STORAGE_FS_TYPES = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "vfat",
  "exfat",
  "ntfs",
  "ntfs3",
  "fuseblk",
  "bcachefs",
  "apfs",
  "hfs",
  "hfsplus",
  "ufs",
  "nilfs2",
]);

const LINUX_IGNORED_MOUNT_PREFIXES = [
  "/boot",
  "/efi",
  "/recovery",
  "/snap",
  "/dev",
  "/proc",
  "/sys",
  "/run",
  "/etc",
  "/usr",
  "/var/lib/docker",
  "/var/lib/containers",
  "/var/lib/kubelet",
  "/var/lib/snapd",
  "/var/snap",
] as const;

const unescapeMountField = (value: string) =>
  value.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

const normalizePosixPath = (path: string) =>
  path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") : path;

const posixPathContains = (parent: string, target: string) => {
  const base = normalizePosixPath(parent);
  const child = normalizePosixPath(target);
  return base === "/" || child === base || child.startsWith(`${base}/`);
};

const linuxMountDedupKey = (
  majorMinor: string,
  fsType: string,
  mountSource: string,
  mountPoint: string,
) => {
  if (majorMinor && (!majorMinor.startsWith("0:") || fsType === "9p")) return `dev:${majorMinor}`;
  if (mountSource.startsWith("/dev/")) return `src:${mountSource}`;
  return `mount:${mountPoint}`;
};

const prefersMountCandidate = (
  candidate: { readonly mount: string; readonly root: string },
  current: { readonly mount: string; readonly root: string },
) => {
  if ((candidate.mount === "/") !== (current.mount === "/")) return candidate.mount === "/";
  if ((candidate.root === "/") !== (current.root === "/")) return candidate.root === "/";
  if (candidate.mount.length !== current.mount.length) {
    return candidate.mount.length < current.mount.length;
  }
  return candidate.mount < current.mount;
};

/**
 * Local storage mounts from Linux `/proc/self/mountinfo`, deduplicated across bind mounts and
 * btrfs subvolumes. Matches `t3Dirs` before deduplicating so a bind mount such as
 * `~/.t3 -> /work/.t3` maps back to `/work`.
 */
export function parseLinuxMounts(
  mountInfo: string,
  t3Dirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  interface RawLinuxMount {
    readonly mount: string;
    readonly root: string;
    readonly fsType: string;
    readonly source: string;
    readonly options: ReadonlyArray<string>;
    readonly isWslDrive: boolean;
    readonly key: string;
  }

  const visibleByMount = new Map<string, RawLinuxMount>();
  for (const line of mountInfo.split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator === -1) continue;
    const majorMinor = fields[2] ?? "";
    const root = unescapeMountField(fields[3] ?? "");
    const mount = normalizePosixPath(unescapeMountField(fields[4] ?? ""));
    if (!mount.startsWith("/")) continue;
    const options = (fields[5] ?? "").split(",");
    const fsType = fields[separator + 1] ?? "";
    const source = unescapeMountField(fields[separator + 2] ?? "");
    const superOptions = (fields[separator + 3] ?? "").split(/[,;]/);
    visibleByMount.set(mount, {
      mount,
      root,
      fsType,
      source,
      options,
      isWslDrive:
        fsType === "drvfs" ||
        (fsType === "9p" &&
          superOptions.includes("aname=drvfs") &&
          superOptions.some((option) => /^path=[A-Za-z]:\\?$/.test(option))),
      key: linuxMountDedupKey(majorMinor, fsType, source, mount),
    });
  }
  const visible = [...visibleByMount.values()];

  const t3Keys = new Set<string>();
  for (const dir of t3Dirs) {
    let deepest: RawLinuxMount | null = null;
    for (const entry of visible) {
      if (!posixPathContains(entry.mount, dir)) continue;
      if (deepest === null || entry.mount.length > deepest.mount.length) deepest = entry;
    }
    if (deepest !== null) t3Keys.add(deepest.key);
  }

  const kept = new Map<string, RawLinuxMount>();
  for (const entry of visible) {
    if (!LINUX_STORAGE_FS_TYPES.has(entry.fsType) && !entry.isWslDrive) continue;
    if (/^\/dev\/(?:loop|zram|ram|sr)\d*/.test(entry.source)) continue;
    if (entry.options.includes("ro") && entry.mount !== "/") continue;
    const isT3 = t3Keys.has(entry.key);
    if (
      !isT3 &&
      !posixPathContains("/run/media", entry.mount) &&
      LINUX_IGNORED_MOUNT_PREFIXES.some((prefix) => posixPathContains(prefix, entry.mount))
    ) {
      continue;
    }
    const existing = kept.get(entry.key);
    if (existing === undefined || prefersMountCandidate(entry, existing)) {
      kept.set(entry.key, entry);
    }
  }

  return [...kept.values()].map((entry) => ({
    mount: entry.mount,
    isT3Storage: t3Keys.has(entry.key),
    ...(entry.isWslDrive ? { isWslDrive: true } : {}),
  }));
}

const darwinMountDedupKey = (device: string, fsType: string) => {
  if (fsType === "apfs") {
    const container = /^\/dev\/(disk\d+)s\d+/.exec(device)?.[1];
    if (container) return `apfs:${container}`;
  }
  return device;
};

/**
 * Local storage mounts from macOS `/sbin/mount`. Excludes `nobrowse` system/simulator volumes
 * and read-only disk images, and collapses volumes that share an APFS container.
 */
export function parseDarwinMounts(
  output: string,
  t3Dirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  interface RawDarwinMount {
    readonly device: string;
    readonly mount: string;
    readonly fsType: string;
    readonly flags: ReadonlySet<string>;
    readonly key: string;
  }

  const parsed: Array<RawDarwinMount> = [];
  for (const line of output.split("\n")) {
    const match = /^(.+?) on (\/.*) \(([^()]+)\)$/.exec(line.trim());
    if (!match) continue;
    const device = match[1]!;
    const mount = normalizePosixPath(match[2]!);
    const parts = match[3]!.split(",").map((part) => part.trim());
    const fsType = parts[0] ?? "";
    const flags = new Set(parts.slice(1));
    parsed.push({
      device,
      mount,
      fsType,
      flags,
      key: darwinMountDedupKey(device, fsType),
    });
  }

  const t3Keys = new Set<string>();
  for (const dir of t3Dirs) {
    let deepest: RawDarwinMount | null = null;
    for (const entry of parsed) {
      if (!posixPathContains(entry.mount, dir)) continue;
      if (deepest === null || entry.mount.length > deepest.mount.length) deepest = entry;
    }
    if (deepest !== null) t3Keys.add(deepest.key);
  }

  const kept = new Map<string, RawDarwinMount>();
  for (const entry of parsed) {
    if (!entry.device.startsWith("/dev/")) continue;
    if (!entry.flags.has("local")) continue;
    if (entry.flags.has("nobrowse")) continue;
    if (entry.flags.has("read-only") && entry.mount !== "/") continue;
    const isT3 = t3Keys.has(entry.key);
    if (entry.mount !== "/" && !entry.mount.startsWith("/Volumes/") && !isT3) continue;
    const existing = kept.get(entry.key);
    if (
      existing === undefined ||
      prefersMountCandidate({ mount: entry.mount, root: "/" }, { mount: existing.mount, root: "/" })
    ) {
      kept.set(entry.key, entry);
    }
  }

  return [...kept.values()].map((entry) => {
    const volumeName = entry.mount.startsWith("/Volumes/")
      ? entry.mount.slice("/Volumes/".length).trim()
      : "";
    return {
      mount: entry.mount,
      ...(volumeName ? { label: volumeName } : {}),
      isT3Storage: t3Keys.has(entry.key),
    };
  });
}

const windowsDriveLetter = (path: string) => /^([A-Za-z]):/.exec(path.trim())?.[1]?.toUpperCase();

function buildWindowsMounts(
  drives: ReadonlyArray<WindowsFixedDrive>,
  t3Dirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  const t3Letters = new Set<string>();
  for (const dir of t3Dirs) {
    const letter = windowsDriveLetter(dir);
    if (letter) t3Letters.add(letter);
  }
  const kept = new Map<string, DiscoveredMount>();
  for (const drive of drives) {
    const rawMount = drive.mount.trim();
    const rawLabel = drive.label.trim();
    if (!/^[A-Za-z]:\\?$/.test(rawMount)) continue;
    const letter = rawMount[0]!.toUpperCase();
    if (kept.has(letter)) continue;
    kept.set(letter, {
      mount: `${letter}:\\`,
      ...(rawLabel ? { label: rawLabel } : {}),
      isT3Storage: t3Letters.has(letter),
    });
  }
  return [...kept.values()];
}

/** Local fixed drives from PowerShell `[System.IO.DriveInfo]::GetDrives()` TSV output. */
function parseWindowsDrives(
  output: string,
  t3Dirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  const drives: Array<WindowsFixedDrive> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const tab = rawLine.indexOf("\t");
    const mount = (tab === -1 ? rawLine : rawLine.slice(0, tab)).trim();
    const label = tab === -1 ? "" : rawLine.slice(tab + 1).trim();
    drives.push({ mount, label });
  }
  return buildWindowsMounts(drives, t3Dirs);
}

function cgroupNumber(text: string, pattern: RegExp): number | null {
  const value = pattern.exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

/** What stopping a cgroup frees: its memory without the cache the kernel reclaims by itself. */
function cgroupHeldMemory(current: string, stat: string): number {
  const reclaimable =
    (cgroupNumber(stat, /^inactive_file (\d+)$/m) ?? 0) +
    (cgroupNumber(stat, /^active_file (\d+)$/m) ?? 0) +
    (cgroupNumber(stat, /^slab_reclaimable (\d+)$/m) ?? 0);
  // The files are read apart, and cache can shrink by gigabytes in between.
  return Math.max(
    cgroupNumber(stat, /^anon (\d+)$/m) ?? 0,
    (cgroupNumber(current, /^(\d+)$/m) ?? 0) - reclaimable,
  );
}

function parseCgroupMemoryLimit(text: string): number {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "max") return Infinity;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : Infinity;
}

/**
 * Where `/proc/self/mountinfo` mounts cgroup v2. systemd's hybrid layout keeps the v1 controllers
 * under `/sys/fs/cgroup` and mounts v2, the only one with per-cgroup PSI, at
 * `/sys/fs/cgroup/unified`.
 */
function cgroup2MountPoint(mountInfo: string): string {
  const mounts = [...mountInfo.matchAll(/^(?:\S+ ){4}(\S+) .* - cgroup2 /gm)].map((match) =>
    unescapeMountField(match[1]!),
  );
  return mounts.includes(CGROUP_ROOT) ? CGROUP_ROOT : (mounts[0] ?? CGROUP_ROOT);
}

const make = Effect.fn("makeHostResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const homeDirOption = yield* Effect.serviceOption(HostProcess.HomeDirectory);
  const homeDir = homeDirOption._tag === "Some" ? homeDirOption.value : NodeOS.homedir();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope.AgentScope;
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const probes = yield* HostSystemProbes;
  const config = yield* Config.ServerConfig;
  const scope = yield* Scope.Scope;
  const levels = yield* Ref.make(CALM);
  const severeSince = yield* Ref.make<HostPressureSevereSince>({});
  const macWarning = yield* Ref.make<{ since: number; lastSeen: number; critical: boolean } | null>(
    null,
  );
  const lastSampledAt = yield* Ref.make<number | null>(null);
  const unreadSamples = yield* Ref.make({ memory: 0, cpu: 0, io: 0, disk: 0 });
  const unmeasured = yield* Ref.make<ReadonlyArray<HostPressureKind>>([]);
  const lastHostCpu = yield* Ref.make<CpuReading | null>(null);
  const lastSnapshotCpu = yield* Ref.make<CpuReading | null>(null);
  const lastAgentCpu = yield* Ref.make<{
    readonly at: number;
    readonly usage: ReadonlyMap<string, number>;
  } | null>(null);

  const readFile = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));

  const cgroupRoot = yield* Effect.cached(
    readFile("/proc/self/mountinfo").pipe(Effect.map(cgroup2MountPoint)),
  );

  // cgroup v2 only; the server's own cgroup, which is `/` inside a container.
  const serverCgroup = Effect.gen(function* () {
    const path =
      platform === "linux"
        ? /^0::(\/.*)$/m.exec(yield* readFile("/proc/self/cgroup"))?.[1]
        : undefined;
    return path === undefined ? null : `${yield* cgroupRoot}${path.replace(/\/$/, "")}`;
  });

  const readCpuLimit = Effect.fnUntraced(function* (cgroup: string | null) {
    const cpuMax = cgroup
      ? /^(\d+) (\d+)$/.exec((yield* readFile(`${cgroup}/cpu.max`)).trim())
      : null;
    return {
      quota: cpuMax ? Number(cpuMax[1]) / Number(cpuMax[2]) : null,
      usage: cpuMax
        ? cgroupNumber(yield* readFile(`${cgroup}/cpu.stat`), /^usage_usec (\d+)$/m)
        : null,
    } satisfies CpuLimit;
  });

  const readServerCpu = Effect.fnUntraced(function* (
    cgroup: string | null,
    options?: { readonly ancestors: boolean },
  ) {
    // Affinity (cpuset) pins the server to some CPUs; idle CPUs outside it are of no use.
    const allowedCpus =
      platform === "linux"
        ? parseCpuList(
            /^Cpus_allowed_list:\s*(\S+)$/m.exec(yield* readFile("/proc/self/status"))?.[1] ?? "",
          )
        : null;
    const cpu =
      (allowedCpus ? pinnedCpu(yield* readFile("/proc/stat"), allowedCpus) : null) ??
      readCpu(probes.cpus);
    const ancestors = new Map<string, CpuLimit>();
    if (cgroup !== null && options?.ancestors) {
      const root = yield* cgroupRoot;
      for (
        let parent = cgroup.slice(0, cgroup.lastIndexOf("/"));
        parent.length >= root.length;
        parent = parent.slice(0, parent.lastIndexOf("/"))
      ) {
        const limit = yield* readCpuLimit(parent);
        if (limit.quota !== null) ancestors.set(parent, limit);
      }
    }
    return {
      ...cpu,
      ...(yield* readCpuLimit(cgroup)),
      ancestors,
      at: yield* Clock.currentTimeMillis,
    } satisfies CpuReading;
  });

  // libuv cannot cancel started `statfs`/`realpath` calls; keep separate bounded budgets for primary
  // T3 storage (2) and optional discovery (1) so total probes stay below libuv's 4-worker default.
  type StatfsResult = HostStatfsSample | null;
  const pendingStatfs = new Map<
    string,
    { readonly promise: Promise<StatfsResult>; timedOut: boolean }
  >();
  const pendingRealPath = new Set<string>();
  let inFlightPrimaryProbes = 0;
  let inFlightOptionalProbes = 0;

  const readDiskSpace = (directory: string, options?: { readonly optional?: boolean }) => {
    const optional = options?.optional === true;
    return Effect.suspend(() => {
      const existing = pendingStatfs.get(directory);
      if (existing !== undefined) {
        if (existing.timedOut) return Effect.succeed(null);
        return Effect.promise(() => existing.promise).pipe(
          Effect.timeoutOption("1 second"),
          Effect.map((stats) => (stats._tag === "Some" ? stats.value : null)),
        );
      }
      if (
        (optional && pendingRealPath.has(directory)) ||
        (optional
          ? inFlightOptionalProbes >= MAX_IN_FLIGHT_OPTIONAL_PROBES
          : inFlightPrimaryProbes >= MAX_IN_FLIGHT_PRIMARY_PROBES)
      ) {
        return Effect.succeed(null);
      }
      if (optional) inFlightOptionalProbes++;
      else inFlightPrimaryProbes++;
      // An unreadable volume is reported as unknown, not as an error.
      const entry = {
        promise: probes
          .statfs(directory)
          .catch(() => null)
          .finally(() => {
            pendingStatfs.delete(directory);
            if (optional) inFlightOptionalProbes--;
            else inFlightPrimaryProbes--;
          }),
        timedOut: false,
      };
      pendingStatfs.set(directory, entry);
      return Effect.promise(() => entry.promise).pipe(
        // A hung network mount must not hold the sample.
        Effect.timeoutOption("1 second"),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            entry.timedOut = true;
          }),
        ),
        Effect.map((stats) => {
          if (stats._tag === "None") {
            entry.timedOut = true;
            return null;
          }
          return stats.value;
        }),
      );
    }).pipe(
      Effect.map((stats) => {
        if (stats === null) return null;
        const blockSize = fileSystemBlockSize(stats);
        const total = Math.round(stats.blocks * blockSize);
        const free = Math.min(total, Math.max(0, Math.round(stats.bavail * blockSize)));
        if (!Number.isSafeInteger(total) || !Number.isSafeInteger(free) || total < 0 || free < 0) {
          return null;
        }
        return { free, total };
      }),
    );
  };

  const pickWorstDiskSpace = (
    previous: HostPressureLevel,
    volumes: ReadonlyArray<{ readonly free: number; readonly total: number } | null>,
  ) => {
    const rank = (volume: { readonly free: number; readonly total: number }) =>
      RANK[diskLevel(previous, volume.free, volume.total)];
    return volumes.reduce<{ readonly free: number; readonly total: number } | null>(
      (chosen, volume) =>
        volume !== null &&
        (chosen === null ||
          rank(volume) > rank(chosen) ||
          (rank(volume) === rank(chosen) && volume.free < chosen.free))
          ? volume
          : chosen,
      null,
    );
  };

  const t3DiskDirs = [...new Set([config.baseDir, config.worktreesDir])].filter(
    (dir) => platform !== "darwin" || !isMacTccProtectedPath(dir, homeDir),
  );

  // statfs follows symlinks. Even a harmless-looking worktree directory can lead into iCloud.
  const backgroundDiskDirs = platform === "darwin" ? ["/"] : t3DiskDirs;

  // The volume under the most pressure decides, so a severe small volume is not hidden by a larger one.
  const diskSpace = Effect.gen(function* () {
    const previous = (yield* Ref.get(levels)).disk;
    const volumes = yield* Effect.forEach(backgroundDiskDirs, (dir) => readDiskSpace(dir), {
      concurrency: MAX_IN_FLIGHT_PRIMARY_PROBES,
    });
    return pickWorstDiskSpace(previous, volumes);
  });

  const resolvedStorageDirs = new Map<string, string>();

  // Resolve symlinked storage dirs (e.g. `~/.t3 -> /work/.t3`) once per discovery TTL before matching mounts.
  const resolveStorageDir = (directory: string) =>
    Effect.promise<string | null>(() => {
      if (
        pendingRealPath.has(directory) ||
        pendingStatfs.has(directory) ||
        inFlightOptionalProbes >= MAX_IN_FLIGHT_OPTIONAL_PROBES
      ) {
        return Promise.resolve(null);
      }
      pendingRealPath.add(directory);
      inFlightOptionalProbes++;
      return probes
        .realpath(directory)
        .catch(() => null)
        .finally(() => {
          pendingRealPath.delete(directory);
          inFlightOptionalProbes--;
        });
    }).pipe(
      Effect.timeoutOption("500 millis"),
      Effect.map((result) => {
        if (result._tag === "Some" && result.value !== null) {
          resolvedStorageDirs.set(directory, result.value);
          return result.value;
        }
        return resolvedStorageDirs.get(directory) ?? directory;
      }),
    );

  const discoverSubprocessMounts = Effect.fn("HostResources.discoverMounts")(function* () {
    const resolvedDirs = yield* Effect.forEach(t3DiskDirs, resolveStorageDir, { concurrency: 1 });
    if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/sbin/mount", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      return parseDarwinMounts(output, resolvedDirs);
    }
    if (platform === "win32") {
      const nativeDrives = yield* readWindowsFixedDrivesNative();
      if (nativeDrives !== null) {
        return buildWindowsMounts(nativeDrives, resolvedDirs);
      }
      const output = yield* spawner
        .string(
          ChildProcess.make(
            windowsPowerShellPath(hostEnv),
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { \"$($_.Name)`t$($_.VolumeLabel)\" }",
            ],
            { stdin: "ignore", stderr: "ignore" },
          ),
        )
        .pipe(
          // Windows PowerShell often needs several seconds to cold-start.
          Effect.timeout("15 seconds"),
          Effect.orElseSucceed(() => ""),
        );
      return parseWindowsDrives(output, resolvedDirs);
    }
    return [] as ReadonlyArray<DiscoveredMount>;
  });

  // Cache subprocess discovery on macOS/Windows (short TTL when empty so a slow cold start recovers).
  const subprocessMountCache = yield* Cache.makeWith(
    (_key: "mounts") => discoverSubprocessMounts(),
    {
      capacity: 1,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.length > 0 && platform === "win32"
          ? Duration.minutes(5)
          : Duration.seconds(30),
    },
  );

  const discoverMounts = Effect.gen(function* () {
    if (platform === "linux") {
      // Read Linux mountinfo fresh so unmounted drives disappear immediately instead of probing their parent.
      const resolvedDirs = yield* Effect.forEach(t3DiskDirs, resolveStorageDir, { concurrency: 1 });
      return parseLinuxMounts(yield* readFile("/proc/self/mountinfo"), resolvedDirs);
    }
    // Await from a scope-owned fiber: the sample deadline would otherwise interrupt the lookup, so a
    // slow PowerShell start would never be cached and Windows would never list its other drives.
    const lookup = yield* Cache.get(subprocessMountCache, "mounts").pipe(Effect.forkIn(scope));
    return yield* Fiber.join(lookup);
  });

  const sampleDisks = Effect.fnUntraced(function* (fullDiskAccess: boolean) {
    const previous = (yield* Ref.get(levels)).disk;
    const primaryDirs = fullDiskAccess ? t3DiskDirs : backgroundDiskDirs;
    const primaryStats = yield* Effect.forEach(primaryDirs, (dir) => readDiskSpace(dir), {
      concurrency: MAX_IN_FLIGHT_PRIMARY_PROBES,
    });
    const disk = pickWorstDiskSpace(previous, primaryStats);
    const statsByPath = new Map(
      primaryDirs.map((dir, index) => [dir, primaryStats[index] ?? null]),
    );
    let mounts: ReadonlyArray<DiscoveredMount> = [];
    // Reserve primary slots for the pressure sample. Run optional discovery and mount probes
    // (T3-first) under one shared deadline so slow drives never starve pressure checks or the 5 s RPC.
    yield* Effect.gen(function* () {
      const discovered: ReadonlyArray<DiscoveredMount> =
        platform === "darwin" && !fullDiskAccess
          ? [{ mount: "/", isT3Storage: t3DiskDirs.length > 0 }]
          : yield* discoverMounts;
      mounts = [
        ...discovered.filter((entry) => entry.isT3Storage),
        ...discovered.filter((entry) => !entry.isT3Storage),
      ].slice(0, MAX_REPORTED_DISKS);
      const optionalMounts = mounts
        .filter((entry) => !statsByPath.has(entry.mount))
        .map((entry) => entry.mount);
      yield* Effect.forEach(
        optionalMounts,
        (mount) =>
          readDiskSpace(mount, { optional: true }).pipe(
            Effect.tap((stats) =>
              Effect.sync(() => {
                statsByPath.set(mount, stats);
              }),
            ),
          ),
        { concurrency: MAX_IN_FLIGHT_OPTIONAL_PROBES, discard: true },
      );
    }).pipe(Effect.timeoutOption(platform === "win32" ? "2 seconds" : "1500 millis"));
    const disks: Array<HostDiskSnapshot> = [];
    for (const entry of mounts) {
      const stats = statsByPath.get(entry.mount) ?? null;
      if (stats === null || stats.total <= 0) continue;
      disks.push({
        mount: entry.mount,
        ...(entry.label ? { label: entry.label } : {}),
        freeBytes: stats.free,
        totalBytes: stats.total,
        ...(entry.isT3Storage ? { isT3Storage: true } : {}),
        ...(entry.isWslDrive ? { isWslDrive: true } : {}),
      });
    }
    disks.sort((left, right) => {
      const t3Delta = Number(right.isT3Storage === true) - Number(left.isT3Storage === true);
      if (t3Delta !== 0) return t3Delta;
      if (right.totalBytes !== left.totalBytes) return right.totalBytes - left.totalBytes;
      return left.mount.localeCompare(right.mount);
    });
    return { disk, disks };
  });

  // Walk the cgroup and its ancestors so unconstrained systemd services still gate on host
  // MemAvailable, while memory-capped containers or slices gate on their tightest limit.
  const cgroupMemoryAvailableShare = Effect.fnUntraced(function* (
    cgroupPath: string,
    root: string,
  ) {
    let lowestShare: number | null = null;
    let hasLimit = false;
    for (
      let currentPath = cgroupPath;
      currentPath.length >= root.length;
      currentPath = currentPath.slice(0, currentPath.lastIndexOf("/"))
    ) {
      const limit = Math.min(
        parseCgroupMemoryLimit(yield* readFile(`${currentPath}/memory.high`)),
        parseCgroupMemoryLimit(yield* readFile(`${currentPath}/memory.max`)),
      );
      if (Number.isFinite(limit)) {
        hasLimit = true;
        if (limit === 0) return { hasLimit: true, availableShare: 0 };
        const current = cgroupNumber(yield* readFile(`${currentPath}/memory.current`), /^(\d+)$/m);
        if (current === null) return { hasLimit: true, availableShare: null };
        const inactive =
          cgroupNumber(yield* readFile(`${currentPath}/memory.stat`), /^inactive_file (\d+)$/m) ??
          0;
        const share = Math.max(0, limit - Math.max(0, current - inactive)) / limit;
        lowestShare = lowestShare === null ? share : Math.min(lowestShare, share);
      }
      if (currentPath === root || !currentPath.includes("/")) break;
    }
    return { hasLimit, availableShare: lowestShare };
  });

  // Untraced: it runs every few seconds while a client listens.
  const samplePressure = Effect.fnUntraced(function* () {
    const linux = platform === "linux";
    const root = linux ? yield* cgroupRoot : CGROUP_ROOT;
    const agents = linux ? yield* agentScope.controlGroups : undefined;
    // Without the agents slice, agents run in the server's cgroup (the container, in one), and
    // host PSI also counts other cgroups stalled at their own limits, so that cgroup's PSI counts.
    const serverCgroupPath = linux && agents === undefined ? yield* serverCgroup : null;
    const serverMemoryPsi =
      serverCgroupPath === null ? "" : yield* readFile(`${serverCgroupPath}/memory.pressure`);
    const memoryPsi = linux ? serverMemoryPsi || (yield* readFile("/proc/pressure/memory")) : "";
    const cpuPsi = linux ? yield* readFile("/proc/pressure/cpu") : "";
    // Host I/O PSI counts threads idling on io_uring (e.g. Ghostty) as stalled with the disk idle.
    const ioCgroup = agents === undefined ? serverCgroupPath : `${root}${agents.slice}`;
    const ioPsi = linux
      ? (ioCgroup === null ? "" : yield* readFile(`${ioCgroup}/io.pressure`)) ||
        (yield* readFile(`${root}/io.pressure`)) ||
        (yield* readFile("/proc/pressure/io"))
      : "";
    const agentsPsi =
      agents === undefined ? "" : yield* readFile(`${root}${agents.slice}/memory.pressure`);
    const cgroupMemory =
      serverCgroupPath !== null
        ? yield* cgroupMemoryAvailableShare(serverCgroupPath, root)
        : { hasLimit: false, availableShare: null };
    const meminfo = linux ? yield* readFile("/proc/meminfo") : "";
    const memoryAvailable = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
    const memoryTotal = /^MemTotal:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
    const hostAvailableShare =
      memoryAvailable === undefined || memoryTotal === undefined || Number(memoryTotal) === 0
        ? null
        : Number(memoryAvailable) / Number(memoryTotal);
    const memoryAvailableShare =
      cgroupMemory.hasLimit && cgroupMemory.availableShare === null
        ? null
        : cgroupMemory.availableShare !== null && hostAvailableShare !== null
          ? Math.min(cgroupMemory.availableShare, hostAvailableShare)
          : (cgroupMemory.availableShare ?? hostAvailableShare);
    // The running sidecar reads it: under pressure a newly spawned `sysctl` may never start.
    const darwinMemoryLevel =
      platform === "darwin"
        ? yield* nativeTelemetry.memoryPressureLevel.pipe(Effect.orElseSucceed(() => null))
        : null;
    const cpuSome = psiAverage(cpuPsi, "some", "avg60");
    // Windows reports a zero load average, which would read as calm.
    const loadPerCpu =
      cpuSome === null && platform !== "win32"
        ? probes.loadavg()[0]! / Math.max(1, probes.availableParallelism())
        : null;
    const previous = yield* Ref.get(levels);
    // Host PSI also counts tasks a cgroup outside T3 holds back at its own cpu.max, so a level it
    // would raise is checked against the CPUs and the quotas the server itself has.
    const cgroup =
      cpuSome !== null && cpuPsiLevel(previous.cpu, cpuSome) !== "none"
        ? yield* serverCgroup
        : undefined;
    // Load can far exceed busy CPUs (Linux counts disk waits; a swapping Mac read 9.6 on 8 cores
    // at 85% idle), so it means work waits for a CPU only while the CPUs are nearly all busy.
    let hostCpu =
      loadPerCpu !== null
        ? {
            ...readCpu(probes.cpus),
            quota: null,
            usage: null,
            ancestors: new Map<string, CpuLimit>(),
            at: yield* Clock.currentTimeMillis,
          }
        : cgroup !== undefined
          ? yield* readServerCpu(cgroup, { ancestors: true })
          : null;
    let cpuIdle = cpuIdleBetween(yield* Ref.get(lastHostCpu), hostCpu);
    if (cgroup !== undefined && cpuIdle === null) {
      // No recent reading to compare with, as on the first sample: take a second one now.
      const earlier = hostCpu;
      yield* Effect.sleep("200 millis");
      hostCpu = yield* readServerCpu(cgroup, { ancestors: true });
      cpuIdle = cpuIdleBetween(earlier, hostCpu);
    }
    yield* Ref.set(lastHostCpu, hostCpu);
    const disk = yield* diskSpace;
    const sample: PressureSample = {
      memorySome: psiAverage(memoryPsi, "some", "avg10"),
      memoryFull: psiAverage(memoryPsi, "full", "avg10"),
      agentsMemoryFull: psiAverage(agentsPsi, "full", "avg10"),
      memoryAvailableShare,
      darwinMemoryLevel,
      cpuSome,
      ioFull: psiAverage(ioPsi, "full", "avg60"),
      loadPerCpu,
      cpuIdle,
      diskFreeBytes: disk?.free ?? null,
      diskTotalBytes: disk?.total ?? null,
    };
    const unread = yield* Ref.updateAndGet(unreadSamples, (counts) => ({
      memory:
        sample.memorySome === null &&
        sample.memoryFull === null &&
        sample.agentsMemoryFull === null &&
        darwinMemoryLevel === null
          ? counts.memory + 1
          : 0,
      cpu: cpuSome === null && (loadPerCpu === null || cpuIdle === null) ? counts.cpu + 1 : 0,
      io: sample.ioFull === null ? counts.io + 1 : 0,
      disk: disk === null ? counts.disk + 1 : 0,
    }));
    const graded = nextPressureLevels(previous, sample);
    // Agents also stall on cache reclaim and huge-page compaction with plenty of memory left. Only
    // room under every limit rules out a shortage: an ancestor's cap can be tighter than the slice's.
    const stalledWithRoom =
      graded.memory !== "none" &&
      agents !== undefined &&
      sample.agentsMemoryFull !== null &&
      sample.memoryAvailableShare !== null &&
      sample.memoryAvailableShare >= SHORT_MEMORY_SHARE &&
      ((yield* cgroupMemoryAvailableShare(`${root}${agents.slice}`, root)).availableShare ?? 0) >=
        SHORT_MEMORY_SHARE;
    // A dead sidecar or a vanished mount must not leave a warning up long after it ended.
    const next = {
      memory:
        stalledWithRoom || unread.memory >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.memory,
      cpu: unread.cpu >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.cpu,
      io: unread.io >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.io,
      disk: unread.disk >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.disk,
    } satisfies PressureLevels;
    yield* Ref.set(levels, next);
    // A low load is calm however busy the CPUs are, so it needs no second CPU reading.
    const calmLoad = loadPerCpu !== null && cpuLoadLevel(previous.cpu, loadPerCpu) === "none";
    yield* Ref.set(
      unmeasured,
      HOST_PRESSURE_KINDS.filter(
        (kind) => next[kind] === "none" && unread[kind] > 0 && !(kind === "cpu" && calmLoad),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    const sampledBefore = yield* Ref.getAndSet(lastSampledAt, now);
    const unwatched = sampledBefore === null || now - sampledBefore > EPISODE_GAP_MS;
    const since = yield* Ref.updateAndGet(severeSince, (previous) =>
      Object.fromEntries(
        HOST_PRESSURE_KINDS.flatMap((kind) =>
          next[kind] === "severe"
            ? [[kind, (unwatched ? undefined : previous[kind]) ?? now] as const]
            : [],
        ),
      ),
    );

    // CPU use is a difference of two readings, so it is read every sample while the scopes exist.
    const cpuUsage = new Map(
      agents === undefined
        ? []
        : yield* Effect.forEach(agents.scopes, (scope) =>
            readFile(`${root}${scope.path}/cpu.stat`).pipe(
              Effect.map(
                (stat) => [scope.path, cgroupNumber(stat, /^usage_usec (\d+)$/m)] as const,
              ),
            ),
          ),
    );
    const previousCpu = yield* Ref.getAndSet(lastAgentCpu, {
      at: now,
      usage: new Map(
        [...cpuUsage].flatMap(([path, usage]) => (usage === null ? [] : [[path, usage] as const])),
      ),
    });
    const elapsedMicros =
      previousCpu === null || now - previousCpu.at > CPU_SAMPLE_MAX_AGE_MS
        ? null
        : (now - previousCpu.at) * 1000;
    const macMemory = platform === "darwin" && next.memory !== "none";
    const footprints =
      macMemory && nativeTelemetry.processFootprints
        ? yield* nativeTelemetry.processFootprints.pipe(Effect.orElseSucceed(() => []))
        : [];
    const appBytes = footprints.reduce((total, row) => total + (row.footprintBytes ?? 0), 0);
    const overLimit = appBytes > MAC_MEMORY_WARNING_BYTES;
    const roots = agentScope.processes?.roots;
    const macAgents = overLimit && roots?.size ? macAgentUsage(roots, footprints) : [];
    // One normal poll can be a blip. Two clear the dismissal even inside the episode gap.
    if (platform === "darwin" && previous.memory === "none" && next.memory === "none") {
      yield* Ref.set(macWarning, null);
    }
    const critical = next.memory === "severe";
    const warning = overLimit
      ? yield* Ref.updateAndGet(macWarning, (last) => ({
          since:
            !last || now - last.lastSeen > EPISODE_GAP_MS || (critical && !last.critical)
              ? now
              : last.since,
          lastSeen: now,
          critical,
        }))
      : null;
    const agentUsage =
      agents === undefined || (next.memory === "none" && next.cpu === "none")
        ? macAgents
        : yield* Effect.forEach(agents.scopes, (scope) =>
            Effect.all([
              readFile(`${root}${scope.path}/memory.current`),
              readFile(`${root}${scope.path}/memory.stat`),
            ]).pipe(
              Effect.map(([current, stat]): HostPressureAgent => {
                const usage = cpuUsage.get(scope.path);
                const before = previousCpu?.usage.get(scope.path);
                return {
                  threadId: scope.threadId === undefined ? null : ThreadId.make(scope.threadId),
                  agent: scope.agent,
                  memoryBytes: cgroupHeldMemory(current, stat),
                  cpuCores:
                    elapsedMicros === null ||
                    elapsedMicros <= 0 ||
                    usage === null ||
                    usage === undefined ||
                    before === undefined
                      ? null
                      : Math.max(0, usage - before) / elapsedMicros,
                };
              }),
            ),
          );
    const pressure = {
      ...next,
      ...(macMemory
        ? {
            macOSMemory: warning
              ? {
                  since: warning.since,
                  agentBytes:
                    macAgents.length === 0
                      ? null
                      : roundCoarsely(macAgents.reduce((sum, agent) => sum + agent.memoryBytes, 0)),
                }
              : null,
          }
        : {}),
      diskFreeBytes: next.disk === "none" || disk === null ? null : roundCoarsely(disk.free),
      severeSince: since,
    };
    return {
      ...pressure,
      heaviestAgents: heaviestAgents(agentUsage, hostPressureRanking(pressure)),
    } satisfies HostPressure;
  });

  const sample = Effect.fn("HostResources.sample")(function* (macFullDiskAccess?: boolean) {
    const cgroup = yield* serverCgroup;
    const lastCpu = yield* Ref.get(lastSnapshotCpu);
    let cpu = yield* readServerCpu(cgroup);
    let previousCpu = lastCpu ?? cpu;
    // Averaging since the last snapshot counts the bursts a 200 ms look would miss.
    if (lastCpu?.quota !== cpu.quota || cpuIdleBetween(lastCpu, cpu) === null) {
      previousCpu = cpu;
      yield* Effect.sleep("200 millis");
      cpu = yield* readServerCpu(cgroup);
    }
    const elapsedMicros = (cpu.at - previousCpu.at) * 1000;
    const totalDelta = cpu.total - previousCpu.total;
    const idleDelta = cpu.idle - previousCpu.idle;
    let cpuCount = cpu.count;
    const hostUtilization =
      previousCpu.count === cpu.count && totalDelta > 0 && idleDelta >= 0
        ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
        : null;
    let cpuUtilization = hostUtilization;
    if (cpu.quota !== null) {
      const capacity = Math.min(cpu.quota, cpu.count);
      cpuCount = Math.max(1, Math.floor(capacity));
      const cgroupIdle =
        previousCpu.usage !== null && cpu.usage !== null && elapsedMicros > 0
          ? capacity - (cpu.usage - previousCpu.usage) / elapsedMicros
          : null;
      // Agents can run in sibling cgroups (agentScope.ts), so a busy host still counts.
      const hostIdle = hostUtilization === null ? null : cpu.count * (1 - hostUtilization);
      const idle =
        cgroupIdle === null || hostIdle === null
          ? (cgroupIdle ?? hostIdle)
          : Math.min(cgroupIdle, hostIdle);
      cpuUtilization = idle === null ? null : Math.min(1, Math.max(0, 1 - idle / capacity));
    }

    let totalMemoryBytes = probes.totalmem();
    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let availableMemoryBytes = probes.freemem();
    if (platform === "linux") {
      const meminfo = yield* readFile("/proc/meminfo");
      const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
      if (available) availableMemoryBytes = Number(available) * 1024;
    } else if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/usr/bin/vm_stat", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      availableMemoryBytes = darwinAvailableMemory(output) ?? availableMemoryBytes;
    }
    // Agents in a slice outside the server's cgroup use host memory, not the server's memory.max.
    const agents = cgroup ? yield* agentScope.controlGroups : undefined;
    const agentsOutsideServer =
      agents !== undefined && !`${yield* cgroupRoot}${agents.slice}/`.startsWith(`${cgroup}/`);
    const memoryMax =
      cgroup && !agentsOutsideServer
        ? cgroupNumber(yield* readFile(`${cgroup}/memory.max`), /^(\d+)$/m)
        : null;
    const memoryCurrent =
      memoryMax === null
        ? null
        : cgroupNumber(yield* readFile(`${cgroup}/memory.current`), /^(\d+)$/m);
    // Without usage, a capped total would read as a near-empty cgroup; keep host values instead.
    if (memoryMax !== null && memoryCurrent !== null) {
      totalMemoryBytes = Math.min(totalMemoryBytes, memoryMax);
      // inactive_file is page cache the kernel reclaims before hitting memory.max.
      const stat = yield* readFile(`${cgroup}/memory.stat`);
      const reclaimable = cgroupNumber(stat, /^inactive_file (\d+)$/m) ?? 0;
      availableMemoryBytes = Math.min(
        availableMemoryBytes,
        memoryMax - (memoryCurrent - reclaimable),
      );
    }
    const { disk, disks } = yield* sampleDisks(macFullDiskAccess === true);
    yield* Ref.set(lastSnapshotCpu, cpu);
    return {
      sampledAt: DateTime.toEpochMillis(yield* DateTime.now),
      cpuUtilization,
      cpuCount,
      availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, availableMemoryBytes)),
      totalMemoryBytes,
      diskFreeBytes: disk?.free ?? null,
      diskTotalBytes: disk?.total ?? null,
      ...(disks.length > 0 ? { disks } : {}),
      ...(macFullDiskAccess === undefined ? {} : { macFullDiskAccess }),
    };
  });

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: "5 seconds",
  });
  const pressure = yield* Stream.fromEffectSchedule(
    samplePressure(),
    Schedule.spaced(PRESSURE_INTERVAL),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );
  const readPressure = Stream.runHead(pressure).pipe(
    Effect.map((latest) => (latest._tag === "Some" ? latest.value : CALM_HOST_PRESSURE)),
    Effect.flatMap((latest) =>
      Effect.map(Ref.get(unmeasured), (kinds) => ({ ...latest, unmeasured: kinds })),
    ),
  );
  const read = Cache.get(cache, "host");
  // Keep protected volumes out of the cache shared by live telemetry and load balancing.
  const checkAccess = probes.fullDiskAccess;
  const readStorage =
    platform === "darwin"
      ? yield* Effect.gen(function* () {
          const granted = checkAccess
            ? yield* Effect.promise(() => checkAccess(homeDir, platform).catch(() => false)).pipe(
                Effect.timeout("1 second"),
                Effect.orElseSucceed(() => false),
              )
            : false;
          return granted ? yield* sample(true) : { ...(yield* read), macFullDiskAccess: false };
        }).pipe(Effect.cachedWithTTL("1 second"))
      : read;
  const cpuModel = yield* boundedHardwareProbe(probes.cpu).pipe(
    Effect.map((cpu) => cpu && hardwareName(cpu.manufacturer, cpu.brand)),
    Effect.cachedWithTTL((exit) =>
      Exit.isSuccess(exit) && exit.value ? Duration.infinity : Duration.minutes(1),
    ),
  );
  const hardware = yield* Effect.all(
    {
      cpuModel,
      gpus: boundedHardwareProbe(probes.gpu),
      time: boundedHardwareProbe(probes.time),
    },
    { concurrency: 3 },
  ).pipe(
    Effect.map(({ cpuModel, gpus, time }) => {
      const uptimeSeconds = Math.floor(time?.uptime ?? -1);
      return {
        ...(cpuModel ? { cpuModel } : {}),
        ...(Number.isSafeInteger(uptimeSeconds) && uptimeSeconds >= 0 ? { uptimeSeconds } : {}),
        gpus: (gpus ?? []).slice(0, 16).map(gpuSnapshot),
      };
    }),
    Effect.cachedWithTTL("5 seconds"),
  );
  const readWithGpu = Effect.all([read, hardware], { concurrency: 2 }).pipe(
    Effect.map(([snapshot, details]) => ({ ...snapshot, ...details })),
  );

  const lastPerCoreCpu = yield* Ref.make<ReadonlyArray<HostCpuSample> | null>(null);
  const sampleDetailed = Effect.fn("HostResources.sampleDetailed")(function* () {
    const previousPerCore = (yield* Ref.get(lastPerCoreCpu)) ?? probes.cpus();
    const snapshot = yield* sample();
    const currentPerCore = probes.cpus();
    yield* Ref.set(lastPerCoreCpu, currentPerCore);
    const cpuCores = computePerCoreUtilization(previousPerCore, currentPerCore);
    const cpuFrequencyMhz = averageCpuFrequencyMhz(currentPerCore);
    const rawLoad = probes.loadavg();
    const loadAverage =
      rawLoad.length >= 3 &&
      rawLoad.slice(0, 3).every((n) => typeof n === "number" && Number.isFinite(n))
        ? ([
            Math.round(rawLoad[0]! * 100) / 100,
            Math.round(rawLoad[1]! * 100) / 100,
            Math.round(rawLoad[2]! * 100) / 100,
          ] as const)
        : undefined;

    const probed = yield* Effect.all(
      {
        cpuModel,
        gpus: boundedHardwareProbe(probes.gpu),
        time: boundedHardwareProbe(probes.time),
        cpuTemp: probes.cpuTemperature
          ? boundedHardwareProbe(probes.cpuTemperature)
          : Effect.undefined,
        mem: probes.mem ? boundedHardwareProbe(probes.mem) : Effect.undefined,
        fsStats: probes.fsStats ? boundedHardwareProbe(probes.fsStats) : Effect.undefined,
        networkStats: probes.networkStats
          ? boundedHardwareProbe(probes.networkStats)
          : Effect.undefined,
        processes: probes.processes ? boundedHardwareProbe(probes.processes) : Effect.undefined,
      },
      { concurrency: "unbounded" },
    );

    const uptimeSeconds = Math.floor(probed.time?.uptime ?? -1);
    const cpuTemperatureC = finiteNumber(probed.cpuTemp?.main ?? probed.cpuTemp?.max);
    const memoryCachedBytes = safeNonNegInt(probed.mem?.buffcache ?? probed.mem?.cached);
    const swapTotalBytes = safeNonNegInt(probed.mem?.swaptotal);
    const swapUsedBytes = safeNonNegInt(probed.mem?.swapused);
    const diskIo = normalizeDiskIo(probed.fsStats);
    const network = normalizeNetworkStats(probed.networkStats);
    // systeminformation uses host-wide deltas on Linux and Windows, and ps %cpu on macOS.
    const procInfo = normalizeTopProcesses(probed.processes, platform === "darwin");

    return {
      ...snapshot,
      ...(probed.cpuModel ? { cpuModel: probed.cpuModel } : {}),
      ...(Number.isSafeInteger(uptimeSeconds) && uptimeSeconds >= 0 ? { uptimeSeconds } : {}),
      gpus: (probed.gpus ?? []).slice(0, 16).map(gpuSnapshot),
      ...(cpuCores ? { cpuCores } : {}),
      ...(cpuFrequencyMhz !== null ? { cpuFrequencyMhz } : {}),
      ...(cpuTemperatureC !== null
        ? { cpuTemperatureC: Math.round(cpuTemperatureC * 10) / 10 }
        : {}),
      ...(loadAverage ? { loadAverage } : {}),
      ...(memoryCachedBytes !== null ? { memoryCachedBytes } : {}),
      ...(swapTotalBytes !== null ? { swapTotalBytes } : {}),
      ...(swapUsedBytes !== null ? { swapUsedBytes } : {}),
      ...(diskIo !== null ? { diskIo } : {}),
      ...(network.length > 0 ? { network } : {}),
      ...(procInfo.processCount !== undefined ? { processCount: procInfo.processCount } : {}),
      ...(procInfo.runningProcessCount !== undefined
        ? { runningProcessCount: procInfo.runningProcessCount }
        : {}),
      ...(procInfo.topProcesses.length > 0 ? { topProcesses: procInfo.topProcesses } : {}),
    } satisfies HostResourcesSnapshot;
  });

  const detailedCache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "detailed") => sampleDetailed(),
    timeToLive: "1 second",
  });
  const readDetailed = Cache.get(detailedCache, "detailed");

  const liveHardware = yield* Effect.all(
    {
      cpuModel,
      gpus: boundedHardwareProbe(probes.gpu),
      time: boundedHardwareProbe(probes.time),
    },
    { concurrency: 3 },
  ).pipe(
    Effect.map(({ cpuModel, gpus, time }) => {
      const uptimeSeconds = Math.floor(time?.uptime ?? -1);
      return {
        ...(cpuModel ? { cpuModel } : {}),
        ...(Number.isSafeInteger(uptimeSeconds) && uptimeSeconds >= 0 ? { uptimeSeconds } : {}),
        gpus: (gpus ?? []).slice(0, 16).map(gpuSnapshot),
      };
    }),
    Effect.cachedWithTTL("1 second"),
  );
  const liveBaseCache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "live") => sample(),
    timeToLive: "1 second",
  });
  const readLiveWithGpu = Effect.all([Cache.get(liveBaseCache, "live"), liveHardware], {
    concurrency: 2,
  }).pipe(Effect.map(([snapshot, details]) => ({ ...snapshot, ...details })));

  return HostResources.of({
    read,
    readStorage,
    readWithGpu,
    readLiveWithGpu,
    readDetailed,
    pressure,
    readPressure,
  });
});

export const layer = Layer.effect(HostResources, make());
