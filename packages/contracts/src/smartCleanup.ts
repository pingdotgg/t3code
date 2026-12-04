import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import type { OrchestrationV2ThreadShell } from "./orchestrationV2.ts";
import { PullRequestState, type PullRequestSummary } from "./pullRequest.ts";
import type { ThreadPullRequestLink } from "./threadPullRequest.ts";

export const SmartCleanupOutcome = Schema.Literals(["ready", "needs_you", "waiting", "gap"]);
export type SmartCleanupOutcome = typeof SmartCleanupOutcome.Type;

/**
 * Why a thread got its outcome. Each reason has exactly one outcome, so a row carries the reason
 * and readers derive the outcome with `smartCleanupOutcome`.
 */
export const SMART_CLEANUP_REASON_OUTCOMES = {
  pull_request_merged: "ready",
  approval: "needs_you",
  question: "needs_you",
  guest_message: "needs_you",
  proposed_plan: "needs_you",
  failed: "needs_you",
  usage_limit: "needs_you",
  stopped: "needs_you",
  queue_held: "needs_you",
  pull_request_closed: "needs_you",
  checks_failing: "needs_you",
  changes_requested: "needs_you",
  conflicts: "needs_you",
  approved: "needs_you",
  // The work looks done, but the user pinned, reactivated, or exempted the thread.
  protected: "needs_you",
  running: "waiting",
  background_work: "waiting",
  pull_request_watch: "waiting",
  usage_limit_reset: "waiting",
  snoozed: "waiting",
  follows_parent: "waiting",
  // Set by clients: only one connected to both machines sees the task.
  delegated_work: "waiting",
  pull_request_open: "waiting",
  moving: "waiting",
  moved: "waiting",
  pull_request_unverified: "gap",
  no_recorded_outcome: "gap",
  not_started: "gap",
} as const satisfies Record<string, SmartCleanupOutcome>;

export const SmartCleanupReason = Schema.Literals(
  Object.keys(SMART_CLEANUP_REASON_OUTCOMES) as ReadonlyArray<
    keyof typeof SMART_CLEANUP_REASON_OUTCOMES
  >,
);
export type SmartCleanupReason = typeof SmartCleanupReason.Type;

export const smartCleanupOutcome = (reason: SmartCleanupReason): SmartCleanupOutcome =>
  SMART_CLEANUP_REASON_OUTCOMES[reason];

/** A choice the user made on the thread that keeps it out of Ready. */
export const SmartCleanupProtection = Schema.Literals([
  "pinned",
  "never_auto_settle",
  "reactivated",
]);
export type SmartCleanupProtection = typeof SmartCleanupProtection.Type;

export const SmartCleanupPullRequest = Schema.Struct({
  url: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  /** Null when no read of the pull request succeeded. */
  state: Schema.NullOr(PullRequestState),
  /** When it merged or closed. */
  endedAt: Schema.NullOr(IsoDateTime),
  /** When the server last read `state` from the host. */
  observedAt: Schema.NullOr(IsoDateTime),
});
export type SmartCleanupPullRequest = typeof SmartCleanupPullRequest.Type;

export const SmartCleanupRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  /** Set for subagents, side chats and workflow steps, which thread lists nest under a parent. */
  parentThreadId: Schema.NullOr(ThreadId),
  /** `smartCleanupRevision` of the thread when assessed. Another one on the live thread makes the row stale. */
  revision: Schema.String,
  reason: SmartCleanupReason,
  /** The time the reason refers to: a wake or reset time, or when the question or merge happened. */
  reasonAt: Schema.NullOr(Schema.DateTimeUtc),
  /** The last run's error, for `failed`. */
  errorMessage: Schema.optionalKey(Schema.String),
  protections: Schema.Array(SmartCleanupProtection),
  /** The last message the user wrote. */
  requestAt: Schema.NullOr(Schema.DateTimeUtc),
  /** When the last run ended. */
  resultAt: Schema.NullOr(Schema.DateTimeUtc),
  pullRequests: Schema.Array(SmartCleanupPullRequest),
  /** The linked pull request the reason is about, when it is about one. */
  reasonPullRequestUrl: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * Set when pull requests were read from their host for this row: the time of the earliest
   * read, and `smartCleanupRevision` with those answers in place of the synced ones. A sync
   * after that time is the newer observation, so the row then holds only if the two agree.
   */
  hostRead: Schema.optionalKey(Schema.Struct({ at: Schema.DateTimeUtc, revision: Schema.String })),
});
export type SmartCleanupRow = typeof SmartCleanupRow.Type;

export const SmartCleanupReport = Schema.Struct({
  generatedAt: Schema.DateTimeUtc,
  /** One row for every unsettled thread that is not archived or deleted. */
  rows: Schema.Array(SmartCleanupRow),
});
export type SmartCleanupReport = typeof SmartCleanupReport.Type;

export const SmartCleanupExcerpt = Schema.Struct({
  text: Schema.String,
  at: Schema.DateTimeUtc,
});
export type SmartCleanupExcerpt = typeof SmartCleanupExcerpt.Type;

export const SmartCleanupInspectInput = Schema.Struct({
  threadId: ThreadId,
});
export type SmartCleanupInspectInput = typeof SmartCleanupInspectInput.Type;

export const SmartCleanupInspectResult = Schema.Struct({
  /** Null once the thread is settled, archived or deleted. */
  row: Schema.NullOr(SmartCleanupRow),
  request: Schema.NullOr(SmartCleanupExcerpt),
  reply: Schema.NullOr(SmartCleanupExcerpt),
});
export type SmartCleanupInspectResult = typeof SmartCleanupInspectResult.Type;

/** What one read of a pull request says about it, from the synced snapshot or its host. */
export type SmartCleanupPullRequestFacts = Pick<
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

const epochMs = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.toEpochMillis(value);

/**
 * A digest of the thread facts an assessment reads: a row is stale when the server's and the
 * client's differ. `updatedAt` cannot serve, because a pull request sync leaves it alone. Two
 * versions that digest different facts never agree, so every row reads as changed (never a stale
 * Ready) until both update.
 */
export function smartCleanupRevision(
  thread: OrchestrationV2ThreadShell,
  /** The facts to digest for a link, in place of its synced snapshot. */
  factsOf: (link: ThreadPullRequestLink) => SmartCleanupPullRequestFacts | null = (link) =>
    link.snapshot,
): string {
  const facts = JSON.stringify([
    thread.projectId,
    thread.title,
    thread.status,
    thread.activityRunStatus ?? null,
    thread.latestRunId,
    epochMs(thread.latestRunRequestedAt),
    epochMs(thread.latestRunStartedAt),
    epochMs(thread.latestRunCompletedAt),
    thread.latestRunBackgroundWake ?? false,
    epochMs(thread.latestUserMessageAt),
    epochMs(thread.latestUserAuthoredMessageAt),
    thread.pendingRuntimeRequest?.id ?? null,
    thread.pendingGuestMessageCount ?? 0,
    thread.hasActionableProposedPlan,
    (thread.pendingBackgroundTasks ?? []).map((task) => [
      task.taskId,
      task.kind,
      task.awaited ?? false,
    ]),
    thread.limitRecovery == null
      ? null
      : [thread.limitRecovery.autoResume, thread.limitRecovery.resetAt, thread.limitRecovery.runId],
    thread.lastErrorClass ?? null,
    thread.lastError ?? null,
    thread.usageLimitResetAt ?? null,
    epochMs(thread.snoozedUntil),
    epochMs(thread.snoozedAt),
    epochMs(thread.pinnedAt),
    epochMs(thread.autoSettleDisabledAt),
    thread.settledOverride,
    epochMs(thread.settledAt),
    epochMs(thread.archivedAt),
    thread.handoff?.state ?? null,
    (thread.pullRequests ?? []).map((link) => {
      const read = factsOf(link);
      return [
        link.url,
        link.source,
        link.linkedAt,
        read?.isDraft ?? null,
        read?.state ?? null,
        read?.mergedAt ?? null,
        read?.closedAt ?? null,
        read?.checksState ?? null,
        read?.reviewDecision ?? null,
        read?.mergeability ?? null,
        read?.rebaseRequired ?? null,
        link.watch !== undefined,
      ];
    }),
  ]);
  // cyrb53: the facts run to hundreds of bytes a row, and only equality matters.
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < facts.length; index += 1) {
    const code = facts.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return (4294967296 * (2097151 & low) + (high >>> 0)).toString(36);
}

/** Smart cleanup is off in this environment's Labs settings. */
export class SmartCleanupDisabledError extends Schema.TaggedError<SmartCleanupDisabledError>()(
  "SmartCleanupDisabledError",
  {},
) {
  override get message(): string {
    return "Smart cleanup is off on this server. Turn it on in Settings, Labs.";
  }
}

export class SmartCleanupError extends Schema.TaggedError<SmartCleanupError>()(
  "SmartCleanupError",
  {
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to read the facts for smart cleanup.";
  }
}
