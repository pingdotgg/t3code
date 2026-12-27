import type { HostDiskSnapshot, HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";

export const percentOf = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

const percentUsed = (used: number, total: number) => (total > 0 ? percentOf(used / total) : 0);

const WINDOWS_DRIVE_ROOT = /^([A-Za-z]):\\?$/;

function formatHostDiskName(disk: Pick<HostDiskSnapshot, "mount" | "label">): string {
  const driveMatch = WINDOWS_DRIVE_ROOT.exec(disk.mount);
  if (driveMatch) {
    const drive = `${driveMatch[1]!.toUpperCase()}:`;
    return disk.label ? `${disk.label} (${drive})` : drive;
  }
  return disk.label ?? disk.mount;
}

interface DiskUsage {
  readonly freeBytes: number;
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
}

interface HostDiskEntry extends DiskUsage {
  readonly mount: string;
  readonly displayName: string;
  readonly isT3Storage: boolean;
}

export interface HostStorageSummary {
  readonly primary: DiskUsage;
  readonly primarySource: "t3" | "disks";
  /** All mounted local disks reported by the server, sorted with T3 storage first. */
  readonly disks: ReadonlyArray<HostDiskEntry>;
  readonly combined: DiskUsage | null;
}

export function summarizeHostStorage(
  snapshot: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes" | "disks">,
): HostStorageSummary | null {
  const disks: Array<HostDiskEntry> = [];
  let wslDriveCount = 0;
  let totalAllBytes = 0;
  let freeAllBytes = 0;
  for (const entry of snapshot.disks ?? []) {
    if (entry.totalBytes <= 0) continue;
    if (entry.isWslDrive) wslDriveCount++;
    const freeBytes = Math.min(entry.totalBytes, Math.max(0, entry.freeBytes));
    const usedBytes = entry.totalBytes - freeBytes;
    totalAllBytes += entry.totalBytes;
    freeAllBytes += freeBytes;
    disks.push({
      mount: entry.mount,
      displayName: formatHostDiskName(entry),
      freeBytes,
      usedBytes,
      totalBytes: entry.totalBytes,
      usedPercent: percentUsed(usedBytes, entry.totalBytes),
      isT3Storage: entry.isT3Storage === true,
    });
  }
  const usedAllBytes = Math.max(0, totalAllBytes - freeAllBytes);
  // A Windows drive can contain the WSL virtual disk. Mount data cannot tell us which one.
  const mixed = wslDriveCount > 0 && wslDriveCount < disks.length;
  const combined = mixed
    ? null
    : {
        freeBytes: freeAllBytes,
        usedBytes: usedAllBytes,
        totalBytes: totalAllBytes,
        usedPercent: percentUsed(usedAllBytes, totalAllBytes),
      };

  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  if (diskFree !== null && diskTotal !== null && diskTotal > 0) {
    const primaryFree = Math.min(diskTotal, Math.max(0, diskFree));
    const primaryUsed = diskTotal - primaryFree;
    return {
      primary: {
        freeBytes: primaryFree,
        usedBytes: primaryUsed,
        totalBytes: diskTotal,
        usedPercent: percentUsed(primaryUsed, diskTotal),
      },
      primarySource: "t3",
      disks,
      combined,
    };
  }

  if (disks.length > 0 && totalAllBytes > 0) {
    return {
      primary: combined ?? disks[0]!,
      primarySource: "disks",
      disks,
      combined,
    };
  }

  return null;
}

export interface SystemMonitorHistoryPoint {
  readonly sampledAt: number;
  readonly cpuPercent: number | null;
  readonly memoryPercent: number;
  readonly corePercents: readonly number[];
  readonly diskBps: number | null;
  readonly networkBps: number | null;
  readonly gpuPercents: ReadonlyMap<string, number | null>;
}

export const MONITOR_WINDOW_MS = 60_000;
const DEFAULT_HISTORY_MAX_POINTS = 61;

export function appendSystemMonitorHistory(
  history: ReadonlyArray<SystemMonitorHistoryPoint>,
  snapshot: HostResourcesSnapshot,
  maxPoints = DEFAULT_HISTORY_MAX_POINTS,
): ReadonlyArray<SystemMonitorHistoryPoint> {
  if (history.length > 0 && history[history.length - 1]!.sampledAt === snapshot.sampledAt) {
    return history;
  }
  const summary = summarizeHostResources(snapshot);

  const point: SystemMonitorHistoryPoint = {
    sampledAt: snapshot.sampledAt,
    cpuPercent: summary.cpuPercent,
    memoryPercent: summary.memory.usedPercent,
    corePercents: summary.cpuCores.map((core) => core.percent),
    diskBps: snapshot.diskIo
      ? snapshot.diskIo.readBytesPerSec + snapshot.diskIo.writeBytesPerSec
      : null,
    networkBps: summary.network.length
      ? summary.networkTotals.rxBytesPerSec + summary.networkTotals.txBytesPerSec
      : null,
    gpuPercents: new Map(summary.gpus.map((gpu) => [gpu.key, gpu.usedPercent])),
  };
  const next = [
    ...history.filter(
      (previous) =>
        previous.sampledAt >= point.sampledAt - MONITOR_WINDOW_MS &&
        previous.sampledAt < point.sampledAt,
    ),
    point,
  ];
  return next.length > maxPoints ? next.slice(next.length - maxPoints) : next;
}

export function formatBytesPerSecond(bytesPerSec: number): string {
  const value = Math.max(0, bytesPerSec);
  if (value < 1024) return `${Math.round(value)} B/s`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB/s`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB/s`;
  return `${(value / 1024 ** 3).toFixed(2)} GB/s`;
}

export function formatFrequencyGhz(mhz: number | null | undefined): string | null {
  if (mhz === null || mhz === undefined || !Number.isFinite(mhz) || mhz <= 0) return null;
  return mhz >= 1000 ? `${(mhz / 1000).toFixed(2)} GHz` : `${Math.round(mhz)} MHz`;
}

export function summarizeHostResources(snapshot: HostResourcesSnapshot) {
  const totalBytes = snapshot.totalMemoryBytes;
  const usedBytes = Math.max(0, totalBytes - snapshot.availableMemoryBytes);
  const swapTotalBytes = snapshot.swapTotalBytes ?? 0;
  const swapUsedBytes = Math.min(swapTotalBytes, Math.max(0, snapshot.swapUsedBytes ?? 0));
  return {
    cpuPercent: snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization),
    cpuCores: (snapshot.cpuCores ?? []).map((fraction, core) => ({
      id: `core-${core}`,
      label: `C${core}`,
      percent: percentOf(fraction),
    })),
    cpuFrequencyLabel: formatFrequencyGhz(snapshot.cpuFrequencyMhz),
    cpuTemperatureC: snapshot.cpuTemperatureC ?? null,
    loadAverage: snapshot.loadAverage ?? null,
    memory: {
      usedBytes,
      availableBytes: snapshot.availableMemoryBytes,
      cachedBytes: snapshot.memoryCachedBytes ?? null,
      totalBytes,
      usedPercent: percentUsed(usedBytes, totalBytes),
    },
    swap:
      swapTotalBytes > 0
        ? {
            usedBytes: swapUsedBytes,
            totalBytes: swapTotalBytes,
            usedPercent: percentUsed(swapUsedBytes, swapTotalBytes),
          }
        : null,
    gpus: (snapshot.gpus ?? []).map((gpu, index) => ({
      ...gpu,
      key: `${gpu.name}:${index}`,
      usedPercent: gpu.utilization === null ? null : percentOf(gpu.utilization),
      vramUsedPercent:
        gpu.usedMemoryBytes !== null && gpu.totalMemoryBytes !== null && gpu.totalMemoryBytes > 0
          ? percentUsed(gpu.usedMemoryBytes, gpu.totalMemoryBytes)
          : null,
    })),
    storage: summarizeHostStorage(snapshot),
    diskIo: snapshot.diskIo ?? null,
    network: snapshot.network ?? [],
    networkTotals: {
      rxBytesPerSec: (snapshot.network ?? []).reduce((sum, iface) => sum + iface.rxBytesPerSec, 0),
      txBytesPerSec: (snapshot.network ?? []).reduce((sum, iface) => sum + iface.txBytesPerSec, 0),
    },
    processCount: snapshot.processCount ?? null,
    runningProcessCount: snapshot.runningProcessCount ?? null,
    topProcesses: snapshot.topProcesses ?? [],
  };
}
