import type { HostResourcesSnapshot } from "@t3tools/contracts";

type HostLoad = Pick<
  HostResourcesSnapshot,
  "cpuCount" | "cpuUtilization" | "availableMemoryBytes" | "totalMemoryBytes"
> &
  Partial<Pick<HostResourcesSnapshot, "sampledAt">>;

/** Memory one working agent thread needs with its tools and builds, by observation. */
const AGENT_THREAD_MEMORY_BYTES = 1.5e9;

/** How many agent threads a machine can run at once: one per core, as far as memory allows. */
function agentThreadSlots(resources: HostLoad): number {
  return Math.max(
    1,
    Math.min(resources.cpuCount, resources.totalMemoryBytes / AGENT_THREAD_MEMORY_BYTES),
  );
}

/** Whether what `task` names, such as Xcode or iOS, runs only on a Mac. */
export const taskNeedsMac = (task: string) =>
  /\b(?:xcode|xcodebuild|xcrun|simctl|simulators?|ios|ipados|macos)\b/i.test(task);

/**
 * Weighted least-connections. Agent threads mostly wait on their model, so a CPU sample says
 * little about how busy a machine is; the threads it already runs do. Work spreads in proportion
 * to each machine's slots and preference, discounted by the CPU and memory in use now.
 * Callers supply only connected machines hosting the project and selected provider.
 */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostLoad | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    /** The environment descriptor's `alwaysOn`. */
    alwaysOn?: boolean | undefined;
    /** Threads at work on the machine now, delegated children included. */
    workingThreads?: number | undefined;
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
    alwaysOn,
    workingThreads,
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
    const score =
      (weight * agentThreadSlots(resources) * (1 - resources.cpuUtilization) * memoryAvailable) /
      (Math.max(0, workingThreads ?? 0) + 1);
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  return selected;
}
