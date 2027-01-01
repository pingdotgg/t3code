import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";

/**
 * Cores a host can still give a new chat. The load average spans a minute, which fits agent
 * bursts and chats that live for hours; one 200 ms utilization sample does not. A peer that
 * predates `loadAverage`, or whose load is not its own, falls back to utilization.
 */
function freeCores(resources: HostResourcesSnapshot, cpuUtilization: number): number {
  return resources.loadAverage === undefined || resources.loadAverage === null
    ? resources.cpuCount * (1 - cpuUtilization)
    : Math.max(0, resources.cpuCount - resources.loadAverage);
}

const GiB = 1024 ** 3;

/**
 * 1 at 15% and 20 GiB free, scaling down below either. Under 3% or 5 GiB writes start failing, so
 * the host becomes a last resort. A peer that reports no disk counts as 1.
 */
export function volumeDiskRoom(freeBytes: number | null, totalBytes: number | null): number {
  if (
    freeBytes === null ||
    totalBytes === null ||
    !Number.isFinite(freeBytes) ||
    !Number.isFinite(totalBytes) ||
    totalBytes <= 0
  ) {
    return 1;
  }
  const share = freeBytes / totalBytes;
  if (freeBytes < 5 * GiB || share < 0.03) return 0.01;
  return Math.min(1, share / 0.15, freeBytes / (20 * GiB));
}

function diskRoom(resources: HostResourcesSnapshot): number {
  let worst = volumeDiskRoom(resources.diskFreeBytes ?? null, resources.diskTotalBytes ?? null);
  for (const volume of resources.disks ?? []) {
    if (!volume.isT3Storage) continue;
    worst = Math.min(worst, volumeDiskRoom(volume.freeBytes, volume.totalBytes));
  }
  return worst;
}

const IO_PRESSURE_FACTOR = { none: 1, elevated: 0.5, severe: 0.1 } as const;

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    // Not `pending`: the web hook's candidates already carry a boolean of that name.
    /** Chats placed here recently, which the reading cannot show yet; each takes one core. */
    pendingChats?: number;
    /** The environment descriptor's `alwaysOn`. */
    alwaysOn?: boolean | undefined;
  }>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  // A machine that is often offline can leave in the middle of the work it is given.
  let selectedStays = false;
  for (const {
    environmentId,
    resources,
    receivedAt,
    weight,
    pendingChats = 0,
    alwaysOn,
  } of candidates) {
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      now - sampledAt > 15_000 ||
      sampledAt > now + 5_000 ||
      resources.cpuUtilization === null ||
      resources.cpuUtilization >= 0.95 ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0
    ) {
      continue;
    }
    if (resources.availableMemoryBytes <= resources.totalMemoryBytes * 0.05) continue;
    // Free memory in GiB, on a log scale so a large machine's memory cannot outweigh a busy CPU.
    const memoryAvailable = Math.log1p(resources.availableMemoryBytes / GiB);
    const free = Math.max(0, freeCores(resources, resources.cpuUtilization) - pendingChats);
    // Above linear so a preferred machine keeps winning over a larger idle one.
    const score =
      weight ** 1.5 *
      free *
      memoryAvailable *
      diskRoom(resources) *
      IO_PRESSURE_FACTOR[resources.ioPressureLevel ?? "none"];
    if (!Number.isFinite(score) || score <= 0) continue;
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  return selected;
}
