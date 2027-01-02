import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  PullRequestActor,
  PullRequestChecksState,
  PullRequestMergeability,
  PullRequestReviewDecision,
  PullRequestState,
} from "./pullRequest.ts";

export const ThreadLinkedPullRequest = Schema.Struct({
  projectId: ProjectId,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
});
export type ThreadLinkedPullRequest = typeof ThreadLinkedPullRequest.Type;

/**
 * stack-dismissed hides an unlinked pull request so neither stack sync, tracked-repository
 * discovery, nor the branch fallback brings it back.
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
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
});
export type ThreadPullRequestKey = typeof ThreadPullRequestKey.Type;

export const ThreadPullRequestWatch = Schema.Struct({
  startedAt: IsoDateTime,
  /** When the agent last asked for this watch again while it was already on. */
  requestedAt: Schema.optional(IsoDateTime),
  headSha: Schema.NullOr(TrimmedNonEmptyString),
  failedChecks: Schema.Array(TrimmedNonEmptyString),
  /** Attempt IDs in failedChecks order, when the host identifies individual attempts. */
  failedAttemptIds: Schema.optional(Schema.Array(Schema.NullOr(TrimmedNonEmptyString))),
  passed: Schema.Boolean,
  passedChecks: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * Marks one wake owed once every check has finished: the checks still pending when the required
   * ones passed early, or the failed ones while a failure keeps the required ones from passing.
   */
  owedChecks: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Reported approval holds keyed by workflow run URL, or check name when no run URL is known. */
  awaitingApproval: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  remarksThrough: IsoDateTime,
  /** Reported remarks at remarksThrough, so late arrivals at that timestamp still count. */
  remarkIds: Schema.Array(TrimmedNonEmptyString),
  /** Failed pre-merge checks last reported from a CodeRabbit comment, which it repeats on edits. */
  reportedPreMergeFailures: Schema.optional(
    Schema.Struct({ remarkId: TrimmedNonEmptyString, digest: TrimmedNonEmptyString }),
  ),
  conflicting: Schema.Boolean,
  rebaseRequired: Schema.optional(Schema.Boolean),
  /** Last removal seen; null after an empty read, absent before the first read. */
  mergeQueueRemovalId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Consecutive comment-only wakes; limited to prevent bot loops. */
  wakes: NonNegativeInt,
  /**
   * Record pre-existing check results on the first reliable read without a notification.
   * Conflicts, required rebases and checks waiting on a maintainer still need one.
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
  /**
   * The agent was given no checks status when the watch started, so a pass or failure on the first
   * reliable read is news. Unset after that read.
   */
  checksUnknown: Schema.optional(Schema.Boolean),
  /**
   * Checks were running before a push, so none showing up on the new head is news on any host.
   * Unset once a check shows up or the agent is told.
   */
  checksExpected: Schema.optional(Schema.Boolean),
  /** When a push cleared the checks answer, until the host catches up. */
  pushedAt: Schema.optional(IsoDateTime),
  /** How long the watch holds its thread. Absent means until every check finished. */
  until: Schema.optional(Schema.Literal("merged")),
  /** The only news that wakes the thread. Absent means any. */
  wakeOn: Schema.optional(Schema.Literals(["checks", "reviews"])),
  /** Set on an ended watch when Stop cleared it, so the next turn is told once. */
  stoppedAt: Schema.optional(IsoDateTime),
});
export type ThreadPullRequestWatch = typeof ThreadPullRequestWatch.Type;

/** `merged` also ends when the PR closes or the agent unwatches it. */
export const PullRequestWatchUntil = Schema.Literals(["checks", "merged"]);
export type PullRequestWatchUntil = typeof PullRequestWatchUntil.Type;

/** `checks` includes what keeps checks from finishing, such as a conflict. */
export const PullRequestWatchWakeOn = Schema.Literals(["all", "checks", "reviews"]);
export type PullRequestWatchWakeOn = typeof PullRequestWatchWakeOn.Type;

/** The project matters because checkout access differs, so each project reads the host itself. */
export const PullRequestWatchReadInput = Schema.Struct({
  projectId: ProjectId,
  ...ThreadPullRequestKey.fields,
});
export type PullRequestWatchReadInput = typeof PullRequestWatchReadInput.Type;

export const PullRequestWatchReadFailure = Schema.Struct({
  /** `reviews` leaves checks readable. */
  scope: Schema.Literals(["all", "reviews"]),
  reason: Schema.Literals(["rate-limited", "unreadable"]),
  since: IsoDateTime,
});
export type PullRequestWatchReadFailure = typeof PullRequestWatchReadFailure.Type;

/** How the server's watch reads are going. Times are null until this server process reads one. */
export const PullRequestWatchRead = Schema.Struct({
  checksReadAt: Schema.NullOr(IsoDateTime),
  reviewsReadAt: Schema.NullOr(IsoDateTime),
  failure: Schema.NullOr(PullRequestWatchReadFailure),
});
export type PullRequestWatchRead = typeof PullRequestWatchRead.Type;

export const ThreadPullRequestLink = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  /** An actual browser or clone URL; older agent display URLs may be synthesized. */
  repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
  source: ThreadPullRequestLinkSource,
  reviewTarget: Schema.optional(Schema.Boolean),
  linkedAt: IsoDateTime,
  snapshot: Schema.NullOr(ThreadPullRequestSnapshot),
  stack: Schema.NullOr(ThreadPullRequestStack),
  watch: Schema.optional(ThreadPullRequestWatch),
  /** Resume from the ended watch to avoid duplicate notifications. */
  endedWatch: Schema.optional(ThreadPullRequestWatch),
});
export type ThreadPullRequestLink = typeof ThreadPullRequestLink.Type;
