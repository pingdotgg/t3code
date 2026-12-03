// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import type {
  HostPressure,
  HostPressureAgent,
  HostPressureLevel,
  HostPressureSevereSince,
  HostResourcesSnapshot,
} from "@t3tools/contracts";
import { CALM_HOST_PRESSURE, HOST_PRESSURE_KINDS, ThreadId } from "@t3tools/contracts";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Config from "../config.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

export const HOST_SAMPLE_INTERVAL = "30 seconds";

type HostObservation = {
  readonly resources: HostResourcesSnapshot;
  readonly darwinMemoryLevel: number | null;
  readonly darwinAvailableMemoryBytes: number | null;
  readonly loadOne: number | null;
  readonly linux: {
    readonly sampledAt: number;
    readonly cpuSomeAvg60: number | null;
    readonly memoryFullAvg60: number | null;
    readonly memoryAvailableBytes: number | null;
    readonly memoryTotalBytes: number | null;
    readonly rootFreeBytes: number | null;
    readonly rootInodesFree: number | null;
  } | null;
};

export class HostResources extends Context.Service<
  HostResources,
  {
    readonly read: Effect.Effect<HostResourcesSnapshot>;
    readonly observe: Effect.Effect<HostObservation>;
    /** Changes only; samples while someone listens. */
    readonly pressure: Stream.Stream<HostPressure>;
    /** The latest pressure, sampling once when nobody listens. */
    readonly readPressure: Effect.Effect<HostPressure>;
  }
>()("t3/resourceTelemetry/HostResources") {}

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
  const cpu = { idle: 0, total: 0, count: 0 };
  for (const [, id, fields] of stat.matchAll(/^cpu(\d+) (.+)$/gm)) {
    if (!allowed.has(Number(id))) continue;
    const counters = (fields ?? "").trim().split(/\s+/).map(Number);
    const at = (index: number) => counters[index] ?? 0;
    // user nice system idle iowait irq softirq steal
    const idle = at(3) + at(4);
    cpu.idle += idle;
    cpu.total += idle + at(0) + at(1) + at(2) + at(5) + at(6) + at(7);
    cpu.count++;
  }
  return cpu.count > 0 ? cpu : null;
}

function readCpu() {
  const cpus = NodeOS.cpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length };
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
  const inactive = /^Pages inactive:\s+(\d+)\./m.exec(output)?.[1];
  const speculative = /^Pages speculative:\s+(\d+)\./m.exec(output)?.[1];
  if (!pageSize || !free || !inactive || !speculative) return null;
  // vm_stat excludes speculative from free; add it once, without overlapping purgeable pages.
  const available = (Number(free) + Number(inactive) + Number(speculative)) * Number(pageSize);
  return Number.isSafeInteger(available) && Number(pageSize) > 0 ? available : null;
}

/** A PSI file's `some` or `full` average over 10 or 60 s, in percent. */
function psiAverage(text: string, kind: "some" | "full", window: "avg10" | "avg60"): number | null {
  const value = new RegExp(`^${kind} .*\\b${window}=(\\d+(?:\\.\\d+)?)`, "m").exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

export interface PressureSample {
  /** Linux PSI avg10 percentages for memory. */
  readonly memorySome: number | null;
  readonly memoryFull: number | null;
  readonly agentsMemoryFull: number | null;
  /** Linux MemAvailable over MemTotal. */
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
 * thresholds. Host PSI also rises for a cgroup outside T3 stalled at its own limit, so beside
 * the slice it counts only while memory is short. An unreadable kind keeps its level.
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
  // No hysteresis: the memory level also follows the agents slice, so it cannot hold this gate open.
  const hostMemoryCounts =
    sample.agentsMemoryFull === null ||
    sample.memoryAvailableShare === null ||
    sample.memoryAvailableShare < SHORT_MEMORY_SHARE;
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
        ? whileCpusBusy(
            previous.cpu,
            grade(previous.cpu, sample.loadPerCpu, 1.5, 3),
            sample.cpuIdle,
          )
        : previous.cpu;
  const io = sample.ioFull === null ? previous.io : grade(previous.io, sample.ioFull, 10, 30);
  const disk =
    sample.diskFreeBytes === null || sample.diskTotalBytes === null
      ? previous.disk
      : diskLevel(previous.disk, sample.diskFreeBytes, sample.diskTotalBytes);
  return { memory, cpu, io, disk };
}

// Sampling stops while nobody listens; after a longer gap a problem may have cleared and returned.
const EPISODE_GAP_MS = 75_000;
const MAX_UNREAD_PRESSURE_SAMPLES = 2;
const HEAVIEST_AGENT_COUNT = 3;
const CPU_SAMPLE_MAX_AGE_MS = 75_000;

/** Up to about an eighth coarser, so ordinary growth does not push an update every sample. */
export function roundCoarsely(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const step = 2 ** Math.max(20, Math.floor(Math.log2(bytes)) - 3);
  return Math.ceil(bytes / step) * step;
}

/** Half a core below two cores, whole cores above; a busy agent never reads as 0 cores. */
function roundCores(cores: number): number {
  if (!Number.isFinite(cores) || cores <= 0) return 0;
  return cores < 2 ? Math.max(0.5, Math.round(cores * 2) / 2) : Math.round(cores);
}

/** Ranked by exact size: rounding first would tie close agents and could drop the largest. */
export function heaviestAgents(
  agents: ReadonlyArray<HostPressureAgent>,
  by: "memory" | "cpu",
): ReadonlyArray<HostPressureAgent> {
  const size = (agent: HostPressureAgent) =>
    by === "memory" ? agent.memoryBytes : (agent.cpuCores ?? 0);
  return agents
    .filter((agent) => size(agent) > 0)
    .toSorted((left, right) => size(right) - size(left))
    .slice(0, HEAVIEST_AGENT_COUNT)
    .map((agent) => ({
      ...agent,
      memoryBytes: roundCoarsely(agent.memoryBytes),
      cpuCores: agent.cpuCores === null ? null : roundCores(agent.cpuCores),
    }));
}

const CGROUP_ROOT = "/sys/fs/cgroup";

function cgroupNumber(text: string, pattern: RegExp): number | null {
  const value = pattern.exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

const make = Effect.fn("makeHostResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope.AgentScope;
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const config = yield* Config.ServerConfig;
  const levels = yield* Ref.make(CALM);
  const severeSince = yield* Ref.make<HostPressureSevereSince>({});
  const lastSampledAt = yield* Ref.make<number | null>(null);
  const unreadSamples = yield* Ref.make({ memory: 0, cpu: 0, io: 0, disk: 0 });
  const lastHostCpu = yield* Ref.make<CpuReading | null>(null);
  const lastAgentCpu = yield* Ref.make<{
    readonly at: number;
    readonly usage: ReadonlyMap<string, number>;
  } | null>(null);

  const readFile = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));

  // Host PSI and memory are shared by the pressure stream and the Factory snapshot.
  const linuxKernel = yield* Cache.make({
    capacity: 1,
    lookup: Effect.fn("HostResources.readLinuxKernel")(function* (_key: "host") {
      const agents = yield* agentScope.controlGroups;
      const native = yield* nativeTelemetry
        .readHostResources({ agentSlice: agents?.slice })
        .pipe(Effect.orElseSucceed(() => null));
      if (native?.linux !== undefined) {
        return {
          ...native.linux,
          sampledAt: yield* Clock.currentTimeMillis,
          native: true as const,
        };
      }
      const [meminfo, cpu, memory, io] = yield* Effect.all(
        [
          readFile("/proc/meminfo"),
          readFile("/proc/pressure/cpu"),
          readFile("/proc/pressure/memory"),
          readFile("/proc/pressure/io"),
        ],
        { concurrency: "unbounded" },
      );
      const available = cgroupNumber(meminfo, /^MemAvailable:\s+(\d+)\s+kB$/m);
      const total = cgroupNumber(meminfo, /^MemTotal:\s+(\d+)\s+kB$/m);
      return {
        native: false as const,
        sampledAt: yield* Clock.currentTimeMillis,
        cpuSomeAvg60: psiAverage(cpu, "some", "avg60"),
        memoryFullAvg60: psiAverage(memory, "full", "avg60"),
        memorySomeAvg10: psiAverage(memory, "some", "avg10"),
        memoryFullAvg10: psiAverage(memory, "full", "avg10"),
        ioFullAvg60: psiAverage(io, "full", "avg60"),
        memoryAvailableBytes: available === null ? null : available * 1024,
        memoryTotalBytes: total === null ? null : total * 1024,
      };
    }),
    timeToLive: HOST_SAMPLE_INTERVAL,
  });
  const readLinuxKernel = Cache.get(linuxKernel, "host");

  // cgroup v2 only; the server's own cgroup, which is `/` inside a container.
  const serverCgroup = Effect.gen(function* () {
    const path =
      platform === "linux"
        ? /^0::(\/.*)$/m.exec(yield* readFile("/proc/self/cgroup"))?.[1]
        : undefined;
    return path === undefined ? null : `${CGROUP_ROOT}${path.replace(/\/$/, "")}`;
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
    if (platform === "linux") {
      const reading = yield* nativeTelemetry
        .readHostResources({
          sampleHost: false,
          sampleCpu: true,
          cpuAncestors: options?.ancestors ?? false,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (reading?.linuxCpu !== undefined) {
        const { ancestors, ...cpu } = reading.linuxCpu;
        return {
          ...cpu,
          ancestors: new Map(Object.entries(ancestors)),
          at: yield* Clock.currentTimeMillis,
        } satisfies CpuReading;
      }
    }
    // Affinity (cpuset) pins the server to some CPUs; idle CPUs outside it are of no use.
    const allowedCpus =
      platform === "linux"
        ? parseCpuList(
            /^Cpus_allowed_list:\s*(\S+)$/m.exec(yield* readFile("/proc/self/status"))?.[1] ?? "",
          )
        : null;
    const cpu =
      (allowedCpus ? pinnedCpu(yield* readFile("/proc/stat"), allowedCpus) : null) ?? readCpu();
    const ancestors = new Map<string, CpuLimit>();
    if (cgroup !== null && options?.ancestors) {
      for (
        let parent = cgroup.slice(0, cgroup.lastIndexOf("/"));
        parent.length >= CGROUP_ROOT.length;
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

  // libuv cannot cancel a started `statfs`, so a hung mount gets at most one in flight.
  const pendingStatfs = new Set<string>();
  const readDiskSpace = (directory: string) =>
    Effect.promise(() => {
      if (pendingStatfs.has(directory)) return Promise.resolve(null);
      pendingStatfs.add(directory);
      // An unreadable volume is reported as unknown, not as an error.
      return NodeFSP.statfs(directory)
        .catch(() => null)
        .finally(() => pendingStatfs.delete(directory));
    }).pipe(
      // A hung network mount must not hold the sample.
      Effect.timeoutOption("1 second"),
      Effect.map((stats) =>
        stats._tag === "Some" && stats.value !== null
          ? {
              free: stats.value.bavail * stats.value.bsize,
              total: stats.value.blocks * stats.value.bsize,
              inodesFree: stats.value.ffree,
            }
          : null,
      ),
    );

  // The volume under the most pressure decides, so a severe small volume is not hidden by a larger one.
  const diskSpace = Effect.gen(function* () {
    const previous = (yield* Ref.get(levels)).disk;
    const volumes = yield* Effect.forEach(
      [...new Set([config.baseDir, config.worktreesDir])],
      readDiskSpace,
      { concurrency: "unbounded" },
    );
    const rank = (volume: { free: number; total: number }) =>
      RANK[diskLevel(previous, volume.free, volume.total)];
    return volumes.reduce<{ free: number; total: number } | null>(
      (chosen, volume) =>
        volume !== null &&
        (chosen === null ||
          rank(volume) > rank(chosen) ||
          (rank(volume) === rank(chosen) && volume.free < chosen.free))
          ? volume
          : chosen,
      null,
    );
  });

  const lastResourceCpu = yield* Ref.make<CpuReading | null>(null);
  const sample = Effect.fn("HostResources.sample")(function* () {
    const cgroup = yield* serverCgroup;
    let cpu = yield* readServerCpu(cgroup);
    let before = yield* Ref.get(lastResourceCpu);
    if (cpuIdleBetween(before, cpu) === null) {
      // Only a cold or expired counter needs a second read.
      before = cpu;
      yield* Effect.sleep("200 millis");
      cpu = yield* readServerCpu(cgroup);
    }
    yield* Ref.set(lastResourceCpu, cpu);
    const capacity = cpu.quota === null ? cpu.count : Math.min(cpu.quota, cpu.count);
    const cpuCount = Math.max(1, Math.floor(capacity));
    const hostIdleShare = cpuIdleBetween(before, { ...cpu, quota: null, ancestors: new Map() });
    const hostIdle = hostIdleShare === null ? null : cpu.count * hostIdleShare;
    const cgroupIdle =
      cpu.quota !== null && before?.usage != null && cpu.usage !== null && cpu.at > before.at
        ? capacity - (cpu.usage - before.usage) / ((cpu.at - before.at) * 1000)
        : null;
    // Agents can run in sibling cgroups, so count host contention against the server's capacity.
    const idle =
      hostIdle === null || cgroupIdle === null
        ? (hostIdle ?? cgroupIdle)
        : Math.min(hostIdle, cgroupIdle);
    const cpuUtilization =
      idle === null || capacity <= 0 ? null : Math.min(1, Math.max(0, 1 - idle / capacity));

    let totalMemoryBytes = NodeOS.totalmem();
    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let availableMemoryBytes = NodeOS.freemem();
    let darwinAvailableMemoryBytes: number | null = null;
    // The running sidecar can still report pressure when a new process would stall.
    const kernel = platform === "linux" ? yield* readLinuxKernel : null;
    const root = kernel === null ? null : yield* readDiskSpace("/");
    const darwin =
      platform === "darwin"
        ? yield* nativeTelemetry.readHostResources().pipe(Effect.orElseSucceed(() => null))
        : null;
    const darwinMemoryLevel = darwin?.level ?? null;
    if (kernel !== null) {
      availableMemoryBytes = kernel.memoryAvailableBytes ?? availableMemoryBytes;
    } else if (darwin?.availableMemoryBytes !== undefined) {
      darwinAvailableMemoryBytes = darwin.availableMemoryBytes;
      availableMemoryBytes = darwinAvailableMemoryBytes;
    } else if (platform === "darwin" && (darwinMemoryLevel ?? 0) < 4) {
      const output = yield* spawner
        .string(ChildProcess.make("/usr/bin/vm_stat", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      darwinAvailableMemoryBytes = darwinAvailableMemory(output);
      availableMemoryBytes = darwinAvailableMemoryBytes ?? availableMemoryBytes;
    }
    if (kernel?.native) {
      if (kernel.cgroupMemoryTotalBytes !== null && kernel.cgroupMemoryAvailableBytes !== null) {
        totalMemoryBytes = Math.min(totalMemoryBytes, kernel.cgroupMemoryTotalBytes);
        availableMemoryBytes = Math.min(availableMemoryBytes, kernel.cgroupMemoryAvailableBytes);
      }
    } else if (cgroup !== null) {
      const memoryMax = cgroupNumber(yield* readFile(`${cgroup}/memory.max`), /^(\d+)$/m);
      const memoryCurrent =
        memoryMax === null
          ? null
          : cgroupNumber(yield* readFile(`${cgroup}/memory.current`), /^(\d+)$/m);
      // Without usage, a capped total would read as a near-empty cgroup; keep host values instead.
      if (memoryMax !== null && memoryCurrent !== null) {
        totalMemoryBytes = Math.min(totalMemoryBytes, memoryMax);
        const stat = yield* readFile(`${cgroup}/memory.stat`);
        const reclaimable = cgroupNumber(stat, /^inactive_file (\d+)$/m) ?? 0;
        availableMemoryBytes = Math.min(
          availableMemoryBytes,
          memoryMax - (memoryCurrent - reclaimable),
        );
      }
    }
    const disk = yield* diskSpace;
    return {
      resources: {
        sampledAt: yield* Clock.currentTimeMillis,
        cpuUtilization,
        cpuCount,
        availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, availableMemoryBytes)),
        totalMemoryBytes,
        diskFreeBytes: disk?.free ?? null,
        diskTotalBytes: disk?.total ?? null,
      },
      darwinMemoryLevel,
      darwinAvailableMemoryBytes,
      loadOne: platform === "win32" ? null : (NodeOS.loadavg()[0] ?? null),
      linux:
        kernel === null
          ? null
          : {
              sampledAt: kernel.sampledAt,
              cpuSomeAvg60: kernel.cpuSomeAvg60,
              memoryFullAvg60: kernel.memoryFullAvg60,
              memoryAvailableBytes: kernel.memoryAvailableBytes,
              memoryTotalBytes: kernel.memoryTotalBytes,
              rootFreeBytes: root?.free ?? null,
              rootInodesFree: root?.inodesFree ?? null,
            },
    } satisfies HostObservation;
  });

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: HOST_SAMPLE_INTERVAL,
  });
  const observe = Cache.get(cache, "host");

  const lastDarwinPressure = yield* Ref.make<{ sampledAt: number; value: HostPressure } | null>(
    null,
  );
  // Untraced: the pressure stream shares the periodic host observations on macOS.
  const samplePressure = Effect.fnUntraced(function* () {
    const observation = platform === "darwin" ? yield* observe : null;
    if (observation !== null) {
      const prior = yield* Ref.get(lastDarwinPressure);
      if (prior?.sampledAt === observation.resources.sampledAt) return prior.value;
    }
    const linux = platform === "linux";
    const agents = linux ? yield* agentScope.controlGroups : undefined;
    const kernel = linux ? yield* readLinuxKernel : null;
    const agentsMemoryFull = kernel?.native
      ? kernel.agentsMemoryFullAvg10
      : agents === undefined
        ? null
        : psiAverage(
            yield* readFile(`/sys/fs/cgroup${agents.slice}/memory.pressure`),
            "full",
            "avg10",
          );
    const memoryAvailable = kernel?.memoryAvailableBytes;
    const memoryTotal = kernel?.memoryTotalBytes;
    const darwinMemoryLevel = observation?.darwinMemoryLevel ?? null;
    const cpuSome = kernel?.cpuSomeAvg60 ?? null;
    // Windows reports a zero load average, which would read as calm.
    const loadOne = platform === "win32" ? null : (observation?.loadOne ?? NodeOS.loadavg()[0]!);
    const cpuCount = Math.max(1, NodeOS.availableParallelism());
    const loadPerCpu = cpuSome === null && loadOne !== null ? loadOne / cpuCount : null;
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
      loadPerCpu !== null && observation === null
        ? {
            ...readCpu(),
            quota: null,
            usage: null,
            ancestors: new Map<string, CpuLimit>(),
            at: yield* Clock.currentTimeMillis,
          }
        : cgroup !== undefined
          ? yield* readServerCpu(cgroup, { ancestors: true })
          : null;
    const utilization = observation?.resources.cpuUtilization;
    let cpuIdle =
      utilization == null ? cpuIdleBetween(yield* Ref.get(lastHostCpu), hostCpu) : 1 - utilization;
    if (cgroup !== undefined && cpuIdle === null) {
      // No recent reading to compare with, as on the first sample: take a second one now.
      const earlier = hostCpu;
      yield* Effect.sleep("200 millis");
      hostCpu = yield* readServerCpu(cgroup, { ancestors: true });
      cpuIdle = cpuIdleBetween(earlier, hostCpu);
    }
    yield* Ref.set(lastHostCpu, hostCpu);
    const disk =
      observation === null
        ? yield* diskSpace
        : observation.resources.diskFreeBytes !== null &&
            observation.resources.diskTotalBytes !== null
          ? {
              free: observation.resources.diskFreeBytes,
              total: observation.resources.diskTotalBytes,
            }
          : null;
    const sample: PressureSample = {
      memorySome: kernel?.memorySomeAvg10 ?? null,
      memoryFull: kernel?.memoryFullAvg10 ?? null,
      agentsMemoryFull,
      memoryAvailableShare:
        agents === undefined || memoryAvailable == null || memoryTotal == null || memoryTotal === 0
          ? null
          : memoryAvailable / memoryTotal,
      darwinMemoryLevel,
      cpuSome,
      ioFull: kernel?.ioFullAvg60 ?? null,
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
    // A dead sidecar or a vanished mount must not leave a warning up long after it ended.
    const next = {
      memory: unread.memory >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.memory,
      cpu: unread.cpu >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.cpu,
      io: unread.io >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.io,
      disk: unread.disk >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.disk,
    } satisfies PressureLevels;
    yield* Ref.set(levels, next);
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
            readFile(`/sys/fs/cgroup${scope.path}/cpu.stat`).pipe(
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
    // The more pressured resource names the culprits; `hostPressureRanking` mirrors this.
    const rankBy =
      next.memory === "none" && next.cpu === "none"
        ? null
        : RANK[next.cpu] > RANK[next.memory]
          ? "cpu"
          : "memory";
    const agentUsage =
      rankBy === null || agents === undefined
        ? []
        : yield* Effect.forEach(agents.scopes, (scope) =>
            readFile(`/sys/fs/cgroup${scope.path}/memory.current`).pipe(
              Effect.map((text): HostPressureAgent => {
                const usage = cpuUsage.get(scope.path);
                const before = previousCpu?.usage.get(scope.path);
                return {
                  threadId: scope.threadId === undefined ? null : ThreadId.make(scope.threadId),
                  agent: scope.agent,
                  memoryBytes: Number(text.trim()) || 0,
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
    let measurements: HostPressure["measurements"];
    if (HOST_PRESSURE_KINDS.some((kind) => next[kind] === "severe")) {
      const totalBytes =
        observation?.resources.totalMemoryBytes ?? memoryTotal ?? NodeOS.totalmem();
      const availableBytes =
        observation?.resources.availableMemoryBytes ?? memoryAvailable ?? NodeOS.freemem();
      const memoryStep = 128 * 1024 ** 2;
      const usedBytes = Math.max(0, totalBytes - availableBytes);
      measurements = {
        memoryUsedBytes:
          totalBytes > 0
            ? Math.min(totalBytes, Math.round(usedBytes / memoryStep) * memoryStep)
            : null,
        memoryTotalBytes: totalBytes > 0 ? totalBytes : null,
        memoryStalledPercent: sample.memoryFull === null ? null : Math.round(sample.memoryFull),
        agentMemoryStalledPercent:
          sample.agentsMemoryFull === null ? null : Math.round(sample.agentsMemoryFull),
        cpuLoadOne: loadOne === null ? null : Math.round(loadOne * 10) / 10,
        cpuCount,
        cpuBusyPercent: cpuIdle === null ? null : Math.round(100 * (1 - cpuIdle)),
        cpuWaitingPercent: cpuSome === null ? null : Math.round(cpuSome),
        ioStalledPercent: sample.ioFull === null ? null : Math.round(sample.ioFull),
        diskTotalBytes: disk?.total ?? null,
      };
    }
    const value = {
      ...next,
      diskFreeBytes: next.disk === "none" || disk === null ? null : roundCoarsely(disk.free),
      heaviestAgents: rankBy === null ? [] : heaviestAgents(agentUsage, rankBy),
      severeSince: since,
      ...(measurements === undefined ? {} : { measurements }),
    } satisfies HostPressure;
    if (observation !== null) {
      yield* Ref.set(lastDarwinPressure, { sampledAt: observation.resources.sampledAt, value });
    }
    return value;
  });

  const pressure = yield* Stream.fromEffectSchedule(
    samplePressure(),
    Schedule.spaced(HOST_SAMPLE_INTERVAL),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );
  const readPressure = Stream.runHead(pressure).pipe(
    Effect.map((latest) => (latest._tag === "Some" ? latest.value : CALM_HOST_PRESSURE)),
  );
  return HostResources.of({
    read: Effect.map(observe, (sample) => sample.resources),
    observe,
    pressure,
    readPressure,
  });
});

export const layer = Layer.effect(HostResources, make());
