import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

/**
 * Follows provider readings in memory for used-up windows that clear before their reset, so only
 * such a refill makes recovery look at threads still waiting for one.
 */
export const makeRefillTracker = () => {
  const instances = new Map<
    ServerProvider["instanceId"],
    {
      provider: ServerProvider;
      /** Last seen at the limit. One a later reading omits stays here: it has not cleared. */
      readonly usedUp: Map<string, ServerProviderUsageWindow>;
      readonly refilled: Map<
        string,
        { readonly window: ServerProviderUsageWindow; readonly atMs: number }
      >;
    }
  >();
  return {
    /** Records the readings; true when a used-up window cleared early. */
    observe: (providers: ReadonlyArray<ServerProvider>, nowMs: number) => {
      let cleared = false;
      const current = new Set(providers.map((provider) => provider.instanceId));
      for (const id of instances.keys()) if (!current.has(id)) instances.delete(id);
      const pastReset = (window: ServerProviderUsageWindow) =>
        window.resetsAt !== undefined && Date.parse(window.resetsAt) <= nowMs;
      for (const provider of providers) {
        const seen = instances.get(provider.instanceId) ?? {
          provider,
          usedUp: new Map(),
          refilled: new Map(),
        };
        instances.set(provider.instanceId, seen);
        seen.provider = provider;
        for (const [id, window] of seen.usedUp) if (pastReset(window)) seen.usedUp.delete(id);
        for (const [id, { window }] of seen.refilled)
          if (pastReset(window)) seen.refilled.delete(id);
        for (const window of provider.usageLimits?.windows ?? []) {
          if (window.usedPercent >= 100) {
            if (!pastReset(window)) seen.usedUp.set(window.id, window);
            seen.refilled.delete(window.id);
            continue;
          }
          const before = seen.usedUp.get(window.id);
          // Well below its limit: readings lag, and a refused try would start the next one.
          if (before === undefined || window.usedPercent >= 80) continue;
          seen.usedUp.delete(window.id);
          seen.refilled.set(window.id, { window: before, atMs: nowMs });
          cleared = true;
        }
      }
      return cleared;
    },
    /** Whether a refill since the thread's run ended lifted the last limit on its model. */
    hasRefilled: (thread: ProjectionStore.LimitRecoveryRow, nowMs: number) => {
      const seen = instances.get(thread.providerInstanceId);
      const usageLimits = seen?.provider.usageLimits;
      const endedAt = thread.latestRunCompletedAt;
      if (seen === undefined || usageLimits === undefined || endedAt == null) return false;
      const windows = new Map(usageLimits.windows.map((window) => [window.id, window]));
      const limited = () =>
        exhaustedUsageWindow(
          { ...seen.provider, usageLimits: { ...usageLimits, windows: [...windows.values()] } },
          nowMs,
          thread.latestRunModel,
        ) !== undefined;
      for (const [id, window] of seen.usedUp) windows.set(id, window);
      if (limited()) return false;
      for (const [id, { window, atMs }] of seen.refilled)
        if (atMs > DateTime.toEpochMillis(endedAt)) windows.set(id, window);
      return limited();
    },
  };
};

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  refilled = false,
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
    (!refilled && resetMs > nowMs) ||
    (!(refilled && recovery.snooze) &&
      thread.snoozedUntil != null &&
      DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  // Its own id, so a rejected early send leaves the one at the reset deliverable.
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}${resetMs > nowMs ? ":early" : ""}`;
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
