import type {
  EnvironmentId,
  HostPressure,
  HostResourcesSnapshot,
  ThreadId,
} from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./state/models.ts";

// The run states ThreadHandoff.start refuses to move.
const BUSY = new Set(["running", "starting", "waiting", "queued", "preparing"]);

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
  }>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  for (const { environmentId, resources, receivedAt, weight } of candidates) {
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
    const score = weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable;
    if (score > bestScore) {
      selected = environmentId;
      bestScore = score;
    }
  }
  return selected;
}

/** The heaviest thread that can move now, while memory or CPU is severe. */
export function autoMoveCandidate(
  pressure: HostPressure | undefined,
  shellOf: (threadId: ThreadId) => Pick<EnvironmentThreadShell, "handoff" | "runtime"> | null,
): ThreadId | null {
  if (pressure?.memory !== "severe" && pressure?.cpu !== "severe") return null;
  for (const { threadId } of pressure.heaviestAgents) {
    if (threadId !== null && canAutoMove(shellOf(threadId))) return threadId;
  }
  return null;
}

/** Idle with no move of its own; a failed move waits for the user, so a reload does not retry it. */
export const canAutoMove = (shell: Pick<EnvironmentThreadShell, "handoff" | "runtime"> | null) =>
  shell !== null && shell.handoff == null && !BUSY.has(shell.runtime?.status ?? "idle");

/**
 * The server stamps each severe kind with when it began. An overload is handled once any of
 * its stamps has been, so one kind recovering or joining does not start another move.
 */
export const overloadStamps = (environmentId: EnvironmentId, { severeSince }: HostPressure) =>
  (["memory", "cpu"] as const).flatMap((kind) =>
    severeSince?.[kind] === undefined ? [] : [`${environmentId}:${kind}:${severeSince[kind]}`],
  );
