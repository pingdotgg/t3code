import type { HostResourcesSnapshot } from "@t3tools/contracts";

interface LoadBalancedCandidate {
  environmentId: string;
  resources: HostResourcesSnapshot | null;
  /** Client receipt time avoids comparing clocks on different machines. */
  receivedAt?: number;
  weight: number;
  /** The environment descriptor's `alwaysOn`. */
  alwaysOn?: boolean | undefined;
}

/**
 * The candidate's weighted free capacity, or null when it cannot take work now. Callers supply
 * only connected machines hosting the project and selected provider.
 */
function candidateCapacity(candidate: LoadBalancedCandidate, now: number): number | null {
  const { resources, receivedAt, weight } = candidate;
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
    return null;
  }
  const memoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
  if (memoryAvailable <= 0.05) return null;
  return weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable;
}

export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<LoadBalancedCandidate>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  // A machine that is often offline can leave in the middle of the work it is given.
  let selectedStays = false;
  for (const candidate of candidates) {
    const score = candidateCapacity(candidate, now);
    if (score === null) continue;
    const stays = candidate.alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = candidate.environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  return selected;
}

/** Most concurrent agent runs one environment is given, however large it is. */
export const LOAD_BALANCED_SLOT_MAX = 16;
const SLOT_CAPACITY_SCALE = 50;
const QUEUE_PER_SLOT = 4;
const QUEUE_MIN = 4;
export const LOAD_BALANCED_QUEUE_MAX = 64;

export interface LoadBalancedSlotPlan {
  readonly environmentId: string;
  /** Concurrent agent runs (the arsenal). */
  readonly slots: number;
  /** How many more runs may wait for a slot. */
  readonly queueLength: number;
}

/**
 * The arsenal and queue length each candidate should run with. Slots follow the same weighted
 * capacity as selection: an idle, roomy, preferred machine gets more concurrent work, and every
 * machine that can take work keeps at least one. The queue grows with the arsenal so a busy
 * environment can hold a few turns' worth of waiting work.
 */
export function planLoadBalancedSlots(
  candidates: ReadonlyArray<LoadBalancedCandidate>,
  now: number,
): ReadonlyArray<LoadBalancedSlotPlan> {
  return candidates.flatMap((candidate) => {
    const capacity = candidateCapacity(candidate, now);
    if (capacity === null) return [];
    const slots = Math.min(
      LOAD_BALANCED_SLOT_MAX,
      Math.max(1, Math.round(capacity / SLOT_CAPACITY_SCALE)),
    );
    return [
      {
        environmentId: candidate.environmentId,
        slots,
        queueLength: Math.min(LOAD_BALANCED_QUEUE_MAX, Math.max(QUEUE_MIN, slots * QUEUE_PER_SLOT)),
      },
    ];
  });
}
