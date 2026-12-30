import type { HostDiskSnapshot, HostResourcesSnapshot } from "@dume/contracts/resourceTelemetry";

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
  readonly isDumeStorage: boolean;
}

export interface HostStorageSummary {
  readonly primary: DiskUsage;
  readonly primarySource: "dume" | "disks";
  /** All mounted local disks reported by the server, sorted with Dum-E storage first. */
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
      isDumeStorage: entry.isDumeStorage === true,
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
      primarySource: "dume",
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
