import { trimOptionalString as trimmed } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as GraphQL from "effect/graphql/GraphQL";
import type {
  PullRequestStackMembership,
  PullRequestActor,
  PullRequestReferenceCandidate,
  PullRequestPreview,
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksState,
  PullRequestComment,
  PullRequestCommit,
  PullRequestFileViewedState,
  PullRequestLabel,
  PullRequestMergeCapabilities,
  PullRequestMergeMethod,
  PullRequestMergeQueueRemoval,
  PullRequestMergeQueueEntry,
  PullRequestOmittedFileStat,
  PullRequestMergeability,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestReviewCommentDraft,
  PullRequestReviewDecision,
  PullRequestReviewPosition,
  PullRequestReviewThread,
  PullRequestReviewVerdict,
  PullRequestReviewerCandidate,
  PullRequestReviewerCandidateList,
  PullRequestReviewerKind,
  PullRequestLabelCandidate,
  PullRequestLabelCandidateList,
  PullRequestState,
  PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import {
  dedupeChecks,
  rollupCheckStatuses,
} from "@t3tools/source-control-core/server/pullRequestChecks";
import type { ProviderChangeRequestSummary } from "@t3tools/source-control-core/server/PullRequestProvider";

import type * as GitHubSchema from "../../schema/github.graphql.ts";
import type {
  TreeEntry,
  PullRequestCommitRollup,
  PullRequestSummaryFieldsBase,
  PullRequestSummaryWithStacksRepositoryPullRequestPullRequest as LinkedPullRequest,
  PullRequestWatchFingerprintRepositoryPullRequestPullRequest as WatchedPullRequest,
} from "./pullRequestBatches.graphql.ts";
import {
  PageInfo as ListingPageInfo,
  PullRequestList,
  PullRequestRow,
  PullRequestRowLegacy,
  PullRequestListLegacy,
  PullRequestSearchLegacy,
  PullRequestRowChecks,
  PullRequestRowDotCom,
  PullRequestSearch,
  PullRequestSearchMoved,
  PullRequestSearchWithStacks,
} from "./pullRequestListings.graphql.ts";
import type { PullRequestActionSummaryBase } from "./pullRequestMutations.graphql.ts";
import type {
  CheckContext,
  DeploymentReviewers,
  LabelCandidates,
  PullRequestActivity,
  PullRequestActivityLegacy,
  PullRequestCommitStats,
  PullRequestChecks,
  PullRequestCheckContexts,
  PullRequestCheckContextsLegacy,
  PullRequestCore,
  PullRequestCoreLegacy,
  PullRequestFilesViewed,
  PullRequestFileStats,
  PullRequestHeads,
  PullRequestMergeRules,
  PullRequestRefUpdateRule,
  PullRequestPreview as PullRequestPreviewQuery,
  PullRequestSubject,
  RepositoryAuthors,
  RepositoryLabels,
  RepositoryMergeMethods,
  RepositoryReferences,
  ReferenceCandidate,
  ReviewerCandidates,
  ReviewerCandidatesLegacy,
  SubjectPermissions,
  ViewerPermissions,
  WaitingWorkflowRuns,
} from "./pullRequestReads.graphql.ts";
import type {
  ConversationComment,
  ConversationThreads,
  ConversationThreadComments,
  PullRequestConversation,
  PullRequestConversationLegacy,
  Reactions,
  Reactors,
  ReactorNames,
  ReviewDismissals,
  ReviewThreadComments,
  ReviewThreadPage,
  ReviewThreadPages,
  ReviewThreads,
  ReviewThreadsLegacy,
  ThreadComment,
} from "./pullRequestReviews.graphql.ts";

interface ActorFields {
  readonly __typename?: string | undefined;
  readonly login?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
}

interface ListItemFields {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author?: ActorFields | null | undefined;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly state?: string | null | undefined;
  readonly isDraft?: boolean | undefined;
  readonly mergeable?: string | null | undefined;
  readonly reviewDecision?: string | null | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mergedAt?: string | null | undefined;
  readonly reviewRequests?: ReadonlyArray<ReviewRequestFields> | undefined;
  readonly latestReviews?: ReadonlyArray<LatestReviewFields> | undefined;
  readonly labels?: ReadonlyArray<LabelFields> | undefined;
  readonly statusCheckRollup?: ReadonlyArray<CheckFields> | null | undefined;
}

interface LabelFields {
  readonly name: string;
  readonly color?: string | null | undefined;
  readonly description?: string | null | undefined;
}

interface ReviewRequestFields {
  readonly login?: string | null | undefined;
  readonly slug?: string | null | undefined;
  readonly name?: string | null | undefined;
}

interface LatestReviewFields {
  readonly state?: string | null | undefined;
  readonly isMinimized?: boolean | undefined;
}

interface VerdictReviewFields {
  readonly latestReviews: Parameters<typeof nodesOf<LatestReviewFields>>[0];
  readonly latestOpinionatedReviews: Parameters<typeof nodesOf<LatestReviewFields>>[0];
}

/** Run numbers count up per workflow file, whatever its name; database ids exceed int32. */
interface WorkflowRunFields {
  readonly event: string;
  readonly runNumber: number;
  readonly workflow: { readonly id: string };
}

/** Check runs use status/conclusion; commit statuses use a single state. */
interface CheckFields {
  readonly id?: string | undefined;
  readonly name?: string | null | undefined;
  readonly context?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly conclusion?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly detailsUrl?: string | null | undefined;
  readonly targetUrl?: string | null | undefined;
  readonly pendingDeploymentRequest?: DeploymentReviewers | null | undefined;
  /** Empty for app-owned runs; absent for commit statuses. */
  readonly workflowName?: string | null | undefined;
  /** Absent for commit statuses and app-owned runs. */
  readonly workflowRun?: WorkflowRunFields | null | undefined;
  readonly startedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  /** Branch protection requires this check; asked for on github.com only. */
  readonly isRequired?: boolean | null | undefined;
  readonly placeholder?: boolean;
  readonly unreported?: boolean;
}

interface PageInfoFields {
  readonly hasNextPage?: boolean | undefined;
  readonly endCursor?: string | null | undefined;
}

function nodesOf<A>(
  connection: { readonly nodes?: ReadonlyArray<A | null> | null | undefined } | null | undefined,
): ReadonlyArray<A> {
  return (connection?.nodes ?? []).flatMap((node) => (node === null ? [] : [node]));
}

const REACTION_CONTENT_BY_GITHUB: Readonly<Record<string, PullRequestReactionContent>> = {
  THUMBS_UP: "thumbs-up",
  THUMBS_DOWN: "thumbs-down",
  LAUGH: "laugh",
  HOORAY: "hooray",
  CONFUSED: "confused",
  HEART: "heart",
  ROCKET: "rocket",
  EYES: "eyes",
};

const GITHUB_REACTION_BY_CONTENT: Readonly<
  Record<PullRequestReactionContent, GitHubSchema.ReactionContent>
> = {
  "thumbs-up": "THUMBS_UP",
  "thumbs-down": "THUMBS_DOWN",
  laugh: "LAUGH",
  hooray: "HOORAY",
  confused: "CONFUSED",
  heart: "HEART",
  rocket: "ROCKET",
  eyes: "EYES",
};

export function gitHubReactionContent(
  content: PullRequestReactionContent,
): GitHubSchema.ReactionContent {
  return GITHUB_REACTION_BY_CONTENT[content];
}

/** With the names only where the read asked for them. */
type ReactionGroup = NonNullable<Reactions["reactionGroups"]>[number] &
  Partial<NonNullable<Reactors["reactionGroups"]>[number]>;

/** Keep the viewer in counts, not actors, to avoid duplicating 'You'. */
export function toReactions(
  groups: ReadonlyArray<ReactionGroup> | null | undefined,
  viewer: string | null,
): ReadonlyArray<PullRequestReaction> {
  const normalizedViewer = viewer?.toLowerCase() ?? null;
  const reactions: PullRequestReaction[] = [];
  for (const group of groups ?? []) {
    const content = REACTION_CONTENT_BY_GITHUB[trimmed(group.content)?.toUpperCase() ?? ""];
    if (content === undefined) continue;
    const logins = nodesOf(group.named).flatMap((node) =>
      "login" in node ? (trimmed(node.login) ?? []) : [],
    );
    const count = Math.max(group.reactors.totalCount, logins.length);
    if (count <= 0) continue;
    const actors =
      normalizedViewer === null
        ? logins
        : logins.filter((login) => login.toLowerCase() !== normalizedViewer);
    reactions.push({ content, count, actors, viewerHasReacted: group.viewerHasReacted });
  }
  return reactions;
}

/** Whether somebody other than the viewer, who is never named, is behind these totals. */
export const hasReactorsToName = (reactions: ReadonlyArray<PullRequestReaction> | undefined) =>
  reactions?.some(({ count, viewerHasReacted }) => count > (viewerHasReacted ? 1 : 0)) === true;

export function toNamedReactions(
  result: ReactorNames.Result,
): ReadonlyArray<readonly [id: string, reactions: ReadonlyArray<PullRequestReaction>]> {
  const viewer = trimmed(result.viewer.login);
  return result.nodes.flatMap((node) =>
    // A partial answer can miss the groups of a remark, which then keeps the totals that it has.
    node !== null && "reactionGroups" in node && node.reactionGroups !== null
      ? [[node.id, toReactions(node.reactionGroups, viewer)] as const]
      : [],
  );
}

const RawWorkflowRunsSchema = Schema.Struct({
  workflow_runs: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      node_id: Schema.optional(Schema.String),
      pull_requests: Schema.optional(Schema.Array(Schema.Struct({ number: Schema.Int }))),
      name: Schema.optional(Schema.NullOr(Schema.String)),
      html_url: Schema.optional(Schema.NullOr(Schema.String)),
      status: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const RawPullRequestFileSchema = Schema.Struct({
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  filename: Schema.String,
  status: Schema.optional(Schema.NullOr(Schema.String)),
  previous_filename: Schema.optional(Schema.NullOr(Schema.String)),
  patch: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(Schema.NullOr(Schema.Int)),
  deletions: Schema.optional(Schema.NullOr(Schema.Int)),
});

export function toPullRequestPreview(
  result: PullRequestPreviewQuery.Result,
): Omit<PullRequestPreview, "projectId" | "repository"> | null {
  const pullRequest = result.repository?.pullRequest;
  if (pullRequest == null) return null;
  return {
    ...pullRequest,
    author: toActor(pullRequest.author),
    state: toState(pullRequest),
  };
}

/** Search rejects first > 100 with EXCESSIVE_PAGINATION. */
export const PULL_REQUEST_SEARCH_MAX_ROWS = 100;

export function pageRows(rows: number): number {
  return Math.min(Math.max(Math.trunc(rows), 1), PULL_REQUEST_SEARCH_MAX_ROWS);
}

export function toPullRequestNodeId(result: {
  readonly repository: { readonly pullRequest: { readonly id: string } | null } | null;
}): string | null {
  return result.repository?.pullRequest?.id ?? null;
}

export function isSubjectOfPullRequest(
  result: PullRequestSubject.Result | SubjectPermissions.Result,
): boolean {
  const expected = result.repository?.pullRequest?.id ?? null;
  const node = result.node;
  const actual =
    node === null
      ? null
      : node.__typename === "IssueComment"
        ? (node.pullRequest?.id ?? null)
        : node.__typename === "PullRequestReviewComment"
          ? node.reviewCommentPullRequest.id
          : node.__typename === "PullRequestReview"
            ? node.reviewPullRequest.id
            : node.__typename === "PullRequestReviewThread"
              ? node.threadPullRequest.id
              : node.id;
  return expected !== null && actual !== null && expected === actual;
}

const ReviewSubmissionSchema = Schema.Struct({
  /** Without it GitHub records the review against whatever the head is when it arrives. */
  commit_id: Schema.optional(Schema.String),
  event: Schema.Literals(["COMMENT", "APPROVE", "REQUEST_CHANGES"]),
  body: Schema.String,
  comments: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      start_line: Schema.optional(Schema.Int),
      start_side: Schema.optional(Schema.Literals(["LEFT", "RIGHT"])),
      line: Schema.Int,
      side: Schema.Literals(["LEFT", "RIGHT"]),
      body: Schema.String,
    }),
  ),
});

const REVIEW_EVENTS: Record<PullRequestReviewVerdict, "COMMENT" | "APPROVE" | "REQUEST_CHANGES"> = {
  comment: "COMMENT",
  approve: "APPROVE",
  "request-changes": "REQUEST_CHANGES",
};

function gitHubReviewPosition(position: PullRequestReviewPosition): {
  readonly line: number;
  readonly side: "LEFT" | "RIGHT";
} {
  switch (position.kind) {
    case "added":
      return { line: position.newLine, side: "RIGHT" };
    case "deleted":
      return { line: position.oldLine, side: "LEFT" };
    case "context":
      return position.side === "left"
        ? { line: position.oldLine, side: "LEFT" }
        : { line: position.newLine, side: "RIGHT" };
  }
}

export function buildReviewSubmission(input: {
  readonly verdict: PullRequestReviewVerdict;
  readonly body: string;
  readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
  readonly expectedHeadSha?: string | undefined;
}): typeof ReviewSubmissionSchema.Type {
  const comments = new Map<string, (typeof ReviewSubmissionSchema.Type)["comments"][number]>();
  for (const comment of input.comments) {
    const end = gitHubReviewPosition(comment.position);
    const start =
      comment.startPosition === undefined ? null : gitHubReviewPosition(comment.startPosition);
    // GitHub refuses a start that is the end itself, so a one-line range is sent as one line.
    const ranged = start !== null && (start.line !== end.line || start.side !== end.side);
    const anchor = {
      path: comment.path,
      ...(ranged ? { start_line: start.line, start_side: start.side } : {}),
      ...end,
    };
    // GitHub answers 500 when one review holds two comments at the same position, so drafts
    // sharing a position (range start included) are sent as one comment.
    const key = JSON.stringify(anchor);
    const previous = comments.get(key);
    const body = previous === undefined ? comment.body : `${previous.body}\n\n${comment.body}`;
    comments.set(key, { ...anchor, body });
  }
  return {
    ...(input.expectedHeadSha === undefined ? {} : { commit_id: input.expectedHeadSha }),
    event: REVIEW_EVENTS[input.verdict],
    body: input.body,
    comments: [...comments.values()],
  };
}

export interface GitHubPullRequestListItem {
  readonly nodeId?: string;
  readonly stack?: PullRequestStackMembership;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly reviewDecision: PullRequestReviewDecision | null;
  readonly additions: number;
  readonly deletions: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reviewRequestLogins: ReadonlyArray<string>;
  readonly hasTeamReviewRequest: boolean;
  readonly labels: ReadonlyArray<PullRequestLabel>;
  readonly checksState: PullRequestChecksState | null;
  /** While `checksState` is pending: whether every unfinished check has yet to start, if known. */
  readonly checksWaiting?: boolean;
}

export interface GitHubPullRequestDetail extends GitHubPullRequestListItem {
  readonly isCrossRepository?: boolean;
  readonly headRepositoryOwner: string | null;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headSha?: string | null;
  readonly body: string;
  readonly changedFiles: number;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly autoMergeEnabled?: boolean;
  readonly autoMergeMethod?: PullRequestMergeMethod;
  readonly mergeQueue?: PullRequestMergeQueueEntry;
}

export interface GitHubWorkflowRunApproval {
  readonly pullRequestNumbers: ReadonlyArray<number>;
  readonly id: number;
  readonly name: string;
  readonly url: string | null;
  /** An unfinished run that has not started. */
  readonly waiting?: boolean;
}

export type GitHubUnfinishedWorkflowRun = GitHubWorkflowRunApproval & {
  readonly status: "pending" | "action-required";
};

/** `waitingNodeId` names a run that may only wait for an environment's reviewers. */
export type UnfinishedWorkflowRunRead = GitHubUnfinishedWorkflowRun & {
  readonly waitingNodeId?: string;
};

export interface GitHubPullRequestHead {
  readonly number: number;
  readonly headSha: string;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryOwner: string | null;
}

export interface GitHubPullRequestActivity {
  readonly author: PullRequestActor | null;
  readonly comments: ReadonlyArray<PullRequestComment>;
  readonly commits: ReadonlyArray<PullRequestCommit>;
  readonly truncated: boolean;
}

/** GitHub returns endCursor even on the last page; hasNextPage is authoritative. */
function nextCursorOf(pageInfo: PageInfoFields | null | undefined): string | null {
  return pageInfo?.hasNextPage === true ? trimmed(pageInfo.endCursor) : null;
}

/** Defer unknown update access to the host; unknown authorship grants no author actions. */
function toPullRequestViewerFields(
  raw:
    | {
        readonly viewerCanUpdate?: boolean | undefined;
        readonly viewerDidAuthor?: boolean | undefined;
      }
    | null
    | undefined,
): { readonly canUpdate: boolean; readonly didAuthor: boolean } {
  return { canUpdate: raw?.viewerCanUpdate !== false, didAuthor: raw?.viewerDidAuthor === true };
}

function toActor(raw: ActorFields | null | undefined): PullRequestActor | null {
  const login = trimmed(raw?.login);
  return login === null
    ? null
    : {
        login,
        name: trimmed(raw?.name),
        avatarUrl: trimmed(raw?.avatarUrl),
        ...(raw?.__typename === "Bot" ? { isBot: true } : {}),
      };
}

interface RequestedTeamFields {
  readonly combinedSlug?: string | null | undefined;
  readonly teamName?: string | null | undefined;
  readonly teamAvatarUrl?: string | null | undefined;
}

/** org/slug avoids collisions with user logins and verdicts. */
function toRequestedTeam(raw: object | null | undefined): PullRequestActor | null {
  if (raw == null || !("combinedSlug" in raw)) return null;
  const team = raw as RequestedTeamFields;
  const login = trimmed(team.combinedSlug);
  return login === null
    ? null
    : { login, name: trimmed(team.teamName), avatarUrl: trimmed(team.teamAvatarUrl) };
}

function toCommitActor(raw: {
  readonly name?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
  readonly user?: { readonly login?: string | null | undefined } | null | undefined;
}): PullRequestActor | null {
  const login = trimmed(raw.user?.login) ?? trimmed(raw.name);
  return login === null
    ? null
    : { login, name: trimmed(raw.name), avatarUrl: trimmed(raw.avatarUrl) };
}

function toState(raw: {
  readonly state?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
}): PullRequestState {
  if (trimmed(raw.mergedAt) !== null) return "merged";
  const state = raw.state?.trim().toUpperCase();
  if (state === "MERGED") return "merged";
  if (state === "CLOSED") return "closed";
  return "open";
}

export function toMergeability(value: string | null | undefined): PullRequestMergeability {
  switch (value?.trim().toUpperCase()) {
    case "MERGEABLE":
      return "mergeable";
    case "CONFLICTING":
      return "conflicting";
    default:
      return "unknown";
  }
}

function toMergeMethod(value: string | null | undefined): PullRequestMergeMethod | undefined {
  switch (value?.trim().toUpperCase()) {
    case "MERGE":
      return "merge";
    case "SQUASH":
      return "squash";
    case "REBASE":
      return "rebase";
    default:
      return undefined;
  }
}

const MERGE_QUEUE_STATES = {
  QUEUED: "queued",
  AWAITING_CHECKS: "awaiting-checks",
  MERGEABLE: "mergeable",
  UNMERGEABLE: "unmergeable",
  LOCKED: "locked",
} as const satisfies Record<GitHubSchema.MergeQueueEntryState, PullRequestMergeQueueEntry["state"]>;

interface MergeQueueEntryFields {
  readonly state: GitHubSchema.MergeQueueEntryState;
  readonly position: number;
}

// GitHub can enqueue a ready pull request without creating an auto-merge request.
function autoMergeFields(
  raw: Pick<DetailFields, "autoMergeRequest" | "isInMergeQueue" | "mergeQueueEntry">,
) {
  const autoMergeMethod = toMergeMethod(raw.autoMergeRequest?.mergeMethod);
  const entry = raw.isInMergeQueue ? raw.mergeQueueEntry : null;
  return {
    ...(raw.autoMergeRequest === undefined
      ? {}
      : { autoMergeEnabled: raw.autoMergeRequest !== null || raw.isInMergeQueue === true }),
    ...(autoMergeMethod === undefined ? {} : { autoMergeMethod }),
    ...(entry
      ? { mergeQueue: { state: MERGE_QUEUE_STATES[entry.state], position: entry.position } }
      : {}),
  };
}

export function toPullRequestActionSummary(
  raw: PullRequestActionSummaryBase | null | undefined,
): ProviderChangeRequestSummary | undefined {
  if (raw == null) return undefined;
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    headBranch: raw.headRefName,
    baseBranch: raw.baseRefName,
    state: toState(raw),
    isDraft: raw.isDraft,
    updatedAt: raw.updatedAt,
    mergedAt: trimmed(raw.mergedAt),
    closedAt: trimmed(raw.closedAt),
    author: toActor(raw.author),
    headSha: raw.headRefOid,
    ...autoMergeFields(raw),
  };
}

/**
 * A reviewer's later comment replaces their verdict in `latestReviews`, while
 * `latestOpinionatedReviews` leaves out reviewers without push access, so a verdict in either
 * counts.
 */
function verdictReviewsOf(pr: VerdictReviewFields): ReadonlyArray<LatestReviewFields> {
  return [...nodesOf(pr.latestReviews), ...nodesOf(pr.latestOpinionatedReviews)];
}

/**
 * Prefer GitHub's reviewDecision; only use latest reviews when it is absent (e.g. bot approvals).
 * A review a maintainer hid casts no verdict.
 */
function toReviewDecisionWithReviews(
  value: string | null | undefined,
  reviews: ReadonlyArray<LatestReviewFields> | undefined,
): PullRequestReviewDecision | null {
  const summarized = toReviewDecision(value);
  if (summarized === "approved" || summarized === "changes-requested") return summarized;
  const states = new Set(
    (reviews ?? [])
      .filter((review) => !review.isMinimized)
      .map((review) => review.state?.trim().toUpperCase() ?? ""),
  );
  if (states.has("CHANGES_REQUESTED")) return "changes-requested";
  if (summarized === null && states.has("APPROVED")) return "approved";
  return summarized;
}

function toReviewDecision(value: string | null | undefined): PullRequestReviewDecision | null {
  switch (value?.trim().toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return null;
  }
}

function toLabels(raw: ReadonlyArray<LabelFields> | undefined): ReadonlyArray<PullRequestLabel> {
  return (raw ?? []).flatMap((label) => {
    const name = trimmed(label.name);
    return name === null
      ? []
      : [{ name, color: trimmed(label.color), description: trimmed(label.description) }];
  });
}

function toReviewRequestLogins(
  raw: ReadonlyArray<ReviewRequestFields> | undefined,
): ReadonlyArray<string> {
  return (raw ?? []).flatMap((request) => {
    const login = trimmed(request.login);
    return login === null ? [] : [login];
  });
}

function hasTeamReviewRequest(raw: ReadonlyArray<ReviewRequestFields> | undefined): boolean {
  return (raw ?? []).some(
    (request) =>
      trimmed(request.login) === null &&
      (trimmed(request.slug) !== null || trimmed(request.name) !== null),
  );
}

const hasDeploymentReviewers = (check: Pick<CheckFields, "pendingDeploymentRequest">) =>
  (check.pendingDeploymentRequest?.reviewers.totalCount ?? 0) > 0;

function toCheckStatus(raw: CheckFields): PullRequestCheckStatus {
  const status = raw.status?.trim().toUpperCase();
  if (status === "WAITING" && hasDeploymentReviewers(raw)) return "action-required";
  if (status !== undefined && status !== "COMPLETED" && status !== "") {
    return "pending";
  }
  switch ((raw.conclusion ?? raw.state)?.trim().toUpperCase()) {
    case "SUCCESS":
      return "success";
    case "ACTION_REQUIRED":
      return "action-required";
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "STARTUP_FAILURE":
      return "failure";
    case "CANCELLED":
      return "cancelled";
    case "SKIPPED":
      return "skipped";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "neutral";
  }
}

/** A check that has not started: a pending run that is not in progress, or an expected check. */
function isWaitingCheck(raw: CheckFields): boolean {
  if (raw.state?.trim().toUpperCase() === "EXPECTED") return true;
  const status = raw.status?.trim().toUpperCase();
  return status !== "IN_PROGRESS" && toCheckStatus({ status }) === "pending";
}

/** GitHub's sentinel for timestamps not reached yet. */
const UNSET_TIMESTAMP = "0001-01-01T00:00:00Z";

const STILL_RUNNING = "9999-12-31T23:59:59Z";
// A reviewer hold outranks finished runs but yields to a same-named job still running.
const STILL_HELD = "9999-12-31T23:59:58Z";

function realTimestamp(value: string | null | undefined): string | null {
  const at = trimmed(value);
  return at === null || at === UNSET_TIMESTAMP ? null : at;
}

function isNamelessCheck(raw: CheckFields): boolean {
  return trimmed(raw.name) === null && trimmed(raw.context) === null;
}

const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target"]);

/**
 * Unfinished runs, reviewer-held ones included, outrank finished runs of the same check across
 * push/PR workflows. A newer pull request run of a workflow supersedes the older one's cancelled
 * checks, whose names can differ (an unexpanded matrix). Other events can run one commit in
 * different scopes (a branch and a tag, dispatch inputs), so their runs replace nothing.
 */
function toCheckEntries(raw: ReadonlyArray<CheckFields> | null | undefined): ReadonlyArray<{
  readonly check: PullRequestCheck;
  readonly workflowName: string | null;
  readonly at: string | null;
}> {
  const lineageOf = (run: WorkflowRunFields) => `${run.workflow.id} ${run.event}`;
  const newestRunNumber = new Map<string, number>();
  const note = (key: string, runNumber: number) => {
    if (runNumber > (newestRunNumber.get(key) ?? Number.NEGATIVE_INFINITY)) {
      newestRunNumber.set(key, runNumber);
    }
  };
  for (const check of raw ?? []) {
    const run = check.workflowRun;
    if (run == null || !PULL_REQUEST_EVENTS.has(run.event)) continue;
    note(lineageOf(run), run.runNumber);
    note(`${lineageOf(run)} ${trimmed(check.name) ?? ""}`, run.runNumber);
  }
  return (raw ?? []).flatMap((check) => {
    const name = trimmed(check.name) ?? trimmed(check.context);
    if (name === null) return [];
    const status = toCheckStatus(check);
    const run = check.workflowRun;
    if (status === "cancelled" && run != null) {
      // Branch protection names required checks, so only a newer same-name check replaces one.
      const replacedBy = check.isRequired === true ? `${lineageOf(run)} ${name}` : lineageOf(run);
      if (run.runNumber < (newestRunNumber.get(replacedBy) ?? run.runNumber)) return [];
    }
    return [
      {
        check: {
          name,
          status,
          description: trimmed(check.description),
          url: trimmed(check.detailsUrl) ?? trimmed(check.targetUrl),
          ...(check.id !== undefined &&
            (status === "failure" || status === "cancelled") && {
              attemptId: check.id,
            }),
          ...(typeof check.isRequired === "boolean" ? { required: check.isRequired } : {}),
          ...(status === "pending" && isWaitingCheck(check) ? { waiting: true } : {}),
          ...(check.placeholder ? { placeholder: true } : {}),
          ...(check.unreported ? { unreported: true } : {}),
        },
        workflowName: trimmed(check.workflowName),
        at:
          status === "pending"
            ? STILL_RUNNING
            : check.status?.trim().toUpperCase() === "WAITING"
              ? STILL_HELD
              : (realTimestamp(check.completedAt) ?? realTimestamp(check.startedAt)),
      },
    ];
  });
}

type CheckRules = Partial<PullRequestRefUpdateRule> & {
  readonly rules?: PullRequestMergeRules | null;
};

// GitHub's rollup only lists checks that reported. Compare the raw names before deduplication
// qualifies jobs with their workflow names. A skipped matrix can leave every shard unreported.
function missingRequiredChecks(
  ref: CheckRules | null | undefined,
  reported: ReadonlyArray<CheckFields>,
): ReadonlyArray<CheckFields> {
  const missing = new Set<string>();
  for (const context of ref?.refUpdateRule?.requiredStatusCheckContexts ?? []) {
    const name = trimmed(context);
    if (name !== null) missing.add(name);
  }
  for (const { parameters } of nodesOf(ref?.rules)) {
    if (parameters?.__typename !== "RequiredStatusChecksParameters") continue;
    for (const { context } of parameters.requiredStatusChecks) {
      const name = trimmed(context);
      if (name !== null) missing.add(name);
    }
  }
  for (const check of reported) {
    const name = trimmed(check.name) ?? trimmed(check.context);
    if (name !== null) missing.delete(name);
  }
  return Array.from(missing, (name) => ({
    name,
    state: "EXPECTED",
    isRequired: true,
    unreported: true,
    description: "Waiting for this required check to report a status.",
  }));
}

function rollupChecksState(
  raw: ReadonlyArray<CheckFields> | null | undefined,
): PullRequestChecksState | null {
  return rollupCheckStatuses([
    ...toChecks(raw).map((check) => check.status),
    ...(raw ?? []).filter(isNamelessCheck).map((check) => toCheckStatus(check)),
  ]);
}

function toChecks(
  raw: ReadonlyArray<CheckFields> | null | undefined,
): ReadonlyArray<PullRequestCheck> {
  return dedupeChecks(toCheckEntries(raw));
}

type StateCounts = ReadonlyArray<{ readonly state: string; readonly count: number }> | null;

interface CheckStateCounts {
  readonly checkRunCountsByState: StateCounts;
  readonly statusContextCountsByState: StateCounts;
}

const countOf = (counts: StateCounts, ...states: ReadonlyArray<string>) =>
  (counts ?? []).reduce((sum, { state, count }) => (states.includes(state) ? sum + count : sum), 0);

/**
 * Whether no check of a pending rollup has started, by the same line as `isWaitingCheck`: a
 * pending commit status counts as running. Undefined where the counts cannot tell, as for a
 * WAITING run: it may be held for its reviewers, which the detail shows as needing a person.
 */
function hasOnlyWaitingChecks(
  contexts: CheckStateCounts | null | undefined,
  missingRequiredCheck = false,
): boolean | undefined {
  if (contexts?.checkRunCountsByState == null || contexts.statusContextCountsByState == null) {
    return undefined;
  }
  const runs = contexts.checkRunCountsByState;
  const statuses = contexts.statusContextCountsByState;
  if (countOf(runs, "IN_PROGRESS", "ACTION_REQUIRED") > 0 || countOf(statuses, "PENDING") > 0) {
    return false;
  }
  if (countOf(runs, "WAITING") > 0) return undefined;
  return missingRequiredCheck ||
    countOf(runs, "QUEUED", "PENDING", "REQUESTED") > 0 ||
    countOf(statuses, "EXPECTED") > 0
    ? true
    : undefined;
}

const waitingField = (waiting: boolean | undefined): { readonly checksWaiting?: boolean } =>
  waiting === undefined ? {} : { checksWaiting: waiting };

function isReviewVerdict(reviewState: string | null): boolean {
  switch (reviewState?.toUpperCase()) {
    case "APPROVED":
    case "CHANGES_REQUESTED":
    case "DISMISSED":
      return true;
    default:
      return false;
  }
}

interface RemarkFields {
  readonly id: string;
  readonly lastEditedAt: string | null;
  readonly author: ActorFields | null;
  readonly body: string;
  readonly url: string | null;
  readonly isMinimized?: boolean;
}

// Hidden (minimized) remarks are left out, as github.com collapses them: a maintainer marked them
// spam, off-topic, or outdated, and they should not reach readers or agents.
function toComments(raw: {
  readonly comments: ReadonlyArray<RemarkFields & { readonly createdAt: string }>;
  readonly reviews: ReadonlyArray<
    RemarkFields & { readonly state: string; readonly submittedAt: string | null }
  >;
}): ReadonlyArray<PullRequestComment> {
  const issueComments = raw.comments
    .filter((comment) => !comment.isMinimized)
    .map((comment): PullRequestComment => ({
      id: comment.id,
      kind: "issue-comment",
      author: toActor(comment.author),
      body: comment.body ?? "",
      createdAt: comment.createdAt,
      editedAt: comment.lastEditedAt ?? null,
      url: trimmed(comment.url),
      path: null,
      reviewState: null,
    }));
  // Bodiless COMMENTED reviews only hold line comments read separately.
  const reviews = raw.reviews.flatMap((review): ReadonlyArray<PullRequestComment> => {
    const submittedAt = trimmed(review.submittedAt);
    const reviewState = trimmed(review.state);
    if (
      review.isMinimized ||
      submittedAt === null ||
      ((review.body ?? "").trim().length === 0 && !isReviewVerdict(reviewState))
    ) {
      return [];
    }
    return [
      {
        id: review.id,
        kind: "review",
        author: toActor(review.author),
        body: review.body ?? "",
        createdAt: submittedAt,
        editedAt: review.lastEditedAt ?? null,
        url: trimmed(review.url),
        path: null,
        reviewState,
      },
    ];
  });
  return [...issueComments, ...reviews].toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
}

function toListItem(raw: ListItemFields): GitHubPullRequestListItem {
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    author: toActor(raw.author),
    headBranch: raw.headRefName,
    baseBranch: raw.baseRefName,
    state: toState(raw),
    isDraft: raw.isDraft ?? false,
    mergeability: toMergeability(raw.mergeable),
    reviewDecision: toReviewDecisionWithReviews(raw.reviewDecision, raw.latestReviews),
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    reviewRequestLogins: toReviewRequestLogins(raw.reviewRequests),
    hasTeamReviewRequest: hasTeamReviewRequest(raw.reviewRequests),
    labels: toLabels(raw.labels),
    checksState: rollupChecksState(raw.statusCheckRollup),
  };
}

interface DetailFields extends ListItemFields {
  readonly isCrossRepository?: boolean | undefined;
  readonly headRepositoryOwner?: { readonly login: string } | null | undefined;
  readonly headRefOid?: string | null | undefined;
  readonly body?: string | undefined;
  readonly changedFiles?: number | undefined;
  readonly closedAt?: string | null | undefined;
  readonly autoMergeRequest?:
    | { readonly mergeMethod?: string | null | undefined }
    | null
    | undefined;
  readonly isInMergeQueue?: boolean | undefined;
  readonly mergeQueueEntry?: MergeQueueEntryFields | null | undefined;
}

function toDetail(raw: DetailFields): GitHubPullRequestDetail {
  return {
    ...toListItem(raw),
    ...(typeof raw.isCrossRepository === "boolean"
      ? { isCrossRepository: raw.isCrossRepository }
      : {}),
    headRepositoryOwner: trimmed(raw.headRepositoryOwner?.login),
    headSha: trimmed(raw.headRefOid),
    body: raw.body ?? "",
    changedFiles: raw.changedFiles ?? 0,
    mergedAt: trimmed(raw.mergedAt),
    closedAt: trimmed(raw.closedAt),
    checks: toChecks(raw.statusCheckRollup),
    ...autoMergeFields(raw),
  };
}

const decodeUnknownList = decodeJsonResult(Schema.Array(Schema.Unknown));
const decodeWorkflowRuns = decodeJsonResult(RawWorkflowRunsSchema);
const decodeFileEntry = Schema.decodeUnknownExit(RawPullRequestFileSchema);
const decodeRow = Schema.decodeUnknownExit(PullRequestRow);
const decodeLegacyRow = Schema.decodeUnknownExit(PullRequestRowLegacy);
const decodeRowDotCom = Schema.decodeUnknownExit(PullRequestRowDotCom);
const decodeRowChecks = Schema.decodeUnknownExit(PullRequestRowChecks);

/** Decode rows individually so one invalid node cannot blank the entire listing. */
const LenientRows = Schema.Struct({
  pageInfo: ListingPageInfo,
  nodes: Schema.NullOr(Schema.Array(Schema.Unknown)),
});

export const LenientPullRequestSearch = GraphQL.query(PullRequestSearch.name, {
  document: PullRequestSearch.document,
  variables: PullRequestSearch.variables,
  result: Schema.Struct({ search: LenientRows }),
});

export const LenientPullRequestSearchLegacy = GraphQL.query(PullRequestSearchLegacy.name, {
  document: PullRequestSearchLegacy.document,
  variables: PullRequestSearchLegacy.variables,
  result: Schema.Struct({ search: LenientRows }),
});

export const LenientPullRequestSearchWithStacks = GraphQL.query(PullRequestSearchWithStacks.name, {
  document: PullRequestSearchWithStacks.document,
  variables: PullRequestSearchWithStacks.variables,
  result: Schema.Struct({ search: LenientRows }),
});

export const LenientPullRequestSearchMoved = GraphQL.query(PullRequestSearchMoved.name, {
  document: PullRequestSearchMoved.document,
  variables: PullRequestSearchMoved.variables,
  result: Schema.Struct({
    search: LenientRows,
    moved: Schema.Struct({ nodes: LenientRows.fields.nodes }),
  }),
});

export const LenientPullRequestList = GraphQL.query(PullRequestList.name, {
  document: PullRequestList.document,
  variables: PullRequestList.variables,
  result: Schema.Struct({
    repository: Schema.NullOr(Schema.Struct({ pullRequests: LenientRows })),
  }),
});

export const LenientPullRequestListLegacy = GraphQL.query(PullRequestListLegacy.name, {
  document: PullRequestListLegacy.document,
  variables: PullRequestListLegacy.variables,
  result: Schema.Struct({
    repository: Schema.NullOr(Schema.Struct({ pullRequests: LenientRows })),
  }),
});

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

/** Count skipped invalid rows in rawCount to avoid ending pagination early. */
export function toPullRequestRows(
  connection:
    | { readonly pageInfo: PageInfoFields; readonly nodes: ReadonlyArray<unknown> | null }
    | null
    | undefined,
  legacy = false,
): {
  readonly rows: ReadonlyArray<{
    readonly item: GitHubPullRequestListItem;
    readonly repository: string | null;
  }>;
  readonly rawCount: number;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
} {
  const nodes = connection?.nodes ?? [];
  return {
    rows: nodes.flatMap((entry) => toRow(entry, legacy) ?? []),
    rawCount: nodes.length,
    hasNextPage: connection?.pageInfo.hasNextPage === true,
    endCursor: nextCursorOf(connection?.pageInfo),
  };
}

function toRow(
  entry: unknown,
  legacy: boolean,
): { readonly item: GitHubPullRequestListItem; readonly repository: string | null } | null {
  const decodedNode = legacy ? decodeLegacyRow(entry) : decodeRow(entry);
  if (!Exit.isSuccess(decodedNode)) return null;
  const node = decodedNode.value;
  const dotCom = decodeRowDotCom(entry);
  const stack = Exit.isSuccess(dotCom) ? toStackMembership(dotCom.value) : undefined;
  const checks = decodeRowChecks(entry);
  const rollup = Exit.isSuccess(dotCom)
    ? dotCom.value.statusCheckRollup
    : Exit.isSuccess(checks)
      ? nodesOf(checks.value.commits)[0]?.commit.statusCheckRollup
      : null;
  const reviewRequests = nodesOf(node.reviewRequests).flatMap(
    (request): ReadonlyArray<ReviewRequestFields> => {
      const reviewer = request.requestedReviewer;
      if (reviewer === null) return [];
      const login = "login" in reviewer ? trimmed(reviewer.login) : null;
      if (login !== null) return [{ login }];
      const slug = "slug" in reviewer ? trimmed(reviewer.slug) : null;
      return slug === null ? [] : [{ slug }];
    },
  );
  const item = toListItem({
    ...node,
    latestReviews: verdictReviewsOf(node),
    reviewRequests,
    labels: nodesOf(node.labels),
    statusCheckRollup: rollupStates([{ statusCheckRollup: rollup ?? null }]),
  });
  return {
    item: {
      nodeId: node.id,
      ...item,
      ...waitingField(
        item.checksState === "pending" ? hasOnlyWaitingChecks(rollup?.contexts) : undefined,
      ),
      ...(stack === undefined ? {} : { stack }),
    },
    repository: trimmed(node.repository.nameWithOwner),
  };
}

type RolledUp = { readonly statusCheckRollup: { readonly state: string } | null };

function rollupStates(nodes: ReadonlyArray<RolledUp>): ReadonlyArray<CheckFields> {
  return nodes.flatMap(({ statusCheckRollup }) => {
    const state = trimmed(statusCheckRollup?.state);
    return state === null ? [] : [{ state }];
  });
}

const commitRollupStates = (commits: {
  readonly nodes: ReadonlyArray<{ readonly commit: RolledUp } | null> | null;
}) => rollupStates(nodesOf(commits).map(({ commit }) => commit));

export interface GitHubPullRequestSearchItem extends GitHubPullRequestListItem {
  readonly repository: string;
}

export function toStackMembership(raw: {
  readonly stack?: {
    readonly number: number;
    readonly size: number;
    readonly baseRefName: string;
  } | null;
  readonly stackEntry?: { readonly position: number } | null;
}): PullRequestStackMembership | undefined {
  return raw.stack && raw.stackEntry
    ? {
        number: raw.stack.number,
        size: raw.stack.size,
        base: raw.stack.baseRefName,
        position: raw.stackEntry.position,
      }
    : undefined;
}

const REPOSITORY_PART = /^[A-Za-z0-9._-]+$/;

/** Invalid selectors can fail an entire aliased request, not just their own lookup. */
export function pullRequestLookup(changeRequest: {
  readonly repository: string;
  readonly number: number;
}): { readonly owner: string; readonly name: string; readonly number: number } | null {
  const [owner, name, ...rest] = changeRequest.repository.trim().split("/");
  if (rest.length > 0 || owner === undefined || name === undefined) return null;
  if (!REPOSITORY_PART.test(owner) || !REPOSITORY_PART.test(name)) return null;
  const { number } = changeRequest;
  return Number.isSafeInteger(number) && number > 0 && number <= 2_147_483_647
    ? { owner, name, number }
    : null;
}

export interface GitHubPullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly closedAt: string | null;
  readonly mergedAt: string | null;
  readonly updatedAt: string;
  readonly author: PullRequestActor | null;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly reviewDecision: PullRequestReviewDecision | null;
  /** Undefined when confirming an absent check requires another page. */
  readonly checksState: PullRequestChecksState | null | undefined;
  /** While `checksState` is pending: whether every unfinished check has yet to start, if known. */
  readonly checksWaiting?: boolean;
  readonly mergeability: PullRequestMergeability;
  /** Null means no stack; absent means not requested. */
  readonly stack?: PullRequestStackMembership | null;
}

// GitHub evaluates the test merge commit when it has a status, otherwise the PR head.
function checkedMergeCommit<A extends { readonly statusCheckRollup: unknown }>(pr: {
  readonly state?: string;
  readonly potentialMergeCommit?: A | null | undefined;
}) {
  return pr.state === "OPEN" && pr.potentialMergeCommit?.statusCheckRollup != null
    ? pr.potentialMergeCommit
    : null;
}

function linkedChecks(
  pr: LinkedPullRequest,
): Pick<GitHubPullRequestSummary, "checksState" | "checksWaiting"> {
  const source = checkedMergeCommit(pr) ?? pr;
  const checksState = rollupChecksState(rollupStates([source]));
  const contexts = source.statusCheckRollup?.contexts;
  if (checksState === "pending") {
    return { checksState, ...waitingField(hasOnlyWaitingChecks(contexts)) };
  }
  if (pr.state !== "OPEN" || pr.baseRef === null || checksState === "failing") {
    return { checksState };
  }
  if (pr.baseRef.rules?.pageInfo.hasNextPage) return { checksState: undefined };
  const reported = nodesOf(contexts).filter(
    (node) => node.__typename === "CheckRun" || node.__typename === "StatusContext",
  );
  if (missingRequiredChecks(pr.baseRef, reported).length === 0) return { checksState };
  // A rollup without its contexts cannot establish which required checks reported.
  if (source.statusCheckRollup !== null && contexts === undefined) return { checksState: null };
  if (contexts?.pageInfo.hasNextPage) return { checksState: undefined };
  return {
    checksState: "pending",
    // With no rollup nothing has reported, so the missing required check is all there is.
    ...waitingField(
      source.statusCheckRollup === null ? true : hasOnlyWaitingChecks(contexts, true),
    ),
  };
}

function commitChecks(
  commits: PullRequestCommitRollup["commits"],
): Pick<GitHubPullRequestSummary, "checksState" | "checksWaiting"> {
  const checksState = rollupChecksState(commitRollupStates(commits));
  const contexts = nodesOf(commits)[0]?.commit.statusCheckRollup?.contexts;
  return {
    checksState,
    ...waitingField(checksState === "pending" ? hasOnlyWaitingChecks(contexts) : undefined),
  };
}

export function toPullRequestSummary(
  pr:
    | LinkedPullRequest
    | (PullRequestSummaryFieldsBase & VerdictReviewFields & PullRequestCommitRollup),
): GitHubPullRequestSummary {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    headBranch: pr.headRefName,
    baseBranch: pr.baseRefName,
    state: toState(pr),
    isDraft: pr.isDraft,
    closedAt: trimmed(pr.closedAt),
    mergedAt: trimmed(pr.mergedAt),
    updatedAt: pr.updatedAt,
    author: toActor(pr.author),
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    reviewDecision: toReviewDecisionWithReviews(pr.reviewDecision, verdictReviewsOf(pr)),
    ...("commits" in pr ? commitChecks(pr.commits) : linkedChecks(pr)),
    mergeability: toMergeability(pr.mergeable),
    ...("stack" in pr ? { stack: toStackMembership(pr) ?? null } : {}),
  };
}

export interface GitHubPullRequestWatchFingerprint {
  readonly status: string;
  readonly remarks: string;
  readonly checksTruncated: boolean;
}

type EditedConnection = WatchedPullRequest["comments"] | WatchedPullRequest["reviews"];

const newestEdit = (connection: EditedConnection) =>
  (connection?.nodes ?? []).reduce(
    (newest, node) =>
      node?.lastEditedAt != null && node.lastEditedAt > newest ? node.lastEditedAt : newest,
    "",
  );

const stateCounts = (counts: StateCounts) =>
  (counts ?? [])
    .filter(({ count }) => count > 0)
    .map(({ state, count }) => `${state}:${count}`)
    .toSorted()
    .join(",");

export function toPullRequestWatchFingerprint(
  pr: WatchedPullRequest,
): GitHubPullRequestWatchFingerprint {
  const contexts = pr.commits.nodes?.[0]?.commit.statusCheckRollup?.contexts;
  return {
    checksTruncated: contexts?.pageInfo?.hasNextPage === true,
    status: [
      pr.state,
      pr.mergeable,
      pr.headRefOid,
      stateCounts(contexts?.checkRunCountsByState ?? null),
      stateCounts(contexts?.statusContextCountsByState ?? null),
      nodesOf(contexts)
        .flatMap((node) => (node.__typename === "CheckRun" ? [node.id] : []))
        .toSorted()
        .join(","),
      pr.mergeQueueRemovals?.filteredCount ?? 0,
    ].join(" "),
    remarks: [
      pr.comments.totalCount,
      newestEdit(pr.comments),
      pr.reviews?.totalCount ?? 0,
      newestEdit(pr.reviews),
      pr.reviewThreads.totalCount,
    ].join(" "),
  };
}

export interface GitHubPullRequestCore extends GitHubPullRequestDetail {
  readonly mergeQueueRemoval?: PullRequestMergeQueueRemoval;
  readonly maintainerCanModify: boolean;
  readonly canEditMaintainerEdits: boolean;
  readonly mergeCommitSha?: string | null;
  readonly mergedBy?: PullRequestActor | null;
  readonly reviewRequestTeams: ReadonlyArray<PullRequestActor>;
  readonly viewerAccess: GitHubViewerAccess & {
    readonly mergeCapabilities: PullRequestMergeCapabilities;
  };
  readonly comparison: GitHubBaseComparison | null;
  readonly checksTruncated: boolean;
  readonly checksMergeSha?: string;
  /** The head's workflow runs, when they came with the checks. Absent, they are still to be read. */
  readonly workflowRuns?: GitHubHeadWorkflowRuns | undefined;
}

export interface GitHubHeadWorkflowRuns {
  readonly awaitingApproval: boolean;
  readonly unfinished: ReadonlyArray<UnfinishedWorkflowRunRead>;
}

type CoreResult = PullRequestCore.Result | PullRequestCoreLegacy.Result;

type CoreRequestedReviewer = NonNullable<
  NonNullable<
    NonNullable<NonNullable<CoreResult["repository"]>["pullRequest"]>["reviewRequests"]
  >["nodes"]
>[number];

export function applyPullRequestMergeRules(
  capabilities: PullRequestMergeCapabilities,
  rules: PullRequestMergeRules | null | undefined,
): PullRequestMergeCapabilities {
  let { merge, squash, rebase } = capabilities;
  for (const { type, parameters } of nodesOf(rules)) {
    if (type === "REQUIRED_LINEAR_HISTORY") merge = false;
    if (parameters?.__typename !== "PullRequestParameters") continue;
    const { allowedMergeMethods } = parameters;
    if (allowedMergeMethods === null) continue;
    merge &&= allowedMergeMethods.includes("MERGE");
    squash &&= allowedMergeMethods.includes("SQUASH");
    rebase &&= allowedMergeMethods.includes("REBASE");
  }
  return { merge, squash, rebase };
}

export function toRepositoryMergeCapabilities(
  repository: RepositoryMergeMethods,
): PullRequestMergeCapabilities {
  return {
    merge: repository.mergeCommitAllowed,
    squash: repository.squashMergeAllowed,
    rebase: repository.rebaseMergeAllowed,
  };
}

export function toPullRequestCore(
  result: CoreResult,
  all?: { readonly contexts: ReadonlyArray<GitHubCheckContext>; readonly truncated: boolean },
): GitHubPullRequestCore | null {
  const repository = result.repository;
  const pr = repository?.pullRequest;
  if (repository == null || pr == null) return null;
  const merge = checkedMergeCommit(pr);
  const rollup = merge?.statusCheckRollup ?? nodesOf(pr.commits)[0]?.commit.statusCheckRollup;
  const contexts = rollup?.contexts;
  const checksTruncated = all?.truncated ?? contexts?.pageInfo.hasNextPage === true;
  const reported = all?.contexts ?? toCheckContexts(nodesOf(contexts));
  const missing =
    pr.state === "OPEN" && "mergeStateStatus" in pr && !checksTruncated
      ? missingRequiredChecks(pr.baseRef, reported)
      : [];
  const removal = "mergeQueueRemovals" in pr ? nodesOf(pr.mergeQueueRemovals).at(-1) : undefined;
  return {
    ...(removal === undefined || !("id" in removal)
      ? {}
      : {
          mergeQueueRemoval: {
            id: removal.id,
            removedAt: removal.createdAt,
            reason: trimmed(removal.reason),
          },
        }),
    reviewRequestTeams: nodesOf(pr.reviewRequests).flatMap(
      ({ requestedReviewer }) => toRequestedTeam(requestedReviewer) ?? [],
    ),
    ...toDetail({
      ...pr,
      latestReviews: [],
      reviewRequests: nodesOf(pr.reviewRequests).flatMap(
        ({ requestedReviewer }: NonNullable<CoreRequestedReviewer>) =>
          requestedReviewer === null
            ? []
            : [
                {
                  login: "login" in requestedReviewer ? requestedReviewer.login : null,
                  slug: "slug" in requestedReviewer ? requestedReviewer.slug : null,
                  name:
                    "teamName" in requestedReviewer
                      ? requestedReviewer.teamName
                      : "name" in requestedReviewer
                        ? requestedReviewer.name
                        : null,
                },
              ],
      ),
      labels: nodesOf(pr.labels),
      statusCheckRollup:
        rollup != null && contexts === undefined
          ? [
              {
                context: "Overall check status",
                ...(missing.length > 0 && rollup.state === "SUCCESS"
                  ? { state: null, placeholder: true }
                  : { state: rollup.state }),
                description:
                  "Individual checks are unavailable with the current GitHub credential.",
                targetUrl: `${pr.url}/checks`,
              },
            ]
          : [...reported, ...missing],
    }),
    headRepositoryNameWithOwner: trimmed(pr.headRepository?.nameWithOwner),
    maintainerCanModify: pr.maintainerCanModify,
    canEditMaintainerEdits:
      pr.state === "OPEN" &&
      pr.isCrossRepository &&
      pr.viewerDidAuthor &&
      pr.headRepositoryOwner?.__typename === "User" &&
      pr.headRepository !== null &&
      pr.headRef !== null,
    mergeCommitSha: trimmed(pr.mergeCommit?.oid),
    mergedBy: toActor(pr.mergedBy),
    viewerAccess: {
      canWrite: toCanWrite(repository.viewerPermission),
      approvalAdvisory:
        repository.viewerPermission === "READ" || repository.viewerPermission === "TRIAGE",
      canDeleteBranch: toCanWrite(pr.headRepository?.viewerPermission) && pr.headRef !== null,
      canTriage: toCanTriage(repository.viewerPermission),
      ...toPullRequestViewerFields(pr),
      ...("mergeStateStatus" in pr
        ? { canMergeNow: IMMEDIATELY_MERGEABLE.has(pr.mergeStateStatus) }
        : { mergeOnlyUpdate: true }),
      mergeCapabilities: toRepositoryMergeCapabilities(repository),
      autoMergeAllowed: repository.autoMergeAllowed,
    },
    comparison:
      pr.state !== "OPEN" || !("viewerCanUpdateBranch" in pr) || pr.baseRef?.compare == null
        ? null
        : {
            behindBy: pr.baseRef.compare.behindBy,
            viewerCanUpdate: pr.viewerCanUpdateBranch,
          },
    checksTruncated,
    ...(merge == null ? {} : { checksMergeSha: merge.oid }),
  };
}

export interface GitHubWorkflowRunPage {
  readonly runs: ReadonlyArray<GitHubWorkflowRunApproval>;
  readonly rawCount: number;
}

export function decodeWorkflowRunsJson(
  raw: string,
): Result.Result<GitHubWorkflowRunPage, DecodeFailure> {
  const decoded = decodeWorkflowRuns(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  return Result.succeed({
    runs: decoded.success.workflow_runs.map((run) => ({
      pullRequestNumbers: run.pull_requests?.map((pr) => pr.number) ?? [],
      id: run.id,
      name: trimmed(run.name) ?? `Workflow run ${run.id}`,
      url: trimmed(run.html_url),
    })),
    rawCount: decoded.success.workflow_runs.length,
  });
}

// Approval-gated runs (action_required) are read separately as action-required checks.
const UNFINISHED_WORKFLOW_RUN_STATUSES = new Set([
  "requested",
  "queued",
  "pending",
  "waiting",
  "in_progress",
]);

export const workflowRunIdOf = (url: string | null) =>
  url?.match(/\/actions\/runs\/(\d+)(?:\/|$)/)?.[1] ?? null;

/** Workflow runs GitHub has not finished, which may have no check runs on the head yet. */
export function decodeUnfinishedWorkflowRunsJson(
  raw: string,
): Result.Result<ReadonlyArray<UnfinishedWorkflowRunRead>, DecodeFailure> {
  const decoded = decodeWorkflowRuns(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  return Result.succeed(
    decoded.success.workflow_runs
      .filter((run) => UNFINISHED_WORKFLOW_RUN_STATUSES.has(run.status ?? ""))
      .map((run) => ({
        pullRequestNumbers: run.pull_requests?.map((pr) => pr.number) ?? [],
        id: run.id,
        name: trimmed(run.name) ?? `Workflow run ${run.id}`,
        url: trimmed(run.html_url),
        status: "pending" as const,
        ...(run.status === "in_progress" ? {} : { waiting: true }),
        ...(run.status === "waiting" && run.node_id ? { waitingNodeId: run.node_id } : {}),
      })),
  );
}

/**
 * The same runs from the check suites of the head commit. Undefined unless the suites are complete
 * and name every run: GitHub withholds a run from a credential that cannot read Actions.
 */
export function toHeadWorkflowRuns(
  result: PullRequestCheckContexts.Result,
): GitHubHeadWorkflowRuns | undefined {
  const suites = nodesOf(result.repository?.pullRequest?.commits)[0]?.commit.checkSuites;
  const nodes = nodesOf(suites);
  if (suites == null || nodes.length !== suites.totalCount) return undefined;
  const unfinished: UnfinishedWorkflowRunRead[] = [];
  let awaitingApproval = false;
  for (const { status, conclusion, workflowRun: run } of nodes) {
    if (run === null) return undefined;
    awaitingApproval ||= conclusion === "ACTION_REQUIRED";
    if (!UNFINISHED_WORKFLOW_RUN_STATUSES.has(status.toLowerCase())) continue;
    const id = Number(workflowRunIdOf(run.url));
    if (!Number.isSafeInteger(id) || id <= 0) return undefined;
    unfinished.push({
      pullRequestNumbers: [],
      id,
      name: trimmed(run.workflow.name) ?? `Workflow run ${id}`,
      url: run.url,
      status: "pending",
      ...(status === "IN_PROGRESS" ? {} : { waiting: true }),
      ...(status === "WAITING" ? { waitingNodeId: run.id } : {}),
    });
  }
  return { awaitingApproval, unfinished };
}

export interface GitHubPullRequestChecksRead extends Pick<
  GitHubPullRequestCore,
  | "state"
  | "headSha"
  | "headBranch"
  | "headRepositoryOwner"
  | "isCrossRepository"
  | "checks"
  | "workflowRuns"
  | "checksMergeSha"
> {}

/** Null when one page of checks does not tell the whole story. */
export function toPullRequestChecksRead(
  result: PullRequestChecks.Result,
): GitHubPullRequestChecksRead | null {
  const pr = result.repository?.pullRequest;
  const page = toPullRequestCheckContextsPage(result);
  if (pr == null || page === null || page.truncated || pr.baseRef?.rules?.pageInfo.hasNextPage)
    return null;
  const missing = pr.state === "OPEN" ? missingRequiredChecks(pr.baseRef, page.contexts) : [];
  return {
    state: toState(pr),
    headSha: page.headSha,
    ...(page.mergeSha === null ? {} : { checksMergeSha: page.mergeSha }),
    headBranch: pr.headRefName,
    headRepositoryOwner: trimmed(pr.headRepositoryOwner?.login),
    isCrossRepository: pr.isCrossRepository,
    checks: toChecks([...page.contexts, ...missing]),
    workflowRuns: toHeadWorkflowRuns(result),
  };
}

/** Jobs held for reviewers, by the node ID of each run that waits on nothing else. */
export function toJobsAwaitingReview(result: WaitingWorkflowRuns.Result) {
  return new Map(
    nodesOf(result).flatMap((run) => {
      if (run.__typename !== "WorkflowRun") return [];
      const waiting = run.checkSuite.checkRuns;
      const jobs = nodesOf(waiting);
      return jobs.length > 0 &&
        jobs.length === waiting?.totalCount &&
        jobs.every(hasDeploymentReviewers)
        ? [[run.id, jobs] as const]
        : [];
    }),
  );
}

export function toPullRequestHeads(result: PullRequestHeads.Result): {
  readonly heads: ReadonlyArray<GitHubPullRequestHead>;
  readonly nextCursor: string | null;
} {
  const connection = result.repository?.pullRequests;
  return {
    heads: nodesOf(connection).map((pullRequest) => ({
      number: pullRequest.number,
      headSha: pullRequest.headRefOid,
      isCrossRepository: pullRequest.isCrossRepository,
      headRepositoryOwner: trimmed(pullRequest.headRepositoryOwner?.login),
    })),
    nextCursor: nextCursorOf(connection?.pageInfo),
  };
}

export interface GitHubPullRequestActivityPage {
  readonly nonMergeCommitIds: ReadonlyArray<string>;
  readonly author?: PullRequestActor | null;
  readonly commits?: ReadonlyArray<PullRequestCommit>;
  readonly remarks: ReadonlyArray<PullRequestComment>;
  readonly nextCommentsCursor: string | null;
  readonly nextReviewsCursor: string | null;
}

export function toPullRequestActivityPage(
  result: PullRequestActivity.Result | PullRequestActivityLegacy.Result,
): GitHubPullRequestActivityPage | null {
  const pr = result.repository?.pullRequest;
  if (pr == null) return null;
  return {
    nonMergeCommitIds: nodesOf(pr.commits).flatMap(({ commit }) =>
      commit.parents.totalCount > 1 ? [] : [commit.id],
    ),
    ...(pr.author === undefined ? {} : { author: toActor(pr.author) }),
    ...(pr.commits === undefined
      ? {}
      : {
          commits: nodesOf(pr.commits).map(({ commit }) => ({
            oid: commit.oid,
            messageHeadline: commit.messageHeadline,
            committedDate: commit.committedDate,
            authors: nodesOf(commit.authors).flatMap((author) => toCommitActor(author) ?? []),
          })),
        }),
    remarks: toComments({ comments: nodesOf(pr.comments), reviews: nodesOf(pr.reviews) }),
    nextCommentsCursor: nextCursorOf(pr.comments?.pageInfo),
    nextReviewsCursor: nextCursorOf(pr.reviews?.pageInfo),
  };
}

export function toPullRequestCommitStats(result: PullRequestCommitStats.Result) {
  return new Map(
    (result.nodes ?? []).flatMap((commit) =>
      commit?.__typename === "Commit"
        ? [
            [
              commit.oid,
              {
                additions: Math.max(0, commit.additions),
                deletions: Math.max(0, commit.deletions),
                ...(commit.changedFilesIfAvailable === null
                  ? {}
                  : { changedFiles: Math.max(0, commit.changedFilesIfAvailable) }),
              },
            ] as const,
          ]
        : [],
    ),
  );
}

/** A check context as the rollup reports it; opaque outside this module. */
export type GitHubCheckContext = CheckFields;

function toCheckContexts(nodes: ReadonlyArray<CheckContext>): ReadonlyArray<GitHubCheckContext> {
  return nodes.map((check) =>
    check.__typename === "CheckRun"
      ? {
          ...check,
          workflowName: check.checkSuite.workflowRun?.workflow.name ?? null,
          workflowRun: check.checkSuite.workflowRun,
        }
      : check,
  );
}

export function toPullRequestCheckContextsPage(
  result: PullRequestCheckContexts.Result | PullRequestCheckContextsLegacy.Result | CoreResult,
): {
  readonly headSha: string;
  readonly baseBranch: string;
  readonly mergeSha: string | null;
  readonly contexts: ReadonlyArray<GitHubCheckContext>;
  readonly nextCursor: string | null;
  readonly truncated: boolean;
} | null {
  const pr = result.repository?.pullRequest;
  if (pr == null) return null;
  const merge = "state" in pr ? checkedMergeCommit(pr) : null;
  const contexts = (merge?.statusCheckRollup ?? pr.commits.nodes?.[0]?.commit.statusCheckRollup)
    ?.contexts;
  return {
    headSha: pr.headRefOid,
    baseBranch: pr.baseRefName,
    mergeSha: merge?.oid ?? null,
    contexts: toCheckContexts(nodesOf(contexts)),
    nextCursor: nextCursorOf(contexts?.pageInfo),
    truncated: contexts?.pageInfo.hasNextPage === true,
  };
}

export interface GitHubReviewThreadComments {
  readonly comments: ReadonlyArray<PullRequestComment>;
  readonly dismissalsByReviewId: ReadonlyMap<string, string>;
  readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
  readonly commentCount: number;
  readonly truncated: boolean;
  readonly reviewThreadsTruncated: boolean;
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  /** Of issue comments and reviews, and of every remark whose reactors could be named. */
  readonly reactionsById: ReadonlyMap<string, ReadonlyArray<PullRequestReaction>>;
  readonly editedAtById: ReadonlyMap<string, string>;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly avatarsByLogin: ReadonlyMap<string, string>;
  readonly botLogins: ReadonlySet<string>;
  readonly viewer: { readonly canUpdate: boolean; readonly didAuthor: boolean };
}

export interface GitHubReviewThreadEntry {
  readonly thread: PullRequestReviewThread;
  readonly commentCount: number;
  readonly nextCommentCursor: string | null;
}

export interface GitHubReviewThreadPage {
  readonly threads: ReadonlyArray<GitHubReviewThreadEntry>;
  readonly nextCursor: string | null;
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  readonly reactionsById: ReadonlyMap<string, ReadonlyArray<PullRequestReaction>>;
  readonly editedAtById: ReadonlyMap<string, string>;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly avatarsByLogin: ReadonlyMap<string, string>;
  readonly botLogins: ReadonlySet<string>;
  readonly viewer: { readonly canUpdate: boolean; readonly didAuthor: boolean };
  readonly dismissalsByReviewId: ReadonlyMap<string, string>;
  readonly nextDismissalCursor: string | null;
}

export function reviewThreadConversation(
  threads: ReadonlyArray<PullRequestReviewThread>,
): ReadonlyArray<PullRequestComment> {
  return threads.flatMap((thread) =>
    thread.comments.map((comment): PullRequestComment => ({
      id: comment.id,
      kind: "review-comment",
      author: comment.author,
      body: comment.body,
      createdAt: comment.createdAt,
      editedAt: comment.editedAt ?? null,
      url: comment.url,
      path: thread.path,
      reviewState: null,
      reactions: comment.reactions ?? [],
    })),
  );
}

function toDismissalEntries(
  connection: ReviewThreadsPullRequest["reviewDismissals"] | undefined,
): Map<string, string> {
  const entries = new Map<string, string>();
  for (const node of nodesOf(connection)) {
    if (!("dismissalMessage" in node)) continue;
    const reviewId = trimmed(node.review?.id);
    const message = trimmed(node.dismissalMessage);
    if (reviewId !== null && message !== null) entries.set(reviewId, message);
  }
  return entries;
}

export function toReviewDismissalsPage(result: ReviewDismissals.Result): {
  readonly dismissalsByReviewId: ReadonlyMap<string, string>;
  readonly nextCursor: string | null;
} | null {
  const items = result.repository?.pullRequest?.timelineItems;
  if (items === undefined) return null;
  return {
    dismissalsByReviewId: toDismissalEntries(items),
    nextCursor: nextCursorOf(items.pageInfo),
  };
}

function toThreadComment(
  comment: ThreadComment | ConversationComment,
  viewer: string | null,
): PullRequestThreadComment {
  const reviewUrl = "pullRequestReview" in comment ? trimmed(comment.pullRequestReview?.url) : null;
  return {
    id: comment.id,
    author: toActor(comment.author),
    body: comment.body,
    createdAt: comment.createdAt,
    editedAt: comment.lastEditedAt,
    url: trimmed(comment.url),
    ...(reviewUrl === null ? {} : { reviewUrl }),
    ...("reactionGroups" in comment
      ? { reactions: toReactions(comment.reactionGroups, viewer) }
      : {}),
  };
}

type ReviewThreadsPullRequest = NonNullable<
  NonNullable<ReviewThreads.Result["repository"]>["pullRequest"]
>;

/** A page of threads and the people commenting on them, whichever query carried it. */
function toReviewThreadEntries(
  threads: ReviewThreadPage | ConversationThreads,
  viewer: string | null,
) {
  const threadNodes = nodesOf(threads);
  const entries = threadNodes.flatMap((thread): ReadonlyArray<GitHubReviewThreadEntry> => {
    const path = thread.path || null;
    const id = trimmed(thread.id);
    const loaded = nodesOf(thread.comments);
    // Hidden comments are left out, as in `toComments`; a thread with none left is dropped.
    const comments = loaded.filter((comment) => !comment.isMinimized);
    if (path === null || id === null || comments.length === 0) return [];
    return [
      {
        thread: {
          id,
          path,
          // Outdated threads lose their diff line; list them without a line anchor.
          line: thread.line !== null && thread.line > 0 ? thread.line : null,
          side: thread.diffSide.toUpperCase() === "LEFT" ? "left" : "right",
          isResolved: thread.isResolved,
          isOutdated: thread.isOutdated,
          comments: comments.map((comment) => toThreadComment(comment, viewer)),
        },
        commentCount: thread.comments.totalCount - (loaded.length - comments.length),
        nextCommentCursor: nextCursorOf(thread.comments.pageInfo),
      },
    ];
  });
  return {
    entries,
    nextCursor: nextCursorOf(threads.pageInfo),
    authors: threadNodes.flatMap((thread) =>
      nodesOf(thread.comments).map((comment) => comment.author),
    ),
  };
}

function collectActors(raws: ReadonlyArray<ActorFields | null | undefined>) {
  const avatarsByLogin = new Map<string, string>();
  const botLogins = new Set<string>();
  for (const raw of raws) {
    const login = trimmed(raw?.login);
    const avatarUrl = trimmed(raw?.avatarUrl);
    if (login !== null && avatarUrl !== null) avatarsByLogin.set(login, avatarUrl);
    if (login !== null && toActor(raw)?.isBot) botLogins.add(login);
  }
  return { avatarsByLogin, botLogins };
}

export function toLaterReviewThreadPage(
  result: ReviewThreadPages.Result,
): Pick<GitHubReviewThreadPage, "threads" | "nextCursor" | "avatarsByLogin" | "botLogins"> | null {
  const threads = result.repository?.pullRequest?.reviewThreads;
  if (threads === undefined) return null;
  const { entries, nextCursor, authors } = toReviewThreadEntries(
    threads,
    trimmed(result.viewer.login),
  );
  return { threads: entries, nextCursor, ...collectActors(authors) };
}

export function toReviewThreadPage(
  result: ReviewThreads.Result | ReviewThreadsLegacy.Result,
): GitHubReviewThreadPage | null {
  const pullRequest = result.repository?.pullRequest;
  if (pullRequest == null) return null;
  const viewer = trimmed(result.viewer.login);
  const page = toReviewThreadEntries(pullRequest.reviewThreads, viewer);
  const requestedReviewers = nodesOf(pullRequest.reviewRequests).map(
    (node): ActorFields | null => node.requestedReviewer,
  );
  // Someone whose review was hidden is not listed as a reviewer.
  const latestReviews = nodesOf(pullRequest.latestReviews).filter(
    (node) => !("isMinimized" in node && node.isMinimized),
  );
  const comments = nodesOf(pullRequest.comments);
  const reviews = nodesOf(pullRequest.reviews);
  const { avatarsByLogin, botLogins } = collectActors([
    pullRequest.author,
    ...comments.map((node) => node.author),
    ...reviews.map((node) => node.author),
    ...requestedReviewers,
    ...latestReviews.map((node) => node.author),
    ...page.authors,
  ]);
  const reviewers = new Map<string, PullRequestActor>();
  for (const raw of [...requestedReviewers, ...latestReviews.map((node) => node.author)]) {
    const actor = toActor(raw) ?? toRequestedTeam(raw);
    if (actor !== null && !reviewers.has(actor.login)) reviewers.set(actor.login, actor);
  }
  const reactionsById = new Map<string, ReadonlyArray<PullRequestReaction>>();
  const editedAtById = new Map<string, string>();
  for (const node of [...comments, ...reviews]) {
    const id = trimmed(node.id);
    if (id === null) continue;
    const editedAt = trimmed(node.lastEditedAt);
    if (editedAt !== null) editedAtById.set(id, editedAt);
    const reactions = toReactions(node.reactionGroups, viewer);
    if (reactions.length > 0) reactionsById.set(id, reactions);
  }
  return {
    threads: page.entries,
    nextCursor: page.nextCursor,
    reactions: toReactions(pullRequest.reactionGroups, viewer),
    reactionsById,
    editedAtById,
    reviewers: [...reviewers.values()],
    avatarsByLogin,
    botLogins,
    viewer: toPullRequestViewerFields(pullRequest),
    dismissalsByReviewId: toDismissalEntries(pullRequest.reviewDismissals),
    nextDismissalCursor: nextCursorOf(pullRequest.reviewDismissals.pageInfo),
  };
}

export function toConversationPage(
  result: PullRequestConversation.Result | PullRequestConversationLegacy.Result,
) {
  const pr = result.repository?.pullRequest;
  if (pr == null) return null;
  return {
    missingCursor: [pr.comments, pr.reviews, pr.reviewThreads, pr.reviewDismissals].some(
      (connection) => connection?.pageInfo.hasNextPage && !trimmed(connection.pageInfo.endCursor),
    ),
    remarks: toComments({ comments: nodesOf(pr.comments), reviews: nodesOf(pr.reviews) }),
    threads: pr.reviewThreads ? toReviewThreadEntries(pr.reviewThreads, null).entries : [],
    dismissals: toDismissalEntries(pr.reviewDismissals),
    commentsAfter: nextCursorOf(pr.comments?.pageInfo),
    reviewsAfter: nextCursorOf(pr.reviews?.pageInfo),
    threadsAfter: nextCursorOf(pr.reviewThreads?.pageInfo),
    dismissalsAfter: nextCursorOf(pr.reviewDismissals?.pageInfo),
  };
}

export function reviewBody(comment: PullRequestComment, dismissals: ReadonlyMap<string, string>) {
  // GitHub stores dismissal reasons on timeline events. Some bot reviews contain only HTML comments.
  return comment.kind === "review" &&
    comment.reviewState?.toUpperCase() === "DISMISSED" &&
    comment.body.replace(/<!--[\s\S]*?-->/g, "").trim().length === 0
    ? (dismissals.get(comment.id) ?? comment.body)
    : comment.body;
}

export function toReviewThreadCommentsPage(
  result: ReviewThreadComments.Result | ConversationThreadComments.Result,
): {
  readonly belongsToPullRequest: boolean;
  readonly comments: ReadonlyArray<PullRequestThreadComment>;
  readonly hiddenCount: number;
  readonly nextCursor: string | null;
} {
  const viewer = "viewer" in result ? trimmed(result.viewer.login) : null;
  const thread = result.node?.__typename === "PullRequestReviewThread" ? result.node : null;
  const pullRequestId = result.repository?.pullRequest?.id;
  const loaded = nodesOf(thread?.comments);
  const comments = loaded.filter((comment) => !comment.isMinimized);
  return {
    belongsToPullRequest: pullRequestId !== undefined && pullRequestId === thread?.pullRequest.id,
    comments: comments.map((comment) => toThreadComment(comment, viewer)),
    hiddenCount: loaded.length - comments.length,
    nextCursor: nextCursorOf(thread?.comments.pageInfo),
  };
}

/** States in which `gh pr merge --auto` merges at once instead of arming auto-merge. */
export const IMMEDIATELY_MERGEABLE: ReadonlySet<string> = new Set([
  "CLEAN",
  "HAS_HOOKS",
  "UNSTABLE",
]);

/**
 * GitHub answers null only to a GitHub App installation, and no API says what an installation
 * may do, so null is granted and GitHub refuses whatever the app was not given.
 */
export function toCanWrite(viewerPermission: string | null | undefined): boolean {
  if (viewerPermission === null) return true;
  switch (viewerPermission?.trim().toUpperCase()) {
    case "ADMIN":
    case "MAINTAIN":
    case "WRITE":
      return true;
    default:
      return false;
  }
}

function toCanTriage(viewerPermission: string | null | undefined): boolean {
  return viewerPermission?.trim().toUpperCase() === "TRIAGE" || toCanWrite(viewerPermission);
}

export interface GitHubBaseComparison {
  readonly behindBy: number | null;
  readonly viewerCanUpdate: boolean;
}

/** assignableUsers avoids push/read:org requirements. Keep requested outsiders/apps removable. */
export function toReviewerCandidates(
  result: ReviewerCandidates.Result | ReviewerCandidatesLegacy.Result,
  query?: string,
): PullRequestReviewerCandidateList | null {
  const repository = result.repository;
  if (repository == null) return null;
  const pullRequest = repository.pullRequest;
  const author = trimmed(pullRequest?.author?.login);
  const candidates = new Map<string, PullRequestReviewerCandidate>();
  for (const { requestedReviewer: raw } of nodesOf(pullRequest?.reviewRequests)) {
    if (raw === null) continue;
    const slug = "slug" in raw ? trimmed(raw.slug) : null;
    const id = slug ?? ("login" in raw ? trimmed(raw.login) : null);
    if (id === null) continue;
    candidates.set(`${slug === null ? "user" : "team"} ${id}`, {
      id,
      kind: slug === null ? "user" : "team",
      // Match reviewer rows' org/slug so requests can be withdrawn.
      login: slug === null ? id : (trimmed("combinedSlug" in raw ? raw.combinedSlug : null) ?? id),
      name: trimmed("teamName" in raw ? raw.teamName : "name" in raw ? raw.name : null),
      avatarUrl: trimmed(
        "teamAvatarUrl" in raw ? raw.teamAvatarUrl : "avatarUrl" in raw ? raw.avatarUrl : null,
      ),
      isRequested: true,
    });
  }
  const hostMatches = new Set<string>();
  for (const node of nodesOf(repository.assignableUsers)) {
    const login = trimmed(node.login);
    if (login !== null) hostMatches.add(login);
    if (login === null || login === author || candidates.has(`user ${login}`)) continue;
    candidates.set(`user ${login}`, {
      id: login,
      kind: "user",
      login,
      name: trimmed(node.name),
      avatarUrl: trimmed(node.avatarUrl),
      isRequested: false,
    });
  }
  return {
    candidates: [...candidates.values()].filter(
      (candidate) => !query?.trim() || (candidate.kind === "user" && hostMatches.has(candidate.id)),
    ),
    truncated: repository.assignableUsers.pageInfo.hasNextPage,
  };
}

const ReviewerRequestSchema = Schema.Struct({
  reviewers: Schema.Array(Schema.String),
  team_reviewers: Schema.Array(Schema.String),
});

export function buildReviewerRequest(
  reviewers: ReadonlyArray<{ readonly id: string; readonly kind: PullRequestReviewerKind }>,
): typeof ReviewerRequestSchema.Type {
  return {
    reviewers: reviewers.flatMap((reviewer) => (reviewer.kind === "user" ? [reviewer.id] : [])),
    team_reviewers: reviewers.flatMap((reviewer) =>
      reviewer.kind === "team" ? [reviewer.id] : [],
    ),
  };
}

/** Keep applied labels removable even when absent from the repository page. */
export function toLabelCandidates(
  result: LabelCandidates.Result,
): PullRequestLabelCandidateList | null {
  const repository = result.repository;
  if (repository == null) return null;
  const applied = new Set(
    nodesOf(repository.pullRequest?.labels).flatMap((label) => trimmed(label.name) ?? []),
  );
  const candidates = new Map<string, PullRequestLabelCandidate>();
  for (const node of nodesOf(repository.labels)) {
    const name = trimmed(node.name);
    if (name === null) continue;
    candidates.set(name, {
      name,
      color: trimmed(node.color),
      description: trimmed(node.description),
      isApplied: applied.has(name),
    });
  }
  const missing = [...applied].filter((name) => !candidates.has(name));
  return {
    candidates: [
      ...missing.map((name) => ({ name, color: null, description: null, isApplied: true })),
      ...candidates.values(),
    ],
    truncated: repository.labels?.pageInfo.hasNextPage === true,
  };
}

export function toRepositoryLabels(
  result: RepositoryLabels.Result,
): { readonly items: ReadonlyArray<PullRequestLabel>; readonly truncated: boolean } | null {
  const repository = result.repository;
  if (repository == null) return null;
  return {
    items: nodesOf(repository.labels).flatMap((node) => {
      const name = trimmed(node.name);
      return name === null ? [] : [{ name, color: trimmed(node.color) }];
    }),
    truncated: repository.labels?.pageInfo.hasNextPage === true,
  };
}

export function toRepositoryAuthors(
  result: RepositoryAuthors.Result,
): { readonly items: ReadonlyArray<PullRequestActor>; readonly truncated: boolean } | null {
  const repository = result.repository;
  if (repository == null) return null;
  return {
    items: nodesOf(repository.mentionableUsers).flatMap((node) => {
      const login = trimmed(node.login);
      return login === null
        ? []
        : [{ login, name: trimmed(node.name), avatarUrl: trimmed(node.avatarUrl) }];
    }),
    truncated: repository.mentionableUsers.pageInfo.hasNextPage,
  };
}

/** The `search` string for {@link toRepositoryReferences}; a numeric query searches recent items. */
export function referenceSearchQuery(repository: string, query: string | undefined): string {
  const text = query?.trim() ?? "";
  const titled = text.length === 0 || /^\d+$/.test(text) ? [] : [`in:title ${searchPhrase(text)}`];
  return [`repo:${repository}`, ...titled, "sort:updated-desc"].join(" ");
}

/** Quote user text so GitHub cannot interpret it as qualifiers that widen the listing. */
export function searchPhrase(query: string): string {
  return `"${query.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

type ReferenceNode =
  | ReferenceCandidate
  | NonNullable<NonNullable<RepositoryReferences.Result["search"]["nodes"]>[number]>;

function toReferenceCandidate(node: ReferenceNode): PullRequestReferenceCandidate | null {
  if (node.__typename === "Issue") {
    return {
      reference: `#${node.number}`,
      kind: "issue",
      number: node.number,
      title: node.title,
      state: node.issueState === "OPEN" ? "open" : "closed",
    };
  }
  if (node.__typename === "PullRequest") {
    return {
      reference: `#${node.number}`,
      kind: "change-request",
      number: node.number,
      title: node.title,
      state:
        node.pullRequestState === "OPEN"
          ? "open"
          : node.pullRequestState === "MERGED"
            ? "merged"
            : "closed",
    };
  }
  return null;
}

export function toRepositoryReferences(result: RepositoryReferences.Result): {
  readonly items: ReadonlyArray<PullRequestReferenceCandidate>;
  readonly truncated: boolean;
} {
  const exact = result.repository?.issueOrPullRequest;
  const nodes = [...(exact == null ? [] : [exact]), ...nodesOf(result.search)];
  return {
    items: nodes.flatMap((node) => {
      const candidate = toReferenceCandidate(node);
      return candidate === null ? [] : [candidate];
    }),
    truncated: result.search.pageInfo.hasNextPage,
  };
}

export function buildLabelRequest(labels: ReadonlyArray<string>): {
  readonly labels: ReadonlyArray<string>;
} {
  return { labels };
}

export interface GitHubViewerAccess {
  readonly autoMergeAllowed: boolean;
  readonly canWrite: boolean;
  readonly canDeleteBranch?: boolean;
  readonly canTriage: boolean;
  readonly canUpdate: boolean;
  readonly didAuthor: boolean;
  /** Permitted and update needed; false also covers current branches. Absent if unread. */
  readonly canUpdateBranch?: boolean;
  readonly mergeOnlyUpdate?: boolean;
  /** Detail-only readiness; omitted by the lightweight action permission read. */
  readonly canMergeNow?: boolean;
  readonly approvalAdvisory?: boolean;
  readonly headSha?: string | undefined;
}

export function toViewerPermissions(
  result: ViewerPermissions.Result | SubjectPermissions.Result,
): GitHubViewerAccess | null {
  const repository = result.repository;
  if (repository == null) return null;
  return {
    autoMergeAllowed: repository.autoMergeAllowed,
    canWrite: toCanWrite(repository.viewerPermission),
    canDeleteBranch: toCanWrite(repository.pullRequest?.headRepository?.viewerPermission),
    canTriage: toCanTriage(repository.viewerPermission),
    ...toPullRequestViewerFields(repository.pullRequest),
    headSha: repository.pullRequest?.headRefOid,
  };
}

export type GitHubDiffFile = typeof RawPullRequestFileSchema.Type & {
  readonly before?: TreeEntry | null;
  readonly after?: TreeEntry | null;
};

function filePage(
  entries: ReadonlyArray<unknown>,
  revisions?: { oldRef: string; headRef: string },
) {
  const files = entries.flatMap((entry) => {
    const file = decodeFileEntry(entry);
    return Exit.isSuccess(file)
      ? [{ ...file.value, status: file.value.status?.trim().toLowerCase() ?? null }]
      : [];
  });
  return { files, rawCount: entries.length, revisions };
}

export const decodePullRequestFilesJson = (raw: string) =>
  Result.map(decodeUnknownList(raw), filePage);

const decodeCommitFiles = decodeJsonResult(
  Schema.Struct({
    files: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
    sha: Schema.optional(Schema.String),
    parents: Schema.optional(Schema.Array(Schema.Struct({ sha: Schema.String }))),
  }),
);

export const decodeCommitFilesJson = (raw: string) =>
  Result.map(decodeCommitFiles(raw), (commit) =>
    filePage(commit.files ?? [], {
      oldRef: commit.parents?.[0]?.sha ?? "",
      headRef: commit.sha ?? "",
    }),
  );

const blob = (entry: TreeEntry | null | undefined) =>
  entry?.object?.__typename === "Blob" ? entry.object : null;

/** The files API omits diff --git headers; assemble them for unified-patch viewers. */
export function toFilesPatch(files: ReadonlyArray<GitHubDiffFile>) {
  const sections: string[] = [];
  const omittedFileStats: PullRequestOmittedFileStat[] = [];
  let truncated = false;
  for (const value of files) {
    const hunks = value.patch ?? "";
    const { status, before, after } = value;
    const oldMode = before?.mode.toString(8);
    const newMode = after?.mode.toString(8);
    const modeChanged = oldMode && newMode && oldMode !== newMode;
    const sameBlob = before != null && before.oid === after?.oid;
    const binary = !hunks && !sameBlob && (blob(before)?.isBinary || blob(after)?.isBinary);
    const additions = value.additions ?? 0;
    const deletions = value.deletions ?? 0;
    // GitHub sometimes reports 0/0 even for withheld text. A mode change alone only
    // accounts for the missing hunks when both revisions point to the same blob.
    const changed =
      additions + deletions > 0 ||
      (status === "modified" && !(modeChanged && sameBlob)) ||
      (status === "renamed" && before && after && !sameBlob) ||
      (status === "added" && blob(after)?.byteSize !== 0) ||
      (status === "removed" && blob(before)?.byteSize !== 0);
    if (!hunks && !binary && changed) {
      truncated = true;
      omittedFileStats.push({ path: value.filename, additions, deletions });
    }
    const oldPath =
      status === "renamed" ? value.previous_filename || value.filename : value.filename;
    const from = status === "added" ? "/dev/null" : quoteGitPatchPath(`a/${oldPath}`);
    const to = status === "removed" ? "/dev/null" : quoteGitPatchPath(`b/${value.filename}`);
    const header = [
      `diff --git ${quoteGitPatchPath(`a/${oldPath}`)} ${quoteGitPatchPath(`b/${value.filename}`)}`,
      ...(status === "added" ? [`new file mode ${newMode ?? "100644"}`] : []),
      ...(status === "removed" ? [`deleted file mode ${oldMode ?? "100644"}`] : []),
      ...(modeChanged ? [`old mode ${oldMode}`, `new mode ${newMode}`] : []),
      ...(status === "renamed"
        ? [
            // The files API has no similarity score; Pierre needs this header to keep the rename.
            `similarity index ${binary || hunks || changed ? 0 : 100}%`,
            `rename from ${quoteGitPatchPath(oldPath)}`,
            `rename to ${quoteGitPatchPath(value.filename)}`,
          ]
        : []),
      ...(binary ? [`Binary files ${from} and ${to} differ`] : [`--- ${from}`, `+++ ${to}`]),
    ].join("\n");
    sections.push(hunks.length === 0 ? `${header}\n` : `${header}\n${hunks.replace(/\n?$/, "\n")}`);
  }
  return {
    patch: sections.join(""),
    truncated,
    omittedFileStats,
  };
}

export interface GitHubPullRequestFilesViewedPage {
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly state: PullRequestFileViewedState;
  }>;
  readonly nextCursor: string | null;
}

function toFileViewedState(raw: string): PullRequestFileViewedState {
  switch (raw.trim().toUpperCase()) {
    case "VIEWED":
      return "viewed";
    case "DISMISSED":
      return "dismissed";
    default:
      return "unviewed";
  }
}

export function toPullRequestFilesViewedPage(
  result: PullRequestFilesViewed.Result,
): GitHubPullRequestFilesViewedPage {
  const files = result.repository?.pullRequest?.files;
  return {
    files: nodesOf(files).flatMap((node) =>
      node.path.length === 0
        ? []
        : [{ path: node.path, state: toFileViewedState(node.viewerViewedState) }],
    ),
    nextCursor: nextCursorOf(files?.pageInfo),
  };
}

export interface GitHubPullRequestFileStat {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface GitHubPullRequestFileStatsPage {
  readonly files: ReadonlyArray<GitHubPullRequestFileStat>;
  readonly nextCursor: string | null;
}

export function toPullRequestFileStatsPage(
  result: PullRequestFileStats.Result,
): GitHubPullRequestFileStatsPage {
  const files = result.repository?.pullRequest?.files;
  return {
    files: nodesOf(files).flatMap(({ path, additions, deletions }) =>
      path.length === 0 ? [] : [{ path, additions, deletions }],
    ),
    nextCursor: nextCursorOf(files?.pageInfo),
  };
}

const RawStackPullRequestSchema = Schema.Struct({
  title: Schema.optional(Schema.String),
  draft: Schema.optional(Schema.Boolean),
  number: Schema.Int,
  head: Schema.Struct({ ref: Schema.String, sha: Schema.optional(Schema.String) }),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawStackSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Union([Schema.Int, Schema.String]))),
  number: Schema.Int,
  node_id: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.String,
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  base: Schema.Union([Schema.String, Schema.Struct({ ref: Schema.String })]),
  pull_requests: Schema.Array(RawStackPullRequestSchema),
});

const decodeStacks = decodeJsonResult(Schema.Array(RawStackSchema));

export interface GitHubPullRequestStackLayer {
  readonly title?: string;
  readonly isDraft?: boolean;
  readonly headSha?: string;
  readonly number: number;
  readonly headBranch: string;
  readonly state: PullRequestState;
}

export interface GitHubPullRequestStack {
  readonly id: string;
  readonly number: number;
  readonly url: string;
  readonly base: string;
  readonly layers: ReadonlyArray<GitHubPullRequestStackLayer>;
}

export function decodePullRequestStacksJson(
  raw: string,
): Result.Result<GitHubPullRequestStack | null, DecodeFailure> {
  const decoded = decodeStacks(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const stack = decoded.success[0];
  if (stack === undefined) return Result.succeed(null);
  return Result.succeed({
    id: stack.id == null ? (trimmed(stack.node_id) ?? String(stack.number)) : String(stack.id),
    number: stack.number,
    url: trimmed(stack.html_url) ?? stack.url,
    base: typeof stack.base === "string" ? stack.base : stack.base.ref,
    layers: stack.pull_requests.map((pullRequest) => ({
      ...(pullRequest.title === undefined ? {} : { title: pullRequest.title }),
      ...(pullRequest.draft === undefined ? {} : { isDraft: pullRequest.draft }),
      ...(pullRequest.head.sha === undefined ? {} : { headSha: pullRequest.head.sha }),
      number: pullRequest.number,
      headBranch: pullRequest.head.ref,
      state: toState({ state: pullRequest.state, mergedAt: pullRequest.merged_at }),
    })),
  });
}
