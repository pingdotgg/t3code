import {
  pullRequestConversationThreads,
  resolvePullRequestAuthorFilter,
  type PullRequestAction,
  type PullRequestCapabilities,
  type PullRequestMergeability,
  type PullRequestMergeMethod,
  type PullRequestReviewPosition,
  type PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import {
  rollupCheckStatuses,
  sortChecks,
} from "@t3tools/source-control-core/server/pullRequestChecks";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { isCommitSha } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";

import { definition } from "../shared/definition.ts";
import { parseRepositoryPath } from "../shared/repositoryAddress.ts";
import * as BitbucketDataCenterApi from "./BitbucketDataCenterApi.ts";
import {
  Activity,
  AutoMergeRequest,
  AutoMergeSettings,
  awaitedReviewers,
  BuildStatus,
  Change,
  ChangesPage,
  Comment,
  Commit,
  DiffStats,
  filePath,
  isTask,
  listedMergeability,
  MergeTest,
  PullRequest,
  PullRequestSettings,
  pullRequestState,
  REACTION_EMOTICON,
  Repository,
  toActor,
  toChangeRequest,
  toCheck,
  toCommit,
  toConversation,
  User,
} from "./bitbucketDataCenterJson.ts";
import { repositoryPath } from "./BitbucketDataCenterSourceControlProvider.ts";
import { countPatch, withGitPrefixes } from "./gitPatchPrefixes.ts";

type ApiError = BitbucketDataCenterApi.BitbucketDataCenterError;

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase", "fast-forward"],
  deleteBranch: true,
  updateMethods: ["rebase"],
  search: true,
  reactions: true,
  mentions: true,
  referenceSigils: [],
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true, searchCandidates: true },
  edit: { changeRequest: true, comment: true },
  viewedFiles: "environment",
};

/** Bitbucket's strategies for each method, the plainest first. */
const STRATEGIES: Readonly<Record<PullRequestMergeMethod, ReadonlyArray<string>>> = {
  merge: ["no-ff", "ff"],
  squash: ["squash", "squash-ff-only"],
  rebase: ["rebase-ff-only", "rebase-no-ff"],
  "fast-forward": ["ff-only"],
};

const AVATAR_SIZE = 64;
const LIST_PAGE_SIZE = 100;
const DIFF_MAX_BYTES = 8 * 1024 * 1024;
const DIFF_CONTEXT_LINES = 3;
const PATCH_ACCEPT = "text/plain";
const COMMIT_READ_CAPACITY = 256;
/** A moved commit already changes the key; this only bounds how long a wrong answer can last. */
const COMMIT_READ_TTL = Duration.minutes(15);
const REPOSITORY_READ_TTL = Duration.minutes(5);
const REVISIONS_TTL = Duration.seconds(5);

interface Target extends Pick<ProviderRepositoryRef, "repository"> {
  readonly number: number;
}

/** Plain objects, so the caches compare and hash them by value. */
interface CommitPair extends Target {
  readonly headSha: string;
  readonly baseSha: string;
}

interface RepositoryRead {
  readonly path: string;
  readonly baseUrl: string;
}

/** Compared by the account and the repository's id, not by the rest of what Bitbucket sent. */
class WriteKey {
  readonly #key: string;
  readonly repository: Repository;
  constructor(baseUrl: string, viewer: string | null, repository: Repository) {
    this.repository = repository;
    this.#key = `${baseUrl}\n${viewer ?? ""}\n${repository.id}`;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof WriteKey && that.#key === this.#key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.#key);
  }
}

const decodePullRequest = Schema.decodeEffect(Schema.fromJsonString(PullRequest));

const STATE = { open: "OPEN", closed: "DECLINED", merged: "MERGED", all: "ALL" } as const;

/** Bitbucket counts a line in the file it belongs to, and says how that line changed. */
function commentAnchor(path: string, position: PullRequestReviewPosition) {
  switch (position.kind) {
    case "added":
      return { path, line: position.newLine, lineType: "ADDED", fileType: "TO" };
    case "deleted":
      return { path, line: position.oldLine, lineType: "REMOVED", fileType: "FROM" };
    case "context":
      return position.side === "left"
        ? { path, line: position.oldLine, lineType: "CONTEXT", fileType: "FROM" }
        : { path, line: position.newLine, lineType: "CONTEXT", fileType: "TO" };
  }
}

const enabledStrategies = (settings: typeof PullRequestSettings.Type) =>
  (settings.mergeConfig?.strategies ?? [])
    .filter(({ enabled }) => enabled !== false)
    .map(({ id }) => id);

const strategyFor = (method: PullRequestMergeMethod, enabled: ReadonlyArray<string>) =>
  STRATEGIES[method].find((id) => enabled.includes(id));

const methodOf = (strategyId: string | null | undefined) =>
  CAPABILITIES.mergeMethods.find((method) => STRATEGIES[method].includes(strategyId ?? ""));

const isOutOfDate = (error: ApiError) =>
  error.exceptionName?.endsWith("OutOfDateException") === true;

export const make = Effect.gen(function* () {
  const api = yield* BitbucketDataCenterApi.BitbucketDataCenterApi;

  const failure = (operation: string, reason: ApiError["reason"], detail: string) =>
    new BitbucketDataCenterApi.BitbucketDataCenterError({ operation, reason, detail });

  const mapError = (operation: string) =>
    Effect.mapError(
      (error: ApiError) =>
        new PullRequestProviderError({
          provider: definition.kind,
          operation,
          reason: error.reason === "conflict" ? "failed" : error.reason,
          detail: error.detail,
          ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
          cause: error,
        }),
    );

  /** A read whose absence leaves the pull request readable. A rate limit still stops the rest. */
  const recover = <A, B>(read: Effect.Effect<A, ApiError>, fallback: B) =>
    read.pipe(
      Effect.catchIf(
        ({ reason }) => reason !== "rate-limited",
        () => Effect.succeed(fallback),
      ),
    );

  /** Settings name one server, so a project on another one must not be asked for there. */
  const requireHost = Effect.fnUntraced(function* (host: string | undefined) {
    const baseUrl = yield* api.baseUrl;
    if (baseUrl === null) {
      return yield* failure(
        "resolveServer",
        "unauthenticated",
        BitbucketDataCenterApi.NOT_CONFIGURED,
      );
    }
    const configured = new URL(baseUrl).host.toLowerCase();
    if (host !== undefined && host.toLowerCase() !== configured) {
      return yield* failure(
        "resolveServer",
        "unauthenticated",
        `Settings → Source control & issues connects Bitbucket Data Center at ${configured}, not ${host}.`,
      );
    }
    return baseUrl;
  });

  const resolve = Effect.fnUntraced(function* (
    input: Pick<ProviderRepositoryRef, "host" | "repository">,
  ) {
    const baseUrl = yield* requireHost(input.host);
    const repository = parseRepositoryPath(input.repository);
    return repository === null
      ? yield* failure(
          "resolveRepository",
          "failed",
          "A Bitbucket Data Center repository is named PROJECT/repository.",
        )
      : { baseUrl, path: repositoryPath(repository) };
  });

  const resolvePullRequest = (
    input: Pick<ProviderRepositoryRef, "host" | "repository"> & { readonly number: number },
  ) =>
    resolve(input).pipe(
      Effect.map(({ baseUrl, path }) => ({
        baseUrl,
        repository: path,
        number: input.number,
        path: `${path}/pull-requests/${input.number}`,
      })),
    );
  type Resolved = Effect.Success<ReturnType<typeof resolvePullRequest>>;

  const readPullRequest = Effect.fnUntraced(function* (target: Resolved) {
    const { body, viewer } = yield* api.request({
      operation: "getPullRequest",
      path: target.path,
      query: { avatarSize: AVATAR_SIZE },
    });
    const pullRequest = yield* decodePullRequest(body).pipe(
      Effect.mapError(() =>
        failure(
          "getPullRequest",
          "failed",
          "Bitbucket sent a pull request T3 Code could not read.",
        ),
      ),
    );
    return { pullRequest, viewer };
  });

  const commitPairCache = <A>(read: (pair: CommitPair) => Effect.Effect<A, ApiError>) =>
    Cache.makeWith(read, {
      capacity: COMMIT_READ_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? COMMIT_READ_TTL : Duration.zero),
    });

  const patchTotals = (pair: CommitPair) =>
    api
      .request({
        operation: "getDiffStat",
        path: `${pair.repository}/diff`,
        query: { contextLines: 0 },
        accept: PATCH_ACCEPT,
        maxBytes: DIFF_MAX_BYTES,
      })
      // Part of a patch would count as all of it.
      .pipe(Effect.map(({ body, truncated }) => (truncated ? null : countPatch(body))));

  // Keyed by both commits, so an answer holds until either moves.
  const diffStats = yield* commitPairCache((pair) =>
    api
      .json(
        // The trailing slash asks for the whole pull request rather than one path.
        { operation: "getDiffStat", path: `${pair.repository}/diff-stats-summary/` },
        DiffStats,
      )
      .pipe(
        // Older servers have no summary, so their patch is counted instead.
        Effect.catchIf(
          ({ status }) => status === 404 || status === 405,
          () => patchTotals(pair),
        ),
      ),
  );
  const conflicts = yield* commitPairCache((pair) =>
    api
      .json({ operation: "getMergeability", path: `${pair.repository}/merge` }, MergeTest)
      .pipe(
        Effect.map(({ conflicted, outcome }): PullRequestMergeability =>
          conflicted === true
            ? "conflicting"
            : conflicted === false && outcome !== "UNKNOWN"
              ? "mergeable"
              : "unknown",
        ),
      ),
  );
  const behind = yield* commitPairCache((pair) =>
    api
      .page(
        {
          operation: "compareBase",
          path: `${pair.repository.replace(/\/pull-requests\/\d+$/u, "")}/commits`,
          query: { since: pair.headSha, until: pair.baseSha, limit: 1 },
        },
        Schema.Struct({ id: Schema.String }),
      )
      .pipe(Effect.map(({ items }) => items.length > 0)),
  );

  const repositoryCache = <A>(read: (repository: RepositoryRead) => Effect.Effect<A, ApiError>) =>
    Cache.makeWith(read, {
      capacity: COMMIT_READ_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? REPOSITORY_READ_TTL : Duration.zero),
    });

  const readMergeSettings = ({ path }: Pick<RepositoryRead, "path">) =>
    api
      .json(
        { operation: "getMergeSettings", path: `${path}/settings/pull-requests` },
        PullRequestSettings,
      )
      .pipe(Effect.map(enabledStrategies));
  const mergeSettings = yield* repositoryCache(readMergeSettings);
  const autoMergeSettings = yield* repositoryCache(({ path }) =>
    api
      .json(
        { operation: "getAutoMergeSettings", path: `${path}/settings/auto-merge` },
        AutoMergeSettings,
      )
      .pipe(
        Effect.map(({ enabled }) => enabled),
        // Servers without auto-merge have no such setting.
        Effect.catchIf(
          ({ reason }) => reason === "not-found",
          () => Effect.succeed(false),
        ),
      ),
  );

  /** The permission filter is the only way to ask what the token's account may do. */
  const readCanWrite = (repository: Repository) =>
    api
      .page(
        {
          operation: "getRepositoryPermission",
          path: "/rest/api/latest/repos",
          query: {
            name: repository.name ?? repository.slug,
            projectkey: repository.project.key,
            permission: "REPO_WRITE",
            limit: LIST_PAGE_SIZE,
          },
        },
        Repository,
      )
      .pipe(Effect.map(({ items }) => items.some(({ id }) => id === repository.id)));
  const canWrite = yield* Cache.makeWith(({ repository }: WriteKey) => readCanWrite(repository), {
    capacity: COMMIT_READ_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? REPOSITORY_READ_TTL : Duration.zero),
  });

  const viewerPermissions = (input: {
    readonly pullRequest: PullRequest;
    readonly viewer: string | null;
    readonly canWrite: boolean;
    readonly canWriteHead: boolean;
    readonly autoMerge: boolean;
  }): PullRequestViewerPermissions => {
    const isAuthor = input.pullRequest.author.user.name === input.viewer;
    const allowed = (action: PullRequestAction) => {
      switch (action) {
        case "merge":
          return input.canWrite;
        case "enable-auto-merge":
        case "disable-auto-merge":
          return input.canWrite && input.autoMerge;
        case "ready":
        case "draft":
          // The field is missing where the server has no draft pull requests.
          return input.pullRequest.draft !== undefined && (input.canWrite || isAuthor);
        case "delete-branch":
        case "update-branch":
          return input.canWriteHead;
        default:
          return true;
      }
    };
    return {
      actions: CAPABILITIES.actions.filter(allowed),
      comment: true,
      resolve: true,
      // Bitbucket refuses an author's verdict on their own pull request.
      verdicts: isAuthor ? ["comment"] : CAPABILITIES.review.verdicts,
      requestReviewers: input.canWrite || isAuthor,
      editChangeRequest: input.canWrite || isAuthor,
      ...(input.canWriteHead ? { updateMethods: CAPABILITIES.updateMethods ?? [] } : {}),
    };
  };

  const readPermissions = Effect.fnUntraced(function* (
    target: Resolved,
    read: { readonly pullRequest: PullRequest; readonly viewer: string | null },
    writable: (repository: Repository) => Effect.Effect<boolean, ApiError>,
  ) {
    const { fromRef, toRef } = read.pullRequest;
    // Not knowing must not hide a control: Bitbucket still refuses what the account may not do.
    const [base, head, autoMerge] = yield* Effect.all(
      [
        recover(writable(toRef.repository), true),
        fromRef.repository.id === toRef.repository.id
          ? Effect.succeed(null)
          : recover(writable(fromRef.repository), true),
        recover(
          Cache.get(autoMergeSettings, { path: target.repository, baseUrl: target.baseUrl }),
          false,
        ),
      ],
      { concurrency: 3 },
    );
    return viewerPermissions({ ...read, canWrite: base, canWriteHead: head ?? base, autoMerge });
  });

  const readChecks = (pullRequest: PullRequest) =>
    pullRequest.fromRef.latestCommit
      ? api
          .pages(
            {
              operation: "listChecks",
              path: `/rest/build-status/latest/commits/${pullRequest.fromRef.latestCommit}`,
            },
            BuildStatus,
          )
          .pipe(Effect.map(({ items }) => sortChecks(items.map(toCheck))))
      : Effect.succeed([]);

  /** One request when nothing moved, since the diff and the conflicts depend on the commits alone. */
  const readCommitFacts = Effect.fnUntraced(function* (target: Resolved, pullRequest: PullRequest) {
    const headSha = pullRequest.fromRef.latestCommit;
    const baseSha = pullRequest.toRef.latestCommit;
    if (!headSha || !baseSha) {
      return { stats: null, mergeability: "unknown" as const, isBehind: null };
    }
    const pair = { repository: target.path, number: target.number, headSha, baseSha };
    const open = pullRequest.state === "OPEN";
    const [stats, mergeability, isBehind] = yield* Effect.all(
      [
        recover(Cache.get(diffStats, pair), null),
        open
          ? recover(Cache.get(conflicts, pair), "unknown" as const)
          : Effect.succeed("unknown" as const),
        open ? recover(Cache.get(behind, pair), null) : Effect.succeed(null),
      ],
      { concurrency: 3 },
    );
    return { stats, mergeability, isBehind };
  });

  const requireSameHead = (pullRequest: PullRequest, expectedHeadSha: string | undefined) =>
    expectedHeadSha === undefined || pullRequest.fromRef.latestCommit === expectedHeadSha
      ? Effect.void
      : Effect.fail(
          failure(
            "runAction",
            "conflict",
            "New commits were pushed to this pull request. Review them and try again.",
          ),
        );

  /**
   * Every write names the version it read. The version also moves when the target branch does, so
   * a refused write is tried once more on the new version unless the pull request's head moved.
   */
  const withVersion = <A>(
    target: Resolved,
    write: (pullRequest: PullRequest) => Effect.Effect<A, ApiError>,
    expectedHeadSha?: string,
  ): Effect.Effect<A, ApiError> => {
    const attempt = readPullRequest(target).pipe(
      Effect.tap(({ pullRequest }) => requireSameHead(pullRequest, expectedHeadSha)),
      Effect.flatMap(({ pullRequest }) =>
        write(pullRequest).pipe(
          Effect.mapError((error) => ({ error, head: pullRequest.fromRef.latestCommit })),
          Effect.result,
        ),
      ),
    );
    return attempt.pipe(
      Effect.flatMap((first) => {
        if (first._tag === "Success") return Effect.succeed(first.success);
        if (!isOutOfDate(first.failure.error)) return Effect.fail(first.failure.error);
        return readPullRequest(target).pipe(
          Effect.tap(({ pullRequest }) =>
            requireSameHead(pullRequest, first.failure.head ?? undefined),
          ),
          Effect.flatMap(({ pullRequest }) => write(pullRequest)),
        );
      }),
    );
  };

  const reviewerNames = (pullRequest: PullRequest) =>
    (pullRequest.reviewers ?? []).map(({ user }) => user.name);

  /** Bitbucket removes every reviewer an update does not name, so they are always sent. */
  const update = (
    target: Resolved,
    change: (pullRequest: PullRequest) => {
      readonly title?: string;
      readonly description?: string;
      readonly draft?: boolean;
      readonly reviewers?: ReadonlyArray<string>;
    },
  ) =>
    withVersion(target, (pullRequest) => {
      const { reviewers = reviewerNames(pullRequest), ...fields } = change(pullRequest);
      return api.json(
        {
          operation: "updatePullRequest",
          method: "PUT",
          path: target.path,
          body: {
            version: pullRequest.version,
            ...fields,
            reviewers: reviewers.map((name) => ({ user: { name } })),
          },
        },
        PullRequest,
      );
    });

  const mergeBody = Effect.fnUntraced(function* (
    target: Resolved,
    method: PullRequestMergeMethod | undefined,
  ) {
    if (method === undefined) return {};
    const enabled = yield* readMergeSettings({ path: target.repository });
    const strategyId = strategyFor(method, enabled);
    return strategyId === undefined
      ? yield* failure(
          "runAction",
          "failed",
          `This repository does not allow that merge method. Bitbucket offers: ${enabled.join(", ")}.`,
        )
      : { strategyId };
  });

  const summaryOf = (pullRequest: PullRequest, baseUrl: string) => {
    const {
      headRepositoryNameWithOwner: _head,
      createdAt: _created,
      ...summary
    } = toChangeRequest(pullRequest, baseUrl);
    return summary;
  };

  const runAction = Effect.fnUntraced(function* (
    input: Parameters<PullRequestProviderApi["runAction"]>[0],
  ) {
    const target = yield* resolvePullRequest(input);
    const post = (route: string, body: object = {}) =>
      withVersion(
        target,
        ({ version }) =>
          api.json(
            {
              operation: "runAction",
              method: "POST",
              path: `${target.path}/${route}`,
              body: { version, ...body },
            },
            PullRequest,
          ),
        input.expectedHeadSha,
      );
    const summary = Effect.map((pullRequest: PullRequest) =>
      summaryOf(pullRequest, target.baseUrl),
    );
    switch (input.action) {
      case "merge":
        return yield* post("merge", yield* mergeBody(target, input.mergeMethod)).pipe(summary);
      case "enable-auto-merge":
        return yield* post("merge", {
          ...(yield* mergeBody(target, input.mergeMethod)),
          autoMerge: true,
        }).pipe(summary);
      case "disable-auto-merge":
        yield* api.request({
          operation: "runAction",
          method: "DELETE",
          path: `${target.path}/auto-merge`,
        });
        return undefined;
      case "close":
        return yield* post("decline").pipe(summary);
      case "reopen":
        return yield* post("reopen").pipe(summary);
      case "ready":
      case "draft":
        return yield* update(target, () => ({ draft: input.action === "draft" })).pipe(summary);
      case "update-branch":
        yield* withVersion(
          target,
          ({ version }) =>
            api.request({
              operation: "runAction",
              method: "POST",
              path: `${target.path.replace("/rest/api/", "/rest/git/")}/rebase`,
              body: { version },
            }),
          input.expectedHeadSha,
        );
        return undefined;
      case "delete-branch": {
        const { pullRequest } = yield* readPullRequest(target);
        yield* requireSameHead(pullRequest, input.expectedHeadSha);
        const { fromRef } = pullRequest;
        const { project, slug } = fromRef.repository;
        yield* api.request({
          operation: "runAction",
          method: "DELETE",
          path: `${repositoryPath({ mount: "", project: project.key, slug }).replace("/rest/api/", "/rest/branch-utils/")}/branches`,
          // Bitbucket refuses when the branch has moved past this commit.
          body: { name: fromRef.id, dryRun: false, endPoint: fromRef.latestCommit },
        });
        return undefined;
      }
      default:
        return yield* failure("runAction", "failed", "Bitbucket Data Center cannot do this.");
    }
  });

  const postComment = (target: Resolved, body: object) =>
    api
      .request({
        operation: "comment",
        method: "POST",
        path: `${target.path}/comments`,
        body,
      })
      .pipe(Effect.asVoid);

  /** Editing needs the comment's version, and resolving needs to know whether it is a task. */
  const updateComment = Effect.fnUntraced(function* (
    target: Resolved,
    commentId: string,
    change: (comment: Comment) => object,
  ) {
    const path = `${target.path}/comments/${encodeURIComponent(commentId)}`;
    const comment = yield* api.json({ operation: "getComment", path }, Comment);
    yield* api.request({
      operation: "updateComment",
      method: "PUT",
      path,
      body: { version: comment.version, ...change(comment) },
    });
  });

  /** The participant routes take the user's slug, which can be spelled apart from the name. */
  const viewerSlug = Effect.gen(function* () {
    const name = yield* api.viewer;
    const { items } = yield* api.page(
      {
        operation: "getViewer",
        path: "/rest/api/latest/users",
        query: { filter: name, limit: 100 },
      },
      User,
    );
    return items.find((user) => user.name === name)?.slug ?? name.toLowerCase();
  });

  const submitReview = Effect.fnUntraced(function* (
    input: Parameters<PullRequestProviderApi["submitReview"]>[0],
  ) {
    const target = yield* resolvePullRequest(input);
    // The verdict goes last: a review that fails halfway must not leave an approval.
    yield* Effect.forEach(
      input.comments,
      (comment) =>
        postComment(target, {
          text: comment.body,
          anchor: {
            ...commentAnchor(comment.path, comment.position),
            ...(comment.oldPath === undefined || comment.oldPath === comment.path
              ? {}
              : { srcPath: comment.oldPath }),
            diffType: "EFFECTIVE",
          },
        }),
      { discard: true },
    );
    if (input.body.trim().length > 0) yield* postComment(target, { text: input.body });
    if (input.verdict === "comment") return;
    yield* api.request({
      operation: "submitReview",
      method: "PUT",
      path: `${target.path}/participants/${encodeURIComponent(yield* viewerSlug)}`,
      body: {
        status: input.verdict === "approve" ? "APPROVED" : "NEEDS_WORK",
        ...(input.expectedHeadSha === undefined
          ? {}
          : { lastReviewedCommit: input.expectedHeadSha }),
      },
    });
  });

  const searchUsers = (
    repository: { readonly path: string },
    query: string | undefined,
    limit: number,
  ) => {
    const [, project = "", slug = ""] =
      /\/projects\/([^/]+)\/repos\/([^/]+)$/u.exec(repository.path) ?? [];
    return api.page(
      {
        operation: "searchUsers",
        path: "/rest/api/latest/users",
        query: {
          filter: query?.trim() || undefined,
          "permission.1": "REPO_READ",
          "permission.1.projectKey": decodeURIComponent(project),
          "permission.1.repositorySlug": decodeURIComponent(slug),
          avatarSize: AVATAR_SIZE,
          limit,
        },
      },
      User,
    );
  };

  const changesPath = (target: Resolved, commit: string | undefined) =>
    commit === undefined
      ? `${target.path}/changes`
      : `${target.repository}/commits/${commit}/changes`;

  const requireCommit = (commit: string | undefined) =>
    commit === undefined || isCommitSha(commit)
      ? Effect.succeed(commit)
      : Effect.fail(failure("getDiff", "failed", "The named commit was not a commit sha."));

  // Viewed marks are checked several times for one press.
  const revisions = yield* Cache.makeWith(
    ({ repository }: Target) =>
      api.pages(
        { operation: "getFileRevisions", path: `${repository}/changes`, query: { limit: 1000 } },
        Change,
      ),
    {
      capacity: 16,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? REVISIONS_TTL : Duration.zero),
    },
  );

  const provider: PullRequestProviderApi = {
    kind: definition.kind,
    capabilities: CAPABILITIES,
    unavailableRequirement: { missing: BitbucketDataCenterApi.NOT_CONFIGURED },

    getViewer: ({ host }) =>
      requireHost(host).pipe(Effect.andThen(api.viewer), mapError("getViewer")),

    listChangeRequests: Effect.fn("BitbucketDataCenterPullRequestProvider.listChangeRequests")(
      function* (input) {
        const { baseUrl, path } = yield* resolve(input);
        const author =
          input.filters?.author === undefined
            ? input.involvement === "authored"
              ? input.viewer
              : undefined
            : resolvePullRequestAuthorFilter(input.filters.author, input.viewer);
        const roles = [
          ...(author === undefined ? [] : [["AUTHOR", author] as const]),
          ...(input.involvement === "reviewing" ? [["REVIEWER", input.viewer] as const] : []),
        ];
        const items: Array<ProviderChangeRequest> = [];
        let start: number | null = Number(input.cursor?.resumeAfter ?? 0) || 0;
        while (start !== null && items.length < input.limit) {
          const read: BitbucketDataCenterApi.BitbucketPage<PullRequest> = yield* api.page(
            {
              operation: "listPullRequests",
              path: `${path}/pull-requests`,
              query: {
                state: STATE[input.state],
                order: "NEWEST",
                start,
                // The next page starts where this one ended, so it must not hold rows to spare.
                limit: Math.min(LIST_PAGE_SIZE, input.limit - items.length),
                filterText: input.query?.trim() || undefined,
                draft:
                  input.filters?.draft === undefined
                    ? undefined
                    : String(input.filters.draft === "only"),
                avatarSize: AVATAR_SIZE,
                ...Object.fromEntries(
                  roles.flatMap(([role, name], index) => [
                    [`role.${index + 1}`, role],
                    [`username.${index + 1}`, name],
                  ]),
                ),
              },
            },
            PullRequest,
          );
          for (const pullRequest of read.items) {
            items.push({
              ...toChangeRequest(pullRequest, baseUrl),
              mergeability: listedMergeability(pullRequest),
              additions: 0,
              deletions: 0,
              reviewRequestLogins: awaitedReviewers(pullRequest),
              labels: [],
            });
          }
          start = read.next;
        }
        return {
          items,
          truncated: start !== null,
          continues: true,
          ...(start === null ? {} : { resumeAfter: String(start) }),
        };
      },
      mapError("listChangeRequests"),
    ),

    searchRepositoryAuthors: (input) =>
      resolve(input).pipe(
        Effect.flatMap((repository) =>
          searchUsers(repository, input.query, 25).pipe(
            Effect.map(({ items, next }) => ({
              items: items.map((user) => toActor(user, repository.baseUrl)),
              truncated: next !== null,
            })),
          ),
        ),
        mapError("searchRepositoryAuthors"),
      ),

    getChangeRequestChecks: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap(readPullRequest),
        Effect.flatMap(({ pullRequest }) =>
          readChecks(pullRequest).pipe(
            Effect.map((checks) => ({ state: pullRequestState(pullRequest.state), checks })),
          ),
        ),
        mapError("getChangeRequestChecks"),
      ),

    getChangeRequestPreview: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) =>
          readPullRequest(target).pipe(
            Effect.map(({ pullRequest }) => toChangeRequest(pullRequest, target.baseUrl)),
          ),
        ),
        Effect.map(({ number, title, url, author, state, isDraft, createdAt }) => ({
          number,
          title,
          url,
          author,
          state,
          isDraft,
          createdAt,
        })),
        mapError("getChangeRequestPreview"),
      ),

    getChangeRequest: Effect.fn("BitbucketDataCenterPullRequestProvider.getChangeRequest")(
      function* (input) {
        const target = yield* resolvePullRequest(input);
        const read = yield* readPullRequest(target);
        const { pullRequest } = read;
        const repository = { path: target.repository, baseUrl: target.baseUrl };
        const writeKey = (candidate: Repository) =>
          Cache.get(canWrite, new WriteKey(target.baseUrl, read.viewer, candidate));
        const [facts, checks, permissions, enabled] = yield* Effect.all(
          [
            readCommitFacts(target, pullRequest),
            // Null keeps the last known checks state; an empty list would claim no checks exist.
            recover(readChecks(pullRequest), null),
            readPermissions(target, read, writeKey),
            recover(Cache.get(mergeSettings, repository), null),
          ],
          { concurrency: 4 },
        );
        const armed =
          pullRequest.state === "OPEN" && permissions.actions.includes("disable-auto-merge")
            ? yield* recover(
                api.json(
                  { operation: "getAutoMerge", path: `${target.path}/auto-merge` },
                  AutoMergeRequest,
                ),
                null,
              )
            : null;
        const armedMethod = methodOf(armed?.strategyId);
        const allows = (method: PullRequestMergeMethod) =>
          enabled === null ? method === "merge" : strategyFor(method, enabled) !== undefined;
        return {
          ...toChangeRequest(pullRequest, target.baseUrl),
          mergeability: facts.mergeability,
          additions: facts.stats?.totalInsertions ?? 0,
          deletions: facts.stats?.totalDeletions ?? 0,
          changedFiles: facts.stats?.filesChanged ?? 0,
          body: pullRequest.description ?? "",
          reviewRequestLogins: awaitedReviewers(pullRequest),
          labels: [],
          mergeCommitSha: pullRequest.properties?.mergeCommit?.id ?? null,
          reviewers: (pullRequest.reviewers ?? []).map(({ user }) => toActor(user, target.baseUrl)),
          checks: checks ?? [],
          ...(checks === null
            ? {}
            : { checksState: rollupCheckStatuses(checks.map(({ status }) => status)) }),
          mergeCapabilities: {
            merge: allows("merge"),
            squash: allows("squash"),
            rebase: allows("rebase"),
            "fast-forward": allows("fast-forward"),
          },
          viewerPermissions: permissions,
          ...(facts.isBehind === null
            ? {}
            : { baseComparison: facts.isBehind ? ("behind" as const) : ("up-to-date" as const) }),
          autoMergeEnabled: armed !== null,
          ...(armedMethod === undefined ? {} : { autoMergeMethod: armedMethod }),
        };
      },
      mapError("getChangeRequest"),
    ),

    getChangeRequestSummary: Effect.fn(
      "BitbucketDataCenterPullRequestProvider.getChangeRequestSummary",
    )(function* (input) {
      const target = yield* resolvePullRequest(input);
      const { pullRequest } = yield* readPullRequest(target);
      const [facts, checks] = yield* Effect.all(
        [readCommitFacts(target, pullRequest), recover(readChecks(pullRequest), null)],
        { concurrency: 2 },
      );
      return {
        ...summaryOf(pullRequest, target.baseUrl),
        mergeability: facts.mergeability,
        ...(facts.stats === null
          ? {}
          : {
              additions: facts.stats.totalInsertions,
              deletions: facts.stats.totalDeletions,
              changedFiles: facts.stats.filesChanged,
            }),
        ...(checks === null
          ? {}
          : { checksState: rollupCheckStatuses(checks.map(({ status }) => status)) }),
      };
    }, mapError("getChangeRequestSummary")),

    getChangeRequestActivity: Effect.fn(
      "BitbucketDataCenterPullRequestProvider.getChangeRequestActivity",
    )(function* (input, mode) {
      const target = yield* resolvePullRequest(input);
      const [activities, commits] = yield* Effect.all(
        [
          api.pages(
            {
              operation: "listActivities",
              path: `${target.path}/activities`,
              query: { avatarSize: AVATAR_SIZE },
            },
            Activity,
          ),
          mode === undefined
            ? recover(
                api.pages(
                  {
                    operation: "listCommits",
                    path: `${target.path}/commits`,
                    query: { avatarSize: AVATAR_SIZE },
                  },
                  Commit,
                ),
                { items: [], viewer: null, truncated: true },
              )
            : Effect.succeed({ items: [], viewer: null, truncated: false }),
        ],
        { concurrency: 2 },
      );
      const conversation = toConversation({
        activities: activities.items,
        viewer: activities.viewer,
        baseUrl: target.baseUrl,
        pullRequestUrl: `${target.baseUrl}${target.path.slice("/rest/api/latest".length)}`,
      });
      return {
        ...conversation,
        commentCount: conversation.comments.length,
        commentsTruncated: activities.truncated,
        reviewThreadsTruncated: activities.truncated,
        // Bitbucket lists the newest first.
        commits: commits.items.map((commit) => toCommit(commit, target.baseUrl)).toReversed(),
      };
    }, mapError("getChangeRequestActivity")),

    // This mode leaves nothing out: only the commits can be missing from an activity here.
    getReviewRemarks: (input) =>
      provider.getChangeRequestActivity(input, "conversation").pipe(
        Effect.map((activity) => ({
          comments: activity.comments,
          threads: pullRequestConversationThreads(activity),
        })),
      ),

    // Straight from the server: this is what a write is refused or let through on.
    getViewerPermissions: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) =>
          readPullRequest(target).pipe(
            Effect.flatMap((read) =>
              readPermissions(target, read, readCanWrite).pipe(
                Effect.map((permissions) => ({
                  ...permissions,
                  headSha: read.pullRequest.fromRef.latestCommit,
                })),
              ),
            ),
          ),
        ),
        mapError("getViewerPermissions"),
      ),

    getDiff: Effect.fn("BitbucketDataCenterPullRequestProvider.getDiff")(function* (input) {
      const target = yield* resolvePullRequest(input);
      const commit = yield* requireCommit(input.commit);
      const { body, truncated } = yield* api.request({
        operation: "getDiff",
        path:
          commit === undefined
            ? `${target.path}/diff`
            : `${target.repository}/commits/${commit}/diff`,
        query: { contextLines: DIFF_CONTEXT_LINES },
        accept: PATCH_ACCEPT,
        maxBytes: DIFF_MAX_BYTES,
      });
      return { patch: withGitPrefixes(body), truncated, nextCursor: null };
    }, mapError("getDiff")),

    getDiffFileContents: Effect.fn("BitbucketDataCenterPullRequestProvider.getDiffFileContents")(
      function* (input) {
        const target = yield* resolvePullRequest(input);
        const commit = yield* requireCommit(input.commit);
        const { fromHash, toHash } = yield* api.json(
          {
            operation: "getDiffFileContents",
            path: changesPath(target, commit),
            query: { limit: 1 },
          },
          ChangesPage,
        );
        const contents = (path: string, at: string) =>
          api
            .request({
              operation: "getDiffFileContents",
              path: `${target.repository}/raw/${path.split("/").map(encodeURIComponent).join("/")}`,
              query: { at },
              accept: "*/*",
              maxBytes: DIFF_MAX_BYTES,
            })
            .pipe(
              Effect.filterOrFail(
                ({ truncated }) => !truncated,
                () => failure("getDiffFileContents", "failed", "This file is too large to show."),
              ),
              Effect.map(({ body }) => body),
            );
        const [oldContents, newContents] = yield* Effect.all(
          [
            input.changeType === "new"
              ? Effect.succeed("")
              : contents(input.oldPath, fromHash ?? `${toHash}^`),
            input.changeType === "deleted" ? Effect.succeed("") : contents(input.newPath, toHash),
          ],
          { concurrency: 2 },
        );
        return { oldContents, newContents };
      },
      mapError("getDiffFileContents"),
    ),

    getDiffFilePaths: Effect.fn("BitbucketDataCenterPullRequestProvider.getDiffFilePaths")(
      function* (input) {
        const target = yield* resolvePullRequest(input);
        const commit = yield* requireCommit(input.commit);
        const { items, next } = yield* api.page(
          {
            operation: "getDiffFilePaths",
            path: changesPath(target, commit),
            query: { limit: 1000, start: Number(input.cursor ?? 0) || 0 },
          },
          Change,
        );
        return {
          files: items.map(({ path, srcPath }) => ({
            oldPath: filePath(srcPath ?? path),
            newPath: filePath(path),
          })),
          nextCursor: next === null ? null : String(next),
        };
      },
      mapError("getDiffFilePaths"),
    ),

    getFileRevisions: Effect.fn("BitbucketDataCenterPullRequestProvider.getFileRevisions")(
      function* (input) {
        if (input.paths.length === 0) return { revisions: new Map<string, string>() };
        const target = yield* resolvePullRequest(input);
        const { items, truncated } = yield* Cache.get(revisions, {
          repository: target.path,
          number: target.number,
        });
        const found = new Map(
          items.map((change) => [
            filePath(change.path),
            change.type === "DELETE" ? "" : (change.contentId ?? ""),
          ]),
        );
        // A file the change no longer touches reads as deleted, unless the list was cut short.
        if (!truncated) {
          for (const path of input.paths) if (!found.has(path)) found.set(path, "");
        }
        return { revisions: found, complete: !truncated };
      },
      mapError("getFileRevisions"),
    ),

    listReviewerCandidates: Effect.fn(
      "BitbucketDataCenterPullRequestProvider.listReviewerCandidates",
    )(function* (input) {
      const target = yield* resolvePullRequest(input);
      const [{ pullRequest }, { items, next }] = yield* Effect.all(
        [readPullRequest(target), searchUsers({ path: target.repository }, input.query, 50)],
        { concurrency: 2 },
      );
      const requested = new Set(reviewerNames(pullRequest));
      const author = pullRequest.author.user.name;
      return {
        candidates: items.flatMap((user) =>
          user.name === author
            ? []
            : [
                {
                  ...toActor(user, target.baseUrl),
                  id: user.name,
                  kind: "user" as const,
                  isRequested: requested.has(user.name),
                },
              ],
        ),
        truncated: next !== null,
      };
    }, mapError("listReviewerCandidates")),

    setReviewerRequest: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) =>
          update(target, (pullRequest) => {
            const reviewers = new Set(reviewerNames(pullRequest));
            for (const { id } of input.reviewers) {
              if (input.requested) reviewers.add(id);
              else reviewers.delete(id);
            }
            return { reviewers: [...reviewers] };
          }),
        ),
        Effect.asVoid,
        mapError("setReviewerRequest"),
      ),

    runAction: Effect.fn("BitbucketDataCenterPullRequestProvider.runAction")(
      runAction,
      mapError("runAction"),
    ),

    updateChangeRequest: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) =>
          update(target, () => ({
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { description: input.body }),
          })),
        ),
        Effect.asVoid,
        mapError("updateChangeRequest"),
      ),

    comment: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) => postComment(target, { text: input.body })),
        mapError("comment"),
      ),

    updateComment: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) =>
          updateComment(target, input.commentId, () => ({ text: input.body })),
        ),
        mapError("updateComment"),
      ),

    submitReview: Effect.fn("BitbucketDataCenterPullRequestProvider.submitReview")(
      submitReview,
      mapError("submitReview"),
    ),

    replyToThread: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) =>
          postComment(target, { text: input.body, parent: { id: Number(input.threadId) } }),
        ),
        mapError("replyToThread"),
      ),

    setThreadResolution: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) =>
          updateComment(target, input.threadId, (comment) =>
            isTask(comment)
              ? { state: input.resolved ? "RESOLVED" : "OPEN" }
              : { threadResolved: input.resolved },
          ),
        ),
        mapError("setThreadResolution"),
      ),

    setReaction: (input) =>
      resolvePullRequest(input).pipe(
        Effect.flatMap((target) =>
          input.subjectId === undefined
            ? Effect.fail(
                failure(
                  "setReaction",
                  "failed",
                  "Bitbucket Data Center takes reactions on comments, not on the description.",
                ),
              )
            : api.request({
                operation: "setReaction",
                method: input.reacted ? "PUT" : "DELETE",
                path: `${target.path.replace("/rest/api/", "/rest/comment-likes/")}/comments/${encodeURIComponent(input.subjectId)}/reactions/${REACTION_EMOTICON[input.content]}`,
              }),
        ),
        Effect.asVoid,
        mapError("setReaction"),
      ),
  };

  return provider;
});
