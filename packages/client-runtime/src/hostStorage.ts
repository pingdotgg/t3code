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

export function summarizeHostResources(snapshot: HostResourcesSnapshot) {
  const totalBytes = snapshot.totalMemoryBytes;
  const usedBytes = Math.max(0, totalBytes - snapshot.availableMemoryBytes);
  return {
    cpuPercent: snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization),
    memory: { usedBytes, totalBytes, usedPercent: percentUsed(usedBytes, totalBytes) },
    gpus: (snapshot.gpus ?? []).map((gpu, index) => ({
      ...gpu,
      key: `${gpu.name}:${index}`,
      usedPercent: gpu.utilization === null ? null : percentOf(gpu.utilization),
    })),
    storage: summarizeHostStorage(snapshot),
  };
}
