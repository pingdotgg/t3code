import {
  type CommandId,
  idleCompactionOf,
  isDelegatedAppThread,
  MessageId,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isScheduledFreshRun } from "../../orchestration-v2/contextBoundary.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { continuationFailedBeforePrompt } from "../../orchestration-v2/RestartBackgroundNote.ts";
import type * as ServerSettings from "../../serverSettings.ts";

export const TRANSIENT_RETRY_PREFIX = "transient-retry:";
const RETRY_BACKOFF_MS = [10_000, 30_000] as const;
/** Older failures stay failed, so a restart never retries historical threads. */
export const MAX_FAILURE_AGE_MS = 5 * 60 * 1_000;
/**
 * Snoozes ending within this margin of the max-age cutoff are skipped up front so a scheduled
 * wake always has at least 30s (six 5s Scheduler ticks) of runway before expiry.
 */
export const SNOOZE_WAKE_MARGIN_MS = 30_000;

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

type TransientFailureRecoveryProjection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "turnItems" | "providerTurns" | "runtimeRequests"
>;

type TransientFailureRecoveryDecision =
  | { readonly kind: "skip" }
  | { readonly kind: "wait"; readonly dueAtMs: number }
  | {
      readonly kind: "dispatch";
      readonly messageId: MessageId;
      readonly outputSchema?: OrchestrationV2Run["outputSchema"];
    };

const SKIP = { kind: "skip" } as const;
const ENDED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const TRANSIENT_RETRY_PROJECTION_FILTER = {
  turnItemTypes: ["error", "user_message", "run_interrupt_request"] as const,
  runtimeRequestStatuses: ["pending"] as const,
};

/**
 * Retries a thread whose latest run failed with a retryable provider or transport error, after
 * each backoff in turn; usage limits belong to `UsageLimitRecoveryWorker`. Delegated and workflow
 * threads report their failure to the thread that started them, so they are not retried.
 */
export function transientFailureRecoveryDecision(
  projection: TransientFailureRecoveryProjection,
  nowMs: number,
): TransientFailureRecoveryDecision {
  const { thread, runs } = projection;
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.handoff !== undefined && thread.handoff.state !== "failed") ||
    isDelegatedAppThread(thread) ||
    thread.workflowRun != null ||
    // A failed provider holds the queue; held runs wait for a person, so they do not block a retry.
    runs.some(
      (run) =>
        !ENDED_RUN_STATUSES.has(run.status) && !(run.status === "queued" && run.queueHeld === true),
    ) ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  )
    return SKIP;

  const executed = runs
    .filter(
      (run) => run.status !== "queued" && !(run.status === "cancelled" && run.startedAt === null),
    )
    .toSorted((left, right) => (runRanAfter(right, left) ? 1 : runRanAfter(left, right) ? -1 : 0));
  const latest = executed[0] ?? null;
  if (
    latest === null ||
    latest.status !== "failed" ||
    // Upstream restart continuation retries only continuations that failed before prompt delivery.
    continuationFailedBeforePrompt(latest, projection.providerTurns) ||
    // A provider switch since the failure is the user's next step, not a retry's.
    latest.providerInstanceId !== thread.providerInstanceId ||
    latest.providerInstanceId !== thread.modelSelection.instanceId ||
    projection.turnItems.some(
      (item) =>
        item.runId === latest.id &&
        item.type === "run_interrupt_request" &&
        item.status !== "cancelled",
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
  const maxAgeDeadlineMs = failedAtMs + MAX_FAILURE_AGE_MS;
  // A failure stamped in the future waits until failedAtMs + backoffMs.
  if (!Number.isFinite(failedAtMs) || nowMs > maxAgeDeadlineMs) return SKIP;

  let retries = 0;
  for (const run of executed) {
    if (!run.userMessageId.startsWith(TRANSIENT_RETRY_PREFIX)) break;
    retries++;
  }
  const backoffMs = RETRY_BACKOFF_MS[retries];
  if (backoffMs === undefined) return SKIP;

  const dueAtMs = failedAtMs + backoffMs;
  const snoozedUntilMs =
    thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
  if (snoozedUntilMs !== null && Number.isFinite(snoozedUntilMs) && snoozedUntilMs > nowMs) {
    return snoozedUntilMs + SNOOZE_WAKE_MARGIN_MS > maxAgeDeadlineMs
      ? SKIP
      : { kind: "wait", dueAtMs: Math.max(snoozedUntilMs, dueAtMs) };
  }
  if (nowMs < dueAtMs) return { kind: "wait", dueAtMs };

  return {
    kind: "dispatch",
    messageId: MessageId.make(`${TRANSIENT_RETRY_PREFIX}${thread.id}:${latest.id}`),
    ...(latest.outputSchema === undefined ? {} : { outputSchema: latest.outputSchema }),
  };
}

export function buildTransientRetryCommand(input: {
  readonly threadId: ThreadId;
  readonly decision: Extract<TransientFailureRecoveryDecision, { readonly kind: "dispatch" }>;
  readonly commandId: CommandId;
}): MessageDispatch {
  return {
    type: "message.dispatch",
    commandId: input.commandId,
    messageId: input.decision.messageId,
    threadId: input.threadId,
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
    ...(input.decision.outputSchema === undefined
      ? {}
      : { outputSchema: input.decision.outputSchema }),
  };
}

const isTransientRetry = (command: MessageDispatch) =>
  command.creationSource === "server" && command.messageId.startsWith(TRANSIENT_RETRY_PREFIX);

const checkStaleTransientRetryUnderLock = Effect.fn(
  "fork.transientFailureRecovery.isStaleUnderLock",
)(function* (
  command: MessageDispatch,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  },
) {
  const existing = yield* deps.projectionStore.findThread(command.threadId);
  if (existing === null) return true;
  const projection = yield* deps.projectionStore.getThreadRecords(
    command.threadId,
    ["runs", "messages", "turnItems", "providerTurns", "runtimeRequests"],
    TRANSIENT_RETRY_PROJECTION_FILTER,
  );
  const settings = yield* deps.serverSettings.getSettings.pipe(Effect.orDie);
  if (
    !resolveProjectProviderInstanceEnabled(
      settings,
      projection.thread.projectId,
      projection.thread.modelSelection.instanceId,
    )
  ) {
    return true;
  }
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const decision = transientFailureRecoveryDecision(projection, nowMs);
  return decision.kind !== "dispatch" || decision.messageId !== command.messageId;
});

/**
 * Re-checks transient retry eligibility under the thread lock before queue reconciliation or
 * dispatch. Returns `true` when stale so the orchestrator exits with zero writes and zero receipt.
 */
export const isStaleTransientRetryUnderLock = (
  command: OrchestrationV2ServerCommand,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  },
) =>
  command.type === "message.dispatch" && isTransientRetry(command)
    ? checkStaleTransientRetryUnderLock(command, deps)
    : Effect.succeed(false);
