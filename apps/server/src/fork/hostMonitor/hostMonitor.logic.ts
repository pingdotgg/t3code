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

export interface EwmaAccumulator {
  readonly value: number;
  readonly weight: number;
}

export interface MetricAccumulator {
  readonly live: number | null;
  readonly ewma30s: EwmaAccumulator | null;
  readonly ewma5m: EwmaAccumulator | null;
}

const NULL_METRIC: MetricAccumulator = { live: null, ewma30s: null, ewma5m: null };

/**
 * Weight-normalized continuous-time EWMA step over `dtMs`: accumulates `W = d*W_prev + alpha`
 * (`d = 2^(-dtMs/halfLifeMs)`, `alpha = 1 - d`) so constant signals stay unbiased across variable
 * intervals. Point gauges at `dtMs === 0` hold `{ value: sample, weight: 0 }` until `dtMs > 0`.
 */
export function ewmaStep(
  prev: EwmaAccumulator | null,
  sample: number | null,
  dtMs: number,
  halfLifeMs: number,
): EwmaAccumulator | null {
  if (sample === null || !Number.isFinite(sample)) return null;
  if (dtMs <= 0) {
    if (prev === null || prev.weight <= 0) return { value: sample, weight: 0 };
    return prev;
  }
  const decay = Math.pow(0.5, dtMs / halfLifeMs);
  const alpha = 1 - decay;
  if (alpha <= 0) {
    if (prev === null || prev.weight <= 0) return { value: sample, weight: 0 };
    return prev;
  }
  const decayedWeight = prev === null ? 0 : prev.weight * decay;
  const weight = Math.min(1, decayedWeight + alpha);
  const value =
    prev === null || decayedWeight <= 0
      ? sample
      : prev.value + (alpha / weight) * (sample - prev.value);
  return { value, weight };
}

function stepMetric(
  prev: MetricAccumulator | undefined,
  sample: number | null,
  dtMs: number,
): MetricAccumulator {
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

function parseCpuTimesBytes(bytes: Uint8Array, start: number, lineEnd: number): CpuTimes | null {
  let pos = start;
  let count = 0;
  let total = 0;
  let idle = 0;
  while (pos < lineEnd && count < 8) {
    while (pos < lineEnd && bytes[pos]! <= 0x20) pos += 1;
    if (pos >= lineEnd) break;
    const tokenStart = pos;
    while (pos < lineEnd && bytes[pos]! > 0x20) pos += 1;
    const value = parseAsciiInt(bytes, tokenStart, pos);
    if (!Number.isFinite(value)) return null;
    total += value;
    if (count === 3 || count === 4) idle += value;
    count += 1;
  }
  return count >= 4 ? { idle, total } : null;
}

/** Parses `/proc/stat` directly from UTF-8 bytes, stopping once the leading `cpu*` lines end. */
export function parseProcStatBytes(bytes: Uint8Array, length: number): ProcStat {
  let overall: CpuTimes | null = null;
  const cores: Array<CpuTimes & { readonly id: number }> = [];
  let pos = 0;
  while (pos < length) {
    let lineEnd = pos;
    while (lineEnd < length && bytes[lineEnd] !== 0x0a) lineEnd += 1;
    const nextLine = lineEnd + 1;
    if (lineEnd > pos && bytes[lineEnd - 1] === 0x0d) lineEnd -= 1;

    if (
      lineEnd - pos >= 4 &&
      bytes[pos] === 0x63 &&
      bytes[pos + 1] === 0x70 &&
      bytes[pos + 2] === 0x75
    ) {
      let labelEnd = pos + 3;
      while (labelEnd < lineEnd && bytes[labelEnd]! > 0x20) labelEnd += 1;
      if (labelEnd === pos + 3) {
        overall = parseCpuTimesBytes(bytes, labelEnd, lineEnd);
      } else {
        const id = parseAsciiInt(bytes, pos + 3, labelEnd);
        const times = parseCpuTimesBytes(bytes, labelEnd, lineEnd);
        if (Number.isInteger(id) && id >= 0 && times !== null) {
          cores.push({ id, idle: times.idle, total: times.total });
        }
      }
    } else if (overall !== null || cores.length > 0) {
      break;
    }

    pos = nextLine;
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

function matchesAsciiPrefix(
  bytes: Uint8Array,
  start: number,
  end: number,
  prefix: string,
): boolean {
  const prefixLen = prefix.length;
  if (end - start < prefixLen) return false;
  for (let i = 0; i < prefixLen; i += 1) {
    if (bytes[start + i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

function parseMeminfoKilobytes(bytes: Uint8Array, start: number, lineEnd: number): number | null {
  let pos = start;
  while (pos < lineEnd && (bytes[pos] === 0x20 || bytes[pos] === 0x09)) pos += 1;
  const numStart = pos;
  while (pos < lineEnd && bytes[pos]! >= 0x30 && bytes[pos]! <= 0x39) pos += 1;
  if (pos === numStart) return null;
  const kb = parseAsciiInt(bytes, numStart, pos);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

/** Parses `/proc/meminfo` directly from UTF-8 bytes without regexes, splitting, or a Map. */
export function parseProcMeminfoBytes(bytes: Uint8Array, length: number): ProcMeminfo {
  let memTotal: number | null = null;
  let memFree: number | null = null;
  let memAvailable: number | null = null;
  let buffers: number | null = null;
  let cached: number | null = null;
  let active: number | null = null;
  let found = 0;

  let pos = 0;
  while (pos < length && found < 6) {
    let lineEnd = pos;
    while (lineEnd < length && bytes[lineEnd] !== 0x0a) lineEnd += 1;
    const nextLine = lineEnd + 1;
    if (lineEnd > pos && bytes[lineEnd - 1] === 0x0d) lineEnd -= 1;

    const first = bytes[pos];
    if (first === 0x4d) {
      // M: MemTotal, MemFree, MemAvailable
      if (memTotal === null && matchesAsciiPrefix(bytes, pos, lineEnd, "MemTotal:")) {
        memTotal = parseMeminfoKilobytes(bytes, pos + 9, lineEnd);
        if (memTotal !== null) found += 1;
      } else if (memFree === null && matchesAsciiPrefix(bytes, pos, lineEnd, "MemFree:")) {
        memFree = parseMeminfoKilobytes(bytes, pos + 8, lineEnd);
        if (memFree !== null) found += 1;
      } else if (
        memAvailable === null &&
        matchesAsciiPrefix(bytes, pos, lineEnd, "MemAvailable:")
      ) {
        memAvailable = parseMeminfoKilobytes(bytes, pos + 13, lineEnd);
        if (memAvailable !== null) found += 1;
      }
    } else if (first === 0x42) {
      if (buffers === null && matchesAsciiPrefix(bytes, pos, lineEnd, "Buffers:")) {
        buffers = parseMeminfoKilobytes(bytes, pos + 8, lineEnd);
        if (buffers !== null) found += 1;
      }
    } else if (first === 0x43) {
      if (cached === null && matchesAsciiPrefix(bytes, pos, lineEnd, "Cached:")) {
        cached = parseMeminfoKilobytes(bytes, pos + 7, lineEnd);
        if (cached !== null) found += 1;
      }
    } else if (first === 0x41) {
      if (active === null && matchesAsciiPrefix(bytes, pos, lineEnd, "Active:")) {
        active = parseMeminfoKilobytes(bytes, pos + 7, lineEnd);
        if (active !== null) found += 1;
      }
    }

    pos = nextLine;
  }

  const available =
    memAvailable ??
    (memFree !== null && buffers !== null && cached !== null ? memFree + buffers + cached : null);
  return {
    totalBytes: memTotal,
    availableBytes: available,
    activeBytes: active,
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

interface ParsedMount extends MountEntry {
  readonly mountId: number;
  readonly parentId: number;
}

function decodeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

function isStrictAncestorPath(ancestor: string, descendant: string): boolean {
  if (ancestor === "/") return descendant !== "/" && descendant.startsWith("/");
  return (
    descendant.length > ancestor.length &&
    descendant.startsWith(ancestor) &&
    descendant.charCodeAt(ancestor.length) === 0x2f
  );
}

function hasStrictAncestorInSet(path: string, paths: ReadonlySet<string>): boolean {
  if (path === "/") return false;
  if (paths.has("/")) return true;
  let slash = path.lastIndexOf("/");
  while (slash > 0) {
    if (paths.has(path.slice(0, slash))) return true;
    slash = path.lastIndexOf("/", slash - 1);
  }
  return false;
}

function selectReachableSiblings(siblings: ReadonlyArray<ParsedMount>): ParsedMount[] {
  const lastByPath = new Map<string, ParsedMount>();
  for (const sibling of siblings) {
    lastByPath.set(sibling.mountPoint, sibling);
  }
  const paths = new Set(lastByPath.keys());
  const reachable: ParsedMount[] = [];
  for (const sibling of lastByPath.values()) {
    if (!hasStrictAncestorInSet(sibling.mountPoint, paths)) {
      reachable.push(sibling);
    }
  }
  return reachable;
}

/**
 * Visible local filesystem mounts, shortest path first, so `/` leads its device. Resolves mount
 * visibility through `mount_id`/`parent_id` ancestry so both direct overmounts and ancestor
 * overmounts hide covered child mounts. An OverlayFS counts only at `/`, the root of a container;
 * elsewhere it is another container's root seen from the host.
 */
export function parseProcMountinfo(text: string): ReadonlyArray<MountEntry> {
  const byId = new Map<number, ParsedMount>();
  for (const line of text.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator === -1) continue;
    const head = line.slice(0, separator).split(" ");
    const tail = line.slice(separator + 3).split(" ");
    const mountIdText = head[0];
    const parentIdText = head[1];
    const mountId = Number(mountIdText);
    const parentId = Number(parentIdText);
    const majorMinor = head[2];
    const mountPoint = head[4];
    const fsType = tail[0];
    if (
      !mountIdText ||
      !parentIdText ||
      !Number.isInteger(mountId) ||
      !Number.isInteger(parentId) ||
      !majorMinor ||
      !mountPoint ||
      !fsType
    ) {
      continue;
    }
    byId.set(mountId, {
      mountId,
      parentId,
      mountPoint: decodeMountField(mountPoint),
      device: decodeMountField(tail[1] ?? ""),
      fsType,
      majorMinor,
    });
  }

  const roots: ParsedMount[] = [];
  const childrenByParent = new Map<number, ParsedMount[]>();
  for (const entry of byId.values()) {
    if (entry.parentId === entry.mountId || !byId.has(entry.parentId)) {
      roots.push(entry);
    } else {
      const children = childrenByParent.get(entry.parentId);
      if (children === undefined) childrenByParent.set(entry.parentId, [entry]);
      else children.push(entry);
    }
  }

  const visible: MountEntry[] = [];
  const visited = new Set<number>();
  const queue = selectReachableSiblings(roots);
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (visited.has(current.mountId)) continue;
    visited.add(current.mountId);

    const children = childrenByParent.get(current.mountId);
    if (children !== undefined && children.length > 0) {
      let overmount: ParsedMount | null = null;
      for (const child of children) {
        if (child.mountPoint === current.mountPoint) {
          overmount = child;
        }
      }
      if (overmount !== null) {
        // Direct overmount hides `current` and every mount attached to paths under `current`.
        queue.push(overmount);
        continue;
      }
      const subChildren = children.filter((child) =>
        isStrictAncestorPath(current.mountPoint, child.mountPoint),
      );
      for (const reachable of selectReachableSiblings(subChildren)) {
        queue.push(reachable);
      }
    }

    visible.push({
      mountPoint: current.mountPoint,
      device: current.device,
      fsType: current.fsType,
      majorMinor: current.majorMinor,
    });
  }

  const entries = visible.filter(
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

function isAllAsciiDigits(value: string, start: number): boolean {
  const length = value.length;
  if (start >= length) return false;
  for (let i = start; i < length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/** The kernel names a partition after its disk, adding `p` when the disk name ends in a digit. */
function isPartitionOf(device: string, disk: string): boolean {
  const diskLen = disk.length;
  if (device.length <= diskLen || !device.startsWith(disk)) return false;
  const lastCode = disk.charCodeAt(diskLen - 1);
  if (lastCode >= 48 && lastCode <= 57) {
    return device.charCodeAt(diskLen) === 112 && isAllAsciiDigits(device, diskLen + 1);
  }
  return isAllAsciiDigits(device, diskLen);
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

function isVirtualBlockDeviceBytes(bytes: Uint8Array, start: number, end: number): boolean {
  const first = bytes[start];
  if (first === 0x6c) return matchesAsciiPrefix(bytes, start, end, "loop");
  if (first === 0x72) return matchesAsciiPrefix(bytes, start, end, "ram");
  if (first === 0x64) return matchesAsciiPrefix(bytes, start, end, "dm-");
  if (first === 0x6d) return matchesAsciiPrefix(bytes, start, end, "md");
  if (first === 0x73) return matchesAsciiPrefix(bytes, start, end, "sr");
  if (first === 0x7a) return matchesAsciiPrefix(bytes, start, end, "zram");
  if (first === 0x62) return matchesAsciiPrefix(bytes, start, end, "bcache");
  return false;
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

/** Parses `/proc/diskstats` directly from UTF-8 bytes, skipping virtual devices before allocating. */
export function parseProcDiskstatsBytes(
  bytes: Uint8Array,
  length: number,
): ReadonlyMap<string, DiskTotals> {
  const devices = new Map<string, DiskTotals>();
  let pos = 0;
  while (pos < length) {
    let lineEnd = pos;
    while (lineEnd < length && bytes[lineEnd] !== 0x0a) lineEnd += 1;
    const nextLine = lineEnd + 1;
    if (lineEnd > pos && bytes[lineEnd - 1] === 0x0d) lineEnd -= 1;

    let cursor = pos;
    let fieldIndex = 0;
    let nameStart = -1;
    let nameEnd = -1;
    let sectorsRead = Number.NaN;
    let sectorsWritten = Number.NaN;
    let skipLine = false;

    while (cursor < lineEnd && fieldIndex <= 9) {
      while (cursor < lineEnd && bytes[cursor]! <= 0x20) cursor += 1;
      if (cursor >= lineEnd) break;
      const tokenStart = cursor;
      while (cursor < lineEnd && bytes[cursor]! > 0x20) cursor += 1;
      const tokenEnd = cursor;

      if (fieldIndex === 2) {
        if (isVirtualBlockDeviceBytes(bytes, tokenStart, tokenEnd)) {
          skipLine = true;
          break;
        }
        nameStart = tokenStart;
        nameEnd = tokenEnd;
      } else if (fieldIndex === 5) {
        sectorsRead = parseAsciiInt(bytes, tokenStart, tokenEnd);
      } else if (fieldIndex === 9) {
        sectorsWritten = parseAsciiInt(bytes, tokenStart, tokenEnd);
      }
      fieldIndex += 1;
    }

    if (
      !skipLine &&
      fieldIndex >= 10 &&
      nameStart !== -1 &&
      Number.isFinite(sectorsRead) &&
      Number.isFinite(sectorsWritten)
    ) {
      devices.set(asciiSlice(bytes, nameStart, nameEnd), {
        readBytes: sectorsRead * 512,
        writeBytes: sectorsWritten * 512,
      });
    }

    pos = nextLine;
  }

  if (devices.size <= 1) return devices;
  const names = [...devices.keys()];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]!;
    for (let j = 0; j < names.length; j += 1) {
      if (i !== j && isPartitionOf(name, names[j]!)) {
        devices.delete(name);
        break;
      }
    }
  }
  return devices;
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

/** Scratch target filled by `parseProcPidStatBytes` to avoid per-PID allocations on the hot path. */
export interface MutablePidStat {
  pid: number;
  nameStart: number;
  nameEnd: number;
  ppid: number;
  isKernelThread: boolean;
  utime: number;
  stime: number;
  startTicksStart: number;
  startTicksEnd: number;
  rssPages: number;
}

const PF_KTHREAD = 0x00200000;

function parseAsciiInt(bytes: Uint8Array, start: number, end: number): number {
  if (start >= end) return Number.NaN;
  let pos = start;
  let negative = false;
  if (bytes[pos] === 0x2d) {
    negative = true;
    pos += 1;
    if (pos >= end) return Number.NaN;
  }
  let value = 0;
  for (; pos < end; pos += 1) {
    const digit = bytes[pos]! - 0x30;
    if (digit < 0 || digit > 9) return Number.NaN;
    value = value * 10 + digit;
  }
  return negative ? -value : value;
}

function isAsciiDigits(bytes: Uint8Array, start: number, end: number): boolean {
  if (start >= end) return false;
  for (let pos = start; pos < end; pos += 1) {
    const digit = bytes[pos]! - 0x30;
    if (digit < 0 || digit > 9) return false;
  }
  return true;
}

/**
 * Parses `/proc/<pid>/stat` directly from UTF-8 bytes without allocating strings or arrays.
 * `comm` spans the first `(` to the last `)` because it may contain spaces and parentheses.
 */
export function parseProcPidStatBytes(
  bytes: Uint8Array,
  length: number,
  out: MutablePidStat,
): boolean {
  let open = -1;
  for (let i = 0; i < length; i += 1) {
    if (bytes[i] === 0x28) {
      open = i;
      break;
    }
  }
  if (open === -1) return false;

  let close = -1;
  for (let i = length - 1; i > open; i -= 1) {
    if (bytes[i] === 0x29) {
      close = i;
      break;
    }
  }
  if (close === -1) return false;

  let pidStart = 0;
  while (pidStart < open && bytes[pidStart]! <= 0x20) pidStart += 1;
  let pidEnd = open;
  while (pidEnd > pidStart && bytes[pidEnd - 1]! <= 0x20) pidEnd -= 1;
  const pid = parseAsciiInt(bytes, pidStart, pidEnd);
  if (!Number.isInteger(pid) || pid <= 0) return false;

  let ppid = Number.NaN;
  let flags = Number.NaN;
  let utime = Number.NaN;
  let stime = Number.NaN;
  let startTicksStart = -1;
  let startTicksEnd = -1;
  let rssPages = Number.NaN;

  let pos = close + 1;
  let fieldIndex = 0;
  while (pos < length && fieldIndex <= 21) {
    while (pos < length && bytes[pos]! <= 0x20) pos += 1;
    if (pos >= length) break;
    const tokenStart = pos;
    while (pos < length && bytes[pos]! > 0x20) pos += 1;
    const tokenEnd = pos;

    if (fieldIndex === 1) {
      ppid = parseAsciiInt(bytes, tokenStart, tokenEnd);
    } else if (fieldIndex === 6) {
      flags = parseAsciiInt(bytes, tokenStart, tokenEnd);
      if (
        Number.isInteger(ppid) &&
        Number.isInteger(flags) &&
        flags >= 0 &&
        Math.floor(flags / PF_KTHREAD) % 2 === 1
      ) {
        out.pid = pid;
        out.nameStart = open + 1;
        out.nameEnd = close;
        out.ppid = ppid;
        out.isKernelThread = true;
        out.utime = 0;
        out.stime = 0;
        out.startTicksStart = 0;
        out.startTicksEnd = 0;
        out.rssPages = 0;
        return true;
      }
    } else if (fieldIndex === 11) {
      utime = parseAsciiInt(bytes, tokenStart, tokenEnd);
    } else if (fieldIndex === 12) {
      stime = parseAsciiInt(bytes, tokenStart, tokenEnd);
    } else if (fieldIndex === 19) {
      if (!isAsciiDigits(bytes, tokenStart, tokenEnd)) return false;
      startTicksStart = tokenStart;
      startTicksEnd = tokenEnd;
    } else if (fieldIndex === 21) {
      rssPages = parseAsciiInt(bytes, tokenStart, tokenEnd);
    }
    fieldIndex += 1;
  }

  if (
    fieldIndex <= 21 ||
    !Number.isInteger(ppid) ||
    !Number.isInteger(flags) ||
    flags < 0 ||
    !Number.isFinite(utime) ||
    !Number.isFinite(stime) ||
    startTicksStart === -1 ||
    !Number.isFinite(rssPages)
  ) {
    return false;
  }

  // `flags` is an unsigned 32-bit field; division keeps the PF_KTHREAD bit test free of sign issues.
  out.pid = pid;
  out.nameStart = open + 1;
  out.nameEnd = close;
  out.ppid = ppid;
  out.isKernelThread = Math.floor(flags / PF_KTHREAD) % 2 === 1;
  out.utime = utime;
  out.stime = stime;
  out.startTicksStart = startTicksStart;
  out.startTicksEnd = startTicksEnd;
  out.rssPages = rssPages;
  return true;
}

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

/** Parses the real UID from `/proc/<pid>/status` bytes without allocating a string. */
export function parseProcPidUidBytes(bytes: Uint8Array, length: number): number | null {
  let pos = 0;
  while (pos < length) {
    let lineEnd = pos;
    while (lineEnd < length && bytes[lineEnd] !== 0x0a) lineEnd += 1;
    const nextLine = lineEnd + 1;
    if (lineEnd > pos && bytes[lineEnd - 1] === 0x0d) lineEnd -= 1;

    if (
      lineEnd - pos >= 5 &&
      bytes[pos] === 0x55 &&
      bytes[pos + 1] === 0x69 &&
      bytes[pos + 2] === 0x64 &&
      bytes[pos + 3] === 0x3a
    ) {
      let cursor = pos + 4;
      while (cursor < lineEnd && (bytes[cursor] === 0x20 || bytes[cursor] === 0x09)) cursor += 1;
      const numStart = cursor;
      while (cursor < lineEnd && bytes[cursor]! >= 0x30 && bytes[cursor]! <= 0x39) cursor += 1;
      if (cursor === numStart) return null;
      const uid = parseAsciiInt(bytes, numStart, cursor);
      return Number.isInteger(uid) ? uid : null;
    }

    pos = nextLine;
  }
  return null;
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

const AT_NULL = 0n;
const AT_PAGESZ = 6n;
const AT_CLKTCK = 17n;

export interface ProcAuxv {
  readonly pageSize: number | null;
  readonly clockTicks: number | null;
}

/** Parses Linux `/proc/self/auxv` `(a_type, a_val)` pairs for `AT_PAGESZ` and `AT_CLKTCK`. */
export function parseProcAuxv(
  bytes: Uint8Array,
  options: { readonly wordBytes: 4 | 8; readonly littleEndian: boolean },
): ProcAuxv {
  const { wordBytes, littleEndian } = options;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entryBytes = wordBytes * 2;
  let pageSize: number | null = null;
  let clockTicks: number | null = null;

  for (let offset = 0; offset + entryBytes <= bytes.byteLength; offset += entryBytes) {
    const type =
      wordBytes === 8
        ? view.getBigUint64(offset, littleEndian)
        : BigInt(view.getUint32(offset, littleEndian));
    if (type === AT_NULL) break;
    if (type !== AT_PAGESZ && type !== AT_CLKTCK) continue;

    const rawValue =
      wordBytes === 8
        ? view.getBigUint64(offset + wordBytes, littleEndian)
        : BigInt(view.getUint32(offset + wordBytes, littleEndian));
    const value = Number(rawValue);
    if (Number.isSafeInteger(value) && value > 0) {
      if (type === AT_PAGESZ) pageSize = value;
      else clockTicks = value;
    }
  }

  return { pageSize, clockTicks };
}

export type HostSampleScope = "vitalsOnly" | "fullIdle" | "full" | "processesOnly" | "metadataOnly";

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

export interface RawVitals {
  readonly hostname: string;
  readonly platform: string;
  readonly cpuCount: number;
  readonly cpu: ProcStat;
  readonly memoryTotalBytes: number;
  readonly memoryAvailableBytes: number | null;
  readonly memoryActiveBytes: number | null;
  readonly memoryCacheBytes: number | null;
  readonly disk: ReadonlyMap<string, DiskTotals> | null;
}

export interface RawHostSample {
  /** Monotonic milliseconds recorded right after reading `/proc/stat` and `/proc/diskstats`. */
  readonly vitalsMonoMs: number | null;
  /** Monotonic milliseconds recorded right when reading `/proc/<pid>/stat`. */
  readonly processesMonoMs: number | null;
  /** Present on `vitalsOnly`, `fullIdle`, and `full` samples; null on `processesOnly`/`metadataOnly`. */
  readonly vitals: RawVitals | null;
  /** Present when mounts were freshly probed (`full`, `processesOnly`, `metadataOnly`); null otherwise. */
  readonly mounts: ReadonlyArray<HostMonitorMount> | null;
  /** Present on `fullIdle`, `full`, `processesOnly`, and `metadataOnly`; null on `vitalsOnly`. */
  readonly processes: ReadonlyArray<RawProcess> | null;
  /** True when `processes` and `mounts` include live `status`/`cmdline`/`uptime` metadata. */
  readonly hasMetadata: boolean;
  /**
   * True when this sample only hydrates missing metadata (mounts, command, uid, user, uptime)
   * for already-tracked processes without advancing process CPU counters or EWMA accumulators.
   */
  readonly metadataOnly?: boolean;
}

interface ProcessMemory {
  readonly raw: RawProcess;
  readonly cpuSeconds: number;
  readonly cpuPercent: MetricAccumulator;
  readonly rssBytes: MetricAccumulator;
}

interface HostSampleMetadata {
  readonly sampledAt: number;
  readonly sampleIntervalMs: number;
  readonly serverPid: number;
  readonly hostname: string;
  readonly platform: string;
  readonly cpuCount: number;
  readonly memoryTotalBytes: number;
  readonly memoryAvailableBytes: number | null;
  readonly memoryActiveBytes: number | null;
  readonly memoryCacheBytes: number | null;
  readonly mounts: ReadonlyArray<HostMonitorMount>;
}

export interface HostMonitorState {
  readonly version: number;
  readonly vitalsSampleCount: number;
  readonly processSampleCount: number;
  readonly processesHaveMetadata: boolean;
  readonly lastVitalsMonoMs: number | null;
  readonly lastProcessesMonoMs: number | null;
  readonly cpu: ProcStat | null;
  readonly disk: ReadonlyMap<string, DiskTotals> | null;
  readonly cpuTotal: MetricAccumulator;
  readonly cores: ReadonlyMap<number, MetricAccumulator>;
  readonly memoryUsedBytes: MetricAccumulator;
  readonly memoryUsedFraction: MetricAccumulator;
  readonly diskReadBytesPerSec: MetricAccumulator;
  readonly diskWriteBytesPerSec: MetricAccumulator;
  readonly processes: ReadonlyMap<string, ProcessMemory>;
  readonly history: ReadonlyArray<HostMonitorHistoryPoint>;
  readonly latestMeta: HostSampleMetadata | null;
}

export const initialHostMonitorState: HostMonitorState = {
  version: 0,
  vitalsSampleCount: 0,
  processSampleCount: 0,
  processesHaveMetadata: false,
  lastVitalsMonoMs: null,
  lastProcessesMonoMs: null,
  cpu: null,
  disk: null,
  cpuTotal: NULL_METRIC,
  cores: new Map(),
  memoryUsedBytes: NULL_METRIC,
  memoryUsedFraction: NULL_METRIC,
  diskReadBytesPerSec: NULL_METRIC,
  diskWriteBytesPerSec: NULL_METRIC,
  processes: new Map(),
  history: [],
  latestMeta: null,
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

function toRoundedTriplet(metric: MetricAccumulator, digits: number): HostMonitorMetricTriplet {
  return {
    live: round(metric.live, digits),
    ewma30s: round(metric.ewma30s?.value ?? null, digits),
    ewma5m: round(metric.ewma5m?.value ?? null, digits),
  };
}

function processKey(pid: number, startTimeTicks: string): string {
  return `${pid}:${startTimeTicks}`;
}

function findPrevCore(
  prevCores: ReadonlyArray<CpuTimes & { readonly id: number }> | undefined,
  index: number,
  id: number,
): CpuTimes | undefined {
  if (prevCores === undefined) return undefined;
  const direct = prevCores[index];
  if (direct !== undefined && direct.id === id) return direct;
  for (let i = 0; i < prevCores.length; i += 1) {
    const candidate = prevCores[i]!;
    if (candidate.id === id) return candidate;
  }
  return undefined;
}

/** The server and every process below it, guarded against pid cycles. */
export function collectDescendants(
  processes: Iterable<{ readonly pid: number; readonly ppid: number }>,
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

/**
 * Advances internal EWMA accumulators and rolling history without allocating a snapshot payload.
 * Call `materializeHostMonitorSnapshot` lazily when serving a client request.
 */
export function reduceHostMonitorSample(
  prev: HostMonitorState,
  raw: RawHostSample,
  context: ReduceContext,
): HostMonitorState {
  const sampledAt = Math.max(0, Math.round(context.nowEpochMs));

  if (raw.metadataOnly === true) {
    let nextProcesses = prev.processes;
    if (raw.processes !== null && prev.processes.size > 0) {
      const freshByKey = new Map<string, RawProcess>();
      for (let i = 0; i < raw.processes.length; i += 1) {
        const proc = raw.processes[i]!;
        freshByKey.set(processKey(proc.pid, proc.startTimeTicks), proc);
      }
      const hydrated = new Map<string, ProcessMemory>();
      for (const [key, entry] of prev.processes) {
        const fresh = freshByKey.get(key);
        hydrated.set(
          key,
          fresh === undefined
            ? entry
            : {
                ...entry,
                raw: {
                  ...entry.raw,
                  uid: fresh.uid,
                  user: fresh.user,
                  name: fresh.name,
                  command: fresh.command,
                  uptimeSeconds: fresh.uptimeSeconds,
                },
              },
        );
      }
      nextProcesses = hydrated;
    }

    const nextMeta =
      prev.latestMeta === null
        ? null
        : {
            ...prev.latestMeta,
            sampledAt,
            sampleIntervalMs: context.sampleIntervalMs,
            serverPid: context.serverPid,
            mounts: raw.mounts ?? prev.latestMeta.mounts,
          };

    return {
      ...prev,
      version: prev.version + 1,
      processesHaveMetadata: prev.processesHaveMetadata || raw.hasMetadata,
      processes: nextProcesses,
      latestMeta: nextMeta,
    };
  }

  let vitalsSampleCount = prev.vitalsSampleCount;
  let lastVitalsMonoMs = prev.lastVitalsMonoMs;
  let cpu = prev.cpu;
  let disk = prev.disk;
  let cpuTotal = prev.cpuTotal;
  let cores = prev.cores;
  let memoryUsedBytes = prev.memoryUsedBytes;
  let memoryUsedFraction = prev.memoryUsedFraction;
  let diskReadBytesPerSec = prev.diskReadBytesPerSec;
  let diskWriteBytesPerSec = prev.diskWriteBytesPerSec;
  let history = prev.history;
  let latestMeta = prev.latestMeta;

  if (raw.vitals !== null) {
    const vitals = raw.vitals;
    const vitalsMonoMs = raw.vitalsMonoMs ?? 0;
    const dtVitalsMs =
      prev.lastVitalsMonoMs === null ? 0 : Math.max(0, vitalsMonoMs - prev.lastVitalsMonoMs);
    const dtVitalsSec = dtVitalsMs / 1000;

    const cpuLive = vitals.cpu.overall ? busyFraction(prev.cpu?.overall, vitals.cpu.overall) : null;
    cpuTotal = stepMetric(prev.cpuTotal, cpuLive, dtVitalsMs);

    const nextCores = new Map<number, MetricAccumulator>();
    const prevCoreList = prev.cpu?.cores;
    for (let i = 0; i < vitals.cpu.cores.length; i += 1) {
      const core = vitals.cpu.cores[i]!;
      nextCores.set(
        core.id,
        stepMetric(
          prev.cores.get(core.id),
          busyFraction(findPrevCore(prevCoreList, i, core.id), core),
          dtVitalsMs,
        ),
      );
    }
    cores = nextCores;

    const memoryUsed =
      vitals.memoryAvailableBytes === null
        ? null
        : Math.max(0, vitals.memoryTotalBytes - vitals.memoryAvailableBytes);
    memoryUsedBytes = stepMetric(prev.memoryUsedBytes, memoryUsed, dtVitalsMs);
    memoryUsedFraction = stepMetric(
      prev.memoryUsedFraction,
      memoryUsed === null || vitals.memoryTotalBytes <= 0
        ? null
        : memoryUsed / vitals.memoryTotalBytes,
      dtVitalsMs,
    );
    diskReadBytesPerSec = stepMetric(
      prev.diskReadBytesPerSec,
      diskRate(prev.disk, vitals.disk, "readBytes", dtVitalsSec),
      dtVitalsMs,
    );
    diskWriteBytesPerSec = stepMetric(
      prev.diskWriteBytesPerSec,
      diskRate(prev.disk, vitals.disk, "writeBytes", dtVitalsSec),
      dtVitalsMs,
    );

    vitalsSampleCount = prev.vitalsSampleCount + 1;
    lastVitalsMonoMs = vitalsMonoMs;
    cpu = vitals.cpu;
    disk = vitals.disk;

    // The first vitals sample only seeds counters; rates exist from the second one on.
    if (vitalsSampleCount >= 2) {
      const point: HostMonitorHistoryPoint = {
        sampledAt,
        cpu: toRoundedTriplet(cpuTotal, 4),
        memoryUsedFraction: toRoundedTriplet(memoryUsedFraction, 4),
        diskReadBytesPerSec: toRoundedTriplet(diskReadBytesPerSec, 0),
        diskWriteBytesPerSec: toRoundedTriplet(diskWriteBytesPerSec, 0),
      };
      const nextHistory =
        prev.history.length >= HISTORY_LIMIT
          ? prev.history.slice(prev.history.length - HISTORY_LIMIT + 1)
          : prev.history.slice();
      nextHistory.push(point);
      history = nextHistory;
    }

    latestMeta = {
      sampledAt,
      sampleIntervalMs: context.sampleIntervalMs,
      serverPid: context.serverPid,
      hostname: vitals.hostname,
      platform: vitals.platform,
      cpuCount: vitals.cpuCount,
      memoryTotalBytes: vitals.memoryTotalBytes,
      memoryAvailableBytes: vitals.memoryAvailableBytes,
      memoryActiveBytes: vitals.memoryActiveBytes,
      memoryCacheBytes: vitals.memoryCacheBytes,
      mounts: raw.mounts ?? prev.latestMeta?.mounts ?? [],
    };
  } else if (latestMeta !== null) {
    latestMeta = {
      ...latestMeta,
      sampledAt,
      sampleIntervalMs: context.sampleIntervalMs,
      serverPid: context.serverPid,
      mounts: raw.mounts ?? latestMeta.mounts,
    };
  }

  let processes = prev.processes;
  let processSampleCount = prev.processSampleCount;
  let processesHaveMetadata = prev.processesHaveMetadata;
  let lastProcessesMonoMs = prev.lastProcessesMonoMs;

  if (raw.processes !== null) {
    const processesMonoMs = raw.processesMonoMs ?? 0;
    const dtProcessMs =
      prev.lastProcessesMonoMs === null
        ? 0
        : Math.max(0, processesMonoMs - prev.lastProcessesMonoMs);
    const dtProcessSec = dtProcessMs / 1000;
    const cpuCount = Math.max(1, latestMeta?.cpuCount ?? 1);
    const nextProcesses = new Map<string, ProcessMemory>();

    for (let i = 0; i < raw.processes.length; i += 1) {
      const process = raw.processes[i]!;
      const key = processKey(process.pid, process.startTimeTicks);
      const before = prev.processes.get(key);
      const perSecond = rate(before?.cpuSeconds ?? null, process.cpuSeconds, dtProcessSec);
      const cpuSample = perSecond === null ? null : clamp(perSecond * 100, 0, cpuCount * 100);
      nextProcesses.set(key, {
        raw: process,
        cpuSeconds: process.cpuSeconds,
        cpuPercent: stepMetric(before?.cpuPercent, cpuSample, dtProcessMs),
        rssBytes: stepMetric(
          before?.rssBytes,
          process.rssBytes,
          before === undefined ? 0 : dtProcessMs,
        ),
      });
    }

    processes = nextProcesses;
    processSampleCount = prev.processSampleCount + 1;
    processesHaveMetadata = raw.hasMetadata;
    lastProcessesMonoMs = processesMonoMs;
  }

  return {
    version: prev.version + 1,
    vitalsSampleCount,
    processSampleCount,
    processesHaveMetadata,
    lastVitalsMonoMs,
    lastProcessesMonoMs,
    cpu,
    disk,
    cpuTotal,
    cores,
    memoryUsedBytes,
    memoryUsedFraction,
    diskReadBytesPerSec,
    diskWriteBytesPerSec,
    processes,
    history,
    latestMeta,
  };
}

/** Materializes the wire snapshot lazily from reduced state, or `null` while warming up. */
export function materializeHostMonitorSnapshot(
  state: HostMonitorState,
): HostMonitorSnapshot | null {
  if (state.vitalsSampleCount < 2 || state.processSampleCount < 2 || state.latestMeta === null) {
    return null;
  }
  const meta = state.latestMeta;
  const rawList: RawProcess[] = [];
  for (const entry of state.processes.values()) {
    rawList.push(entry.raw);
  }
  const t3Pids = collectDescendants(rawList, meta.serverPid);

  const processes: HostMonitorProcess[] = [];
  for (const entry of state.processes.values()) {
    const process = entry.raw;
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
      cpuPercent: toRoundedTriplet(entry.cpuPercent, 1),
      rssBytes: toRoundedTriplet(entry.rssBytes, 0),
    });
  }

  const cpuCores = [...state.cores]
    .toSorted(([left], [right]) => left - right)
    .map(([id, utilization]) => ({ id, utilization: toRoundedTriplet(utilization, 4) }));

  return {
    version: state.version,
    sampledAt: meta.sampledAt,
    sampleIntervalMs: meta.sampleIntervalMs,
    hostname: meta.hostname,
    platform: meta.platform,
    cpuCount: meta.cpuCount,
    cpuTotal: toRoundedTriplet(state.cpuTotal, 4),
    cpuCores,
    memoryTotalBytes: meta.memoryTotalBytes,
    memoryUsedBytes: toRoundedTriplet(state.memoryUsedBytes, 0),
    memoryAvailableBytes: meta.memoryAvailableBytes,
    memoryActiveBytes: meta.memoryActiveBytes,
    memoryCacheBytes: meta.memoryCacheBytes,
    mounts: meta.mounts,
    diskReadBytesPerSec: toRoundedTriplet(state.diskReadBytesPerSec, 0),
    diskWriteBytesPerSec: toRoundedTriplet(state.diskWriteBytesPerSec, 0),
    history: state.history,
    processes,
  };
}
