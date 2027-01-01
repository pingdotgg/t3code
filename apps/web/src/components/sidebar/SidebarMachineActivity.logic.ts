import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export type MachineActivityConnectionState =
  | "online"
  | "connecting"
  | "reconnecting"
  | "offline"
  | "error"
  | "disabled"
  | "sign_in_missing"
  | "awaiting_approval";

export type MachineActivityThreadReason = "running" | "approval" | "input" | "limited" | "waiting";

export interface MachineActivityThreadPreview {
  readonly id: ThreadId;
  readonly title: string;
  readonly state: "running" | "waiting";
  readonly reason: MachineActivityThreadReason;
}

export interface MachineActivitySummary {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly isPrimary: boolean;
  readonly enabled: boolean;
  readonly connectionState: MachineActivityConnectionState;
  readonly connectionError: string | null;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly queuedCount: number;
  readonly activeThreads: readonly MachineActivityThreadPreview[];
}

export interface MachineActivityEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly entry: { readonly enabled: boolean };
  readonly connection: Pick<
    EnvironmentConnectionPresentation,
    "phase" | "error" | "awaitingApproval" | "signInMissing"
  >;
}

export interface MachineActivityAggregate {
  readonly machines: readonly MachineActivitySummary[];
  readonly onlineCount: number;
  readonly enabledCount: number;
  readonly totalCount: number;
  readonly totalRunning: number;
  readonly totalWaiting: number;
  readonly totalOffline: number;
  readonly totalReconnecting: number;
}

const MAX_ACTIVE_THREAD_PREVIEWS = 10;

export function resolveMachineConnectionState(
  env: Pick<MachineActivityEnvironmentInput, "entry" | "connection">,
): MachineActivityConnectionState {
  if (env.entry.enabled === false) return "disabled";
  if (env.connection.awaitingApproval === true) return "awaiting_approval";
  if (env.connection.signInMissing === true) return "sign_in_missing";
  switch (env.connection.phase) {
    case "connected":
      return "online";
    case "connecting":
      return "connecting";
    case "reconnecting":
      return "reconnecting";
    case "error":
    case "unsupported":
      return "error";
    case "offline":
    case "available":
    default:
      return "offline";
  }
}

export function isMachineProblemState(state: MachineActivityConnectionState): boolean {
  return (
    state === "offline" ||
    state === "error" ||
    state === "sign_in_missing" ||
    state === "awaiting_approval"
  );
}

export function isMachineRetriable(state: MachineActivityConnectionState): boolean {
  return state !== "online";
}

function classifyThreadActivity(
  thread: Pick<
    EnvironmentThreadShell,
    | "archivedAt"
    | "settledAt"
    | "snoozedUntil"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "pendingBackgroundTasks"
    | "latestRun"
    | "runtime"
  >,
  nowMs: number,
): { readonly state: "running" | "waiting"; readonly reason: MachineActivityThreadReason } | null {
  if (thread.archivedAt != null || thread.settledAt != null) return null;
  if (thread.snoozedUntil != null && Date.parse(thread.snoozedUntil) > nowMs) return null;

  const rowStatus = resolveThreadListRowStatus(thread);
  if (rowStatus === "working" || rowStatus === "preparing") {
    return { state: "running", reason: "running" };
  }

  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return { state: "waiting", reason: "approval" };
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return { state: "waiting", reason: "input" };
  }
  if (rowStatus === "limited") {
    return { state: "waiting", reason: "limited" };
  }
  if (
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    rowStatus === "waiting" ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    return { state: "waiting", reason: "waiting" };
  }

  return null;
}

export function buildMachineActivityAggregate(input: {
  readonly environments: readonly MachineActivityEnvironmentInput[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly nowMs?: number;
}): MachineActivityAggregate {
  const nowMs = input.nowMs ?? Date.now();
  const statsByEnvId = new Map<
    EnvironmentId,
    {
      runningCount: number;
      waitingCount: number;
      activeThreads: MachineActivityThreadPreview[];
    }
  >();

  for (const thread of input.threads) {
    const activity = classifyThreadActivity(thread, nowMs);
    if (activity === null) continue;
    let entry = statsByEnvId.get(thread.environmentId);
    if (entry === undefined) {
      entry = { runningCount: 0, waitingCount: 0, activeThreads: [] };
      statsByEnvId.set(thread.environmentId, entry);
    }
    if (activity.state === "running") {
      entry.runningCount += 1;
    } else {
      entry.waitingCount += 1;
    }
    if (entry.activeThreads.length < MAX_ACTIVE_THREAD_PREVIEWS) {
      entry.activeThreads.push({
        id: thread.id,
        title: thread.title,
        state: activity.state,
        reason: activity.reason,
      });
    }
  }

  let onlineCount = 0;
  let enabledCount = 0;
  let totalRunning = 0;
  let totalWaiting = 0;
  let totalOffline = 0;
  let totalReconnecting = 0;

  const machines: MachineActivitySummary[] = input.environments.map((env) => {
    const connectionState = resolveMachineConnectionState(env);
    const stats = statsByEnvId.get(env.environmentId);
    const runningCount = stats?.runningCount ?? 0;
    const waitingCount = stats?.waitingCount ?? 0;
    const isOnline = connectionState === "online";
    const isDisabled = connectionState === "disabled";
    const queuedCount = isOnline || isDisabled ? 0 : runningCount + waitingCount;

    if (!isDisabled) {
      enabledCount += 1;
    }

    if (isOnline) {
      onlineCount += 1;
      totalRunning += runningCount;
      totalWaiting += waitingCount;
    } else if (connectionState === "connecting" || connectionState === "reconnecting") {
      totalReconnecting += 1;
    } else if (!isDisabled) {
      totalOffline += 1;
    }

    return {
      environmentId: env.environmentId,
      label: env.label,
      machineKind: input.machineByEnvironmentId.get(env.environmentId) ?? "server",
      isPrimary: env.environmentId === input.primaryEnvironmentId,
      enabled: env.entry.enabled,
      connectionState,
      connectionError: env.connection.error,
      runningCount,
      waitingCount,
      queuedCount,
      activeThreads: stats?.activeThreads ?? [],
    };
  });

  // Stable order: primary first, enabled machines alphabetically, disabled machines at the bottom.
  machines.sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    const aDisabled = a.connectionState === "disabled";
    const bDisabled = b.connectionState === "disabled";
    if (aDisabled !== bDisabled) return aDisabled ? 1 : -1;
    return a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" });
  });

  return {
    machines,
    onlineCount,
    enabledCount,
    totalCount: machines.length,
    totalRunning,
    totalWaiting,
    totalOffline,
    totalReconnecting,
  };
}

/**
 * Returns the solo-selected machine ID if the current environment filter excludes every
 * machine except one; otherwise null.
 */
export function resolveSoloFilteredMachineId(
  allEnvironmentIds: readonly EnvironmentId[],
  excludedEnvironmentIds: ReadonlySet<EnvironmentId>,
): EnvironmentId | null {
  if (allEnvironmentIds.length <= 1 || excludedEnvironmentIds.size === 0) return null;
  let includedId: EnvironmentId | null = null;
  for (const id of allEnvironmentIds) {
    if (!excludedEnvironmentIds.has(id)) {
      if (includedId !== null) return null;
      includedId = id;
    }
  }
  return includedId;
}

/**
 * Clicking a machine row solo-filters the sidebar to that machine. Clicking the already
 * solo-selected machine clears the filter back to all machines.
 */
export function toggleSoloMachineFilter(
  allEnvironmentIds: readonly EnvironmentId[],
  excludedEnvironmentIds: ReadonlySet<EnvironmentId>,
  targetEnvironmentId: EnvironmentId,
): ReadonlySet<EnvironmentId> {
  const currentSolo = resolveSoloFilteredMachineId(allEnvironmentIds, excludedEnvironmentIds);
  if (currentSolo === targetEnvironmentId) {
    return new Set();
  }
  return new Set(allEnvironmentIds.filter((id) => id !== targetEnvironmentId));
}
