import {
  CommandId,
  MessageId,
  isDelegatedAppThread,
  type OrchestrationV2Command,
  type OrchestrationV2LimitRecovery,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

const LIMIT_RECOVERY_ARM_COMMAND_PREFIX = "limit-arm:";
const LIMIT_RECOVERY_RESUME_COMMAND_PREFIX = "limit-resume:";
const LIMIT_RECOVERY_RETRY_ARM_COMMAND_PREFIX = "command:fixture:usage-limit-recovery:retry-arm:";

export function isSchedulerArmedLimitRecovery(
  recovery: Pick<OrchestrationV2LimitRecovery, "requestId"> | null | undefined,
): boolean {
  const requestId = recovery?.requestId;
  if (requestId === undefined) return true;
  if (
    requestId.startsWith(LIMIT_RECOVERY_ARM_COMMAND_PREFIX) ||
    requestId.startsWith(LIMIT_RECOVERY_RETRY_ARM_COMMAND_PREFIX)
  ) {
    return true;
  }
  return (
    requestId.startsWith(LIMIT_RECOVERY_RESUME_COMMAND_PREFIX) &&
    (requestId.includes(`:${LIMIT_RECOVERY_ARM_COMMAND_PREFIX}`) ||
      requestId.endsWith(":legacy") ||
      requestId.includes(`:${LIMIT_RECOVERY_RETRY_ARM_COMMAND_PREFIX}`))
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
  const delegated =
    thread.delegated === true ||
    (thread.lineage !== undefined &&
      isDelegatedAppThread({ lineage: thread.lineage, delegatedFrom: thread.delegatedFrom }));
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
    if (delegated) return null;
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`${LIMIT_RECOVERY_ARM_COMMAND_PREFIX}${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    (delegated && isSchedulerArmedLimitRecovery(recovery)) ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`${LIMIT_RECOVERY_RESUME_COMMAND_PREFIX}${deliveryIdentity}`),
    messageId: MessageId.make(`${LIMIT_RECOVERY_RESUME_COMMAND_PREFIX}${deliveryIdentity}`),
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
