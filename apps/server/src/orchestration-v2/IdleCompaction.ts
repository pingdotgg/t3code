import { isListedThreadLineage, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import {
  COMPACTION_ACCOUNT_SWITCH_MIN_TOKENS,
  COMPACTION_SUGGESTION_MIN_TOKENS,
  defaultPromptCacheTtlMs,
} from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
// When a thread is waiting for background work or a delegated child, compact
// 5 minutes before the prompt cache expires to keep the context warm/small.
const KEEP_ALIVE_LEAD_MS = 5 * 60_000;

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
 * When an idle Claude thread should compact, or null when it should not. The
 * window ends when the prompt cache of Claude's last request expires (1h on
 * subscriptions, 5m on API keys); compacting after that pays a full uncached
 * read.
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
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
  readonly keepAlive: boolean;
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
    )
  )
    return null;
  const hasPendingBackground =
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0;
  const hasRunningDelegate = turnItems.some(
    (item) =>
      item.type === "subagent" &&
      item.origin === "app_owned" &&
      (item.status === "pending" || item.status === "running" || item.status === "waiting"),
  );
  const keepAlive = hasPendingBackground || hasRunningDelegate;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  if (
    providerThread === undefined ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    // The prompt cache is per model, so compacting on a newly selected model reads cold.
    latestRun.modelSelection.model !== thread.modelSelection.model
  )
    return null;
  // Normal idle compaction only runs on Claude; keep-alive compaction runs on any
  // provider with a known prompt cache TTL.
  const defaultTtlMs = defaultPromptCacheTtlMs(providerThread.driver);
  if (!keepAlive && providerThread.driver !== "claudeAgent") return null;
  if (keepAlive && defaultTtlMs === undefined) return null;
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const minContextTokens = keepAlive ? COMPACTION_ACCOUNT_SWITCH_MIN_TOKENS : MIN_CONTEXT_TOKENS;
  if ((usages[0]?.usedTokens ?? 0) < minContextTokens) return null;
  // A request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache. For normal Claude idle compaction,
  // treat it as unknown and skip. For keep-alive compaction on other providers,
  // fall back to the provider's default prompt cache TTL from updatedAt.
  const latestUsage = usages[0];
  const expiresAt = latestUsage?.promptCacheExpiresAt;
  let endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (
    !Number.isFinite(endMs) &&
    keepAlive &&
    latestUsage !== undefined &&
    defaultTtlMs !== undefined
  ) {
    const updatedAtMs = Date.parse(latestUsage.updatedAt);
    if (Number.isFinite(updatedAtMs)) {
      endMs = updatedAtMs + defaultTtlMs;
    }
  }
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  const leadMs = keepAlive ? KEEP_ALIVE_LEAD_MS : LEAD_MS;
  return { runId: latestRun.id, startMs: endMs - leadMs, endMs, keepAlive };
}
