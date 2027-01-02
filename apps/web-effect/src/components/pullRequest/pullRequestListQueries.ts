import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import {
  boundPullRequestFilters,
  combinePullRequestFilters,
  parsePullRequestQuery,
} from "@t3tools/client-runtime/pull-request-query";
import { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestInvolvement,
  PullRequestFilterOptions,
  PullRequestListFilters,
  PullRequestListState,
  PullRequestProviderSummary,
  PullRequestReferenceSigil,
} from "@t3tools/contracts/pullRequest";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { mergePullRequestLists } from "@t3tools/client-runtime/pull-request-list-merge";

import { restorePullRequestListAnswers } from "../../services/pullRequestListCache.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { PullRequestRefArgs, pullRequestRefKey, toPullRequestRef } from "./pullRequestRef.ts";
import { ChecksFilter, DraftFilter, ReviewFilter } from "./pullRequestsRoute.ts";

/** What the host reads take: the list's filters, with the chosen server's projects resolved. */
export const ListArgs = Schema.Struct({
  state: PullRequestListState,
  involvement: PullRequestInvolvement,
  draft: DraftFilter,
  review: ReviewFilter,
  checks: ChecksFilter,
  author: Schema.String,
  labels: Schema.Array(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  host: Schema.String,
  query: Schema.String,
  /** The one environment the list reads; null reads every environment. */
  server: Schema.NullOr(EnvironmentId),
  /** The chosen server's projects, which narrow the list to it. */
  serverProjects: Schema.Array(ProjectId),
  /** With every server read, the machines connected now: one that connects later is read too. */
  connected: Schema.Array(EnvironmentId),
});
export type ListArgs = typeof ListArgs.Type;

export const Partitions = Schema.Struct({
  authored: Schema.Array(SourceControlApi.ListedPullRequest),
  reviewing: Schema.Array(SourceControlApi.ListedPullRequest),
});
export type Partitions = typeof Partitions.Type;

const ListPage = Schema.Struct({
  /** The query text the hosts were asked, so rows held for another one can be told apart. */
  query: Schema.String,
  entries: Schema.Array(SourceControlApi.ListedPullRequest),
  viewers: Schema.Record(Schema.String, Schema.String),
  providers: Schema.Array(PullRequestProviderSummary),
  refinedProjects: Schema.optional(Schema.Array(Schema.String)),
  errors: Schema.Array(Schema.String),
  /** The first machine whose read failed while others answered. */
  failed: Schema.optional(SourceControlApi.ListReadFailure),
  /** Machines still connecting, whose reads wait. */
  waiting: Schema.optional(Schema.Array(SourceControlApi.ListReadWaiting)),
  nextCursors: SourceControlApi.EnvironmentCursors,
  truncated: Schema.Boolean,
});
export type ListPage = typeof ListPage.Type;

/** A first page and its partitions as last answered, which a cold load shows until the hosts answer. */
const RestoredList = Schema.Struct({
  page: Schema.NullOr(ListPage),
  partitions: Schema.NullOr(Partitions),
});
export type RestoredList = typeof RestoredList.Type;

/** The kept first page and partitions for these filters, or null. */
export class RestoredPullRequestList extends Query.Service<RestoredPullRequestList>()(
  "pullRequests/RestoredPullRequestList",
  {
    args: { filters: ListArgs },
    success: Schema.NullOr(RestoredList),
    error: Schema.Never,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ filters }) =>
        Effect.map(api.listEnvironmentIds(listInput(filters, null)), (environmentIds) =>
          restoredList(filters, environmentIds),
        );
    }),
  );
}

export function listFilters(args: ListArgs): PullRequestListFilters {
  const parsed = parsePullRequestQuery(args.query);
  // apps/web: a typed qualifier wins over the menu's value; labels from both apply.
  return boundPullRequestFilters(
    combinePullRequestFilters(
      // apps/web's menuFilters order.
      {
        ...(args.draft === "all" ? {} : { draft: args.draft }),
        ...(args.review === "all" ? {} : { review: args.review }),
        ...(args.checks === "all" ? {} : { checks: args.checks }),
        ...(args.author.length === 0 ? {} : { author: args.author }),
        ...(args.labels.length === 0 ? {} : { labels: args.labels.map((label) => [label]) }),
      },
      parsed.filters,
    ),
  );
}

/** apps/web's PAGE_SIZE: one page per host read. */
const PAGE_SIZE = 99;

function listInput(
  args: ListArgs,
  cursors: SourceControlApi.EnvironmentCursors | null,
  involvement: PullRequestInvolvement = args.involvement,
): Parameters<SourceControlApi.SourceControlApi["Service"]["listPullRequests"]>[0] {
  const text = parsePullRequestQuery(args.query).text;
  const filters = boundPullRequestFilters(listFilters(args));
  // apps/web's field order, which names its cold-start snapshots (`listScopeKey`).
  return {
    state: args.state,
    involvement,
    limit: PAGE_SIZE,
    ...(args.projectId === null ? {} : { projectId: args.projectId }),
    // A chosen server narrows the list to its projects; one with none lists nothing.
    ...(args.projectId === null && args.server !== null
      ? { environmentId: args.server, projectIds: args.serverProjects.slice(0, 100) }
      : {}),
    ...(args.host === "" ? {} : { host: args.host }),
    ...(Object.keys(filters).length === 0 ? {} : { filters }),
    ...(text.length === 0 ? {} : { query: text }),
    ...(cursors === null ? {} : { cursors }),
  };
}

/**
 * apps/web's restoredPullRequestList for an unsearched list: the kept first page of each machine
 * the list reads now, merged as live answers are, with its authored and review-requested
 * partitions. A machine saved in the scope that the list no longer reads is left out.
 */
export const restoredList = (
  args: ListArgs,
  environmentIds: ReadonlyArray<EnvironmentId>,
): RestoredList | null => {
  if (args.query.length > 0) return null;
  const { environmentId: _environmentId, cursors: _cursors, ...input } = listInput(args, null);
  // apps/web's restorePullRequestList: merged as live answers are, and answers kept before the
  // projects were reassigned between machines can overlap.
  const restore = (involvement: PullRequestInvolvement) => {
    const answers = restorePullRequestListAnswers({ ...input, involvement }, environmentIds);
    const merged = mergePullRequestLists(answers);
    if (merged === null) return null;
    const seen = new Set<string>();
    const entries = merged.entries.filter((entry) => {
      const key = `${entry.host}:${entry.repository}#${entry.number}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { answers, merged, entries };
  };
  const main = restore(input.involvement ?? args.involvement);
  if (main === null) return null;
  const authored = restore("authored");
  const reviewing = restore("reviewing");
  return {
    page: {
      query: "",
      entries: main.entries,
      viewers: main.merged.viewers,
      providers: main.merged.providers,
      refinedProjects: [...main.merged.refinedProjectKeys],
      errors: [],
      nextCursors: {},
      truncated: main.merged.truncated,
    },
    partitions:
      args.involvement === "all" && authored !== null && reviewing !== null
        ? { authored: authored.entries, reviewing: reviewing.entries }
        : null,
  };
};

export const PullRequestListTag = Query.Tag("pullRequests/list");

export class ListPullRequests extends Query.InfiniteService<ListPullRequests>()(
  "pullRequests/ListPullRequests",
  {
    args: { filters: ListArgs },
    page: ListPage,
    items: (page) => page.entries,
    key: (entry) => pullRequestRefKey(entry),
    error: SourceControlApi.SourceControlError,
    cursor: SourceControlApi.EnvironmentCursors,
    next: (page) =>
      Object.keys(page.nextCursors).length > 0 ? Option.some(page.nextCursors) : Option.none(),
    staleTime: "30 seconds",
    tags: [PullRequestListTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ filters }, cursor) => {
        const cursors = Option.getOrNull(cursor);
        return api.listPullRequests(listInput(filters, cursors)).pipe(
          Effect.map((result): ListPage => ({
            query: filters.query,
            entries: result.entries,
            viewers: result.viewers,
            providers: result.providers,
            refinedProjects: result.refinedProjects ?? [],
            errors: result.errors.map((e) => `${e.projectTitle}: ${e.message}`),
            ...(result.failed === undefined ? {} : { failed: result.failed }),
            ...(result.waiting === undefined ? {} : { waiting: result.waiting }),
            nextCursors: result.nextCursors,
            truncated: result.truncated,
          })),
        );
      };
    }),
  );
}

/**
 * apps/web's partition reads: an unsearched "everyone" list also reads the viewer's authored and
 * review-requested pull requests, which a single recency-ordered page can leave out. They run
 * after the main list answers, so its rows reach the screen first. The list shows no partitions
 * while they fail.
 */
export class ListPullRequestPartitions extends Query.Service<ListPullRequestPartitions>()(
  "pullRequests/ListPullRequestPartitions",
  {
    args: { filters: ListArgs },
    success: Partitions,
    error: SourceControlApi.SourceControlError,
    staleTime: "30 seconds",
    tags: [PullRequestListTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ filters }) =>
        Effect.all(
          {
            authored: api.listPullRequests(listInput(filters, null, "authored")),
            reviewing: api.listPullRequests(listInput(filters, null, "reviewing")),
          },
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map(({ authored, reviewing }) => ({
            authored: authored.entries,
            reviewing: reviewing.entries,
          })),
        );
    }),
  );
}

const LineStat = Schema.Struct({
  key: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
});

/** Line counts the list read leaves at zero, read for one page's rows; rows keep zero while it fails. */
export class GetPullRequestStats extends Query.Service<GetPullRequestStats>()(
  "pullRequests/GetPullRequestStats",
  {
    args: { refs: Schema.Array(PullRequestRefArgs) },
    success: Schema.Array(LineStat),
    error: SourceControlApi.SourceControlError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ refs }) => {
        const byRepositoryNumber = new Map(
          refs.map((ref) => [`${ref.environmentId}:${ref.repository}#${ref.number}`, ref] as const),
        );
        return api.pullRequestListStats({ refs: refs.map(toPullRequestRef) }).pipe(
          Effect.map((result) =>
            result.stats.map((stat) => ({
              key: pullRequestRefKey({
                environmentId: stat.environmentId,
                host:
                  byRepositoryNumber.get(`${stat.environmentId}:${stat.repository}#${stat.number}`)
                    ?.host ?? "",
                repository: stat.repository,
                number: stat.number,
              }),
              additions: stat.additions,
              deletions: stat.deletions,
            })),
          ),
        );
      };
    }),
  );
}

export const entryRef = (entry: SourceControlApi.ListedPullRequest): PullRequestRefArgs => ({
  environmentId: entry.environmentId,
  projectId: entry.projectId,
  host: entry.host,
  repository: entry.repository,
  number: entry.number,
});

/** The rows whose line counts the host left out. */
export const missingStats = (
  entries: ReadonlyArray<SourceControlApi.ListedPullRequest>,
): ReadonlyArray<PullRequestRefArgs> => {
  const seen = new Set<string>();
  return entries
    .filter((entry) => {
      const key = pullRequestRefKey(entry);
      if (entry.additions !== 0 || entry.deletions !== 0 || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 500)
    .map(entryRef);
};

/**
 * apps/web's refreshFromHost: each environment drops its host cache first, so the list read
 * again from its first page is the hosts' current answer rather than the cached one.
 */
/**
 * apps/web's Retry, and its read of a machine that finished connecting: repeats only the reads
 * that failed or waited, keeping the others' answers.
 */
export class RetryPullRequestList extends Command.Service<RetryPullRequestList>()(
  "pullRequests/RetryPullRequestList",
  { args: {}, success: Component.Noop, invalidates: () => [PullRequestListTag] },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return () => Effect.as(api.retryPullRequestLists, Component.noop);
    }),
  );
}

/** Reads the list again after its server refreshed the hosts' data, as apps/web's refreshTrigger. */
export class ReloadPullRequestList extends Command.Service<ReloadPullRequestList>()(
  "pullRequests/ReloadPullRequestList",
  { args: {}, success: Component.Noop, invalidates: () => [PullRequestListTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
}

export class RefreshPullRequests extends Command.Service<RefreshPullRequests>()(
  "pullRequests/RefreshPullRequests",
  {
    args: { environmentIds: Schema.Array(EnvironmentId) },
    success: Component.Noop,
    invalidates: () => [PullRequestListTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ environmentIds }) =>
        Effect.forEach(
          environmentIds,
          // A host that can't drop its cache still gets the re-read, as apps/web's does.
          (environmentId) => Effect.ignore(api.invalidatePullRequests({ environmentId })),
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.as(Component.noop));
    }),
  );
}

/**
 * apps/web's composer `#` source: one project's pull requests in every state, or the hosts'
 * answer to a text query. Numbers filter the unqueried list locally, so typing digits reads the
 * cache instead of the hosts.
 */
export class ListMentionablePullRequests extends Query.Service<ListMentionablePullRequests>()(
  "pullRequests/ListMentionablePullRequests",
  {
    args: { environmentId: EnvironmentId, projectId: ProjectId, query: Schema.String },
    success: Schema.Array(SourceControlApi.ListedPullRequest),
    error: SourceControlApi.SourceControlError,
    staleTime: "5 minutes",
    idleTimeToLive: "30 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ environmentId, projectId, query }) =>
        api
          .listPullRequests({
            state: "all",
            involvement: "all",
            environmentId,
            projectId,
            limit: PAGE_SIZE,
            ...(query.length === 0 ? {} : { query }),
          })
          .pipe(Effect.map((result) => result.entries));
    }),
  );
}

/**
 * apps/web's PullRequestMarkdownTextarea search: one repository's users for `@`, or its issues and
 * change requests for `#` and GitLab's `!`, searched on the host by what was typed.
 */
export class SearchPullRequestCompletions extends Query.Service<SearchPullRequestCompletions>()(
  "pullRequests/SearchPullRequestCompletions",
  {
    args: {
      environmentId: EnvironmentId,
      projectId: ProjectId,
      sigil: Schema.Literals(["@", ...PullRequestReferenceSigil.literals]),
      query: Schema.String,
    },
    success: PullRequestFilterOptions,
    error: SourceControlApi.SourceControlError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) =>
        ({ environmentId, projectId, sigil, query }) =>
          api.pullRequestFilterOptions({
            environmentId,
            projectId,
            ...(sigil === "@" ? { kind: "authors" } : { kind: "references", sigil }),
            ...(query.length === 0 ? {} : { query }),
          }),
    ),
  );
}

/** The args `ListMentionablePullRequests` takes for a `#` query: digits read the unqueried list. */
export const mentionQueryArgs = (project: ScopedProjectRef, typed: string) => {
  const query = typed.trim();
  return { ...project, query: /^\d*$/.test(query) ? "" : query };
};

/**
 * apps/web's usePullRequestFilterOptions: one environment's authors or labels for the Filters
 * submenus, searched on the host by what was typed in the submenu.
 */
export class GetPullRequestFilterOptions extends Query.Service<GetPullRequestFilterOptions>()(
  "pullRequests/GetPullRequestFilterOptions",
  {
    args: {
      environmentId: EnvironmentId,
      kind: Schema.Literals(["authors", "labels"]),
      query: Schema.String,
      projectId: Schema.NullOr(ProjectId),
      projectIds: Schema.Array(ProjectId),
      host: Schema.String,
    },
    success: PullRequestFilterOptions,
    error: SourceControlApi.SourceControlError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) =>
        ({ environmentId, kind, query, projectId, projectIds, host }) =>
          api.pullRequestFilterOptions({
            environmentId,
            kind,
            ...(query.length === 0 ? {} : { query: query.slice(0, 100) }),
            ...(projectId === null ? {} : { projectId }),
            ...(projectIds.length === 0 ? {} : { projectIds: projectIds.slice(0, 100) }),
            ...(host.length === 0 ? {} : { host }),
          }),
    ),
  );
}
