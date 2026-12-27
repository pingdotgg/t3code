import {
  isCompactionCommandMessage,
  isListedThreadLineage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  CLAUDE_RESUME_COMPACTION_FALLBACK_MS,
  COMPACTION_SUGGESTION_MIN_TOKENS,
} from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { keptProviderTurns } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";

import { latestStartedRun, runOutcome } from "./RestartBackgroundNote.ts";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
const CLAUDE_SESSION_CRON_TASK_PREFIX = "claude-session-cron:";

// ScheduleWakeup and session crons live only in the Claude process without
// blocking process replacement. An owed subagent wake is a background_task too; owed command
// and monitor wakes keep their kind, so IdleCompactionService asks the live session.
function blocksIdleCompaction(
  task: Pick<OrchestrationV2PendingBackgroundTask, "taskId" | "kind">,
): boolean {
  return (
    task.kind === "background_task" ||
    (task.kind === "command" && task.taskId.startsWith(CLAUDE_SESSION_CRON_TASK_PREFIX))
  );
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

function latestUsage(
  turns: IdleCompactionRecords["providerTurns"],
  providerThreadId: OrchestrationV2ProviderThread["id"],
) {
  let latest: (typeof turns)[number]["tokenUsage"];
  for (const { providerThreadId: id, tokenUsage } of turns) {
    if (id !== providerThreadId || tokenUsage === undefined) continue;
    if (latest === undefined || Date.parse(tokenUsage.updatedAt) > Date.parse(latest.updatedAt)) {
      latest = tokenUsage;
    }
  }
  return latest;
}

function pendingNativeWork(
  {
    runs,
    providerThreads,
    turnItems,
  }: Pick<IdleCompactionRecords, "runs" | "providerThreads" | "turnItems">,
  latestRun: IdleCompactionRecords["runs"][number] | undefined,
  activeProviderThreadId: OrchestrationV2ProviderThread["id"] | null,
) {
  // Delegated children report later as their own message.
  return derivePendingBackgroundWork({
    latestRun,
    runs,
    providerThreads,
    turnItems: turnItems.filter((item) => item.type !== "subagent" || item.origin !== "app_owned"),
    activeProviderThreadId,
  });
}

function cacheExpired(usage: OrchestrationV2ProviderTurnTokenUsage, nowMs: number) {
  const expiresAt = Date.parse(usage.promptCacheExpiresAt ?? "");
  if (Number.isFinite(expiresAt)) return nowMs >= expiresAt;
  return (
    nowMs >=
    Date.parse(usage.updatedAt) + (usage.promptCacheTtlMs ?? CLAUDE_RESUME_COMPACTION_FALLBACK_MS)
  );
}

export function canCompactOnReturn(
  projection: OrchestrationV2ThreadProjection,
  conversation: OrchestrationV2ProviderThread | undefined,
  nowMs: number,
  forkUsage?: OrchestrationV2ProviderTurnTokenUsage,
): boolean {
  if (conversation === undefined) {
    return (
      forkUsage !== undefined &&
      forkUsage.usedTokens >= MIN_CONTEXT_TOKENS &&
      cacheExpired(forkUsage, nowMs)
    );
  }
  const latestRun = latestStartedRun(projection.runs, conversation.id);
  if (
    (latestRun?.status === "completed" &&
      projection.messages.some(
        (message) => message.id === latestRun.userMessageId && isCompactionCommandMessage(message),
      )) ||
    pendingNativeWork(projection, latestRun, conversation.id).some(blocksIdleCompaction)
  )
    return false;

  // Rewinding discards context, but the discarded request can still have refreshed the cache.
  const kept = keptProviderTurns(projection);
  const usage = latestUsage(kept, conversation.id);
  if (kept !== projection.providerTurns) {
    const latest = latestUsage(projection.providerTurns, conversation.id);
    if (latest !== undefined && !cacheExpired(latest, nowMs)) return false;
  }
  if (usage !== undefined)
    return usage.usedTokens >= MIN_CONTEXT_TOKENS && cacheExpired(usage, nowMs);
  return (
    (conversation.contextUsage?.usedTokens ?? 0) >= MIN_CONTEXT_TOKENS &&
    nowMs >= DateTime.toEpochMillis(conversation.updatedAt) + CLAUDE_RESUME_COMPACTION_FALLBACK_MS
  );
}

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
  readonly hasNativeBackgroundWork: boolean;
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
  // A completed run that lost awaited background work waits for its restart-continuation note.
  if (latestRun === null || runOutcome(latestRun) !== "completed" || latestRun.completedAt === null)
    return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  const pendingNativeBackgroundWork = pendingNativeWork(
    { runs, providerThreads, turnItems },
    latestRun,
    thread.activeProviderThreadId,
  );
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    pendingNativeBackgroundWork.some(blocksIdleCompaction)
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this Claude session.
  if (
    providerThread?.driver !== "claudeAgent" ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    // The prompt cache is per model, so compacting on a newly selected model reads cold.
    latestRun.modelSelection.model !== thread.modelSelection.model
  )
    return null;
  const usage = latestUsage(providerTurns, providerThread.id);
  if ((usage?.usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
  // A request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache. Treat it as unknown and skip.
  const expiresAt = usage?.promptCacheExpiresAt;
  const endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return {
    runId: latestRun.id,
    startMs: endMs - LEAD_MS,
    endMs,
    hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
  };
}
