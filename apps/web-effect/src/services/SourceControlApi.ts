import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { nextId } from "../lib/clientIds.ts";
import { planThreadPullRequestMutation } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { CommandId, ThreadId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import {
  PullRequestDiffResult,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestArtifacts,
  type PullRequestArtifactsInput,
  type PullRequestChangeBreakdown,
  type PullRequestCommentInput,
  type PullRequestCommentUpdateInput,
  type PullRequestDetail,
  type PullRequestDiffInput,
  type PullRequestFilesViewedResult,
  type PullRequestDiffFileContentsInput,
  type PullRequestPreview,
  type PullRequestDiffFileContentsResult,
  type PullRequestFilterOptions,
  type PullRequestFilterOptionsInput,
  type PullRequestInvalidateInput,
  type PullRequestLabelCandidateList,
  type PullRequestLabelChangeInput,
  type PullRequestLinkedThreadsResult,
  PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
  type PullRequestListStatsInput,
  type PullRequestListStatsResult,
  type PullRequestReactionInput,
  type PullRequestRef,
  type PullRequestReviewerCandidateList,
  type PullRequestReviewerCandidatesInput,
  type PullRequestReviewerRequestInput,
  type PullRequestSetFilesViewedInput,
  type PullRequestSubmitReviewInput,
  type PullRequestThreadCommentsInput,
  type PullRequestThreadCommentsResult,
  type PullRequestThreadReplyInput,
  type PullRequestThreadResolutionInput,
  type PullRequestUpdateInput,
  type PullRequestStack,
} from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type IssueCandidates,
  type IssueCommentInput,
  type IssueCommentsPage,
  type IssueCommentsPageInput,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueDetail,
  IssueLinkedThreadsResult,
  type IssueListInput,
  IssueListEntry,
  type IssueListResult,
  type IssueReactionInput,
  type IssueRef,
  type IssueSummariesInput,
  type IssueSummary,
  type IssueCandidatesInput,
  type IssueScopeRef,
  type IssueSetStateInput,
  type IssueTemplateList,
  type IssueTrackerConnectionList,
  type IssueUpdateInput,
  type ThreadIssueKey,
} from "@t3tools/contracts/issue";
import {
  type GitPreparePullRequestThreadInput,
  type GitRunStackedActionInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type GitResolvePullRequestResult,
  type VcsListRefsResult,
} from "@t3tools/contracts/git";
import { type PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  advanceScopedPullRequestRefreshState,
  pullRequestRefreshMatchesRef,
  PullRequestRefreshes,
  type PullRequestRefreshLog,
  type ScopedPullRequestRefreshState,
} from "@t3tools/client-runtime/state/pull-requests";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { failureReason } from "../lib/failureReason.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { rememberPullRequestListAnswer } from "./pullRequestListCache.ts";

const OPERATION_LABELS = {
  listPullRequests: "Pull requests failed",
  pullRequestListStats: "Line counts failed",
  pullRequestFilterOptions: "Filter options failed",
  pullRequestDetail: "Pull request failed",
  pullRequestActivity: "Activity failed",
  pullRequestArtifacts: "Artifacts failed",
  pullRequestDiff: "Diff failed",
  pullRequestFilesViewed: "Viewed files failed",
  pullRequestDiffFileContents: "File contents failed",
  pullRequestPreview: "Preview failed",
  pullRequestChangeBreakdown: "Breakdown failed",
  setPullRequestFilesViewed: "Marking files failed",
  pullRequestLinkedThreads: "Linked threads failed",
  pullRequestThreadComments: "Older replies failed",
  runPullRequestAction: "Pull request action failed",
  updatePullRequest: "Pull request update failed",
  commentOnPullRequest: "Comment failed",
  updatePullRequestComment: "Comment update failed",
  submitPullRequestReview: "Review failed",
  replyToPullRequestThread: "Reply failed",
  setPullRequestThreadResolution: "Thread resolution failed",
  setPullRequestReaction: "Reaction failed",
  pullRequestReviewerCandidates: "Reviewers failed",
  requestPullRequestReviewers: "Requesting reviewers failed",
  pullRequestLabelCandidates: "Labels failed",
  setPullRequestLabels: "Changing labels failed",
  invalidatePullRequests: "Refresh failed",
  listIssues: "Issues failed",
  issueDetail: "Issue failed",
  issueSummaries: "Issues failed",
  issueComments: "Older comments failed",
  issueTemplates: "Templates failed",
  issueTrackers: "Issue trackers failed",
  issueCandidates: "Candidates failed",
  createIssue: "Create issue failed",
  commentOnIssue: "Issue comment failed",
  updateIssue: "Issue update failed",
  setIssueState: "Issue state failed",
  reactToIssue: "Reaction failed",
  issueLinkedThreads: "Linked threads failed",
  linkIssueToThread: "Linking the issue failed",
  pullRequestStack: "Stack failed",
  defaultBranchRefs: "Branches failed",
  pullRequestReviewGuide: "Guide failed",
  reviewGuidesEnabled: "Settings failed",
  generatePullRequestReviewGuide: "Writing the guide failed",
  preparePullRequestCheckout: "Checkout failed",
  resolvePullRequest: "Resolving the pull request failed",
  runStackedAction: "Git action failed",
  linkPullRequestToThread: "Linking the pull request failed",
} as const;

export type SourceControlOperation = keyof typeof OPERATION_LABELS;

export class SourceControlRequestError extends Schema.TaggedError<SourceControlRequestError>()(
  "SourceControlRequestError",
  {
    operation: Schema.Literals(
      Object.keys(OPERATION_LABELS) as [SourceControlOperation, ...Array<SourceControlOperation>],
    ),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return OPERATION_LABELS[this.operation];
  }
}

/** The environment's RPC client could not be had, so the request never reached the host. */
class SourceControlUnavailableError extends Schema.TaggedError<SourceControlUnavailableError>()(
  "SourceControlUnavailableError",
  {
    operation: SourceControlRequestError.fields.operation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `${OPERATION_LABELS[this.operation]}: the environment is unavailable`;
  }
}

export const SourceControlError = Schema.Union([
  SourceControlRequestError,
  SourceControlUnavailableError,
]);
export type SourceControlError = typeof SourceControlError.Type;

/**
 * The text pull request and issue pages show: the failed step, then what the host said. A
 * connection failure shows the connection's own reason, as it did before the step was known.
 */
export const describeSourceControlError = (error: SourceControlError): string =>
  error._tag === "SourceControlRequestError"
    ? `${error.message}: ${failureReason(error.cause)}`
    : failureReason(error.cause);

type Op<I, A> = (input: I) => Effect.Effect<A, SourceControlError>;

/**
 * Names the environment an input is about. With a `projectId` it is a `ScopedProjectRef`, so a
 * pull request or issue goes to the environment that listed it, never one guessed from its id.
 */
export type InEnvironment<I> = I & { readonly environmentId: EnvironmentId };

/** Each environment's list cursors, so a page continues where that environment left off. */
export const EnvironmentCursors = Schema.Record(
  EnvironmentId,
  Schema.Record(Schema.String, Schema.String),
);
export type EnvironmentCursors = typeof EnvironmentCursors.Type;

/** A listed pull request, with the environment that answered with it. */
export const ListedPullRequest = Schema.Struct({
  ...PullRequestListEntry.fields,
  environmentId: EnvironmentId,
});
export type ListedPullRequest = typeof ListedPullRequest.Type;

/** A listed issue, with the environment that answered with it. */
export const ListedIssue = Schema.Struct({
  ...IssueListEntry.fields,
  environmentId: EnvironmentId,
});
export type ListedIssue = typeof ListedIssue.Type;

/** A scope an issue list covers, with the environment whose project reads it. */
export type ListedIssueScope = InEnvironment<IssueScopeRef>;

/** `environmentId` narrows a list across environments to that one. */
type ListInput<I extends { readonly cursors?: unknown }> = Omit<I, "cursors"> & {
  readonly environmentId?: EnvironmentId | undefined;
  readonly cursors?: EnvironmentCursors | undefined;
};

export const projectRefKey = (environmentId: EnvironmentId, projectId: string) =>
  JSON.stringify([environmentId, projectId]);

export type PullRequestListAnswer = Omit<PullRequestListResult, "entries" | "nextCursors"> & {
  readonly entries: ReadonlyArray<ListedPullRequest>;
  readonly nextCursors: EnvironmentCursors;
  /** `projectRefKey`s of the projects a host answered for, under the host it resolved them to. */
  readonly refinedProjects?: ReadonlyArray<string>;
  /** The first machine whose read failed (apps/web's list error). */
  readonly failed?: ListReadFailure | undefined;
  /** Machines still connecting, whose reads wait (apps/web's pending list). */
  readonly waiting?: ReadonlyArray<ListReadWaiting> | undefined;
};

/** A machine whose read waits for it to connect, with the connection state it waited in. */
export const ListReadWaiting = Schema.Struct({
  environmentId: EnvironmentId,
  phase: Schema.String,
  attempt: Schema.Number,
});
export type ListReadWaiting = typeof ListReadWaiting.Type;

/**
 * A machine's failed list read: what it said, or, for one that is not connected, why not
 * (client-runtime's query failure for its supervisor phase).
 */
export const ListReadFailure = Schema.Struct({
  environmentId: EnvironmentId,
  message: Schema.NullOr(Schema.String),
  phase: Schema.NullOr(Schema.Literals(["offline", "blocked", "available"])),
  /** apps/web's pullRequestAuthenticationSettingsProvider: the fix is a credential in Settings. */
  opensSettings: Schema.optional(Schema.Boolean),
});
export type ListReadFailure = typeof ListReadFailure.Type;

/** A project's failed issue read, with its repository when the environment's shell knows it. */
export type ListedIssueError = IssueListResult["errors"][number] & {
  readonly repository?: string | undefined;
};

export type IssueListAnswer = Omit<
  IssueListResult,
  "entries" | "nextCursors" | "scopes" | "errors"
> & {
  readonly entries: ReadonlyArray<ListedIssue>;
  readonly errors: ReadonlyArray<ListedIssueError>;
  readonly nextCursors: EnvironmentCursors;
  readonly scopes: ReadonlyArray<ListedIssueScope>;
};

export type PullRequestStatsAnswer = {
  readonly stats: ReadonlyArray<InEnvironment<PullRequestListStatsResult["stats"][number]>>;
};

/** A thread linked to an issue, in the environment that holds it. */
export const LinkedIssueThread = Schema.Struct({
  ...IssueLinkedThreadsResult.fields.threads.value.fields,
  environmentId: EnvironmentId,
});
export type LinkedIssueThread = typeof LinkedIssueThread.Type;

export type LinkIssueToThreadInput = ThreadIssueKey &
  ScopedProjectRef & {
    readonly threadId: ThreadId;
    readonly url: string;
    readonly displayKey: string;
    readonly title: string;
  };

type Scoped<I, A> = Op<InEnvironment<I>, A>;

export class SourceControlApi extends Context.Service<
  SourceControlApi,
  {
    readonly listPullRequests: Op<ListInput<PullRequestListInput>, PullRequestListAnswer>;
    /** apps/web's Retry: the next read of each list repeats only the reads that failed or waited. */
    readonly retryPullRequestLists: Effect.Effect<void>;
    /**
     * The machines a list with this input reads now, in the order their answers merge: each
     * project's one machine, as apps/web assigns them.
     */
    readonly listEnvironmentIds: (
      input: ListInput<PullRequestListInput>,
    ) => Effect.Effect<ReadonlyArray<EnvironmentId>>;
    readonly pullRequestListStats: Op<
      { readonly refs: ReadonlyArray<InEnvironment<PullRequestRef>> },
      PullRequestStatsAnswer
    >;
    readonly pullRequestFilterOptions: Scoped<
      PullRequestFilterOptionsInput,
      PullRequestFilterOptions
    >;
    readonly pullRequestDetail: Scoped<PullRequestRef, PullRequestDetail>;
    readonly pullRequestActivity: Scoped<PullRequestRef, PullRequestActivity>;
    /** A page of the host's artifacts for the pull request, or one HTML artifact's document. */
    readonly pullRequestArtifacts: Scoped<PullRequestArtifactsInput, PullRequestArtifacts>;
    /** Read over HTTP: the server keeps large diffs off the WebSocket. */
    readonly pullRequestDiff: Scoped<PullRequestDiffInput, PullRequestDiffResult>;
    readonly pullRequestFilesViewed: Scoped<PullRequestRef, PullRequestFilesViewedResult>;
    /** What a pull request link's hover card shows. */
    readonly pullRequestPreview: Scoped<PullRequestRef, PullRequestPreview>;
    /** Changed lines by kind of file, which the thread details card's hover shows. */
    readonly pullRequestChangeBreakdown: Scoped<PullRequestRef, PullRequestChangeBreakdown>;
    /** A changed file's two sides, which expand the unchanged lines around its hunks. */
    readonly pullRequestDiffFileContents: Scoped<
      PullRequestDiffFileContentsInput,
      PullRequestDiffFileContentsResult
    >;
    readonly setPullRequestFilesViewed: Scoped<PullRequestSetFilesViewedInput, void>;
    /** The threads are the pull request's environment's. */
    readonly pullRequestLinkedThreads: Scoped<PullRequestRef, PullRequestLinkedThreadsResult>;
    readonly pullRequestThreadComments: Scoped<
      PullRequestThreadCommentsInput,
      PullRequestThreadCommentsResult
    >;
    readonly runPullRequestAction: Scoped<PullRequestActionInput, void>;
    readonly updatePullRequest: Scoped<PullRequestUpdateInput, void>;
    readonly commentOnPullRequest: Scoped<PullRequestCommentInput, void>;
    readonly updatePullRequestComment: Scoped<PullRequestCommentUpdateInput, void>;
    readonly submitPullRequestReview: Scoped<PullRequestSubmitReviewInput, void>;
    readonly replyToPullRequestThread: Scoped<PullRequestThreadReplyInput, void>;
    readonly setPullRequestThreadResolution: Scoped<PullRequestThreadResolutionInput, void>;
    readonly setPullRequestReaction: Scoped<PullRequestReactionInput, void>;
    readonly pullRequestReviewerCandidates: Scoped<
      PullRequestReviewerCandidatesInput,
      PullRequestReviewerCandidateList
    >;
    readonly requestPullRequestReviewers: Scoped<PullRequestReviewerRequestInput, void>;
    readonly pullRequestLabelCandidates: Scoped<PullRequestRef, PullRequestLabelCandidateList>;
    readonly setPullRequestLabels: Scoped<PullRequestLabelChangeInput, void>;
    readonly invalidatePullRequests: Scoped<PullRequestInvalidateInput, void>;

    readonly listIssues: Op<ListInput<IssueListInput>, IssueListAnswer>;
    readonly issueDetail: Scoped<IssueRef, IssueDetail>;
    /** Linked GitLab issues read in one batch, without their discussions. */
    readonly issueSummaries: Scoped<IssueSummariesInput, ReadonlyArray<IssueSummary>>;
    readonly issueComments: Scoped<IssueCommentsPageInput, IssueCommentsPage>;
    readonly issueTemplates: Scoped<IssueScopeRef, IssueTemplateList>;
    /** The environment's standalone trackers and their project bindings. */
    readonly issueTrackers: Op<
      { readonly environmentId: EnvironmentId },
      IssueTrackerConnectionList
    >;
    readonly issueCandidates: Scoped<IssueCandidatesInput, IssueCandidates>;
    readonly createIssue: Scoped<IssueCreateInput, IssueCreateResult>;
    readonly commentOnIssue: Scoped<IssueCommentInput, void>;
    readonly updateIssue: Scoped<IssueUpdateInput, void>;
    readonly setIssueState: Scoped<IssueSetStateInput, void>;
    readonly reactToIssue: Scoped<IssueReactionInput, void>;
    /** An issue is a tracker's, not one machine's: across environments, every one's threads. */
    readonly issueLinkedThreads: Op<
      ThreadIssueKey,
      { readonly threads: ReadonlyArray<LinkedIssueThread> }
    >;
    readonly linkIssueToThread: Op<LinkIssueToThreadInput, void>;

    readonly pullRequestStack: Scoped<PullRequestRef, PullRequestStack | null>;
    /** The checkout's default branch first, which tells a stacked pull request's base apart. */
    readonly defaultBranchRefs: Scoped<{ readonly cwd: string }, VcsListRefsResult>;
    readonly pullRequestReviewGuide: Scoped<PullRequestRef, PullRequestReviewGuideResult>;
    /** The project's server setting that turns review guides on; apps/web hides the Guide tab without it. */
    readonly reviewGuidesEnabled: Op<ScopedProjectRef, boolean>;
    readonly generatePullRequestReviewGuide: Scoped<PullRequestRef, PullRequestReviewGuideResult>;
    /** What a pasted pull request reference names in this checkout, as apps/web's checkout dialog reads it. */
    readonly resolvePullRequest: Scoped<GitPullRequestRefInput, GitResolvePullRequestResult>;
    /** Checks a pull request out into a worktree (or the repository) for a thread to work in. */
    readonly preparePullRequestCheckout: Scoped<
      GitPreparePullRequestThreadInput,
      GitPreparePullRequestThreadResult
    >;
    /** Links a pull request to a thread by hand, as apps/web's "Link to thread" picker does. */
    readonly linkPullRequestToThread: Scoped<
      {
        readonly threadId: ThreadId;
        readonly host: string;
        readonly repository: string;
        readonly number: number;
        readonly url: string;
      },
      void
    >;
    /** Commits, pushes or opens a change request, as apps/web's commit dialog runs it. */
    readonly runStackedAction: Scoped<Omit<GitRunStackedActionInput, "actionId">, void>;
    /** Ticks each time the server refreshes pull request data from the host after the subscribe. */
    readonly pullRequestRefreshes: Stream.Stream<number>;
    /** The refreshes after the subscribe that can concern this pull request, as apps/web scopes them. */
    readonly pullRequestRefreshesFor: (
      reference: InEnvironment<PullRequestRef>,
    ) => Stream.Stream<number>;
  }
>()("@t3tools/web-effect/services/SourceControlApi") {}

/** An environment's answer to a list, its rows and cursors named with that environment. */
export const ownList = (environmentId: EnvironmentId) => ({
  cursors: (cursors: EnvironmentCursors | undefined) => cursors?.[environmentId],
  nextCursors: (cursors: Readonly<Record<string, string>>): EnvironmentCursors =>
    Object.keys(cursors).length === 0 ? {} : { [environmentId]: cursors },
  tag: <A>(rows: ReadonlyArray<A>) => rows.map((row) => ({ ...row, environmentId })),
});

// An environment's own server is the connection, so it takes the contract's input; encoding
// drops the `environmentId` the routing read.
const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const refreshes = yield* PullRequestRefreshes.PullRequestRefreshes;
  const run =
    <I, A, E>(
      operation: SourceControlOperation,
      call: (client: WsRpcProtocolClient, input: I) => Effect.Effect<A, E>,
    ) =>
    (input: I): Effect.Effect<A, SourceControlError> =>
      rpc.client.pipe(
        Effect.mapError((cause) => new SourceControlUnavailableError({ operation, cause })),
        Effect.flatMap((client) =>
          call(client, input).pipe(
            Effect.mapError((cause) => new SourceControlRequestError({ operation, cause })),
          ),
        ),
        Effect.withSpan(`SourceControlApi.${operation}`),
      );
  const asVoid = <A, E>(effect: Effect.Effect<A, E>) => Effect.asVoid(effect);
  const repositoriesOf = (environmentId: EnvironmentId) =>
    Stream.runHead(shells.changes(environmentId)).pipe(
      Effect.map((state) => {
        const snapshot = Option.flatMap(state, (value) => value.snapshot);
        return new Map<string, string>(
          Option.isNone(snapshot)
            ? []
            : snapshot.value.projects.flatMap((project) =>
                project.repositoryIdentity == null
                  ? []
                  : [[project.id, project.repositoryIdentity.canonicalKey] as const],
              ),
        );
      }),
    );
  const own = Effect.map(rpc.environmentId, ownList);

  const pullRequestDiff = Effect.fn("SourceControlApi.pullRequestDiff")(function* ({
    environmentId: _environmentId,
    ...input
  }: InEnvironment<PullRequestDiffInput>) {
    const request = HttpClientRequest.post("/api/pull-requests/diff").pipe(
      HttpClientRequest.bodyJsonUnsafe(input),
    );
    return yield* rpc.http.execute(request).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(PullRequestDiffResult)),
      Effect.mapError(
        (cause) => new SourceControlRequestError({ operation: "pullRequestDiff", cause }),
      ),
    );
  });

  return {
    listEnvironmentIds: () => Effect.map(rpc.environmentId, (environmentId) => [environmentId]),
    retryPullRequestLists: Effect.void,
    listPullRequests: Effect.fnUntraced(function* ({
      environmentId: _environmentId,
      cursors,
      ...input
    }: ListInput<PullRequestListInput>) {
      const list = yield* own;
      const ownCursors = list.cursors(cursors);
      const sent = { ...input, ...(ownCursors === undefined ? {} : { cursors: ownCursors }) };
      const result = yield* run("listPullRequests", (c, i: PullRequestListInput) =>
        c[WS_METHODS.pullRequestsList](i),
      )(sent);
      const environmentId = yield* rpc.environmentId;
      // apps/web's cold-start snapshot, which both apps show before the hosts answer again.
      yield* Effect.sync(() => rememberPullRequestListAnswer(environmentId, sent, result));
      return {
        ...result,
        entries: list.tag(result.entries),
        nextCursors: list.nextCursors(result.nextCursors),
        refinedProjects: result.providers.flatMap((provider) =>
          (provider.projectIds ?? []).map((id) => projectRefKey(environmentId, id)),
        ),
      };
    }),
    pullRequestListStats: Effect.fnUntraced(function* (input: {
      readonly refs: ReadonlyArray<InEnvironment<PullRequestRef>>;
    }) {
      const list = yield* own;
      const result = yield* run("pullRequestListStats", (c, i: PullRequestListStatsInput) =>
        c[WS_METHODS.pullRequestsListStats](i),
      )(input);
      return { stats: list.tag(result.stats) };
    }),
    pullRequestFilterOptions: run(
      "pullRequestFilterOptions",
      (c, i: PullRequestFilterOptionsInput) => c[WS_METHODS.pullRequestsFilterOptions](i),
    ),
    pullRequestDetail: run("pullRequestDetail", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsDetail](i),
    ),
    pullRequestActivity: run("pullRequestActivity", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsActivity](i),
    ),
    pullRequestArtifacts: run("pullRequestArtifacts", (c, i: PullRequestArtifactsInput) =>
      c[WS_METHODS.pullRequestsArtifacts](i),
    ),
    pullRequestDiff,
    pullRequestFilesViewed: run("pullRequestFilesViewed", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsFilesViewed](i),
    ),
    pullRequestPreview: run("pullRequestPreview", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsPreview](i),
    ),
    pullRequestChangeBreakdown: run("pullRequestChangeBreakdown", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsChangeBreakdown](i),
    ),
    pullRequestDiffFileContents: run(
      "pullRequestDiffFileContents",
      (c, i: PullRequestDiffFileContentsInput) => c[WS_METHODS.pullRequestsDiffFileContents](i),
    ),
    setPullRequestFilesViewed: run(
      "setPullRequestFilesViewed",
      (c, i: PullRequestSetFilesViewedInput) => asVoid(c[WS_METHODS.pullRequestsSetFilesViewed](i)),
    ),
    pullRequestLinkedThreads: run("pullRequestLinkedThreads", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsLinkedThreads](i),
    ),
    pullRequestThreadComments: run(
      "pullRequestThreadComments",
      (c, i: PullRequestThreadCommentsInput) => c[WS_METHODS.pullRequestsThreadComments](i),
    ),
    runPullRequestAction: run("runPullRequestAction", (c, i: PullRequestActionInput) =>
      asVoid(c[WS_METHODS.pullRequestsRunAction](i)),
    ),
    updatePullRequest: run("updatePullRequest", (c, i: PullRequestUpdateInput) =>
      asVoid(c[WS_METHODS.pullRequestsUpdate](i)),
    ),
    commentOnPullRequest: run("commentOnPullRequest", (c, i: PullRequestCommentInput) =>
      asVoid(c[WS_METHODS.pullRequestsComment](i)),
    ),
    updatePullRequestComment: run(
      "updatePullRequestComment",
      (c, i: PullRequestCommentUpdateInput) => asVoid(c[WS_METHODS.pullRequestsUpdateComment](i)),
    ),
    submitPullRequestReview: run("submitPullRequestReview", (c, i: PullRequestSubmitReviewInput) =>
      asVoid(c[WS_METHODS.pullRequestsSubmitReview](i)),
    ),
    replyToPullRequestThread: run("replyToPullRequestThread", (c, i: PullRequestThreadReplyInput) =>
      asVoid(c[WS_METHODS.pullRequestsReplyToThread](i)),
    ),
    setPullRequestThreadResolution: run(
      "setPullRequestThreadResolution",
      (c, i: PullRequestThreadResolutionInput) =>
        asVoid(c[WS_METHODS.pullRequestsSetThreadResolution](i)),
    ),
    setPullRequestReaction: run("setPullRequestReaction", (c, i: PullRequestReactionInput) =>
      asVoid(c[WS_METHODS.pullRequestsSetReaction](i)),
    ),
    pullRequestReviewerCandidates: run(
      "pullRequestReviewerCandidates",
      (c, i: PullRequestReviewerCandidatesInput) => c[WS_METHODS.pullRequestsReviewerCandidates](i),
    ),
    requestPullRequestReviewers: run(
      "requestPullRequestReviewers",
      (c, i: PullRequestReviewerRequestInput) =>
        asVoid(c[WS_METHODS.pullRequestsRequestReviewers](i)),
    ),
    pullRequestLabelCandidates: run("pullRequestLabelCandidates", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsLabelCandidates](i),
    ),
    setPullRequestLabels: run("setPullRequestLabels", (c, i: PullRequestLabelChangeInput) =>
      asVoid(c[WS_METHODS.pullRequestsSetLabels](i)),
    ),
    invalidatePullRequests: run("invalidatePullRequests", (c, i: PullRequestInvalidateInput) =>
      asVoid(c[WS_METHODS.pullRequestsInvalidate](i)),
    ),

    listIssues: Effect.fnUntraced(function* ({
      environmentId: _environmentId,
      cursors,
      ...input
    }: ListInput<IssueListInput>) {
      const list = yield* own;
      const ownCursors = list.cursors(cursors);
      const result = yield* run("listIssues", (c, i: IssueListInput) =>
        c[WS_METHODS.issuesList](i),
      )({ ...input, ...(ownCursors === undefined ? {} : { cursors: ownCursors }) });
      const repositories =
        result.errors.length === 0
          ? new Map<string, string>()
          : yield* repositoriesOf(yield* rpc.environmentId);
      return {
        ...result,
        entries: list.tag(result.entries),
        errors: result.errors.map((error) => ({
          ...error,
          repository: repositories.get(error.projectId),
        })),
        nextCursors: list.nextCursors(result.nextCursors),
        scopes: list.tag(result.scopes ?? []),
      };
    }),
    issueDetail: run("issueDetail", (c, i: IssueRef) => c[WS_METHODS.issuesDetail](i)),
    issueSummaries: run("issueSummaries", (c, i: IssueSummariesInput) =>
      c[WS_METHODS.issuesSummaries](i),
    ),
    issueComments: run("issueComments", (c, i: IssueCommentsPageInput) =>
      c[WS_METHODS.issuesComments](i),
    ),
    issueTemplates: run("issueTemplates", (c, i: IssueScopeRef) =>
      c[WS_METHODS.issuesTemplates](i),
    ),
    issueTrackers: run("issueTrackers", (c) => c[WS_METHODS.issueTrackersList]({})),
    issueCandidates: run("issueCandidates", (c, i: IssueCandidatesInput) =>
      c[WS_METHODS.issuesCandidates](i),
    ),
    createIssue: run("createIssue", (c, i: IssueCreateInput) => c[WS_METHODS.issuesCreate](i)),
    commentOnIssue: run("commentOnIssue", (c, i: IssueCommentInput) =>
      asVoid(c[WS_METHODS.issuesComment](i)),
    ),
    updateIssue: run("updateIssue", (c, i: IssueUpdateInput) =>
      asVoid(c[WS_METHODS.issuesUpdate](i)),
    ),
    setIssueState: run("setIssueState", (c, i: IssueSetStateInput) =>
      asVoid(c[WS_METHODS.issuesSetState](i)),
    ),
    reactToIssue: run("reactToIssue", (c, i: IssueReactionInput) =>
      asVoid(c[WS_METHODS.issuesReact](i)),
    ),
    linkIssueToThread: run("linkIssueToThread", (c, i: LinkIssueToThreadInput) =>
      asVoid(
        c[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.issue.link",
          // A client-made id: the server takes any unique one.
          commandId: CommandId.make(SecureRandom.uuidV4Unsafe()),
          threadId: i.threadId,
          tracker: i.tracker,
          host: i.host,
          scope: i.scope,
          key: i.key,
          projectId: i.projectId,
          url: i.url,
          displayKey: i.displayKey,
          title: i.title,
          source: "manual",
        }),
      ),
    ),
    issueLinkedThreads: Effect.fnUntraced(function* (input: ThreadIssueKey) {
      const list = yield* own;
      const result = yield* run("issueLinkedThreads", (c, i: ThreadIssueKey) =>
        c[WS_METHODS.issuesLinkedThreads](i),
      )(input);
      return { threads: list.tag(result.threads) };
    }),
    pullRequestStack: run("pullRequestStack", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsStack](i),
    ),
    defaultBranchRefs: run("defaultBranchRefs", (c, i: { readonly cwd: string }) =>
      c[WS_METHODS.vcsListRefs]({ cwd: i.cwd, includeMatchingRemoteRefs: true, limit: 2 }),
    ),
    pullRequestReviewGuide: run("pullRequestReviewGuide", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsReviewGuide](i),
    ),
    reviewGuidesEnabled: run("reviewGuidesEnabled", (c, _: ScopedProjectRef) =>
      c[WS_METHODS.serverGetConfig]({}).pipe(
        Effect.map((config) => config.settings.reviewGuidesEnabled),
      ),
    ),
    generatePullRequestReviewGuide: run("generatePullRequestReviewGuide", (c, i: PullRequestRef) =>
      c[WS_METHODS.pullRequestsGenerateReviewGuide](i),
    ),
    resolvePullRequest: run("resolvePullRequest", (c, i: GitPullRequestRefInput) =>
      c[WS_METHODS.gitResolvePullRequest](i),
    ),
    preparePullRequestCheckout: run(
      "preparePullRequestCheckout",
      (c, i: GitPreparePullRequestThreadInput) => c[WS_METHODS.gitPreparePullRequestThread](i),
    ),
    linkPullRequestToThread: run(
      "linkPullRequestToThread",
      (
        c,
        {
          threadId,
          host,
          repository,
          number,
          url,
        }: InEnvironment<{
          readonly threadId: ThreadId;
          readonly host: string;
          readonly repository: string;
          readonly number: number;
          readonly url: string;
        }>,
      ) =>
        Effect.gen(function* () {
          const config = yield* c[WS_METHODS.serverGetConfig]({});
          const mutation = planThreadPullRequestMutation({
            capabilities: config.environment.capabilities,
            threadId,
            reference: { host, repository, number, url },
            linked: true,
          });
          if (mutation?.type !== "thread.pull-request.link") {
            return yield* Effect.fail(
              "This environment does not support linking this pull request." as const,
            );
          }
          yield* c[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            ...mutation.input,
            type: mutation.type,
            // A client-made id: the server takes any unique one.
            commandId: CommandId.make(SecureRandom.uuidV4Unsafe()),
          });
        }),
    ),
    runStackedAction: run(
      "runStackedAction",
      (
        c,
        {
          environmentId: _environmentId,
          ...input
        }: InEnvironment<Omit<GitRunStackedActionInput, "actionId">>,
      ) =>
        Effect.flatMap(nextId("git-action"), (actionId) =>
          c[WS_METHODS.gitRunStackedAction]({ ...input, actionId }).pipe(Stream.runDrain),
        ),
    ),
    // One shared subscription per environment, as apps/web reads it. Its first value is where
    // it stands now, so only the changes after it are refreshes; a failed one sends none.
    pullRequestRefreshes: Stream.unwrap(Effect.map(rpc.environmentId, refreshes.changes)).pipe(
      Stream.changes,
      Stream.drop(1),
      Stream.catch(() => Stream.empty),
    ),
    pullRequestRefreshesFor: (reference) =>
      refreshesConcerning(
        Stream.unwrap(Effect.map(rpc.environmentId, refreshes.logs)),
        reference,
      ).pipe(Stream.catch(() => Stream.empty)),
  } satisfies SourceControlApi["Service"];
});

/** The refresh revisions after the first log that can concern `reference`. */
export const refreshesConcerning = <E>(
  logs: Stream.Stream<PullRequestRefreshLog, E>,
  reference: PullRequestRef,
): Stream.Stream<number, E> =>
  logs.pipe(
    Stream.mapAccum(
      (): ScopedPullRequestRefreshState | undefined => undefined,
      (previous, log) => {
        const next = advanceScopedPullRequestRefreshState(previous, log, (event) =>
          pullRequestRefreshMatchesRef(event, reference),
        );
        return [next, [next.matchingRevision]];
      },
    ),
    Stream.changes,
    Stream.drop(1),
  );

export const layer = Layer.effect(SourceControlApi, make);
