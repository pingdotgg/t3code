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

/** What one read of a pull request says about it, from the synced snapshot or its host. */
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

/**
 * What a decision reads from one observation of a pull request. A sync stores some facts in
 * another form than the host gives them (a missing draft flag, a brief unknown mergeability), so
 * two observations are compared by this and not field by field.
 */
const standingOf = (facts: PullRequestFacts) =>
  [
    facts.state,
    facts.checksState === "failing",
    facts.checksState === "pending",
    facts.reviewDecision === "changes-requested",
    facts.reviewDecision === "approved",
    facts.mergeability === "conflicting" || facts.rebaseRequired === true,
    facts.isDraft === true,
  ].join();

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
    const snapshot = link.snapshot;
    // A recorded merge is final: a host answer from before it does not replace it.
    const fresh =
      snapshot?.state === "merged"
        ? undefined
        : input.freshPullRequests?.get(threadPullRequestKeyOf(link));
    const observed: PullRequestFacts | null = fresh === undefined ? snapshot : fresh;
    // Only a merge is final. Any other host answer can change back before a sync records it,
    // and no client is told when it does. So one with no synced snapshot that agrees decides
    // nothing: the row shows it, and the link counts as unsynced until the two agree.
    const unsynced =
      fresh != null &&
      fresh.state !== "merged" &&
      (snapshot === null || standingOf(fresh) !== standingOf(snapshot));
    const facts = unsynced ? null : observed;
    // A link added after its pull request merged records finished work, as in auto-settlement.
    // Only a merge is final: one added after a close can reopen, so it keeps counting.
    const mergeMs = facts?.state === "merged" ? parseMs(endedAtOf(facts)) : null;
    const linkedAtMs = parseMs(link.linkedAt);
    if (mergeMs !== null && linkedAtMs !== null && mergeMs < linkedAtMs) return [];
    const watched = link.watch !== undefined;
    const view: SmartCleanupPullRequest = {
      url: link.url,
      repository: link.repository,
      number: link.number,
      state: observed?.state ?? null,
      endedAt: observed === null ? null : endedAtOf(observed),
      observedAt:
        observed === null
          ? null
          : fresh == null
            ? (snapshot?.syncedAt ?? null)
            : // A slow inspect must not make an earlier host read look newer.
              fresh.observedAt === undefined
              ? nowIso
              : DateTime.formatIso(DateTime.makeUnsafe(fresh.observedAt)),
    };
    return [{ facts, view, watched, unsynced }];
  });

  const decide = (): {
    readonly reason: SmartCleanupReason;
    readonly at?: DateTime.Utc | null | undefined;
    /** The pull request the reason is about. */
    readonly link?: (typeof links)[number] | undefined;
  } => {
    if (thread.handoff?.state === "departed") return { reason: "moved" };
    const rewound = thread.status === "rolled_back";
    // A reason about the thread's pull requests as a set names the one, when there is only one.
    const sole = (among: typeof links) => (among.length === 1 ? among[0] : undefined);
    // The snooze rule reads the shell, which can show a cancelled follow-up in front of the
    // failed run. Given the failure itself, one that came after the snooze still wakes the thread.
    const failedRunAt = input.openWork?.failedRunAt ?? null;
    // The shell still lists a link card whose run the user rewound. It asks nothing now, so the
    // runtime request it stands in front of, if any, is the pending one.
    const linkCard = input.openWork?.linkRequest ?? null;
    const request =
      linkCard?.rewound === true && thread.pendingRuntimeRequest?.id === linkCard.id
        ? (input.openWork?.runtimeRequest ?? null)
        : thread.pendingRuntimeRequest;
    const snoozed = isSnoozed(
      {
        ...thread,
        pendingRuntimeRequest: request,
        ...(failedRunAt === null ? {} : { status: "failed", latestRunCompletedAt: failedRunAt }),
      },
      nowMs,
    );
    // A snooze that outlasts a question means the user chose to answer it later. A run blocked
    // on that question only waits. One that asked without a wait is still at work: an async
    // question, or a link card, which the shell lists as blocking.
    const snoozedRequest = request !== null && snoozed;
    const runWaitsOnSnooze =
      snoozedRequest && request.blocking !== false && request.id !== linkCard?.id;
    if (request !== null && !snoozedRequest) {
      return {
        reason: request.kind === "user_input" ? "question" : "approval",
        at: request.createdAt,
      };
    }
    // A move or feedback card outlives its run, and no pending request records it.
    if (input.openWork?.waitingCard === true && !snoozed) {
      return { reason: "approval" };
    }
    if ((thread.pendingGuestMessageCount ?? 0) > 0) return { reason: "guest_message" };
    // A failed run holds the queue behind it, so a queued message with no run at work waits on
    // the failure, not on the agent.
    const queueBlocked =
      (thread.status === "failed" || failedRunAt !== null) && input.openWork?.liveRun !== true;
    if (
      !runWaitsOnSnooze &&
      (input.openWork?.liveRun === true ||
        thread.activityRunStatus != null ||
        LIVE_STATUSES.has(thread.status) ||
        // A new message is given time to start its run. One with a run recorded for it, queued
        // or held, is past that: an edit moves its time and starts nothing.
        (input.openWork?.heldRun !== true &&
          input.openWork?.queuedRun !== true &&
          threadHasQueuedTurnStart(thread, nowMs)))
    ) {
      return { reason: "running", at: thread.activityRunStartedAt ?? thread.latestRunStartedAt };
    }
    // A queued message with no run at work. What it waits for is not recorded (a limit of the
    // provider it was queued for can hold it), so the row does not say the agent is at work.
    if ((input.openWork?.queuedRun === true || thread.status === "queued") && !queueBlocked) {
      return { reason: "queued" };
    }
    // An accepted move waits for the turn to end, so the blockers above come first. A failed
    // move leaves the thread here.
    if (thread.handoff?.state === "pending" || thread.handoff?.state === "departing") {
      return { reason: "moving" };
    }
    if (thread.hasActionableProposedPlan) return { reason: "proposed_plan" };
    const tasks = thread.pendingBackgroundTasks ?? [];
    if (tasks.some(isPullRequestWatchTask)) {
      return { reason: "pull_request_watch", link: sole(links.filter((link) => link.watched)) };
    }
    // A monitor outlives the run that answered its last line. The shell loses that run behind
    // a follow-up cancelled before it started.
    const wakeRun =
      thread.latestRunBackgroundWake === true || input.openWork?.backgroundWakeRun === true;
    if (
      backgroundWorkHoldsCompletion(tasks) ||
      monitorHoldsWakeCompletion({
        latestRunBackgroundWake: wakeRun,
        pendingBackgroundTasks: tasks,
      })
    ) {
      return { reason: "background_work" };
    }
    // A recovery record holds only for the failed run it was made for, and the resume runs only
    // while the thread still uses that run's provider.
    const recovery = thread.limitRecovery;
    const failedProvider = input.openWork?.failedRunProvider ?? null;
    if (
      recovery?.autoResume === true &&
      recovery.runId === thread.latestRunId &&
      recovery.resetAt === thread.usageLimitResetAt &&
      (failedProvider === null || failedProvider === thread.providerInstanceId)
    ) {
      // The recovery worker waits for a stored snooze time that is later than the reset, also
      // when the failure woke the thread.
      const resetMs = parseMs(recovery.resetAt);
      const untilMs =
        thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
      if (untilMs !== null && resetMs !== null && untilMs > nowMs && untilMs > resetMs) {
        return { reason: "snoozed", at: thread.snoozedUntil };
      }
      return { reason: "usage_limit_reset", at: parseUtc(recovery.resetAt) };
    }
    // Before a failure: a snooze set after it holds, and one set before it does not.
    if (snoozed) return { reason: "snoozed", at: thread.snoozedUntil };
    if (thread.status === "failed") {
      return thread.lastErrorClass === "usage_limit"
        ? { reason: "usage_limit", at: parseUtc(thread.usageLimitResetAt) }
        : { reason: "failed", at: thread.latestRunCompletedAt };
    }
    if (failedRunAt !== null) return { reason: "failed", at: failedRunAt };
    // A held message starts only when the user sends it.
    if (input.openWork?.heldRun === true) return { reason: "queue_held" };
    // A subagent (local, or delegated from a linked machine), side chat or workflow step is part
    // of other work. Its own merge does not prove that work done, so it is never Ready.
    if (!isListedThreadLineage(thread.lineage) || isDelegatedAppThread(thread)) {
      // "Follows its parent" tells the work it belongs to that this thread is idle. After a
      // rewind the shell hides work an earlier run left running, so that is not known.
      return rewound
        ? { reason: "no_recorded_outcome", at: thread.latestRunCompletedAt }
        : { reason: "follows_parent" };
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
    if (unread !== undefined) {
      return {
        reason: unread.unsynced ? "pull_request_unsynced" : "pull_request_unverified",
        link: unread,
      };
    }
    if (open.length > 0) {
      const approved = open.find(
        (link) =>
          link.facts?.reviewDecision === "approved" &&
          link.facts.checksState !== "pending" &&
          link.facts.isDraft !== true,
      );
      if (approved !== undefined) return { reason: "approved", link: approved };
      // Review and checks do not take a draft out of draft.
      const draft = open.find((link) => link.facts?.isDraft === true);
      return draft === undefined
        ? { reason: "pull_request_open", link: open[0] }
        : { reason: "pull_request_draft", link: draft };
    }
    // Every link merged. A merge with no recorded time proves nothing about its order. Nor does
    // any merge after a rewind: the shell then reports no background work, so a subagent an
    // earlier run left running is unknown here.
    const mergedAtMs = links.map((link) => parseMs(link.view.endedAt));
    if (!rewound && mergedAtMs.length > 0 && mergedAtMs.every((ms) => ms !== null)) {
      // Every merge has to follow the last request: a later merge does not vouch for an earlier
      // one, and a message after a merge is a request no recorded result covers.
      if (Math.min(...mergedAtMs) >= DateTime.toEpochMillis(requestAt ?? thread.createdAt)) {
        return {
          reason: protections.length > 0 ? "protected" : "pull_request_merged",
          at: DateTime.makeUnsafe(Math.max(...mergedAtMs)),
          link: sole(links),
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
    ...(link === undefined ? {} : { reasonPullRequestUrl: link.view.url }),
    // Whatever the reason: a snooze can hold back a question, a failure or a resume.
    ...(thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs
      ? { snoozeEndsAt: thread.snoozedUntil }
      : {}),
  };
}
