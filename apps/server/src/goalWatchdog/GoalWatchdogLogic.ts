import * as DateTime from "effect/DateTime";
import {
  GOAL_CANCELLED_SENTINEL,
  GOAL_COMPLETE_SENTINEL,
  GOAL_WATCHDOG_MAX_CONSECUTIVE_STALLS,
  GOAL_WATCHDOG_SINGLE_IDLE_MS,
  GOAL_WATCHDOG_STALL_BACKOFF_MS,
  GOAL_WATCHDOG_SWARM_IDLE_MS,
  detectGoalSentinel,
  type GoalWatchdogStatus,
  type ThreadId,
} from "@t3tools/contracts";

const ACTIVE_SUBAGENT_STATUSES = new Set(["pending", "running", "waiting"]);
const TERMINAL_DELIVERED_STATES = new Set(["delivered", "disposed"]);

export interface GoalWatchdogRecord {
  readonly threadId: ThreadId;
  readonly enabled: boolean;
  readonly status: GoalWatchdogStatus;
  readonly continuationCount: number;
  readonly consecutiveStalls: number;
  readonly lastProgressFingerprint: string | null;
  readonly lastStallReason: string | null;
  readonly enabledAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly lastWokenAt: string | null;
  readonly lastObservedRunId: string | null;
  readonly idleSince: string | null;
  readonly updatedAt: string;
}

export interface GoalWatchdogRunSnapshot {
  readonly id: string;
  readonly status: string;
  readonly requestedAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly errorClass: string | null;
  readonly errorMessage: string | null;
}

export interface GoalWatchdogChildSnapshot {
  readonly subagentId: string;
  readonly childThreadId: string | null;
  readonly title: string | null;
  readonly origin: string;
  readonly subagentStatus: string;
  readonly completionDeliveryState: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string;
  readonly childLive: boolean;
  readonly childLatestRunStatus: string | null;
  readonly childErrorClass: string | null;
  readonly childErrorMessage: string | null;
}

export interface GoalWatchdogMonitorSnapshot {
  readonly threadExists: boolean;
  readonly archivedOrDeleted: boolean;
  readonly settled: boolean;
  /** True when T3 Code's `isLiveSubagentShell(parentShell)` is true (active runs, pending requests, or pendingBackgroundTasks). */
  readonly parentLive: boolean;
  /** True when the provider itself already has an active native goal (`shell.goal?.status === "active"`). */
  readonly parentHasActiveProviderGoal: boolean;
  /** True when the thread has an active `watch_pull_request` watch. */
  readonly parentHasActivePullRequestWatch: boolean;
  /** True when the thread's latest failure is a usage/rate limit handled by UsageLimitRecoveryWorker. */
  readonly parentUsageLimited: boolean;
  readonly latestRun: GoalWatchdogRunSnapshot | null;
  /** Assistant messages created at or after `enabledAt`, ordered newest first. */
  readonly assistantMessagesSinceEnabled: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
    readonly createdAt: string;
  }>;
  /** Subagents/delegates belonging to this thread. */
  readonly children: ReadonlyArray<GoalWatchdogChildSnapshot>;
  readonly progressFingerprint: string;
}

export type GoalWatchdogDecision =
  | {
      readonly action: "noop";
      readonly idleSince: string | null;
      readonly skipReason: string;
    }
  | {
      readonly action: "stop";
      readonly status: "completed" | "cancelled";
      readonly reason: string;
    }
  | {
      readonly action: "backoff";
      readonly consecutiveStalls: number;
      readonly reason: string;
    }
  | {
      readonly action: "wake";
      readonly mode: "single_idle" | "swarm_idle";
      readonly wakeKey: string;
      readonly prompt: string;
      readonly nextConsecutiveStalls: number;
      readonly nextFingerprint: string;
      readonly stallReason: string | null;
      readonly observedRunId: string | null;
    };

export interface GoalWatchdogEvaluateOptions {
  readonly nowMs: number;
  readonly singleIdleMs?: number;
  readonly swarmIdleMs?: number;
  readonly stallBackoffMs?: ReadonlyArray<number>;
  readonly maxConsecutiveStalls?: number;
}

function isChildActive(child: GoalWatchdogChildSnapshot): boolean {
  return child.childLive || ACTIVE_SUBAGENT_STATUSES.has(child.subagentStatus);
}

function isQuotaError(errorClass: string | null, errorMessage: string | null): boolean {
  if (errorClass === "usage_limit") return true;
  if (!errorMessage) return false;
  return /\b(quota|rate[\s_-]?limit|usage[\s_-]?limit|429)\b/i.test(errorMessage);
}

function formatChildIdentity(child: GoalWatchdogChildSnapshot): string {
  const idPart = child.childThreadId
    ? `child thread ${child.childThreadId}`
    : `subagent ${child.subagentId}`;
  return child.title ? `${idPart} ("${child.title}")` : idPart;
}

export function diagnoseSwarmStall(snapshot: GoalWatchdogMonitorSnapshot): string {
  const unpickedUp = snapshot.children.filter((child) => {
    if (isChildActive(child)) return false;
    if (
      child.completionDeliveryState !== null &&
      !TERMINAL_DELIVERED_STATES.has(child.completionDeliveryState)
    ) {
      return true;
    }
    if (
      child.origin === "app_owned" &&
      child.completionDeliveryState === null &&
      snapshot.latestRun?.startedAt &&
      child.completedAt &&
      Date.parse(child.completedAt) > Date.parse(snapshot.latestRun.startedAt)
    ) {
      return true;
    }
    return false;
  });

  if (unpickedUp.length > 0) {
    const details = unpickedUp.map((child) => {
      const effectiveStatus = child.childLatestRunStatus ?? child.subagentStatus;
      const suffix = child.childErrorMessage ? ` - ${child.childErrorMessage}` : "";
      return `${formatChildIdentity(child)} [${effectiveStatus}, delivery=${child.completionDeliveryState ?? "uncollected"}]${suffix}`;
    });
    return `Finished/failed child delegate(s) not picked up: ${details.join("; ")}.`;
  }

  const erroredOrQuota = snapshot.children.filter((child) => {
    if (isChildActive(child)) return false;
    return (
      child.subagentStatus === "failed" ||
      child.childLatestRunStatus === "failed" ||
      isQuotaError(child.childErrorClass, child.childErrorMessage)
    );
  });

  if (erroredOrQuota.length > 0) {
    const details = erroredOrQuota.map((child) => {
      const effectiveStatus = child.childLatestRunStatus ?? child.subagentStatus;
      const kind = isQuotaError(child.childErrorClass, child.childErrorMessage)
        ? "hit quota/rate limit"
        : "errored";
      const detail = child.childErrorMessage ? `: ${child.childErrorMessage}` : "";
      return `${formatChildIdentity(child)} ${kind} [${effectiveStatus}]${detail}`;
    });
    return `Child delegate(s) failed or hit quota: ${details.join("; ")}.`;
  }

  return "Coordinator parked early with 0 active children and no completion sentinel.";
}

function buildGoalWakePrompt(input: {
  readonly mode: "single_idle" | "swarm_idle";
  readonly continuationNumber: number;
  readonly consecutiveStalls: number;
  readonly maxConsecutiveStalls: number;
  readonly stallReason: string | null;
}): string {
  const stallNote =
    input.consecutiveStalls > 0
      ? ` No new progress (commits, tool calls, or child runs) was detected since the last wake (stall ${input.consecutiveStalls}/${input.maxConsecutiveStalls}). Make concrete progress now or stop with a sentinel.`
      : "";

  if (input.mode === "swarm_idle") {
    return [
      `[Goal Watchdog - Swarm Idle Audit #${input.continuationNumber}]`,
      `Stall cause: ${input.stallReason ?? "Coordinator and all children have been idle without completing the goal."}${stallNote}`,
      `Inspect the stall cause above, collect or retry any finished/failed child work as needed, and continue executing toward the goal.`,
      `When the goal is fully achieved and verified, include \`${GOAL_COMPLETE_SENTINEL}\` in your final response. If the goal cannot be completed or should be stopped, include \`${GOAL_CANCELLED_SENTINEL}\`.`,
    ].join("\n\n");
  }

  return [
    `[Goal Watchdog - Continuation #${input.continuationNumber}]`,
    `Your previous turn ended without a completion sentinel.${stallNote}`,
    `Audit what remains to satisfy the user's goal, verify your work, and continue executing.`,
    `When the goal is fully achieved and verified, include \`${GOAL_COMPLETE_SENTINEL}\` in your final response. If the goal cannot be completed or should be stopped, include \`${GOAL_CANCELLED_SENTINEL}\`.`,
  ].join("\n\n");
}

function computeIdleAnchorIso(
  record: GoalWatchdogRecord,
  snapshot: GoalWatchdogMonitorSnapshot,
  nowMs: number,
): string {
  if (record.idleSince !== null) {
    return record.idleSince;
  }
  let latestActivityMs = 0;
  const consider = (iso: string | null) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > latestActivityMs && ms <= nowMs) {
      latestActivityMs = ms;
    }
  };
  consider(snapshot.latestRun?.completedAt ?? null);
  consider(snapshot.latestRun?.requestedAt ?? null);
  consider(record.lastWokenAt);
  for (const child of snapshot.children) {
    consider(child.completedAt ?? child.updatedAt);
  }
  return DateTime.formatIso(DateTime.makeUnsafe(latestActivityMs > 0 ? latestActivityMs : nowMs));
}

function requiredIdleWaitMs(input: {
  readonly isSwarm: boolean;
  readonly nextConsecutiveStalls: number;
  readonly singleIdleMs: number;
  readonly swarmIdleMs: number;
  readonly stallBackoffMs: ReadonlyArray<number>;
}): number {
  const baseMs = input.isSwarm ? input.swarmIdleMs : input.singleIdleMs;
  if (input.nextConsecutiveStalls <= 0) return baseMs;
  const index = Math.min(input.nextConsecutiveStalls - 1, input.stallBackoffMs.length - 1);
  const spacedMs = input.stallBackoffMs[index] ?? baseMs;
  return input.isSwarm ? Math.max(input.swarmIdleMs, spacedMs) : spacedMs;
}

export function evaluateGoalWatchdogThread(
  record: GoalWatchdogRecord,
  snapshot: GoalWatchdogMonitorSnapshot,
  options: GoalWatchdogEvaluateOptions,
): GoalWatchdogDecision {
  if (!record.enabled || record.status !== "active") {
    return { action: "noop", idleSince: null, skipReason: "disabled" };
  }

  if (!snapshot.threadExists || snapshot.archivedOrDeleted || snapshot.settled) {
    return {
      action: "stop",
      status: "cancelled",
      reason: "Thread is archived, deleted, or settled.",
    };
  }

  for (const message of snapshot.assistantMessagesSinceEnabled) {
    const sentinel = detectGoalSentinel(message.text);
    if (sentinel === "complete") {
      return {
        action: "stop",
        status: "completed",
        reason: `Detected ${GOAL_COMPLETE_SENTINEL} sentinel.`,
      };
    }
    if (sentinel === "cancelled") {
      return {
        action: "stop",
        status: "cancelled",
        reason: `Detected ${GOAL_CANCELLED_SENTINEL} sentinel.`,
      };
    }
  }

  if (snapshot.latestRun === null) {
    return { action: "noop", idleSince: null, skipReason: "no_runs_yet" };
  }

  if (snapshot.parentLive) {
    return { action: "noop", idleSince: null, skipReason: "parent_live" };
  }

  if (snapshot.parentHasActiveProviderGoal) {
    return { action: "noop", idleSince: null, skipReason: "provider_goal_active" };
  }

  if (snapshot.parentHasActivePullRequestWatch) {
    return { action: "noop", idleSince: null, skipReason: "pull_request_watch_active" };
  }

  if (
    snapshot.parentUsageLimited ||
    (snapshot.latestRun.status === "failed" &&
      isQuotaError(snapshot.latestRun.errorClass, snapshot.latestRun.errorMessage))
  ) {
    return { action: "noop", idleSince: null, skipReason: "parent_usage_limited" };
  }

  const activeChildren = snapshot.children.filter(isChildActive);
  if (activeChildren.length > 0) {
    return { action: "noop", idleSince: null, skipReason: "children_live" };
  }

  const maxStalls = options.maxConsecutiveStalls ?? GOAL_WATCHDOG_MAX_CONSECUTIVE_STALLS;
  const singleIdleMs = options.singleIdleMs ?? GOAL_WATCHDOG_SINGLE_IDLE_MS;
  const swarmIdleMs = options.swarmIdleMs ?? GOAL_WATCHDOG_SWARM_IDLE_MS;
  const stallBackoffMs = options.stallBackoffMs ?? GOAL_WATCHDOG_STALL_BACKOFF_MS;
  const isSwarm = snapshot.children.length > 0;

  const isProgressMade =
    record.lastProgressFingerprint === null ||
    record.lastProgressFingerprint !== snapshot.progressFingerprint;
  const nextConsecutiveStalls = isProgressMade ? 0 : record.consecutiveStalls + 1;

  // Unified idle-wait check (20s single-agent, 60s swarm, spaced backoff on repeated stalls).
  const idleAnchorIso = computeIdleAnchorIso(record, snapshot, options.nowMs);
  const idleAnchorMs = Date.parse(idleAnchorIso);
  const idleElapsedMs = Number.isFinite(idleAnchorMs) ? options.nowMs - idleAnchorMs : 0;
  const requiredMs = requiredIdleWaitMs({
    isSwarm,
    nextConsecutiveStalls: Math.min(nextConsecutiveStalls, maxStalls - 1),
    singleIdleMs,
    swarmIdleMs,
    stallBackoffMs,
  });

  if (idleElapsedMs < requiredMs) {
    return {
      action: "noop",
      idleSince: idleAnchorIso,
      skipReason: `waiting_idle_window:${Math.ceil((requiredMs - idleElapsedMs) / 1000)}s`,
    };
  }

  const stallReason = isSwarm ? diagnoseSwarmStall(snapshot) : null;

  if (nextConsecutiveStalls >= maxStalls) {
    const detail = stallReason
      ? `Stopped after ${nextConsecutiveStalls} consecutive identical stalls (${stallReason})`
      : `Stopped after ${nextConsecutiveStalls} consecutive identical stalls with no new commits, tool calls, or child runs.`;
    return {
      action: "backoff",
      consecutiveStalls: nextConsecutiveStalls,
      reason: detail,
    };
  }

  const nextContinuation = record.continuationCount + 1;
  const mode = isSwarm ? "swarm_idle" : "single_idle";
  return {
    action: "wake",
    mode,
    wakeKey: `${mode}:${snapshot.latestRun.id}:${nextContinuation}`,
    prompt: buildGoalWakePrompt({
      mode,
      continuationNumber: nextContinuation,
      consecutiveStalls: nextConsecutiveStalls,
      maxConsecutiveStalls: maxStalls,
      stallReason,
    }),
    nextConsecutiveStalls,
    nextFingerprint: snapshot.progressFingerprint,
    stallReason,
    observedRunId: snapshot.latestRun.id,
  };
}
