import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { chooseLoadBalancedEnvironment } from "@t3tools/shared/loadBalancing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMovedThreadId } from "@t3tools/contracts/orchestrationV2";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";

import { isAvailableForAuto, type MigrationThreadShell } from "./autoPlacementMigration.logic";

/** A build or test run often fills a machine for a few minutes; only load that lasts counts. */
const OVERLOAD_MUST_LAST_MS = 5 * 60_000;
/** A move takes a while to show in the load, so the machine settles before it gives up another. */
const MACHINE_COOLDOWN_MS = 10 * 60_000;
/** Each move costs the thread its prompt cache and its ignored files. */
const THREAD_COOLDOWN_MS = 60 * 60_000;
/** How long a thread that could not be moved is left alone. */
const THREAD_RETRY_MS = 10 * 60_000;
const SAMPLE_MAX_AGE_MS = 15_000;
/** Longer than this between checks and nobody saw whether the overload lasted, as after sleep. */
const CHECK_GAP_MAX_MS = 4 * 60_000;

export interface RebalanceSample {
  readonly environmentId: EnvironmentId;
  readonly resources: HostResourcesSnapshot | null;
  readonly receivedAt: number;
  readonly alwaysOn?: boolean | undefined;
  readonly workingThreads: number;
}

export type RebalanceThread = MigrationThreadShell & {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly runningSubagentCount?: number;
};

const memoryFree = (resources: HostResourcesSnapshot) =>
  resources.availableMemoryBytes / resources.totalMemoryBytes;

function freshResources(sample: RebalanceSample, now: number): HostResourcesSnapshot | null {
  const age = now - sample.receivedAt;
  return sample.resources !== null && age >= -5_000 && age <= SAMPLE_MAX_AGE_MS
    ? sample.resources
    : null;
}

function machineIsOverloaded(sample: RebalanceSample, now: number): boolean {
  const resources = freshResources(sample, now);
  if (resources === null || resources.cpuUtilization === null) return false;
  return resources.cpuUtilization >= 0.9 || memoryFree(resources) <= 0.1;
}

/** Well below the overload line, so the thread that arrives does not overload it in turn. */
function machineHasRoom(sample: RebalanceSample, now: number): boolean {
  const resources = freshResources(sample, now);
  if (resources === null || resources.cpuUtilization === null) return false;
  return (
    resources.cpuUtilization <= 0.5 &&
    memoryFree(resources) >= 0.3 &&
    sample.workingThreads + 1 <= resources.cpuCount / 2
  );
}

export interface OverloadWatch {
  readonly checkedAt: number;
  /** When each machine's current overload began. */
  readonly since: ReadonlyMap<EnvironmentId, number>;
}

/** A machine that recovered, or went silent, drops out. */
export function trackOverload(
  watch: OverloadWatch | null,
  samples: ReadonlyArray<RebalanceSample>,
  now: number,
): OverloadWatch {
  const since =
    watch !== null && now - watch.checkedAt <= CHECK_GAP_MAX_MS ? watch.since : undefined;
  return {
    checkedAt: now,
    since: new Map(
      samples
        .filter((sample) => machineIsOverloaded(sample, now))
        .map((sample) => [sample.environmentId, since?.get(sample.environmentId) ?? now]),
    ),
  };
}

/**
 * Moving a thread with subagents would leave them loading this machine, and a thread that is idle
 * or waits for an answer loads nothing. A moved thread is a new thread there, so its age is the time since its last move.
 */
export function threadIsWorthMoving(thread: RebalanceThread, now: number): boolean {
  return (
    thread.autoPlaced === true &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    // A failed move would fail, and stop the agent, again.
    thread.handoff == null &&
    thread.runtime?.status === "running" &&
    (thread.runningSubagentCount ?? 0) === 0 &&
    (!isMovedThreadId(thread.id) || now - Date.parse(thread.createdAt) >= THREAD_COOLDOWN_MS)
  );
}

/**
 * The threads worth moving off one machine now and the machines with room, both best first, or
 * null, which is the usual answer. The caller moves the first thread some machine can take.
 */
export function pickRebalanceMove<Thread extends RebalanceThread>(input: {
  readonly threads: ReadonlyArray<Thread>;
  readonly samples: ReadonlyArray<RebalanceSample>;
  readonly weights: Readonly<Record<string, number>>;
  readonly overloadedSince: ReadonlyMap<EnvironmentId, number>;
  /** When this client last looked for a move off each machine, whether or not it found one. */
  readonly lastTryFrom: ReadonlyMap<EnvironmentId, number>;
  /** When this client last tried to move each thread, whatever came of it. */
  readonly lastTryOf: ReadonlyMap<string, number>;
  readonly now: number;
}): {
  readonly threads: ReadonlyArray<Thread>;
  readonly targets: ReadonlyArray<EnvironmentId>;
} | null {
  const { now, samples, weights } = input;
  // One move at a time: the next choice needs load readings that include this one.
  if (
    input.threads.some((thread) => ["pending", "departing"].includes(thread.handoff?.state ?? ""))
  )
    return null;
  const roomy = samples.filter(
    (sample) => isAvailableForAuto(weights, sample.environmentId) && machineHasRoom(sample, now),
  );
  if (roomy.length === 0) return null;
  // The thread that stays behind records the move, so every client sees the same cooldown.
  const lastLeft = (environmentId: EnvironmentId) =>
    Math.max(
      input.lastTryFrom.get(environmentId) ?? Number.NEGATIVE_INFINITY,
      ...input.threads
        .filter(
          (thread) =>
            thread.environmentId === environmentId && thread.handoff?.state === "departed",
        )
        .map((thread) => Date.parse(thread.updatedAt)),
    );
  const sources = [...input.overloadedSince]
    .filter(
      ([environmentId, since]) =>
        now - since >= OVERLOAD_MUST_LAST_MS &&
        now - lastLeft(environmentId) >= MACHINE_COOLDOWN_MS,
    )
    .toSorted(([, left], [, right]) => left - right);
  const targets: EnvironmentId[] = [];
  let rest = roomy;
  while (rest.length > 0) {
    const best = chooseLoadBalancedEnvironment(
      rest.map((sample) => ({ ...sample, weight: weights[sample.environmentId] ?? 50 })),
      now,
    );
    if (best === null) break;
    targets.push(best as EnvironmentId);
    rest = rest.filter((sample) => sample.environmentId !== best);
  }
  if (targets.length === 0) return null;
  const triedAt = (thread: Thread) =>
    input.lastTryOf.get(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))) ?? 0;
  // The least recently tried comes first, also across machines, or a few that cannot move would
  // keep the rest waiting. The youngest has the least context to carry and to read again there.
  const threads = sources
    .map(([environmentId]) =>
      input.threads
        .filter(
          (thread) =>
            thread.environmentId === environmentId &&
            threadIsWorthMoving(thread, now) &&
            now - triedAt(thread) >= THREAD_RETRY_MS,
        )
        .toSorted(
          (left, right) =>
            triedAt(left) - triedAt(right) ||
            Date.parse(right.createdAt) - Date.parse(left.createdAt),
        ),
    )
    .filter((candidates) => candidates.length > 0)
    .toSorted(([left], [right]) => triedAt(left!) - triedAt(right!))[0];
  return threads === undefined ? null : { threads, targets };
}
