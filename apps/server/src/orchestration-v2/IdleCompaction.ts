import type { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  PROVIDER_FAILURE_CONTEXT_WINDOW_FULL,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  COMPACTION_SUGGESTION_MIN_TOKENS,
  resumeCompactionAvailableAtMs,
} from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  runRanAfter,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { isActiveRun } from "./CommandPolicy.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";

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

function latestTokenUsage(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
) {
  return providerTurns
    .filter((turn) => turn.providerThreadId === providerThreadId && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
}

/**
 * A request served fully from cache creates no cache entry and reports no TTL, but it still
 * refreshes the cache. That expiry is unknown, so it is null.
 */
function promptCacheEndMs(usage: ReturnType<typeof latestTokenUsage>): number | null {
  const endMs = Date.parse(usage?.promptCacheExpiresAt ?? "");
  return Number.isFinite(endMs) ? endMs : null;
}

export function isPromptCacheWarm(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
  nowMs: number,
): boolean {
  const endMs = promptCacheEndMs(latestTokenUsage(providerTurns, providerThreadId));
  return endMs !== null && nowMs < endMs;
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

/** A pending merge-back belongs to the user's next message, not to a `/compact`. */
const awaitsMergeBack = (
  thread: OrchestrationV2ThreadProjection["thread"],
  contextTransfers: OrchestrationV2ThreadProjection["contextTransfers"],
) =>
  contextTransfers.some(
    (transfer) =>
      transfer.type === "merge_back" &&
      transfer.targetThreadId === thread.id &&
      transfer.status === "pending",
  );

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
  // Delegated children report later as their own message, so they never count as native work.
  const pendingNativeBackgroundWork = derivePendingBackgroundWork({
    latestRun,
    runs,
    providerThreads,
    turnItems: turnItems.filter((item) => item.type !== "subagent" || item.origin !== "app_owned"),
    activeProviderThreadId: thread.activeProviderThreadId,
  });
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    awaitsMergeBack(thread, contextTransfers) ||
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
  const usage = latestTokenUsage(providerTurns, providerThread.id);
  if ((usage?.usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
  const endMs = promptCacheEndMs(usage);
  if (endMs === null || nowMs >= endMs) return null;
  return {
    runId: latestRun.id,
    startMs: endMs - LEAD_MS,
    endMs,
    hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
  };
}

/**
 * Whether the thread's session refuses every prompt until it compacts: its latest run failed on a
 * full context window. A run that started since reports its own outcome.
 */
export function needsContextFullCompaction({
  thread,
  runs,
  messages,
  providerThreads,
  turnItems,
  contextTransfers,
}: Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "providerThreads" | "turnItems" | "contextTransfers"
>): boolean {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  // Nobody sends these another message.
  if (isProviderNativeSubagentThread(thread) || thread.lineage.workflowStep === true) return false;
  if (awaitsMergeBack(thread, contextTransfers)) return false;
  const run = latestExecutedRun(runs);
  if (
    run?.status !== "failed" ||
    latestRootProviderFailure(run, turnItems)?.code !== PROVIDER_FAILURE_CONTEXT_WINDOW_FULL
  )
    return false;
  const message = messages.find((candidate) => candidate.id === run.userMessageId);
  // A compaction that itself overflows must not start another.
  if (message === undefined || isCompactionCommandMessage(message)) return false;
  // After a provider switch the /compact would reach another session.
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  return (
    providerThread !== undefined &&
    providerThread.id === run.providerThreadId &&
    providerThread.providerInstanceId === thread.providerInstanceId
  );
}

/**
 * Whether a client's "When you return" compaction came from a copy of the thread that is behind:
 * the thread is busy, or the run that ended last left a conversation that is small or still
 * cached, so an up-to-date client would have sent the message as is. Reads only that run, which a
 * dispatch always loads; a run without usage, such as a failed compaction, proves nothing.
 */
export function isStaleReturnCompaction(
  {
    thread,
    runs,
    attempts,
    providerTurns,
  }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts" | "providerTurns">,
  nowMs: number,
): boolean {
  if (runs.some((run) => run.status === "queued" || isActiveRun(run))) return true;
  const latestRun = runs
    .filter((run) => run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || runRanAfter(run, latest) ? run : latest),
      null,
    );
  // A rewound run's usage describes context the conversation dropped.
  if (latestRun === null || latestRun.status === "rolled_back") return false;
  const attemptIds = new Set(
    attempts.filter((attempt) => attempt.runId === latestRun.id).map((attempt) => attempt.id),
  );
  const usage = providerTurns
    .filter(
      (turn) =>
        turn.providerThreadId === thread.activeProviderThreadId &&
        turn.runAttemptId !== null &&
        attemptIds.has(turn.runAttemptId),
    )
    .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
    .reduce<(typeof providerTurns)[number]["tokenUsage"]>(
      (latest, candidate) =>
        latest === undefined || Date.parse(candidate.updatedAt) >= Date.parse(latest.updatedAt)
          ? candidate
          : latest,
      undefined,
    );
  if (usage === undefined) return false;
  if (usage.usedTokens < MIN_CONTEXT_TOKENS) return true;
  const availableAt = resumeCompactionAvailableAtMs({ provider: "claudeAgent", ...usage });
  return availableAt !== null && nowMs < availableAt;
}
