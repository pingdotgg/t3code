import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { exhaustedUsageWindow, windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

type RecoveryThread = Pick<
  ProjectionStore.ProjectionLimitRecoveryCandidate,
  "providerInstanceId" | "modelSelection"
>;

function recoveryProvider(thread: RecoveryThread, providers: readonly ServerProvider[]) {
  const provider = providers.find((entry) => entry.instanceId === thread.providerInstanceId);
  const limits = provider?.usageLimits;
  if (!provider || !limits || limits.unavailable || limits.needsUsageAccess) return undefined;
  const windows = limits.windows.filter((window) =>
    windowLimitsModel(window, thread.modelSelection.model),
  );
  return { ...provider, usageLimits: { ...limits, windows } };
}

export function blockingUsageWindow(
  thread: RecoveryThread,
  resetMs: number,
  nowMs: number,
  providers: readonly ServerProvider[],
) {
  const provider = recoveryProvider(thread, providers);
  if (!provider) return undefined;
  const limits = provider.usageLimits;
  // Several windows may be full. Prefer the one that supplied the failure's reset.
  const matches = (window: (typeof limits.windows)[number]) =>
    Date.parse(window.resetsAt ?? "") === resetMs;
  limits.windows.sort((a, b) => Number(matches(b)) - Number(matches(a)));
  const window = exhaustedUsageWindow(provider, nowMs, thread.modelSelection.model);
  return window && matches(window) ? { id: window.id, checkedAt: limits.checkedAt } : undefined;
}

export function limitRecoveryDue(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  nowMs: number,
  providers: readonly ServerProvider[],
) {
  const recovery = thread.limitRecovery;
  if (!recovery?.autoResume) return false;
  const resetMs = Date.parse(recovery.resetAt);
  const snoozeMs = thread.snoozedUntil == null ? 0 : DateTime.toEpochMillis(thread.snoozedUntil);
  if (snoozeMs > nowMs && !(recovery.snooze && snoozeMs === resetMs)) return false;
  if (resetMs <= nowMs) return true;

  // Free windows alone say nothing about a depleted workspace or extra-usage balance.
  const blocked = recovery.blockingWindow;
  if (!blocked || !thread.latestRunCompletedAt) return false;
  const provider = recoveryProvider(thread, providers);
  if (!provider) return false;
  const limits = provider.usageLimits;
  return (
    Date.parse(limits.checkedAt) >
      Math.max(
        DateTime.toEpochMillis(thread.latestRunCompletedAt),
        Date.parse(blocked.checkedAt),
      ) &&
    limits.windows.some((window) => window.id === blocked.id && window.usedPercent < 100) &&
    !exhaustedUsageWindow(provider, nowMs, thread.modelSelection.model)
  );
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  providers: readonly ServerProvider[] = [],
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
  if (!limitRecoveryDue(thread, nowMs, providers)) return null;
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
