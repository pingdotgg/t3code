import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";

import type {
  EnvironmentId,
  HostResourcesSnapshot,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ThreadHandoffOption,
} from "@t3tools/contracts";

/** The weight a machine has before anyone sets one: Normal. */
const DEFAULT_LOAD_BALANCING_WEIGHT = 50;

/** Mirrors the freshness window in chooseLoadBalancedEnvironment. */
const RESOURCE_SAMPLE_MAX_AGE_MS = 15_000;

function loadBalancingWeight(
  weights: Readonly<Record<string, number>>,
  environmentId: EnvironmentId,
): number {
  return weights[environmentId] ?? DEFAULT_LOAD_BALANCING_WEIGHT;
}

/** A machine takes part in Auto machine selection unless it is set to Manual only. */
export function isAvailableForAuto(
  weights: Readonly<Record<string, number>>,
  environmentId: EnvironmentId,
): boolean {
  const weight = loadBalancingWeight(weights, environmentId);
  return Number.isFinite(weight) && weight > 0;
}

export type MigrationThreadShell = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "autoPlaced"
  | "archivedAt"
  | "deletedAt"
  | "handoff"
  | "runtime"
  | "pendingBackgroundTasks"
>;

/** A turn, or a background subagent that outlives one, still changes what a move would pack. */
export function threadIsBusyForMigration(thread: MigrationThreadShell): boolean {
  return (
    threadRuntimeIsActive(thread.runtime) ||
    thread.pendingBackgroundTasks.some((task) => task.kind === "subagent")
  );
}

function threadCanMigrate(thread: MigrationThreadShell): boolean {
  return (
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    threadCanStartHandoff(thread.handoff) &&
    thread.autoPlaced === true
  );
}

/**
 * Whether Auto machine selection should move `thread` off its machine: Auto put it there, the
 * machine is now Manual only, and no move is under way. Threads the user pinned stay.
 */
export function threadMustLeaveItsMachine(
  thread: MigrationThreadShell,
  weights: Readonly<Record<string, number>>,
): boolean {
  return threadCanMigrate(thread) && !isAvailableForAuto(weights, thread.environmentId);
}

/**
 * Threads on `sourceEnvironmentId` that Auto machine selection put there and that can still
 * move. Threads the user pinned to that machine are not `autoPlaced`, so they stay.
 * Idle threads move now; busy ones wait for their turn to end.
 */
export function selectAutoPlacedThreadsToMigrate<Thread extends MigrationThreadShell>(
  threads: ReadonlyArray<Thread>,
  sourceEnvironmentId: EnvironmentId,
): { readonly idle: Thread[]; readonly busy: Thread[] } {
  const idle: Thread[] = [];
  const busy: Thread[] = [];
  for (const thread of threads) {
    if (thread.environmentId !== sourceEnvironmentId || !threadCanMigrate(thread)) continue;
    (threadIsBusyForMigration(thread) ? busy : idle).push(thread);
  }
  return { idle, busy };
}

export type MigrationProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "enabled" | "installed" | "status" | "availability"
> & { readonly auth: Pick<ServerProvider["auth"], "status"> };

/**
 * Whether a machine can run a moved thread. The thread lands with its model selection, so the
 * machine needs that provider instance, of the same driver when the source names one, usable
 * the way Auto machine selection requires for a new thread.
 */
export function machineCanRunThread(
  providers: ReadonlyArray<MigrationProvider> | undefined,
  required: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind | null;
  },
  enabledForProject: (provider: MigrationProvider) => boolean,
): boolean {
  return (
    providers?.some(
      (provider) =>
        provider.instanceId === required.instanceId &&
        (required.driver === null || provider.driver === required.driver) &&
        enabledForProject(provider) &&
        provider.installed &&
        provider.status !== "error" &&
        provider.auth.status !== "unauthenticated" &&
        provider.availability !== "unavailable",
    ) ?? false
  );
}

interface MigrationTargetFilter {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly weights: Readonly<Record<string, number>>;
  readonly isConnected: (environmentId: EnvironmentId) => boolean;
  /** The machine has the provider the thread runs on; see {@link machineCanRunThread}. */
  readonly canRunThread: (option: ThreadHandoffOption) => boolean;
  /** Only the thread's repository is missing there, and this client can clone it first. */
  readonly canCloneProject: (option: ThreadHandoffOption) => boolean;
}

/** The machine takes the thread once its project is there: none matches, so none is to pick. */
export const optionLacksProject = (option: ThreadHandoffOption): boolean =>
  option.projectSelectionRequired === true && option.projectChoices === undefined;

/**
 * Linked machines a thread can move to: the source machine's handoff options that can take
 * it without a project choice, or once its repository is cloned there, minus machines that are
 * offline, set to Manual only, or lack the thread's provider.
 */
export function eligibleMigrationTargets(
  options: ReadonlyArray<ThreadHandoffOption>,
  input: MigrationTargetFilter,
): ThreadHandoffOption[] {
  return options.filter(
    (option) =>
      (option.projectSelectionRequired === true
        ? optionLacksProject(option) && input.canCloneProject(option)
        : option.reason === null) &&
      option.environmentId !== input.sourceEnvironmentId &&
      input.isConnected(option.environmentId) &&
      isAvailableForAuto(input.weights, option.environmentId) &&
      input.canRunThread(option),
  );
}

type ResourceSample = {
  readonly resources: HostResourcesSnapshot | null;
  readonly receivedAt?: number;
  readonly alwaysOn?: boolean | undefined;
  readonly workingThreads?: number | undefined;
};

function hasFreshSample(sample: ResourceSample | undefined, now: number): boolean {
  if (sample?.resources == null) return false;
  const sampledAt = sample.receivedAt ?? sample.resources.sampledAt;
  return now - sampledAt <= RESOURCE_SAMPLE_MAX_AGE_MS && sampledAt <= now + 5_000;
}

function highestPreference(
  options: ReadonlyArray<ThreadHandoffOption>,
  weights: Readonly<Record<string, number>>,
): ThreadHandoffOption | null {
  let best: ThreadHandoffOption | null = null;
  for (const option of options) {
    if (
      best === null ||
      loadBalancingWeight(weights, option.environmentId) >
        loadBalancingWeight(weights, best.environmentId)
    ) {
      best = option;
    }
  }
  return best;
}

/**
 * Picks a migrating thread's machine as Auto does for a new thread: free CPU and memory weighted
 * by preference. Failing that, the highest preference wins among machines with no fresh sample,
 * then among saturated ones: the user took the source out of Auto, so the thread still leaves.
 */
export function pickMigrationTarget(
  options: ReadonlyArray<ThreadHandoffOption>,
  input: MigrationTargetFilter & {
    readonly resources: ReadonlyMap<EnvironmentId, ResourceSample>;
    readonly now: number;
  },
): ThreadHandoffOption | null {
  const eligible = eligibleMigrationTargets(options, input);
  if (eligible.length === 0) return null;
  const balanced = chooseLoadBalancedEnvironment(
    eligible.map((option) => {
      const sample = input.resources.get(option.environmentId);
      return {
        environmentId: option.environmentId,
        resources: sample?.resources ?? null,
        ...(sample?.receivedAt === undefined ? {} : { receivedAt: sample.receivedAt }),
        weight: loadBalancingWeight(input.weights, option.environmentId),
        alwaysOn: sample?.alwaysOn,
        workingThreads: sample?.workingThreads,
      };
    }),
    input.now,
  );
  if (balanced !== null) {
    return eligible.find((option) => option.environmentId === balanced) ?? null;
  }
  const unsampled = eligible.filter(
    (option) => !hasFreshSample(input.resources.get(option.environmentId), input.now),
  );
  return highestPreference(unsampled.length > 0 ? unsampled : eligible, input.weights);
}
