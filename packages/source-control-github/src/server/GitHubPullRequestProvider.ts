import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestCheck,
  PullRequestReaction,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Effect from "effect/Effect";

import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import {
  PullRequestProviderError,
  type PullRequestProviderFailure,
  type ProviderChangeRequestActivity,
  type ProviderChangeRequestDetail,
  type PullRequestProviderApi,
  type ProviderRepositoryRef,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { reviewBody, toMergeability, workflowRunIdOf } from "./gitHubPullRequestJson.ts";
import * as Arr from "effect/Array";
import type {
  GitHubPullRequestChecksRead,
  GitHubPullRequestListItem,
  GitHubSupplementalWorkflowRun,
  GitHubViewerAccess,
  GitHubWorkflowRunApproval,
} from "./gitHubPullRequestJson.ts";
import { definition } from "../shared/definition.ts";

/**
 * `review-requested:<viewer>` search rows include the viewer's team requests, which name no login,
 * so record the viewer as requested. Search rows only: the listing fallback cannot tell whether the
 * viewer belongs to a requested team.
 */
function withViewerRequested<T extends { readonly reviewRequestLogins: ReadonlyArray<string> }>(
  item: T,
  input: { readonly involvement: string; readonly viewer: string },
): T {
  const viewer = input.viewer.toLowerCase();
  return input.involvement === "reviewing" &&
    !item.reviewRequestLogins.some((login) => login.toLowerCase() === viewer)
    ? { ...item, reviewRequestLogins: [...item.reviewRequestLogins, input.viewer] }
    : item;
}

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase"],
  deleteBranch: true,
  updateMethods: ["merge", "rebase"],
  search: true,
  reactions: true,
  mentions: true,
  referenceSigils: ["#"],
  viewedFiles: "host",
  review: {
    inlineComment: true,
    rangeComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true, searchCandidates: true },
  edit: { changeRequest: true, comment: true, maintainerEdits: true },
  artifacts: true,
  stacks: true,
  stackActions: true,
  stackAutoMerge: true,
  labels: true,
  // Statuses and check runs land on the head commit itself and are read whole, so an empty list
  // after a push is CI that never started rather than a read that saw nothing.
  checksAlwaysReport: true,
  withheldFileDiff: true,
};

const GITHUB_DOT_COM_CREDENTIAL_MISSING =
  "No GitHub credential on the server. Set GH_TOKEN, or install the GitHub CLI (https://cli.github.com/) and run `gh auth login`.";

/**
 * Asking somebody else for a review needs write access, which is the one thing here an author
 * cannot do on their own pull request: GitHub shows an outside contributor the reviewer control
 * and refuses the request behind it.
 */
export function gitHubViewerPermissions(access: GitHubViewerAccess): PullRequestViewerPermissions {
  return {
    ...(access.canWrite ? { stackRebase: true } : {}),
    actions: [
      ...(access.canDeleteBranch === true ? (["delete-branch"] as const) : []),
      // Keep disabling available if the repository has since turned auto-merge off.
      ...(access.canWrite
        ? ([
            "merge",
            ...(access.autoMergeAllowed && access.canMergeNow !== true
              ? (["enable-auto-merge"] as const)
              : []),
            "disable-auto-merge",
            "revert",
            "approve-workflows",
          ] as const)
        : []),
      ...(access.canUpdate ? (["ready", "draft", "close", "reopen"] as const) : []),
      ...(access.canUpdateBranch === true ? (["update-branch"] as const) : []),
    ],
    comment: true,
    resolve: access.canWrite || access.didAuthor,
    // Authors may comment on their own PRs, but GitHub rejects their approvals and change requests.
    verdicts: access.didAuthor ? (["comment"] as const) : CAPABILITIES.review.verdicts,
    ...(access.approvalAdvisory && !access.didAuthor ? { approvalAdvisory: true } : {}),
    requestReviewers: access.canWrite,
    ...(access.canUpdateBranch === true
      ? { updateMethods: access.mergeOnlyUpdate ? ["merge"] : CAPABILITIES.updateMethods }
      : {}),
    labels: access.canTriage,
  };
}

function gitHubProviderFailure(
  error: GitHubPullRequestApi.GitHubPullRequestApiError,
): PullRequestProviderFailure {
  switch (error._tag) {
    case "GitHubCliMissingError":
      return { reason: "missing-tool" };
    case "GitHubNotSignedInError":
    case "GitHubHostDisabledError":
    case "SettingsSecretUnresolvedError":
    case "GitHubApiAuthenticationError":
      return { reason: "unauthenticated" };
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return {
        rateLimitResource: error.resource,
        reason: "rate-limited",
        ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
      };
    case "GitHubApiResponseError":
      return {
        reason: GitHubRequestPolicy.isForbiddenResponse(error) ? "forbidden" : "failed",
      };
    case "GitHubApiNotFoundError":
      return { reason: "not-found", accessHint: error.accessHint };
    default:
      return { reason: "failed" };
  }
}

function withAvatar(
  actor: PullRequestActor | null,
  avatarsByLogin: ReadonlyMap<string, string>,
  host: string,
  botLogins?: ReadonlySet<string>,
): PullRequestActor | null {
  if (actor === null) return actor;
  if (botLogins?.has(actor.login)) actor = { ...actor, isBot: true };
  if (actor.avatarUrl !== null) return actor;
  const avatarUrl = avatarsByLogin.get(actor.login) ?? loginAvatarUrl(actor.login, host);
  return avatarUrl === null ? actor : { ...actor, avatarUrl };
}

function withWorkflowApprovals(
  checks: ReadonlyArray<PullRequestCheck>,
  runs: ReadonlyArray<GitHubWorkflowRunApproval>,
  unavailable: boolean,
): ReadonlyArray<PullRequestCheck> {
  const representedRunIds = new Set<number>();
  for (const check of checks) {
    if (check.status !== "action-required" || check.url === null) continue;
    const id = workflowRunIdOf(check.url);
    if (id !== null) representedRunIds.add(Number(id));
  }
  const approvalChecks = runs
    .filter((run) => !representedRunIds.has(run.id))
    .map((run): PullRequestCheck => ({
      name: run.name,
      status: "action-required",
      description: "A maintainer must approve this workflow before it can run.",
      url: run.url,
    }));
  return [
    ...checks,
    ...approvalChecks,
    ...(unavailable
      ? [
          {
            name: "Workflow approval status",
            status: "action-required" as const,
            description: "GitHub could not determine whether workflows are awaiting approval.",
            url: null,
            placeholder: true,
          },
        ]
      : []),
  ];
}

const listsActionsJob = (checks: ReadonlyArray<PullRequestCheck>) =>
  checks.some((check) => workflowRunIdOf(check.url) !== null);

// GitHub adds a run's check runs only as its jobs start, so a queued run can have none yet. A
// dispatched run can stay out of the rollup for good; its outcome stands in only while the rollup
// shows no Actions job, since a job there may be a later run that replaced it.
function withSupplementalWorkflowRuns(
  checks: ReadonlyArray<PullRequestCheck>,
  runs: ReadonlyArray<GitHubSupplementalWorkflowRun>,
): ReadonlyArray<PullRequestCheck> {
  const unfinished = (status: PullRequestCheck["status"]) =>
    status === "pending" || status === "action-required";
  const runningRunIds = new Set<number>();
  for (const check of checks) {
    if (!unfinished(check.status)) continue;
    const id = workflowRunIdOf(check.url);
    if (id !== null) runningRunIds.add(Number(id));
  }
  let outcomes: ReadonlyArray<GitHubSupplementalWorkflowRun> = [];
  if (runs.some((run) => !unfinished(run.status)) && !listsActionsJob(checks)) {
    // Dispatch inputs can run one commit in different scopes, so each finished run keeps its
    // outcome. They wait for the workflow's unfinished runs, whose settling wakes a watch.
    const running = new Set(runs.filter((run) => unfinished(run.status)).map((run) => run.name));
    outcomes = runs.filter((run) => !unfinished(run.status) && !running.has(run.name));
  }
  return [
    ...checks,
    ...runs
      .filter((run) => unfinished(run.status) && !runningRunIds.has(run.id))
      .map((run): PullRequestCheck => ({
        name: run.name,
        status: run.status,
        description:
          run.status === "action-required"
            ? "This job is waiting for its environment's reviewers."
            : "This workflow run has not finished.",
        url: run.url,
      })),
    ...outcomes.map((run): PullRequestCheck => ({
      name: run.name,
      status: run.status,
      // Runs of one workflow share its name, so a watch tells a new failure by its run.
      ...((run.status === "failure" || run.status === "cancelled") && {
        attemptId: String(run.id),
      }),
      description: null,
      url: run.url,
    })),
  ];
}

/** App logins have no profile page; guessed avatar URLs 404. */
function loginAvatarUrl(login: string, host: string): string | null {
  return /^[a-z0-9][a-z0-9-]{0,38}$/iu.test(login) ? `https://${host}/${login}.png?size=80` : null;
}

// Whether search covers a repository changes only when the repository is renamed or moved.
const SEARCH_COVERAGE_TTL = Duration.hours(1);
const SEARCH_COVERAGE_CAPACITY = 4096;
const SEARCH_COVERAGE_CONCURRENCY = 4;

/**
 * Whether GitHub search covers a repository. `cwd` only says where to ask, so equality ignores
 * it and `lookup`, and every checkout of a repository shares one answer.
 */
class SearchCoverage {
  readonly key: string;
  readonly lookup: Effect.Effect<boolean, GitHubPullRequestApi.GitHubPullRequestApiError>;

  constructor(
    host: string,
    repository: string,
    lookup: Effect.Effect<boolean, GitHubPullRequestApi.GitHubPullRequestApiError>,
  ) {
    this.key = `${host.toLowerCase()}\n${repository.trim().toLowerCase()}`;
    this.lookup = lookup;
  }

  [Equal.symbol](that: unknown): boolean {
    return that instanceof SearchCoverage && that.key === this.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

export const make = Effect.gen(function* () {
  const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
  const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;

  // A cold list can start GitHub's calculation. Recheck just unresolved IDs once,
  // without fetching reviews, checks and diff stats or forking a fiber per row.
  const resolveMergeability = Effect.fn("GitHubPullRequestProvider.resolveMergeability")(function* <
    Item extends GitHubPullRequestListItem,
  >(input: { readonly cwd: string; readonly host: string }, items: ReadonlyArray<Item>) {
    const pending = (item: Item) => item.state === "open" && item.mergeability === "unknown";
    const ids = new Set<string>();
    for (const item of items) {
      if (pending(item) && item.nodeId) ids.add(item.nodeId);
    }
    if (ids.size === 0) return items;
    yield* Effect.sleep("350 millis");
    const batches = yield* Effect.forEach(
      Arr.chunksOf([...ids], 100),
      (batch) =>
        cli.listMergeability({ cwd: input.cwd, host: input.host, ids: batch }).pipe(
          Effect.timeout("2 seconds"),
          Effect.orElseSucceed(() => []),
        ),
      { concurrency: "unbounded" },
    );
    const byId = new Map(batches.flat().map((pr) => [pr.id, pr]));
    return items.map((item) => {
      const pr = pending(item) && item.nodeId && byId.get(item.nodeId);
      return pr &&
        pr.state === "OPEN" &&
        pr.headRefName === item.headBranch &&
        pr.baseRefName === item.baseBranch &&
        pr.updatedAt === item.updatedAt
        ? { ...item, mergeability: toMergeability(pr.mergeable) }
        : item;
    });
  });

  // GitHub does not index every repository for search: a renamed one answers for its old name
  // with silence rather than with an error. Where search has any pull request for a repository it
  // covers it, so its silence on a page is a real empty answer; any other the caller reads on its
  // own. A failed check is not kept.
  const searchCoverage = yield* Cache.makeWith((request: SearchCoverage) => request.lookup, {
    capacity: SEARCH_COVERAGE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? SEARCH_COVERAGE_TTL : Duration.zero),
  });
  const coverageOf = (
    input: { readonly cwd: string; readonly host: string; readonly viewer: string },
    repository: string,
  ) =>
    new SearchCoverage(
      input.host,
      repository,
      Effect.suspend(() =>
        cli.searchPullRequests({
          cwd: input.cwd,
          host: input.host,
          repositories: [repository],
          state: "all",
          involvement: "all",
          viewer: input.viewer,
          limit: 1,
          brief: true,
        }),
      ).pipe(Effect.map((batch) => batch.items.length > 0)),
    );
  const unresolvedBySearch = Effect.fn("GitHubPullRequestProvider.unresolvedBySearch")(function* (
    input: Parameters<NonNullable<PullRequestProviderApi["listChangeRequestsAcross"]>>[0],
    batch: GitHubPullRequestApi.GitHubPullRequestSearchBatch,
  ) {
    // A repository a page has rows for is covered without asking.
    yield* Effect.forEach(
      batch.items,
      (item) => Cache.set(searchCoverage, coverageOf(input, item.repository), true),
      { discard: true },
    );
    const answered = new Set(batch.items.map((item) => item.repository.trim().toLowerCase()));
    const silent = input.repositories.filter(
      (repository) => !answered.has(repository.trim().toLowerCase()),
    );
    // A truncated first slice can be silent about a covered repository whose rows are just
    // older than the cut, so it vouches for none. Past the first slice silence from a covered
    // repository means its rows are older rather than absent.
    if (input.cursor === undefined && batch.truncated) return silent;
    // Only the plain first page has another way to read a repository. With a text or a cursor its
    // own read is this same search again, so an answer without rows is already the final one.
    if (input.cursor !== undefined || (input.query?.trim().length ?? 0) > 0) return [];
    return yield* Effect.filter(
      silent,
      (repository) =>
        Cache.get(searchCoverage, coverageOf(input, repository)).pipe(
          Effect.map((covered) => !covered),
          Effect.orElseSucceed(() => true),
        ),
      { concurrency: SEARCH_COVERAGE_CONCURRENCY },
    );
  });

  const fail = (operation: string) => (error: GitHubPullRequestApi.GitHubPullRequestApiError) =>
    new PullRequestProviderError({
      provider: SourceControlProviderKind.make("github"),
      operation,
      ...gitHubProviderFailure(error),
      detail:
        error._tag === "GitHubCliMissingError" && GitHubCredentials.isGitHubDotCom(error.host)
          ? GITHUB_DOT_COM_CREDENTIAL_MISSING
          : error.message,
      cause: error,
    });

  type NumberedRef = ProviderRepositoryRef & { readonly number: number };
  const isRateLimited = (error: GitHubPullRequestApi.GitHubPullRequestApiError) =>
    error._tag === "GitHubApiRateLimitError" || error._tag === "SourceControlRateLimitPausedError";

  const readApprovals = (
    input: NumberedRef,
    pullRequest: GitHubPullRequestChecksRead,
  ): Effect.Effect<
    { readonly runs: ReadonlyArray<GitHubWorkflowRunApproval>; readonly unavailable: boolean },
    GitHubPullRequestApi.GitHubPullRequestApiError
  > => {
    if (pullRequest.state !== "open" || pullRequest.workflowRuns?.awaitingApproval === false) {
      return Effect.succeed({ runs: [], unavailable: false });
    }
    if (pullRequest.headSha == null || pullRequest.headRepositoryOwner == null) {
      return Effect.succeed({ runs: [], unavailable: true });
    }
    return cli
      .listWorkflowRunsRequiringApproval({
        ...input,
        headSha: pullRequest.headSha,
        headBranch: pullRequest.headBranch,
        headRepositoryOwner: pullRequest.headRepositoryOwner,
        isCrossRepository: pullRequest.isCrossRepository === true,
      })
      .pipe(
        Effect.map((runs) => ({ runs, unavailable: false })),
        Effect.catchIf(
          (error) => !isRateLimited(error),
          () => Effect.succeed({ runs: [], unavailable: true }),
        ),
      );
  };

  const readSupplementalRuns = (input: NumberedRef, pullRequest: GitHubPullRequestChecksRead) => {
    if (pullRequest.state !== "open" || pullRequest.headSha == null) return Effect.succeed([]);
    const known = pullRequest.workflowRuns;
    // The suites do not say which finished run was dispatched, or on which ref. A rollup without
    // an Actions job beside a finished run is the one case where the listing is worth a request.
    const outcomes =
      known === undefined || (known.finished && !listsActionsJob(pullRequest.checks));
    return cli
      .listSupplementalWorkflowRuns({
        ...input,
        headSha: pullRequest.headSha,
        // A fork's branch has no runs here; a branch of this repository can share its name.
        headBranch:
          outcomes && pullRequest.isCrossRepository !== true ? pullRequest.headBranch : null,
        runs: known?.supplemental,
      })
      .pipe(
        Effect.catchIf(
          (error) => !isRateLimited(error),
          () => Effect.succeed([]),
        ),
      );
  };

  const withWorkflowRuns = Effect.fn("GitHubPullRequestProvider.withWorkflowRuns")(function* <
    A extends GitHubPullRequestChecksRead,
  >(input: NumberedRef, pullRequest: A) {
    const [approvals, supplementalRuns] = yield* Effect.zip(
      readApprovals(input, pullRequest),
      readSupplementalRuns(input, pullRequest),
      { concurrent: true },
    );
    return {
      ...pullRequest,
      checks: withWorkflowApprovals(
        withSupplementalWorkflowRuns(pullRequest.checks, supplementalRuns),
        approvals.runs,
        approvals.unavailable,
      ),
      ...(approvals.unavailable ? {} : { workflowApprovalsRequired: approvals.runs.length }),
    };
  });

  const readDetail = Effect.fn("GitHubPullRequestProvider.readDetail")(function* (
    input: NumberedRef,
  ) {
    const pullRequest = yield* cli.getPullRequestDetail(input);
    return {
      ...(yield* withWorkflowRuns(input, pullRequest)),
      author: withAvatar(pullRequest.author, new Map(), input.host),
    };
  });

  const readChecks = Effect.fn("GitHubPullRequestProvider.readChecks")(function* (
    input: NumberedRef,
  ) {
    const read = yield* cli.getPullRequestChecks(input);
    return read === null ? yield* readDetail(input) : yield* withWorkflowRuns(input, read);
  });

  const asRepository = (input: {
    readonly host: string;
    readonly repository?: string | undefined;
  }) => ({ host: input.host, repository: input.repository?.trim() || null });

  const provider = {
    kind: SourceControlProviderKind.make("github"),
    capabilities: CAPABILITIES,
    // What works differs per host, so the error's own detail says it.
    unavailableRequirement: {},
    readsPublicHostWithoutCheckout: true,
    batchesReads: true,
    mergeMessageRewrite: removeAgentCredits,
    readersMayComment: true,
    // Repositories read with one credential share a viewer and batched reads.
    credentialScope: ({ host, repository }) => policy.credentialScope(host, repository),
    getRoutingIdentity: (input) =>
      policy
        .withRepositoryAccount(asRepository(input), cli.getRoutingIdentity(input))
        .pipe(Effect.mapError(fail("routeIdentity"))),
    withVerifiedCredential: (input, use) =>
      policy
        .withRepositoryAccount(
          asRepository(input),
          cli.withVerifiedCredential(input, (identity) => use(identity).pipe(Effect.result)),
        )
        .pipe(Effect.mapError(fail("routeIdentity")), Effect.flatMap(Effect.fromResult)),

    getViewer: (input) =>
      policy
        .withRepositoryAccount(
          asRepository({ host: input.host ?? "github.com", repository: input.repository }),
          cli.getViewerLogin({ cwd: input.cwd, host: input.host ?? "github.com" }),
        )
        .pipe(Effect.mapError(fail("getViewer"))),

    listChangeRequests: (input) =>
      cli
        .listPullRequests({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          state: input.state,
          involvement: input.involvement,
          viewer: input.viewer,
          limit: input.limit,
          query: input.query,
          cursor: input.cursor,
          filters: input.filters,
          searchCovers: Cache.get(searchCoverage, coverageOf(input, input.repository)),
        })
        .pipe(
          Effect.mapError(fail("listChangeRequests")),
          Effect.flatMap((page) =>
            (input.brief === true
              ? Effect.succeed(page.items)
              : resolveMergeability(input, page.items)
            ).pipe(
              Effect.map((items) => ({
                ...page,
                items: items.map((item) => ({
                  ...(page.continues ? withViewerRequested(item, input) : item),
                  author: withAvatar(item.author, new Map<string, string>(), input.host),
                })),
              })),
            ),
          ),
        ),

    listChangeRequestsAcross: (input) =>
      cli
        .searchPullRequests({
          cwd: input.cwd,
          host: input.host,
          repositories: input.repositories,
          state: input.state,
          involvement: input.involvement,
          viewer: input.viewer,
          limit: input.limit,
          query: input.query,
          cursor: input.cursor,
          filters: input.filters,
          brief: input.brief,
        })
        .pipe(
          Effect.mapError(fail("listChangeRequestsAcross")),
          Effect.flatMap((batch) =>
            Effect.all(
              [
                unresolvedBySearch(input, batch),
                input.brief === true
                  ? Effect.succeed(batch.items)
                  : resolveMergeability(input, batch.items),
              ],
              { concurrency: 2 },
            ).pipe(
              Effect.map(([unresolved, items]) => ({
                truncated: batch.truncated,
                items: items.map((item) => ({
                  ...withViewerRequested(item, input),
                  author: withAvatar(item.author, new Map<string, string>(), input.host),
                })),
                unresolved,
              })),
            ),
          ),
        ),

    forgetListedChangeRequests: cli.forgetPullRequestLists,

    listChangeRequestStats: (input) =>
      cli
        .listPullRequestStats({
          cwd: input.cwd,
          host: input.host,
          changeRequests: input.changeRequests,
        })
        .pipe(Effect.mapError(fail("listChangeRequestStats"))),

    getChangeRequestSummary: (input) =>
      cli.getPullRequestSummary(input).pipe(
        Effect.map((summary) => ({
          ...summary,
          ...(summary.author === undefined
            ? {}
            : { author: withAvatar(summary.author, new Map(), input.host) }),
        })),
        Effect.mapError(fail("getChangeRequestSummary")),
      ),

    getChangeRequestStack: (input) =>
      cli.getPullRequestStack(input).pipe(Effect.mapError(fail("getChangeRequestStack"))),

    linkChangeRequestStack: (input) =>
      cli.linkPullRequestStack(input).pipe(Effect.mapError(fail("linkChangeRequestStack"))),

    getChangeRequestWatchFingerprint: (input) =>
      cli
        .getPullRequestWatchFingerprint(input)
        .pipe(Effect.mapError(fail("getChangeRequestWatchFingerprint"))),

    changeRequestEvents: (input) => cli.pullRequestEvents(input),

    getChangeRequestPreview: (input) =>
      cli.getPullRequestPreview(input).pipe(Effect.mapError(fail("getChangeRequestPreview"))),

    getChangeRequestChecks: (input) =>
      cli.revalidateChecks(input, readChecks(input)).pipe(
        Effect.map(({ state, checks, workflowApprovalsRequired }) => ({
          state,
          checks,
          ...(workflowApprovalsRequired === undefined ? {} : { workflowApprovalsRequired }),
        })),
        Effect.mapError(fail("getChangeRequestChecks")),
      ),

    getChangeRequest: (input) =>
      readDetail(input).pipe(
        Effect.map((pullRequest): ProviderChangeRequestDetail => ({
          ...pullRequest,
          author: withAvatar(pullRequest.author, new Map<string, string>(), input.host),
          reviewers: [
            ...pullRequest.reviewRequestLogins.map((login) => ({
              login,
              name: null,
              avatarUrl: null,
            })),
            ...pullRequest.reviewRequestTeams,
          ],
          mergeCapabilities: pullRequest.viewerAccess.mergeCapabilities,
          viewerPermissions: {
            ...gitHubViewerPermissions({
              ...pullRequest.viewerAccess,
              canUpdateBranch: pullRequest.comparison?.viewerCanUpdate === true,
            }),
            maintainerEdits: pullRequest.canEditMaintainerEdits,
          },
          baseComparison:
            pullRequest.comparison === null || pullRequest.comparison.behindBy === null
              ? "unknown"
              : pullRequest.comparison.behindBy > 0
                ? "behind"
                : "up-to-date",
          ...(pullRequest.comparison?.behindBy == null
            ? {}
            : { behindBy: pullRequest.comparison.behindBy }),
        })),
        Effect.mapError(fail("getChangeRequest")),
      ),

    getChangeRequestArtifacts: (input) =>
      cli.getPullRequestArtifacts(input).pipe(Effect.mapError(fail("getChangeRequestArtifacts"))),
    getChangeRequestActivity: (input, mode) => {
      if (mode !== undefined) {
        return cli
          .getPullRequestConversation(input, mode === "conversation" ? undefined : mode)
          .pipe(Effect.mapError(fail("getChangeRequestActivity")));
      }
      const threadRead = cli.listReviewThreadComments(input).pipe(
        Effect.catchIf(
          (error) =>
            error._tag !== "GitHubApiRateLimitError" &&
            error._tag !== "SourceControlRateLimitPausedError",
          () =>
            Effect.succeed({
              comments: [],
              dismissalsByReviewId: new Map<string, string>(),
              reactions: [],
              reactionsById: new Map<string, ReadonlyArray<PullRequestReaction>>(),
              editedAtById: new Map<string, string>(),
              reviewThreads: [],
              commentCount: 0,
              truncated: true,
              reviewThreadsTruncated: true,
              reviewers: [],
              avatarsByLogin: new Map<string, string>(),
              botLogins: new Set<string>(),
              viewer: { canUpdate: true, didAuthor: false },
            }),
        ),
      );
      return Effect.all([cli.getPullRequestActivity(input), threadRead], {
        concurrency: 2,
      }).pipe(
        Effect.mapError(fail("getChangeRequestActivity")),
        Effect.map(([pullRequest, reviewThreads]): ProviderChangeRequestActivity => {
          return {
            author: withAvatar(
              pullRequest.author,
              reviewThreads.avatarsByLogin,
              input.host,
              reviewThreads.botLogins,
            ),
            reviewers: reviewThreads.reviewers,
            reactions: reviewThreads.reactions,
            commits: pullRequest.commits.map((commit) => ({
              ...commit,
              authors: commit.authors?.map(
                (author) =>
                  withAvatar(
                    author,
                    reviewThreads.avatarsByLogin,
                    input.host,
                    reviewThreads.botLogins,
                  ) ?? author,
              ),
            })),
            comments: [...pullRequest.comments, ...reviewThreads.comments]
              .map((comment) => ({
                ...comment,
                body: reviewBody(comment, reviewThreads.dismissalsByReviewId),
                author: withAvatar(
                  comment.author,
                  reviewThreads.avatarsByLogin,
                  input.host,
                  reviewThreads.botLogins,
                ),
                reactions: reviewThreads.reactionsById.get(comment.id) ?? comment.reactions ?? [],
                editedAt: reviewThreads.editedAtById.get(comment.id) ?? comment.editedAt ?? null,
              }))
              .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
            commentCount: pullRequest.comments.length + reviewThreads.commentCount,
            commentsTruncated: pullRequest.truncated || reviewThreads.truncated,
            reviewThreadsTruncated: reviewThreads.reviewThreadsTruncated,
            reviewThreads: reviewThreads.reviewThreads.map((thread) => ({
              ...thread,
              comments: thread.comments.map((comment) => ({
                ...comment,
                reactions: reviewThreads.reactionsById.get(comment.id) ?? comment.reactions,
                author: withAvatar(
                  comment.author,
                  reviewThreads.avatarsByLogin,
                  input.host,
                  reviewThreads.botLogins,
                ),
              })),
            })),
          };
        }),
      );
    },

    getReviewThreadComments: (input, mode) =>
      cli
        .getReviewThreadComments(input, mode)
        .pipe(Effect.mapError(fail("getReviewThreadComments"))),

    admitsRead: ({ host, repository }) => policy.admitsRead(host, repository),

    getViewerPermissions: (input) => {
      const lightAccess = cli.getViewerAccess({ ...input, allowReserve: true }).pipe(
        Effect.map((access) => ({
          ...gitHubViewerPermissions(access),
          headSha: access.headSha,
          ...(input.threadId === undefined ? {} : { threadVerified: true }),
        })),
      );
      if (input.includeUpdateBranch === false) {
        return lightAccess.pipe(Effect.mapError(fail("getViewerPermissions")));
      }
      return cli.getPullRequestDetail(input).pipe(
        Effect.provideService(SourceControlRateLimit.Interactive, true),
        Effect.map((pullRequest) => ({
          ...gitHubViewerPermissions({
            ...pullRequest.viewerAccess,
            canUpdateBranch:
              pullRequest.state === "open" && pullRequest.comparison?.viewerCanUpdate === true,
          }),
          headSha: pullRequest.headSha,
        })),
        Effect.catchIf(
          (error) =>
            error._tag !== "GitHubApiRateLimitError" &&
            error._tag !== "SourceControlRateLimitPausedError",
          () => lightAccess,
        ),
        Effect.mapError(fail("getViewerPermissions")),
      );
    },

    getDiff: (input) => cli.getPullRequestDiff(input).pipe(Effect.mapError(fail("getDiff"))),

    getDiffFileContents: (input) =>
      cli.getPullRequestDiffFileContents(input).pipe(Effect.mapError(fail("getDiffFileContents"))),

    getFilesViewed: (input) =>
      cli.getPullRequestFilesViewed(input).pipe(Effect.mapError(fail("getFilesViewed"))),

    getFileStats: (input) =>
      cli.getPullRequestFileStats(input).pipe(Effect.mapError(fail("getFileStats"))),
    setFilesViewed: (input) =>
      cli.setPullRequestFilesViewed(input).pipe(Effect.mapError(fail("setFilesViewed"))),

    listReviewerCandidates: (input) =>
      cli.listReviewerCandidates(input).pipe(Effect.mapError(fail("listReviewerCandidates"))),

    setReviewerRequest: (input) =>
      cli
        .setReviewerRequest({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          reviewers: input.reviewers,
          requested: input.requested,
        })
        .pipe(Effect.mapError(fail("setReviewerRequest"))),

    listLabelCandidates: (input) =>
      cli.listLabelCandidates(input).pipe(Effect.mapError(fail("listLabelCandidates"))),

    listRepositoryLabels: (input) =>
      cli.listRepositoryLabels(input).pipe(Effect.mapError(fail("listRepositoryLabels"))),

    searchRepositoryAuthors: (input) =>
      cli.searchRepositoryAuthors(input).pipe(Effect.mapError(fail("searchRepositoryAuthors"))),

    searchRepositoryReferences: (input) =>
      cli
        .searchRepositoryReferences(input)
        .pipe(Effect.mapError(fail("searchRepositoryReferences"))),

    setLabels: (input) =>
      cli
        .setLabels({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          labels: input.labels,
          applied: input.applied,
        })
        .pipe(Effect.mapError(fail("setLabels"))),

    runAction: (input) =>
      cli
        .runPullRequestAction({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          action: input.action,
          ...(input.removeAgentCreditsOnMerge === true ? { removeAgentCreditsOnMerge: true } : {}),
          ...(input.stackNumber === undefined ? {} : { stackNumber: input.stackNumber }),
          ...(input.expectedStackHeads === undefined
            ? {}
            : { expectedStackHeads: input.expectedStackHeads }),
          ...(input.expectedHeadSha === undefined
            ? {}
            : { expectedHeadSha: input.expectedHeadSha }),
          ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
          ...(input.updateMethod === undefined ? {} : { updateMethod: input.updateMethod }),
        })
        .pipe(Effect.mapError(fail("runAction"))),

    getCheckLogs: (input) => cli.readCheckLogs(input).pipe(Effect.mapError(fail("getCheckLogs"))),
    rerunChecks: (input) => cli.rerunChecks(input).pipe(Effect.mapError(fail("rerunChecks"))),

    updateChangeRequest: (input) =>
      cli
        .updatePullRequest({
          ...(input.maintainerCanModify === undefined
            ? {}
            : { maintainerCanModify: input.maintainerCanModify }),
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
        })
        .pipe(Effect.mapError(fail("updateChangeRequest"))),

    comment: (input) => cli.commentOnPullRequest(input).pipe(Effect.mapError(fail("comment"))),

    updateComment: (input) =>
      cli
        .updateComment({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          commentId: input.commentId,
          kind: input.kind,
          body: input.body,
        })
        .pipe(Effect.mapError(fail("updateComment"))),

    submitReview: (input) => cli.submitReview(input).pipe(Effect.mapError(fail("submitReview"))),

    replyToThread: (input) =>
      cli
        .replyToReviewThread({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          threadId: input.threadId,
          threadVerified: input.threadVerified,
          body: input.body,
        })
        .pipe(Effect.mapError(fail("replyToThread"))),

    setReaction: (input) =>
      cli
        .setReaction({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }),
          content: input.content,
          reacted: input.reacted,
        })
        .pipe(Effect.mapError(fail("setReaction"))),

    setThreadResolution: (input) =>
      cli
        .setReviewThreadResolution({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          threadId: input.threadId,
          threadVerified: input.threadVerified,
          resolved: input.resolved,
        })
        .pipe(Effect.mapError(fail("setThreadResolution"))),
  } satisfies PullRequestProviderApi;

  // Batched callers group by credentialScope, so every repository shares the first one's account.
  const owned =
    <I extends { readonly host: string }, A>(
      call: (input: I) => Effect.Effect<A, PullRequestProviderError>,
      repositoryOf: (input: I) => string | undefined,
    ) =>
    (input: I) =>
      policy.withRepositoryAccount(
        asRepository({ host: input.host, repository: repositoryOf(input) }),
        call(input),
      );
  const inRepository =
    <I extends ProviderRepositoryRef, Args extends ReadonlyArray<unknown>, A>(
      call: (input: I, ...args: Args) => Effect.Effect<A, PullRequestProviderError>,
    ) =>
    (input: I, ...args: Args) =>
      policy.withRepositoryAccount(asRepository(input), call(input, ...args));

  const scoped: PullRequestProviderApi = {
    ...provider,
    listChangeRequests: inRepository(provider.listChangeRequests),
    listChangeRequestsAcross: owned(
      provider.listChangeRequestsAcross,
      (input) => input.repositories[0],
    ),
    listChangeRequestStats: owned(
      provider.listChangeRequestStats,
      (input) => input.changeRequests[0]?.repository,
    ),
    getChangeRequestSummary: inRepository(provider.getChangeRequestSummary),
    getChangeRequestStack: inRepository(provider.getChangeRequestStack),
    linkChangeRequestStack: inRepository(provider.linkChangeRequestStack),
    getChangeRequestWatchFingerprint: inRepository(provider.getChangeRequestWatchFingerprint),
    getChangeRequestPreview: inRepository(provider.getChangeRequestPreview),
    getChangeRequestChecks: inRepository(provider.getChangeRequestChecks),
    getChangeRequest: inRepository(provider.getChangeRequest),
    getChangeRequestActivity: inRepository(provider.getChangeRequestActivity),
    getReviewThreadComments: inRepository(provider.getReviewThreadComments),
    getViewerPermissions: inRepository(provider.getViewerPermissions),
    getDiff: inRepository(provider.getDiff),
    getDiffFileContents: inRepository(provider.getDiffFileContents),
    getFilesViewed: inRepository(provider.getFilesViewed),
    getFileStats: inRepository(provider.getFileStats),
    setFilesViewed: inRepository(provider.setFilesViewed),
    listReviewerCandidates: inRepository(provider.listReviewerCandidates),
    setReviewerRequest: inRepository(provider.setReviewerRequest),
    listLabelCandidates: inRepository(provider.listLabelCandidates),
    listRepositoryLabels: inRepository(provider.listRepositoryLabels),
    searchRepositoryAuthors: inRepository(provider.searchRepositoryAuthors),
    searchRepositoryReferences: inRepository(provider.searchRepositoryReferences),
    setLabels: inRepository(provider.setLabels),
    runAction: inRepository(provider.runAction),
    getCheckLogs: inRepository(provider.getCheckLogs),
    rerunChecks: inRepository(provider.rerunChecks),
    updateChangeRequest: inRepository(provider.updateChangeRequest),
    comment: inRepository(provider.comment),
    updateComment: inRepository(provider.updateComment),
    submitReview: inRepository(provider.submitReview),
    replyToThread: inRepository(provider.replyToThread),
    setReaction: inRepository(provider.setReaction),
    setThreadResolution: inRepository(provider.setThreadResolution),
  };
  return scoped;
});
