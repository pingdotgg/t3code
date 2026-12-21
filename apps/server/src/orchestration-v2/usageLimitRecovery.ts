import {
  CommandId,
  MessageId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2Command,
  type OrchestrationV2ServerMessageCommand,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
export const QUOTA_FALLBACK_MAX_AGE_MS = 10 * 60 * 1000;

export function limitFallbackCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  settings: ServerSettings,
  providers: readonly ServerProvider[],
  nowMs: number,
): OrchestrationV2ServerMessageCommand | null {
  const selection = settings.fallbackModelSelection;
  const failedAt = thread.latestRunCompletedAt;
  if (
    !settings.autoFallbackLimitedClaudeThreads ||
    selection == null ||
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    thread.latestRunId == null ||
    failedAt == null ||
    nowMs - DateTime.toEpochMillis(failedAt) > QUOTA_FALLBACK_MAX_AGE_MS ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) ||
    !resolveProjectProviderInstanceEnabled(settings, thread.projectId, selection.instanceId)
  ) {
    return null;
  }
  const source = providers.find((provider) => provider.instanceId === thread.providerInstanceId);
  const target = providers.find((provider) => provider.instanceId === selection.instanceId);
  if (
    source?.driver !== "claudeAgent" ||
    target?.driver !== "codex" ||
    !target.enabled ||
    !target.installed ||
    target.auth.status !== "authenticated" ||
    !isProviderAvailable(target) ||
    target.usageLimits?.zeroSpendCap === true ||
    (target.supportedRuntimeModes !== undefined &&
      !target.supportedRuntimeModes.includes(thread.runtimeMode)) ||
    exhaustedUsageWindow(target, nowMs, selection.model)
  ) {
    return null;
  }
  const identity = `limit-fallback:${thread.id}:${thread.latestRunId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    threadId: thread.id,
    manualContinuationOfRunId: thread.latestRunId,
    usageLimitFallback: true,
    modelSelection: selection,
    text: "",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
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
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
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
