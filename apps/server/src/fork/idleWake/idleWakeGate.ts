import {
  CommandId,
  FYI_RETURNING_RUN_STATUSES,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { ENDED_RUN_STATUSES, wakeRuns } from "../fyi/Fyi.ts";

export type MessageDispatch = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;

const IDLE_WAKE_MESSAGE_PREFIX = "message:idle-wake:";

export const IDLE_WAKE_DEFAULT_PROMPT =
  "Scheduled wake: this thread asked to be woken now. Check whether anything needs your action. If nothing does, reply in one line and stop.";

/** How soon a wake blocked with no known end is checked again. */
export const IDLE_WAKE_RECHECK_MS = 30 * 1_000;
/** A wake still pending this long after its time is dropped, so a stuck one does not live forever. */
export const IDLE_WAKE_EXPIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1_000;
/** Maximum failed-turn retries for a guarded wake whose guard file still exists. */
export const MAX_WAKE_RETRIES = 3;
export const IDLE_WAKE_RETRY_BACKOFF_MS = [10_000, 30_000, 60_000] as const;

export const ENDED_WAKE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set(
  ENDED_RUN_STATUSES,
);
export const RETRYABLE_WAKE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set(
  FYI_RETURNING_RUN_STATUSES,
);

export type IdleWakeGuard = "none" | "present" | "missing" | "unreadable";

export interface IdleWakeFacts {
  readonly wakeAtMs: number;
  readonly guard: IdleWakeGuard;
  /** Undefined when the thread is not in the projection. */
  readonly thread:
    | {
        readonly deleted: boolean;
        readonly archived: boolean;
        readonly settled: boolean;
        readonly snoozedUntilMs: number | undefined;
      }
    | undefined;
  readonly busy: "live_run" | "queued_run" | undefined;
  readonly pendingRequest: boolean;
  readonly providerEnabled: boolean;
  /** Set while a usage limit failed the latest run on the provider the thread still uses. */
  readonly usageLimit: { readonly resetAtMs: number | undefined } | undefined;
  readonly nowMs: number;
}

export type IdleWakeDecision =
  | { readonly kind: "wake" }
  | {
      readonly kind: "drop";
      readonly reason:
        | "guard_missing"
        | "thread_missing"
        | "deleted"
        | "archived"
        | "settled"
        | "expired";
    }
  | {
      readonly kind: "wait";
      readonly reason:
        | "not_yet"
        | "guard_unreadable"
        | "live_run"
        | "queued_run"
        | "pending_request"
        | "provider_disabled"
        | "snoozed"
        | "usage_limit";
      readonly retryAtMs: number;
    };

/**
 * A due wake runs only on an idle thread that may take a turn, and only while its guard file, if
 * any, still exists. A thread that can never take it, or a gone guard, drops it; a thread that may
 * take it later keeps it pending, and the guard is read again then.
 */
export function decideIdleWake(facts: IdleWakeFacts): IdleWakeDecision {
  const { nowMs, thread } = facts;
  if (facts.wakeAtMs > nowMs) return { kind: "wait", reason: "not_yet", retryAtMs: facts.wakeAtMs };
  if (facts.guard === "missing") return { kind: "drop", reason: "guard_missing" };
  if (thread === undefined) return { kind: "drop", reason: "thread_missing" };
  if (thread.deleted) return { kind: "drop", reason: "deleted" };
  if (thread.archived) return { kind: "drop", reason: "archived" };
  if (thread.settled) return { kind: "drop", reason: "settled" };
  if (nowMs - facts.wakeAtMs > IDLE_WAKE_EXPIRE_AFTER_MS)
    return { kind: "drop", reason: "expired" };
  const recheck = (reason: Extract<IdleWakeDecision, { kind: "wait" }>["reason"]) =>
    ({ kind: "wait", reason, retryAtMs: nowMs + IDLE_WAKE_RECHECK_MS }) as const;
  if (facts.guard === "unreadable") return recheck("guard_unreadable");
  if (facts.busy !== undefined) return recheck(facts.busy);
  if (facts.pendingRequest) return recheck("pending_request");
  if (!facts.providerEnabled) return recheck("provider_disabled");
  // A limit with no known reset holds the wake until the limit clears or the wake expires.
  if (facts.usageLimit !== undefined && facts.usageLimit.resetAtMs === undefined)
    return recheck("usage_limit");
  // As for FYI wakes, a limited agent may run again at the later of its reset and its snooze end.
  const limitMs = facts.usageLimit?.resetAtMs ?? -Infinity;
  const snoozeMs = thread.snoozedUntilMs ?? -Infinity;
  if (Math.max(limitMs, snoozeMs) > nowMs) {
    return {
      kind: "wait",
      reason: limitMs > nowMs ? "usage_limit" : "snoozed",
      retryAtMs: Math.max(limitMs, snoozeMs),
    };
  }
  return { kind: "wake" };
}

export interface IdleWakeInflightFacts {
  readonly runStatus: OrchestrationV2Run["status"] | undefined;
  readonly wakeAtMs: number;
  readonly retryCount: number;
  readonly guard: Exclude<IdleWakeGuard, "none">;
  readonly thread:
    | {
        readonly deleted: boolean;
        readonly archived: boolean;
        readonly settled: boolean;
      }
    | undefined;
  readonly nowMs: number;
}

export type IdleWakeInflightDecision =
  | { readonly kind: "watch"; readonly recheckAtMs: number }
  | {
      readonly kind: "drop";
      readonly reason:
        | "completed"
        | "run_missing"
        | "guard_missing"
        | "thread_missing"
        | "deleted"
        | "archived"
        | "settled"
        | "expired"
        | "max_retries";
    }
  | { readonly kind: "wait"; readonly reason: "guard_unreadable"; readonly retryAtMs: number }
  | { readonly kind: "rearm"; readonly retryCount: number; readonly wakeAtMs: number };

/**
 * Reconciles a dispatched guarded wake against its run's status. Completed wakes stay one-shot;
 * failed, interrupted, cancelled, or rolled-back wakes re-arm with bounded backoff while their
 * guard file still exists.
 */
export function decideIdleWakeInflight(facts: IdleWakeInflightFacts): IdleWakeInflightDecision {
  if (facts.runStatus === undefined) return { kind: "drop", reason: "run_missing" };
  if (facts.runStatus === "completed") return { kind: "drop", reason: "completed" };
  if (!ENDED_WAKE_RUN_STATUSES.has(facts.runStatus)) {
    return { kind: "watch", recheckAtMs: facts.nowMs + IDLE_WAKE_RECHECK_MS };
  }
  if (facts.guard === "missing") return { kind: "drop", reason: "guard_missing" };
  if (facts.thread === undefined) return { kind: "drop", reason: "thread_missing" };
  if (facts.thread.deleted) return { kind: "drop", reason: "deleted" };
  if (facts.thread.archived) return { kind: "drop", reason: "archived" };
  if (facts.thread.settled) return { kind: "drop", reason: "settled" };
  if (facts.nowMs - facts.wakeAtMs > IDLE_WAKE_EXPIRE_AFTER_MS) {
    return { kind: "drop", reason: "expired" };
  }
  if (facts.retryCount >= MAX_WAKE_RETRIES) return { kind: "drop", reason: "max_retries" };
  if (facts.guard === "unreadable") {
    return {
      kind: "wait",
      reason: "guard_unreadable",
      retryAtMs: facts.nowMs + IDLE_WAKE_RECHECK_MS,
    };
  }
  const backoffMs =
    IDLE_WAKE_RETRY_BACKOFF_MS[facts.retryCount] ?? IDLE_WAKE_RETRY_BACKOFF_MS.at(-1)!;
  return {
    kind: "rearm",
    retryCount: facts.retryCount + 1,
    wakeAtMs: facts.nowMs + backoffMs,
  };
}

/**
 * Its ids come from the wake row, so a retried dispatch replays instead of waking twice. A
 * coalescing schedule bumps `version` and a refusal or failed-turn retry bumps `attempt`, so
 * either takes new ids.
 */
export function idleWakeCommand(wake: {
  readonly wakeId: string;
  readonly version: number;
  readonly attempt: number;
  readonly threadId: ThreadId;
  readonly prompt: string | null;
}): MessageDispatch {
  const id = `${wake.wakeId}:v${wake.version}:a${wake.attempt}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`command:idle-wake:${id}`),
    threadId: wake.threadId,
    messageId: MessageId.make(`${IDLE_WAKE_MESSAGE_PREFIX}${id}`),
    text: wake.prompt ?? IDLE_WAKE_DEFAULT_PROMPT,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

const isIdleWakeDispatch = (command: MessageDispatch): boolean =>
  command.createdBy === "agent" &&
  command.creationSource === "server" &&
  command.messageId.startsWith(IDLE_WAKE_MESSAGE_PREFIX);

const epochMs = (iso: string | null) => {
  if (iso === null) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
};

/**
 * Orchestrator-side under-lock guard: refuses an idle wake whenever the thread is no longer idle
 * (or would queue behind a missing worktree), so it stays pending instead of queueing behind an
 * intervening turn.
 */
export function idleWakeDispatchRefusal(
  command: MessageDispatch,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "runtimeRequests"
  >,
  nowMs: number,
): string | undefined {
  if (!isIdleWakeDispatch(command)) return undefined;
  const run = latestExecutedRun(projection.runs);
  if (
    (run?.status === "failed" || run?.status === "interrupted") &&
    run.startedAt === null &&
    run.workspacePreparation?.type === "worktree" &&
    projection.thread.worktreePath === null
  ) {
    return "worktree_missing";
  }
  const failure =
    run?.providerInstanceId === projection.thread.providerInstanceId
      ? latestRootProviderFailure(run, projection.turnItems)
      : null;
  const decision = decideIdleWake({
    wakeAtMs: nowMs,
    guard: "none",
    thread: {
      deleted: projection.thread.deletedAt !== null,
      archived: projection.thread.archivedAt !== null,
      settled: projection.thread.settledOverride === "settled",
      snoozedUntilMs:
        projection.thread.snoozedUntil == null
          ? undefined
          : DateTime.toEpochMillis(projection.thread.snoozedUntil),
    },
    busy: wakeRuns(projection.runs).busy,
    pendingRequest: projection.runtimeRequests.some((request) => request.status === "pending"),
    providerEnabled: true,
    usageLimit:
      failure?.class === "usage_limit"
        ? { resetAtMs: epochMs(failure.resetAt ?? null) }
        : undefined,
    nowMs,
  });
  return decision.kind === "wake" ? undefined : decision.reason;
}
