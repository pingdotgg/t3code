import { isCommitSha, normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import {
  diffFileSection,
  truncateLongDiffLines,
} from "@t3tools/source-control-core/server/diffFileRevisions";
import * as Array from "effect/Array";
import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import { KnownWorkflowRuns, makeChecksRevalidator } from "./gitHubConditionalChecks.ts";
import { runGitHubStackAction, type GitHubStackActionError } from "./githubStackActions.ts";
import {
  linkGitHubPullRequestStack,
  type GitHubStackBranchedError,
  type GitHubStackTooTallError,
} from "./githubStackLink.ts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { GraphQLClient, GraphQLClientError, GraphQLGroup, GraphQLResolver } from "effect/graphql";
import { HttpClient } from "effect/http";
import * as RequestResolver from "effect/RequestResolver";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  resolvePullRequestAuthorFilter,
  PositiveInt,
  PullRequestMergeMethod,
  TrimmedNonEmptyString,
  type PullRequestAction,
  type PullRequestStackHead,
  type PullRequestActor,
  type PullRequestReferenceCandidate,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestFileViewed,
  type PullRequestInvolvement,
  type PullRequestListFilters,
  type PullRequestListState,
  type PullRequestMergeCapabilities,
  type PullRequestOmittedFileStat,
  type PullRequestReactionContent,
  type PullRequestReviewCommentDraft,
  type PullRequestDraftCommentLink,
  type PullRequestReviewVerdict,
  type PullRequestReviewerCandidateList,
  type PullRequestReviewerKind,
  type PullRequestLabel,
  type PullRequestLabelCandidateList,
  type PullRequestThreadCommentsResult,
  type PullRequestUpdateMethod,
  type PullRequestPreview,
} from "@t3tools/contracts";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubPullRequestEvents from "./gitHubPullRequestEvents.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import {
  PullRequestBatchesGraphQLGroup,
  type NodesPullRequest,
} from "./pullRequestBatches.graphql.ts";
import {
  PullRequestMutationsGraphQLGroup,
  type PullRequestActionSummary,
} from "./pullRequestMutations.graphql.ts";
import {
  PullRequestActionState,
  PullRequestActionStateEnterprise,
  PullRequestCore,
  PullRequestCoreEnterprise,
  PullRequestReadsGraphQLGroup,
  type PullRequestMergeRules,
  type RepositoryMergeMethods,
} from "./pullRequestReads.graphql.ts";
import { PullRequestReviewsGraphQLGroup } from "./pullRequestReviews.graphql.ts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  applyPullRequestMergeRules,
  buildReviewSubmission,
  gitHubPendingReviewCommentUrl,
  buildReviewerRequest,
  decodeCommitFilesJson,
  pullRequestChecksFromContexts,
  decodeWorkflowRunsJson,
  decodeUnfinishedWorkflowRunsJson,
  type GitHubPullRequestCore,
  type GitHubPullRequestFileStat,
  type GitHubPullRequestWatchFingerprint,
  isSubjectOfPullRequest,
  LenientPullRequestList,
  LenientPullRequestSearch,
  LenientPullRequestSearchWithStacks,
  pageRows,
  pullRequestLookup,
  toLabelCandidates,
  toRepositoryAuthors,
  toRepositoryReferences,
  referenceSearchQuery,
  searchPhrase,
  toRepositoryLabels,
  toRepositoryMergeCapabilities,
  toPullRequestActivityPage,
  toPullRequestActionSummary,
  toPullRequestCommitStats,
  toPullRequestCheckContextsPage,
  toPullRequestCore,
  toPullRequestFilesViewedPage,
  toPullRequestFileStatsPage,
  toPullRequestHeads,
  toPullRequestNodeId,
  toPullRequestPreview,
  toPullRequestRows,
  toPullRequestSummary,
  toPullRequestWatchFingerprint,
  toReviewDismissalsPage,
  toReviewerCandidates,
  toReviewThreadCommentsPage,
  toLaterReviewThreadPage,
  toReviewThreadPage,
  toStackMembership,
  toViewerPermissions,
  decodePullRequestFilesJson,
  decodePullRequestStacksJson,
  buildLabelRequest,
  PULL_REQUEST_SEARCH_MAX_ROWS,
  gitHubReactionContent,
  reviewThreadConversation,
  reviewBody,
  toConversationPage,
  type GitHubPullRequestActivity,
  type GitHubPullRequestActivityPage,
  type GitHubWorkflowRunPage,
  type GitHubPullRequestListItem,
  type GitHubPullRequestSearchItem,
  type GitHubPullRequestStack,
  type GitHubReviewThreadComments,
  type GitHubWorkflowRunApproval,
  type GitHubReviewThreadEntry,
  type GitHubReviewThreadPage,
  type GitHubViewerAccess,
  IMMEDIATELY_MERGEABLE,
} from "./gitHubPullRequestJson.ts";
import {
  gitHubActionsJobId,
  tailLogLines,
  type ProviderAcrossListCursor,
  type ProviderChangeRequestActivity,
  type ProviderRemarkCursor,
  type ProviderChangeRequestSummary,
  type ProviderCheckLog,
  type ProviderArtifacts,
  type ProviderArtifactsInput,
  type ProviderCheckReference,
  type ProviderCheckRerun,
  type ProviderListCursor,
} from "@t3tools/source-control-core/server/PullRequestProvider";

export class GitHubPullRequestReadError extends Schema.TaggedError<GitHubPullRequestReadError>()(
  "GitHubPullRequestReadError",
  {
    cwd: Schema.String,
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `GitHub returned an unreadable ${this.operation} response.`;
  }
}

export class GitHubViewerLoginUnavailableError extends Schema.TaggedError<GitHubViewerLoginUnavailableError>()(
  "GitHubViewerLoginUnavailableError",
  {
    cwd: Schema.String,
  },
) {
  override get message(): string {
    return "GitHub returned no login for the authenticated account.";
  }
}

export class GitHubDiffCursorError extends Schema.TaggedError<GitHubDiffCursorError>()(
  "GitHubDiffCursorError",
  {
    cwd: Schema.String,
  },
) {
  override get message(): string {
    return "The diff cursor was not one this pull request handed out.";
  }
}

export class GitHubDiffCommitError extends Schema.TaggedError<GitHubDiffCommitError>()(
  "GitHubDiffCommitError",
  {
    cwd: Schema.String,
  },
) {
  override get message(): string {
    return "The named commit was not a commit sha.";
  }
}

export class GitHubDiffRevisionsUnavailableError extends Schema.TaggedError<GitHubDiffRevisionsUnavailableError>()(
  "GitHubDiffRevisionsUnavailableError",
  {
    cwd: Schema.String,
    number: Schema.Int,
    commit: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.commit === undefined
      ? `Pull request #${this.number} reported no usable base and head revisions.`
      : `Commit ${this.commit} reported no usable revisions for this file.`;
  }
}

export class GitHubDiffFileContentsUnavailableError extends Schema.TaggedError<GitHubDiffFileContentsUnavailableError>()(
  "GitHubDiffFileContentsUnavailableError",
  {
    cwd: Schema.String,
    path: Schema.String,
    reason: Schema.Literals(["oversized", "binary"]),
  },
) {
  override get message(): string {
    return this.reason === "oversized"
      ? `The diff file '${this.path}' exceeds the 1 MB expansion limit.`
      : `The diff file '${this.path}' is binary.`;
  }
}

export class GitHubRepositorySelectorError extends Schema.TaggedError<GitHubRepositorySelectorError>()(
  "GitHubRepositorySelectorError",
  {
    cwd: Schema.String,
    operation: Schema.String,
  },
) {
  override get message(): string {
    return "A repository was named that GitHub cannot address.";
  }
}

export class GitHubSubjectScopeError extends Schema.TaggedError<GitHubSubjectScopeError>()(
  "GitHubSubjectScopeError",
  {
    cwd: Schema.String,
    operation: Schema.String,
  },
) {
  override get message(): string {
    return "The named subject did not belong to the named pull request.";
  }
}

export class GitHubWorkflowApprovalRefusedError extends Schema.TaggedError<GitHubWorkflowApprovalRefusedError>()(
  "GitHubWorkflowApprovalRefusedError",
  {
    cwd: Schema.String,
    number: Schema.Int,
    reason: Schema.Literals(["head-list-truncated", "head-not-unique", "run-list-truncated"]),
    observedCount: Schema.Int,
    limit: Schema.Int,
  },
) {
  override get message(): string {
    if (this.reason === "head-list-truncated") {
      return `GitHub returned more than ${this.limit} pull requests for this head branch.`;
    }
    if (this.reason === "head-not-unique") {
      return `The head revision matched ${this.observedCount} pull requests instead of uniquely matching #${this.number}.`;
    }
    return `GitHub returned more than ${this.limit} workflow runs awaiting approval.`;
  }
}

export class GitHubWorkflowApprovalHeadUnavailableError extends Schema.TaggedError<GitHubWorkflowApprovalHeadUnavailableError>()(
  "GitHubWorkflowApprovalHeadUnavailableError",
  {
    cwd: Schema.String,
    number: Schema.Int,
  },
) {
  override get message(): string {
    return `GitHub did not report a complete head revision for #${this.number}.`;
  }
}

export class GitHubWorkflowApprovalHeadChangedError extends Schema.TaggedError<GitHubWorkflowApprovalHeadChangedError>()(
  "GitHubWorkflowApprovalHeadChangedError",
  {
    cwd: Schema.String,
    number: Schema.Int,
  },
) {
  override get message(): string {
    return `The head revision of #${this.number} changed before its workflows could be approved.`;
  }
}

export class GitHubBranchDeletionRefusedError extends Schema.TaggedError<GitHubBranchDeletionRefusedError>()(
  "GitHubBranchDeletionRefusedError",
  {
    number: Schema.Int,
    reason: Schema.Literals([
      "open-pr",
      "stack",
      "source-unavailable",
      "unsafe-branch",
      "head-changed",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "open-pr":
        return `Close or merge pull request #${this.number} before deleting its source branch.`;
      case "stack":
        return "Branch deletion is not supported for a stack.";
      case "source-unavailable":
        return `GitHub did not report a complete source branch for pull request #${this.number}.`;
      case "unsafe-branch":
        return "The source branch is a default or base branch and cannot be deleted here.";
      case "head-changed":
        return "The source branch has new commits and was not deleted.";
    }
  }
}

class GitHubMergeMethodUnavailableError extends Schema.TaggedError<GitHubMergeMethodUnavailableError>()(
  "GitHubMergeMethodUnavailableError",
  {
    branch: Schema.String,
    requested: Schema.optional(PullRequestMergeMethod),
    allowed: Schema.Array(PullRequestMergeMethod),
  },
) {
  override get message(): string {
    if (this.allowed.length === 0) return `No merge method is allowed for ${this.branch}.`;
    return `The ${this.requested} merge method is unavailable for ${this.branch}. Allowed methods: ${this.allowed.join(", ")}.`;
  }
}

export class GitHubMergeHeadError extends Schema.TaggedError<GitHubMergeHeadError>()(
  "GitHubMergeHeadError",
  {
    number: Schema.Int,
    reason: Schema.Literals(["unconfirmed", "changed"]),
  },
) {
  override get message(): string {
    return this.reason === "unconfirmed"
      ? `Confirm the head of pull request #${this.number} before overriding merge requirements.`
      : `Pull request #${this.number} has new commits. Refresh before merging.`;
  }
}

export type GitHubPullRequestApiError =
  | GitHubBranchDeletionRefusedError
  | GitHubMergeMethodUnavailableError
  | GitHubMergeHeadError
  | GitHubStackActionError
  | GitHubStackBranchedError
  | GitHubStackTooTallError
  | GitHubRequestPolicy.GitHubApiError
  | GitHubPullRequestReadError
  | GitHubDiffCursorError
  | GitHubDiffCommitError
  | GitHubDiffRevisionsUnavailableError
  | GitHubDiffFileContentsUnavailableError
  | GitHubRepositorySelectorError
  | GitHubSubjectScopeError
  | GitHubWorkflowApprovalRefusedError
  | GitHubWorkflowApprovalHeadUnavailableError
  | GitHubWorkflowApprovalHeadChangedError
  | SourceControlRateLimit.SourceControlRateLimitPausedError
  | GitHubViewerLoginUnavailableError;

const isGraphQlClientError = (error: unknown): error is GraphQLClientError.GraphQLClientError =>
  GraphQLClientError.isGraphQLClientError(error);

const { isNotFoundOnly } = GitHubGraphQlClient;
const decodeAttachmentRepository = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ id: PositiveInt })),
);
const decodeAttachmentAsset = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ url: TrimmedNonEmptyString })),
);

const isGitHubApiResponseError = Schema.is(GitHubRequestPolicy.GitHubApiResponseError);

const isGitHubServerError = (error: unknown): boolean =>
  isGitHubApiResponseError(error) && error.status >= 500;

const isMissingPullRef = ({ path, type }: GraphQLClientError.GraphQLError): boolean =>
  type === "NOT_FOUND" && path?.join(".") === "repository.pullRequest.baseRef.compare";

const isIndex = (segment: unknown) =>
  typeof segment === "number" && Number.isInteger(segment) && segment >= 0;

const isRefusedRequestedReviewer = ({ path, type }: GraphQLClientError.GraphQLError) =>
  type === "FORBIDDEN" &&
  path?.length === 6 &&
  path[0] === "repository" &&
  path[1] === "pullRequest" &&
  path[2] === "reviewRequests" &&
  path[3] === "nodes" &&
  isIndex(path[4]) &&
  path[5] === "requestedReviewer";

// GitHub can deny access to the whole connection or to each check while still exposing the rollup.
const isRefusedCheckContext = ({ path, type, message }: GraphQLClientError.GraphQLError) =>
  type === "FORBIDDEN" &&
  (message === "Resource not accessible by personal access token" ||
    message === "Resource not accessible by integration") &&
  (path?.length === 8 || (path?.length === 10 && path[8] === "nodes" && isIndex(path[9]))) &&
  path[0] === "repository" &&
  path[1] === "pullRequest" &&
  path[2] === "commits" &&
  path[3] === "nodes" &&
  isIndex(path[4]) &&
  path[5] === "commit" &&
  path[6] === "statusCheckRollup" &&
  path[7] === "contexts";

const isRefusedRequestedReviewersOnly = (error: unknown): boolean =>
  isGraphQlClientError(error) &&
  error.reason._tag === "ResponseError" &&
  error.reason.status === 200 &&
  // A missing pull ref can come along; the retried read tolerates it.
  error.reason.errors.every(
    (graphQlError) => isMissingPullRef(graphQlError) || isRefusedRequestedReviewer(graphQlError),
  );

const isRefusedCheckContexts = <E>(
  error: E,
): error is E &
  GraphQLClientError.GraphQLClientError & { readonly reason: GraphQLClientError.ResponseError } =>
  isGraphQlClientError(error) &&
  error.reason._tag === "ResponseError" &&
  (error.reason.status === 200 || error.reason.status === 403) &&
  error.reason.errors.some(isRefusedCheckContext) &&
  error.reason.errors.every(
    (entry) =>
      isRefusedCheckContext(entry) || isRefusedRequestedReviewer(entry) || isMissingPullRef(entry),
  );

const isMissingPullRefOnly = <E>(
  error: E,
): error is E &
  GraphQLClientError.GraphQLClientError & { readonly reason: GraphQLClientError.ResponseError } =>
  isGraphQlClientError(error) &&
  error.reason._tag === "ResponseError" &&
  error.reason.status === 200 &&
  error.reason.errors.every(isMissingPullRef);

/**
 * GitHub can lack `refs/pull/<number>/head` for a pull request it otherwise answers, and then
 * fails only the comparison against it. The rest of that answer stands, its comparison unknown.
 */
const toleratingMissingPullRef =
  <A, R2>(decode: (data: unknown) => Effect.Effect<A, Schema.SchemaError, R2>) =>
  <E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(isMissingPullRefOnly, (error) =>
        decode(error.reason.data).pipe(Effect.mapError(() => error)),
      ),
    );
const decodePullRequestCore = Schema.decodeUnknownEffect(PullRequestCore.result);
const decodePullRequestCoreEnterprise = Schema.decodeUnknownEffect(
  PullRequestCoreEnterprise.result,
);
const decodePullRequestActionState = Schema.decodeUnknownEffect(PullRequestActionState.result);
const decodePullRequestActionStateEnterprise = Schema.decodeUnknownEffect(
  PullRequestActionStateEnterprise.result,
);

/** A large pull request can produce a multi-megabyte patch; past this it is truncated. */
const DIFF_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const WITHHELD_FILE_DIFF_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
// Withheld files are mostly minified bundles; megabyte lines would freeze the client's layout.
const WITHHELD_FILE_MAX_LINE_LENGTH = 1_000;
const DIFF_TIMEOUT = Duration.seconds(60);
const DIFF_FILE_MAX_OUTPUT_BYTES = 1024 * 1024;

const LIST_STATES: Record<PullRequestListState, ReadonlyArray<"OPEN" | "CLOSED" | "MERGED">> = {
  all: ["OPEN", "CLOSED", "MERGED"],
  open: ["OPEN"],
  closed: ["CLOSED", "MERGED"],
  merged: ["MERGED"],
};

interface GitHubPullRequestListPage<Item = GitHubPullRequestListItem> {
  readonly items: ReadonlyArray<Item>;
  readonly rawCount: number;
  readonly endCursor: string | null;
}

/**
 * Pages of up to a hundred until `rows` have arrived, `enough` holds, or GitHub has no more.
 * Each page asks for only the rows still missing, so the last one does not overshoot.
 */
const collect = Effect.fn("GitHubPullRequestApi.collect")(function* <Item, E>(
  rows: number,
  page: (after: string | null, rows: number) => Effect.Effect<GitHubPullRequestListPage<Item>, E>,
  enough: (items: ReadonlyArray<Item>) => boolean = () => false,
) {
  const countRows = (pages: ReadonlyArray<GitHubPullRequestListPage<Item>>) =>
    pages.reduce((total, read) => total + read.rawCount, 0);
  const pages: GitHubPullRequestListPage<Item>[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  let truncated = false;
  while (true) {
    const read: GitHubPullRequestListPage<Item> = yield* page(after, rows - countRows(pages));
    pages.push(read);
    const next = read.endCursor;
    if (next === null) break;
    // `truncated` also covers a cursor GitHub repeated before `rows` arrived.
    if (seen.has(next) || countRows(pages) >= rows || enough(pages.flatMap((read) => read.items))) {
      truncated = true;
      break;
    }
    seen.add(next);
    after = next;
  }
  return {
    items: pages.flatMap((read) => read.items),
    rawCount: countRows(pages),
    truncated,
  };
});

const PULL_REQUEST_FALLBACK_MAX_ROWS = 1_000;

// Larger pages make GitHub drop patches and report those files as 0/0.
const DIFF_FILES_PAGE_SIZE = 30;
const FILES_VIEWED_MAX_PAGES = 30;
const FILES_VIEWED_PER_REQUEST = 25;

const NODE_ID_CACHE_CAPACITY = 128;

const REVIEW_THREAD_PAGES = 10;
const CHECK_CONTEXT_PAGES = 10;

function trackCursors(start: string | null = null) {
  const seen = new Set([start]);
  return (next: string | null) => {
    if (next === null) return false;
    if (seen.has(next)) return true;
    seen.add(next);
    return false;
  };
}

function threadConversation(
  entries: ReadonlyArray<GitHubReviewThreadEntry>,
  cursor: string | null,
) {
  const reviewThreads = entries.map((entry) => ({
    ...entry.thread,
    commentCount: entry.commentCount,
    ...(entry.nextCommentCursor === null ? {} : { nextCommentsCursor: entry.nextCommentCursor }),
  }));
  return {
    comments: reviewThreadConversation(reviewThreads),
    reviewThreads,
    commentCount: entries.reduce((total, entry) => total + entry.commentCount, 0),
    truncated: cursor !== null || entries.some((entry) => entry.nextCommentCursor !== null),
    reviewThreadsTruncated: cursor !== null,
  };
}

export interface GitHubPullRequestListBatch {
  readonly items: ReadonlyArray<GitHubPullRequestListItem>;
  readonly truncated: boolean;
  /** False for unsearchable pages returned in `gh` order. */
  readonly continues: boolean;
}

export interface GitHubPullRequestStat {
  readonly repository: string;
  readonly number: number;
  readonly additions: number;
  readonly deletions: number;
}

/** Four parallel batches of 25 took ~2.1s; one batch of 100 took ~5.2s. */
const STAT_ALIASES_PER_REQUEST = 25;
// Cache checks stagger reads across scheduler ticks; allow time to batch.
const SUMMARY_BATCH_WINDOW = "10 millis";

export interface GitHubPullRequestSearchBatch {
  readonly items: ReadonlyArray<GitHubPullRequestSearchItem>;
  readonly truncated: boolean;
}

export interface GitHubPullRequestDiffSlice {
  readonly patch: string;
  /** Hunks were withheld within this slice. */
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  readonly omittedFileStats?: ReadonlyArray<PullRequestOmittedFileStat>;
  readonly withheldFilesReadable?: boolean;
}

export interface GitHubPullRequestFilesViewed {
  readonly files: ReadonlyArray<PullRequestFileViewed>;
  readonly truncated: boolean;
}

export interface GitHubPullRequestFileStats {
  readonly files: ReadonlyArray<GitHubPullRequestFileStat>;
  readonly truncated: boolean;
}

export class GitHubPullRequestApi extends Context.Service<
  GitHubPullRequestApi,
  {
    readonly withVerifiedCredential: <A, E, R>(
      input: { readonly cwd: string; readonly host: string; readonly repository?: string },
      use: (identity: {
        readonly accountId: string;
        readonly viewer: string;
        readonly credentialFingerprint: string;
      }) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | GitHubPullRequestApiError, R>;
    readonly getRoutingIdentity: (input: {
      readonly cwd: string;
      readonly host: string;
    }) => Effect.Effect<
      { readonly accountId: string; readonly viewer: string },
      GitHubPullRequestApiError
    >;
    readonly getViewerLogin: (input: {
      readonly cwd: string;
      readonly host: string;
    }) => Effect.Effect<string, GitHubPullRequestApiError>;

    readonly listPullRequests: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly state: PullRequestListState;
      readonly involvement: PullRequestInvolvement;
      readonly viewer: string;
      readonly limit: number;
      readonly query?: string | undefined;
      readonly cursor?: ProviderListCursor | undefined;
      readonly filters?: PullRequestListFilters | undefined;
    }) => Effect.Effect<GitHubPullRequestListBatch, GitHubPullRequestApiError>;

    readonly searchPullRequests: (input: {
      readonly cwd: string;
      readonly host: string;
      readonly repositories: ReadonlyArray<string>;
      readonly state: PullRequestListState;
      readonly involvement: PullRequestInvolvement;
      readonly viewer: string;
      readonly limit: number;
      readonly query?: string | undefined;
      readonly cursor?: ProviderAcrossListCursor | undefined;
      readonly filters?: PullRequestListFilters | undefined;
    }) => Effect.Effect<GitHubPullRequestSearchBatch, GitHubPullRequestApiError>;

    readonly listMergeability: (input: {
      readonly cwd: string;
      readonly host: string;
      readonly ids: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<NodesPullRequest>, GitHubPullRequestApiError>;

    readonly listPullRequestStats: (input: {
      readonly cwd: string;
      readonly host: string;
      readonly changeRequests: ReadonlyArray<{
        readonly repository: string;
        readonly number: number;
      }>;
    }) => Effect.Effect<ReadonlyArray<GitHubPullRequestStat>, GitHubPullRequestApiError>;

    readonly getPullRequestSummary: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<ProviderChangeRequestSummary, GitHubPullRequestApiError>;
    /** Null triggers a full watch read when GitHub gives no answer. */
    readonly getPullRequestWatchFingerprint: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubPullRequestWatchFingerprint | null, GitHubPullRequestApiError>;
    readonly pullRequestEvents: Effect.Success<typeof GitHubPullRequestEvents.make>;

    readonly revalidateChecks: Effect.Success<typeof makeChecksRevalidator>;

    readonly getPullRequestDetail: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubPullRequestCore, GitHubPullRequestApiError>;

    readonly getPullRequestPreview: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<
      Omit<PullRequestPreview, "projectId" | "repository">,
      GitHubPullRequestApiError
    >;

    readonly listWorkflowRunsRequiringApproval: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly headSha: string;
      readonly headBranch: string;
      readonly headRepositoryOwner: string;
      readonly isCrossRepository: boolean;
    }) => Effect.Effect<ReadonlyArray<GitHubWorkflowRunApproval>, GitHubPullRequestApiError>;

    /** The head's workflow runs that have not finished, the latest 100. */
    readonly listUnfinishedWorkflowRuns: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly headSha: string;
    }) => Effect.Effect<ReadonlyArray<GitHubWorkflowRunApproval>, GitHubPullRequestApiError>;

    readonly getPullRequestStack: (input: {
      readonly cwd: string;
      readonly includeDetails?: boolean;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubPullRequestStack | null, GitHubPullRequestApiError>;

    /** Null when nothing open sits below it to stack on, or the host has no stacks. */
    readonly linkPullRequestStack: (input: {
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubPullRequestStack | null, GitHubPullRequestApiError>;

    readonly getPullRequestArtifacts: (
      input: ProviderArtifactsInput,
    ) => Effect.Effect<ProviderArtifacts, GitHubPullRequestApiError>;

    readonly getPullRequestConversation: (
      input: {
        readonly cwd: string;
        readonly repository: string;
        readonly host: string;
        readonly number: number;
      },
      cursor?: ProviderRemarkCursor,
    ) => Effect.Effect<ProviderChangeRequestActivity, GitHubPullRequestApiError>;

    readonly getPullRequestActivity: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubPullRequestActivity, GitHubPullRequestApiError>;

    readonly getPullRequestDiff: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly cursor?: string | undefined;
      readonly commit?: string | undefined;
      readonly path?: string | undefined;
    }) => Effect.Effect<GitHubPullRequestDiffSlice, GitHubPullRequestApiError>;

    readonly getPullRequestDiffFileContents: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly commit?: string | undefined;
      readonly changeType: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
      readonly oldPath: string;
      readonly newPath: string;
    }) => Effect.Effect<
      { readonly oldContents: string; readonly newContents: string },
      GitHubPullRequestApiError
    >;

    readonly getPullRequestFilesViewed: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubPullRequestFilesViewed, GitHubPullRequestApiError>;

    readonly getPullRequestFileStats: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubPullRequestFileStats, GitHubPullRequestApiError>;

    /**
     * GitHub takes a single path per mutation, so a burst is batched with aliases into one
     * document rather than one subprocess per press.
     */
    readonly setPullRequestFilesViewed: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly files: ReadonlyArray<{ readonly path: string; readonly viewed: boolean }>;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly listReviewThreadComments: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubReviewThreadComments, GitHubPullRequestApiError>;

    readonly getReviewThreadComments: (
      input: {
        readonly cwd: string;
        readonly repository: string;
        readonly host: string;
        readonly number: number;
        readonly threadId: string;
        readonly cursor: string;
      },
      mode?: "conversation",
    ) => Effect.Effect<PullRequestThreadCommentsResult, GitHubPullRequestApiError>;

    readonly getViewerAccess: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly allowReserve?: boolean | undefined;
    }) => Effect.Effect<GitHubViewerAccess, GitHubPullRequestApiError>;

    readonly listReviewerCandidates: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly query?: string | undefined;
    }) => Effect.Effect<PullRequestReviewerCandidateList, GitHubPullRequestApiError>;

    readonly setReviewerRequest: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly reviewers: ReadonlyArray<{
        readonly id: string;
        readonly kind: PullRequestReviewerKind;
      }>;
      readonly requested: boolean;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly listLabelCandidates: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<PullRequestLabelCandidateList, GitHubPullRequestApiError>;

    readonly listRepositoryLabels: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly query?: string | undefined;
    }) => Effect.Effect<
      { readonly items: ReadonlyArray<PullRequestLabel>; readonly truncated: boolean },
      GitHubPullRequestApiError
    >;

    readonly searchRepositoryAuthors: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly query?: string | undefined;
    }) => Effect.Effect<
      { readonly items: ReadonlyArray<PullRequestActor>; readonly truncated: boolean },
      GitHubPullRequestApiError
    >;

    readonly searchRepositoryReferences: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly query?: string | undefined;
    }) => Effect.Effect<
      {
        readonly items: ReadonlyArray<PullRequestReferenceCandidate>;
        readonly truncated: boolean;
      },
      GitHubPullRequestApiError
    >;

    readonly setLabels: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly labels: ReadonlyArray<string>;
      readonly applied: boolean;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly readCheckLogs: (input: {
      readonly host: string;
      readonly repository: string;
      readonly checks: ReadonlyArray<ProviderCheckReference>;
      readonly tailLines: number;
    }) => Effect.Effect<ReadonlyArray<ProviderCheckLog>, GitHubPullRequestApiError>;
    readonly rerunChecks: (input: {
      readonly host: string;
      readonly repository: string;
      readonly checks: ReadonlyArray<ProviderCheckReference>;
    }) => Effect.Effect<ReadonlyArray<ProviderCheckRerun>, GitHubPullRequestApiError>;
    readonly runPullRequestAction: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly action: PullRequestAction;
      readonly stackNumber?: number;
      readonly expectedStackHeads?: ReadonlyArray<PullRequestStackHead>;
      readonly expectedHeadSha?: string;
      readonly removeAgentCreditsOnMerge?: boolean;
      readonly mergeMethod?: PullRequestMergeMethod;
      readonly adminOverride?: boolean;
      readonly updateMethod?: PullRequestUpdateMethod;
    }) => Effect.Effect<ProviderChangeRequestSummary | void, GitHubPullRequestApiError>;

    readonly commentOnPullRequest: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly body: string;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly uploadAttachment: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly path: string;
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
    }) => Effect.Effect<{ readonly url: string }, GitHubPullRequestApiError>;

    readonly saveDraftComment: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly comment: PullRequestReviewCommentDraft;
    }) => Effect.Effect<PullRequestDraftCommentLink, GitHubPullRequestApiError>;
    readonly discardDraftComment: (
      input: {
        readonly cwd: string;
        readonly repository: string;
        readonly host: string;
        readonly number: number;
      } & PullRequestDraftCommentLink,
    ) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly submitReview: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly verdict: PullRequestReviewVerdict;
      readonly pendingReviewId?: string;
      readonly outdatedComments?: ReadonlyArray<{ readonly id: string; readonly body: string }>;
      readonly body: string;
      readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
      readonly expectedHeadSha?: string;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly replyToReviewThread: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly threadId: string;
      readonly pendingReviewId?: string;
      readonly body: string;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly setReviewThreadResolution: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly threadId: string;
      readonly resolved: boolean;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly setReaction: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly subjectId?: string | undefined;
      readonly content: PullRequestReactionContent;
      readonly reacted: boolean;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly updatePullRequest: (input: {
      readonly maintainerCanModify?: boolean | undefined;
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly title?: string | undefined;
      readonly body?: string | undefined;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly updateComment: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly commentId: string;
      readonly kind: "issue-comment" | "review-comment";
      readonly body: string;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;
  }
>()("@t3tools/source-control-github/server/GitHubPullRequestApi") {}

const CHECK_LOG_MAX_BYTES = 16 * 1024 * 1024;
const NOT_A_JOB = "This check is not a GitHub Actions job, so GitHub cannot re-run it.";
const decodeActionsJob = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ run_id: Schema.Number })),
);
const decodeRunJobs = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      total_count: Schema.Number,
      jobs: Schema.Array(
        Schema.Struct({ id: Schema.Number, conclusion: Schema.NullOr(Schema.String) }),
      ),
    }),
  ),
);
const decodeCheckRun = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      conclusion: Schema.optional(Schema.NullOr(Schema.String)),
      output: Schema.optional(
        Schema.Struct({
          title: Schema.optional(Schema.NullOr(Schema.String)),
          summary: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
);
const decodeCheckRunAnnotations = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        annotation_level: Schema.optional(Schema.NullOr(Schema.String)),
        message: Schema.String,
      }),
    ),
  ),
);
const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "startup_failure"]);
const ONE_JOB_AT_A_TIME =
  "GitHub re-runs one job of a run at a time. Re-run this one after the other finishes.";

interface LocatedCheckJob {
  readonly check: ProviderCheckReference;
  readonly jobId: string | null;
  readonly runId: number | null;
  readonly detail: string | null;
}

const ARTIFACT_BODY_CHARS = 32_000;
const ARTIFACT_HTML_BYTES = 2 * 1024 * 1024;
const ARTIFACT_PAGE_BYTES = 64 * 1024 * 1024;
const decodeArtifacts = decodeJsonResult(
  Schema.Array(
    Schema.Struct({
      number: PositiveInt,
      name: Schema.String,
      type: Schema.String,
      body: Schema.String,
      commit_oid: Schema.NullOr(Schema.String),
      updated_at: Schema.String,
      updated_by_actor: Schema.NullOr(Schema.Struct({ login: Schema.String })),
    }),
  ),
);

function parseRepositorySelector(value: string): {
  readonly owner: string;
  readonly name: string;
} {
  const parts = value.trim().split("/").filter(Boolean);
  return { name: parts.at(-1) ?? "", owner: parts.at(-2) ?? "" };
}

/** Bound decimal length to prevent exponential notation in request paths. */
function diffCursorPage(cursor: string): number | null {
  return /^[1-9][0-9]{0,6}$/.test(cursor) ? Number(cursor) : null;
}

const REVIEW_QUALIFIERS = {
  approved: "approved",
  "changes-requested": "changes_requested",
  "review-required": "required",
  none: "none",
} as const;

/** Labels/logins cannot contain quotes; strip them to prevent qualifier injection. */
function qualifierValue(value: string): string {
  return `"${value.replaceAll('"', "").trim()}"`;
}

function filterQualifiers(
  filters: PullRequestListFilters | undefined,
  viewer: string,
): ReadonlyArray<string> {
  if (filters === undefined) return [];
  return [
    // Commas within a qualifier mean OR to GitHub.
    ...(filters.labels ?? []).flatMap((group) =>
      group.length === 0 ? [] : [`label:${group.map(qualifierValue).join(",")}`],
    ),
    ...(filters.excludedLabels ?? []).map((label) => `-label:${qualifierValue(label)}`),
    ...(filters.author === undefined
      ? []
      : [`author:${qualifierValue(resolvePullRequestAuthorFilter(filters.author, viewer))}`]),
    ...(filters.draft === undefined ? [] : [`draft:${filters.draft === "only"}`]),
    ...(filters.review === undefined ? [] : [`review:${REVIEW_QUALIFIERS[filters.review]}`]),
    ...(filters.checks === undefined
      ? []
      : [`status:${filters.checks === "passing" ? "success" : "failure"}`]),
  ];
}

function matchesFilters(
  item: GitHubPullRequestListItem,
  filters: PullRequestListFilters | undefined,
  viewer: string,
): boolean {
  if (filters === undefined) return true;
  const labels = new Set(item.labels.map((label) => label.name.trim().toLowerCase()));
  const holds = (label: string) => labels.has(label.trim().toLowerCase());
  return (
    (filters.draft === undefined || item.isDraft === (filters.draft === "only")) &&
    (filters.review === undefined ||
      (filters.review === "none"
        ? item.reviewDecision === null
        : item.reviewDecision === filters.review)) &&
    (filters.checks === undefined || item.checksState === filters.checks) &&
    (filters.labels === undefined || filters.labels.every((group) => group.some(holds))) &&
    (filters.excludedLabels === undefined || !filters.excludedLabels.some(holds)) &&
    (filters.author === undefined ||
      item.author?.login.toLowerCase() ===
        resolvePullRequestAuthorFilter(filters.author, viewer).toLowerCase())
  );
}

function matchesUnsortedListing(
  item: GitHubPullRequestListItem,
  input: {
    readonly state: PullRequestListState;
    readonly involvement: PullRequestInvolvement;
    readonly viewer: string;
    readonly filters?: PullRequestListFilters | undefined;
  },
): boolean {
  const matchesState = input.state === "all" || item.state === input.state;
  const viewer = input.viewer.toLowerCase();
  const matchesInvolvement =
    input.involvement === "all" ||
    (input.involvement === "authored"
      ? item.author?.login.toLowerCase() === viewer
      : item.hasTeamReviewRequest ||
        item.reviewRequestLogins.some((login) => login.toLowerCase() === viewer));
  return matchesState && matchesInvolvement && matchesFilters(item, input.filters, input.viewer);
}

const SEARCH_REPOSITORY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Unquoted repo: values must not inject qualifiers. */
function searchQuery(input: {
  readonly repositories: ReadonlyArray<string>;
  readonly state: PullRequestListState;
  readonly involvement: PullRequestInvolvement;
  readonly viewer: string;
  readonly query?: string | undefined;
  readonly cursor?: Pick<ProviderListCursor, "updatedBefore"> | undefined;
  readonly filters?: PullRequestListFilters | undefined;
}): string | null {
  if (input.repositories.length === 0) return null;
  const repositories = input.repositories.map((repository) => repository.trim());
  if (!repositories.every((repository) => SEARCH_REPOSITORY.test(repository))) return null;
  const query = input.query?.trim() ?? "";
  return [
    "is:pr",
    ...(input.state === "open" ? ["is:open"] : []),
    ...(input.state === "closed" ? ["is:closed", "is:unmerged"] : []),
    ...(input.state === "merged" ? ["is:merged"] : []),
    ...(input.involvement === "authored" ? [`author:${input.viewer}`] : []),
    ...(input.involvement === "reviewing" ? [`review-requested:${input.viewer}`] : []),
    ...(query.length === 0 ? [] : [searchPhrase(query)]),
    ...(input.cursor === undefined ? [] : [`updated:<=${input.cursor.updatedBefore}`]),
    ...filterQualifiers(input.filters, input.viewer),
    "sort:updated-desc",
    ...repositories.map((repository) => `repo:${repository}`),
  ].join(" ");
}

const decodeRevisionRefs = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sha: Schema.optional(Schema.String),
      parents: Schema.optional(Schema.Array(Schema.Struct({ sha: Schema.String }))),
      base: Schema.optional(Schema.Struct({ sha: Schema.String })),
      head: Schema.optional(Schema.Struct({ sha: Schema.String })),
    }),
  ),
);

/** Where a pull request's head forked off its base, the commit its patch is computed from. */
const decodeMergeBase = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ merge_base_commit: Schema.Struct({ sha: Schema.String }) }),
  ),
);

const GRAPHQL_MERGE_METHODS = { merge: "MERGE", squash: "SQUASH", rebase: "REBASE" } as const;
const GITHUB_MERGE_METHODS = ["merge", "squash", "rebase"] as const;

function resolveGitHubMergeMethod(
  branch: string,
  capabilities: PullRequestMergeCapabilities,
  requested: PullRequestMergeMethod | undefined,
) {
  const allowed = GITHUB_MERGE_METHODS.filter((method) => capabilities[method]);
  const method =
    requested === undefined ? allowed[0] : allowed.find((method) => method === requested);
  return method === undefined
    ? Effect.fail(new GitHubMergeMethodUnavailableError({ branch, requested, allowed }))
    : Effect.succeed(method);
}

interface MergeRuleRef {
  readonly rules?: PullRequestMergeRules | null | undefined;
  readonly refUpdateRule?: { readonly requiresLinearHistory: boolean } | null | undefined;
}

const PullRequestGraphQLGroup = GraphQLGroup.merge(
  PullRequestBatchesGraphQLGroup,
  GraphQLGroup.make(
    LenientPullRequestSearch,
    LenientPullRequestSearchWithStacks,
    LenientPullRequestList,
  ),
  PullRequestReadsGraphQLGroup,
  PullRequestReviewsGraphQLGroup,
  PullRequestMutationsGraphQLGroup,
).middleware(GitHubGraphQlClient.GitHubGraphQlAuth);

interface RestReadInput<A> {
  readonly cwd: string;
  readonly host: string;
  readonly operation: string;
  readonly path: string;
  readonly decode: (raw: string) => Result.Result<A, unknown>;
}

const PendingReviewCommentSchema = Schema.Struct({
  id: Schema.Number,
  node_id: Schema.String,
  html_url: Schema.String,
  body: Schema.String,
  path: Schema.String,
  line: Schema.optional(Schema.NullOr(Schema.Number)),
  side: Schema.optional(Schema.NullOr(Schema.String)),
  start_line: Schema.optional(Schema.NullOr(Schema.Number)),
  start_side: Schema.optional(Schema.NullOr(Schema.String)),
});
const DraftThreadPositionsSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({
        reviewThreads: Schema.Struct({
          pageInfo: Schema.Struct({
            hasNextPage: Schema.Boolean,
            endCursor: Schema.NullOr(Schema.String),
          }),
          nodes: Schema.Array(
            Schema.Struct({
              line: Schema.NullOr(Schema.Number),
              diffSide: Schema.String,
              startLine: Schema.NullOr(Schema.Number),
              startDiffSide: Schema.NullOr(Schema.String),
              comments: Schema.Struct({
                nodes: Schema.Array(Schema.Struct({ id: Schema.String })),
              }),
            }),
          ),
        }),
      }),
    }),
  }),
});
const PendingReviewsSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({
        id: Schema.String,
        headRefOid: Schema.optionalKey(Schema.String),
        reviews: Schema.Struct({
          nodes: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              fullDatabaseId: Schema.NullOr(Schema.String),
              body: Schema.String,
              viewerDidAuthor: Schema.Boolean,
            }),
          ),
        }),
      }),
    }),
  }),
});
const SavedDraftCommentSchema = Schema.Struct({ id: Schema.String, url: Schema.String });
const CreatedDraftReviewSchema = Schema.Struct({
  data: Schema.Struct({
    addPullRequestReview: Schema.Struct({
      pullRequestReview: Schema.Struct({
        id: Schema.String,
        comments: Schema.Struct({ nodes: Schema.Array(SavedDraftCommentSchema) }),
      }),
    }),
  }),
});
const AddedDraftThreadSchema = Schema.Struct({
  data: Schema.Struct({
    addPullRequestReviewThread: Schema.Struct({
      thread: Schema.Struct({
        comments: Schema.Struct({ nodes: Schema.Array(SavedDraftCommentSchema) }),
      }),
    }),
  }),
});
const decodePendingReviews = Schema.decodeUnknownEffect(PendingReviewsSchema);
const decodePendingReviewComments = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(PendingReviewCommentSchema)),
);
const decodeDraftThreadPositions = Schema.decodeEffect(
  Schema.fromJsonString(DraftThreadPositionsSchema),
);
const decodeAddedDraftThread = Schema.decodeEffect(Schema.fromJsonString(AddedDraftThreadSchema));
const decodeCreatedDraftReview = Schema.decodeEffect(
  Schema.fromJsonString(CreatedDraftReviewSchema),
);

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const appAccess = yield* GitHubAppAccess.GitHubAppAccess;
  const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
  const httpClient = yield* HttpClient.HttpClient;
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const revalidateChecks = yield* makeChecksRevalidator;
  const client = yield* GraphQLClient.make(PullRequestGraphQLGroup).pipe(
    Effect.provide(GitHubGraphQlClient.layer),
  );
  const routingIdentities = new Map<
    string,
    {
      at: number;
      value: { accountId: string; viewer: string };
    }
  >();
  const identityLocks = new Map<string, { gate: Semaphore.Semaphore; users: number }>();
  const RoutingIdentity = Schema.Struct({
    id: PositiveInt,
    login: TrimmedNonEmptyString,
  });
  const decodeRoutingIdentity = Schema.decodeUnknownEffect(Schema.fromJsonString(RoutingIdentity));
  const decodeViewerIdentity = Schema.decodeUnknownEffect(RoutingIdentity);
  const captureVerifiedCredential = Effect.fn("GitHubPullRequestApi.captureVerifiedCredential")(
    function* (input: {
      readonly cwd: string;
      readonly host: string;
      readonly repository?: string;
    }) {
      const unavailable = () => new GitHubViewerLoginUnavailableError({ cwd: input.cwd });
      const host = input.host.toLowerCase();
      // A pinned credential is never handed on to another, so pick one that reaches the repository.
      const {
        token,
        fingerprint: key,
        source,
      } = input.repository === undefined
        ? yield* api.credential(host)
        : yield* appAccess.credentialFor(host, input.repository);
      const credential = {
        host,
        token,
        credentialFingerprint: key,
        ...(source === undefined ? {} : { source }),
      };
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const lock = identityLocks.get(key) ?? { gate: Semaphore.makeUnsafe(1), users: 0 };
          lock.users++;
          identityLocks.set(key, lock);
          return lock;
        }),
        (lock) =>
          lock.gate.withPermit(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const cached = routingIdentities.get(key);
              if (cached !== undefined && now - cached.at < 10 * 60_000)
                return { ...credential, ...cached.value };
              // Pin verification so an auth switch cannot poison its cache entry.
              const identity = yield* api
                .rest({ host, operation: "getRoutingIdentity", path: "user", allowReserve: true })
                .pipe(
                  Effect.flatMap((response) =>
                    decodeRoutingIdentity(response.body).pipe(Effect.mapError(unavailable)),
                  ),
                  Effect.catchTags({
                    // The enclosing operation owns the span for this inline handler.
                    GitHubApiResponseError: Effect.fnUntraced(function* (error) {
                      if (error.status !== 403) return yield* error;
                      const { viewer } = yield* client.RoutingIdentityViewer({}).pipe(
                        GitHubGraphQlClient.call({
                          host,
                          operation: "getRoutingIdentity",
                          allowReserve: true,
                        }),
                        Effect.catchTags({
                          GraphQLClientError: () => Effect.fail(unavailable()),
                        }),
                      );
                      return yield* decodeViewerIdentity({
                        id: viewer.databaseId,
                        login: viewer.login,
                      }).pipe(Effect.mapError(unavailable));
                    }),
                  }),
                  Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, credential),
                  Effect.provideService(SourceControlRateLimit.CredentialScope, key),
                );
              const value = { accountId: String(identity.id), viewer: identity.login };
              if (routingIdentities.size >= 128)
                routingIdentities.delete(routingIdentities.keys().next().value!);
              routingIdentities.set(key, { at: now, value });
              return { ...credential, ...value };
            }),
          ),
        (lock) =>
          Effect.sync(() => {
            lock.users--;
            if (lock.users === 0) identityLocks.delete(key);
          }),
      );
    },
  );
  const withVerifiedCredential: GitHubPullRequestApi["Service"]["withVerifiedCredential"] = (
    input,
    use,
  ) =>
    captureVerifiedCredential(input).pipe(
      Effect.flatMap(({ host, token, source, accountId, viewer, credentialFingerprint }) =>
        use({ accountId, viewer, credentialFingerprint }).pipe(
          Effect.provideService(SourceControlRateLimit.CredentialScope, credentialFingerprint),
          Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
            host,
            token,
            credentialFingerprint,
            ...(source === undefined ? {} : { source }),
            // Verified above, so a not-found under this pin can name the account exactly.
            account: viewer,
          }),
        ),
      ),
    );
  const getRoutingIdentity: GitHubPullRequestApi["Service"]["getRoutingIdentity"] = (input) =>
    captureVerifiedCredential(input).pipe(
      Effect.map(({ accountId, viewer }) => ({ accountId, viewer })),
    );

  const readError = (cwd: string, operation: string, cause: unknown) =>
    new GitHubPullRequestReadError({ cwd, operation, cause });

  const graphql =
    (input: {
      readonly cwd: string;
      readonly host: string;
      readonly operation: string;
      readonly allowReserve?: boolean | undefined;
      readonly onResponseDate?: (time: number) => void;
    }) =>
    <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<
      A,
      | Exclude<E, GraphQLClientError.GraphQLClientError>
      | GitHubRequestPolicy.GitHubApiNotFoundError
      | GitHubRequestPolicy.GitHubApiResponseError
      | GitHubPullRequestReadError,
      Exclude<R, GitHubGraphQlClient.GitHubGraphQlTarget>
    > =>
      effect.pipe(
        GitHubGraphQlClient.call({
          host: input.host,
          operation: input.operation,
          ...(input.onResponseDate && { onResponseDate: input.onResponseDate }),
          ...(input.allowReserve === true ? { allowReserve: true } : {}),
        }),
        Effect.mapError((error) =>
          isGraphQlClientError(error)
            ? readError(input.cwd, input.operation, error)
            : (error as Exclude<typeof error, GraphQLClientError.GraphQLClientError>),
        ),
      );

  const found =
    (input: { readonly host: string; readonly operation: string }) =>
    <A>(value: A | null): Effect.Effect<A, GitHubRequestPolicy.GitHubApiNotFoundError> =>
      value === null
        ? Effect.fail(
            new GitHubRequestPolicy.GitHubApiNotFoundError({
              host: normalizeHost(input.host),
              operation: input.operation,
            }),
          )
        : Effect.succeed(value);

  /**
   * The pages of a cursor connection, read one after another until GitHub has no more,
   * `maxPages` have been read, or `until` is satisfied. `truncated` says pages remained when
   * reading stopped; a cursor GitHub hands back a second time stops the read as truncated too.
   */
  const readPages = Effect.fn("GitHubPullRequestApi.readPages")(function* <Page, E, R>(
    stream: Stream.Stream<Page, E | GraphQLClientError.GraphQLClientError, R>,
    options: {
      readonly cwd: string;
      readonly operation: string;
      readonly hasNextPage: (page: NoInfer<Page>) => boolean;
      readonly maxPages?: number;
      readonly until?: (pages: ReadonlyArray<NoInfer<Page>>) => boolean;
    },
  ) {
    const pages: Page[] = [];
    let repeated = false;
    yield* stream.pipe(
      // `pages` fails a cursor GitHub hands back unchanged, which would page forever.
      Stream.catch((error) =>
        isGraphQlClientError(error) && error.reason._tag === "PaginationError"
          ? Stream.sync(() => {
              repeated = true;
            }).pipe(Stream.drain)
          : Stream.fail(error),
      ),
      Stream.runForEachWhile((page) =>
        Effect.sync(() => {
          pages.push(page);
          return (
            options.hasNextPage(page) &&
            pages.length < (options.maxPages ?? Infinity) &&
            options.until?.(pages) !== true
          );
        }),
      ),
    );
    const last = pages.at(-1);
    return { pages, truncated: repeated || (last !== undefined && options.hasNextPage(last)) };
  });

  // Immutable PR node IDs can be cached across viewed-file toggles.
  const nodeIds = new Map<string, string>();

  const pullRequestNodeId = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly number: number;
    readonly operation: string;
  }): Effect.Effect<string, GitHubPullRequestApiError> => {
    const { owner, name } = parseRepositorySelector(input.repository);
    const key = `${input.host} ${owner}/${name} ${input.number}`;
    const held = nodeIds.get(key);
    if (held !== undefined) {
      nodeIds.delete(key);
      nodeIds.set(key, held);
      return Effect.succeed(held);
    }
    return client.PullRequestNodeId({ owner, name, number: input.number }).pipe(
      graphql({ ...input, allowReserve: true }),
      Effect.map(toPullRequestNodeId),
      Effect.flatMap(found(input)),
      Effect.tap((nodeId) =>
        Effect.sync(() => {
          if (nodeIds.size >= NODE_ID_CACHE_CAPACITY) {
            const oldest = nodeIds.keys().next().value;
            if (oldest !== undefined) nodeIds.delete(oldest);
          }
          nodeIds.set(key, nodeId);
        }),
      ),
    );
  };

  /** Mutations follow node IDs; reject IDs from other PRs. */
  const subjectBelongsToPullRequest = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly number: number;
    readonly subjectId: string;
    readonly operation: string;
  }) => {
    const { owner, name } = parseRepositorySelector(input.repository);
    return client
      .PullRequestSubject({ owner, name, number: input.number, subjectId: input.subjectId })
      .pipe(graphql({ ...input, allowReserve: true }), Effect.map(isSubjectOfPullRequest));
  };

  const requireThreadOfPullRequest = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly number: number;
    readonly threadId: string;
    readonly operation: string;
  }) =>
    subjectBelongsToPullRequest({ ...input, subjectId: input.threadId }).pipe(
      Effect.flatMap((belongs) =>
        belongs
          ? Effect.void
          : Effect.fail(
              new GitHubSubjectScopeError({ cwd: input.cwd, operation: input.operation }),
            ),
      ),
    );

  const decodeWith = <A>(
    cwd: string,
    operation: string,
    decode: (raw: string) => Result.Result<A, unknown>,
    raw: string,
  ): Effect.Effect<A, GitHubPullRequestReadError> => {
    const decoded = decode(raw.trim());
    return Result.isSuccess(decoded)
      ? Effect.succeed(decoded.success)
      : Effect.fail(readError(cwd, operation, decoded.failure));
  };

  /** A REST read whose JSON answer is decoded the same way. */
  const restRead = <A>(input: RestReadInput<A>): Effect.Effect<A, GitHubPullRequestApiError> =>
    api
      .rest({ host: input.host, operation: input.operation, path: input.path })
      .pipe(
        Effect.flatMap((response) =>
          decodeWith(input.cwd, input.operation, input.decode, response.body),
        ),
      );

  // The last ETag and decoded answer of each polled REST read, so an unchanged answer comes
  // back as a 304, which GitHub does not charge, and is not decoded again. Keyed by the
  // credential the request is pinned to, so a validator never revalidates another account's
  // answer. A 304 writes the entry back, so one that is still polled outlives its time to live.
  const validators = yield* Cache.make({
    capacity: 512,
    timeToLive: "1 hour",
    lookup: (_key: string) =>
      Effect.succeed(Option.none<{ readonly etag: string; readonly value: unknown }>()),
  });
  const revalidatedRestRead = Effect.fn("GitHubPullRequestApi.revalidatedRestRead")(function* <A>(
    input: RestReadInput<A>,
  ) {
    const host = normalizeHost(input.host);
    const { token, fingerprint } = yield* api.credential(host);
    const key = `${fingerprint}\0${host}\0${input.operation}\0${input.path}`;
    const previous = yield* Cache.get(validators, key);
    const response = yield* api
      .rest({
        host,
        operation: input.operation,
        path: input.path,
        ...(Option.isSome(previous) ? { ifNoneMatch: previous.value.etag } : {}),
      })
      .pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host,
          token,
          credentialFingerprint: fingerprint,
        }),
      );
    if (response.status === 304 && Option.isSome(previous)) {
      yield* Cache.set(validators, key, previous);
      // Each operation has one decoder, and the key includes the operation.
      return previous.value.value as A;
    }
    const decoded = yield* decodeWith(input.cwd, input.operation, input.decode, response.body);
    const etag = response.headers["etag"]?.trim();
    yield* etag
      ? Cache.set(validators, key, Option.some({ etag, value: decoded }))
      : Cache.invalidate(validators, key);
    return decoded;
  });

  const draftReviewGate = Semaphore.makeUnsafe(1);
  // A failed read is safe to repeat; a failed save may already have created its comment.
  const retryPendingReviewRead = <A>(read: Effect.Effect<A, GitHubPullRequestApiError>) =>
    read.pipe(
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential("250 millis"),
        while: (error) =>
          error._tag === "GitHubApiRequestError" ||
          (error._tag === "GitHubApiResponseError" && [500, 502, 503, 504].includes(error.status)),
      }),
    );
  const readPendingReview = Effect.fn("GitHubPullRequestApi.readPendingReview")(function* (
    input: {
      cwd: string;
      host: string;
      repository: string;
      number: number;
    },
    includePositions = true,
  ) {
    const { owner, name } = parseRepositorySelector(input.repository);
    const response = yield* client
      .PendingReview({ owner, name, number: input.number })
      .pipe(graphql({ ...input, operation: "pendingReview" }), retryPendingReviewRead);
    const decoded = yield* decodePendingReviews({ data: response }).pipe(
      Effect.mapError((cause) => readError(input.cwd, "pendingReview", cause)),
    );
    const pullRequest = decoded.data.repository.pullRequest;
    const review = pullRequest.reviews.nodes.find((entry) => entry.viewerDidAuthor);
    const comments: Array<typeof PendingReviewCommentSchema.Type> = [];
    if (review) {
      if (review.fullDatabaseId === null)
        return yield* readError(
          input.cwd,
          "pendingReview",
          new Error(
            "GitHub did not return the pending review's REST ID. Refresh before editing it.",
          ),
        );
      for (let page = 1; page <= 10; page++) {
        const read = yield* api
          .rest({
            host: input.host,
            operation: "pendingReview",
            path: `repos/${owner}/${name}/pulls/${input.number}/reviews/${review.fullDatabaseId}/comments?per_page=100&page=${page}`,
          })
          .pipe(retryPendingReviewRead);
        const rows = yield* decodePendingReviewComments(read.body).pipe(
          Effect.mapError((cause) => readError(input.cwd, "pendingReview", cause)),
        );
        comments.push(...rows);
        if (rows.length < 100) break;
        if (page === 10)
          return yield* readError(
            input.cwd,
            "pendingReview",
            new Error("The pending review is too large to read completely."),
          );
      }
    }
    // REST omits position fields for unsubmitted comments. Thread positions remain available
    // through GraphQL, which is also how the reader pins those same private comments.
    const needsPositions = new Set(
      comments
        .filter((comment) => includePositions && (comment.line == null || comment.side == null))
        .map((comment) => comment.node_id),
    );
    const commentIndices = new Map(comments.map((comment, index) => [comment.node_id, index]));
    const byRoot = new Map<string, string[]>();
    const missingIds = [...needsPositions];
    // GitHub replies point to the thread's first comment, even beyond its first page.
    for (let offset = 0; offset < missingIds.length; offset += 25) {
      const result = yield* client
        .PendingReviewCommentRoots({ ids: missingIds.slice(offset, offset + 25) })
        .pipe(graphql({ ...input, operation: "pendingReview" }), retryPendingReviewRead);
      for (const node of result.nodes) {
        if (node?.__typename !== "PullRequestReviewComment") continue;
        const rootId = node.replyTo?.id ?? node.id;
        byRoot.set(rootId, [...(byRoot.get(rootId) ?? []), node.id]);
      }
    }
    let cursor: string | null = null;
    for (let page = 0; needsPositions.size > 0 && page < REVIEW_THREAD_PAGES; page++) {
      const response: string = yield* client
        .PendingReviewPositions({ owner, name, number: input.number, cursor })
        .pipe(
          graphql({ ...input, operation: "pendingReview" }),
          Effect.map((data) => JSON.stringify({ data })),
          retryPendingReviewRead,
        );
      const decoded = yield* decodeDraftThreadPositions(response).pipe(
        Effect.mapError((cause) => readError(input.cwd, "pendingReview", cause)),
      );
      const threads = decoded.data.repository.pullRequest.reviewThreads;
      for (const thread of threads.nodes)
        for (const entry of thread.comments.nodes) {
          for (const commentId of byRoot.get(entry.id) ?? []) {
            const index = commentIndices.get(commentId);
            if (index === undefined || !needsPositions.has(commentId)) continue;
            comments[index] = {
              ...comments[index]!,
              line: thread.line,
              side: thread.diffSide,
              start_line: thread.startLine,
              start_side: thread.startDiffSide,
            };
            needsPositions.delete(commentId);
          }
        }
      if (!threads.pageInfo.hasNextPage) break;
      cursor = threads.pageInfo.endCursor;
    }
    if (needsPositions.size > 0)
      return yield* readError(
        input.cwd,
        "pendingReview",
        new Error("Could not read all pending comment positions."),
      );
    return { pullRequestId: pullRequest.id, headSha: pullRequest.headRefOid, review, comments };
  });
  const sameDraftComment = (
    saved: typeof PendingReviewCommentSchema.Type,
    comment: PullRequestReviewCommentDraft,
  ) => {
    const position = buildReviewSubmission({ verdict: "comment", body: "", comments: [comment] })
      .comments[0]!;
    return (
      saved.body === comment.body &&
      saved.path === comment.path &&
      saved.line === position.line &&
      saved.side === position.side &&
      (saved.start_line ?? undefined) === position.start_line &&
      (saved.start_side ?? undefined) === position.start_side
    );
  };
  const addDraftThread = Effect.fn("GitHubPullRequestApi.addDraftThread")(function* (
    input: { cwd: string; host: string },
    reviewId: string,
    comment: PullRequestReviewCommentDraft,
  ) {
    const entry = buildReviewSubmission({ verdict: "comment", body: "", comments: [comment] })
      .comments[0]!;
    const response = yield* client
      .SaveDraftComment({
        input: {
          pullRequestReviewId: reviewId,
          body: comment.body,
          path: comment.path,
          line: entry.line,
          side: entry.side,
          ...(entry.start_line === undefined
            ? {}
            : { startLine: entry.start_line, startSide: entry.start_side }),
        },
      })
      .pipe(
        graphql({ ...input, operation: "saveDraftComment" }),
        Effect.map((data) => JSON.stringify({ data })),
      );
    const decoded = yield* decodeAddedDraftThread(response).pipe(
      Effect.mapError((cause) => readError(input.cwd, "saveDraftComment", cause)),
    );
    const saved = decoded.data.addPullRequestReviewThread.thread.comments.nodes[0];
    if (!saved)
      return yield* readError(
        input.cwd,
        "saveDraftComment",
        new Error("GitHub returned no saved comment."),
      );
    return { reviewId, commentId: saved.id, url: gitHubPendingReviewCommentUrl(saved.url) };
  });
  const saveDraftComment = Effect.fn("GitHubPullRequestApi.saveDraftComment")(function* (
    input: Parameters<GitHubPullRequestApi["Service"]["saveDraftComment"]>[0],
  ) {
    const pending = yield* readPendingReview(input);
    const hosted = input.comment.hostedComment;
    if (hosted) {
      const saved = pending.comments.find((comment) => comment.node_id === hosted.commentId);
      if (pending.review?.id !== hosted.reviewId || !saved)
        return yield* readError(
          input.cwd,
          "saveDraftComment",
          new Error("The saved review comment changed on GitHub. Refresh the pull request."),
        );
      if (!sameDraftComment(saved, input.comment))
        return yield* readError(
          input.cwd,
          "saveDraftComment",
          new Error("Discard and save the edited comment again."),
        );
      return {
        reviewId: pending.review.id,
        commentId: saved.node_id,
        url: gitHubPendingReviewCommentUrl(saved.html_url),
      };
    }
    if (pending.review) {
      // Recover a successful save whose response was lost, without creating a second comment.
      const saved = pending.comments.find((comment) => sameDraftComment(comment, input.comment));
      if (saved)
        return {
          reviewId: pending.review.id,
          commentId: saved.node_id,
          url: gitHubPendingReviewCommentUrl(saved.html_url),
        };
      return yield* addDraftThread(input, pending.review.id, input.comment);
    }
    const entry = buildReviewSubmission({ verdict: "comment", body: "", comments: [input.comment] })
      .comments[0]!;
    const response = yield* client
      .CreateDraftReview({
        input: {
          pullRequestId: pending.pullRequestId,
          threads: [
            {
              body: input.comment.body,
              path: input.comment.path,
              line: entry.line,
              side: entry.side,
              ...(entry.start_line === undefined
                ? {}
                : { startLine: entry.start_line, startSide: entry.start_side }),
            },
          ],
        },
      })
      .pipe(
        graphql({ ...input, operation: "saveDraftComment" }),
        Effect.map((data) => JSON.stringify({ data })),
      );
    const decoded = yield* decodeCreatedDraftReview(response).pipe(
      Effect.mapError((cause) => readError(input.cwd, "saveDraftComment", cause)),
    );
    const review = decoded.data.addPullRequestReview.pullRequestReview;
    const saved = review.comments.nodes[0];
    if (!saved)
      return yield* readError(
        input.cwd,
        "saveDraftComment",
        new Error("GitHub returned no saved comment."),
      );
    return {
      reviewId: review.id,
      commentId: saved.id,
      url: gitHubPendingReviewCommentUrl(saved.url),
    };
  });
  const discardDraftComment = Effect.fn("GitHubPullRequestApi.discardDraftComment")(function* (
    input: Parameters<GitHubPullRequestApi["Service"]["discardDraftComment"]>[0],
  ) {
    const pending = yield* readPendingReview(input, false);
    if (!pending.review) return;
    if (!pending.comments.some((comment) => comment.node_id === input.commentId)) return;
    if (pending.review.id !== input.reviewId)
      return yield* readError(
        input.cwd,
        "discardDraftComment",
        new Error("This comment is no longer in your pending review. Refresh the pull request."),
      );
    // Removing the final comment also removes an otherwise empty draft, so it does not block
    // a later review. Preserve a review summary and any other pending comments.
    const deleteReview = pending.comments.length === 1 && pending.review.body.trim().length === 0;
    yield* (
      deleteReview
        ? client.DiscardDraftReview({ id: pending.review.id }).pipe(Effect.asVoid)
        : client.DiscardDraftComment({ id: input.commentId }).pipe(Effect.asVoid)
    ).pipe(graphql({ ...input, operation: "discardDraftComment" }), Effect.asVoid);
  });

  const readCommitScope = Effect.fn("GitHubPullRequestApi.readCommitScope")(function* (input: {
    cwd: string;
    repository: string;
    host: string;
    commit: string;
  }) {
    const [first, last] = input.commit.split("..");
    if (
      !first ||
      !isCommitSha(first) ||
      (last !== undefined && !isCommitSha(last)) ||
      input.commit.split("..").length > 2
    )
      return yield* new GitHubDiffCommitError({ cwd: input.cwd });
    const { owner, name } = parseRepositorySelector(input.repository);
    const response = yield* api.rest({
      host: input.host,
      operation: "getPullRequestDiffFileContents",
      path: `repos/${owner}/${name}/commits/${first}`,
      timeout: DIFF_TIMEOUT,
    });
    const refs = decodeRevisionRefs(response.body);
    if (Option.isNone(refs)) return yield* new GitHubDiffCommitError({ cwd: input.cwd });
    const base = refs.value.parents?.[0]?.sha ?? "";
    if (last !== undefined && !base) return yield* new GitHubDiffCommitError({ cwd: input.cwd });
    return { base, head: last ?? first };
  });

  const diffFilesPage = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly number: number;
    readonly page: number;
    readonly commit?: string | undefined;
  }): Effect.Effect<GitHubPullRequestDiffSlice, GitHubPullRequestApiError> => {
    const { owner, name } = parseRepositorySelector(input.repository);
    const paging = `per_page=${DIFF_FILES_PAGE_SIZE}&page=${input.page}`;
    return api
      .rest({
        host: input.host,
        operation: "getPullRequestDiff",
        path:
          input.commit === undefined
            ? `repos/${owner}/${name}/pulls/${input.number}/files?${paging}`
            : `repos/${owner}/${name}/commits/${input.commit}?${paging}`,
        maxResponseBytes: DIFF_MAX_OUTPUT_BYTES,
        timeout: DIFF_TIMEOUT,
      })
      .pipe(
        Effect.flatMap((response) => {
          // Byte-truncated responses are unparseable JSON prefixes.
          if (response.truncated) {
            return Effect.fail(
              readError(
                input.cwd,
                "getPullRequestDiff",
                new Error(`Page ${input.page} of the changed files was too large to read.`),
              ),
            );
          }
          return decodeWith(
            input.cwd,
            "getPullRequestDiff",
            input.commit === undefined ? decodePullRequestFilesJson : decodeCommitFilesJson,
            response.body,
          );
        }),
        Effect.map((files) => {
          // Use raw row counts so malformed files cannot prematurely end pagination.
          const morePages = files.rawCount >= DIFF_FILES_PAGE_SIZE;
          return {
            patch: files.patch,
            truncated: files.truncated,
            nextCursor: morePages ? String(input.page + 1) : null,
            ...(files.omittedFileStats.length === 0
              ? {}
              : { omittedFileStats: files.omittedFileStats }),
          };
        }),
      );
  };

  const getPullRequestDiffFileContents: GitHubPullRequestApi["Service"]["getPullRequestDiffFileContents"] =
    Effect.fn("GitHubPullRequestApi.getPullRequestDiffFileContents")(function* (input) {
      const range = input.commit?.includes("..")
        ? yield* readCommitScope({ ...input, commit: input.commit })
        : null;
      if (input.commit !== undefined && range === null && !isCommitSha(input.commit)) {
        return yield* new GitHubDiffCommitError({ cwd: input.cwd });
      }
      const { owner, name } = parseRepositorySelector(input.repository);
      const refsResponse = yield* api.rest({
        host: input.host,
        operation: "getPullRequestDiffFileContents",
        path:
          input.commit === undefined
            ? `repos/${owner}/${name}/pulls/${input.number}`
            : `repos/${owner}/${name}/commits/${range?.head ?? input.commit}`,
        timeout: DIFF_TIMEOUT,
      });
      const refs = decodeRevisionRefs(refsResponse.body);
      // A root commit has no parent, which is an absent old revision. Every file in it is new,
      // so that is a usable answer whenever the caller does not need the old side.
      const baseRef =
        range?.base ??
        (Option.isSome(refs)
          ? input.commit === undefined
            ? refs.value.base?.sha
            : (refs.value.parents?.[0]?.sha ?? "")
          : undefined);
      const headRef = Option.isSome(refs)
        ? input.commit === undefined
          ? refs.value.head?.sha
          : refs.value.sha
        : undefined;
      const rootCommitNewFile =
        input.commit !== undefined && input.changeType === "new" && baseRef === "";
      if (
        headRef === undefined ||
        (!rootCommitNewFile && (baseRef === undefined || !isCommitSha(baseRef))) ||
        !isCommitSha(headRef)
      ) {
        return yield* new GitHubDiffRevisionsUnavailableError({
          cwd: input.cwd,
          number: input.number,
          ...(input.commit === undefined ? {} : { commit: input.commit }),
        });
      }
      // A pull request's patch runs from the merge base, and the base branch may have moved on
      // since, so its old side is read there. Page 2 of a compare leaves out the file list; a
      // failed read falls back to the base branch tip.
      const oldRef =
        input.commit === undefined && input.changeType !== "new"
          ? yield* api
              .rest({
                host: input.host,
                operation: "getPullRequestDiffFileContents",
                path: `repos/${owner}/${name}/compare/${baseRef}...${headRef}?per_page=1&page=2`,
                timeout: DIFF_TIMEOUT,
              })
              .pipe(
                Effect.map((response) =>
                  decodeMergeBase(response.body).pipe(
                    Option.map((compare) => compare.merge_base_commit.sha),
                    Option.filter(isCommitSha),
                    Option.getOrElse(() => baseRef ?? ""),
                  ),
                ),
                Effect.orElseSucceed(() => baseRef ?? ""),
              )
          : (baseRef ?? "");

      const readFile = (revision: string, filePath: string) =>
        api
          .rest({
            host: input.host,
            operation: "getPullRequestDiffFileContents",
            accept: "application/vnd.github.raw+json",
            path: `repos/${owner}/${name}/contents/${filePath
              .split("/")
              .map(encodeURIComponent)
              .join("/")}?ref=${encodeURIComponent(revision)}`,
            maxResponseBytes: DIFF_FILE_MAX_OUTPUT_BYTES,
            timeout: DIFF_TIMEOUT,
          })
          .pipe(
            Effect.flatMap((response) =>
              response.truncated || response.body.includes("\0") || response.invalidUtf8
                ? Effect.fail(
                    new GitHubDiffFileContentsUnavailableError({
                      cwd: input.cwd,
                      path: filePath,
                      reason: response.truncated ? "oversized" : "binary",
                    }),
                  )
                : Effect.succeed(response.body),
            ),
          );

      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new" ? Effect.succeed("") : readFile(oldRef, input.oldPath),
          input.changeType === "deleted" ? Effect.succeed("") : readFile(headRef, input.newPath),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    });

  /** Older Enterprise servers may lack `isRequired`. */
  const asksRequired = (host: string) => host.toLowerCase() === "github.com";

  /** GitHub Enterprise Cloud (`*.ghe.com`) has merge queues like github.com. */
  const asksMergeQueue = (host: string) => {
    const normalized = normalizeHost(host);
    return normalized === "github.com" || normalized.endsWith(".ghe.com");
  };

  /**
   * Every check context of the head commit, a page at a time, for a rollup the detail read cut at
   * its first hundred. Each page names the head it read, so a push mid-walk fails rather than
   * mixing two revisions' checks.
   */
  const readAllCheckContexts = Effect.fn("GitHubPullRequestApi.readAllCheckContexts")(function* (
    input: Parameters<GitHubPullRequestApi["Service"]["getPullRequestDetail"]>[0],
    first: NonNullable<ReturnType<typeof toPullRequestCheckContextsPage>>,
  ) {
    const { owner, name } = parseRepositorySelector(input.repository);
    const contexts = [...first.contexts];
    let after = first.nextCursor;
    for (let page = 1; after !== null && page < CHECK_CONTEXT_PAGES; page++) {
      const result = yield* client.PullRequestCheckContexts({
        owner,
        name,
        number: input.number,
        required: asksRequired(input.host),
        after,
      });
      const next = toPullRequestCheckContextsPage(result);
      if (next === null || next.headSha !== first.headSha) {
        return yield* readError(
          input.cwd,
          "getPullRequestDetail",
          new Error("Pull request head changed while reading checks."),
        );
      }
      if (next.nextCursor === after) return { contexts, truncated: true };
      contexts.push(...next.contexts);
      after = next.nextCursor;
    }
    return { contexts, truncated: first.nextCursor === null || after !== null };
  });

  // GitHub refuses a requested-reviewer list holding a team the viewer cannot see. Remember the
  // refusal so later reads of that pull request skip straight to the read without reviewers.
  const refusedReviewers = yield* Cache.make({
    capacity: 512,
    timeToLive: "10 minutes",
    lookup: (_key: string) => Effect.void,
  });
  const refusalKey = Effect.fn("GitHubPullRequestApi.refusalKey")(function* (input: {
    readonly host: string;
    readonly repository: string;
  }) {
    const host = normalizeHost(input.host);
    const { fingerprint } = yield* api.credential(host);
    return `${fingerprint}\0${host}\0${input.repository.toLowerCase()}`;
  });
  const readRequestedReviewers = Effect.fn("GitHubPullRequestApi.readRequestedReviewers")(
    function* <A, E, R>(
      key: string,
      wanted: number,
      read: (requestedReviewers: number) => Effect.Effect<A, E, R>,
    ) {
      if (yield* Cache.has(refusedReviewers, key)) return yield* read(0);
      return yield* read(wanted).pipe(
        Effect.catchIf(isRefusedRequestedReviewersOnly, () =>
          Cache.set(refusedReviewers, key, undefined).pipe(Effect.andThen(read(0))),
        ),
      );
    },
  );

  const readBranchMergeCapabilities = Effect.fn("GitHubPullRequestApi.readBranchMergeCapabilities")(
    function* (
      target: Parameters<typeof graphql>[0] & { readonly repository: string },
      branch: string,
      prefetched?: {
        readonly repository: RepositoryMergeMethods;
        readonly ref: MergeRuleRef | null;
      },
    ) {
      const { owner, name } = parseRepositorySelector(target.repository);
      const readPage = (after: string | null) =>
        client.PullRequestBaseMergeRules({ owner, name, ref: `refs/heads/${branch}`, after }).pipe(
          graphql(target),
          Effect.map((result) => result.repository),
          Effect.flatMap(found(target)),
          Effect.map((repository) => ({ repository, ref: repository.ref })),
        );
      const first = prefetched ?? (yield* readPage(null));
      let capabilities = toRepositoryMergeCapabilities(first.repository);
      if (first.ref?.refUpdateRule?.requiresLinearHistory) {
        capabilities = { ...capabilities, merge: false };
      }
      let rules: PullRequestMergeRules | null | undefined = first.ref?.rules;
      const seen = new Set<string>();
      while (rules != null) {
        capabilities = applyPullRequestMergeRules(capabilities, rules);
        if (!rules.pageInfo.hasNextPage) break;
        const after: string | null = rules.pageInfo.endCursor;
        if (after === null || seen.has(after)) {
          return yield* readError(target.cwd, target.operation, new Error("Invalid rules cursor."));
        }
        seen.add(after);
        const next = yield* readPage(after);
        rules = yield* found(target)(next.ref?.rules ?? null);
      }
      return capabilities;
    },
  );

  const readPullRequestMergeCapabilities = (
    target: Parameters<typeof readBranchMergeCapabilities>[0],
    repository: RepositoryMergeMethods,
    pr: {
      readonly baseRefName: string;
      readonly baseRef: MergeRuleRef | null;
      readonly stack?: { readonly baseRefName: string } | null | undefined;
    },
  ) => {
    const branch = pr.stack?.baseRefName ?? pr.baseRefName;
    return readBranchMergeCapabilities(
      target,
      branch,
      branch === pr.baseRefName ? { repository, ref: pr.baseRef } : undefined,
    );
  };

  // Checks access applies to the repository. A hidden reviewer only affects its pull request.
  const refusedChecks = yield* Cache.make({
    capacity: 512,
    timeToLive: "10 minutes",
    lookup: (_key: string) => Effect.void,
  });

  const getPullRequestDetail: GitHubPullRequestApi["Service"]["getPullRequestDetail"] = Effect.fn(
    "GitHubPullRequestApi.getPullRequestDetail",
  )(function* (input) {
    const { owner, name } = parseRepositorySelector(input.repository);
    const target = {
      ...input,
      operation: "getPullRequestDetail",
      allowReserve: yield* SourceControlRateLimit.Interactive,
    };
    const githubDotCom = input.host.toLowerCase() === "github.com";
    const key = yield* refusalKey(input);
    const reviewerKey = `${key}\0${input.number}`;
    const readCore = (detailedChecks: boolean, requestedReviewers: number) => {
      const variables = {
        owner,
        name,
        number: input.number,
        headRef: `refs/pull/${input.number}/head`,
        required: asksRequired(input.host),
        requestedReviewers,
        detailedChecks,
        mergeQueue: asksMergeQueue(input.host),
      };
      return githubDotCom
        ? client
            .PullRequestCore({ ...variables, branchRules: true })
            .pipe(toleratingMissingPullRef(decodePullRequestCore))
        : client
            .PullRequestCoreEnterprise(variables)
            .pipe(toleratingMissingPullRef(decodePullRequestCoreEnterprise));
    };
    const read = Effect.fn("GitHubPullRequestApi.readCoreWithChecks")(function* (
      detailedChecks: boolean,
    ) {
      const result: PullRequestCore.Result = yield* readRequestedReviewers(
        reviewerKey,
        100,
        (requestedReviewers) => readCore(detailedChecks, requestedReviewers),
      );
      let core = yield* found(target)(toPullRequestCore(result));
      if (core.checksTruncated) {
        const all = yield* readAllCheckContexts(input, toPullRequestCheckContextsPage(result)!);
        core = {
          ...core,
          ...pullRequestChecksFromContexts(all.contexts),
          checksTruncated: all.truncated,
        };
      }
      return { core, repository: result.repository };
    });

    const detail = (yield* Cache.has(refusedChecks, key))
      ? read(false)
      : read(true).pipe(
          Effect.catchIf(isRefusedCheckContexts, (error) =>
            Effect.gen(function* () {
              yield* Cache.set(refusedChecks, key, undefined);
              if (error.reason.errors.some(isRefusedRequestedReviewer)) {
                yield* Cache.set(refusedReviewers, reviewerKey, undefined);
              }
              return yield* read(false);
            }),
          ),
        );
    const { core, repository } = yield* detail.pipe(graphql(target));
    const pr = repository?.pullRequest;
    if (!githubDotCom || repository == null || pr == null) return core;
    const mergeCapabilities = yield* readPullRequestMergeCapabilities(target, repository, pr);
    return { ...core, viewerAccess: { ...core.viewerAccess, mergeCapabilities } };
  });

  const workflowApprovalLimit = 1_000;
  const workflowApprovalReadError = (cwd: string, cause: unknown) =>
    readError(cwd, "listWorkflowRunsRequiringApproval", cause);

  const listHeadsByBranch = Effect.fn("GitHubPullRequestApi.listHeadsByBranch")(function* (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly headBranch: string;
  }) {
    const { owner, name } = parseRepositorySelector(input.repository);
    const countHeads = (pages: ReadonlyArray<{ readonly heads: ReadonlyArray<unknown> }>) =>
      pages.reduce((total, page) => total + page.heads.length, 0);
    const target = {
      ...input,
      operation: "listWorkflowRunsRequiringApproval",
    };
    const { pages, truncated } = yield* readPages(
      GraphQLClient.pages(client.PullRequestHeads, {
        variables: { owner, name, head: input.headBranch },
        connection: (result) => {
          const page = toPullRequestHeads(result);
          return {
            ...page,
            pageInfo: { hasNextPage: page.nextCursor !== null, endCursor: page.nextCursor },
          };
        },
      }),
      {
        ...target,
        hasNextPage: (page) => page.nextCursor !== null,
        until: (pages) => countHeads(pages) > workflowApprovalLimit,
      },
    ).pipe(graphql(target));
    return { heads: pages.flatMap((page) => page.heads), truncated };
  });

  const listActionRequiredRuns = Effect.fn("GitHubPullRequestApi.listActionRequiredRuns")(
    function* (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly headSha: string;
      readonly headBranch: string;
    }) {
      const known = yield* KnownWorkflowRuns;
      if (known !== null && known.headSha === input.headSha) {
        return known.runs.flatMap((run) =>
          // Maintainer-gated runs can report completed/action_required.
          (run.conclusion === "action_required" || run.status === "action_required") &&
          run.head_branch === input.headBranch
            ? [
                {
                  pullRequestNumbers: run.pull_requests?.map((pr) => pr.number) ?? [],
                  id: run.id,
                  name: run.name?.trim() || `Workflow run ${run.id}`,
                  url: run.html_url?.trim() || null,
                },
              ]
            : [],
        );
      }
      const { owner, name } = parseRepositorySelector(input.repository);
      const runs: GitHubWorkflowRunApproval[] = [];
      for (let page = 1; runs.length <= workflowApprovalLimit; page++) {
        const read: GitHubWorkflowRunPage = yield* restRead({
          cwd: input.cwd,
          host: input.host,
          operation: "listWorkflowRunsRequiringApproval",
          path: `repos/${owner}/${name}/actions/runs?head_sha=${encodeURIComponent(input.headSha)}&branch=${encodeURIComponent(input.headBranch)}&event=pull_request&status=action_required&per_page=100&page=${page}`,
          decode: decodeWorkflowRunsJson,
        }).pipe(Effect.mapError((error) => workflowApprovalReadError(input.cwd, error)));
        runs.push(...read.runs);
        if (read.rawCount < 100) break;
      }
      return runs;
    },
  );

  const listWorkflowRunsRequiringApproval: GitHubPullRequestApi["Service"]["listWorkflowRunsRequiringApproval"] =
    Effect.fn("GitHubPullRequestApi.listWorkflowRunsRequiringApproval")(function* (input) {
      const runs = yield* listActionRequiredRuns(input);
      if (runs.length > workflowApprovalLimit) {
        return yield* new GitHubWorkflowApprovalRefusedError({
          cwd: input.cwd,
          number: input.number,
          reason: "run-list-truncated",
          observedCount: runs.length,
          limit: workflowApprovalLimit,
        });
      }
      // GitHub can omit PR associations for fork runs. Only a unique head can identify those.
      if (!input.isCrossRepository && runs.some((run) => run.pullRequestNumbers.length === 0)) {
        return yield* workflowApprovalReadError(
          input.cwd,
          new Error("GitHub omitted workflow run pull-request associations."),
        );
      }
      const candidates = runs.filter((run) =>
        run.pullRequestNumbers.length === 0
          ? input.isCrossRepository
          : run.pullRequestNumbers.includes(input.number),
      );
      if (candidates.length === 0) return [];

      const { heads, truncated } = yield* listHeadsByBranch(input);
      if (truncated || heads.length > workflowApprovalLimit) {
        return yield* new GitHubWorkflowApprovalRefusedError({
          cwd: input.cwd,
          number: input.number,
          reason: "head-list-truncated",
          observedCount: heads.length,
          limit: workflowApprovalLimit,
        });
      }
      const exactHeads = heads.filter(
        (pullRequest) =>
          pullRequest.headSha === input.headSha &&
          pullRequest.isCrossRepository === input.isCrossRepository &&
          pullRequest.headRepositoryOwner?.toLowerCase() ===
            input.headRepositoryOwner.toLowerCase(),
      );
      if (exactHeads.length !== 1 || exactHeads[0]?.number !== input.number) {
        return yield* new GitHubWorkflowApprovalRefusedError({
          cwd: input.cwd,
          number: input.number,
          reason: "head-not-unique",
          observedCount: exactHeads.length,
          limit: workflowApprovalLimit,
        });
      }
      return candidates;
    });

  const simpleActionMutations = {
    ready: (pullRequestId: string) =>
      client
        .MarkPullRequestReadyForReview({ pullRequestId })
        .pipe(Effect.map((result) => result.markPullRequestReadyForReview?.pullRequest)),
    draft: (pullRequestId: string) =>
      client
        .ConvertPullRequestToDraft({ pullRequestId })
        .pipe(Effect.map((result) => result.convertPullRequestToDraft?.pullRequest)),
    close: (pullRequestId: string) =>
      client
        .ClosePullRequest({ pullRequestId })
        .pipe(Effect.map((result) => result.closePullRequest?.pullRequest)),
    reopen: (pullRequestId: string) =>
      client
        .ReopenPullRequest({ pullRequestId })
        .pipe(Effect.map((result) => result.reopenPullRequest?.pullRequest)),
  } satisfies Partial<Record<PullRequestAction, unknown>>;

  /** The mutation already landed, so a reply that does not decode only loses the summary. */
  const actionSummary = <E, R>(
    effect: Effect.Effect<PullRequestActionSummary | null | undefined, E, R>,
  ) =>
    effect.pipe(
      Effect.map(toPullRequestActionSummary),
      Effect.catchIf(
        (error) => isGraphQlClientError(error) && error.reason._tag === "DecodeError",
        () => Effect.void,
      ),
    );

  /** Preserve policy errors; map not-found per lookup and other failures to read errors. */
  const batchedRead = <A, E, R>(
    input: { readonly cwd: string; readonly host: string; readonly operation: string },
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<
    A,
    | Exclude<E, GraphQLClientError.GraphQLClientError>
    | GitHubPullRequestReadError
    | GitHubRequestPolicy.GitHubApiNotFoundError,
    Exclude<R, GitHubGraphQlClient.GitHubGraphQlTarget>
  > =>
    effect.pipe(
      Effect.provideService(GitHubGraphQlClient.GitHubGraphQlTarget, {
        host: input.host,
        operation: input.operation,
      }),
      Effect.mapError((error) =>
        !isGraphQlClientError(error)
          ? (error as Exclude<E, GraphQLClientError.GraphQLClientError>)
          : isNotFoundOnly(error)
            ? new GitHubRequestPolicy.GitHubApiNotFoundError({
                host: input.host,
                operation: input.operation,
                githubErrors: GitHubGraphQlClient.describeErrors(error),
                ...GitHubGraphQlClient.refusedCredential(error),
              })
            : readError(input.cwd, input.operation, error),
      ),
    );

  // Batch by host/credential; isolate missing PRs.
  const summaryResolver = GraphQLResolver.aliased(client.PullRequestSummary, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(
    RequestResolver.setDelay(SUMMARY_BATCH_WINDOW),
    RequestResolver.batchN(STAT_ALIASES_PER_REQUEST),
  );
  const stackedSummaryResolver = GraphQLResolver.aliased(client.PullRequestSummaryWithStacks, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(
    RequestResolver.setDelay(SUMMARY_BATCH_WINDOW),
    RequestResolver.batchN(STAT_ALIASES_PER_REQUEST),
  );
  const getPullRequestSummary: GitHubPullRequestApi["Service"]["getPullRequestSummary"] = Effect.fn(
    "GitHubPullRequestApi.getPullRequestSummary",
  )(
    function* (input) {
      const lookup = pullRequestLookup(input);
      if (lookup === null) {
        return yield* new GitHubRepositorySelectorError({
          cwd: input.cwd,
          operation: "getPullRequestSummary",
        });
      }
      const result =
        input.host.toLowerCase() === "github.com"
          ? yield* GraphQLResolver.request(lookup, stackedSummaryResolver)
          : yield* GraphQLResolver.request(lookup, summaryResolver);
      const pullRequest = result.repository?.pullRequest;
      if (pullRequest == null) {
        return yield* new GitHubRequestPolicy.GitHubApiNotFoundError({
          host: input.host,
          operation: "getPullRequestSummary",
          ...(result.repository == null ? {} : { repositoryVisible: true }),
        });
      }
      return toPullRequestSummary(pullRequest);
    },
    (effect, input) =>
      effect.pipe((effect) =>
        batchedRead({ ...input, operation: "getPullRequestSummary" }, effect),
      ),
  );

  // A missing fingerprint triggers a full watch read; a failed request fails the whole batch.
  const watchFingerprintResolver = GraphQLResolver.aliased(client.PullRequestWatchFingerprint, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(
    RequestResolver.setDelay(SUMMARY_BATCH_WINDOW),
    RequestResolver.batchN(STAT_ALIASES_PER_REQUEST),
  );
  const getPullRequestWatchFingerprint: GitHubPullRequestApi["Service"]["getPullRequestWatchFingerprint"] =
    (input) => {
      const lookup = pullRequestLookup(input);
      if (lookup === null) return Effect.succeed(null);
      return GraphQLResolver.request(
        { ...lookup, mergeQueue: asksMergeQueue(input.host) },
        watchFingerprintResolver,
      ).pipe(
        Effect.map((result) => {
          const pullRequest = result.repository?.pullRequest;
          return pullRequest == null ? null : toPullRequestWatchFingerprint(pullRequest);
        }),
        Effect.catchIf(isNotFoundOnly, () => Effect.succeed(null)),
        (effect) => batchedRead({ ...input, operation: "getPullRequestWatchFingerprint" }, effect),
      );
    };

  const statsResolver = GraphQLResolver.aliased(client.PullRequestStats, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(STAT_ALIASES_PER_REQUEST));
  const stackMembershipResolver = GraphQLResolver.aliased(client.PullRequestStackMembership, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(STAT_ALIASES_PER_REQUEST));
  // GitHub has no bulk viewed-file mutation; aliases combine individual paths into one request.
  const setFileViewedResolver = GraphQLResolver.aliased(client.SetFileViewed, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(FILES_VIEWED_PER_REQUEST));

  return GitHubPullRequestApi.of({
    withVerifiedCredential,
    revalidateChecks,
    getRoutingIdentity,
    getViewerLogin: Effect.fn("GitHubPullRequestApi.getViewerLogin")(function (input) {
      return getRoutingIdentity(input).pipe(Effect.map((identity) => identity.viewer));
    }),

    listPullRequests: Effect.fn("GitHubPullRequestApi.listPullRequests")(function (input) {
      const fallbackMaxRows = Math.max(input.limit + 1, PULL_REQUEST_FALLBACK_MAX_ROWS);
      const { owner, name } = parseRepositorySelector(input.repository);
      const query = searchQuery({ ...input, repositories: [input.repository] });
      if (query === null) {
        return Effect.fail(
          new GitHubRepositorySelectorError({
            cwd: input.cwd,
            operation: "listPullRequests",
          }),
        );
      }
      const target = { cwd: input.cwd, host: input.host, operation: "listPullRequests" };
      const toPage = (
        page: ReturnType<typeof toPullRequestRows>,
      ): GitHubPullRequestListPage & { readonly pageInfo: GraphQLClient.PageInfo } => ({
        items: page.rows.map((row) => row.item),
        rawCount: page.rawCount,
        endCursor: page.endCursor,
        pageInfo: { hasNextPage: page.endCursor !== null, endCursor: page.endCursor },
      });
      const stacks = input.host.toLowerCase() === "github.com";
      // Search cannot exclude numbers, so the rows already delivered at the boundary come back
      // first; read past them so they do not use up the limit.
      const seenAt = new Set(input.cursor?.seenAt ?? []);
      const isSeen = (item: GitHubPullRequestListItem) =>
        item.updatedAt === input.cursor?.updatedBefore && seenAt.has(item.number);
      const matches = (items: ReadonlyArray<GitHubPullRequestListItem>) =>
        items.filter((item) => matchesUnsortedListing(item, input));
      // Stack badges come from their own batched read below, for the rows that stay. The listing
      // cannot filter, so it pages on past unmatched rows, up to the fallback cap.
      const read = (
        continues: boolean,
      ): Effect.Effect<GitHubPullRequestListBatch, GitHubPullRequestApiError> => {
        const requestedRows = input.limit + 1 + (continues ? seenAt.size : 0);
        return collect(
          continues ? requestedRows : fallbackMaxRows,
          (after, rows) =>
            (continues
              ? client
                  .PullRequestSearch({
                    q: query,
                    first: pageRows(rows),
                    after,
                    stats: true,
                  })
                  .pipe(Effect.map((result) => toPage(toPullRequestRows(result.search))))
              : client
                  .PullRequestList({
                    owner,
                    name,
                    states: LIST_STATES[input.state],
                    first: pageRows(after === null ? Math.min(rows, requestedRows) : rows),
                    after,
                    stats: true,
                  })
                  .pipe(
                    Effect.map((result) =>
                      toPage(toPullRequestRows(result.repository?.pullRequests)),
                    ),
                  )
            ).pipe(graphql(target)),
          (items) => !continues && matches(items).length >= input.limit,
        ).pipe(
          Effect.map(({ items: rawItems, rawCount, truncated: cutShort }) => {
            const items = continues ? rawItems.filter((item) => !isSeen(item)) : matches(rawItems);
            return {
              items: items.slice(0, input.limit),
              // Probe one raw row past the limit; malformed rows must not prematurely end paging.
              truncated:
                cutShort ||
                (continues
                  ? rawCount - (rawItems.length - items.length) > input.limit
                  : items.length > input.limit),
              continues,
            };
          }),
        );
      };
      // Unindexed repositories silently return no search rows, and search can fail while the
      // listing answers. The listing cannot apply a text query or an `updated:<=` cursor.
      const listingServes = input.cursor === undefined && (input.query?.trim().length ?? 0) === 0;
      const listed = read(true).pipe(
        Effect.matchEffect({
          onSuccess: (batch) =>
            batch.items.length > 0 || !listingServes ? Effect.succeed(batch) : read(false),
          onFailure: (error) =>
            listingServes && isGitHubServerError(error) ? read(false) : Effect.fail(error),
        }),
        Effect.filterOrElse(
          (batch) => !stacks || batch.items.length === 0,
          (batch) =>
            Effect.forEach(
              batch.items,
              (item) => {
                const lookup = pullRequestLookup({
                  repository: input.repository,
                  number: item.number,
                });
                if (lookup === null) return Effect.succeed(item);
                return GraphQLResolver.request(lookup, stackMembershipResolver).pipe(
                  Effect.map((result) => {
                    const pullRequest = result.repository?.pullRequest;
                    const stack = pullRequest == null ? undefined : toStackMembership(pullRequest);
                    return stack === undefined ? item : { ...item, stack };
                  }),
                  Effect.catch((error) =>
                    Effect.logWarning("Pull request stack membership enrichment failed", {
                      operation: "listPullRequestStackMemberships",
                      host: input.host,
                      error: error._tag,
                    }).pipe(Effect.as(item)),
                  ),
                );
              },
              { concurrency: "unbounded" },
            ).pipe(
              Effect.provideService(GitHubGraphQlClient.GitHubGraphQlTarget, {
                host: input.host,
                operation: "listPullRequestStackMemberships",
              }),
              Effect.map((items) => ({ ...batch, items })),
            ),
        ),
      );
      // GitHub answers a private repository the token cannot see as missing, and its error names
      // the credential that request carried. A personal credential is pinned for the whole
      // read, so a token changed mid-read does not split it; the app keeps the policy's fallback.
      const host = normalizeHost(input.host);
      return api.credential(host).pipe(
        Effect.flatMap(({ token, fingerprint, source, account }) =>
          source === undefined || source === "app"
            ? listed
            : listed.pipe(
                Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
                  host,
                  token,
                  credentialFingerprint: fingerprint,
                  source,
                  ...(account === undefined ? {} : { account }),
                }),
              ),
        ),
      );
    }),

    searchPullRequests: Effect.fn("GitHubPullRequestApi.searchPullRequests")(function* (input) {
      const query = searchQuery(input);
      if (query === null) {
        return yield* new GitHubRepositorySelectorError({
          cwd: input.cwd,
          operation: "searchPullRequests",
        });
      }
      // Search cannot exclude numbers, so the rows already delivered at the boundary come back
      // first; read past them so they do not use up the limit.
      const seenAt = new Set(
        (input.cursor?.seenAt ?? []).map(
          ({ repository, number }) => `${repository.trim().toLowerCase()}#${number}`,
        ),
      );
      const stacks = input.host.toLowerCase() === "github.com";
      let endedShort = false;
      const {
        items: rawItems,
        rawCount,
        truncated,
      } = yield* collect(
        Math.min(input.limit + 1, PULL_REQUEST_SEARCH_MAX_ROWS) + seenAt.size,
        (after, rows) =>
          (stacks
            ? client.PullRequestSearchWithStacks({
                q: query,
                first: pageRows(rows),
                after,
                stats: false,
              })
            : client.PullRequestSearch({ q: query, first: pageRows(rows), after, stats: false })
          ).pipe(
            graphql({ ...input, operation: "searchPullRequests" }),
            Effect.map(({ search }) => {
              const page = toPullRequestRows(search);
              // A short page that says it has more is where this read stops, not a gap to read past.
              const short = page.endCursor !== null && page.rawCount < pageRows(rows);
              if (short) endedShort = true;
              return {
                items: page.rows.flatMap(({ item, repository }) =>
                  repository === null ? [] : [{ ...item, repository }],
                ),
                rawCount: page.rawCount,
                endCursor: short ? null : page.endCursor,
              };
            }),
          ),
      );
      const items = rawItems.filter(
        (item) =>
          item.updatedAt !== input.cursor?.updatedBefore ||
          !seenAt.has(`${item.repository.trim().toLowerCase()}#${item.number}`),
      );
      return {
        items: items.slice(0, input.limit),
        truncated:
          truncated || endedShort || rawCount - (rawItems.length - items.length) > input.limit,
      };
    }),

    listMergeability: Effect.fn("GitHubPullRequestApi.listMergeability")((input) =>
      client.PullRequestMergeability({ ids: input.ids }, { partial: true }).pipe(
        graphql({ ...input, operation: "listMergeability" }),
        Effect.map(({ data }) =>
          data.nodes.filter((node): node is NodesPullRequest => node?.__typename === "PullRequest"),
        ),
      ),
    ),

    listPullRequestStats: Effect.fn("GitHubPullRequestApi.listPullRequestStats")(
      function* (input) {
        const lookups = input.changeRequests.map((changeRequest) => ({
          changeRequest,
          lookup: pullRequestLookup(changeRequest),
        }));
        if (lookups.some(({ lookup }) => lookup === null)) {
          return yield* new GitHubRepositorySelectorError({
            cwd: input.cwd,
            operation: "listPullRequestStats",
          });
        }
        const stats = yield* Effect.forEach(
          lookups,
          ({ changeRequest, lookup }) =>
            GraphQLResolver.request(lookup!, statsResolver).pipe(
              Effect.map((result) => {
                const pullRequest = result.repository?.pullRequest;
                return pullRequest == null
                  ? []
                  : [{ ...changeRequest, ...pullRequest } satisfies GitHubPullRequestStat];
              }),
              Effect.catchIf(isNotFoundOnly, () => Effect.succeed([])),
            ),
          { concurrency: "unbounded" },
        );
        return stats.flat();
      },
      (effect, input) =>
        effect.pipe((effect) =>
          batchedRead({ ...input, operation: "listPullRequestStats" }, effect),
        ),
    ),

    getPullRequestSummary,
    getPullRequestWatchFingerprint,
    pullRequestEvents: yield* GitHubPullRequestEvents.make,

    getPullRequestDetail,
    getPullRequestPreview: Effect.fn("GitHubPullRequestApi.getPullRequestPreview")(
      function (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const operation = "getPullRequestPreview";
        return client
          .PullRequestPreview({ owner, name, number: input.number })
          .pipe(
            graphql({ ...input, operation }),
            Effect.map(toPullRequestPreview),
            Effect.flatMap(found({ ...input, operation })),
          );
      },
    ),
    listWorkflowRunsRequiringApproval,
    listUnfinishedWorkflowRuns: Effect.fn("GitHubPullRequestApi.listUnfinishedWorkflowRuns")(
      function (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        // Read with every pull request detail, so revalidate it.
        return revalidatedRestRead({
          cwd: input.cwd,
          host: input.host,
          operation: "listUnfinishedWorkflowRuns",
          path: `repos/${owner}/${name}/actions/runs?head_sha=${encodeURIComponent(input.headSha)}&per_page=100`,
          decode: decodeUnfinishedWorkflowRunsJson,
        });
      },
    ),

    getPullRequestStack: Effect.fn("GitHubPullRequestApi.getPullRequestStack")(function (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      // Polled by the pull request sync for every linked pull request, so revalidate it.
      return revalidatedRestRead({
        cwd: input.cwd,
        host: input.host,
        operation: "getPullRequestStack",
        path: `repos/${owner}/${name}/stacks?pull_request=${input.number}`,
        decode: decodePullRequestStacksJson,
      }).pipe(
        // oxlint-disable-next-line effecttsgo/flat-map-conditional-to-filter-or-fail -- the fallback needs a non-null stack, which a predicate that also reads includeDetails cannot refine.
        Effect.flatMap((stack) => {
          if (!input.includeDetails || stack === null) return Effect.succeed(stack);
          return restRead({
            cwd: input.cwd,
            host: input.host,
            operation: "getPullRequestStack",
            path: `repos/${owner}/${name}/stacks/${stack.number}`,
            decode: (raw) => decodePullRequestStacksJson(`[${raw}]`),
          });
        }),
        // 404 means stacks are unsupported; other failures must preserve synced stacks for a retry.
        Effect.catchTags({
          GitHubApiNotFoundError: () => Effect.succeed(null),
        }),
      );
    }),

    linkPullRequestStack: Effect.fn("GitHubPullRequestApi.linkPullRequestStack")((input) =>
      linkGitHubPullRequestStack(input).pipe(Effect.provideService(GitHubRest.GitHubRest, api)),
    ),

    getPullRequestArtifacts: Effect.fn("GitHubPullRequestApi.getPullRequestArtifacts")(
      function* (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const operation = "getPullRequestArtifacts";
        const commit = input.headSha ? `&commit_oid=${encodeURIComponent(input.headSha)}` : "";
        const response = yield* api.rest({
          host: input.host,
          operation,
          path: `repos/${owner}/${name}/pulls/${input.number}/artifacts?per_page=5&page=${input.page}${commit}`,
          maxResponseBytes: ARTIFACT_PAGE_BYTES,
        });
        const rows = yield* decodeWith(input.cwd, operation, decodeArtifacts, response.body);
        return {
          items: rows.map((row) => ({
            number: row.number,
            name: row.name,
            author: row.updated_by_actor?.login ?? null,
            commitSha: row.commit_oid,
            type: row.type,
            updatedAt: row.updated_at,
            body:
              row.body.length > ARTIFACT_BODY_CHARS
                ? Buffer.from(row.body.slice(0, ARTIFACT_BODY_CHARS)).toString()
                : row.body,
            truncated: row.body.length > ARTIFACT_BODY_CHARS,
            markdown: row.type === "generic" && row.body.length <= 65_536 ? row.body : null,
            ...(row.type === "embedded_html" && Buffer.byteLength(row.body) <= ARTIFACT_HTML_BYTES
              ? { html: row.body }
              : {}),
          })),
          hasNextPage: response.headers.link?.includes('rel="next"') ?? false,
        };
      },
    ),

    getPullRequestConversation: Effect.fn("GitHubPullRequestApi.getPullRequestConversation")(
      function* (input, cursor) {
        const { owner, name } = parseRepositorySelector(input.repository);
        let remarksReadAt: number | undefined;
        const target = { ...input, operation: "getPullRequestConversation" };
        const remarks: PullRequestComment[] = [];
        const entries: GitHubReviewThreadEntry[] = [];
        const dismissals = new Map<string, string>();
        let commentsAfter: string | null = cursor?.commentsAfter ?? null;
        let reviewsAfter: string | null = cursor?.reviewsAfter ?? null;
        let threadsAfter: string | null = null;
        let dismissalsAfter: string | null = null;
        const repeatedComment = trackCursors(commentsAfter);
        const repeatedReview = trackCursors(reviewsAfter);
        const repeatedThread = trackCursors();
        const repeatedDismissal = trackCursors();
        for (let page = 0; page < REVIEW_THREAD_PAGES; page++) {
          const initial = page === 0 && cursor === undefined;
          const read: NonNullable<ReturnType<typeof toConversationPage>> = yield* client
            .PullRequestConversation({
              owner,
              name,
              number: input.number,
              withComments: initial || commentsAfter !== null,
              commentsAfter,
              withReviews: initial || reviewsAfter !== null,
              reviewsAfter,
              withThreads: initial || threadsAfter !== null,
              threadsAfter,
              withDismissals:
                initial || (page === 0 && reviewsAfter !== null) || dismissalsAfter !== null,
              dismissalsAfter,
            })
            .pipe(
              graphql({
                ...target,
                ...(initial && {
                  onResponseDate: (time: number) => {
                    remarksReadAt = time;
                  },
                }),
              }),
              Effect.map(toConversationPage),
              Effect.flatMap(found(target)),
            );
          if (
            read.missingCursor ||
            repeatedComment(read.commentsAfter) ||
            repeatedReview(read.reviewsAfter) ||
            repeatedThread(read.threadsAfter) ||
            repeatedDismissal(read.dismissalsAfter)
          ) {
            return yield* readError(
              input.cwd,
              target.operation,
              new Error("Invalid conversation cursor."),
            );
          }
          remarks.push(...read.remarks);
          entries.push(...read.threads);
          for (const [id, message] of read.dismissals) dismissals.set(id, message);
          ({ commentsAfter, reviewsAfter, threadsAfter, dismissalsAfter } = read);
          if (!commentsAfter && !reviewsAfter && !threadsAfter && !dismissalsAfter) break;
        }
        const threads = threadConversation(entries, threadsAfter);
        const topLevelCommentsTruncated = commentsAfter !== null || reviewsAfter !== null;
        return {
          comments: [
            ...remarks.map((comment) => ({ ...comment, body: reviewBody(comment, dismissals) })),
            ...threads.comments,
          ].sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
          commentCount: remarks.length + threads.commentCount,
          commentsTruncated: topLevelCommentsTruncated || threads.truncated,
          ...(remarksReadAt !== undefined && { remarksReadAt }),
          ...(topLevelCommentsTruncated ? { nextRemarks: { commentsAfter, reviewsAfter } } : {}),
          reviewThreads: threads.reviewThreads,
          reviewThreadsTruncated: threads.reviewThreadsTruncated,
          commits: [],
        };
      },
    ),

    getPullRequestActivity: Effect.fn("GitHubPullRequestApi.getPullRequestActivity")(
      function* (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        let author: PullRequestActor | null = null;
        let commits: ReadonlyArray<PullRequestCommit> = [];
        let nonMergeCommitIds: ReadonlyArray<string> = [];
        const remarks: PullRequestComment[] = [];
        let commentsAfter: string | null = null;
        let reviewsAfter: string | null = null;
        let withComments = true;
        let withReviews = true;
        const target = { ...input, operation: "getPullRequestActivity" };
        const readPage = Effect.fn("GitHubPullRequestApi.readActivityPage")(function* (
          page: number,
        ) {
          const read: GitHubPullRequestActivityPage = yield* client
            .PullRequestActivity({
              owner,
              name,
              number: input.number,
              head: page === 0,
              withComments,
              commentsAfter,
              withReviews,
              reviewsAfter,
            })
            .pipe(
              graphql(target),
              Effect.map(toPullRequestActivityPage),
              Effect.flatMap(found(target)),
            );
          if (page === 0) {
            author = read.author ?? null;
            commits = read.commits ?? [];
            nonMergeCommitIds = read.nonMergeCommitIds;
          }
          remarks.push(...read.remarks);
          commentsAfter = read.nextCommentsCursor;
          reviewsAfter = read.nextReviewsCursor;
          withComments = withComments && commentsAfter !== null;
          withReviews = withReviews && reviewsAfter !== null;
        });
        yield* readPage(0);
        const laterPages = Effect.gen(function* () {
          for (let page = 1; page < REVIEW_THREAD_PAGES; page++) {
            if (!withComments && !withReviews) return;
            yield* readPage(page);
          }
        });
        const emptyStats = toPullRequestCommitStats({ nodes: [] });
        const [, commitStats] = yield* Effect.all(
          [
            laterPages,
            nonMergeCommitIds.length === 0
              ? Effect.succeed(emptyStats)
              : client.PullRequestCommitStats({ ids: nonMergeCommitIds }).pipe(
                  graphql(target),
                  Effect.map(toPullRequestCommitStats),
                  Effect.orElseSucceed(() => emptyStats),
                ),
          ],
          { concurrency: 2 },
        );
        return {
          author,
          comments: remarks.toSorted((left, right) =>
            left.createdAt.localeCompare(right.createdAt),
          ),
          commits: commits.map((commit) => ({ ...commit, ...commitStats.get(commit.oid) })),
          truncated: commentsAfter !== null || reviewsAfter !== null,
        } satisfies GitHubPullRequestActivity;
      },
    ),

    getPullRequestDiff: Effect.fn("GitHubPullRequestApi.getPullRequestDiff")(function (input) {
      if (input.commit?.includes("..")) {
        if (input.cursor !== undefined)
          return Effect.fail(new GitHubDiffCursorError({ cwd: input.cwd }));
        return Effect.gen(function* () {
          const range = yield* readCommitScope({ ...input, commit: input.commit! });
          const { owner, name } = parseRepositorySelector(input.repository);
          const response = yield* api.rest({
            host: input.host,
            operation: "getPullRequestDiff",
            path: `repos/${owner}/${name}/compare/${range.base}...${range.head}`,
            accept: "application/vnd.github.diff",
            maxResponseBytes: DIFF_MAX_OUTPUT_BYTES,
            timeout: DIFF_TIMEOUT,
          });
          if (response.truncated)
            return yield* readError(
              input.cwd,
              "getPullRequestDiff",
              new Error("The selected commit range was too large to read."),
            );
          return { patch: response.body, truncated: false, nextCursor: null };
        });
      }
      const filesPage = (page: number) =>
        diffFilesPage({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          page,
          ...(input.commit === undefined ? {} : { commit: input.commit }),
        });
      if (input.commit !== undefined && !isCommitSha(input.commit)) {
        return Effect.fail(new GitHubDiffCommitError({ cwd: input.cwd }));
      }
      const { owner, name } = parseRepositorySelector(input.repository);
      const fullDiff = (maxResponseBytes: number) =>
        api.rest({
          host: input.host,
          operation: "getPullRequestDiff",
          path:
            input.commit === undefined
              ? `repos/${owner}/${name}/pulls/${input.number}`
              : `repos/${owner}/${name}/commits/${input.commit}`,
          accept: "application/vnd.github.diff",
          maxResponseBytes,
          timeout: DIFF_TIMEOUT,
        });
      // GitHub has no per-file diff, so a withheld file is cut from the whole patch here and
      // only its section reaches the client.
      if (input.path !== undefined) {
        const path = input.path;
        return fullDiff(WITHHELD_FILE_DIFF_MAX_OUTPUT_BYTES).pipe(
          Effect.flatMap((response) => {
            const section = response.truncated ? null : diffFileSection(response.body, path);
            if (section === null) {
              return Effect.fail(
                readError(
                  input.cwd,
                  "getPullRequestDiff",
                  new Error(
                    response.truncated
                      ? `The diff for ${path} is too large to load.`
                      : `GitHub's diff does not include ${path}.`,
                  ),
                ),
              );
            }
            return Effect.succeed({
              patch: truncateLongDiffLines(section, WITHHELD_FILE_MAX_LINE_LENGTH),
              truncated: false,
              nextCursor: null,
            });
          }),
        );
      }
      if (input.cursor !== undefined) {
        const page = diffCursorPage(input.cursor);
        return page === null
          ? Effect.fail(new GitHubDiffCursorError({ cwd: input.cwd }))
          : filesPage(page);
      }
      // A withheld file is read from the whole diff, so it is readable unless GitHub refused that.
      const readableFirstPage = () =>
        filesPage(1).pipe(
          Effect.map((slice): GitHubPullRequestDiffSlice => ({
            ...slice,
            withheldFilesReadable: true,
          })),
        );
      if (input.commit !== undefined) {
        return readableFirstPage();
      }
      return fullDiff(DIFF_MAX_OUTPUT_BYTES).pipe(
        Effect.flatMap((response) =>
          response.truncated
            ? readableFirstPage()
            : Effect.succeed({ patch: response.body, truncated: false, nextCursor: null }),
        ),
        // Above 300 changed files (or about 20,000 lines), GitHub returns 406; use the paged
        // files API. That refusal also covers a single file's read, so none is offered.
        Effect.catchTags({
          GitHubApiResponseError: (error) => filesPage(1).pipe(Effect.mapError(() => error)),
        }),
      );
    }),

    getPullRequestDiffFileContents,

    getReviewThreadComments: Effect.fn("GitHubPullRequestApi.getReviewThreadComments")(
      function (input, mode) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const variables = {
          owner,
          name,
          number: input.number,
          threadId: input.threadId,
          after: input.cursor,
        };
        const read =
          mode === "conversation"
            ? client.ConversationThreadComments(variables)
            : client.ReviewThreadComments(variables);
        return read.pipe(
          graphql({ ...input, operation: "getReviewThreadComments" }),
          Effect.map(toReviewThreadCommentsPage),
          Effect.flatMap(({ belongsToPullRequest, ...page }) =>
            belongsToPullRequest
              ? Effect.succeed(page)
              : Effect.fail(
                  new GitHubSubjectScopeError({
                    cwd: input.cwd,
                    operation: "getReviewThreadComments",
                  }),
                ),
          ),
        );
      },
    ),

    listReviewThreadComments: Effect.fn("GitHubPullRequestApi.listReviewThreadComments")(
      function* (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const target = { ...input, operation: "listReviewThreadComments" };
        const first: GitHubReviewThreadPage = yield* readRequestedReviewers(
          `${yield* refusalKey(input)}\0${input.number}`,
          50,
          (requestedReviewers) =>
            client.ReviewThreads({ owner, name, number: input.number, requestedReviewers }),
        ).pipe(graphql(target), Effect.map(toReviewThreadPage), Effect.flatMap(found(target)));
        const entries: GitHubReviewThreadEntry[] = [...first.threads];
        const avatarsByLogin = new Map(first.avatarsByLogin);
        const botLogins = new Set(first.botLogins);
        const { reviewers, reactions, reactionsById, editedAtById, commits, viewer } = first;
        const dismissalsByReviewId = new Map(first.dismissalsByReviewId);
        const dismissalCursor = first.nextDismissalCursor;
        let cursor = first.nextCursor;
        let page = 1;
        // Later pages carry the threads alone; the PR-wide fields above come from the first.
        while (cursor !== null && page < REVIEW_THREAD_PAGES) {
          const later: Pick<
            GitHubReviewThreadPage,
            "threads" | "nextCursor" | "avatarsByLogin" | "botLogins"
          > = yield* client
            .ReviewThreadPages({ owner, name, number: input.number, after: cursor })
            .pipe(
              graphql(target),
              Effect.map(toLaterReviewThreadPage),
              Effect.flatMap(found(target)),
            );
          entries.push(...later.threads);
          for (const login of later.botLogins) botLogins.add(login);
          for (const [login, avatarUrl] of later.avatarsByLogin)
            avatarsByLogin.set(login, avatarUrl);
          cursor = later.nextCursor;
          page += 1;
        }

        if (dismissalCursor !== null) {
          let after: string | null = dismissalCursor;
          const pages: Array<{
            readonly dismissalsByReviewId: ReadonlyMap<string, string>;
          }> = [];
          const seen = new Set<string>();
          // Carries on from the thread read's own cursor, which `GraphQLClient.pages` cannot.
          while (after !== null && pages.length < REVIEW_THREAD_PAGES && !seen.has(after)) {
            seen.add(after);
            const read: {
              readonly dismissalsByReviewId: ReadonlyMap<string, string>;
              readonly nextCursor: string | null;
            } = yield* client
              .ReviewDismissals({ owner, name, number: input.number, after })
              .pipe(
                graphql(target),
                Effect.map(toReviewDismissalsPage),
                Effect.flatMap(found(target)),
              );
            pages.push(read);
            after = read.nextCursor;
          }
          for (const read of pages)
            for (const [id, message] of read.dismissalsByReviewId)
              dismissalsByReviewId.set(id, message);
        }

        return {
          ...threadConversation(entries, cursor),
          dismissalsByReviewId,
          reactions,
          reactionsById,
          editedAtById,
          reviewers,
          avatarsByLogin,
          botLogins,
          commits,
          viewer,
        };
      },
    ),

    getViewerAccess: Effect.fn("GitHubPullRequestApi.getViewerAccess")(function (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const operation = "getViewerAccess";
      return client
        .ViewerPermissions({ owner, name, number: input.number })
        .pipe(
          graphql({ ...input, operation }),
          Effect.map(toViewerPermissions),
          Effect.flatMap(found({ ...input, operation })),
        );
    }),

    listReviewerCandidates: Effect.fn("GitHubPullRequestApi.listReviewerCandidates")(
      function (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const operation = "listReviewerCandidates";
        return client
          .ReviewerCandidates({ owner, name, number: input.number, query: input.query ?? null })
          .pipe(
            graphql({ ...input, operation, allowReserve: true }),
            Effect.map((result) => toReviewerCandidates(result, input.query)),
            Effect.flatMap(found({ ...input, operation })),
          );
      },
    ),

    setReviewerRequest: Effect.fn("GitHubPullRequestApi.setReviewerRequest")(function (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      return api
        .rest({
          host: input.host,
          operation: "setReviewerRequest",
          method: input.requested ? "POST" : "DELETE",
          path: `repos/${owner}/${name}/pulls/${input.number}/requested_reviewers`,
          body: buildReviewerRequest(input.reviewers),
        })
        .pipe(Effect.asVoid);
    }),

    listLabelCandidates: Effect.fn("GitHubPullRequestApi.listLabelCandidates")(function (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const operation = "listLabelCandidates";
      return client
        .LabelCandidates({ owner, name, number: input.number })
        .pipe(
          graphql({ ...input, operation, allowReserve: true }),
          Effect.map(toLabelCandidates),
          Effect.flatMap(found({ ...input, operation })),
        );
    }),

    listRepositoryLabels: Effect.fn("GitHubPullRequestApi.listRepositoryLabels")(function (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const operation = "listRepositoryLabels";
      return client
        .RepositoryLabels({ owner, name, query: input.query ?? null })
        .pipe(
          graphql({ ...input, operation, allowReserve: true }),
          Effect.map(toRepositoryLabels),
          Effect.flatMap(found({ ...input, operation })),
        );
    }),

    searchRepositoryAuthors: Effect.fn("GitHubPullRequestApi.searchRepositoryAuthors")(
      function (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const operation = "searchRepositoryAuthors";
        return client
          .RepositoryAuthors({ owner, name, query: input.query ?? null })
          .pipe(
            graphql({ ...input, operation, allowReserve: true }),
            Effect.map(toRepositoryAuthors),
            Effect.flatMap(found({ ...input, operation })),
          );
      },
    ),

    searchRepositoryReferences: Effect.fn("GitHubPullRequestApi.searchRepositoryReferences")(
      function (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const parsed = /^\d+$/.test(input.query ?? "") ? Number(input.query) : 0;
        // GraphQL validates `$number: Int!` even when `@include` skips the lookup.
        const exact = parsed > 0 && parsed <= 2_147_483_647;
        const search = (lookup: boolean) =>
          client.RepositoryReferences({
            owner,
            name,
            q: referenceSearchQuery(input.repository, input.query),
            number: lookup ? parsed : 0,
            exact: lookup,
          });
        return search(exact).pipe(
          // A missing number fails the whole query, which would discard the search results.
          Effect.catchIf(
            (error) => exact && isNotFoundOnly(error),
            () => search(false),
          ),
          graphql({ ...input, operation: "searchRepositoryReferences", allowReserve: true }),
          Effect.map(toRepositoryReferences),
        );
      },
    ),

    setLabels: Effect.fn("GitHubPullRequestApi.setLabels")(function (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const issue = `repos/${owner}/${name}/issues/${input.number}/labels`;
      if (input.applied) {
        return api
          .rest({
            host: input.host,
            operation: "setLabels",
            method: "POST",
            path: issue,
            body: buildLabelRequest(input.labels),
          })
          .pipe(Effect.asVoid);
      }
      return Effect.forEach(
        input.labels,
        (label) =>
          api.rest({
            host: input.host,
            operation: "setLabels",
            method: "DELETE",
            path: `${issue}/${encodeURIComponent(label)}`,
          }),
        { concurrency: 1, discard: true },
      );
    }),

    runPullRequestAction: Effect.fn("GitHubPullRequestApi.runPullRequestAction")(function (input) {
      if (input.action === "delete-branch") {
        return Effect.gen(function* () {
          if (input.stackNumber !== undefined) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "stack",
            });
          }
          const { owner, name } = parseRepositorySelector(input.repository);
          const target = { ...input, operation: "deletePullRequestBranch" };
          const branch = yield* client
            .PullRequestBranchToDelete({ owner, name, number: input.number })
            .pipe(
              graphql({ ...target, allowReserve: true }),
              Effect.map((result) => result.repository?.pullRequest ?? null),
              Effect.flatMap(found(target)),
            );
          if (branch.state === "OPEN") {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "open-pr",
            });
          }
          const repositoryId = branch.headRepository?.id;
          if (!repositoryId || !branch.headRefName || !branch.headRefOid) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "source-unavailable",
            });
          }
          if (branch.headRefName === branch.baseRefName) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "unsafe-branch",
            });
          }
          const ref = `refs/heads/${branch.headRefName}`;
          const source = yield* client
            .PullRequestSourceBranch({ repositoryId, ref })
            .pipe(graphql({ ...target, allowReserve: true }));
          const repository = source.node?.__typename === "Repository" ? source.node : null;
          if (repository === null) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "source-unavailable",
            });
          }
          if (repository.ref === null) return;
          if (
            repository.defaultBranchRef === null ||
            branch.headRefName === repository.defaultBranchRef.name
          ) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "unsafe-branch",
            });
          }
          if (repository.ref.target?.oid !== branch.headRefOid) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "head-changed",
            });
          }
          yield* client
            .DeletePullRequestBranch({
              input: {
                repositoryId,
                refUpdates: [
                  {
                    name: ref,
                    beforeOid: branch.headRefOid,
                    afterOid: "0000000000000000000000000000000000000000",
                  },
                ],
              },
            })
            .pipe(graphql(target));
        });
      }
      if (input.stackNumber !== undefined) {
        const stackNumber = input.stackNumber;
        const target = { ...input, operation: "runPullRequestAction" };
        // A stack auto-merge request sits on the layer it was armed on and covers those below.
        if (input.action === "disable-auto-merge")
          return pullRequestNodeId(target).pipe(
            Effect.flatMap((pullRequestId) =>
              actionSummary(
                client
                  .DisableStackAutoMerge({ pullRequestId })
                  .pipe(Effect.map((result) => result.disablePullRequestAutoMerge?.pullRequest)),
              ).pipe(graphql(target)),
            ),
          );
        const stackAction = (action: typeof input.action) =>
          runGitHubStackAction({
            ...input,
            action,
            stackNumber,
            resolveMergeMethod: (branch) =>
              readBranchMergeCapabilities({ ...target, allowReserve: true }, branch).pipe(
                Effect.flatMap((capabilities) =>
                  resolveGitHubMergeMethod(branch, capabilities, input.mergeMethod),
                ),
              ),
          }).pipe(
            Effect.provideService(GitHubRest.GitHubRest, api),
            Effect.provideService(GitHubAppAccess.GitHubAppAccess, appAccess),
            Effect.provideService(GitHubRequestPolicy.GitHubRequestPolicy, policy),
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(SourceControlHost.SourceControlHost, sourceControlHost),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
        if (input.action !== "enable-auto-merge")
          return stackAction(input.action).pipe(Effect.asVoid);
        const expectedHeadOid = input.expectedStackHeads?.find(
          (layer) => layer.number === input.number,
        )?.headSha;
        return stackAction("enable-auto-merge").pipe(
          Effect.flatMap((method) => {
            if (method === undefined) return Effect.void;
            return pullRequestNodeId(target).pipe(
              Effect.flatMap((pullRequestId) =>
                actionSummary(
                  client
                    .EnablePullRequestAutoMerge({
                      input: {
                        pullRequestId,
                        mergeMethod: GRAPHQL_MERGE_METHODS[method],
                        ...(expectedHeadOid === undefined ? {} : { expectedHeadOid }),
                        includeStack: true,
                      },
                    })
                    .pipe(Effect.map((result) => result.enablePullRequestAutoMerge?.pullRequest)),
                ).pipe(graphql(target)),
              ),
            );
          }),
          // Like `gh pr merge --auto`: a stack that can merge now merges, re-pinned to its heads.
          Effect.catchIf(
            (error) =>
              error._tag === "GitHubApiResponseError" &&
              (error.githubErrors ?? []).some((message) => message.includes("already mergeable")),
            () => stackAction("merge").pipe(Effect.asVoid),
          ),
        );
      }
      if (input.action === "revert") {
        return pullRequestNodeId({ ...input, operation: "revertPullRequest" }).pipe(
          Effect.flatMap((pullRequestId) =>
            client
              .RevertPullRequest({ pullRequestId })
              .pipe(graphql({ ...input, operation: "revertPullRequest" })),
          ),
          Effect.asVoid,
        );
      }
      if (input.action === "approve-workflows") {
        const { owner, name } = parseRepositorySelector(input.repository);
        return getPullRequestDetail(input).pipe(
          Effect.flatMap((detail) => {
            if (detail.headSha == null || detail.headRepositoryOwner == null) {
              return Effect.fail(
                new GitHubWorkflowApprovalHeadUnavailableError({
                  cwd: input.cwd,
                  number: input.number,
                }),
              );
            }
            const expectedHeadSha = detail.headSha;
            const expectedHeadBranch = detail.headBranch;
            const expectedHeadRepositoryOwner = detail.headRepositoryOwner;
            return listWorkflowRunsRequiringApproval({
              ...input,
              headSha: expectedHeadSha,
              headBranch: expectedHeadBranch,
              headRepositoryOwner: expectedHeadRepositoryOwner,
              isCrossRepository: detail.isCrossRepository === true,
            }).pipe(
              Effect.flatMap((runs) =>
                Effect.forEach(
                  runs,
                  (run) =>
                    getPullRequestDetail(input).pipe(
                      Effect.flatMap((current) => {
                        if (current.headSha == null || current.headRepositoryOwner == null) {
                          return Effect.fail(
                            new GitHubWorkflowApprovalHeadUnavailableError({
                              cwd: input.cwd,
                              number: input.number,
                            }),
                          );
                        }
                        if (
                          current.isCrossRepository !== detail.isCrossRepository ||
                          current.headSha !== expectedHeadSha ||
                          current.headBranch !== expectedHeadBranch ||
                          current.headRepositoryOwner.toLowerCase() !==
                            expectedHeadRepositoryOwner.toLowerCase()
                        ) {
                          return Effect.fail(
                            new GitHubWorkflowApprovalHeadChangedError({
                              cwd: input.cwd,
                              number: input.number,
                            }),
                          );
                        }
                        return listWorkflowRunsRequiringApproval({
                          ...input,
                          headSha: current.headSha,
                          headBranch: current.headBranch,
                          headRepositoryOwner: current.headRepositoryOwner,
                          isCrossRepository: detail.isCrossRepository === true,
                        });
                      }),
                      Effect.flatMap((currentRuns) =>
                        currentRuns.some((current) => current.id === run.id)
                          ? api
                              .rest({
                                host: input.host,
                                operation: "approveWorkflowRun",
                                method: "POST",
                                path: `repos/${owner}/${name}/actions/runs/${run.id}/approve`,
                                discardSuccessBody: true,
                              })
                              .pipe(Effect.asVoid)
                          : Effect.void,
                      ),
                    ),
                  { concurrency: 1, discard: true },
                ),
              ),
            );
          }),
        );
      }
      const action = input.action;
      if (action in simpleActionMutations) {
        const mutate = simpleActionMutations[action as keyof typeof simpleActionMutations];
        return pullRequestNodeId({ ...input, operation: "runPullRequestAction" }).pipe(
          Effect.flatMap((pullRequestId) =>
            actionSummary(mutate(pullRequestId)).pipe(
              graphql({ ...input, operation: "runPullRequestAction" }),
            ),
          ),
        );
      }
      return Effect.gen(function* () {
        const { owner, name } = parseRepositorySelector(input.repository);
        // Fresh head and merge-queue state determine the mutation's revision and route.
        const target = { ...input, operation: "runPullRequestAction" };
        const variables = {
          owner,
          name,
          number: input.number,
          headRef: `refs/pull/${input.number}/head`,
        };
        const read =
          input.host.toLowerCase() === "github.com"
            ? client
                .PullRequestActionState({
                  ...variables,
                  branchRules: action === "merge" || action === "enable-auto-merge",
                })
                .pipe(toleratingMissingPullRef(decodePullRequestActionState))
            : client
                .PullRequestActionStateEnterprise(variables)
                .pipe(toleratingMissingPullRef(decodePullRequestActionStateEnterprise));
        const repository = yield* read.pipe(
          graphql({ ...target, allowReserve: true }),
          Effect.map((result: PullRequestActionState.Result) => result.repository),
          Effect.flatMap(found(target)),
        );
        const state = yield* found(target)(repository.pullRequest);
        if (action === "disable-auto-merge") {
          return yield* actionSummary(
            state.isInMergeQueue
              ? client
                  .DequeuePullRequest({ pullRequestId: state.id })
                  .pipe(
                    Effect.map((result) => result.dequeuePullRequest?.mergeQueueEntry?.pullRequest),
                  )
              : client
                  .DisablePullRequestAutoMerge({ pullRequestId: state.id })
                  .pipe(Effect.map((result) => result.disablePullRequestAutoMerge?.pullRequest)),
          ).pipe(graphql(target));
        }
        if (action === "update-branch") {
          if (state.baseRef?.compare?.behindBy === 0) return;
          return yield* client
            .UpdatePullRequestBranch({
              pullRequestId: state.id,
              expectedHeadOid: state.headRefOid,
              updateMethod: input.updateMethod === "rebase" ? "REBASE" : "MERGE",
            })
            .pipe(
              Effect.map((result) => result.updatePullRequestBranch?.pullRequest),
              actionSummary,
              graphql(target),
            );
        }
        if (
          action === "merge" &&
          input.adminOverride === true &&
          input.expectedHeadSha === undefined
        ) {
          return yield* new GitHubMergeHeadError({ number: input.number, reason: "unconfirmed" });
        }
        // A bypass merge skips the queue, so its head is pinned here rather than left to the host.
        if (
          action === "merge" &&
          input.adminOverride === true &&
          input.expectedHeadSha !== state.headRefOid
        ) {
          return yield* new GitHubMergeHeadError({ number: input.number, reason: "changed" });
        }
        const ready = IMMEDIATELY_MERGEABLE.has(state.mergeStateStatus);
        const adminOverride = action === "merge" && input.adminOverride === true;
        if (
          !adminOverride &&
          state.isMergeQueueEnabled &&
          (ready || !repository.autoMergeAllowed)
        ) {
          return yield* client
            .EnqueuePullRequest({
              input: {
                pullRequestId: state.id,
                expectedHeadOid: input.expectedHeadSha ?? state.headRefOid,
              },
            })
            .pipe(
              Effect.map((result) => result.enqueuePullRequest?.mergeQueueEntry?.pullRequest),
              actionSummary,
              graphql(target),
            );
        }
        const capabilities = yield* readPullRequestMergeCapabilities(
          { ...target, allowReserve: true },
          repository,
          state,
        );
        const method = yield* resolveGitHubMergeMethod(
          state.stack?.baseRefName ?? state.baseRefName,
          capabilities,
          state.isMergeQueueEnabled ? undefined : input.mergeMethod,
        );
        let body: string | undefined;
        let expectedHead = input.expectedHeadSha;
        if (
          !state.isMergeQueueEnabled &&
          input.removeAgentCreditsOnMerge === true &&
          method !== "rebase"
        ) {
          const message = yield* client
            .PullRequestMergeMessage({
              owner,
              name,
              number: input.number,
              method: GRAPHQL_MERGE_METHODS[method],
            })
            .pipe(
              graphql({ ...target, allowReserve: true }),
              Effect.map((result) => result.repository?.pullRequest ?? null),
              Effect.flatMap(found(target)),
            );
          // GitHub's merge queue chooses its own message and ignores custom text.
          if (!message.isMergeQueueEnabled) {
            const cleaned = removeAgentCredits(message.viewerMergeBodyText);
            if (cleaned !== message.viewerMergeBodyText) {
              body = cleaned;
              if (expectedHead !== undefined && expectedHead !== message.headRefOid) {
                return yield* new GitHubMergeHeadError({
                  number: input.number,
                  reason: "changed",
                });
              }
              expectedHead = message.headRefOid;
            }
          }
        }
        const auto =
          !adminOverride &&
          (state.isMergeQueueEnabled || (action === "enable-auto-merge" && !ready));
        const merge = {
          pullRequestId: state.id,
          mergeMethod: GRAPHQL_MERGE_METHODS[method],
          ...((input.expectedHeadSha ?? expectedHead) === undefined
            ? {}
            : { expectedHeadOid: input.expectedHeadSha ?? expectedHead }),
          ...(body === undefined ? {} : { commitBody: body }),
        };
        return yield* actionSummary(
          auto
            ? client
                .EnablePullRequestAutoMerge({ input: merge })
                .pipe(Effect.map((result) => result.enablePullRequestAutoMerge?.pullRequest))
            : client
                .MergePullRequest({ input: merge })
                .pipe(Effect.map((result) => result.mergePullRequest?.pullRequest)),
        ).pipe(graphql(target));
      });
    }),

    uploadAttachment: Effect.fn("GitHubPullRequestApi.uploadAttachment")(function* (input) {
      const host = input.host.toLowerCase();
      if (host !== "github.com" && !host.endsWith(".ghe.com"))
        return yield* readError(
          input.cwd,
          "uploadAttachment",
          new Error(
            "Local attachments are supported on GitHub.com and GitHub Enterprise Cloud. Paste a hosted link for this host.",
          ),
        );
      const repository = yield* api.rest({
        host,
        operation: "uploadAttachment",
        path: `repos/${input.repository}`,
      });
      const decoded = yield* decodeAttachmentRepository(repository.body).pipe(
        Effect.mapError((cause) => readError(input.cwd, "uploadAttachment", cause)),
      );
      const result = yield* api.rest({
        host,
        operation: "uploadAttachment",
        method: "POST",
        path: "user-attachments/assets",
        timeout: "2 minutes",
        upload: {
          repositoryId: decoded.id,
          name: input.name,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
          stream: fileSystem.stream(input.path),
        },
      });
      const asset = yield* decodeAttachmentAsset(result.body).pipe(
        Effect.mapError((cause) => readError(input.cwd, "uploadAttachment", cause)),
      );
      const url = yield* Effect.try({
        try: () => new URL(asset.url),
        catch: (cause) => readError(input.cwd, "uploadAttachment", cause),
      });
      if (
        url.protocol !== "https:" ||
        (url.hostname !== host && url.hostname !== `uploads.${host}`)
      )
        return yield* readError(
          input.cwd,
          "uploadAttachment",
          new Error("GitHub returned an invalid attachment URL."),
        );
      return { url: asset.url };
    }),

    commentOnPullRequest: Effect.fn("GitHubPullRequestApi.commentOnPullRequest")(function (input) {
      return pullRequestNodeId({ ...input, operation: "commentOnPullRequest" }).pipe(
        Effect.flatMap((subjectId) =>
          client
            .AddComment({ subjectId, body: input.body })
            .pipe(graphql({ ...input, operation: "commentOnPullRequest" })),
        ),
        Effect.asVoid,
      );
    }),

    readCheckLogs: Effect.fn("GitHubPullRequestApi.readCheckLogs")(function* (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const readCheckRun = <A, E>(path: string, decode: (body: string) => Effect.Effect<A, E>) =>
        api
          .rest({ host: input.host, operation: "readCheckRun", path })
          .pipe(Effect.flatMap((response) => decode(response.body)));
      // A job that never started (billing block, skipped) or whose log expired has no log;
      // its check run (an Actions job id is its check run id) says why.
      const missingLog = (check: ProviderCheckReference, jobId: string, fallback: string) =>
        Effect.all(
          [
            readCheckRun(`repos/${owner}/${name}/check-runs/${jobId}`, decodeCheckRun),
            readCheckRun(
              `repos/${owner}/${name}/check-runs/${jobId}/annotations?per_page=50`,
              decodeCheckRunAnnotations,
            ),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([run, annotations]) =>
            [
              `GitHub returned no log for this job${run.conclusion ? `; it concluded ${run.conclusion}` : ""}.`,
              run.output?.title,
              run.output?.summary,
              ...annotations.map(
                (annotation) =>
                  `${annotation.annotation_level ? `${annotation.annotation_level}: ` : ""}${annotation.message}`,
              ),
            ]
              .filter((line) => typeof line === "string" && line.trim() !== "")
              .join("\n"),
          ),
          Effect.catchTags({
            GitHubApiNotFoundError: () => Effect.succeed(fallback),
            GitHubApiResponseError: () => Effect.succeed(fallback),
            SchemaError: () => Effect.succeed(fallback),
          }),
          Effect.map((detail) => ({ ...check, log: null, truncated: false, detail })),
        );
      return yield* Effect.forEach(
        input.checks,
        (check) => {
          const jobId = gitHubActionsJobId(check.url);
          if (jobId === null) {
            return Effect.succeed({
              ...check,
              log: null,
              truncated: false,
              detail: "This check is not a GitHub Actions job, so GitHub holds no log for it.",
            });
          }
          // The log is a redirect to storage; fetch drops the credential when it leaves GitHub.
          return api
            .rest({
              host: input.host,
              operation: "readCheckLog",
              path: `repos/${owner}/${name}/actions/jobs/${jobId}/logs`,
              maxResponseBytes: CHECK_LOG_MAX_BYTES,
              timeout: "60 seconds",
            })
            .pipe(
              Effect.map((response) => {
                const tail = tailLogLines(response.body, input.tailLines);
                return {
                  ...check,
                  log: tail.log,
                  truncated: tail.truncated || response.truncated,
                  detail: response.truncated
                    ? "The log is too large; this is from its start."
                    : null,
                };
              }),
              // Sign-in and rate-limit failures fail the call; the rest are this check's.
              Effect.catchTags({
                GitHubApiNotFoundError: (error) => missingLog(check, jobId, error.withinRepository),
                GitHubApiResponseError: (error) => missingLog(check, jobId, error.message),
              }),
            );
        },
        { concurrency: 4 },
      );
    }),

    rerunChecks: Effect.fn("GitHubPullRequestApi.rerunChecks")(function* (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const root = `repos/${owner}/${name}/actions`;
      const located = yield* Effect.forEach(
        input.checks,
        (check): Effect.Effect<LocatedCheckJob, GitHubPullRequestApiError> => {
          const jobId = gitHubActionsJobId(check.url);
          if (jobId === null)
            return Effect.succeed({ check, jobId, runId: null, detail: NOT_A_JOB });
          return api
            .rest({ host: input.host, operation: "readCheckJob", path: `${root}/jobs/${jobId}` })
            .pipe(
              Effect.flatMap((response) => decodeActionsJob(response.body)),
              Effect.map((job) => ({ check, jobId, runId: job.run_id, detail: null })),
              Effect.catchTags({
                GitHubApiNotFoundError: (error) =>
                  Effect.succeed({ check, jobId, runId: null, detail: error.withinRepository }),
                GitHubApiResponseError: (error) =>
                  Effect.succeed({ check, jobId, runId: null, detail: error.message }),
                SchemaError: () => Effect.succeed({ check, jobId, runId: null, detail: NOT_A_JOB }),
              }),
            );
        },
        { concurrency: 4 },
      );
      // GitHub refuses a second job re-run while the run re-runs, so a run's jobs go together.
      const byRun = new Map<number, Array<LocatedCheckJob>>();
      for (const entry of located) {
        if (entry.runId === null) continue;
        byRun.set(entry.runId, [...(byRun.get(entry.runId) ?? []), entry]);
      }
      const post = (path: string) =>
        api.rest({ host: input.host, operation: "rerunChecks", method: "POST", path }).pipe(
          Effect.as<string | null>(null),
          Effect.catchTags({
            GitHubApiNotFoundError: (error) => Effect.succeed(error.withinRepository),
            GitHubApiResponseError: (error) => Effect.succeed(error.message),
          }),
        );
      const failedJobsOf = (runId: number) =>
        api
          .rest({
            host: input.host,
            operation: "readRunJobs",
            path: `${root}/runs/${runId}/jobs?filter=latest&per_page=100`,
          })
          .pipe(
            Effect.flatMap((response) => decodeRunJobs(response.body)),
            // Jobs past the first page are unseen, so such a run counts as unknown.
            Effect.map(({ total_count, jobs }) =>
              total_count > jobs.length
                ? new Set<string>()
                : new Set(
                    jobs
                      .filter((job) => FAILED_CONCLUSIONS.has(job.conclusion ?? ""))
                      .map((job) => String(job.id)),
                  ),
            ),
            Effect.catchTags({
              GitHubApiNotFoundError: () => Effect.succeed(new Set<string>()),
              GitHubApiResponseError: () => Effect.succeed(new Set<string>()),
              SchemaError: () => Effect.succeed(new Set<string>()),
            }),
          );
      const outcomes = new Map<string | null, string | null>();
      yield* Effect.forEach(
        byRun,
        ([runId, jobs]) =>
          Effect.gen(function* () {
            const [first, ...rest] = jobs;
            if (first === undefined) return;
            if (rest.length > 0) {
              // Re-running a run's failed jobs fits only when they are exactly the selection.
              const failed = yield* failedJobsOf(runId);
              if (failed.size === jobs.length && jobs.every((job) => failed.has(job.jobId ?? ""))) {
                const detail = yield* post(`${root}/runs/${runId}/rerun-failed-jobs`);
                for (const job of jobs) outcomes.set(job.jobId, detail);
                return;
              }
            }
            outcomes.set(first.jobId, yield* post(`${root}/jobs/${first.jobId}/rerun`));
            for (const job of rest) outcomes.set(job.jobId, ONE_JOB_AT_A_TIME);
          }),
        { concurrency: 2, discard: true },
      );
      return located.map(({ check, jobId, runId, detail }) => {
        const outcome = runId === null ? detail : (outcomes.get(jobId) ?? null);
        return { name: check.name, rerun: runId !== null && outcome === null, detail: outcome };
      });
    }),

    saveDraftComment: Effect.fn("GitHubPullRequestApi.saveDraftComment")((input) =>
      draftReviewGate.withPermit(saveDraftComment(input)),
    ),
    discardDraftComment: Effect.fn("GitHubPullRequestApi.discardDraftComment")((input) =>
      draftReviewGate.withPermit(discardDraftComment(input)),
    ),
    submitReview: Effect.fn("GitHubPullRequestApi.submitReview")(function* (input) {
      if (
        input.pendingReviewId !== undefined ||
        (input.outdatedComments?.length ?? 0) > 0 ||
        input.comments.some((comment) => comment.hostedComment !== undefined)
      ) {
        return yield* draftReviewGate.withPermit(
          Effect.gen(function* () {
            const pending = yield* readPendingReview(input);
            if (input.expectedHeadSha !== undefined && pending.headSha !== input.expectedHeadSha) {
              return yield* readError(
                input.cwd,
                "submitReview",
                new Error("The pull request head changed. Refresh before submitting."),
              );
            }
            const review = pending.review;
            if (!review)
              return yield* readError(
                input.cwd,
                "submitReview",
                new Error("The saved review is no longer pending. Refresh the pull request."),
              );
            if (input.pendingReviewId !== undefined && input.pendingReviewId !== review.id)
              return yield* readError(
                input.cwd,
                "submitReview",
                new Error("The pending review changed on GitHub. Refresh before submitting."),
              );
            const consumed = new Set<string>();
            for (const comment of input.comments) {
              if (comment.hostedComment) {
                const saved = pending.comments.find(
                  (entry) => entry.node_id === comment.hostedComment?.commentId,
                );
                if (
                  comment.hostedComment.reviewId !== review.id ||
                  !saved ||
                  !sameDraftComment(saved, comment)
                )
                  return yield* readError(
                    input.cwd,
                    "submitReview",
                    new Error(
                      "A saved review comment changed on GitHub. Refresh before submitting.",
                    ),
                  );
                if (consumed.has(saved.node_id))
                  return yield* readError(
                    input.cwd,
                    "submitReview",
                    new Error("The review contains the same saved comment more than once."),
                  );
                consumed.add(saved.node_id);
              }
            }
            const newComments: PullRequestReviewCommentDraft[] = [];
            for (const comment of input.comments) {
              if (comment.hostedComment) continue;
              const saved = pending.comments.find(
                (entry) => !consumed.has(entry.node_id) && sameDraftComment(entry, comment),
              );
              if (saved) consumed.add(saved.node_id);
              else newComments.push(comment);
            }
            for (const comment of input.outdatedComments ?? []) {
              const id = comment.id;
              const saved = pending.comments.find((comment) => comment.node_id === id);
              if (
                !saved ||
                saved.line !== null ||
                saved.body !== comment.body ||
                consumed.has(id)
              ) {
                return yield* readError(
                  input.cwd,
                  "submitReview",
                  new Error(
                    "An outdated review comment changed on GitHub. Refresh before submitting.",
                  ),
                );
              }
              consumed.add(id);
            }
            if (pending.comments.some((comment) => !consumed.has(comment.node_id))) {
              return yield* readError(
                input.cwd,
                "submitReview",
                new Error(
                  "The pending review contains comments not shown in this submission. Refresh before submitting.",
                ),
              );
            }
            for (const comment of newComments) yield* addDraftThread(input, review.id, comment);
            yield* client
              .SubmitDraftReview({
                input: {
                  pullRequestReviewId: review.id,
                  body: input.body,
                  event: (
                    {
                      comment: "COMMENT",
                      approve: "APPROVE",
                      "request-changes": "REQUEST_CHANGES",
                    } as const
                  )[input.verdict],
                },
              })
              .pipe(graphql({ ...input, operation: "submitReview" }), Effect.asVoid);
          }),
        );
      }
      const { owner, name } = parseRepositorySelector(input.repository);
      return yield* api
        .rest({
          host: input.host,
          operation: "submitReview",
          method: "POST",
          path: `repos/${owner}/${name}/pulls/${input.number}/reviews`,
          body: buildReviewSubmission({
            verdict: input.verdict,
            body: input.body,
            comments: input.comments,
            expectedHeadSha: input.expectedHeadSha,
          }),
        })
        .pipe(Effect.asVoid);
    }),

    replyToReviewThread: Effect.fn("GitHubPullRequestApi.replyToReviewThread")(function (input) {
      const target = { ...input, operation: "replyToReviewThread" };
      const reply = requireThreadOfPullRequest(target).pipe(
        Effect.andThen(
          client
            .AddReviewThreadReply({
              threadId: input.threadId,
              body: input.body,
              reviewId: input.pendingReviewId ?? null,
            })
            .pipe(
              graphql(target),
              Effect.flatMap((result) =>
                result.addPullRequestReviewThreadReply?.comment
                  ? Effect.void
                  : Effect.fail(
                      readError(
                        input.cwd,
                        "replyToReviewThread",
                        new Error("GitHub did not accept the reply. Your draft has been kept."),
                      ),
                    ),
              ),
            ),
        ),
      );
      return input.pendingReviewId === undefined ? reply : draftReviewGate.withPermit(reply);
    }),

    getPullRequestFilesViewed: Effect.fn("GitHubPullRequestApi.getPullRequestFilesViewed")(
      function (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const target = { ...input, operation: "getPullRequestFilesViewed" };
        return readPages(
          GraphQLClient.pages(client.PullRequestFilesViewed, {
            variables: { owner, name, number: input.number },
            connection: (result) => {
              const page = toPullRequestFilesViewedPage(result);
              return {
                ...page,
                pageInfo: { hasNextPage: page.nextCursor !== null, endCursor: page.nextCursor },
              };
            },
          }),
          {
            ...target,
            maxPages: FILES_VIEWED_MAX_PAGES,
            hasNextPage: (page) => page.nextCursor !== null,
          },
        ).pipe(
          graphql(target),
          Effect.map(({ pages, truncated }) => ({
            files: pages.flatMap((page) => page.files),
            truncated,
          })),
        );
      },
    ),

    getPullRequestFileStats: Effect.fn("GitHubPullRequestApi.getPullRequestFileStats")(
      function (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const target = { ...input, operation: "getPullRequestFileStats" };
        return readPages(
          GraphQLClient.pages(client.PullRequestFileStats, {
            variables: { owner, name, number: input.number },
            connection: (result) => {
              const page = toPullRequestFileStatsPage(result);
              return {
                ...page,
                pageInfo: { hasNextPage: page.nextCursor !== null, endCursor: page.nextCursor },
              };
            },
          }),
          {
            ...target,
            maxPages: FILES_VIEWED_MAX_PAGES,
            hasNextPage: (page) => page.nextCursor !== null,
          },
        ).pipe(
          graphql(target),
          Effect.map(({ pages, truncated }) => ({
            files: pages.flatMap((page) => page.files),
            truncated,
          })),
        );
      },
    ),

    setPullRequestFilesViewed: Effect.fn("GitHubPullRequestApi.setPullRequestFilesViewed")(
      function (input) {
        if (input.files.length === 0) return Effect.void;
        const target = { ...input, operation: "setPullRequestFilesViewed" };
        return pullRequestNodeId(target).pipe(
          Effect.flatMap((pullRequestId) =>
            // Keep chunks sequential so repeated paths retain the reader's write order.
            Effect.forEach(
              Array.chunksOf(input.files, FILES_VIEWED_PER_REQUEST),
              (files) =>
                Effect.forEach(
                  files,
                  (file) =>
                    GraphQLResolver.request(
                      { pullRequestId, path: file.path, viewed: file.viewed },
                      setFileViewedResolver,
                    ),
                  { concurrency: "unbounded", discard: true },
                ),
              { discard: true },
            ),
          ),
          graphql(target),
        );
      },
    ),

    setReviewThreadResolution: Effect.fn("GitHubPullRequestApi.setReviewThreadResolution")(
      function (input) {
        const target = { ...input, operation: "setReviewThreadResolution" };
        return requireThreadOfPullRequest(target).pipe(
          Effect.andThen(
            (input.resolved
              ? client.ResolveReviewThread({ threadId: input.threadId }).pipe(Effect.asVoid)
              : client.UnresolveReviewThread({ threadId: input.threadId }).pipe(Effect.asVoid)
            ).pipe(graphql(target)),
          ),
        );
      },
    ),

    setReaction: Effect.fn("GitHubPullRequestApi.setReaction")(function (input) {
      const givenSubjectId = input.subjectId;
      const subjectId =
        givenSubjectId === undefined
          ? pullRequestNodeId({ ...input, operation: "setReaction" })
          : subjectBelongsToPullRequest({
              ...input,
              subjectId: givenSubjectId,
              operation: "setReaction",
            }).pipe(
              Effect.flatMap((belongs) =>
                belongs
                  ? Effect.succeed(givenSubjectId)
                  : Effect.fail(
                      new GitHubSubjectScopeError({
                        cwd: input.cwd,
                        operation: "setReaction",
                      }),
                    ),
              ),
            );
      return subjectId.pipe(
        Effect.flatMap((subjectId) => {
          const variables = { subjectId, content: gitHubReactionContent(input.content) };
          return (
            input.reacted
              ? client.AddReaction(variables).pipe(Effect.asVoid)
              : client.RemoveReaction(variables).pipe(Effect.asVoid)
          ).pipe(graphql({ ...input, operation: "setReaction" }));
        }),
      );
    }),

    updatePullRequest: Effect.fn("GitHubPullRequestApi.updatePullRequest")(function (input) {
      return pullRequestNodeId({ ...input, operation: "updatePullRequest" }).pipe(
        Effect.flatMap((pullRequestId) =>
          client
            .UpdatePullRequest({
              pullRequestId,
              ...(input.maintainerCanModify === undefined
                ? {}
                : { maintainerCanModify: input.maintainerCanModify }),
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.body === undefined ? {} : { body: input.body }),
            })
            .pipe(graphql({ ...input, operation: "updatePullRequest" })),
        ),
        Effect.asVoid,
      );
    }),

    updateComment: Effect.fn("GitHubPullRequestApi.updateComment")(function (input) {
      return subjectBelongsToPullRequest({
        cwd: input.cwd,
        repository: input.repository,
        host: input.host,
        number: input.number,
        subjectId: input.commentId,
        operation: "updateComment",
      }).pipe(
        Effect.flatMap((belongs) =>
          belongs
            ? Effect.succeed(input.commentId)
            : Effect.fail(
                new GitHubSubjectScopeError({
                  cwd: input.cwd,
                  operation: "updateComment",
                }),
              ),
        ),
        Effect.flatMap((commentId) => {
          const variables = { commentId, body: input.body };
          return (
            input.kind === "issue-comment"
              ? client.UpdateIssueComment(variables).pipe(Effect.asVoid)
              : client.UpdateReviewComment(variables).pipe(Effect.asVoid)
          ).pipe(graphql({ ...input, operation: "updateComment" }));
        }),
      );
    }),
  });
});

export const layer = Layer.effect(GitHubPullRequestApi, make);
