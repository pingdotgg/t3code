import {
  isListedThreadLineage,
  smartCleanupRevision,
  type OrchestrationV2ThreadShell,
  type PullRequestSummary,
  type SmartCleanupProtection,
  type SmartCleanupPullRequest,
  type SmartCleanupReason,
  type SmartCleanupRow,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { truncate } from "@t3tools/shared/String";
import * as DateTime from "effect/DateTime";

import {
  isSnoozed,
  threadHasQueuedTurnStart,
} from "../orchestration-v2/ThreadSettlementService.ts";
import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

/** What one read of a pull request says about it, from the synced snapshot or a fresh read. */
type PullRequestFacts = Pick<
  PullRequestSummary,
  "state" | "mergedAt" | "closedAt" | "checksState" | "reviewDecision" | "mergeability" | "isDraft"
>;

export interface AssessThreadInput {
  readonly thread: OrchestrationV2ThreadShell;
  readonly nowMs: number;
  /** A queued run waits in the thread. The shell hides a held one, so the caller reads it. */
  readonly queuedRun: boolean;
  /**
   * Reads made for this assessment, by `threadPullRequestKeyOf`. Null is a read that failed, which
   * never falls back to the synced snapshot.
   */
  readonly freshPullRequests?: ReadonlyMap<string, PullRequestSummary | null>;
}

const ERROR_CHARACTERS = 400;

const LIVE_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const endedAtOf = (facts: PullRequestFacts) =>
  (facts.state === "merged" ? facts.mergedAt : facts.closedAt) ?? null;

const parseMs = (value: string | null) => {
  const ms = Date.parse(value ?? "");
  return Number.isNaN(ms) ? null : ms;
};

function protectionsOf(thread: OrchestrationV2ThreadShell): ReadonlyArray<SmartCleanupProtection> {
  return [
    ...(thread.pinnedAt != null ? (["pinned"] as const) : []),
    ...(thread.autoSettleDisabledAt != null ? (["never_auto_settle"] as const) : []),
    // Only un-settling a thread by hand leaves this override; a new message clears it.
    ...(thread.settledOverride === "active" ? (["reactivated"] as const) : []),
  ];
}

/**
 * Decides one thread from recorded facts only. Blockers come first, then the user's own choices,
 * then proof: a thread is Ready only when every linked pull request merged after the user's last
 * message. Age, silence, and a finished run never decide a row.
 */
export function assessThread(input: AssessThreadInput): SmartCleanupRow {
  const { thread, nowMs } = input;
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  // A delegated thread has no message its user wrote, so the agent's message is its request.
  const requestAt = thread.latestUserAuthoredMessageAt ?? thread.latestUserMessageAt ?? null;
  const protections = protectionsOf(thread);

  const links = visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) => {
    const fresh = input.freshPullRequests?.get(threadPullRequestKeyOf(link));
    const facts: PullRequestFacts | null = fresh === undefined ? link.snapshot : fresh;
    // A link added after its pull request merged records finished work, as in auto-settlement.
    // Only a merge is final: one added after a close can reopen, so it keeps counting.
    const mergeMs = facts?.state === "merged" ? parseMs(endedAtOf(facts)) : null;
    const linkedAtMs = parseMs(link.linkedAt);
    if (mergeMs !== null && linkedAtMs !== null && mergeMs < linkedAtMs) return [];
    const view: SmartCleanupPullRequest = {
      url: link.url,
      repository: link.repository,
      number: link.number,
      state: facts?.state ?? null,
      endedAt: facts === null ? null : endedAtOf(facts),
      observedAt:
        facts === null ? null : fresh === undefined ? (link.snapshot?.syncedAt ?? null) : nowIso,
    };
    return [{ facts, view }];
  });

  const decide = (): {
    readonly reason: SmartCleanupReason;
    readonly at?: DateTime.Utc | null | undefined;
  } => {
    if (thread.handoff?.state === "departed") return { reason: "moved" };
    const request = thread.pendingRuntimeRequest;
    if (request !== null) {
      // A snooze that outlasts a question means the user chose to answer it later.
      if (isSnoozed(thread, nowMs)) return { reason: "snoozed", at: thread.snoozedUntil };
      return {
        reason: request.kind === "user_input" ? "question" : "approval",
        at: request.createdAt,
      };
    }
    if ((thread.pendingGuestMessageCount ?? 0) > 0) return { reason: "guest_message" };
    if (
      input.queuedRun ||
      thread.activityRunStatus != null ||
      LIVE_STATUSES.has(thread.status) ||
      threadHasQueuedTurnStart(thread, nowMs)
    ) {
      return { reason: "running", at: thread.activityRunStartedAt ?? thread.latestRunStartedAt };
    }
    if (thread.hasActionableProposedPlan) return { reason: "proposed_plan" };
    const tasks = thread.pendingBackgroundTasks ?? [];
    if (tasks.some(isPullRequestWatchTask)) return { reason: "pull_request_watch" };
    if (backgroundWorkHoldsCompletion(tasks)) return { reason: "background_work" };
    if (thread.limitRecovery?.autoResume === true) {
      return {
        reason: "usage_limit_reset",
        at: DateTime.makeUnsafe(thread.limitRecovery.resetAt),
      };
    }
    if (thread.status === "failed") {
      return thread.lastErrorClass === "usage_limit"
        ? {
            reason: "usage_limit",
            at:
              thread.usageLimitResetAt == null
                ? null
                : DateTime.makeUnsafe(thread.usageLimitResetAt),
          }
        : { reason: "failed", at: thread.latestRunCompletedAt };
    }
    if (isSnoozed(thread, nowMs)) return { reason: "snoozed", at: thread.snoozedUntil };
    // A subagent, side chat or workflow step is settled through its parent, never on its own,
    // so it is never Ready however its own work ended.
    if (!isListedThreadLineage(thread.lineage)) return { reason: "follows_parent" };

    const open = links.flatMap((link) => (link.facts?.state === "open" ? [link.facts] : []));
    if (open.length > 0) {
      // Any open pull request that needs the user outranks one that only waits.
      if (open.some((facts) => facts.checksState === "failing")) {
        return { reason: "checks_failing" };
      }
      if (open.some((facts) => facts.reviewDecision === "changes-requested")) {
        return { reason: "changes_requested" };
      }
      if (open.some((facts) => facts.mergeability === "conflicting")) {
        return { reason: "conflicts" };
      }
    }
    // Checked before a plain wait, so a closed change is not hidden behind an open one.
    const closed = links.find((link) => link.facts?.state === "closed");
    if (closed !== undefined) {
      const closedAtMs = parseMs(closed.view.endedAt);
      return {
        reason: "pull_request_closed",
        at: closedAtMs === null ? null : DateTime.makeUnsafe(closedAtMs),
      };
    }
    // After the known problems, so an unread change does not hide one that needs the user.
    if (links.some((link) => link.facts === null)) return { reason: "pull_request_unverified" };
    if (open.length > 0) {
      const approved = open.some(
        (facts) =>
          facts.reviewDecision === "approved" &&
          facts.checksState !== "pending" &&
          facts.isDraft !== true,
      );
      return { reason: approved ? "approved" : "pull_request_open" };
    }
    // Every link merged. A merge with no recorded time proves nothing about its order.
    const mergedAtMs = links.map((link) => parseMs(link.view.endedAt));
    if (mergedAtMs.length > 0 && mergedAtMs.every((ms) => ms !== null)) {
      // Every merge has to follow the last request: a later merge does not vouch for an earlier
      // one, and a message after a merge is a request no recorded result covers.
      if (Math.min(...mergedAtMs) >= DateTime.toEpochMillis(requestAt ?? thread.createdAt)) {
        return {
          reason: protections.length > 0 ? "protected" : "pull_request_merged",
          at: DateTime.makeUnsafe(Math.max(...mergedAtMs)),
        };
      }
    }
    if (thread.status === "interrupted" || thread.status === "cancelled") {
      return { reason: "stopped", at: thread.latestRunCompletedAt };
    }
    if (thread.latestRunId === null) return { reason: "not_started" };
    return { reason: "no_recorded_outcome", at: thread.latestRunCompletedAt };
  };

  const { reason, at } = decide();
  return {
    threadId: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    parentThreadId: isListedThreadLineage(thread.lineage) ? null : thread.lineage.parentThreadId,
    revision: smartCleanupRevision(thread),
    reason,
    reasonAt: at ?? null,
    ...(reason === "failed" && thread.lastError != null
      ? { errorMessage: truncate(thread.lastError, ERROR_CHARACTERS) }
      : {}),
    protections,
    requestAt,
    resultAt: thread.latestRunCompletedAt ?? null,
    pullRequests: links.map((link) => link.view),
  };
}
