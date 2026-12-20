import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  PullRequestActor,
  PullRequestChecksState,
  PullRequestMergeability,
  PullRequestMergeMethod,
  PullRequestReviewDecision,
  PullRequestState,
  PullRequestWebTarget,
} from "./pullRequest.ts";

export const ThreadLinkedPullRequest = Schema.Struct({
  projectId: ProjectId,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
});
export type ThreadLinkedPullRequest = typeof ThreadLinkedPullRequest.Type;

/**
 * stack-dismissed hides an unlinked native stack member or branch pull request, so neither sync
 * nor the branch fallback brings it back.
 */
export const ThreadPullRequestLinkSource = Schema.Literals([
  "manual",
  "created",
  "agent",
  "stack",
  "stack-dismissed",
]);
export type ThreadPullRequestLinkSource = typeof ThreadPullRequestLinkSource.Type;

export const ThreadPullRequestSnapshot = Schema.Struct({
  state: PullRequestState,
  title: TrimmedNonEmptyString,
  headBranch: GitRefName,
  baseBranch: GitRefName,
  isDraft: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
  syncedAt: IsoDateTime,
  closedAt: Schema.optional(Schema.NullOr(Schema.String)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(PullRequestActor)),
  additions: Schema.optional(NonNegativeInt),
  deletions: Schema.optional(NonNegativeInt),
  changedFiles: Schema.optional(NonNegativeInt),
  reviewDecision: Schema.optional(Schema.NullOr(PullRequestReviewDecision)),
  checksState: Schema.optional(Schema.NullOr(PullRequestChecksState)),
  mergeability: Schema.optional(PullRequestMergeability),
  rebaseRequired: Schema.optional(Schema.Boolean),
});
export type ThreadPullRequestSnapshot = typeof ThreadPullRequestSnapshot.Type;

export const ThreadPullRequestStackLayer = Schema.Struct({
  number: PositiveInt,
  headBranch: GitRefName,
  state: PullRequestState,
});
export type ThreadPullRequestStackLayer = typeof ThreadPullRequestStackLayer.Type;

/** Layers run bottom to top. */
export const ThreadPullRequestStack = Schema.Struct({
  kind: Schema.Literal("native"),
  id: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  base: GitRefName,
  layers: Schema.Array(ThreadPullRequestStackLayer),
});
export type ThreadPullRequestStack = typeof ThreadPullRequestStack.Type;

export const ThreadPullRequestKey = Schema.Struct({
  host: TrimmedNonEmptyString,
  target: Schema.optional(PullRequestWebTarget),
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
});
export type ThreadPullRequestKey = typeof ThreadPullRequestKey.Type;

export const PullRequestAutoMergeStopReason = Schema.Literals([
  "checks-failed",
  "checks-awaiting-approval",
  "no-checks",
  "conflicting",
  "needs-rebase",
  "changes-requested",
  "new-comments",
  "head-changed",
  "draft",
  "merge-queue-removed",
  "closed",
  "merge-failed",
  "unreadable",
]);
export type PullRequestAutoMergeStopReason = typeof PullRequestAutoMergeStopReason.Type;

export const ThreadPullRequestWatchAutoMerge = Schema.Struct({
  /** Server-managed merge once checks pass, followed by settling the thread with zero LLM turns. */
  settleOnMerge: Schema.Literal(true),
  mergeMethod: Schema.optional(PullRequestMergeMethod),
  /** Head commit SHA pinned when armed; a newer push cancels and notifies the user. */
  pinnedHeadSha: Schema.optional(TrimmedNonEmptyString),
  armedAt: IsoDateTime,
});
export type ThreadPullRequestWatchAutoMerge = typeof ThreadPullRequestWatchAutoMerge.Type;

export const ThreadPullRequestAutoMergeOutcome = Schema.Struct({
  status: Schema.Literals(["merged", "cancelled"]),
  at: IsoDateTime,
  reason: Schema.optional(PullRequestAutoMergeStopReason),
  detail: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadPullRequestAutoMergeOutcome = typeof ThreadPullRequestAutoMergeOutcome.Type;

export const PullRequestAutoMergeSettleInput = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.optional(ProjectId),
  url: Schema.optional(TrimmedNonEmptyString),
  host: Schema.optional(TrimmedNonEmptyString),
  target: Schema.optional(PullRequestWebTarget),
  repository: Schema.optional(TrimmedNonEmptyString),
  number: Schema.optional(PositiveInt),
  enabled: Schema.Boolean,
  mergeMethod: Schema.optional(PullRequestMergeMethod),
});
export type PullRequestAutoMergeSettleInput = typeof PullRequestAutoMergeSettleInput.Type;

export const PullRequestAutoMergeSettleResult = Schema.Struct({
  status: Schema.Literals(["armed", "cancelled", "merged", "already-merged"]),
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  mergeMethod: Schema.optional(PullRequestMergeMethod),
});
export type PullRequestAutoMergeSettleResult = typeof PullRequestAutoMergeSettleResult.Type;

export const ThreadPullRequestWatch = Schema.Struct({
  startedAt: IsoDateTime,
  headSha: Schema.NullOr(TrimmedNonEmptyString),
  failedChecks: Schema.Array(TrimmedNonEmptyString),
  passed: Schema.Boolean,
  passedChecks: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * Marks one wake owed once every check has finished: the checks still pending when the required
   * ones passed early, or the failed ones while a failure keeps the required ones from passing.
   */
  owedChecks: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Approval holds keyed by workflow run URL, or check name when no run URL is known. */
  awaitingApproval: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** The agent was told checks await approval on this head, so later ones stay quiet. */
  approvalAnnounced: Schema.optional(Schema.Boolean),
  remarksThrough: IsoDateTime,
  /** Reported remarks at remarksThrough, so late arrivals at that timestamp still count. */
  remarkIds: Schema.Array(TrimmedNonEmptyString),
  conflicting: Schema.Boolean,
  rebaseRequired: Schema.optional(Schema.Boolean),
  /** Last removal seen; null after an empty read, absent before the first read. */
  mergeQueueRemovalId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Consecutive comment-only wakes; limited to prevent bot loops. */
  wakes: NonNegativeInt,
  /**
   * What is already on the pull request is recorded, not reported: conflicts on the first read, and
   * checks on the first read that can be trusted to show them (one with a head and a full check read).
   */
  awaitingBaseline: Schema.optional(Schema.Literals(["all", "checks"])),
  /**
   * When the head was first read without any check, until a check shows up or the agent is told
   * none did. Null once either happened; absent on watches saved before it existed.
   */
  checksAwaitedSince: Schema.optional(Schema.NullOr(IsoDateTime)),
  /**
   * Whether the host was still running checks on the head at the last read. Only then does the
   * watch keep its thread waiting; absent on watches not read since it existed.
   */
  checksPending: Schema.optional(Schema.Boolean),
  /** When a push cleared the checks answer, until the host catches up. */
  pushedAt: Schema.optional(IsoDateTime),
  /** How long the watch holds its thread. Absent means until every check finished. */
  until: Schema.optional(Schema.Literal("merged")),
  /** When set, the server merges the PR once checks pass and settles the thread without waking an agent. */
  autoMerge: Schema.optional(ThreadPullRequestWatchAutoMerge),
});
export type ThreadPullRequestWatch = typeof ThreadPullRequestWatch.Type;

/** `merged` also ends when the PR closes or the agent unwatches it. */
export const PullRequestWatchUntil = Schema.Literals(["checks", "merged"]);
export type PullRequestWatchUntil = typeof PullRequestWatchUntil.Type;

export const ThreadPullRequestLink = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  /** An actual browser or clone URL; older agent display URLs may be synthesized. */
  repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
  source: ThreadPullRequestLinkSource,
  linkedAt: IsoDateTime,
  snapshot: Schema.NullOr(ThreadPullRequestSnapshot),
  stack: Schema.NullOr(ThreadPullRequestStack),
  watch: Schema.optional(ThreadPullRequestWatch),
  /** Resume from the ended watch to avoid duplicate notifications. */
  endedWatch: Schema.optional(ThreadPullRequestWatch),
  /** Latest outcome from a server-managed merge-and-settle watch, surfaced to user notifications. */
  autoMergeOutcome: Schema.optional(ThreadPullRequestAutoMergeOutcome),
});
export type ThreadPullRequestLink = typeof ThreadPullRequestLink.Type;
