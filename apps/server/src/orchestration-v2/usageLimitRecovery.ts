import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { usageProbeTime } from "@t3tools/provider-core/server/usageLimits";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
const NEARLY_EXHAUSTED_PERCENT = 80;

/** Whether a snooze blocks recovery; the one recovery set until its own reset does not. */
export function snoozeHoldsLimitRecovery(
  thread: Pick<ProjectionStore.ProjectionLimitRecoveryCandidate, "snoozedUntil" | "limitRecovery">,
  nowMs: number,
): boolean {
  if (thread.snoozedUntil == null) return false;
  const snoozedUntilMs = DateTime.toEpochMillis(thread.snoozedUntil);
  const recovery = thread.limitRecovery;
  return (
    snoozedUntilMs > nowMs &&
    !(recovery?.snooze === true && Date.parse(recovery.resetAt) === snoozedUntilMs)
  );
}

/**
 * Whether the provider restored the allowance that stopped the thread ahead of its reset. A
 * continuation sent ahead of a reset and refused again waits for that reset.
 */
export function limitClearedEarly(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate & { readonly latestRunModel: string },
  provider: ServerProvider | undefined,
  nowMs: number,
): boolean {
  const limits = provider?.usageLimits;
  // `checkedAt` also moves when a stream updates one window, so only a full reading counts.
  const readAt = provider && usageProbeTime(provider);
  const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
  if (
    !(resetMs > nowMs) ||
    thread.refusedContinuationOfRunId !== undefined ||
    !thread.latestRunCompletedAt ||
    !limits?.windows.length ||
    limits.unavailable ||
    !readAt ||
    Date.parse(readAt) <= DateTime.toEpochMillis(thread.latestRunCompletedAt) ||
    // OpenCode's reading says nothing about the other upstreams it routes to.
    (provider.driver === "opencode" && !thread.latestRunModel.startsWith("opencode-go/"))
  )
    return false;
  // Usage lags the refusal, so just under 100% in the window that stopped the run is no refill.
  const windows = limits.windows.map((window) =>
    window.usedPercent >= NEARLY_EXHAUSTED_PERCENT &&
    Math.abs(Date.parse(window.resetsAt ?? "") - resetMs) <= 60_000
      ? { ...window, usedPercent: 100 }
      : window,
  );
  return !exhaustedUsageWindow(
    { ...provider, usageLimits: { ...limits, windows } },
    nowMs,
    thread.latestRunModel,
  );
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  clearedEarly = false,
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
    (resetMs > nowMs && !clearedEarly) ||
    snoozeHoldsLimitRecovery(thread, nowMs)
  )
    return null;
  // Its own id, so a rejected early send leaves the one at the reset deliverable.
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}${clearedEarly ? ":early" : ""}`;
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
