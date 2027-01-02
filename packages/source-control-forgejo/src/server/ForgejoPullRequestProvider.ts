import {
  resolvePullRequestAuthorFilter,
  type PullRequestAction,
  type PullRequestCapabilities,
  type PullRequestMergeMethod,
  type PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as ForgejoCli from "./ForgejoCli.ts";
import { parseDiffFileRevisions } from "@t3tools/source-control-core/server/diffFileRevisions";
import { makeLocalMergeabilityReader } from "@t3tools/source-control-core/server/localMergeability";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  PullRequestProviderError,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestSummary,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import {
  ForgejoPullRequest,
  ForgejoRepository,
  ForgejoUser,
  ForgejoComment,
  ForgejoReview,
  ForgejoReviewComment,
  ForgejoCommit,
  ForgejoStatus,
  ForgejoLabel,
  ForgejoReaction,
  ForgejoTimelineEvent,
  FORGEJO_REACTIONS,
  forgejoAutoMergeScheduled,
  forgejoChangeRequest,
  forgejoActor,
  forgejoTeamActor,
  forgejoComment,
  forgejoReview,
  forgejoReviewThread,
  forgejoCommit,
  forgejoChecks,
  forgejoReactions,
} from "./forgejoPullRequestJson.ts";
import {
  addForgejoWipPrefix,
  exceedsForgejoTitleByteLimit,
  FORGEJO_TITLE_MAX_BYTES,
  isForgejoWipTitle,
  stripForgejoWipPrefix,
} from "./forgejoPullRequests.ts";
import { ForgejoBranchStatusChecks, markRequiredForgejoChecks } from "./forgejoRequiredChecks.ts";
import { definition } from "../shared/definition.ts";

const isForgejoCliError = Schema.is(ForgejoCli.ForgejoCliError);

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  viewedFiles: "environment",
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase", "fast-forward"],
  updateMethods: ["merge", "rebase"],
  search: false,
  reactions: true,
  mentions: true,
  referenceSigils: [],
  labels: true,
  // Forgejo's public API has no thread replies or resolution endpoint.
  review: {
    inlineComment: true,
    reply: false,
    resolve: false,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true, searchCandidates: false },
  edit: { changeRequest: true, comment: true },
};
/** Merging, and scheduling or cancelling a merge, need write access; the author's own edits do not. */
const WRITE_ACTIONS: ReadonlySet<PullRequestAction> = new Set([
  "merge",
  "update-branch",
  "enable-auto-merge",
  "disable-auto-merge",
]);
/** Timeline rows read before giving up on finding the latest auto-merge event. */
const TIMELINE_LIMIT = 500;
const USER_SEARCH_LIMIT = 50;
const ForgejoUserSearch = Schema.Struct({
  data: Schema.optional(Schema.NullOr(Schema.Array(ForgejoUser))),
});

const UNAVAILABLE_REQUIREMENT = {
  missing:
    "Install Forgejo CLI (`fj` 0.6 or later) from https://codeberg.org/forgejo-contrib/forgejo-cli or Gitea CLI (`gt` 2.0 or later) from https://gitea.com/gitea/cli to browse Forgejo pull requests.",
  unauthenticated:
    "Authenticate your Forgejo or Gitea server with `fj --host <server-url> auth add-token` on the T3 Code server. If fj is missing or unconfigured for that server, use `gt auth login`. A configured fj account must be repaired with fj.",
};

const repoPath = (input: ProviderRepositoryRef) =>
  `repos/${input.repository.split("/").map(encodeURIComponent).join("/")}`;
const orgPath = (input: ProviderRepositoryRef) =>
  `orgs/${encodeURIComponent(input.repository.split("/").at(-2) ?? "")}`;
const isNoOrg = (e: PullRequestProviderError) =>
  e.reason === "not-found" || (isForgejoCliError(e.cause) && e.cause.reason === "forbidden");
const pullPath = (input: ProviderRepositoryRef & { readonly number: number }) =>
  `${repoPath(input)}/pulls/${input.number}`;
const issuePath = (input: ProviderRepositoryRef & { readonly number: number }) =>
  `${repoPath(input)}/issues/${input.number}`;
// Review IDs differ from the issue-comment IDs used by Forgejo's reactions API.
const reviewCommentId = (review: typeof ForgejoReview.Type) =>
  /#issuecomment-([1-9]\d*)$/.exec(review.html_url ?? "")?.[1];

const decodePullRequest = decodeJsonResult(ForgejoPullRequest);

/** Whether a remote URL points at `repository` on `host`, allowing a sub-path mount and SSH. */
function isRepositoryRemote(url: string, input: ProviderRepositoryRef): boolean {
  const remote = ForgejoCli.parseForgejoRemote(url);
  if (!remote) return false;
  const host = input.host.toLowerCase();
  const path = remote.path.toLowerCase();
  const repository = input.repository.toLowerCase();
  // An SSH port says nothing about the web port; an HTTP port tells instances on one host apart.
  const sameHost = remote.ssh ? remote.hostname === host.split(":")[0] : remote.host === host;
  return sameHost && (path === repository || path.endsWith(`/${repository}`));
}

function forgejoActionSummaryFromPullRequest(
  pr: typeof ForgejoPullRequest.Type,
): ProviderChangeRequestSummary {
  // A state or title PATCH does not recompute conflicts, so "unknown" there would hide a known conflict.
  const { mergeability, ...summary } = forgejoChangeRequest(pr);
  return {
    ...summary,
    ...(mergeability === "unknown" ? {} : { mergeability }),
    additions: pr.additions ?? undefined,
    deletions: pr.deletions ?? undefined,
    ...(pr.head.sha.trim() === "" ? {} : { headSha: pr.head.sha }),
  };
}

/** Only the PATCH reply carries the pull request; merge and update reply with an empty body. */
function forgejoActionSummary(stdout: string): ProviderChangeRequestSummary | undefined {
  const decoded = decodePullRequest(stdout);
  if (Result.isFailure(decoded)) return undefined;
  return forgejoActionSummaryFromPullRequest(decoded.success);
}

export const make = Effect.gen(function* () {
  const cli = yield* ForgejoCli.ForgejoCli;
  const host = yield* SourceControlHost.SourceControlHost;
  const readLocalMergeability = makeLocalMergeabilityReader(host.process);
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new PullRequestProviderError({
      provider: SourceControlProviderKind.make("forgejo"),
      operation,
      reason: "failed",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  const request = (input: ForgejoCli.ForgejoApiInput) =>
    cli.api(input).pipe(
      Effect.mapError(
        (error) =>
          new PullRequestProviderError({
            provider: SourceControlProviderKind.make("forgejo"),
            operation: input.path,
            detail: error.detail,
            cause: error,
            reason:
              error.reason === "missing-cli" || error.reason === "wrong-cli"
                ? "missing-tool"
                : error.reason === "authentication"
                  ? "unauthenticated"
                  : error.reason === "rate-limit"
                    ? "rate-limited"
                    : error.reason === "not-found"
                      ? "not-found"
                      : "failed",
          }),
      ),
    );
  /** A response, and whether its `link` header points at a further page. */
  const readLinked = Effect.fn("ForgejoPullRequestProvider.readLinked")(function* <A>(
    input: ForgejoCli.ForgejoApiInput,
    schema: Schema.Codec<A, unknown, never, never>,
  ) {
    const result = yield* request(input);
    if (result.stdoutTruncated)
      return yield* failure(input.path, "Forgejo response exceeded the output limit.");
    const decoded = decodeJsonResult(schema)(result.stdout);
    if (Result.isFailure(decoded))
      return yield* failure(input.path, "Forgejo returned an invalid response.", decoded.failure);
    const links = /^link:\s*(.*)$/im.exec(result.stderr)?.[1];
    return { value: decoded.success, next: links !== undefined && /rel="?next"?/i.test(links) };
  });
  const read = <A>(
    input: ForgejoCli.ForgejoApiInput,
    schema: Schema.Codec<A, unknown, never, never>,
  ) => readLinked(input, schema).pipe(Effect.map(({ value }) => value));
  const readArray = <A>(
    input: ForgejoCli.ForgejoApiInput,
    schema: Schema.Codec<A, unknown, never, never>,
  ) => read(input, Schema.NullOr(Schema.Array(schema))).pipe(Effect.map((rows) => rows ?? []));
  const readPage = Effect.fn("ForgejoPullRequestProvider.readPage")(function* <A>(
    input: ForgejoCli.ForgejoApiInput,
    schema: Schema.Codec<A, unknown, never, never>,
    index: number,
  ) {
    const result = yield* request({
      ...input,
      path: `${input.path}${input.path.includes("?") ? "&" : "?"}limit=50&page=${index}`,
    });
    if (result.stdoutTruncated)
      return yield* failure(input.path, "Forgejo response exceeded the output limit.");
    const decoded = decodeJsonResult(Schema.NullOr(Schema.Array(schema)))(result.stdout);
    if (Result.isFailure(decoded))
      return yield* failure(input.path, "Forgejo returned an invalid response.", decoded.failure);
    const rows = decoded.success ?? [];
    const links = /^link:\s*(.*)$/im.exec(result.stderr)?.[1];
    return {
      rows,
      more: rows.length > 0 && (links === undefined || /rel="?next"?/i.test(links)),
    };
  });
  // Forgejo's default page limit is 50.
  const page = Effect.fn("ForgejoPullRequestProvider.page")(function* <A>(
    input: ForgejoCli.ForgejoApiInput,
    schema: Schema.Codec<A, unknown, never, never>,
    limit = 500,
  ) {
    const items: A[] = [];
    for (let index = 1; items.length < limit; index++) {
      const { rows, more } = yield* readPage(input, schema, index);
      items.push(...rows);
      if (!more) return { items, truncated: false };
    }
    return { items, truncated: true };
  });
  const write = (input: ForgejoCli.ForgejoApiInput) => request(input).pipe(Effect.asVoid);
  const getPull = (input: ProviderRepositoryRef & { readonly number: number }) =>
    read(
      {
        cwd: input.cwd,
        repository: input.repository,
        host: input.host,
        path: pullPath(input),
      },
      ForgejoPullRequest,
    );
  const getRepo = (input: ProviderRepositoryRef) =>
    read({ ...input, path: repoPath(input) }, ForgejoRepository);
  const getViewer = (input: {
    readonly cwd: string;
    readonly repository?: string;
    readonly host?: string;
  }) => read({ ...input, path: "user" }, ForgejoUser).pipe(Effect.map((user) => user.login));
  const permissions = (
    repo: typeof ForgejoRepository.Type,
    pr: typeof ForgejoPullRequest.Type,
    viewer: string,
  ): PullRequestViewerPermissions => {
    const canWrite = repo.permissions?.push ?? false;
    const canEdit = canWrite || pr.user?.login === viewer;
    const active = !repo.archived;
    return {
      actions: active
        ? CAPABILITIES.actions.filter((action) => (WRITE_ACTIONS.has(action) ? canWrite : canEdit))
        : [],
      comment: active && (!pr.is_locked || canWrite),
      resolve: false,
      verdicts: active
        ? pr.user?.login === viewer
          ? ["comment"]
          : CAPABILITIES.review.verdicts
        : [],
      requestReviewers: active && canEdit,
      labels: active && canWrite,
      updateMethods:
        active && canWrite ? (repo.allow_rebase_update ? ["merge", "rebase"] : ["merge"]) : [],
    };
  };
  const getPermissions = Effect.fn("ForgejoPullRequestProvider.getPermissions")(function* (
    input: ProviderRepositoryRef & { readonly number: number },
  ) {
    const [repo, pr, viewer] = yield* Effect.all(
      [getRepo(input), getPull(input), getViewer(input)],
      { concurrency: 3 },
    );
    return { ...permissions(repo, pr, viewer), headSha: pr.head.sha };
  });
  const readChecks = Effect.fn("ForgejoPullRequestProvider.readChecks")(function* (
    input: ProviderRepositoryRef,
    pr: typeof ForgejoPullRequest.Type,
  ) {
    const branch = read(
      {
        ...input,
        path: `${repoPath(input)}/branches/${pr.base.ref.split("/").map(encodeURIComponent).join("/")}`,
      },
      ForgejoBranchStatusChecks,
    ).pipe(
      Effect.catchTags({
        PullRequestProviderError: (error) => {
          if (
            isForgejoCliError(error.cause) &&
            (error.cause.reason === "forbidden" || error.cause.reason === "not-found")
          ) {
            return Effect.succeed({});
          }
          return Effect.fail(error);
        },
      }),
    );
    const [statuses, policy] = yield* Effect.all(
      [
        page(
          {
            ...input,
            path: `${repoPath(input)}/statuses/${encodeURIComponent(pr.head.sha)}?sort=recentupdate`,
          },
          ForgejoStatus,
        ),
        branch,
      ],
      { concurrency: 2 },
    );
    return markRequiredForgejoChecks(forgejoChecks(statuses.items, pr.html_url), policy);
  });
  /**
   * Forgejo's `mergeable` is false alike for a conflict, a pending or failed conflict check, and a
   * draft, and its API exposes nothing finer. A local merge of the two commits tells a conflict
   * apart; a clean local merge stays unknown, since Forgejo may still refuse to merge. Lists do not
   * fetch, so a page never waits on the network; they reuse what detail reads fetched.
   */
  const changeRequest = Effect.fn("ForgejoPullRequestProvider.changeRequest")(function* (
    input: ProviderRepositoryRef,
    pr: typeof ForgejoPullRequest.Type,
    fetch = true,
  ) {
    const result = forgejoChangeRequest(pr);
    if (result.state !== "open" || result.mergeability !== "unknown") return result;
    const local = yield* readLocalMergeability({
      cwd: input.cwd,
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
      fetchSource: !fetch
        ? undefined
        : host.git.remotes(input.cwd).pipe(
            Effect.flatten,
            Effect.map(({ remotes }) =>
              remotes.find((remote) => isRepositoryRemote(remote.url, input)),
            ),
            Effect.map((remote) =>
              remote === undefined
                ? undefined
                : {
                    url: remote.url,
                    refs: [`refs/pull/${pr.number}/head`, `refs/heads/${pr.base.ref}`],
                  },
            ),
            Effect.orElseSucceed(() => undefined),
          ),
    });
    return local === "conflicting" ? { ...result, mergeability: local } : result;
  });
  /** Undefined when the timeline is too long to reach its end, or the server has none to read. */
  const readAutoMerge = Effect.fn("ForgejoPullRequestProvider.readAutoMerge")(
    function* (input: ProviderRepositoryRef & { readonly number: number }) {
      const { items, truncated } = yield* page(
        { ...input, path: `${issuePath(input)}/timeline` },
        // Forgejo sends null for an event it cannot render, such as a reference to a deleted issue.
        Schema.NullOr(ForgejoTimelineEvent),
        TIMELINE_LIMIT,
      );
      return truncated
        ? undefined
        : forgejoAutoMergeScheduled(items.filter((item) => item !== null));
    },
    Effect.catchTags({
      PullRequestProviderError: (error) =>
        Effect.logWarning("could not read Forgejo auto-merge state", { error }).pipe(
          Effect.as(undefined),
        ),
    }),
  );
  /** Forgejo's merge endpoint both merges and, with `merge_when_checks_succeed`, schedules one. */
  const merge = Effect.fn("ForgejoPullRequestProvider.merge")(function* (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly mergeMethod?: PullRequestMergeMethod | undefined;
      readonly expectedHeadSha?: string | undefined;
    },
    whenChecksSucceed: boolean,
  ) {
    const deleteBranch = (yield* getRepo(input)).default_delete_branch_after_merge ?? false;
    yield* write({
      ...input,
      path: `${pullPath(input)}/merge`,
      method: "POST",
      body: {
        Do:
          input.mergeMethod === "fast-forward"
            ? "fast-forward-only"
            : (input.mergeMethod ?? "merge"),
        delete_branch_after_merge: deleteBranch,
        ...(input.expectedHeadSha === undefined ? {} : { head_commit_id: input.expectedHeadSha }),
        ...(whenChecksSucceed ? { merge_when_checks_succeed: true } : {}),
      },
    }).pipe(
      Effect.catchTags({
        // Forgejo merges before deleting the branch, so a refused deletion still merged.
        PullRequestProviderError: (error) =>
          deleteBranch
            ? getPull(input).pipe(
                Effect.mapError(() => error),
                Effect.flatMap((pr) => (pr.merged ? Effect.void : Effect.fail(error))),
              )
            : Effect.fail(error),
      }),
    );
  });
  const readLabels = Effect.fn("ForgejoPullRequestProvider.readLabels")(function* (
    input: ProviderRepositoryRef,
  ) {
    // A personal owner answers 404 and a token without the organization scope 403.
    const orgLabels = page({ ...input, path: `${orgPath(input)}/labels` }, ForgejoLabel).pipe(
      Effect.catchIf(isNoOrg, () => Effect.succeed({ items: [], truncated: false })),
    );
    const [repo, org] = yield* Effect.all(
      [page({ ...input, path: `${repoPath(input)}/labels` }, ForgejoLabel), orgLabels],
      { concurrency: 2 },
    );
    const all = [...repo.items, ...org.items];
    const items = all.filter((label, i) => all.findIndex((x) => x.name === label.name) === i);
    const orgIds = new Set(org.items.map((label) => label.id));
    return { items, all, orgIds, truncated: repo.truncated || org.truncated };
  });
  const patchPullTitle = (
    input: ProviderRepositoryRef & { readonly number: number },
    title: string,
  ) =>
    request({ ...input, path: pullPath(input), method: "PATCH", body: { title } }).pipe(
      Effect.flatMap((result) => {
        const decoded = decodePullRequest(result.stdout);
        return Result.isSuccess(decoded) ? Effect.succeed(decoded.success) : getPull(input);
      }),
    );
  /** Forgejo has no draft API flag; a title starting with a WIP prefix is the draft. */
  const setDraft = Effect.fn("ForgejoPullRequestProvider.setDraft")(function* (
    input: ProviderRepositoryRef & { readonly number: number },
    draft: boolean,
  ) {
    const pr = yield* getPull(input);
    const isDraft = pr.draft ?? isForgejoWipTitle(pr.title);
    if (draft) {
      if (isDraft) return forgejoActionSummaryFromPullRequest(pr);
      if (isForgejoWipTitle(pr.title)) {
        return yield* failure(
          "draft",
          "This Forgejo server does not treat the WIP title prefix as a draft.",
        );
      }
      const title = addForgejoWipPrefix(pr.title);
      if (exceedsForgejoTitleByteLimit(title)) {
        return yield* failure(
          "draft",
          `Adding the WIP prefix would exceed Forgejo's ${FORGEJO_TITLE_MAX_BYTES}-byte title limit and truncate the title. Shorten the pull request title first.`,
        );
      }
      const updated = yield* patchPullTitle(input, title);
      if (!(updated.draft ?? isForgejoWipTitle(updated.title))) {
        return yield* failure(
          "draft",
          updated.draft === false && isForgejoWipTitle(updated.title)
            ? "This Forgejo server does not treat the WIP title prefix as a draft. Remove the added WIP prefix from the pull request title if unwanted."
            : "Forgejo did not mark this pull request as a draft.",
        );
      }
      return forgejoActionSummaryFromPullRequest(updated);
    }
    let current = pr;
    let patched = false;
    while (current.draft ?? isForgejoWipTitle(current.title)) {
      const title = stripForgejoWipPrefix(current.title);
      if (title === current.title) {
        return yield* failure(
          "ready",
          patched
            ? "Forgejo still marks this pull request as a draft after removing the WIP prefix. Edit the pull request title to remove any remaining server WIP prefix."
            : "Forgejo marks this pull request as a draft with a prefix T3 Code does not recognize. Edit the pull request title to remove the server's WIP prefix.",
        );
      }
      if (title.trim() === "") {
        return yield* failure(
          "ready",
          "Removing the WIP prefix would leave the pull request title empty. Edit the pull request title instead.",
        );
      }
      const updated = yield* patchPullTitle(input, title);
      patched = true;
      if (
        updated.title !== title &&
        updated.title !== title.trim() &&
        (updated.draft ?? isForgejoWipTitle(updated.title))
      ) {
        return yield* failure(
          "ready",
          updated.title === current.title
            ? "Forgejo did not update the pull request title when removing the WIP prefix."
            : "The pull request title changed while removing the WIP prefix and is still a draft. Try again.",
        );
      }
      current = updated;
    }
    return forgejoActionSummaryFromPullRequest(current);
  });
  const unsupported = (operation: string) =>
    Effect.fail(failure(operation, `Forgejo does not expose ${operation} through its API.`));
  const provider: PullRequestProviderApi = {
    kind: SourceControlProviderKind.make("forgejo"),
    capabilities: CAPABILITIES,
    unavailableRequirement: UNAVAILABLE_REQUIREMENT,
    readsPublicHostWithoutCheckout: true,
    getViewer,
    listChangeRequests: Effect.fn("ForgejoPullRequestProvider.listChangeRequests")(
      function* (input) {
        const offset = input.cursor?.delivered ?? 0;
        const rows: Array<typeof ForgejoPullRequest.Type> = [];
        const state = input.state === "merged" ? "closed" : input.state;
        const params = new URLSearchParams({ state, sort: "recentupdate" });
        const filters = input.filters;
        // Several `labels` match a pull request holding any of them but list it once per label it
        // holds, which would throw the row offset off, so one required label is all Forgejo is
        // asked for. The service narrows the rest.
        const single = filters?.labels?.find((group) => group.length === 1)?.[0];
        if (single !== undefined) {
          // The filter is only a narrowing hint, so an unreadable label list just skips it.
          const labels = yield* Effect.catchIf(
            readLabels(input),
            (error) => error.reason !== "unauthenticated",
            () => Effect.void,
          );
          const ids = new Set(
            (labels?.all ?? [])
              .filter((candidate) => candidate.name.toLowerCase() === single.trim().toLowerCase())
              .map((candidate) => candidate.id),
          );
          // A name shared by a repository and an organization label is ambiguous: filter by neither.
          const [id] = ids;
          if (ids.size === 1 && id !== undefined) params.set("labels", String(id));
        }
        if (filters?.author !== undefined)
          params.set("poster", resolvePullRequestAuthorFilter(filters.author, input.viewer));
        const query = { ...input, path: `${repoPath(input)}/pulls?${params}` };
        // Self-hosted servers may cap pages below 50. Establish their actual page size before
        // translating the service's row offset into an API page number.
        const first = yield* readPage(query, Schema.NullOr(ForgejoPullRequest), 1).pipe(
          Effect.catchTags({
            // Forgejo answers a `poster` naming no account with a 400: nobody to list for.
            PullRequestProviderError: (error) =>
              params.has("poster") &&
              isForgejoCliError(error.cause) &&
              error.cause.httpStatus === 400
                ? Effect.succeed(null)
                : Effect.fail(error),
          }),
        );
        if (first === null) return { items: [], truncated: false, continues: false };
        const pageSize = first.rows.length || 50;
        const firstIndex = Math.floor(offset / pageSize) + 1;
        let consumed = 0;
        let more = true;
        // Forgejo has no `merged` list state: `state=closed` returns merged and
        // closed-unmerged rows alike, so rows are filtered by their mapped state and
        // only matching rows count toward the requested limit.
        for (let index = firstIndex; more && rows.length < input.limit; index++) {
          const result =
            index === 1 ? first : yield* readPage(query, Schema.NullOr(ForgejoPullRequest), index);
          const start = index === firstIndex ? offset % pageSize : 0;
          const countBefore = consumed;
          for (const row of result.rows.slice(start)) {
            if (rows.length >= input.limit) break;
            consumed++;
            if (!row) continue;
            if (input.state !== "all" && forgejoChangeRequest(row).state !== input.state) continue;
            rows.push(row);
          }
          more = result.more || result.rows.length - start > consumed - countBefore;
        }
        const items = yield* Effect.forEach(rows, (row) => changeRequest(input, row, false), {
          concurrency: 4,
        });
        return { items, truncated: more, continues: true, cursorAdvance: consumed };
      },
    ),
    getChangeRequestPreview: (input) => getPull(input).pipe(Effect.map(forgejoChangeRequest)),
    getChangeRequestSummary: (input) =>
      getPull(input).pipe(Effect.flatMap((pr) => changeRequest(input, pr))),
    getChangeRequestChecks: Effect.fn("ForgejoPullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const pr = yield* getPull(input);
        return { state: forgejoChangeRequest(pr).state, checks: yield* readChecks(input, pr) };
      },
    ),
    getChangeRequest: Effect.fn("ForgejoPullRequestProvider.getChangeRequest")(function* (input) {
      const [pr, repo, viewer] = yield* Effect.all(
        [getPull(input), getRepo(input), getViewer(input)],
        { concurrency: 3 },
      );
      const [checks, summary, autoMergeEnabled] = yield* Effect.all(
        [
          readChecks(input, pr),
          changeRequest(input, pr),
          forgejoChangeRequest(pr).state === "open" ? readAutoMerge(input) : Effect.undefined,
        ],
        { concurrency: 3 },
      );
      return {
        ...summary,
        ...(autoMergeEnabled === undefined ? {} : { autoMergeEnabled }),
        headSha: pr.head.sha,
        mergeCommitSha: pr.merge_commit_sha || null,
        mergedBy: forgejoActor(pr.merged_by),
        body: pr.body ?? "",
        changedFiles: pr.changed_files ?? 0,
        reviewers: [
          ...(pr.requested_reviewers ?? []).map(forgejoActor),
          ...(pr.requested_reviewers_teams ?? []).map(forgejoTeamActor),
        ].filter((actor) => actor !== null),
        checks,
        baseComparison: !pr.merge_base
          ? "unknown"
          : pr.merge_base === pr.base.sha
            ? "up-to-date"
            : "behind",
        viewerPermissions: permissions(repo, pr, viewer),
        mergeCapabilities: {
          merge: repo.allow_merge_commits ?? true,
          squash: repo.allow_squash_merge ?? true,
          rebase: repo.allow_rebase ?? true,
          // Added in Forgejo 7; older servers cannot fast-forward-only merge.
          "fast-forward": repo.allow_fast_forward_only_merge ?? false,
        },
      } satisfies ProviderChangeRequestDetail;
    }),
    getViewerPermissions: getPermissions,
    getChangeRequestActivity: Effect.fn("ForgejoPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const [comments, reviews, commits, reactions, viewer] = yield* Effect.all(
          [
            // Issue comments ignore page/limit; fetch this unpaginated endpoint once.
            readArray({ ...input, path: `${issuePath(input)}/comments` }, ForgejoComment).pipe(
              Effect.map((items) => ({
                items: items.slice(0, 500),
                truncated: items.length > 500,
              })),
            ),
            page({ ...input, path: `${pullPath(input)}/reviews` }, ForgejoReview),
            // Commit file lists can exceed the output limit on large merges.
            page(
              { ...input, path: `${pullPath(input)}/commits?files=false&verification=false` },
              ForgejoCommit,
            ),
            page({ ...input, path: `${issuePath(input)}/reactions` }, ForgejoReaction),
            getViewer(input),
          ],
          { concurrency: 5 },
        );
        const reviewComments = yield* Effect.forEach(
          reviews.items.filter((review) => review.comments_count > 0 && review.state !== "PENDING"),
          (review) =>
            readArray(
              { ...input, path: `${pullPath(input)}/reviews/${review.id}/comments` },
              ForgejoReviewComment,
            ),
          { concurrency: 4 },
        );
        const allInline = reviewComments.flat();
        const inline = allInline.slice(0, 500);
        const entries = [
          ...comments.items.map((comment) => ({
            comment: forgejoComment(comment),
            reactionId: String(comment.id),
          })),
          ...reviews.items
            .filter((review) => review.state !== "PENDING" && review.state !== "REQUEST_REVIEW")
            .map((review) => ({
              comment: forgejoReview(review),
              reactionId: reviewCommentId(review),
            })),
          ...inline.map((comment) => ({
            comment: {
              ...forgejoComment(comment),
              kind: "review-comment" as const,
              path: comment.path,
            },
            reactionId: String(comment.id),
          })),
        ];
        const enriched = yield* Effect.forEach(
          entries,
          ({ comment, reactionId }) =>
            (reactionId === undefined
              ? Effect.succeed([])
              : readArray(
                  { ...input, path: `${repoPath(input)}/issues/comments/${reactionId}/reactions` },
                  ForgejoReaction,
                )
            ).pipe(
              Effect.map((rows) => ({ ...comment, reactions: forgejoReactions(rows, viewer) })),
            ),
          { concurrency: 4 },
        );
        const byId = new Map(enriched.map((comment) => [comment.id, comment]));
        const timeline = enriched.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
        return {
          comments: timeline,
          commentCount: timeline.length,
          commentsTruncated:
            comments.truncated || reviews.truncated || allInline.length > inline.length,
          // Forgejo groups a review's comments by side and last line, and resolves only the first.
          reviewThreads: reviewComments.flatMap((review) =>
            Object.values(
              Arr.groupBy(
                review.filter((comment) => byId.has(String(comment.id))),
                (comment) =>
                  JSON.stringify([
                    comment.path,
                    comment.position === 0,
                    // Only the commented side has a line; the other is 0.
                    comment.position + comment.original_position + (comment.extra_lines_count ?? 0),
                  ]),
              ),
            ).map((conversation) => ({
              ...forgejoReviewThread(conversation[0]),
              comments: conversation.map(
                (comment) => byId.get(String(comment.id)) ?? forgejoComment(comment),
              ),
            })),
          ),
          commits: commits.items.map(forgejoCommit),
          reactions: forgejoReactions(reactions.items, viewer),
        };
      },
    ),
    getFileRevisions: Effect.fn("ForgejoPullRequestProvider.getFileRevisions")(function* (input) {
      const result = yield* request({ ...input, path: `${pullPath(input)}.diff` });
      if (result.stdoutTruncated) {
        return yield* failure("getFileRevisions", "Forgejo diff exceeded the output limit.");
      }
      const revisions = new Map(parseDiffFileRevisions(result.stdout));
      for (const path of input.paths) {
        if (!revisions.has(path)) revisions.set(path, "");
      }
      return { revisions, complete: true };
    }),
    getDiff: (input) =>
      request({
        ...input,
        path: input.commit
          ? `${repoPath(input)}/git/commits/${encodeURIComponent(input.commit)}.diff`
          : `${pullPath(input)}.diff`,
      }).pipe(
        Effect.map((result) => ({
          patch: result.stdout,
          truncated: result.stdoutTruncated,
          nextCursor: null,
        })),
      ),
    getDiffFileContents: Effect.fn("ForgejoPullRequestProvider.getDiffFileContents")(
      function* (input) {
        const pr = yield* getPull(input);
        const commit = input.commit
          ? yield* read(
              {
                ...input,
                path: `${repoPath(input)}/git/commits/${encodeURIComponent(input.commit)}?files=false&verification=false`,
              },
              ForgejoCommit,
            )
          : null;
        const oldRef = commit ? commit.parents[0]?.sha : pr.merge_base || pr.base.sha;
        const newRef = input.commit ?? pr.head.sha;
        const content = (repository: string, ref: string, path: string) =>
          read(
            {
              ...input,
              repository,
              path: `${repoPath({ ...input, repository })}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
            },
            Schema.Struct({ content: Schema.String, encoding: Schema.Literal("base64") }),
          ).pipe(Effect.map((file) => Buffer.from(file.content, "base64").toString("utf8")));
        const [oldContents, newContents] = yield* Effect.all(
          [
            input.changeType === "new" || !oldRef
              ? Effect.succeed("")
              : content(input.repository, oldRef, input.oldPath),
            input.changeType === "deleted"
              ? Effect.succeed("")
              : content(pr.head.repo?.full_name ?? input.repository, newRef, input.newPath),
          ],
          { concurrency: 2 },
        );
        return { oldContents, newContents };
      },
    ),
    runAction: (input) => {
      switch (input.action) {
        case "merge":
          return merge(input, false);
        case "enable-auto-merge":
          return merge(input, true);
        case "disable-auto-merge":
          return write({ ...input, path: `${pullPath(input)}/merge`, method: "DELETE" });
        case "draft":
          return setDraft(input, true);
        case "ready":
          return setDraft(input, false);
        case "close":
        case "reopen":
          return request({
            ...input,
            path: pullPath(input),
            method: "PATCH",
            body: { state: input.action === "close" ? "closed" : "open" },
          }).pipe(Effect.map((result) => forgejoActionSummary(result.stdout)));
        case "update-branch":
          return write({
            ...input,
            path: `${pullPath(input)}/update?style=${input.updateMethod ?? "merge"}`,
            method: "POST",
          });
        default:
          return unsupported(input.action);
      }
    },
    updateChangeRequest: (input) =>
      write({
        ...input,
        path: pullPath(input),
        method: "PATCH",
        body: {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
        },
      }),
    comment: (input) =>
      write({
        ...input,
        path: `${issuePath(input)}/comments`,
        method: "POST",
        body: { body: input.body },
      }),
    updateComment: (input) =>
      write({
        ...input,
        path: `${repoPath(input)}/issues/comments/${encodeURIComponent(input.commentId)}`,
        method: "PATCH",
        body: { body: input.body },
      }),
    submitReview: Effect.fn("ForgejoPullRequestProvider.submitReview")(function* (input) {
      const pr = yield* getPull(input);
      yield* write({
        ...input,
        path: `${pullPath(input)}/reviews`,
        method: "POST",
        body: {
          event:
            input.verdict === "approve"
              ? "APPROVED"
              : input.verdict === "request-changes"
                ? "REQUEST_CHANGES"
                : "COMMENT",
          body: input.body,
          commit_id: input.expectedHeadSha ?? pr.head.sha,
          comments: input.comments.map((comment) => {
            const position = comment.position;
            const old =
              position.kind === "deleted" ||
              (position.kind === "context" && position.side === "left");
            return {
              path: old ? (comment.oldPath ?? comment.path) : comment.path,
              body: comment.body,
              old_position: old ? position.oldLine : 0,
              new_position: old ? 0 : position.newLine,
            };
          }),
        },
      });
    }),
    listReviewerCandidates: Effect.fn("ForgejoPullRequestProvider.listReviewerCandidates")(
      function* (input) {
        // Unpaginated in Forgejo: paging it returns the full list on every page.
        const [pr, users] = yield* Effect.all(
          [
            getPull(input),
            readArray({ ...input, path: `${repoPath(input)}/assignees` }, ForgejoUser),
          ],
          { concurrency: 2 },
        );
        return {
          candidates: users
            .filter((user) => user.login !== pr.user?.login)
            .flatMap((user) => {
              const actor = forgejoActor(user);
              return actor
                ? [
                    {
                      ...actor,
                      id: user.login,
                      kind: "user" as const,
                      isRequested:
                        pr.requested_reviewers?.some(
                          (reviewer) => reviewer?.login === user.login,
                        ) ?? false,
                    },
                  ]
                : [];
            }),
          truncated: false,
        };
      },
    ),
    setReviewerRequest: (input) =>
      write({
        ...input,
        path: `${pullPath(input)}/requested_reviewers`,
        method: input.requested ? "POST" : "DELETE",
        body: { reviewers: input.reviewers.map((reviewer) => reviewer.id) },
      }),
    listLabelCandidates: Effect.fn("ForgejoPullRequestProvider.listLabelCandidates")(
      function* (input) {
        const [pr, labels] = yield* Effect.all([getPull(input), readLabels(input)], {
          concurrency: 2,
        });
        return {
          candidates: labels.items.map((label) => ({
            name: label.name,
            color: label.color ?? null,
            description: label.description ?? null,
            isApplied: pr.labels?.some((applied) => applied.id === label.id) ?? false,
          })),
          truncated: labels.truncated,
        };
      },
    ),
    listRepositoryLabels: Effect.fn("ForgejoPullRequestProvider.listRepositoryLabels")(
      function* (input) {
        const labels = yield* readLabels(input);
        return {
          items: labels.items.map((label) => ({ name: label.name, color: label.color ?? null })),
          truncated: labels.truncated,
        };
      },
    ),
    searchRepositoryAuthors: Effect.fn("ForgejoPullRequestProvider.searchRepositoryAuthors")(
      function* (input) {
        const query = input.query?.trim() ?? "";
        const actors = (users: ReadonlyArray<typeof ForgejoUser.Type>) =>
          users.flatMap((user) => {
            const actor = forgejoActor(user);
            return actor ? [actor] : [];
          });
        // Before anything is typed the repository's own people stand in; a search reaches
        // contributors from forks, who are never assignable.
        if (query.length === 0) {
          const users = yield* readArray(
            { ...input, path: `${repoPath(input)}/assignees` },
            ForgejoUser,
          );
          return { items: actors(users), truncated: false };
        }
        const found = yield* readLinked(
          {
            ...input,
            path: `users/search?${new URLSearchParams({ q: query, limit: String(USER_SEARCH_LIMIT) })}`,
          },
          ForgejoUserSearch,
        );
        const users = found.value.data ?? [];
        // A server may cap pages below the limit asked for; its `link` header still says more.
        return {
          items: actors(users),
          truncated: found.next || users.length >= USER_SEARCH_LIMIT,
        };
      },
    ),
    setLabels: Effect.fn("ForgejoPullRequestProvider.setLabels")(function* (input) {
      if (!input.applied) {
        const [pr, labels] = yield* Effect.all([getPull(input), readLabels(input)], {
          concurrency: 2,
        });
        const removed = (pr.labels ?? []).filter((label) => input.labels.includes(label.name));
        yield* Effect.forEach(
          removed.filter((label) => !labels.orgIds.has(label.id)),
          (label) =>
            write({ ...input, path: `${issuePath(input)}/labels/${label.id}`, method: "DELETE" }),
          { concurrency: 1 },
        );
        const orgIds = new Set(
          removed.filter((label) => labels.orgIds.has(label.id)).map((label) => label.id),
        );
        if (orgIds.size === 0) return;
        // Forgejo 17 answers 422 to deleting an organization label by id, so only those replace
        // the set, re-read right before the write to keep a concurrent edit's window small.
        const current = yield* getPull(input);
        return yield* write({
          ...input,
          path: `${issuePath(input)}/labels`,
          method: "PUT",
          body: {
            labels: (current.labels ?? [])
              .filter((label) => !orgIds.has(label.id))
              .map((label) => label.id),
          },
        });
      }
      const labels = yield* readLabels(input);
      const selected = labels.items.filter((label) => input.labels.includes(label.name));
      if (selected.length !== input.labels.length)
        return yield* failure("setLabels", "One or more requested labels could not be found.");
      yield* write({
        ...input,
        path: `${issuePath(input)}/labels`,
        method: "POST",
        body: { labels: selected.map((label) => label.id) },
      });
    }),
    setReaction: Effect.fn("ForgejoPullRequestProvider.setReaction")(function* (input) {
      let commentId = input.subjectId;
      if (commentId?.startsWith("review:")) {
        const reviewId = /^review:([1-9]\d*)$/.exec(commentId)?.[1];
        if (!reviewId) return yield* failure("setReaction", "Invalid Forgejo review ID.");
        const review = yield* read(
          { ...input, path: `${pullPath(input)}/reviews/${reviewId}` },
          ForgejoReview,
        );
        commentId = reviewCommentId(review);
        if (!commentId)
          return yield* failure(
            "setReaction",
            "Forgejo did not return a comment ID for this review.",
          );
      }
      if (commentId && !/^[1-9]\d*$/.test(commentId))
        return yield* failure("setReaction", "Invalid Forgejo comment ID.");
      yield* write({
        ...input,
        path: commentId
          ? `${repoPath(input)}/issues/comments/${commentId}/reactions`
          : `${issuePath(input)}/reactions`,
        method: input.reacted ? "POST" : "DELETE",
        body: { content: FORGEJO_REACTIONS[input.content] },
      });
    }),
    replyToThread: () => unsupported("thread replies"),
    setThreadResolution: () => unsupported("thread resolution"),
  };
  return provider;
});
