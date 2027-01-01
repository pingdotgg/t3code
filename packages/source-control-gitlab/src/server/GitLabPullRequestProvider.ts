import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestInvolvement,
  PullRequestReaction,
  PullRequestThreadComment,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";

import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import type { GitLabDiffRefs, GitLabMergeRequestListState } from "./gitLabMergeRequestJson.ts";
import {
  PullRequestProviderError,
  type PullRequestProviderFailure,
  type ProviderChangeRequestActivity,
  type ProviderChangeRequestPage,
  type ProviderChangeRequestDetail,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { definition } from "../shared/definition.ts";

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase"],
  deleteBranch: true,
  // GitLab has no merge-target-into-source operation.
  updateMethods: ["rebase"],
  search: true,
  reactions: true,
  mentions: true,
  referenceSigils: ["#", "!"],
  // GitLab's viewed marks live in browser-local storage.
  viewedFiles: "environment",
  review: {
    inlineComment: true,
    rangeComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true, searchCandidates: true },
  labels: true,
  edit: { changeRequest: true, comment: true, maintainerEdits: true },
  withheldFileDiff: true,
};

const UNAVAILABLE_REQUIREMENT = {
  missing:
    "GitLab CLI (`glab`) is required to browse change requests on this host. Install it from https://gitlab.com/gitlab-org/cli and reload.",
  unauthenticated: "GitLab CLI is not authenticated. Run `glab auth login` and retry.",
};

/**
 * The actions `user.can_merge` answers for. Rebasing writes to the source branch rather than to
 * the target, so it is not literally the same permission — but GitLab reports nothing narrower,
 * and someone it will not let land this change has no business rewriting its branch either.
 * Reverting pushes a branch to the target project, which the same permission covers.
 */
const MERGE_ACTIONS: ReadonlySet<string> = new Set([
  "merge",
  "update-branch",
  "enable-auto-merge",
  "disable-auto-merge",
  "revert",
]);

/** Authors may close/reopen/change draft state regardless of role; REST omits authorship. */
function gitLabViewerPermissions(input: {
  readonly viewerCanMerge: boolean;
  readonly viewerCanEditMaintainerEdits?: boolean | undefined;
  readonly viewerCanDeleteBranch?: boolean;
  readonly viewerCanEditLabels?: boolean | undefined;
}): PullRequestViewerPermissions {
  return {
    actions: CAPABILITIES.actions.filter((action) =>
      action === "delete-branch"
        ? input.viewerCanDeleteBranch === true
        : !MERGE_ACTIONS.has(action) || input.viewerCanMerge,
    ),
    comment: true,
    resolve: true,
    verdicts: CAPABILITIES.review.verdicts,
    requestReviewers: true,
    maintainerEdits: input.viewerCanEditMaintainerEdits === true,
    labels: input.viewerCanEditLabels === true,
    ...(input.viewerCanMerge ? { updateMethods: CAPABILITIES.updateMethods } : {}),
  };
}

/**
 * One page view asks for the detail and then its checks within a second, and the poll that
 * follows asks again. A minute keeps those to one `glab` call without hiding a pipeline for long;
 * a refresh or a finished turn drops it sooner through `forgetChangeRequestReads`.
 */
const MERGE_REQUEST_DETAIL_TTL = Duration.minutes(1);
/** A project's merge methods change in its settings, which nobody does between page views. */
const PROJECT_MERGE_CAPABILITIES_TTL = Duration.minutes(15);
const READ_CACHE_CAPACITY = 256;
/** A host's GitLab version only changes on upgrade. */
const GRAPHQL_LIST_SUPPORT_TTL = Duration.hours(1);
const THROTTLED_GRAPHQL_LIST_SUPPORT_TTL = Duration.minutes(1);
/** How long a host that failed a grouped list, often by timing out, is read project by project. */
const GROUPED_LIST_REJECTED_TTL = Duration.hours(1);

// Only the version probe is shared. The checkout tells glab where to run it.
class ListHost {
  readonly host: string;
  readonly cwd: string;

  constructor({ host, cwd }: { readonly host: string; readonly cwd: string }) {
    this.host = host;
    this.cwd = cwd;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof ListHost && that.host === this.host;
  }
  [Hash.symbol](): number {
    return Hash.string(this.host);
  }
}

const isVcsProcessExitError = Schema.is(VcsProcessExitError);

function gitLabProviderFailure(
  error: GitLabPullRequestCli.GitLabPullRequestCliError,
): PullRequestProviderFailure {
  if (error._tag === "GitLabCliUnavailableError") return { reason: "missing-tool" };
  if (error._tag === "GitLabCliAuthenticationError") return { reason: "unauthenticated" };
  if (error._tag === "GitLabCliRateLimitError") {
    // An endpoint's own limit must not pause the host's other reads.
    return {
      reason: "rate-limited",
      ...(error.endpointOnly === true ? { rateLimitResource: "endpoint" } : {}),
    };
  }
  if (error._tag === "GitLabMergeRequestNotFoundError") return { reason: "not-found" };
  if (
    error._tag === "GitLabCliCommandError" &&
    isVcsProcessExitError(error.cause) &&
    error.cause.failureKind === "not-found"
  ) {
    return { reason: "not-found" };
  }
  return { reason: "failed" };
}

// GitLab keeps a thread on the latest diff while its line survives, so older refs mean the code moved.
const isOutdated = (
  thread: GitLabDiffRefs | undefined,
  current: GitLabDiffRefs | undefined,
): boolean =>
  thread !== undefined &&
  current !== undefined &&
  (thread.baseSha !== current.baseSha ||
    thread.startSha !== current.startSha ||
    thread.headSha !== current.headSha);

export const make = Effect.gen(function* () {
  const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

  // Keyed on the checkout as well: `glab` picks the host and the account to answer as from the
  // checkout's remote and config, so two checkouts may read the same project as different people.
  const mergeRequestDetails = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, repository, number, host] = JSON.parse(key) as [string, string, number, string];
      return cli.getMergeRequestDetail({
        cwd,
        repository,
        number,
        host,
        settleMergeability: true,
      });
    },
    {
      capacity: READ_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? MERGE_REQUEST_DETAIL_TTL : Duration.zero),
    },
  );
  const graphqlListSupport = yield* Cache.makeWith(
    ({ cwd, host }: ListHost) => {
      // A host whose version read fails keeps failing it; remember REST rather than ask each poll.
      // GraphQL can be throttled while REST still answers.
      return cli.supportsGraphqlList({ cwd, host }).pipe(
        Effect.catchTags({ GitLabCliRateLimitError: () => Effect.succeed(null) }),
        Effect.catchIf(
          (cause) =>
            cause._tag !== "GitLabCliUnavailableError" &&
            cause._tag !== "GitLabCliAuthenticationError",
          () => Effect.succeed(false),
        ),
      );
    },
    {
      capacity: READ_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isFailure(exit)
          ? Duration.zero
          : exit.value === null
            ? THROTTLED_GRAPHQL_LIST_SUPPORT_TTL
            : GRAPHQL_LIST_SUPPORT_TTL,
    },
  );
  const groupedListRejected = yield* Cache.make({
    capacity: READ_CACHE_CAPACITY,
    timeToLive: GROUPED_LIST_REJECTED_TTL,
    lookup: (_host: string) => Effect.succeed(false),
  });
  const projectMergeCapabilities = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, repository, host] = JSON.parse(key) as [string, string, string];
      return cli.getProjectMergeCapabilities({ cwd, repository, host });
    },
    {
      capacity: READ_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? PROJECT_MERGE_CAPABILITIES_TTL : Duration.zero),
    },
  );

  const detailKey = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly repository: string;
    readonly number: number;
  }) => JSON.stringify([input.cwd, input.repository, input.number, input.host]);
  const mergeRequestDetail = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly repository: string;
    readonly number: number;
  }) => Cache.get(mergeRequestDetails, detailKey(input));

  const forgetChangeRequestReads = (scope?: {
    readonly repository: string;
    readonly number?: number;
    readonly host?: string;
  }) =>
    Cache.keys(mergeRequestDetails).pipe(
      Effect.flatMap((keys) =>
        Effect.forEach(
          Array.from(keys).filter((key) => {
            if (scope === undefined) return true;
            const [, repository, number, host] = JSON.parse(key) as [
              string,
              string,
              number,
              string,
            ];
            return (
              repository.toLowerCase() === scope.repository.toLowerCase() &&
              (scope.number === undefined || number === scope.number) &&
              (scope.host === undefined || host.toLowerCase() === scope.host.toLowerCase())
            );
          }),
          (key) => Cache.invalidate(mergeRequestDetails, key),
          { discard: true },
        ),
      ),
    );

  // Dropped on both sides, as the service does with its own reads: a read that starts while the
  // write is in flight must not outlive it.
  const writing =
    <
      I extends {
        readonly cwd: string;
        readonly host: string;
        readonly repository: string;
        readonly number: number;
      },
      A,
      E,
    >(
      write: (input: I) => Effect.Effect<A, E>,
    ) =>
    (input: I): Effect.Effect<A, E> => {
      const invalidate = forgetChangeRequestReads(input);
      return invalidate.pipe(Effect.andThen(write(input)), Effect.ensuring(invalidate));
    };

  const fail = (operation: string) => (error: GitLabPullRequestCli.GitLabPullRequestCliError) =>
    new PullRequestProviderError({
      provider: SourceControlProviderKind.make("gitlab"),
      operation,
      ...gitLabProviderFailure(error),
      detail: error.detail,
      cause: error,
    });

  // Optional endpoints may lose part of the activity, but an unusable CLI or account must
  // reach the caller so it can report authentication failures and pause a throttled host.
  const recoverRead = <A>(
    read: Effect.Effect<A, GitLabPullRequestCli.GitLabPullRequestCliError>,
    fallback: A,
  ) =>
    read.pipe(
      Effect.catch((error) => {
        const { reason } = gitLabProviderFailure(error);
        return reason === "rate-limited" ||
          reason === "unauthenticated" ||
          reason === "missing-tool"
          ? Effect.fail(error)
          : Effect.succeed(fallback);
      }),
    );

  // The rows were already read, so even a rate limit only leaves their states unknown.
  const listStates = (input: Parameters<typeof cli.getListStates>[0]) =>
    cli.getListStates(input).pipe(
      Effect.catch((error) =>
        Effect.logWarning("GitLab merge request approval and pipeline read failed", {
          repository: input.repository,
          reason: error._tag,
        }).pipe(Effect.as<ReadonlyMap<number, GitLabMergeRequestListState>>(new Map())),
      ),
    );

  const projectMergeKey = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly repository: string;
  }) => JSON.stringify([input.cwd, input.repository, input.host]);

  const projectMerge = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly repository: string;
  }) => Cache.get(projectMergeCapabilities, projectMergeKey(input));

  const mergeTrainsOn = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly repository: string;
  }) =>
    recoverRead(
      projectMerge(input).pipe(Effect.map((caps) => caps.mergeTrainsEnabled === true)),
      false,
    );

  const withMergeTrain = <
    T extends {
      readonly state: string;
      readonly baseBranch: string;
      readonly autoMergeEnabled?: boolean;
    },
  >(
    input: {
      readonly cwd: string;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    },
    mergeRequest: T,
    mergeTrainsEnabled?: boolean,
  ) =>
    mergeRequest.state !== "open" || mergeRequest.autoMergeEnabled !== true
      ? Effect.succeed(mergeRequest)
      : (mergeTrainsEnabled === undefined
          ? mergeTrainsOn(input)
          : Effect.succeed(mergeTrainsEnabled)
        ).pipe(
          Effect.flatMap((enabled) =>
            enabled
              ? recoverRead(
                  cli.getMergeTrainEntry({ ...input, targetBranch: mergeRequest.baseBranch }),
                  undefined,
                )
              : Effect.undefined,
          ),
          Effect.map((mergeQueue) =>
            mergeQueue === undefined
              ? mergeRequest
              : { ...mergeRequest, autoMergeEnabled: true, mergeQueue },
          ),
        );

  // REST omits line counts; the CLI recovers optional stats failures per batch.
  const mergeRequestWithStats = (
    input: {
      readonly cwd: string;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    },
    detail = cli.getMergeRequestDetail(input),
  ) =>
    Effect.all(
      [
        detail,
        cli.listMergeRequestStats({ cwd: input.cwd, host: input.host, changeRequests: [input] }),
      ],
      {
        concurrency: 2,
      },
    ).pipe(
      Effect.map(([mergeRequest, [stat]]) =>
        stat === undefined
          ? mergeRequest
          : { ...mergeRequest, additions: stat.additions, deletions: stat.deletions },
      ),
    );

  const provider: PullRequestProviderApi = {
    kind: SourceControlProviderKind.make("gitlab"),
    capabilities: CAPABILITIES,
    mergeMessageRewrite: removeAgentCredits,
    unavailableRequirement: UNAVAILABLE_REQUIREMENT,

    getViewer: (input) => cli.getViewerUsername(input).pipe(Effect.mapError(fail("getViewer"))),

    listChangeRequestPages: Effect.fn("GitLabPullRequestProvider.listChangeRequestPages")(
      function* (input) {
        const pages = new Map<string, ProviderChangeRequestPage>();
        const graphql = yield* Cache.get(graphqlListSupport, new ListHost(input)).pipe(
          Effect.orElseSucceed(() => false),
        );
        if (!graphql || (yield* Cache.get(groupedListRejected, input.host))) return pages;
        const batches = yield* cli
          .listMergeRequestPages(input)
          .pipe(
            Effect.tapError((error) =>
              error._tag === "GitLabCliUnavailableError" ||
              error._tag === "GitLabCliRateLimitError" ||
              error._tag === "GitLabCliAuthenticationError"
                ? Effect.void
                : Cache.set(groupedListRejected, input.host, true),
            ),
          );
        for (const [path, batch] of batches) {
          pages.set(path, listPage(input, batch, batch.listStates));
        }
        return pages;
      },
      // A missing working directory or a host that rejects this query must not hide its peers.
      Effect.catchIf(
        (error) =>
          error._tag !== "GitLabCliRateLimitError" && error._tag !== "GitLabCliAuthenticationError",
        () => Effect.succeed(new Map<string, ProviderChangeRequestPage>()),
      ),
      Effect.mapError(fail("listChangeRequestPages")),
    ),

    listChangeRequests: (input) =>
      (input.cursor === undefined
        ? Cache.get(graphqlListSupport, new ListHost(input))
        : Effect.succeed(input.cursor.resumeAfter !== undefined)
      ).pipe(
        // Without a known version the REST list still answers, only with fewer filters.
        Effect.orElseSucceed(() => false),
        Effect.flatMap((graphql) =>
          cli.listMergeRequests({
            cwd: input.cwd,
            host: input.host,
            repository: input.repository,
            state: input.state,
            involvement: input.involvement,
            viewer: input.viewer,
            limit: input.limit,
            query: input.query,
            cursor: input.cursor,
            filters: input.filters,
            graphql: graphql === true,
          }),
        ),
        Effect.flatMap((batch) =>
          (batch.listStates === undefined
            ? listStates({
                cwd: input.cwd,
                host: input.host,
                repository: input.repository,
                numbers: batch.items.map((item) => item.number),
              })
            : Effect.succeed(batch.listStates)
          ).pipe(Effect.map((states) => listPage(input, batch, states))),
        ),
        Effect.mapError(fail("listChangeRequests")),
      ),

    getFileStats: (input) =>
      cli.getMergeRequestFileStats(input).pipe(Effect.mapError(fail("getFileStats"))),

    listChangeRequestStats: (input) =>
      cli.listMergeRequestStats(input).pipe(Effect.mapError(fail("listChangeRequestStats"))),

    getChangeRequestChecks: (input) =>
      mergeRequestDetail(input).pipe(
        Effect.map(({ state, checks }) => ({ state, checks })),
        Effect.mapError(fail("getChangeRequestChecks")),
      ),

    getCheckLogs: (input) => cli.readCheckLogs(input).pipe(Effect.mapError(fail("getCheckLogs"))),

    rerunChecks: (input) => {
      const invalidate = forgetChangeRequestReads({ repository: input.repository });
      return invalidate.pipe(
        Effect.andThen(cli.rerunChecks(input)),
        Effect.ensuring(invalidate),
        Effect.mapError(fail("rerunChecks")),
      );
    },

    getChangeRequestPreview: (input) =>
      cli.getMergeRequestPreview(input).pipe(Effect.mapError(fail("getChangeRequestPreview"))),

    getChangeRequestSummary: (input) =>
      Effect.all(
        [
          mergeRequestWithStats(
            input,
            cli.getMergeRequestDetail({ ...input, maintainerEdits: false }),
          ),
          listStates({
            cwd: input.cwd,
            host: input.host,
            repository: input.repository,
            numbers: [input.number],
          }),
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.flatMap(([mergeRequest, states]) =>
          withMergeTrain(input, withListState(mergeRequest, states)),
        ),
        Effect.mapError(fail("getChangeRequestSummary")),
      ),

    getChangeRequest: (input) =>
      Effect.all([mergeRequestWithStats(input, mergeRequestDetail(input)), projectMerge(input)], {
        concurrency: 2,
      }).pipe(
        Effect.flatMap(([mergeRequest, { mergeTrainsEnabled, ...mergeCapabilities }]) =>
          Effect.map(
            withMergeTrain(input, mergeRequest, mergeTrainsEnabled === true),
            (enriched) => [enriched, mergeCapabilities] as const,
          ),
        ),
        Effect.mapError(fail("getChangeRequest")),
        Effect.map(([mergeRequest, mergeCapabilities]): ProviderChangeRequestDetail => ({
          ...mergeRequest,
          mergeCapabilities,
          viewerPermissions: gitLabViewerPermissions(mergeRequest),
          // Missing divergence counts mean unknown, not up to date.
          baseComparison:
            mergeRequest.divergedCommits === undefined
              ? "unknown"
              : mergeRequest.divergedCommits > 0
                ? "behind"
                : "up-to-date",
          ...(mergeRequest.divergedCommits === undefined
            ? {}
            : { behindBy: mergeRequest.divergedCommits }),
        })),
      ),

    getChangeRequestWatchFingerprint: (input) =>
      cli
        .getMergeRequestWatchFingerprint(input)
        .pipe(Effect.mapError(fail("getChangeRequestWatchFingerprint"))),

    getChangeRequestActivity: (input) =>
      Effect.all(
        [
          recoverRead(cli.listNotes(input), { comments: [], truncated: true }),
          recoverRead(cli.listCommits(input), []),
          recoverRead(cli.listDiscussions(input), {
            threads: [],
            diffRefsByThreadId: new Map(),
            overviewFindingIds: [],
            truncated: true,
          }),
          recoverRead(cli.listReactions(input), {
            reactions: [] as ReadonlyArray<PullRequestReaction>,
            reactionsByNoteId: new Map<string, ReadonlyArray<PullRequestReaction>>(),
            editedAtByNoteId: new Map<string, string>(),
            botLogins: new Set<string>(),
            approvers: new Map<string, PullRequestActor>(),
            approvalHeadSha: null,
          }),
          // Fresh, not the cached detail: refs from before a push would mark every thread outdated.
          recoverRead(
            cli.getMergeRequestDetail({ ...input, downstreamChecks: false }).pipe(
              Effect.map((mergeRequest) => ({
                url: mergeRequest.url,
                headSha: mergeRequest.headSha ?? mergeRequest.diffRefs?.headSha,
                diffRefs: mergeRequest.diffRefs,
              })),
            ),
            null,
          ),
        ],
        { concurrency: 5 },
      ).pipe(
        Effect.mapError(fail("getChangeRequestActivity")),
        Effect.map(
          ([notes, commits, discussions, awards, detail]): ProviderChangeRequestActivity => {
            const noteUrl = (id: string) => (detail === null ? null : `${detail.url}#note_${id}`);
            // GitLab returns commits newest first and decodeCommitsJson reverses them.
            const sameHead =
              awards.approvalHeadSha !== null &&
              awards.approvalHeadSha === commits.at(-1)?.oid &&
              (detail?.headSha === undefined || detail.headSha === awards.approvalHeadSha);
            // Notes arrive oldest first. Only the last verdict can match a current approver,
            // and a truncated history may be missing that verdict.
            const latestByApprover = new Map<string, string>();
            if (sameHead && !notes.truncated) {
              for (const note of notes.comments) {
                if (note.kind !== "review" || !note.author) continue;
                const login = note.author.login.toLowerCase();
                if (awards.approvers.has(login)) latestByApprover.set(login, note.id);
              }
            }
            const findingIds = new Set(discussions.overviewFindingIds);
            const edited = (id: string) => {
              const editedAt = awards.editedAtByNoteId.get(id);
              return editedAt === undefined ? {} : { editedAt };
            };
            const botLogins = new Set([...awards.botLogins].map((login) => login.toLowerCase()));
            const withBotFlag = (author: PullRequestActor | null) =>
              author !== null && botLogins.has(author.login.toLowerCase())
                ? { ...author, isBot: true }
                : author;
            const withNoteDetails = (comment: PullRequestThreadComment) => ({
              ...comment,
              ...edited(comment.id),
              author: withBotFlag(comment.author),
              url: noteUrl(comment.id),
              reactions: awards.reactionsByNoteId.get(comment.id) ?? [],
            });
            return {
              reactions: awards.reactions,
              ...(sameHead && notes.truncated && awards.approvers.size > 0
                ? { currentApprovers: [...awards.approvers.values()] }
                : {}),
              comments: notes.comments.map((comment) => ({
                ...comment,
                ...(comment.reviewState === "APPROVED"
                  ? {
                      approvalConfirmed:
                        comment.author !== null &&
                        latestByApprover.get(comment.author.login.toLowerCase()) === comment.id,
                    }
                  : {}),
                ...(findingIds.has(comment.id) ? { kind: "review-comment" as const } : {}),
                ...edited(comment.id),
                author: withBotFlag(comment.author),
                url: noteUrl(comment.id),
                reactions: awards.reactionsByNoteId.get(comment.id) ?? [],
              })),
              commentCount: notes.comments.length,
              commentsTruncated: notes.truncated || discussions.truncated,
              reviewThreads: discussions.threads.flatMap((thread) =>
                thread.path === null
                  ? []
                  : [
                      {
                        ...thread,
                        isOutdated: isOutdated(
                          discussions.diffRefsByThreadId.get(thread.id),
                          detail?.diffRefs,
                        ),
                        comments: thread.comments.map(withNoteDetails),
                      },
                    ],
              ),
              overviewThreads: discussions.threads.flatMap((thread) =>
                thread.path === null
                  ? [{ ...thread, comments: thread.comments.map(withNoteDetails) }]
                  : [],
              ),
              commits,
            };
          },
        ),
      ),

    // Straight from the host, never the shared read: this is what a write is refused or let
    // through on, and access granted or withdrawn within the minute must count.
    getViewerPermissions: (input) =>
      cli.getMergeRequestDetail({ ...input, downstreamChecks: false }).pipe(
        Effect.mapError(fail("getViewerPermissions")),
        Effect.map((detail) => ({ ...gitLabViewerPermissions(detail), headSha: detail.headSha })),
      ),

    forgetChangeRequestReads,

    getDiff: (input) => cli.getMergeRequestDiff(input).pipe(Effect.mapError(fail("getDiff"))),

    getDiffFileContents: (input) =>
      cli.getMergeRequestDiffFileContents(input).pipe(Effect.mapError(fail("getDiffFileContents"))),

    getFileRevisions: (input) =>
      cli.getFileRevisions(input).pipe(
        Effect.mapError(fail("getFileRevisions")),
        Effect.map((revisions) => ({ revisions })),
      ),

    // MR reviewers are users; groups belong to approval rules.
    listReviewerCandidates: (input) =>
      cli
        .listReviewerCandidates({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          query: input.query,
        })
        .pipe(Effect.mapError(fail("listReviewerCandidates"))),

    listLabelCandidates: (input) =>
      cli
        .listLabelCandidates({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
        })
        .pipe(Effect.mapError(fail("listLabelCandidates"))),

    setLabels: writing((input) =>
      cli
        .setLabels({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          labels: input.labels,
          applied: input.applied,
        })
        .pipe(Effect.mapError(fail("setLabels"))),
    ),

    listRepositoryLabels: (input) =>
      cli
        .listProjectLabels({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          search: input.query,
        })
        .pipe(Effect.mapError(fail("listRepositoryLabels"))),

    searchRepositoryAuthors: (input) =>
      cli
        .listProjectUsers({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          search: input.query,
        })
        .pipe(Effect.mapError(fail("searchRepositoryAuthors"))),

    searchRepositoryReferences: (input) =>
      cli
        .searchProjectReferences({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          search: input.query,
          sigil: input.sigil,
        })
        .pipe(Effect.mapError(fail("searchRepositoryReferences"))),

    setReviewerRequest: writing((input) =>
      cli
        .setReviewerRequest({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          reviewers: input.reviewers,
          requested: input.requested,
        })
        .pipe(Effect.mapError(fail("setReviewerRequest"))),
    ),

    runAction: writing((input) =>
      Effect.gen(function* () {
        const mergeTrainsEnabled =
          input.action === "merge"
            ? yield* Cache.invalidate(projectMergeCapabilities, projectMergeKey(input)).pipe(
                Effect.andThen(projectMerge(input)),
                Effect.map((caps) => caps.mergeTrainsEnabled === true),
              )
            : false;
        const summary = yield* cli.runMergeRequestAction({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          action: input.action,
          ...(mergeTrainsEnabled ? { mergeTrainsEnabled: true } : {}),
          ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
          ...(input.removeAgentCreditsOnMerge === true ? { removeAgentCreditsOnMerge: true } : {}),
          ...(input.expectedHeadSha === undefined
            ? {}
            : { expectedHeadSha: input.expectedHeadSha }),
        });
        if (summary !== undefined || !mergeTrainsEnabled) return summary;
        const mr = yield* cli.getMergeRequestDetail({ ...input, maintainerEdits: false }).pipe(
          Effect.flatMap((detail) =>
            withMergeTrain(input, detail, true).pipe(Effect.orElseSucceed(() => detail)),
          ),
          Effect.orElseSucceed(() => undefined),
        );
        if (mr === undefined) return;
        const {
          additions: _additions,
          deletions: _deletions,
          changedFiles: _changedFiles,
          ...rest
        } = mr;
        return rest;
      }).pipe(Effect.mapError(fail("runAction"))),
    ),

    updateChangeRequest: writing((input) =>
      cli
        .updateMergeRequest({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { description: input.body }),
          ...(input.maintainerCanModify === undefined
            ? {}
            : { allowCollaboration: input.maintainerCanModify }),
        })
        .pipe(Effect.mapError(fail("updateChangeRequest"))),
    ),

    comment: writing((input) =>
      cli.commentOnMergeRequest(input).pipe(Effect.mapError(fail("comment"))),
    ),

    updateComment: writing((input) =>
      cli
        .updateNote({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          noteId: input.commentId,
          body: input.body,
        })
        .pipe(Effect.mapError(fail("updateComment"))),
    ),

    submitReview: writing((input) =>
      cli.submitReview(input).pipe(Effect.mapError(fail("submitReview"))),
    ),

    replyToThread: writing((input) =>
      cli
        .replyToDiscussion({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          discussionId: input.threadId,
          body: input.body,
        })
        .pipe(Effect.mapError(fail("replyToThread"))),
    ),

    setReaction: writing((input) =>
      cli
        .setReaction({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          ...(input.subjectId === undefined ? {} : { noteId: input.subjectId }),
          content: input.content,
          reacted: input.reacted,
        })
        .pipe(Effect.mapError(fail("setReaction"))),
    ),

    setThreadResolution: writing((input) =>
      cli
        .setDiscussionResolution({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          discussionId: input.threadId,
          resolved: input.resolved,
        })
        .pipe(Effect.mapError(fail("setThreadResolution"))),
    ),
  };

  return provider;
});

function listPage(
  input: { readonly involvement: PullRequestInvolvement; readonly viewer: string },
  { listStates: carried, ...batch }: GitLabPullRequestCli.GitLabMergeRequestListBatch,
  states: ReadonlyMap<number, GitLabMergeRequestListState>,
): ProviderChangeRequestPage {
  // GitLab's reviewer filter also answers with merge requests the viewer has reviewed.
  const items =
    input.involvement === "reviewing"
      ? batch.items.filter(
          (item) =>
            !states
              .get(item.number)
              ?.reviewedLogins?.some((login) => sameLogin(login, input.viewer)),
        )
      : batch.items;
  return {
    ...batch,
    items: items.map((item) => withListState(item, states)),
    // A GraphQL slice without a cursor cannot go on: its row count is no REST offset.
    thinned:
      items.length < batch.items.length &&
      (carried === undefined || batch.resumeAfter !== undefined),
    continues: true,
  };
}

function sameLogin(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function withListState<
  Item extends { readonly number: number; readonly reviewRequestLogins: ReadonlyArray<string> },
>(
  item: Item,
  states: ReadonlyMap<number, GitLabMergeRequestListState>,
): Item & Partial<Omit<GitLabMergeRequestListState, "reviewedLogins">> {
  const found = states.get(item.number);
  if (found === undefined) return item;
  const { reviewedLogins = [], ...state } = found;
  return {
    ...item,
    ...state,
    reviewRequestLogins: item.reviewRequestLogins.filter(
      (login) => !reviewedLogins.some((reviewed) => sameLogin(login, reviewed)),
    ),
  };
}
