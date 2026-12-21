import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2LimitRecovery,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

/** Whether a user chose this recovery, the only kind that applies to delegated threads. */
export function userChoseLimitRecovery(
  recovery: OrchestrationV2LimitRecovery | null | undefined,
): boolean {
  if (!recovery) return false;
  if (recovery.explicit !== undefined) return recovery.explicit;
  // Rows from before `explicit`: server commands start with `limit-` or `command:`, while
  // clients and MCP send ids of their own.
  const requestId = recovery.requestId;
  return (
    requestId !== undefined && !requestId.startsWith("limit-") && !requestId.startsWith("command:")
  );
}

/**
 * An automatic recovery left on a delegated thread, which dispatch retires. This server records
 * a snooze on a delegated thread only when a user chose it, so only older rows count here.
 */
export function retiresOnDelegatedThread(
  recovery: OrchestrationV2LimitRecovery | null | undefined,
): boolean {
  return (
    !!recovery &&
    !userChoseLimitRecovery(recovery) &&
    (recovery.autoResume || (recovery.snooze === true && recovery.explicit === undefined))
  );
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
    const carriesOver =
      recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId;
    // Automatic recovery is for main threads; delegated work keeps only a user's own choice.
    if (thread.delegated && !(carriesOver && userChoseLimitRecovery(recovery))) return null;
    const resumes = autoResume || carriesOver;
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: !thread.delegated && snooze && resetMs > nowMs,
        explicit: carriesOver && userChoseLimitRecovery(recovery),
      },
    };
  }
  // An automatic recovery left on a delegated thread is sent at once for dispatch to retire it.
  const retires = thread.delegated === true && retiresOnDelegatedThread(recovery);
  if (
    !retires &&
    (!recovery.autoResume ||
      resetMs > nowMs ||
      (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs))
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
