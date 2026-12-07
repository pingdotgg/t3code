import type { HostResourcesSnapshot } from "@t3tools/contracts";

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
    const memoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
    if (memoryAvailable <= 0.05) continue;
    const free = Math.max(0, freeCores(resources, resources.cpuUtilization) - pendingChats);
    const score = weight * free * memoryAvailable;
    if (score <= 0) continue;
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  return selected;
}
