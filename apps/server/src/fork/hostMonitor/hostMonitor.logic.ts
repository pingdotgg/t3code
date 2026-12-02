import type {
  HostMonitorHistoryPoint,
  HostMonitorMetricTriplet,
  HostMonitorMount,
  HostMonitorProcess,
  HostMonitorSnapshot,
} from "@t3tools/contracts";

export const HALF_LIFE_30S_MS = 30_000;
const HALF_LIFE_5M_MS = 300_000;
export const HISTORY_LIMIT = 60;

const NULL_TRIPLET: HostMonitorMetricTriplet = { live: null, ewma30s: null, ewma5m: null };

/** One exponential-average step over the real elapsed time, so a late sample weighs more. */
export function ewmaStep(
  prev: number | null,
  sample: number | null,
  dtMs: number,
  halfLifeMs: number,
): number | null {
  if (sample === null || !Number.isFinite(sample)) return null;
  if (prev === null) return sample;
  const alpha = dtMs <= 0 ? 1 : 1 - Math.pow(0.5, dtMs / halfLifeMs);
  return prev + alpha * (sample - prev);
}

function stepTriplet(
  prev: HostMonitorMetricTriplet | undefined,
  sample: number | null,
  dtMs: number,
): HostMonitorMetricTriplet {
  return {
    live: sample,
    ewma30s: ewmaStep(prev?.ewma30s ?? null, sample, dtMs, HALF_LIFE_30S_MS),
    ewma5m: ewmaStep(prev?.ewma5m ?? null, sample, dtMs, HALF_LIFE_5M_MS),
  };
}

const MAX_COMMAND_CHARS = 512;

/**
 * The full command line, as `htop` shows it: `/proc/<pid>/cmdline` with its NUL separators as
 * spaces, or `comm` when that is empty.
 */
export function formatCommandLine(cmdline: string, comm: string): string {
  const command = cmdline.replaceAll("\0", " ").trim();
  if (command === "") return comm;
  if (command.length <= MAX_COMMAND_CHARS) return command;
  // Never end on the first half of a surrogate pair.
  const cut = /[\uD800-\uDBFF]/.test(command[MAX_COMMAND_CHARS - 2]!)
    ? MAX_COMMAND_CHARS - 2
    : MAX_COMMAND_CHARS - 1;
  return `${command.slice(0, cut)}…`;
}

export interface CpuTimes {
  readonly idle: number;
  readonly total: number;
}

export interface ProcStat {
  readonly overall: CpuTimes | null;
  readonly cores: ReadonlyArray<CpuTimes & { readonly id: number }>;
}

function cpuTimesFromFields(fields: ReadonlyArray<string>): CpuTimes | null {
  const values = fields.slice(0, 8).map(Number);
  if (values.length < 4 || values.some((value) => !Number.isFinite(value))) return null;
  // user nice system idle iowait irq softirq steal; guest time is already inside user and nice.
  const idle = values[3]! + (values[4] ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  return { idle, total };
}

export function parseProcStat(text: string): ProcStat {
  let overall: CpuTimes | null = null;
  const cores: Array<CpuTimes & { readonly id: number }> = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("cpu")) continue;
    const [label, ...fields] = line.trim().split(/\s+/);
    if (label === "cpu") {
      overall = cpuTimesFromFields(fields);
      continue;
    }
    const id = Number(label!.slice(3));
    const times = cpuTimesFromFields(fields);
    if (Number.isInteger(id) && id >= 0 && times) cores.push({ id, ...times });
  }
  return { overall, cores };
}

export interface ProcMeminfo {
  readonly totalBytes: number | null;
  readonly availableBytes: number | null;
  readonly activeBytes: number | null;
  readonly cacheBytes: number | null;
}

export function parseProcMeminfo(text: string): ProcMeminfo {
  const values = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)(?:\s+kB)?/.exec(line);
    if (match) values.set(match[1]!, Number(match[2]) * 1024);
  }
  const get = (key: string) => values.get(key) ?? null;
  const free = get("MemFree");
  const buffers = get("Buffers");
  const cached = get("Cached");
  const available =
    get("MemAvailable") ??
    (free !== null && buffers !== null && cached !== null ? free + buffers + cached : null);
  return {
    totalBytes: get("MemTotal"),
    availableBytes: available,
    activeBytes: get("Active"),
    cacheBytes: cached !== null && buffers !== null ? cached + buffers : cached,
  };
}

/** Local disk filesystems; network, FUSE and virtual filesystems are left out by construction. */
const LOCAL_FILESYSTEMS = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "zfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "vfat",
  "exfat",
  "ntfs",
  "ntfs3",
  "apfs",
  "hfsplus",
  "bcachefs",
]);

export interface MountEntry {
  readonly mountPoint: string;
  readonly device: string;
  readonly fsType: string;
  readonly majorMinor: string;
}

function decodeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/**
 * Local filesystem mounts, shortest path first, so `/` leads its device. Only the last mount on a
 * path is visible, so a remote mount over a local one hides it. An OverlayFS counts only at `/`,
 * the root of a container; elsewhere it is another container's root seen from the host.
 */
export function parseProcMountinfo(text: string): ReadonlyArray<MountEntry> {
  const visible = new Map<string, MountEntry>();
  for (const line of text.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator === -1) continue;
    const head = line.slice(0, separator).split(" ");
    const tail = line.slice(separator + 3).split(" ");
    const majorMinor = head[2];
    const mountPoint = head[4];
    const fsType = tail[0];
    if (!majorMinor || !mountPoint || !fsType) continue;
    const decodedMountPoint = decodeMountField(mountPoint);
    visible.set(decodedMountPoint, {
      mountPoint: decodedMountPoint,
      device: decodeMountField(tail[1] ?? ""),
      fsType,
      majorMinor,
    });
  }
  const entries = [...visible.values()].filter(
    (entry) =>
      LOCAL_FILESYSTEMS.has(entry.fsType) ||
      (entry.fsType === "overlay" && entry.mountPoint === "/"),
  );
  return entries.toSorted(
    (left, right) =>
      left.mountPoint.length - right.mountPoint.length ||
      (left.mountPoint < right.mountPoint ? -1 : left.mountPoint > right.mountPoint ? 1 : 0),
  );
}

/** Devices stacked on other listed disks, or with no disk under them. */
const VIRTUAL_BLOCK_DEVICE = /^(loop|ram|dm-|md|sr|zram|bcache)/;

export interface DiskTotals {
  readonly readBytes: number;
  readonly writeBytes: number;
}

/** The kernel names a partition after its disk, adding `p` when the disk name ends in a digit. */
function isPartitionOf(device: string, disk: string): boolean {
  if (!device.startsWith(disk)) return false;
  const suffix = device.slice(disk.length);
  return /\d$/.test(disk) ? /^p\d+$/.test(suffix) : /^\d+$/.test(suffix);
}

/** Keeps whole disks only, keyed by device name, so partitions and stacked devices are skipped. */
export function parseProcDiskstats(text: string): ReadonlyMap<string, DiskTotals> {
  const devices = new Map<string, DiskTotals>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    const name = fields[2]!;
    const sectorsRead = Number(fields[5]);
    const sectorsWritten = Number(fields[9]);
    if (VIRTUAL_BLOCK_DEVICE.test(name)) continue;
    if (!Number.isFinite(sectorsRead) || !Number.isFinite(sectorsWritten)) continue;
    // `/proc/diskstats` counts 512-byte sectors whatever the device's block size.
    devices.set(name, { readBytes: sectorsRead * 512, writeBytes: sectorsWritten * 512 });
  }
  const names = [...devices.keys()];
  const whole = new Map<string, DiskTotals>();
  for (const [name, totals] of devices) {
    if (names.some((disk) => isPartitionOf(name, disk))) continue;
    whole.set(name, totals);
  }
  return whole;
}

export interface PidStat {
  readonly pid: number;
  readonly name: string;
  readonly ppid: number;
  readonly isKernelThread: boolean;
  readonly utime: number;
  readonly stime: number;
  readonly startTimeTicks: string;
  readonly rssPages: number;
}

const PF_KTHREAD = 0x00200000;

/** `comm` may hold spaces and parentheses, so it spans the first `(` to the last `)`. */
export function parseProcPidStat(text: string): PidStat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open === -1 || close === -1 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const name = text.slice(open + 1, close);
  const rest = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(rest[1]);
  const flags = Number(rest[6]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const startTimeTicks = rest[19];
  const rssPages = Number(rest[21]);
  if (
    !Number.isInteger(pid) ||
    pid <= 0 ||
    !Number.isInteger(ppid) ||
    !Number.isInteger(flags) ||
    flags < 0 ||
    !Number.isFinite(utime) ||
    !Number.isFinite(stime) ||
    startTimeTicks === undefined ||
    !/^\d+$/.test(startTimeTicks) ||
    !Number.isFinite(rssPages)
  ) {
    return null;
  }
  // `flags` is an unsigned 32-bit field; division keeps the PF_KTHREAD bit test free of sign issues.
  const isKernelThread = Math.floor(flags / PF_KTHREAD) % 2 === 1;
  return { pid, name, ppid, isKernelThread, utime, stime, startTimeTicks, rssPages };
}

export function parseProcPidUid(statusText: string): number | null {
  const match = /^Uid:\s+(\d+)/m.exec(statusText);
  return match ? Number(match[1]) : null;
}

export function parsePasswd(text: string): ReadonlyMap<number, string> {
  const users = new Map<number, string>();
  for (const line of text.split("\n")) {
    const [name, , uid] = line.split(":");
    const id = Number(uid);
    if (name && uid && Number.isInteger(id) && !users.has(id)) users.set(id, name);
  }
  return users;
}

export interface RawProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly startTimeTicks: string;
  readonly uid: number | null;
  readonly user: string | null;
  readonly name: string;
  readonly command: string;
  readonly uptimeSeconds: number | null;
  /** Cumulative CPU seconds. */
  readonly cpuSeconds: number;
  readonly rssBytes: number;
}

export interface RawHostSample {
  /** Monotonic milliseconds when `/proc/stat` and `/proc/diskstats` were read. */
  readonly monoMs: number;
  readonly hostname: string;
  readonly platform: string;
  readonly cpuCount: number;
  readonly cpu: ProcStat;
  readonly memoryTotalBytes: number;
  readonly memoryAvailableBytes: number | null;
  readonly memoryActiveBytes: number | null;
  readonly memoryCacheBytes: number | null;
  readonly mounts: ReadonlyArray<HostMonitorMount>;
  readonly disk: ReadonlyMap<string, DiskTotals> | null;
  readonly processes: ReadonlyArray<RawProcess>;
}

interface ProcessMemory {
  readonly cpuSeconds: number;
  readonly cpuPercent: HostMonitorMetricTriplet;
  readonly rssBytes: HostMonitorMetricTriplet;
}

export interface HostMonitorState {
  readonly version: number;
  readonly sampleCount: number;
  readonly lastMonoMs: number | null;
  readonly cpu: ProcStat | null;
  readonly disk: ReadonlyMap<string, DiskTotals> | null;
  readonly cpuTotal: HostMonitorMetricTriplet;
  readonly cores: ReadonlyMap<number, HostMonitorMetricTriplet>;
  readonly memoryUsedBytes: HostMonitorMetricTriplet;
  readonly memoryUsedFraction: HostMonitorMetricTriplet;
  readonly diskReadBytesPerSec: HostMonitorMetricTriplet;
  readonly diskWriteBytesPerSec: HostMonitorMetricTriplet;
  readonly processes: ReadonlyMap<string, ProcessMemory>;
  readonly history: ReadonlyArray<HostMonitorHistoryPoint>;
  readonly snapshot: HostMonitorSnapshot | null;
}

export const initialHostMonitorState: HostMonitorState = {
  version: 0,
  sampleCount: 0,
  lastMonoMs: null,
  cpu: null,
  disk: null,
  cpuTotal: NULL_TRIPLET,
  cores: new Map(),
  memoryUsedBytes: NULL_TRIPLET,
  memoryUsedFraction: NULL_TRIPLET,
  diskReadBytesPerSec: NULL_TRIPLET,
  diskWriteBytesPerSec: NULL_TRIPLET,
  processes: new Map(),
  history: [],
  snapshot: null,
};

function busyFraction(prev: CpuTimes | undefined | null, next: CpuTimes): number | null {
  if (!prev) return null;
  const total = next.total - prev.total;
  const idle = next.idle - prev.idle;
  // Counters go back after a CPU goes offline and returns; skip that interval.
  if (total <= 0 || idle < 0 || idle > total) return null;
  return clamp(1 - idle / total, 0, 1);
}

function rate(prev: number | null, next: number | null, dtSec: number): number | null {
  if (prev === null || next === null || dtSec <= 0) return null;
  const delta = next - prev;
  return delta < 0 ? null : delta / dtSec;
}

/** Sums per-device deltas across disks present in both samples so hotplug never creates fake spikes. */
function diskRate(
  prev: ReadonlyMap<string, DiskTotals> | null,
  next: ReadonlyMap<string, DiskTotals> | null,
  field: keyof DiskTotals,
  dtSec: number,
): number | null {
  if (prev === null || next === null || dtSec <= 0) return null;
  let total = 0;
  let counted = 0;
  for (const [device, current] of next) {
    const before = prev.get(device);
    if (before === undefined) continue;
    const perSecond = rate(before[field], current[field], dtSec);
    if (perSecond === null) continue;
    total += perSecond;
    counted += 1;
  }
  return counted > 0 ? total : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number | null, digits: number): number | null {
  if (value === null) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function roundTriplet(triplet: HostMonitorMetricTriplet, digits: number): HostMonitorMetricTriplet {
  return {
    live: round(triplet.live, digits),
    ewma30s: round(triplet.ewma30s, digits),
    ewma5m: round(triplet.ewma5m, digits),
  };
}

function processKey(pid: number, startTimeTicks: string): string {
  return `${pid}:${startTimeTicks}`;
}

/** The server and every process below it, guarded against pid cycles. */
export function collectDescendants(
  processes: ReadonlyArray<{ readonly pid: number; readonly ppid: number }>,
  rootPid: number,
): ReadonlySet<number> {
  const children = new Map<number, number[]>();
  for (const process of processes) {
    if (process.pid === process.ppid) continue;
    const list = children.get(process.ppid);
    if (list) list.push(process.pid);
    else children.set(process.ppid, [process.pid]);
  }
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.pop()!;
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return seen;
}

export interface ReduceContext {
  readonly nowEpochMs: number;
  readonly sampleIntervalMs: number;
  readonly serverPid: number;
}

export function reduceHostMonitorSample(
  prev: HostMonitorState,
  raw: RawHostSample,
  context: ReduceContext,
): HostMonitorState {
  const dtMs = prev.lastMonoMs === null ? 0 : Math.max(0, raw.monoMs - prev.lastMonoMs);
  const dtSec = dtMs / 1000;
  const cpuCount = Math.max(1, raw.cpuCount);

  const cpuLive = raw.cpu.overall ? busyFraction(prev.cpu?.overall, raw.cpu.overall) : null;
  const cpuTotal = stepTriplet(prev.cpuTotal, cpuLive, dtMs);
  const prevCores = new Map(prev.cpu?.cores.map((core) => [core.id, core]) ?? []);
  const cores = new Map<number, HostMonitorMetricTriplet>();
  for (const core of raw.cpu.cores) {
    cores.set(
      core.id,
      stepTriplet(prev.cores.get(core.id), busyFraction(prevCores.get(core.id), core), dtMs),
    );
  }

  const memoryUsed =
    raw.memoryAvailableBytes === null
      ? null
      : Math.max(0, raw.memoryTotalBytes - raw.memoryAvailableBytes);
  const memoryUsedBytes = stepTriplet(prev.memoryUsedBytes, memoryUsed, dtMs);
  const memoryUsedFraction = stepTriplet(
    prev.memoryUsedFraction,
    memoryUsed === null || raw.memoryTotalBytes <= 0 ? null : memoryUsed / raw.memoryTotalBytes,
    dtMs,
  );
  const diskReadBytesPerSec = stepTriplet(
    prev.diskReadBytesPerSec,
    diskRate(prev.disk, raw.disk, "readBytes", dtSec),
    dtMs,
  );
  const diskWriteBytesPerSec = stepTriplet(
    prev.diskWriteBytesPerSec,
    diskRate(prev.disk, raw.disk, "writeBytes", dtSec),
    dtMs,
  );

  const t3Pids = collectDescendants(raw.processes, context.serverPid);
  const processMemory = new Map<string, ProcessMemory>();
  const processes: HostMonitorProcess[] = [];
  for (const process of raw.processes) {
    const key = processKey(process.pid, process.startTimeTicks);
    const before = prev.processes.get(key);
    const perSecond = rate(before?.cpuSeconds ?? null, process.cpuSeconds, dtSec);
    const cpuSample = perSecond === null ? null : clamp(perSecond * 100, 0, cpuCount * 100);
    const memory: ProcessMemory = {
      cpuSeconds: process.cpuSeconds,
      cpuPercent: stepTriplet(before?.cpuPercent, cpuSample, dtMs),
      rssBytes: stepTriplet(before?.rssBytes, process.rssBytes, dtMs),
    };
    processMemory.set(key, memory);
    processes.push({
      pid: process.pid,
      ppid: process.ppid,
      startTimeTicks: process.startTimeTicks,
      uid: process.uid,
      user: process.user,
      name: process.name,
      command: process.command,
      uptimeSeconds: process.uptimeSeconds === null ? null : Math.floor(process.uptimeSeconds),
      isT3Process: t3Pids.has(process.pid),
      cpuPercent: roundTriplet(memory.cpuPercent, 1),
      rssBytes: roundTriplet(memory.rssBytes, 0),
    });
  }

  const sampleCount = prev.sampleCount + 1;
  const sampledAt = Math.max(0, Math.round(context.nowEpochMs));
  // The first sample only seeds the counters; rates exist from the second one on.
  const history =
    sampleCount < 2
      ? prev.history
      : [
          ...prev.history,
          {
            sampledAt,
            cpu: roundTriplet(cpuTotal, 4),
            memoryUsedFraction: roundTriplet(memoryUsedFraction, 4),
            diskReadBytesPerSec: roundTriplet(diskReadBytesPerSec, 0),
            diskWriteBytesPerSec: roundTriplet(diskWriteBytesPerSec, 0),
          },
        ].slice(-HISTORY_LIMIT);
  const version = prev.version + 1;
  const snapshot: HostMonitorSnapshot | null =
    sampleCount < 2
      ? null
      : {
          version,
          sampledAt,
          sampleIntervalMs: context.sampleIntervalMs,
          hostname: raw.hostname,
          platform: raw.platform,
          cpuCount: raw.cpuCount,
          cpuTotal: roundTriplet(cpuTotal, 4),
          cpuCores: [...cores]
            .toSorted(([left], [right]) => left - right)
            .map(([id, utilization]) => ({ id, utilization: roundTriplet(utilization, 4) })),
          memoryTotalBytes: raw.memoryTotalBytes,
          memoryUsedBytes: roundTriplet(memoryUsedBytes, 0),
          memoryAvailableBytes: raw.memoryAvailableBytes,
          memoryActiveBytes: raw.memoryActiveBytes,
          memoryCacheBytes: raw.memoryCacheBytes,
          mounts: raw.mounts,
          diskReadBytesPerSec: roundTriplet(diskReadBytesPerSec, 0),
          diskWriteBytesPerSec: roundTriplet(diskWriteBytesPerSec, 0),
          history,
          processes,
        };

  return {
    version,
    sampleCount,
    lastMonoMs: raw.monoMs,
    cpu: raw.cpu,
    disk: raw.disk,
    cpuTotal,
    cores,
    memoryUsedBytes,
    memoryUsedFraction,
    diskReadBytesPerSec,
    diskWriteBytesPerSec,
    processes: processMemory,
    history,
    snapshot,
  };
}
