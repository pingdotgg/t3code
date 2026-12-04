import {
  isDelegatedAppThread,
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
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { truncate } from "@t3tools/shared/String";
import * as DateTime from "effect/DateTime";

import {
  isSnoozed,
  threadHasQueuedTurnStart,
} from "../orchestration-v2/ThreadSettlementService.ts";
import type { ProjectionOpenWorkFacts } from "../orchestration-v2/ProjectionStore.ts";
import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

/** What one read of a pull request says about it, from the synced snapshot or a fresh read. */
type PullRequestFacts = Pick<
  PullRequestSummary,
  | "state"
  | "mergedAt"
  | "closedAt"
  | "checksState"
  | "reviewDecision"
  | "mergeability"
  | "rebaseRequired"
  | "isDraft"
>;

export interface AssessThreadInput {
  readonly thread: OrchestrationV2ThreadShell;
  readonly nowMs: number;
  /**
   * What the shell hides (a held message, an idle compaction, a card that waits) and the last
   * request for work.
   */
  readonly openWork: ProjectionOpenWorkFacts | undefined;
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

const parseMs = (value: string | null | undefined) => {
  const ms = Date.parse(value ?? "");
  return Number.isNaN(ms) ? null : ms;
};

/** Stored timestamps are plain strings; one that does not parse must not fail the report. */
const parseUtc = (value: string | null | undefined) => {
  const ms = parseMs(value);
  return ms === null ? null : DateTime.makeUnsafe(ms);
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
  // The last message that asked for work, as settlement counts them: the user's own or one an
  // agent sent. A thread no one wrote to (a scheduled task) falls back to its last message.
  const requestAt = input.openWork?.request?.at ?? thread.latestUserMessageAt ?? null;
  const protections = protectionsOf(thread);

  const links = visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) => {
    // A recorded merge is final: a host answer from before it does not replace it.
    const fresh =
      link.snapshot?.state === "merged"
        ? undefined
        : input.freshPullRequests?.get(threadPullRequestKeyOf(link));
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
        facts === null
          ? null
          : fresh == null
            ? (link.snapshot?.syncedAt ?? null)
            : // A slow inspect must not make an earlier host read look newer.
              fresh.observedAt === undefined
              ? nowIso
              : DateTime.formatIso(DateTime.makeUnsafe(fresh.observedAt)),
    };
    return [{ facts, view }];
  });

  const decide = (): {
    readonly reason: SmartCleanupReason;
    readonly at?: DateTime.Utc | null | undefined;
    /** The pull request the reason is about, when a thread links more than one. */
    readonly link?: (typeof links)[number] | undefined;
  } => {
    if (thread.handoff?.state === "departed") return { reason: "moved" };
    const request = thread.pendingRuntimeRequest;
    // A snooze that outlasts a question means the user chose to answer it later. A run blocked
    // on that question only waits; one that asked without blocking is still at work.
    const snoozedRequest = request !== null && isSnoozed(thread, nowMs);
    const runWaitsOnSnooze = snoozedRequest && request.blocking !== false;
    if (request !== null && !snoozedRequest) {
      return {
        reason: request.kind === "user_input" ? "question" : "approval",
        at: request.createdAt,
      };
    }
    // A move, feedback or link card outlives its run, and no pending request records it.
    if (input.openWork?.waitingCard === true && !isSnoozed(thread, nowMs)) {
      return { reason: "approval" };
    }
    if ((thread.pendingGuestMessageCount ?? 0) > 0) return { reason: "guest_message" };
    if (
      input.openWork?.queuedRun === true ||
      (!runWaitsOnSnooze &&
        (input.openWork?.liveRun === true ||
          thread.activityRunStatus != null ||
          LIVE_STATUSES.has(thread.status) ||
          // A new message is given time to start its run. A held one starts no run.
          (input.openWork?.heldRun !== true && threadHasQueuedTurnStart(thread, nowMs))))
    ) {
      return { reason: "running", at: thread.activityRunStartedAt ?? thread.latestRunStartedAt };
    }
    // An accepted move waits for the turn to end, so the blockers above come first. A failed
    // move leaves the thread here.
    if (thread.handoff?.state === "pending" || thread.handoff?.state === "departing") {
      return { reason: "moving" };
    }
    if (thread.hasActionableProposedPlan) return { reason: "proposed_plan" };
    const tasks = thread.pendingBackgroundTasks ?? [];
    if (tasks.some(isPullRequestWatchTask)) return { reason: "pull_request_watch" };
    // A monitor outlives the run that answered its last line.
    if (backgroundWorkHoldsCompletion(tasks) || monitorHoldsWakeCompletion(thread)) {
      return { reason: "background_work" };
    }
    // A recovery record holds only for the failed run it was made for.
    const recovery = thread.limitRecovery;
    if (
      recovery?.autoResume === true &&
      recovery.runId === thread.latestRunId &&
      recovery.resetAt === thread.usageLimitResetAt
    ) {
      return { reason: "usage_limit_reset", at: parseUtc(recovery.resetAt) };
    }
    // Before a failure: `isSnoozed` is false when the failure came after the snooze.
    if (isSnoozed(thread, nowMs)) return { reason: "snoozed", at: thread.snoozedUntil };
    // The shell shows a cancelled follow-up, not the failed run before it.
    if (thread.status === "failed" || input.openWork?.failedRun === true) {
      return thread.status === "failed" && thread.lastErrorClass === "usage_limit"
        ? { reason: "usage_limit", at: parseUtc(thread.usageLimitResetAt) }
        : { reason: "failed", at: thread.latestRunCompletedAt };
    }
    // A held message starts only when the user sends it.
    if (input.openWork?.heldRun === true) return { reason: "queue_held" };
    // A subagent (local, or delegated from a linked machine), side chat or workflow step settles
    // with the work it belongs to, never on its own, so it is never Ready.
    if (!isListedThreadLineage(thread.lineage) || isDelegatedAppThread(thread)) {
      return { reason: "follows_parent" };
    }

    const open = links.filter((link) => link.facts?.state === "open");
    // Any open pull request that needs the user outranks one that only waits.
    const failing = open.find((link) => link.facts?.checksState === "failing");
    if (failing !== undefined) return { reason: "checks_failing", link: failing };
    const disputed = open.find((link) => link.facts?.reviewDecision === "changes-requested");
    if (disputed !== undefined) return { reason: "changes_requested", link: disputed };
    const conflicting = open.find(
      (link) => link.facts?.mergeability === "conflicting" || link.facts?.rebaseRequired === true,
    );
    if (conflicting !== undefined) return { reason: "conflicts", link: conflicting };
    // Checked before a plain wait, so a closed change is not hidden behind an open one.
    const closed = links.find((link) => link.facts?.state === "closed");
    if (closed !== undefined) {
      return { reason: "pull_request_closed", at: parseUtc(closed.view.endedAt), link: closed };
    }
    // After the known problems, so an unread change does not hide one that needs the user.
    const unread = links.find((link) => link.facts === null);
    if (unread !== undefined) return { reason: "pull_request_unverified", link: unread };
    if (open.length > 0) {
      const approved = open.find(
        (link) =>
          link.facts?.reviewDecision === "approved" &&
          link.facts.checksState !== "pending" &&
          link.facts.isDraft !== true,
      );
      return approved === undefined
        ? { reason: "pull_request_open", link: open[0] }
        : { reason: "approved", link: approved };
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

  const { reason, at, link } = decide();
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
    pullRequests: links.map((entry) => entry.view),
    ...(link === undefined || links.length < 2 ? {} : { reasonPullRequestUrl: link.view.url }),
  };
}
