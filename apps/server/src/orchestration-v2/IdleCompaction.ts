import {
  isListedThreadLineage,
  type CoordinatorContextStatus,
  type OrchestrationV2ThreadProjection,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import { latestContextUsage, type LatestContextUsage } from "./ContextUsage.ts";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CACHE_EXPIRY_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const CACHE_EXPIRY_LEAD_MS = 2 * 60_000;

// Providers without explicit prompt-cache TTL (Codex, Antigravity, etc.) compact once
// idle long enough at high context, strictly before the runtime's idle timeout releases it.
const IDLE_THRESHOLD_MIN_TOKENS = 150_000;
const IDLE_THRESHOLD_CONTEXT_RATIO = 0.6;
const IDLE_THRESHOLD_AUTOCOMPACT_RATIO = 0.75;
const IDLE_THRESHOLD_DEFAULT_WAIT_MS = 5 * 60_000;
const IDLE_THRESHOLD_PROCESS_LEAD_MS = 30_000;
const DEFAULT_RESUMABLE_SESSION_IDLE_TIMEOUT_MS = 2 * 60_000;
const ANTIGRAVITY_SESSION_IDLE_TIMEOUT_MS = 20 * 60_000;

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

export interface IdleCompactionWindowOptions {
  /** Active runtime idle timeout; idle-threshold compaction fires before it expires. */
  readonly sessionIdleTimeoutMs?: number | undefined;
  readonly minThresholdTokens?: number | undefined;
  readonly minThresholdRatio?: number | undefined;
}

export interface IdleCompactionWindow {
  readonly runId: IdleCompactionRecords["runs"][number]["id"];
  readonly startMs: number;
  readonly endMs: number;
  readonly reason: "beforeCacheExpires" | "idleThreshold";
}

export function defaultSessionIdleTimeoutMs(driver: ProviderDriverKind | string): number {
  return driver === "antigravity"
    ? ANTIGRAVITY_SESSION_IDLE_TIMEOUT_MS
    : DEFAULT_RESUMABLE_SESSION_IDLE_TIMEOUT_MS;
}

export function driverSupportsNativeCompactionFallback(driver: string | undefined): boolean {
  return driver === "claudeAgent" || driver === "codex";
}

export function providerAdvertisesCompact(
  provider: Pick<ServerProvider, "slashCommands" | "workspaceSnapshots"> | undefined,
): boolean {
  if (provider === undefined) return false;
  if (provider.slashCommands.some((command) => command.name.trim().toLowerCase() === "compact")) {
    return true;
  }
  return (
    provider.workspaceSnapshots?.some((snapshot) =>
      snapshot.slashCommands.some((command) => command.name.trim().toLowerCase() === "compact"),
    ) ?? false
  );
}

/**
 * Coordinator threads with Rollover enabled defer to CoordinatorRolloverService once the cache
 * is already cold or a rollover trigger (manual / hard_limit / cold_cache_threshold) is active.
 */
export function shouldDeferIdleCompactionToRollover(
  status: Pick<
    CoordinatorContextStatus,
    "isCoordinator" | "effectiveSettings" | "rolloverReason" | "cacheState"
  > | null,
): boolean {
  return (
    status !== null &&
    status.isCoordinator &&
    status.effectiveSettings.enabled &&
    (status.rolloverReason !== null || status.cacheState === "cold")
  );
}

function exceedsIdleThreshold(
  usage: LatestContextUsage,
  options?: IdleCompactionWindowOptions,
): boolean {
  if (usage.usedTokens === null) return false;
  if (usage.autoCompactThreshold !== null) {
    return (
      usage.usedTokens >= Math.floor(usage.autoCompactThreshold * IDLE_THRESHOLD_AUTOCOMPACT_RATIO)
    );
  }
  const minTokens = options?.minThresholdTokens ?? IDLE_THRESHOLD_MIN_TOKENS;
  const minRatio = options?.minThresholdRatio ?? IDLE_THRESHOLD_CONTEXT_RATIO;
  if (usage.maxTokens !== null) {
    return usage.usedTokens >= Math.min(minTokens, Math.floor(usage.maxTokens * minRatio));
  }
  return usage.usedTokens >= minTokens;
}

/**
 * Returns when an idle thread should compact, or null: before `promptCacheExpiresAt` for
 * cache-TTL providers (Claude), or after an idle wait shorter than the session idle timeout.
 */
export function idleCompactionWindow(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
  options?: IdleCompactionWindowOptions,
): IdleCompactionWindow | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this provider session.
  if (
    providerThread === undefined ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    // The prompt cache is per model, so compacting on a newly selected model reads cold.
    latestRun.modelSelection.model !== thread.modelSelection.model
  )
    return null;

  const usage = latestContextUsage(providerThread, providerTurns);
  if (usage.usedTokens === null) return null;

  if (providerThread.driver === "claudeAgent" || usage.promptCacheExpiresAt !== null) {
    if (usage.usedTokens < MIN_CACHE_EXPIRY_CONTEXT_TOKENS) return null;
    // A request served fully from cache creates no cache entry and reports no
    // TTL, but it still refreshes the cache. Treat it as unknown and skip.
    const expiresAt = usage.promptCacheExpiresAt;
    const endMs = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
    if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
    return {
      runId: latestRun.id,
      startMs: endMs - CACHE_EXPIRY_LEAD_MS,
      endMs,
      reason: "beforeCacheExpires",
    };
  }

  if (!exceedsIdleThreshold(usage, options)) return null;
  const sessionIdleTimeoutMs =
    options?.sessionIdleTimeoutMs ?? defaultSessionIdleTimeoutMs(providerThread.driver);
  if (!Number.isFinite(sessionIdleTimeoutMs) || sessionIdleTimeoutMs <= 0) return null;
  const leadMs = Math.min(IDLE_THRESHOLD_PROCESS_LEAD_MS, Math.floor(sessionIdleTimeoutMs / 4));
  const waitMs = Math.min(
    IDLE_THRESHOLD_DEFAULT_WAIT_MS,
    Math.max(1, sessionIdleTimeoutMs - leadMs),
  );
  const completedMs = DateTime.toEpochMillis(latestRun.completedAt);
  const startMs = completedMs + waitMs;
  const endMs = completedMs + sessionIdleTimeoutMs;
  if (nowMs >= endMs) return null;
  return {
    runId: latestRun.id,
    startMs,
    endMs,
    reason: "idleThreshold",
  };
}
