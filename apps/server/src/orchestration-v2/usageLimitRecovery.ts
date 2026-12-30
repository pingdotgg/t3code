import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2LimitRecovery,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { isRefusedContinuationRetry } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import {
  explicitlyRequested,
  LIMIT_RECOVERY_ARM_ID_PREFIX,
  LIMIT_RECOVERY_RESUME_ID_PREFIX,
} from "./LimitRecoveryRequest.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

/** Whether the user chose to resume `run`, the run `recovery` retries, at its reset. */
export function explicitLimitResume(
  recovery: OrchestrationV2LimitRecovery,
  run: OrchestrationV2Run,
): boolean {
  // Older servers kept only the last writer's ID, and re-armed a refused explicit resume under
  // `limit-arm:` too. Only a first arm is known to be automatic; anything else still runs.
  return (
    recovery.explicitResume ??
    (explicitlyRequested(recovery) || isRefusedContinuationRetry(run, recovery.resetAt))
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
    const resumes =
      (autoResume && !thread.lineage.workflowStep) ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`${LIMIT_RECOVERY_ARM_ID_PREFIX}${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (recovery.autoResume && recovery.explicitResume === undefined && thread.lineage.workflowStep) {
    // Older servers armed workflow steps too. Arming again keeps only a resume the user chose.
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`${LIMIT_RECOVERY_ARM_ID_PREFIX}${identity}`),
      threadId: thread.id,
      limitRecovery: { runId: recovery.runId, resetAt: recovery.resetAt, autoResume: true },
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
    commandId: CommandId.make(`${LIMIT_RECOVERY_RESUME_ID_PREFIX}${deliveryIdentity}`),
    messageId: MessageId.make(`${LIMIT_RECOVERY_RESUME_ID_PREFIX}${deliveryIdentity}`),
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
