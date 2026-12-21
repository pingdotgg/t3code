import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2LimitRecovery,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

/** How `IdAllocator` spells the ID of an arm whose `limit-arm:` receipt was already consumed. */
const RETRY_ARM_ID_PREFIX = "command:fixture:usage-limit-recovery:retry-arm:";

/** A run the recovery chain passed through, newest first, with the message that started it. */
export interface LimitRecoveryChainRun {
  readonly runId: RunId;
  /** Set when a usage-limit continuation the provider refused with no later reset. */
  readonly refusedContinuationOfRunId?: RunId;
  readonly userMessageId: string;
}

/**
 * Whether a user chose the resume in `recovery`. Rows from before `explicit` only name their last
 * writer, and the worker's `limit-arm:` retry of a refused continuation carries either a setting
 * or a user's choice. The continuation's message ID settles it: it embeds the request that sent
 * it, so the walk follows refused continuations back to the request that first armed the chain.
 */
export function userChoseLimitRecovery(
  threadId: ThreadId,
  recovery: OrchestrationV2LimitRecovery,
  chain: ReadonlyArray<LimitRecoveryChainRun>,
): boolean {
  if (recovery.explicit !== undefined) return recovery.explicit;
  let requestId: string | undefined = recovery.requestId;
  let runId: string = recovery.runId;
  for (let step = 0; step <= chain.length; step++) {
    const delivered: string | undefined = deliveredRequestId(requestId, threadId, runId);
    if (delivered === undefined) return false;
    // Only the worker's own arms are known to come from a setting; a rotated or client ID is not.
    if (!delivered.startsWith("limit-arm:") && !delivered.startsWith(RETRY_ARM_ID_PREFIX))
      return true;
    const run = chain.find((candidate) => candidate.runId === runId);
    if (run?.refusedContinuationOfRunId === undefined) return false;
    requestId = run.userMessageId;
    runId = run.refusedContinuationOfRunId;
  }
  return false;
}

/** The request inside `limit-resume:<thread>:<run>:<reset>:<request>`, however often it rotated. */
function deliveredRequestId(id: string | undefined, threadId: string, runId: string) {
  const prefix = `limit-resume:${threadId}:${runId}:`;
  let current = id;
  while (current?.startsWith(prefix)) {
    const rest = current.slice(prefix.length);
    current = rest.slice(rest.indexOf(":") + 1);
  }
  return current === "legacy" ? undefined : current;
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <=
      DateTime.toEpochMillis(
        thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
      )
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const carried =
      recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId;
    const explicit = carried && recovery.explicit === true;
    // Settings arm main threads only: a delegate's parent has usually moved on by the reset.
    const fromSettings = !thread.delegated;
    const resumes = (fromSettings && (autoResume || carried)) || explicit;
    const snoozes = fromSettings && snooze && resetMs > nowMs;
    if (!resumes && !snoozes) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snoozes,
        explicit,
      },
    };
  }
  // A resume an older server armed on a delegated thread from settings is withdrawn at once.
  if (thread.delegated && recovery.autoResume && recovery.explicit !== true) {
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-retire:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: false,
        explicit: false,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
