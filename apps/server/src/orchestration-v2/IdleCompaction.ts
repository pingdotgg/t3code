import { isListedThreadLineage, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
// Default prompt cache window for eligible drivers that do not report cache expiry directly.
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

const IDLE_COMPACTION_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "opencode",
  "antigravity",
]);

export function isIdleCompactionDriver(driver: string): boolean {
  return IDLE_COMPACTION_DRIVERS.has(driver);
}

/** Antigravity sessions may not advertise `/compact`; skip unless advertised to avoid failed turns. */
export function requiresAdvertisedCompactCommand(driver: string): boolean {
  return driver === "antigravity";
}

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

/**
 * When an idle thread should compact, or null when it should not. The window
 * ends when the prompt cache of the last request expires (reported by Claude as
 * 1h on subscriptions or 5m on API keys, or defaulted to 5m for other eligible
 * compaction-capable drivers); compacting after that pays a full uncached read.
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
  options?: { readonly compactCommandAdvertised?: boolean },
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
} | null {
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
  // The thread's current selection receives the /compact, so it must still be this session.
  if (
    providerThread === undefined ||
    !isIdleCompactionDriver(providerThread.driver) ||
    (requiresAdvertisedCompactCommand(providerThread.driver) &&
      options?.compactCommandAdvertised !== true) ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  )
    return null;
  const latestCompletedCompaction = turnItems
    .filter(
      (item): item is Extract<(typeof turnItems)[number], { readonly type: "compaction" }> =>
        item.type === "compaction" &&
        item.status === "completed" &&
        (item.providerThreadId === null || item.providerThreadId === providerThread.id),
    )
    .reduce<Extract<(typeof turnItems)[number], { readonly type: "compaction" }> | undefined>(
      (latest, item) => {
        if (latest === undefined) return item;
        const itemAt = DateTime.toEpochMillis(item.completedAt ?? item.updatedAt);
        const latestAt = DateTime.toEpochMillis(latest.completedAt ?? latest.updatedAt);
        return itemAt >= latestAt ? item : latest;
      },
      undefined,
    );
  const compactedAtMs =
    latestCompletedCompaction === undefined
      ? Number.NEGATIVE_INFINITY
      : DateTime.toEpochMillis(
          latestCompletedCompaction.completedAt ?? latestCompletedCompaction.updatedAt,
        );
  const latestUsageTurn = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .toSorted(
      (left, right) =>
        Date.parse(right.tokenUsage!.updatedAt) - Date.parse(left.tokenUsage!.updatedAt),
    )[0];
  const latestTurnUsage = latestUsageTurn?.tokenUsage;
  const latestTurnUsageMs =
    latestTurnUsage === undefined ? Number.NaN : Date.parse(latestTurnUsage.updatedAt);
  // Pre-compaction usage describes the context compaction discarded; require usage at or after
  // the latest completed compaction item (matching client contextWindow derivation).
  const activeTurnUsage =
    latestTurnUsage !== undefined &&
    Number.isFinite(latestTurnUsageMs) &&
    latestTurnUsageMs >= compactedAtMs
      ? latestTurnUsage
      : undefined;
  const providerContextUsageMs =
    latestTurnUsage !== undefined || providerThread.contextUsage == null
      ? Number.NaN
      : DateTime.toEpochMillis(providerThread.updatedAt);
  const activeProviderContextUsage =
    latestTurnUsage === undefined &&
    providerThread.contextUsage != null &&
    Number.isFinite(providerContextUsageMs) &&
    providerContextUsageMs >= compactedAtMs
      ? providerThread.contextUsage
      : undefined;
  const usedTokens =
    activeTurnUsage?.usedTokens ??
    activeProviderContextUsage?.usedTokens ??
    latestCompletedCompaction?.afterTokenCount ??
    0;
  if (usedTokens < MIN_CONTEXT_TOKENS) return null;
  // A Claude request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache. Treat it as unknown and skip. Other
  // eligible drivers do not report cache expiry, so use the default cache window.
  const expiresAt = activeTurnUsage?.promptCacheExpiresAt;
  const parsedExpiresAt = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  const endMs = Number.isFinite(parsedExpiresAt)
    ? parsedExpiresAt
    : providerThread.driver === "claudeAgent"
      ? Number.NaN
      : DateTime.toEpochMillis(latestRun.completedAt) + DEFAULT_CACHE_TTL_MS;
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return { runId: latestRun.id, startMs: endMs - LEAD_MS, endMs };
}
