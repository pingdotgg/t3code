// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostDiskSnapshot,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureLevel,
  type HostPressureSevereSince,
  type HostResourcesSnapshot,
  CALM_HOST_PRESSURE,
  HOST_PRESSURE_KINDS,
  hostPressureRanking,
} from "@t3tools/contracts/resourceTelemetry";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import { macAgentUsage } from "./Model.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import { readWindowsFixedDrivesNative, type WindowsFixedDrive } from "./windowsFixedDrives.ts";

export class HostResources extends Context.Service<
  HostResources,
  {
    readonly read: Effect.Effect<HostResourcesSnapshot>;
    /** Changes only; samples while someone listens. */
    readonly pressure: Stream.Stream<HostPressure>;
    /** The latest pressure, sampling once when nobody listens. */
    readonly readPressure: Effect.Effect<HostPressure>;
  }
>()("t3/resourceTelemetry/HostResources") {}

interface HostCpuSample {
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
  readonly bavail: number;
}

export const HostSystemProbes = Context.Reference<{
  readonly statfs: (path: string) => Promise<HostStatfsSample>;
  readonly realpath: (path: string) => Promise<string>;
  readonly cpus: () => ReadonlyArray<HostCpuSample>;
  readonly totalmem: () => number;
  readonly freemem: () => number;
  readonly loadavg: () => ReadonlyArray<number>;
  readonly availableParallelism: () => number;
}>("t3/resourceTelemetry/HostResources/HostSystemProbes", {
  defaultValue: () => ({
    statfs: (path) => NodeFSP.statfs(path),
    realpath: (path) => NodeFSP.realpath(path),
    cpus: () => NodeOS.cpus(),
    totalmem: () => NodeOS.totalmem(),
    freemem: () => NodeOS.freemem(),
    loadavg: () => NodeOS.loadavg(),
    availableParallelism: () => NodeOS.availableParallelism(),
  }),
});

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
  /** Linux PSI avg10 percentages for memory: the host's, or the server cgroup's without the slice. */
  readonly memorySome: number | null;
  readonly memoryFull: number | null;
  readonly agentsMemoryFull: number | null;
  /** Linux available memory share: host MemAvailable/MemTotal, tightened by any server cgroup limit. */
  readonly memoryAvailableShare: number | null;
  /**
   * Unused share of the tightest memory limit on the agents slice or its ancestors,
   * up to the first ancestor below 10%; 1 without one, null if unread or not sampled.
   */
  readonly agentsMemoryAvailableShare: number | null;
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

const agentsMemoryPsiLevel = (previous: HostPressureLevel, agentsMemoryFull: number | null) =>
  grade(previous, agentsMemoryFull, 5, 20);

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
 * thresholds. Host PSI also rises for a cgroup outside T3 stalled at its own limit, and the
 * slice's for swap-ins under host reclaim, so each counts only while memory is short: the host's,
 * or for the slice also its slice or ancestor limits. An unreadable kind keeps its level.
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
  // No hysteresis: the memory level follows what these gates let through, so it cannot hold one open.
  const short = (share: number | null) => share === null || !(share >= SHORT_MEMORY_SHARE);
  const hostMemoryCounts = short(sample.memoryAvailableShare);
  const agentsMemoryCounts = hostMemoryCounts || short(sample.agentsMemoryAvailableShare);
  const memory = memoryRead
    ? worst([
        hostMemoryCounts
          ? grade(previous.memory, sample.memorySome, 10, Number.POSITIVE_INFINITY)
          : "none",
        hostMemoryCounts ? grade(previous.memory, sample.memoryFull, 2, 10) : "none",
        agentsMemoryCounts
          ? agentsMemoryPsiLevel(previous.memory, sample.agentsMemoryFull)
          : "none",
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

/** A cgroup's unused share of its tightest memory limit, from memory.current, .high and .max. */
function cgroupLimitAvailableShare(
  current: string,
  high: string,
  max: string,
  inactive = 0,
): number | null {
  const scalar = (text: string) => {
    const trimmed = text.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : null;
  };
  const limit = (text: string) => (text.trim() === "max" ? Number.POSITIVE_INFINITY : scalar(text));
  const used = scalar(current);
  const highLimit = limit(high);
  const maxLimit = limit(max);
  if (used === null || highLimit === null || maxLimit === null) return null;
  const tightest = Math.min(highLimit, maxLimit);
  if (!Number.isFinite(tightest)) return 1;
  const effectiveUsed = Math.max(
    0,
    used - (Number.isFinite(inactive) && inactive > 0 ? inactive : 0),
  );
  return tightest === 0 ? 0 : Math.max(0, tightest - effectiveUsed) / tightest;
}

const make = Effect.fn("makeHostResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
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
  const lastHostCpu = yield* Ref.make<CpuReading | null>(null);
  const lastSnapshotCpu = yield* Ref.make<CpuReading | null>(null);
  const lastAgentCpu = yield* Ref.make<{
    readonly at: number;
    readonly usage: ReadonlyMap<string, number>;
  } | null>(null);

  const readFile = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));

  // Returns null only on NotFound so root-cgroup absence stays distinct from read errors.
  const readOptionalFile = (path: string) =>
    fs.readFileString(path).pipe(
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.succeed<string | null>(null),
      ),
      Effect.orElseSucceed(() => ""),
    );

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
  type StatfsResult = {
    readonly blocks: number;
    readonly bsize: number;
    readonly bavail: number;
  } | null;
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
        const total = Math.round(stats.blocks * stats.bsize);
        const free = Math.min(total, Math.max(0, Math.round(stats.bavail * stats.bsize)));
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

  const t3DiskDirs = [...new Set([config.baseDir, config.worktreesDir])];

  // The volume under the most pressure decides, so a severe small volume is not hidden by a larger one.
  const diskSpace = Effect.gen(function* () {
    const previous = (yield* Ref.get(levels)).disk;
    const volumes = yield* Effect.forEach(t3DiskDirs, (dir) => readDiskSpace(dir), {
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

  const sampleDisks = Effect.gen(function* () {
    const previous = (yield* Ref.get(levels)).disk;
    const primaryStats = yield* Effect.forEach(t3DiskDirs, (dir) => readDiskSpace(dir), {
      concurrency: MAX_IN_FLIGHT_PRIMARY_PROBES,
    });
    const disk = pickWorstDiskSpace(previous, primaryStats);
    const statsByPath = new Map(t3DiskDirs.map((dir, index) => [dir, primaryStats[index] ?? null]));
    let mounts: ReadonlyArray<DiscoveredMount> = [];
    // Reserve primary slots strictly for `t3DiskDirs`; run all optional discovery and mount probes
    // (T3-first) under one shared deadline so slow drives never starve pressure checks or the 5 s RPC.
    yield* Effect.gen(function* () {
      const discovered = yield* discoverMounts;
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

  // File scans can fill memory.high with reclaimable cache. Only discount mild stalls
  // when both the host and the agents' working set have room.
  const agentsHaveMemoryHeadroom = Effect.fn("HostResources.agentsHaveMemoryHeadroom")(function* (
    path: string,
  ) {
    const high = yield* readFile(`${path}/memory.high`);
    const max = yield* readFile(`${path}/memory.max`);
    const limit = Math.min(
      high.trim() === "max" ? Infinity : Number(high),
      max.trim() === "max" ? Infinity : Number(max),
    );
    if (!(limit > 0 && Number.isFinite(limit))) return false;
    const current = cgroupNumber(yield* readFile(`${path}/memory.current`), /^(\d+)$/m);
    const inactive = cgroupNumber(yield* readFile(`${path}/memory.stat`), /^inactive_file (\d+)$/m);
    return (
      current !== null && inactive !== null && (current - inactive) / limit < 1 - SHORT_MEMORY_SHARE
    );
  });

  // Walk the server's cgroup and ancestors so unconstrained systemd services still gate on host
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

  // Ancestor memory limits throttle the whole subtree, so check each level up to the cgroup root.
  const readAgentsMemoryAvailableShare = Effect.fnUntraced(function* (root: string, slice: string) {
    const baseRoot = root.replace(/\/+$/, "");
    const leaf = `${baseRoot}${slice.replace(/\/+$/, "")}`;
    let minShare: number | null = 1;
    for (let dir = leaf; ;) {
      const isRoot = dir === baseRoot;
      const isAncestor = dir !== leaf;
      const high = isRoot
        ? yield* readOptionalFile(`${dir}/memory.high`)
        : yield* readFile(`${dir}/memory.high`);
      const max = isRoot
        ? yield* readOptionalFile(`${dir}/memory.max`)
        : yield* readFile(`${dir}/memory.max`);
      // The real host cgroup v2 root has no memory.high/.max; a container's own root may.
      if (isRoot && isAncestor && high === null && max === null) break;
      const highText = high ?? "";
      const maxText = max ?? "";
      if (isAncestor && highText.trim() === "max" && maxText.trim() === "max") {
        if (isRoot) break;
      } else {
        const inactive = isAncestor
          ? (cgroupNumber(yield* readFile(`${dir}/memory.stat`), /^inactive_file (\d+)$/m) ?? 0)
          : 0;
        const share = cgroupLimitAvailableShare(
          yield* readFile(`${dir}/memory.current`),
          highText,
          maxText,
          inactive,
        );
        if (share === null) {
          if (isAncestor) return { share: null, ancestorShort: true };
          minShare = null;
        } else {
          if (isAncestor && share < SHORT_MEMORY_SHARE) {
            return {
              share: minShare === null ? null : Math.min(minShare, share),
              ancestorShort: true,
            };
          }
          if (minShare !== null) minShare = Math.min(minShare, share);
        }
        if (isRoot) break;
      }
      const slash = dir.lastIndexOf("/");
      if (slash < baseRoot.length) break;
      dir = dir.slice(0, slash);
    }
    return { share: minShare, ancestorShort: false };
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
    const agentsMemoryFull = psiAverage(agentsPsi, "full", "avg10");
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
    const agentsMemory =
      agents !== undefined &&
      memoryAvailableShare !== null &&
      memoryAvailableShare >= SHORT_MEMORY_SHARE &&
      agentsMemoryPsiLevel(previous.memory, agentsMemoryFull) !== "none"
        ? yield* readAgentsMemoryAvailableShare(root, agents.slice)
        : { share: null, ancestorShort: false };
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
      agentsMemoryFull,
      memoryAvailableShare,
      agentsMemoryAvailableShare: agentsMemory.share,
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
    const cachePressure =
      graded.memory === "elevated" &&
      agents !== undefined &&
      !agentsMemory.ancestorShort &&
      sample.agentsMemoryFull !== null &&
      sample.memoryAvailableShare !== null &&
      sample.memoryAvailableShare >= SHORT_MEMORY_SHARE &&
      (yield* agentsHaveMemoryHeadroom(`${root}${agents.slice}`));
    // A dead sidecar or a vanished mount must not leave a warning up long after it ended.
    const next = {
      memory:
        cachePressure || unread.memory >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.memory,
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

  const sample = Effect.fn("HostResources.sample")(function* () {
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
    const { disk, disks } = yield* sampleDisks;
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
  );
  return HostResources.of({ read: Cache.get(cache, "host"), pressure, readPressure });
});

export const layer = Layer.effect(HostResources, make());
