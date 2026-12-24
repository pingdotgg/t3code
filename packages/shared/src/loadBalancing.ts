import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";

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

/** Free memory a machine needs to take work: a thread's own, and some for the builds running there. */
const ROOM_MEMORY_BYTES = 2e9;

const HAS_ROOM = 3;

/**
 * Weighted least-connections: agent threads mostly wait on their model, so the threads a machine
 * runs say more than its CPU. Every candidate must be connected and able to run the work. Only
 * null when Auto may use none: with no room anywhere, the least crowded one takes it.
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
    /** The project is cloned there first, which only a machine with room is worth. */
    needsClone?: boolean;
  }>,
  now: number,
): string | null {
  const ranked = candidates
    .filter(({ weight }) => Number.isFinite(weight) && weight > 0)
    .map((candidate) => {
      const { environmentId, resources, receivedAt, weight, alwaysOn, workingThreads } = candidate;
      const needsClone = candidate.needsClone === true;
      const share = weight / (Math.max(0, workingThreads ?? 0) + 1);
      // A machine that is often offline can leave in the middle of the work it is given.
      const stays = alwaysOn === false ? 0 : 1;
      const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
      if (
        !resources ||
        now - sampledAt > 15_000 ||
        sampledAt > now + 5_000 ||
        resources.cpuUtilization === null ||
        resources.totalMemoryBytes <= 0 ||
        resources.cpuCount <= 0
      ) {
        return { environmentId, needsClone, rank: [0, stays, share] as const };
      }
      const memoryFree = resources.availableMemoryBytes / resources.totalMemoryBytes;
      // A full CPU slows work down, full memory gets it killed.
      const room =
        memoryFree <= 0.05 || resources.availableMemoryBytes < ROOM_MEMORY_BYTES
          ? 1
          : resources.cpuUtilization >= 0.95
            ? 2
            : HAS_ROOM;
      // The floors keep a full machine's slots, preference and threads in its score.
      const score =
        share *
        agentThreadSlots(resources) *
        Math.max(1 - resources.cpuUtilization, 0.05) *
        Math.max(memoryFree, 0.05);
      return { environmentId, needsClone, rank: [room, stays, score] as const };
    })
    .filter(({ needsClone, rank }) => !needsClone || rank[0] === HAS_ROOM);
  // A stable sort, so the first of equals wins.
  ranked.sort(({ rank: a }, { rank: b }) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return ranked[0]?.environmentId ?? null;
}
