import {
  CommandId,
  idleCompactionOf,
  isDelegatedAppThread,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  runRanAfter,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { isScheduledFreshRun } from "../../orchestration-v2/contextBoundary.ts";
import { continuationFailedBeforePrompt } from "../../orchestration-v2/RestartBackgroundNote.ts";

export const TRANSIENT_RETRY_PREFIX = "transient-retry:";
const RETRY_BACKOFF_MS = [10_000, 30_000] as const;
/** Older failures stay failed, so a restart never retries historical threads. */
export const MAX_FAILURE_AGE_MS = 5 * 60 * 1_000;
/** Grace past the cutoff for a snooze that ends right before it, so the next tick still retries. */
export const SNOOZE_EXPIRY_GRACE_MS = 30_000;

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

type TransientFailureRecoveryDecision =
  | { readonly kind: "skip" }
  | { readonly kind: "wait"; readonly dueAtMs: number }
  | {
      readonly kind: "dispatch";
      readonly command: MessageDispatch;
    };

const SKIP = { kind: "skip" } as const;
const ended: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/**
 * Retries a thread whose latest run failed with a retryable provider or transport error, after
 * each backoff in turn; usage limits belong to `UsageLimitRecoveryWorker`. Delegated and workflow
 * threads report their failure to the thread that started them, so they are not retried.
 */
export function transientFailureRecoveryDecision(
  projection: OrchestrationV2ThreadProjection,
  nowMs: number,
): TransientFailureRecoveryDecision {
  const { thread, runs } = projection;
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    isDelegatedAppThread(thread) ||
    thread.workflowRun != null ||
    // A failed provider holds the queue; held runs wait for a person, so they do not block a retry.
    runs.some(
      (run) => !ended.has(run.status) && !(run.status === "queued" && run.queueHeld === true),
    ) ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  )
    return SKIP;
  const latest = latestExecutedRun(runs);
  if (
    latest === null ||
    latest.status !== "failed" ||
    // Upstream restart continuation retries only continuations that failed before prompt delivery.
    continuationFailedBeforePrompt(latest, projection.providerTurns) ||
    // A provider switch since the failure is the user's next step, not a retry's.
    latest.providerInstanceId !== thread.providerInstanceId ||
    latest.providerInstanceId !== thread.modelSelection.instanceId ||
    projection.turnItems.some(
      (item) => item.runId === latest.id && item.type === "run_interrupt_request",
    ) ||
    projection.messages.some(
      (message) => message.id === latest.userMessageId && idleCompactionOf(message) !== undefined,
    ) ||
    // A scheduled fresh session runs on its own provider thread, which a plain message misses.
    isScheduledFreshRun(latest, projection.turnItems)
  )
    return SKIP;
  const failure = latestRootProviderFailure(latest, projection.turnItems);
  if (
    (failure?.class !== "provider_error" && failure?.class !== "transport_error") ||
    failure.retryable !== true
  )
    return SKIP;
  const failedAtMs = DateTime.toEpochMillis(latest.completedAt ?? latest.requestedAt);
  const snoozedUntilMs =
    thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
  const lastSnoozeWakeAtMs =
    thread.lastSnoozeWakeAt == null ? null : DateTime.toEpochMillis(thread.lastSnoozeWakeAt);
  const maxAgeDeadlineMs = failedAtMs + MAX_FAILURE_AGE_MS;
  const snoozeGraceAnchorMs = snoozedUntilMs ?? lastSnoozeWakeAtMs;
  const deadlineMs =
    snoozeGraceAnchorMs !== null &&
    Number.isFinite(snoozeGraceAnchorMs) &&
    snoozeGraceAnchorMs > failedAtMs &&
    snoozeGraceAnchorMs <= maxAgeDeadlineMs
      ? Math.max(maxAgeDeadlineMs, snoozeGraceAnchorMs + SNOOZE_EXPIRY_GRACE_MS)
      : maxAgeDeadlineMs;
  // A failure stamped in the future counts as just now, so it still waits its backoff.
  if (!Number.isFinite(failedAtMs) || nowMs > deadlineMs) return SKIP;
  let retries = 0;
  for (const run of runs
    .filter(
      (run) => run.status !== "queued" && !(run.status === "cancelled" && run.startedAt === null),
    )
    .toSorted((left, right) =>
      runRanAfter(right, left) ? 1 : runRanAfter(left, right) ? -1 : 0,
    )) {
    if (!run.userMessageId.startsWith(TRANSIENT_RETRY_PREFIX)) break;
    retries++;
  }
  const backoffMs = RETRY_BACKOFF_MS[retries];
  if (backoffMs === undefined) return SKIP;
  const dueAtMs = failedAtMs + backoffMs;
  if (snoozedUntilMs !== null && snoozedUntilMs > nowMs)
    return snoozedUntilMs > maxAgeDeadlineMs
      ? SKIP
      : { kind: "wait", dueAtMs: Math.max(snoozedUntilMs, dueAtMs) };
  if (nowMs < dueAtMs) return { kind: "wait", dueAtMs };
  const identity = `${TRANSIENT_RETRY_PREFIX}${thread.id}:${latest.id}`;
  return {
    kind: "dispatch",
    command: {
      type: "message.dispatch",
      commandId: CommandId.make(`${identity}:${nowMs}`),
      messageId: MessageId.make(identity),
      threadId: thread.id,
      text: "Continue where you left off.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      ...(latest.outputSchema === undefined ? {} : { outputSchema: latest.outputSchema }),
    },
  };
}

export const isTransientRetry = (command: MessageDispatch) =>
  command.creationSource === "server" && command.messageId.startsWith(TRANSIENT_RETRY_PREFIX);

/**
 * A retry the thread no longer calls for, read under the thread's lock: the orchestrator accepts
 * it without effect, so a user action between the sweep's read and the dispatch wins.
 */
export function isStaleTransientRetry(
  command: MessageDispatch,
  projection: OrchestrationV2ThreadProjection,
  nowMs: number,
): boolean {
  if (!isTransientRetry(command)) return false;
  const decision = transientFailureRecoveryDecision(projection, nowMs);
  return decision.kind !== "dispatch" || decision.command.messageId !== command.messageId;
}
