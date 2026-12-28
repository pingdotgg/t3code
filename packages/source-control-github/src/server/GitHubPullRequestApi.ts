import { isCommitSha, normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import {
  diffFileSection,
  truncateLongDiffLines,
} from "@t3tools/source-control-core/server/diffFileRevisions";
import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import { KnownWorkflowRuns, makeChecksRevalidator } from "./gitHubConditionalChecks.ts";
import { runGitHubStackAction, type GitHubStackActionError } from "./githubStackActions.ts";
import {
  linkGitHubPullRequestStack,
  type GitHubStackBranchedError,
  type GitHubStackTooTallError,
} from "./githubStackLink.ts";
import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Base64 from "effect/encoding/Base64";
import * as GraphQL from "effect/graphql/GraphQL";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as GraphQLClientError from "effect/graphql/GraphQLClientError";
import * as GraphQLGroup from "effect/graphql/GraphQLGroup";
import * as GraphQLResolver from "effect/graphql/GraphQLResolver";
import * as HttpClient from "effect/http/HttpClient";
import * as RequestResolver from "effect/RequestResolver";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  resolvePullRequestAuthorFilter,
  PullRequestMergeMethod,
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
  type PullRequestReviewVerdict,
  type PullRequestReviewerCandidateList,
  type PullRequestReviewerKind,
  type PullRequestLabel,
  type PullRequestLabelCandidateList,
  type PullRequestThreadCommentsResult,
  type PullRequestUpdateMethod,
  type PullRequestPreview,
} from "@t3tools/contracts/pullRequest";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubPullRequestEvents from "./gitHubPullRequestEvents.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import * as GitHubPullRequestLists from "./gitHubPullRequestLists.ts";
import {
  PullRequestBatchesGraphQLGroup,
  type NodesPullRequest,
} from "./pullRequestBatches.graphql.ts";
import {
  PullRequestReportedChecks,
  PullRequestReportedChecksEnterprise,
  type PullRequestReportedChecksNodesPullRequest as ReportedChecksRow,
} from "./pullRequestListings.graphql.ts";
import {
  PullRequestMutationsGraphQLGroup,
  type PullRequestActionSummaryBase,
} from "./pullRequestMutations.graphql.ts";
import {
  PullRequestActionState,
  PullRequestActionStateEnterprise,
  type PullRequestActionStateLegacy,
  PullRequestCore,
  type PullRequestCoreLegacy,
  PullRequestChecks,
  PullRequestCheckContexts,
  PullRequestCoreEnterprise,
  PullRequestOverview,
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
  buildReviewerRequest,
  decodeCommitFilesJson,
  decodeWorkflowRunsJson,
  decodeUnfinishedWorkflowRunsJson,
  toHeadWorkflowRuns,
  toPullRequestChecksRead,
  type GitHubPullRequestChecksRead,
  toJobsAwaitingReview,
  type GitHubPullRequestCore,
  type GitHubPullRequestFileStat,
  type GitHubPullRequestWatchFingerprint,
  isSubjectOfPullRequest,
  LenientPullRequestList,
  LenientPullRequestListLegacy,
  LenientPullRequestSearch,
  LenientPullRequestSearchLegacy,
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
  type GitHubDiffFile,
  toFilesPatch,
  decodePullRequestStacksJson,
  buildLabelRequest,
  PULL_REQUEST_SEARCH_MAX_ROWS,
  gitHubReactionContent,
  hasReactorsToName,
  toNamedReactions,
  reviewThreadConversation,
  reviewBody,
  toConversationPage,
  type GitHubPullRequestActivity,
  type GitHubPullRequestActivityPage,
  type GitHubWorkflowRunPage,
  type GitHubPullRequestListItem,
  type GitHubPullRequestSearchItem,
  type CheckRules,
  missingRequiredChecks,
  toReportedRequiredChecks,
  type GitHubPullRequestStack,
  type GitHubReviewThreadComments,
  type GitHubWorkflowRunApproval,
  type GitHubUnfinishedWorkflowRun,
  type UnfinishedWorkflowRunRead,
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

export type GitHubPullRequestApiError =
  | GitHubBranchDeletionRefusedError
  | GitHubMergeMethodUnavailableError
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

const isGitHubApiResponseError = Schema.is(GitHubRequestPolicy.GitHubApiResponseError);

const isGitHubServerError = (error: unknown): boolean =>
  isGitHubApiResponseError(error) && error.status >= 500;

/** GraphQL refuses a whole document for one field that the server's schema lacks. */
const isUndefinedField = (error: unknown): boolean =>
  isGraphQlClientError(error) &&
  error.reason._tag === "ResponseError" &&
  error.reason.errors.some(({ extensions }) => extensions?.code === "undefinedField");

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
  path?.[0] === "repository" &&
  path[1] === "pullRequest" &&
  (path[2] === "potentialMergeCommit"
    ? isCheckContextsPath(path.slice(3))
    : path[2] === "commits" &&
      path[3] === "nodes" &&
      isIndex(path[4]) &&
      path[5] === "commit" &&
      isCheckContextsPath(path.slice(6)));

const isCheckContextsPath = (path: ReadonlyArray<unknown>) =>
  path[0] === "statusCheckRollup" &&
  path[1] === "contexts" &&
  (path.length === 2 || (path.length === 4 && path[2] === "nodes" && isIndex(path[3])));

const isRefusedRequestedReviewersOnly = (error: unknown): boolean =>
  isGraphQlClientError(error) &&
  error.reason._tag === "ResponseError" &&
  error.reason.status === 200 &&
  // A missing pull ref can come along; the retried read tolerates it.
  error.reason.errors.every(
    (graphQlError) => isMissingPullRef(graphQlError) || isRefusedRequestedReviewer(graphQlError),
  );

// Check suites need access to checks, which a pull request with only commit statuses does not.
const isRefusedCheckSuites = ({ path, type }: GraphQLClientError.GraphQLError) =>
  type === "FORBIDDEN" &&
  path?.[0] === "repository" &&
  path[1] === "pullRequest" &&
  path[2] === "commits" &&
  path[6] === "checkSuites";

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
      isRefusedCheckContext(entry) ||
      isRefusedCheckSuites(entry) ||
      isRefusedRequestedReviewer(entry) ||
      isMissingPullRef(entry),
  );

/** Keeps the rest of an answer in which every error is one `tolerated` accepts. */
const tolerating =
  (tolerated: (error: GraphQLClientError.GraphQLError) => boolean) =>
  <A, R2>(decode: (data: unknown) => Effect.Effect<A, Schema.SchemaError, R2>) =>
  <E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(
        (
          error,
        ): error is E &
          GraphQLClientError.GraphQLClientError & {
            readonly reason: GraphQLClientError.ResponseError;
          } =>
          isGraphQlClientError(error) &&
          error.reason._tag === "ResponseError" &&
          error.reason.status === 200 &&
          error.reason.errors.every(tolerated),
        (error) => decode(error.reason.data).pipe(Effect.mapError(() => error)),
      ),
    );

/**
 * GitHub can lack `refs/pull/<number>/head` for a pull request it otherwise answers, and then
 * fails only the comparison against it. The rest of that answer stands, its comparison unknown.
 */
const toleratingMissingPullRef = tolerating(isMissingPullRef);
const toleratingRefusedCheckSuites = tolerating(isRefusedCheckSuites);
const decodePullRequestCore = Schema.decodeUnknownEffect(PullRequestCore.result);
const decodePullRequestOverview = Schema.decodeUnknownEffect(PullRequestOverview.result);
const decodePullRequestChecks = Schema.decodeUnknownEffect(PullRequestChecks.result);
const decodePullRequestCheckContexts = Schema.decodeUnknownEffect(PullRequestCheckContexts.result);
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
const FILES_VIEWED_MAX_PAGES = 5;
const FILES_VIEWED_PER_REQUEST = 100;

const NODE_ID_CACHE_CAPACITY = 128;
const SEARCH_SEEN_ROWS_TO_ABSORB = 10;
const SEARCH_SLICE_ROWS = 25;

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
/** GitHub resolves the rows of a request in turn: 80 take 2s together and 0.8s in tens. */
const REPORTED_CHECKS_ROWS = 10;
const REPORTED_CHECKS_MAX_PAGES = 10;
/** `updatedAt` has whole seconds, so a push can follow in the second a row was read. */
const REPORTED_CHECKS_SETTLE_MS = 30_000;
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
      readonly omitChecks?: boolean | undefined;
      /** Whether search covers the repository, asked only when search finds nothing in it. */
      readonly searchCovers?: Effect.Effect<boolean, GitHubPullRequestApiError> | undefined;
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
      /** Rows without mergeability, labels and review requests, which GitHub is slow to answer. */
      readonly brief?: boolean | undefined;
      readonly omitChecks?: boolean | undefined;
    }) => Effect.Effect<GitHubPullRequestSearchBatch, GitHubPullRequestApiError>;

    /** The next `searchPullRequests` asks for everything, also of rows that did not move. */
    readonly forgetPullRequestLists: Effect.Effect<void>;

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

    /** The state and checks alone, or null when answering takes the whole detail. */
    readonly getPullRequestChecks: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
    }) => Effect.Effect<GitHubPullRequestChecksRead | null, GitHubPullRequestApiError>;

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

    /** The head's workflow runs that have not finished: `runs` when already read, or the latest 100. */
    readonly listUnfinishedWorkflowRuns: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly headSha: string;
      readonly runs?: ReadonlyArray<UnfinishedWorkflowRunRead> | undefined;
    }) => Effect.Effect<ReadonlyArray<GitHubUnfinishedWorkflowRun>, GitHubPullRequestApiError>;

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
      /** Fails as `GitHubSubjectScopeError` when this thread is on another pull request. */
      readonly threadId?: string | undefined;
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
      readonly updateMethod?: PullRequestUpdateMethod;
    }) => Effect.Effect<ProviderChangeRequestSummary | void, GitHubPullRequestApiError>;

    readonly commentOnPullRequest: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly body: string;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly submitReview: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly verdict: PullRequestReviewVerdict;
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
      /** `getViewerAccess` has already matched the thread to this pull request. */
      readonly threadVerified?: boolean | undefined;
      readonly body: string;
    }) => Effect.Effect<void, GitHubPullRequestApiError>;

    readonly setReviewThreadResolution: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly number: number;
      readonly threadId: string;
      /** `getViewerAccess` has already matched the thread to this pull request. */
      readonly threadVerified?: boolean | undefined;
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
  readonly refUpdateRule?: CheckRules["refUpdateRule"] | undefined;
}

// graphqlgen omits introspection fields. GHES 3.12 added this type alongside review
// minimization, so its absence identifies the older PR schema without querying a repository.
const PullRequestSchema = GraphQL.query("PullRequestSchema", {
  document: 'query PullRequestSchema{__type(name:"RemovedFromMergeQueueEvent"){name}}',
  result: Schema.Struct({
    __type: Schema.NullOr(Schema.Struct({ name: Schema.Literal("RemovedFromMergeQueueEvent") })),
  }),
});

const PullRequestGraphQLGroup = GraphQLGroup.merge(
  PullRequestBatchesGraphQLGroup,
  GraphQLGroup.make(
    PullRequestSchema,
    LenientPullRequestSearch,
    LenientPullRequestSearchLegacy,
    LenientPullRequestSearchWithStacks,
    LenientPullRequestList,
    LenientPullRequestListLegacy,
    PullRequestReportedChecks,
    PullRequestReportedChecksEnterprise,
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
  readonly allowReserve?: boolean;
  readonly decode: (raw: string) => Result.Result<A, unknown>;
}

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
    readonly threadVerified?: boolean | undefined;
    readonly operation: string;
  }) =>
    input.threadVerified === true
      ? Effect.void
      : subjectBelongsToPullRequest({ ...input, subjectId: input.threadId }).pipe(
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
      .rest({
        host: input.host,
        operation: input.operation,
        path: input.path,
        ...(input.allowReserve && { allowReserve: true }),
      })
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
    const { token, fingerprint, source } = yield* api.credential(host);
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
          ...(source === undefined ? {} : { source }),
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

  type DiffInput = Parameters<GitHubPullRequestApi["Service"]["getPullRequestDiff"]>[0];

  const diffFilesPage = (
    input: DiffInput & { readonly page: number },
  ): Effect.Effect<GitHubPullRequestDiffSlice, GitHubPullRequestApiError> => {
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
        Effect.flatMap(({ files, rawCount, revisions }) =>
          readDiffEntries(input, files, revisions).pipe(
            Effect.orElseSucceed(() => files),
            Effect.map((entries) => ({ ...toFilesPatch(entries), rawCount })),
          ),
        ),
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

  const diffRevisions = Effect.fn("GitHubPullRequestApi.diffRevisions")(function* (
    input: DiffInput,
    operation: "getPullRequestDiff" | "getPullRequestDiffFileContents",
    onlyNew: boolean,
  ) {
    const { owner, name } = parseRepositorySelector(input.repository);
    const refsResponse = yield* api.rest({
      host: input.host,
      operation,
      path:
        input.commit === undefined
          ? `repos/${owner}/${name}/pulls/${input.number}`
          : `repos/${owner}/${name}/commits/${input.commit}`,
      timeout: DIFF_TIMEOUT,
    });
    const refs = decodeRevisionRefs(refsResponse.body);
    const baseRef = Option.isSome(refs)
      ? input.commit === undefined
        ? refs.value.base?.sha
        : (refs.value.parents?.[0]?.sha ?? "")
      : undefined;
    const headRef = Option.isSome(refs)
      ? input.commit === undefined
        ? refs.value.head?.sha
        : refs.value.sha
      : undefined;
    const rootCommitNewFile = input.commit !== undefined && onlyNew && baseRef === "";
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
    // Page 2 of a compare leaves out the file list. Content reads can fall back to the base
    // tip, but comparing modes there could attribute someone else's chmod to this PR.
    const fallback = operation === "getPullRequestDiff" ? "" : (baseRef ?? "");
    const oldRef =
      input.commit === undefined && !onlyNew
        ? yield* api
            .rest({
              host: input.host,
              operation,
              path: `repos/${owner}/${name}/compare/${baseRef}...${headRef}?per_page=1&page=2`,
              timeout: DIFF_TIMEOUT,
            })
            .pipe(
              Effect.map((response) =>
                decodeMergeBase(response.body).pipe(
                  Option.map((compare) => compare.merge_base_commit.sha),
                  Option.filter(isCommitSha),
                  Option.getOrElse(() => fallback),
                ),
              ),
              Effect.orElseSucceed(() => fallback),
            )
        : (baseRef ?? "");

    return { oldRef, headRef };
  });

  const entryResolver = GraphQLResolver.aliased(client.DiffFileEntry, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(DIFF_FILES_PAGE_SIZE * 2));

  // A files page lacks modes even for edits. Only supplement text hunks when their blob
  // ID lets us verify that the separately read head still matches the page.
  const readDiffEntries = Effect.fn("GitHubPullRequestApi.readDiffEntries")(function* (
    input: DiffInput,
    files: ReadonlyArray<GitHubDiffFile>,
    revisions: { oldRef: string; headRef: string } | undefined,
  ) {
    const needsEntry = (file: GitHubDiffFile) =>
      (!file.patch && !file.additions && !file.deletions) ||
      (file.sha && (file.status === "modified" || file.status === "renamed"));
    const pending = files.filter(needsEntry);
    if (pending.length === 0) return files;
    const { owner, name } = parseRepositorySelector(input.repository);
    const { oldRef, headRef } =
      revisions ??
      (yield* diffRevisions(
        input,
        "getPullRequestDiff",
        pending.every((file) => file.status === "added"),
      ));
    if (!headRef) return files;
    const entry = (revision: string, path: string) =>
      GraphQLResolver.request({ owner, name, revision, path }, entryResolver).pipe(
        Effect.map(({ repository }) =>
          repository?.object?.__typename === "Commit" ? repository.object.file : null,
        ),
        Effect.orElseSucceed(() => null),
      );
    return yield* Effect.forEach(
      files,
      (file) => {
        if (!needsEntry(file)) return Effect.succeed(file);
        const removed = file.status === "removed";
        return Effect.all(
          {
            before:
              file.status === "added" || !oldRef
                ? Effect.succeed(null)
                : entry(oldRef, file.previous_filename ?? file.filename),
            after: removed ? Effect.succeed(null) : entry(headRef, file.filename),
          },
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map(({ before, after }) => {
            if ((!before && file.status !== "added") || (!after && !removed)) return file;
            if (file.sha && file.sha !== (removed ? before : after)?.oid) return file;
            return { ...file, before, after };
          }),
        );
      },
      { concurrency: "unbounded" },
    ).pipe(graphql({ ...input, operation: "getPullRequestDiff" }));
  });

  const getPullRequestDiffFileContents: GitHubPullRequestApi["Service"]["getPullRequestDiffFileContents"] =
    Effect.fn("GitHubPullRequestApi.getPullRequestDiffFileContents")(function* (input) {
      if (input.commit !== undefined && !isCommitSha(input.commit)) {
        return yield* new GitHubDiffCommitError({ cwd: input.cwd });
      }
      const { owner, name } = parseRepositorySelector(input.repository);
      const { oldRef, headRef } = yield* diffRevisions(
        input,
        "getPullRequestDiffFileContents",
        input.changeType === "new",
      );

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

  /** GitHub Enterprise Cloud (`*.ghe.com`) has merge queues like github.com. */
  const isCloud = (host: string) => {
    const normalized = normalizeHost(host);
    return normalized === "github.com" || normalized.endsWith(".ghe.com");
  };

  // GHES 3.9–3.11 validate even skipped fields. Resolve the version once per host, before
  // choosing a document, so a write never has to be retried with a different mutation.
  const decodeMeta = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        installed_version: Schema.optional(Schema.String),
      }),
    ),
  );
  const legacyHosts = yield* Cache.makeWith(
    Effect.fn("GitHubPullRequestApi.detectLegacySchema")(function* (host: string) {
      const version = yield* api.rest({ host, operation: "getGitHubVersion", path: "meta" }).pipe(
        Effect.map(
          ({ headers, body }) =>
            headers["x-github-enterprise-version"] ??
            Option.getOrUndefined(decodeMeta(body))?.installed_version,
        ),
        Effect.orElseSucceed(() => undefined),
      );
      const release = version?.trim().match(/^(\d+)\.(\d+)(?:\.|$)/);
      if (release) return Number(release[1]) === 3 && Number(release[2]) < 12;

      // A proxy may block /meta while allowing GraphQL.
      const schema = yield* client
        .PullRequestSchema({})
        .pipe(GitHubGraphQlClient.call({ host, operation: "getPullRequestSchema" }));
      return schema.__type === null;
    }),
    {
      capacity: 128,
      timeToLive: (exit) => (exit._tag === "Failure" ? 0 : "1 hour"),
    },
  );
  const isLegacy = Effect.fn("GitHubPullRequestApi.isLegacy")(function* (host: string) {
    if (isCloud(host)) return false;
    // If both probes fail, preserve the existing modern behavior without caching that guess.
    return yield* Cache.get(legacyHosts, normalizeHost(host)).pipe(
      Effect.orElseSucceed(() => false),
    );
  });

  const compareEnterpriseBase = Effect.fn("GitHubPullRequestApi.compareEnterpriseBase")(function* (
    input: {
      readonly cwd: string;
      readonly host: string;
      readonly operation: string;
      readonly repository: string;
      readonly allowReserve: boolean;
    },
    pr: {
      readonly baseRef: { readonly target: { readonly oid: string } | null } | null;
      readonly headRefOid: string;
    },
  ) {
    // baseRefOid is a snapshot. Compare the live branch tip, including when rechecking a write.
    const base = pr.baseRef?.target?.oid;
    if (!base) {
      return yield* readError(
        input.cwd,
        input.operation,
        new Error("Pull request base branch is unavailable."),
      );
    }
    const { owner, name } = parseRepositorySelector(input.repository);
    const result = yield* restRead({
      ...input,
      path: `repos/${owner}/${name}/compare/${base}...${pr.headRefOid}?per_page=1`,
      decode: decodeJsonResult(
        Schema.Struct({ behind_by: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
      ),
    });
    return result.behind_by;
  });

  /**
   * Every check context of the selected commit, a page at a time, for a rollup the detail read cut at
   * its first hundred. Each page names the head it read, so a push mid-walk fails rather than
   * mixing two revisions' checks.
   */
  const readAllCheckContexts = Effect.fn("GitHubPullRequestApi.readAllCheckContexts")(function* (
    input: Parameters<GitHubPullRequestApi["Service"]["getPullRequestDetail"]>[0],
    legacy: boolean,
    first: NonNullable<ReturnType<typeof toPullRequestCheckContextsPage>>,
  ) {
    const { owner, name } = parseRepositorySelector(input.repository);
    const contexts = [...first.contexts];
    let after = first.nextCursor;
    for (let page = 1; after !== null && page < CHECK_CONTEXT_PAGES; page++) {
      const variables = {
        owner,
        name,
        number: input.number,
        required: isCloud(input.host),
        after,
      };
      const result = yield* legacy
        ? client.PullRequestCheckContextsLegacy(variables)
        : client.PullRequestCheckContexts({
            ...variables,
            workflowRuns: false,
            mergeChecks: first.mergeSha !== null,
            ...(first.mergeSha === null ? {} : { after: null, mergeAfter: after }),
          });
      const next = toPullRequestCheckContextsPage(result);
      if (
        next === null ||
        next.headSha !== first.headSha ||
        next.baseBranch !== first.baseBranch ||
        next.mergeSha !== first.mergeSha
      ) {
        return yield* readError(
          input.cwd,
          "getPullRequestDetail",
          new Error("Pull request base or commit changed while reading checks."),
        );
      }
      if (next.nextCursor === after) return { contexts, truncated: true };
      contexts.push(...next.contexts);
      if (!next.truncated) return { contexts, truncated: false };
      after = next.nextCursor;
    }
    return { contexts, truncated: true };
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

  const readBranchRules = Effect.fn("GitHubPullRequestApi.readBranchRules")(function* (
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
    const initial = first.ref?.rules;
    if (!initial?.pageInfo.hasNextPage) return { ...first, rules: initial ?? null };
    let rules: PullRequestMergeRules = initial;
    const nodes = [...(rules.nodes ?? [])];
    const seen = new Set<string>();
    while (rules.pageInfo.hasNextPage) {
      const after: string | null = rules.pageInfo.endCursor;
      if (after === null || seen.has(after)) {
        return yield* readError(target.cwd, target.operation, new Error("Invalid rules cursor."));
      }
      seen.add(after);
      const next = yield* readPage(after);
      rules = yield* found(target)(next.ref?.rules ?? null);
      nodes.push(...(rules.nodes ?? []));
    }
    return { ...first, rules: { ...rules, nodes } };
  });

  const readBranchMergeCapabilities = Effect.fn("GitHubPullRequestApi.readBranchMergeCapabilities")(
    function* (...args: Parameters<typeof readBranchRules>) {
      const { repository, ref, rules } = yield* readBranchRules(...args);
      const capabilities = toRepositoryMergeCapabilities(repository);
      return applyPullRequestMergeRules(
        ref?.refUpdateRule?.requiresLinearHistory
          ? { ...capabilities, merge: false }
          : capabilities,
        rules,
      );
    },
  );

  const readPullRequestMergeCapabilities = (
    target: Parameters<typeof readBranchMergeCapabilities>[0],
    repository: RepositoryMergeMethods & {
      readonly defaultBranchRef?: (MergeRuleRef & { readonly name: string }) | null;
    },
    pr: {
      readonly baseRefName: string;
      readonly baseRef: MergeRuleRef | null;
      readonly stack?: { readonly baseRefName: string } | null | undefined;
    },
  ) => {
    const branch = pr.stack?.baseRefName ?? pr.baseRefName;
    const ref =
      branch === pr.baseRefName
        ? pr.baseRef
        : repository.defaultBranchRef?.name === branch
          ? repository.defaultBranchRef
          : undefined;
    return readBranchMergeCapabilities(
      target,
      branch,
      ref === undefined ? undefined : { repository, ref },
    );
  };

  // A commit never changes its size. Its node ID names the repository too.
  const commitStatsByIds = yield* Cache.make({
    capacity: 128,
    lookup: (_ids: string) => Effect.succeed(toPullRequestCommitStats({ nodes: [] })),
  });

  // Checks access applies to the repository. A hidden reviewer only affects its pull request.
  const refusedChecks = yield* Cache.make({
    capacity: 512,
    timeToLive: "10 minutes",
    lookup: (_key: string) => Effect.void,
  });

  const readHeadChecks = (subject: {
    readonly owner: string;
    readonly name: string;
    readonly number: number;
  }) =>
    client
      .PullRequestCheckContexts({
        ...subject,
        required: true,
        after: null,
        workflowRuns: true,
        mergeChecks: true,
      })
      .pipe(toleratingRefusedCheckSuites(decodePullRequestCheckContexts));

  const getPullRequestChecks: GitHubPullRequestApi["Service"]["getPullRequestChecks"] = Effect.fn(
    "GitHubPullRequestApi.getPullRequestChecks",
  )(function* (input) {
    if (input.host.toLowerCase() !== "github.com") return null;
    if (yield* Cache.has(refusedChecks, yield* refusalKey(input))) return null;
    const { owner, name } = parseRepositorySelector(input.repository);
    return yield* client
      .PullRequestChecks({
        owner,
        name,
        number: input.number,
        required: true,
        after: null,
        workflowRuns: true,
        mergeChecks: true,
      })
      .pipe(
        toleratingRefusedCheckSuites(decodePullRequestChecks),
        Effect.map(toPullRequestChecksRead),
        // The detail read knows what to show, and remembers the refusal.
        Effect.catchIf(isRefusedCheckContexts, () => Effect.succeed(null)),
        graphql({
          ...input,
          operation: "getPullRequestChecks",
          allowReserve: yield* SourceControlRateLimit.Interactive,
        }),
      );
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
    const legacy = yield* isLegacy(input.host);
    const key = yield* refusalKey(input);
    const reviewerKey = `${key}\0${input.number}`;
    const readCore = Effect.fn("GitHubPullRequestApi.readCore")(function* (
      detailedChecks: boolean,
      requestedReviewers: number,
    ) {
      const common = { owner, name, number: input.number, requestedReviewers, detailedChecks };
      if (legacy) return yield* client.PullRequestCoreLegacy(common);
      const cloud = isCloud(input.host);
      const variables = {
        ...common,
        headRef: `refs/pull/${input.number}/head`,
        required: cloud,
        mergeQueue: cloud,
      };
      return yield* githubDotCom
        ? client
            .PullRequestCore({ ...variables, branchRules: true })
            .pipe(toleratingMissingPullRef(decodePullRequestCore))
        : client
            .PullRequestCoreEnterprise(variables)
            .pipe(toleratingMissingPullRef(decodePullRequestCoreEnterprise));
    });
    // A retarget can change the required checks without changing the head commit.
    const readCoreParts = Effect.fn("GitHubPullRequestApi.readCoreParts")(function* () {
      const subject = { owner, name, number: input.number };
      const [overview, mergeState, checks] = yield* Effect.all(
        [
          readRequestedReviewers(reviewerKey, 100, (requestedReviewers) =>
            client
              .PullRequestOverview({
                ...subject,
                headRef: `refs/pull/${input.number}/head`,
                requestedReviewers,
                mergeQueue: true,
              })
              .pipe(toleratingMissingPullRef(decodePullRequestOverview)),
          ),
          client.PullRequestMergeState(subject),
          readHeadChecks(subject),
        ],
        { concurrency: "unbounded" },
      );
      const pr = overview.repository?.pullRequest;
      const state = mergeState.repository?.pullRequest;
      const head = checks.repository?.pullRequest;
      if (overview.repository == null || pr == null || state == null || head == null) return null;
      if (
        state.headRefOid !== pr.headRefOid ||
        head.headRefOid !== pr.headRefOid ||
        state.baseRefName !== pr.baseRefName ||
        head.baseRefName !== pr.baseRefName
      )
        return null;
      const result: PullRequestCore.Result = {
        repository: {
          ...overview.repository,
          pullRequest: {
            ...pr,
            ...state,
            commits: head.commits,
            potentialMergeCommit: head.potentialMergeCommit ?? null,
          },
        },
      };
      return { result, workflowRuns: toHeadWorkflowRuns(checks) };
    });
    const read = Effect.fn("GitHubPullRequestApi.readCoreWithChecks")(function* (
      detailedChecks: boolean,
    ) {
      const parts = githubDotCom && detailedChecks ? yield* readCoreParts() : null;
      let result: PullRequestCore.Result | PullRequestCoreLegacy.Result =
        parts?.result ??
        (yield* readRequestedReviewers(reviewerKey, 100, (requestedReviewers) =>
          readCore(detailedChecks, requestedReviewers),
        ));
      const repository = result.repository;
      const pr = repository?.pullRequest;
      if (repository && pr && "mergeStateStatus" in pr && pr.baseRef?.rules?.pageInfo.hasNextPage) {
        const { rules } = yield* readBranchRules(target, pr.baseRefName, {
          repository,
          ref: pr.baseRef,
        });
        result = {
          repository: { ...repository, pullRequest: { ...pr, baseRef: { ...pr.baseRef, rules } } },
        };
      }
      const first = toPullRequestCheckContextsPage(result);
      const all =
        first?.nextCursor != null
          ? yield* readAllCheckContexts(input, legacy, first)
          : (first ?? undefined);
      const core = {
        ...(yield* found(target)(toPullRequestCore(result, all))),
        workflowRuns: parts?.workflowRuns,
      };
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
    if (repository == null || pr == null) return core;
    if (!("viewerCanUpdateBranch" in pr)) {
      if (core.state !== "open") return core;
      const behindBy = yield* compareEnterpriseBase(target, pr);
      return {
        ...core,
        comparison: {
          behindBy,
          viewerCanUpdate:
            behindBy > 0 &&
            pr.headRepository?.viewerPermission != null &&
            core.viewerAccess.canDeleteBranch === true,
        },
      };
    }
    if (!githubDotCom) return core;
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
    ready: (pullRequestId: string, legacy: boolean) =>
      (legacy
        ? client.MarkPullRequestReadyForReviewLegacy({ pullRequestId })
        : client.MarkPullRequestReadyForReview({ pullRequestId })
      ).pipe(Effect.map((result) => result.markPullRequestReadyForReview?.pullRequest)),
    draft: (pullRequestId: string, legacy: boolean) =>
      (legacy
        ? client.ConvertPullRequestToDraftLegacy({ pullRequestId })
        : client.ConvertPullRequestToDraft({ pullRequestId })
      ).pipe(Effect.map((result) => result.convertPullRequestToDraft?.pullRequest)),
    close: (pullRequestId: string, legacy: boolean) =>
      (legacy
        ? client.ClosePullRequestLegacy({ pullRequestId })
        : client.ClosePullRequest({ pullRequestId })
      ).pipe(Effect.map((result) => result.closePullRequest?.pullRequest)),
    reopen: (pullRequestId: string, legacy: boolean) =>
      (legacy
        ? client.ReopenPullRequestLegacy({ pullRequestId })
        : client.ReopenPullRequest({ pullRequestId })
      ).pipe(Effect.map((result) => result.reopenPullRequest?.pullRequest)),
  } satisfies Partial<Record<PullRequestAction, unknown>>;

  /** The mutation already landed, so a reply that does not decode only loses the summary. */
  const actionSummary = <E, R>(
    effect: Effect.Effect<PullRequestActionSummaryBase | null | undefined, E, R>,
  ) =>
    effect.pipe(
      Effect.map(toPullRequestActionSummary),
      Effect.catchIf(
        (error) => isGraphQlClientError(error) && error.reason._tag === "DecodeError",
        () => Effect.void,
      ),
    );

  const searchWithStacks = (list: {
    readonly q: string;
    readonly first: number;
    readonly after: string | null;
    readonly brief: boolean;
  }) =>
    client
      .PullRequestSearchWithStacks({ ...list, stats: false })
      .pipe(Effect.map(({ search }) => search));

  /**
   * The first rows of a search, read side by side: GitHub takes as long as it has rows to resolve.
   * Its search cursors are row offsets, which it does not promise, so each slice also reads the
   * next one's first row. Null when those differ or GitHub refuses a cursor.
   */
  const searchInSlices = Effect.fnUntraced(
    function* ({ q, first }: { readonly q: string; readonly first: number }) {
      const slices = yield* Effect.forEach(
        Arr.range(0, Math.ceil(first / SEARCH_SLICE_ROWS) - 1),
        (index) => {
          const start = index * SEARCH_SLICE_ROWS;
          return searchWithStacks({
            q,
            first: Math.min(SEARCH_SLICE_ROWS + 1, first - start),
            after: start === 0 ? null : Base64.encode(`cursor:${start}`),
            brief: true,
          });
        },
        { concurrency: "unbounded" },
      );
      const joined = slices.every(
        ({ nodes }, index) =>
          index === slices.length - 1 ||
          Equal.equals(nodes?.[SEARCH_SLICE_ROWS], slices[index + 1]?.nodes?.[0]),
      );
      const last = slices.findLast(({ nodes }) => nodes?.length) ?? slices[0];
      if (!joined || last === undefined) return null;
      return {
        pageInfo: last.pageInfo,
        nodes: slices.flatMap(({ nodes }) => nodes?.slice(0, SEARCH_SLICE_ROWS) ?? []),
      };
    },
    Effect.catchIf(
      (error) => isGraphQlClientError(error) && error.reason._tag === "ResponseError",
      () => Effect.succeed(null),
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
  const legacySummaryResolver = GraphQLResolver.aliased(client.PullRequestSummaryLegacy, {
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
  const readPullRequestSummary = Effect.fn("GitHubPullRequestApi.readPullRequestSummary")(
    function* (input: Parameters<GitHubPullRequestApi["Service"]["getPullRequestSummary"]>[0]) {
      const lookup = pullRequestLookup(input);
      if (lookup === null) {
        return yield* new GitHubRepositorySelectorError({
          cwd: input.cwd,
          operation: "getPullRequestSummary",
        });
      }
      const result =
        input.host.toLowerCase() === "github.com"
          ? yield* GraphQLResolver.request(
              { ...lookup, detailedChecks: true },
              stackedSummaryResolver,
            ).pipe(
              Effect.catchIf(
                (error) =>
                  isGraphQlClientError(error) &&
                  error.reason._tag === "ResponseError" &&
                  error.reason.errors.some(
                    ({ type, path }) =>
                      type === "FORBIDDEN" &&
                      path?.[1] === "pullRequest" &&
                      isCheckContextsPath(path.slice(path[2] === "potentialMergeCommit" ? 3 : 2)),
                  ),
                () =>
                  GraphQLResolver.request(
                    { ...lookup, detailedChecks: false },
                    stackedSummaryResolver,
                  ),
              ),
            )
          : (yield* isLegacy(input.host))
            ? yield* GraphQLResolver.request(lookup, legacySummaryResolver)
            : yield* GraphQLResolver.request(lookup, summaryResolver);
      const pullRequest = result.repository?.pullRequest;
      if (pullRequest == null) {
        return yield* new GitHubRequestPolicy.GitHubApiNotFoundError({
          host: input.host,
          operation: "getPullRequestSummary",
          ...(result.repository == null ? {} : { repositoryVisible: true }),
        });
      }
      return pullRequest;
    },
  );

  const getPullRequestSummary: GitHubPullRequestApi["Service"]["getPullRequestSummary"] = Effect.fn(
    "GitHubPullRequestApi.getPullRequestSummary",
  )(
    function* (input) {
      const pullRequest = yield* readPullRequestSummary(input);
      const summary = toPullRequestSummary(pullRequest);
      if (summary.checksState !== undefined || !("headRefOid" in pullRequest)) return summary;
      const detail = yield* getPullRequestDetail(input);
      if (
        summary.baseBranch !== detail.baseBranch ||
        pullRequest.headRefOid !== detail.headSha ||
        summary.state !== detail.state
      ) {
        // A push or retarget invalidates the earlier summary. Retry once and leave
        // checks unknown if the new summary is also incomplete.
        const fresh = toPullRequestSummary(yield* readPullRequestSummary(input));
        return { ...fresh, checksState: fresh.checksState ?? null };
      }
      return { ...summary, checksState: detail.checksState };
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
  const legacyWatchFingerprintResolver = GraphQLResolver.aliased(
    client.PullRequestWatchFingerprintLegacy,
    {
      batchKey: GitHubGraphQlClient.batchKey,
    },
  ).pipe(
    RequestResolver.setDelay(SUMMARY_BATCH_WINDOW),
    RequestResolver.batchN(STAT_ALIASES_PER_REQUEST),
  );
  const getPullRequestWatchFingerprint: GitHubPullRequestApi["Service"]["getPullRequestWatchFingerprint"] =
    (input) => {
      const lookup = pullRequestLookup(input);
      if (lookup === null) return Effect.succeed(null);
      return isLegacy(input.host).pipe(
        Effect.flatMap((legacy) =>
          legacy
            ? GraphQLResolver.request(lookup, legacyWatchFingerprintResolver)
            : GraphQLResolver.request(
                { ...lookup, mergeQueue: isCloud(input.host) },
                watchFingerprintResolver,
              ),
        ),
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
  const lists = yield* GitHubPullRequestLists.make;

  const requiredChecksByBranch = yield* Cache.make({
    capacity: 512,
    // Rules seldom change, and refreshing by hand forgets them.
    timeToLive: "30 minutes",
    lookup: (_key: string) => Effect.succeed<ReadonlyArray<string>>([]),
  });
  // Checks never leave a commit, and a push moves `updatedAt`.
  const reportedChecksByRow = yield* Cache.make({
    capacity: 2048,
    lookup: (_key: string) => Effect.succeed<ReadonlyArray<string>>([]),
  });

  // The rows of a list whose required checks its next read has to ask about again, so it can do
  // that beside the search and not after it.
  const unsettledRowsByList = yield* Cache.make({
    capacity: 64,
    lookup: (_key: string) => Effect.succeed<ReadonlyArray<string>>([]),
  });

  type ChecksTarget = Parameters<typeof graphql>[0];
  const readReportedChecks = (
    target: ChecksTarget,
    ids: ReadonlyArray<string>,
    after: string | null,
  ) =>
    (target.host.toLowerCase() === "github.com"
      ? client
          .PullRequestReportedChecks({ ids, after }, { partial: true })
          .pipe(
            Effect.map(({ data }) =>
              data.nodes.flatMap((node) => (node?.__typename === "PullRequest" ? [node] : [])),
            ),
          )
      : client.PullRequestReportedChecksEnterprise({ ids, after }, { partial: true }).pipe(
          Effect.map(({ data }) =>
            data.nodes.flatMap((node) =>
              node?.__typename === "PullRequest"
                ? [
                    {
                      ...node,
                      statusCheckRollup: node.commits.nodes?.[0]?.commit.statusCheckRollup ?? null,
                    },
                  ]
                : [],
            ),
          ),
        )
    ).pipe(
      graphql(target),
      Effect.catch((error) =>
        Effect.logWarning("Pull request required checks could not be read", {
          operation: target.operation,
          host: target.host,
          error: error._tag,
        }).pipe(Effect.as<ReadonlyArray<ReportedChecksRow>>([])),
      ),
    );
  const readUnsettledRows = Effect.fn("GitHubPullRequestApi.readUnsettledRows")(function* (
    target: ChecksTarget,
    listKey: string,
  ) {
    const ids = Option.getOrElse(yield* Cache.getOption(unsettledRowsByList, listKey), () => []);
    const read = yield* Effect.forEach(
      Arr.chunksOf(ids, REPORTED_CHECKS_ROWS),
      (chunk) => readReportedChecks(target, chunk, null),
      { concurrency: "unbounded" },
    );
    return new Map(read.flat().map((node) => [node.id, node]));
  });

  const readEnterpriseBranchRules = Effect.fn("GitHubPullRequestApi.readEnterpriseBranchRules")(
    function* (target: Parameters<typeof readBranchRules>[0], branch: string) {
      const { owner, name } = parseRepositorySelector(target.repository);
      const ref = `refs/heads/${branch}`;
      const repository = yield* client
        .PullRequestBaseMergeRules({ owner, name, ref, after: null })
        .pipe(
          Effect.map((result) => result.repository),
          Effect.catchIf(isUndefinedField, () =>
            client.PullRequestBaseProtection({ owner, name, ref }).pipe(
              Effect.map(({ repository }) => repository),
              Effect.map(
                (repository) =>
                  repository && {
                    ...repository,
                    ref: repository.ref && { ...repository.ref, rules: null },
                  },
              ),
            ),
          ),
          graphql(target),
          Effect.flatMap(found(target)),
        );
      return yield* readBranchRules(target, branch, { repository, ref: repository.ref });
    },
  );

  const readRequiredChecks = Effect.fn("GitHubPullRequestApi.readRequiredChecks")(function* (
    target: Parameters<typeof readBranchRules>[0],
    branch: string,
  ) {
    const key = `${yield* refusalKey(target)}\0${branch}`;
    const held = yield* Cache.getOption(requiredChecksByBranch, key);
    if (Option.isSome(held)) return held.value;
    const { ref, rules } = yield* isCloud(target.host)
      ? readBranchRules(target, branch)
      : readEnterpriseBranchRules(target, branch);
    const required = missingRequiredChecks(
      { refUpdateRule: ref?.refUpdateRule ?? null, rules },
      [],
    ).flatMap(({ name }) => (name == null ? [] : [name]));
    yield* Cache.set(requiredChecksByBranch, key, required);
    return required;
  });

  /**
   * GitHub's rollup counts only checks that reported, so a green row can still wait for a required
   * one. Reads the names only for green rows whose base branch requires checks, and never again
   * once all of those reported. A row that GitHub does not answer for has no known state.
   */
  const withMissingRequiredChecks = Effect.fn("GitHubPullRequestApi.withMissingRequiredChecks")(
    function* <Item extends GitHubPullRequestListItem>(
      target: { readonly cwd: string; readonly host: string; readonly operation: string },
      items: ReadonlyArray<Item>,
      repositoryOf: (item: Item) => string,
      options: {
        readonly omitChecks?: boolean | undefined;
        readonly listKey?: string;
        readonly early?: ReadonlyMap<string, ReportedChecksRow>;
      },
    ) {
      if (options.omitChecks === true) return items.map((item) => ({ ...item, checksState: null }));
      const green = items.filter((item) => item.state === "open" && item.checksState === "passing");
      const branchOf = (item: Item) =>
        `${repositoryOf(item).trim().toLowerCase()}\0${item.baseBranch}`;
      const branches = new Map(green.map((item) => [branchOf(item), item]));
      const requiredByBranch = new Map(
        yield* Effect.forEach(
          branches,
          ([branch, item]) =>
            readRequiredChecks({ ...target, repository: repositoryOf(item) }, item.baseBranch).pipe(
              // Null, not empty: without the rules nothing says that the checks passed.
              Effect.catch((error) =>
                Effect.logWarning("Pull request branch rules could not be read", {
                  operation: target.operation,
                  host: target.host,
                  error: error._tag,
                }).pipe(Effect.as(null)),
              ),
              Effect.map((required) => [branch, required] as const),
            ),
          { concurrency: 8 },
        ),
      );
      const rowKey = (item: Item) => `${item.nodeId}\0${item.updatedAt}`;
      const waiting = new Map<string, { readonly item: Item; readonly required: Array<string> }>();
      for (const item of green) {
        const required = requiredByBranch.get(branchOf(item));
        if (required == null || required.length === 0 || !item.nodeId) continue;
        const held = yield* Cache.getOption(reportedChecksByRow, rowKey(item));
        const missing = required.filter(
          (name) => !Option.exists(held, (reported) => reported.includes(name)),
        );
        if (missing.length > 0) waiting.set(item.nodeId, { item, required: missing });
      }
      const states = new Map<string, "passing" | "pending">();
      const remembered = new Set<string>();
      const settle = Effect.fn("GitHubPullRequestApi.settleReportedChecks")(function* (
        node: ReportedChecksRow,
        page: number,
      ) {
        const row = waiting.get(node.id);
        const reported = row && toReportedRequiredChecks(node, row.required);
        if (row === undefined || reported == null) return;
        const missing = row.required.filter((name) => !reported.names.includes(name));
        if (missing.length > 0 && reported.after !== null) {
          waiting.set(node.id, { ...row, required: missing });
          if (page < REPORTED_CHECKS_MAX_PAGES) {
            yield* readNames([node.id], reported.after, page + 1);
          }
          return;
        }
        states.set(node.id, missing.length > 0 ? "pending" : "passing");
        const now = yield* Clock.currentTimeMillis;
        if (
          missing.length === 0 &&
          node.updatedAt === row.item.updatedAt &&
          now >= Date.parse(node.updatedAt) + REPORTED_CHECKS_SETTLE_MS
        ) {
          yield* Cache.set(
            reportedChecksByRow,
            rowKey(row.item),
            requiredByBranch.get(branchOf(row.item)) ?? [],
          );
          remembered.add(node.id);
        }
      });
      const readNames = (
        ids: ReadonlyArray<string>,
        after: string | null,
        page: number,
      ): Effect.Effect<void> =>
        readReportedChecks(target, ids, after).pipe(
          Effect.flatMap((nodes) =>
            Effect.forEach(nodes, (node) => settle(node, page), {
              concurrency: "unbounded",
              discard: true,
            }),
          ),
        );
      const early: Array<ReportedChecksRow> = [];
      const unread: Array<string> = [];
      for (const [id, { item }] of waiting) {
        const node = options.early?.get(id);
        // One that moved since can have another head commit.
        if (node?.updatedAt === item.updatedAt) early.push(node);
        else unread.push(id);
      }
      yield* Effect.forEach(
        [
          ...early.map((node) => settle(node, 1)),
          ...Arr.chunksOf(unread, REPORTED_CHECKS_ROWS).map((ids) => readNames(ids, null, 1)),
        ],
        (read) => read,
        { concurrency: "unbounded", discard: true },
      );
      if (options.listKey !== undefined) {
        const again = [...waiting.keys()].filter((id) => !remembered.has(id));
        yield* Cache.set(unsettledRowsByList, options.listKey, again);
      }
      const unverified = new Set(
        green.filter((item) => requiredByBranch.get(branchOf(item)) === null),
      );
      return items.map((item) => {
        if (unverified.has(item)) return { ...item, checksState: null };
        return item.nodeId && waiting.has(item.nodeId)
          ? { ...item, checksState: states.get(item.nodeId) ?? null }
          : item;
      });
    },
  );

  return GitHubPullRequestApi.of({
    withVerifiedCredential,
    revalidateChecks,
    getRoutingIdentity,
    getViewerLogin: Effect.fn("GitHubPullRequestApi.getViewerLogin")(function (input) {
      return getRoutingIdentity(input).pipe(Effect.map((identity) => identity.viewer));
    }),

    listPullRequests: Effect.fn("GitHubPullRequestApi.listPullRequests")(function* (input) {
      const fallbackMaxRows = Math.max(input.limit + 1, PULL_REQUEST_FALLBACK_MAX_ROWS);
      const { owner, name } = parseRepositorySelector(input.repository);
      const query = searchQuery({ ...input, repositories: [input.repository] });
      if (query === null) {
        return yield* new GitHubRepositorySelectorError({
          cwd: input.cwd,
          operation: "listPullRequests",
        });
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
      const legacy = yield* isLegacy(input.host);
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
              ? (legacy ? client.PullRequestSearchLegacy : client.PullRequestSearch)({
                  q: query,
                  first: pageRows(rows),
                  after,
                  stats: true,
                  brief: false,
                }).pipe(Effect.map((result) => toPage(toPullRequestRows(result.search, legacy))))
              : (legacy ? client.PullRequestListLegacy : client.PullRequestList)({
                  owner,
                  name,
                  states: LIST_STATES[input.state],
                  first: pageRows(after === null ? Math.min(rows, requestedRows) : rows),
                  after,
                  stats: true,
                  brief: false,
                }).pipe(
                  Effect.map((result) =>
                    toPage(toPullRequestRows(result.repository?.pullRequests, legacy)),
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
            batch.items.length > 0 || !listingServes
              ? Effect.succeed(batch)
              : (input.searchCovers ?? Effect.succeed(false)).pipe(
                  Effect.orElseSucceed(() => false),
                  Effect.flatMap((covered) => (covered ? Effect.succeed(batch) : read(false))),
                ),
          onFailure: (error) =>
            listingServes && isGitHubServerError(error) ? read(false) : Effect.fail(error),
        }),
        Effect.flatMap((batch) =>
          Effect.zipWith(
            Effect.forEach(
              batch.items,
              (item) => {
                const lookup = pullRequestLookup({
                  repository: input.repository,
                  number: item.number,
                });
                if (!stacks || lookup === null) return Effect.succeed(item);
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
            ),
            withMissingRequiredChecks(target, batch.items, () => input.repository, {
              omitChecks: input.omitChecks,
            }),
            (stacked, checked) => ({
              ...batch,
              items: stacked.map((item, index) => ({
                ...item,
                checksState: checked[index]?.checksState ?? null,
              })),
            }),
            { concurrent: true },
          ),
        ),
      );
      // GitHub answers a private repository the token cannot see as missing, and its error names
      // the credential that request carried. A personal credential is pinned for the whole
      // read, so a token changed mid-read does not split it; the app keeps the policy's fallback.
      const host = normalizeHost(input.host);
      return yield* api.credential(host).pipe(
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
      const legacy = yield* isLegacy(input.host);
      const brief = input.brief === true;
      const early =
        input.omitChecks === true
          ? undefined
          : yield* readUnsettledRows({ ...input, operation: "searchPullRequests" }, query).pipe(
              Effect.forkChild,
            );
      let endedShort = false;
      const wanted = Math.min(input.limit + 1, PULL_REQUEST_SEARCH_MAX_ROWS) + seenAt.size;
      const {
        items: rawItems,
        rawCount,
        truncated,
      } = yield* collect(
        // A full page says whether more follow. A second request for the few rows that delivered
        // ones displaced takes about a second, so the batch comes back that much short instead.
        seenAt.size <= SEARCH_SEEN_ROWS_TO_ABSORB
          ? Math.min(wanted, PULL_REQUEST_SEARCH_MAX_ROWS)
          : wanted,
        (after, rows) => {
          const list = { q: query, first: pageRows(rows), after };
          const whole = stacks
            ? searchWithStacks({ ...list, brief })
            : (legacy ? client.PullRequestSearchLegacy : client.PullRequestSearch)({
                ...list,
                stats: false,
                brief,
              }).pipe(Effect.map(({ search }) => search));
          const inSlices =
            stacks && brief && after === null && list.first > 2 * SEARCH_SLICE_ROWS
              ? searchInSlices(list).pipe(Effect.filterOrElse(Predicate.isNotNull, () => whole))
              : whole;
          return (stacks && !brief ? lists.search(list, whole) : inSlices).pipe(
            graphql({ ...input, operation: "searchPullRequests" }),
            Effect.map((search) => {
              const page = toPullRequestRows(search, legacy);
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
          );
        },
      );
      const items = rawItems.filter(
        (item) =>
          item.updatedAt !== input.cursor?.updatedBefore ||
          !seenAt.has(`${item.repository.trim().toLowerCase()}#${item.number}`),
      );
      return {
        items: yield* withMissingRequiredChecks(
          { cwd: input.cwd, host: input.host, operation: "searchPullRequests" },
          items.slice(0, input.limit),
          (item) => item.repository,
          {
            omitChecks: input.omitChecks,
            listKey: query,
            ...(early === undefined ? {} : { early: yield* Fiber.join(early) }),
          },
        ),
        truncated:
          truncated || endedShort || rawCount - (rawItems.length - items.length) > input.limit,
      };
    }),

    forgetPullRequestLists: Effect.andThen(
      lists.forget,
      Cache.invalidateAll(requiredChecksByBranch),
    ),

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
    getPullRequestChecks,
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
      function* (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const operation = "listUnfinishedWorkflowRuns";
        // Hosts whose checks do not bring the runs ask with every detail, so revalidate.
        const runs =
          input.runs ??
          (yield* revalidatedRestRead({
            cwd: input.cwd,
            host: input.host,
            operation,
            path: `repos/${owner}/${name}/actions/runs?head_sha=${encodeURIComponent(input.headSha)}&per_page=100`,
            decode: decodeUnfinishedWorkflowRunsJson,
          }));
        const ids = runs.flatMap((run) => run.waitingNodeId ?? []);
        if (ids.length === 0) return runs;
        const heldJobs = isCloud(input.host)
          ? yield* client.WaitingWorkflowRuns({ ids }).pipe(
              graphql({ ...input, operation }),
              Effect.map(toJobsAwaitingReview),
              Effect.catchIf(
                (error) =>
                  error._tag !== "GitHubApiRateLimitError" &&
                  error._tag !== "SourceControlRateLimitPausedError",
                () => Effect.undefined,
              ),
            )
          : undefined;
        // Name the held jobs as the check rollup does, so a hold reads the same from either.
        return runs.flatMap(
          ({ waitingNodeId, ...run }): ReadonlyArray<GitHubUnfinishedWorkflowRun> =>
            heldJobs?.get(waitingNodeId ?? "")?.map((job) => ({
              ...run,
              name: job.name,
              url: job.detailsUrl ?? run.url,
              status: "action-required",
            })) ?? [run],
        );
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
        const legacy = yield* isLegacy(input.host);
        const repeatedComment = trackCursors(commentsAfter);
        const repeatedReview = trackCursors(reviewsAfter);
        const repeatedThread = trackCursors();
        const repeatedDismissal = trackCursors();
        for (let page = 0; page < REVIEW_THREAD_PAGES; page++) {
          const initial = page === 0 && cursor === undefined;
          const variables = {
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
          };
          const read: NonNullable<ReturnType<typeof toConversationPage>> = yield* (
            legacy
              ? client.PullRequestConversationLegacy(variables)
              : client.PullRequestConversation(variables)
          ).pipe(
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
        const legacy = yield* isLegacy(input.host);
        const readPage = Effect.fn("GitHubPullRequestApi.readActivityPage")(function* (
          page: number,
        ) {
          const variables = {
            owner,
            name,
            number: input.number,
            head: page === 0,
            withComments,
            commentsAfter,
            withReviews,
            reviewsAfter,
          };
          const read: GitHubPullRequestActivityPage = yield* (
            legacy
              ? client.PullRequestActivityLegacy(variables)
              : client.PullRequestActivity(variables)
          ).pipe(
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
        const ids = nonMergeCommitIds.join();
        const held = yield* Cache.getOption(commitStatsByIds, ids);
        const [, commitStats] = yield* Effect.all(
          [
            laterPages,
            nonMergeCommitIds.length === 0 || Option.isSome(held)
              ? Effect.succeed(Option.getOrElse(held, () => emptyStats))
              : client.PullRequestCommitStats({ ids: nonMergeCommitIds }).pipe(
                  graphql(target),
                  Effect.map(toPullRequestCommitStats),
                  Effect.tap((stats) =>
                    // GitHub can count the files of a commit later than its lines.
                    [...stats.values()].filter((stat) => "changedFiles" in stat).length ===
                    nonMergeCommitIds.length
                      ? Cache.set(commitStatsByIds, ids, stats)
                      : Effect.void,
                  ),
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
      const filesPage = (page: number) => diffFilesPage({ ...input, page });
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
        const legacy = yield* isLegacy(input.host);
        const first: GitHubReviewThreadPage = yield* readRequestedReviewers(
          `${yield* refusalKey(input)}\0${input.number}`,
          50,
          (requestedReviewers) =>
            Effect.gen(function* () {
              const variables = { owner, name, number: input.number, requestedReviewers };
              return yield* legacy
                ? client.ReviewThreadsLegacy(variables)
                : client.ReviewThreads(variables);
            }),
        ).pipe(graphql(target), Effect.map(toReviewThreadPage), Effect.flatMap(found(target)));
        const entries: GitHubReviewThreadEntry[] = [...first.threads];
        const avatarsByLogin = new Map(first.avatarsByLogin);
        const botLogins = new Set(first.botLogins);
        const { reviewers, reactions, reactionsById, editedAtById, viewer } = first;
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

        const unnamed = [
          ...entries.flatMap(({ thread }) => thread.comments),
          ...Array.from(reactionsById, ([id, reactions]) => ({ id, reactions })),
        ].flatMap(({ id, reactions }) => (hasReactorsToName(reactions) ? [id] : []));
        // Only a hover shows the names, so without an answer the totals stand alone.
        const named = yield* Effect.forEach(
          Arr.chunksOf(unnamed, 100),
          (ids) =>
            client.ReactorNames({ ids }, { partial: true }).pipe(
              graphql(target),
              Effect.map(({ data }) => toNamedReactions(data)),
              Effect.orElseSucceed(() => []),
            ),
          { concurrency: 4 },
        );
        return {
          ...threadConversation(entries, cursor),
          dismissalsByReviewId,
          reactions,
          reactionsById: new Map([...reactionsById, ...named.flat()]),
          editedAtById,
          reviewers,
          avatarsByLogin,
          botLogins,
          viewer,
        };
      },
    ),

    getViewerAccess: Effect.fn("GitHubPullRequestApi.getViewerAccess")(function (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const target = { ...input, operation: "getViewerAccess" };
      const variables = { owner, name, number: input.number };
      const access =
        input.threadId === undefined
          ? client
              .ViewerPermissions(variables)
              .pipe(graphql(target), Effect.map(toViewerPermissions))
          : client.SubjectPermissions({ ...variables, subjectId: input.threadId }).pipe(
              graphql(target),
              Effect.filterOrFail(
                isSubjectOfPullRequest,
                () => new GitHubSubjectScopeError(target),
              ),
              Effect.map(toViewerPermissions),
            );
      return access.pipe(Effect.flatMap(found(target)));
    }),

    listReviewerCandidates: Effect.fn("GitHubPullRequestApi.listReviewerCandidates")(
      function* (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const operation = "listReviewerCandidates";
        const legacy = yield* isLegacy(input.host);
        const variables = { owner, name, number: input.number, query: input.query ?? null };
        return yield* (
          legacy ? client.ReviewerCandidatesLegacy(variables) : client.ReviewerCandidates(variables)
        ).pipe(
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
      return Effect.gen(function* () {
        const target = { ...input, operation: "runPullRequestAction" };
        const legacy = yield* isLegacy(input.host).pipe(
          Effect.provideService(SourceControlRateLimit.Interactive, true),
        );
        if (action in simpleActionMutations) {
          const mutate = simpleActionMutations[action as keyof typeof simpleActionMutations];
          const pullRequestId = yield* pullRequestNodeId(target);
          return yield* actionSummary(mutate(pullRequestId, legacy)).pipe(graphql(target));
        }
        const { owner, name } = parseRepositorySelector(input.repository);
        // Fresh head and merge-queue state determine the mutation's revision and route.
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
        const send = graphql({ ...target, allowReserve: true });
        const result: PullRequestActionState.Result | PullRequestActionStateLegacy.Result = legacy
          ? yield* client
              .PullRequestActionStateLegacy({ owner, name, number: input.number })
              .pipe(send)
          : yield* read.pipe(send);
        const repository = yield* found(target)(result.repository);

        const raw = yield* found(target)(repository.pullRequest);
        const state =
          "isInMergeQueue" in raw
            ? raw
            : {
                ...raw,
                isInMergeQueue: false,
                isMergeQueueEnabled: false,
                stack: null,
                mergeStateStatus: "UNKNOWN" as const,
                baseRef: null,
              };
        if (action === "disable-auto-merge") {
          return yield* actionSummary(
            state.isInMergeQueue
              ? client
                  .DequeuePullRequest({ pullRequestId: state.id })
                  .pipe(
                    Effect.map((result) => result.dequeuePullRequest?.mergeQueueEntry?.pullRequest),
                  )
              : (legacy
                  ? client.DisablePullRequestAutoMergeLegacy({ pullRequestId: state.id })
                  : client.DisablePullRequestAutoMerge({ pullRequestId: state.id })
                ).pipe(Effect.map((result) => result.disablePullRequestAutoMerge?.pullRequest)),
          ).pipe(graphql(target));
        }
        if (action === "update-branch") {
          if (!("isInMergeQueue" in raw)) {
            if (input.updateMethod === "rebase")
              return yield* new GitHubMergeMethodUnavailableError({
                branch: raw.baseRefName,
                requested: "rebase",
                allowed: ["merge"],
              });
            const behindBy = yield* compareEnterpriseBase({ ...target, allowReserve: true }, raw);
            if (behindBy === 0) return;
            return yield* client
              .UpdatePullRequestBranchLegacy({
                pullRequestId: raw.id,
                expectedHeadOid: raw.headRefOid,
              })
              .pipe(
                Effect.map((result) => result.updatePullRequestBranch?.pullRequest),
                actionSummary,
                graphql(target),
              );
          }
          if (raw.baseRef?.compare?.behindBy === 0) return;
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
        const ready = IMMEDIATELY_MERGEABLE.has(state.mergeStateStatus);
        if (state.isMergeQueueEnabled && (ready || !repository.autoMergeAllowed)) {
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
        let expectedHead: string | undefined;
        if (
          !state.isMergeQueueEnabled &&
          input.removeAgentCreditsOnMerge === true &&
          method !== "rebase"
        ) {
          const messageVariables = {
            owner,
            name,
            number: input.number,
            method: GRAPHQL_MERGE_METHODS[method],
          };
          const message = yield* (
            legacy
              ? client.PullRequestMergeMessageLegacy(messageVariables)
              : client.PullRequestMergeMessage(messageVariables)
          ).pipe(
            graphql({ ...target, allowReserve: true }),
            Effect.map((result) => result.repository?.pullRequest ?? null),
            Effect.flatMap(found(target)),
          );
          // GitHub's merge queue chooses its own message and ignores custom text.
          if (!("isMergeQueueEnabled" in message) || !message.isMergeQueueEnabled) {
            const cleaned = removeAgentCredits(message.viewerMergeBodyText);
            if (cleaned !== message.viewerMergeBodyText) {
              body = cleaned;
              expectedHead = message.headRefOid;
            }
          }
        }
        const auto = state.isMergeQueueEnabled || (action === "enable-auto-merge" && !ready);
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
            ? (legacy
                ? client.EnablePullRequestAutoMergeLegacy({ input: merge })
                : client.EnablePullRequestAutoMerge({ input: merge })
              ).pipe(Effect.map((result) => result.enablePullRequestAutoMerge?.pullRequest))
            : (legacy
                ? client.MergePullRequestLegacy({ input: merge })
                : client.MergePullRequest({ input: merge })
              ).pipe(Effect.map((result) => result.mergePullRequest?.pullRequest)),
        ).pipe(graphql(target));
      });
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

    submitReview: Effect.fn("GitHubPullRequestApi.submitReview")(function (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      return api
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
      return requireThreadOfPullRequest(target).pipe(
        Effect.andThen(
          client
            .AddReviewThreadReply({ threadId: input.threadId, body: input.body })
            .pipe(graphql(target), Effect.asVoid),
        ),
      );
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
            // Top-level mutation fields run in order, so the last toggle for a path wins.
            Effect.forEach(
              input.files,
              (file) =>
                GraphQLResolver.request(
                  { pullRequestId, path: file.path, viewed: file.viewed },
                  setFileViewedResolver,
                ),
              { concurrency: "unbounded", discard: true },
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
      const { owner, name } = parseRepositorySelector(input.repository);
      return api
        .rest({
          host: input.host,
          operation: "updatePullRequest",
          method: "PATCH",
          path: `repos/${owner}/${name}/pulls/${input.number}`,
          body: {
            ...(input.maintainerCanModify === undefined
              ? {}
              : { maintainer_can_modify: input.maintainerCanModify }),
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
          },
          discardSuccessBody: true,
        })
        .pipe(Effect.asVoid);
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
