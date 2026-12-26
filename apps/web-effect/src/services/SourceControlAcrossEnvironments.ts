import { pullRequestAuthenticationSettingsProvider } from "@t3tools/client-runtime/source-control-clients";
import {
  mergePullRequestLists,
  type AssignableProject,
  type PullRequestHostRead,
  pullRequestProjectQueries,
  rememberPullRequestHosts,
  resetPullRequestHosts,
} from "@t3tools/client-runtime/pull-request-list-merge";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListInput, PullRequestListResult } from "@t3tools/contracts/pullRequest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { failureReason } from "../lib/failureReason.ts";
import * as Environments from "./Environments.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
import { makeQueryStore } from "./connection/cacheStore.ts";
import {
  pullRequestListQueryKey,
  pullRequestListQueryPersistence,
} from "./pullRequestListQueryCache.ts";
import { issueListPersistence, issueListQueryKey } from "./issueListQueryCache.ts";
import * as SourceControlApi from "./SourceControlApi.ts";

export interface Answer<A> {
  readonly environmentId: EnvironmentId;
  readonly value: A;
}

/**
 * apps/web's groupIssues: a repository's failure shows once, from the first environment to report
 * it. That one environment can fail a repository's scopes separately (a fork and its upstream).
 */
export function issueListErrors(
  answers: ReadonlyArray<
    Answer<{ readonly errors: ReadonlyArray<SourceControlApi.ListedIssueError> }>
  >,
): ReadonlyArray<SourceControlApi.ListedIssueError> {
  const reported = new Map<string, EnvironmentId>();
  return answers.flatMap(({ environmentId, value }) =>
    value.errors.filter((error) => {
      const key = `${error.repository ?? error.projectTitle}\n${error.message}`;
      const reportedBy = reported.get(key) ?? environmentId;
      if (reportedBy !== environmentId) return false;
      reported.set(key, environmentId);
      return true;
    }),
  );
}

/**
 * apps/web's mergePullRequestLists over each read's answer: a pull request read by several keeps
 * the first environment's, providers add up, and rows are newest first. Viewers are keyed by
 * machine and host (`${environmentId} ${host}`).
 */
export function mergedListAnswer(
  answers: ReadonlyArray<Answer<SourceControlApi.PullRequestListAnswer>>,
  failed?: SourceControlApi.ListReadFailure,
  waiting: ReadonlyArray<SourceControlApi.ListReadWaiting> = [],
): SourceControlApi.PullRequestListAnswer {
  const merged = mergePullRequestLists(
    answers.map(({ environmentId, value }) => [
      environmentId,
      { ...value, nextCursors: value.nextCursors[environmentId] ?? {} },
    ]),
  );
  const nextCursors: Record<EnvironmentId, Record<string, string>> = {};
  for (const { environmentId, value } of answers) {
    const more = value.nextCursors[environmentId];
    if (more !== undefined && Object.keys(more).length > 0) {
      nextCursors[environmentId] = { ...nextCursors[environmentId], ...more };
    }
  }
  return {
    viewers: merged?.viewers ?? {},
    providers: merged?.providers ?? [],
    entries: merged?.entries ?? [],
    errors: answers.flatMap(({ value }) => value.errors),
    truncated: merged?.truncated ?? false,
    nextCursors,
    refinedProjects: [...(merged?.refinedProjectKeys ?? [])],
    ...(failed === undefined ? {} : { failed }),
    ...(waiting.length === 0 ? {} : { waiting }),
  };
}

/** One machine's issue answer, and whether it came from apps/web's saved list. */
interface SavedIssueAnswer extends Answer<SourceControlApi.IssueListAnswer> {
  readonly saved: boolean;
}

type ListInputOf = Parameters<SourceControlApi.SourceControlApi["Service"]["listPullRequests"]>[0];

// apps/web's UNREACHABLE_PHASES: a project there is read on another machine when one has it.
const UNREACHABLE_PHASES: ReadonlySet<string> = new Set([
  "offline",
  "reconnecting",
  "error",
  "unsupported",
]);

const make = Effect.gen(function* () {
  const primary = yield* SourceControlApi.SourceControlApi;
  const environments = yield* Environments.Environments;
  const services = yield* EnvironmentServices.EnvironmentServices;
  // Hosts without client-runtime's shells (component tests) read every project everywhere.
  const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
  // Hosts without client-runtime's server configs (component tests) read connected machines only.
  const servers = yield* Effect.serviceOption(EnvironmentServers.EnvironmentServers);
  // apps/web's per-query cache; a host that provides none (tests) gets this app's database.
  const queryStore = (yield* EnvironmentQueryStore) ?? (yield* makeQueryStore);
  /** apps/web's hostReads: which hosts each environment could read, for project assignment. */
  const hostReads = yield* Ref.make<ReadonlyMap<EnvironmentId, PullRequestHostRead>>(new Map());
  // The primary (or its stand-in), then the other environments connected now.
  const targets: Effect.Effect<ReadonlyArray<EnvironmentId>> = Effect.zipWith(
    environments.rootId,
    Stream.runHead(environments.entries),
    (root, entries) => [
      root,
      ...(entries._tag === "Some" ? entries.value : [])
        .filter((env) => !env.primary && env.phase === "connected" && env.environmentId !== root)
        .map((env) => env.environmentId),
    ],
  );

  const on = <A>(
    environmentId: EnvironmentId,
    run: (
      api: SourceControlApi.SourceControlApi["Service"],
    ) => Effect.Effect<A, SourceControlApi.SourceControlError>,
  ): Effect.Effect<A, SourceControlApi.SourceControlError> =>
    Effect.flatMap(environments.rootId, (primaryId) =>
      environmentId === primaryId
        ? run(primary)
        : Effect.provide(
            Effect.flatMap(Effect.service(SourceControlApi.SourceControlApi), run),
            services.get(environmentId),
          ),
    );

  /** One pull request or issue: the environment its input names. */
  const byEnvironment =
    <I extends { readonly environmentId: EnvironmentId }, A>(
      op: (
        api: SourceControlApi.SourceControlApi["Service"],
      ) => (input: I) => Effect.Effect<A, SourceControlApi.SourceControlError>,
    ) =>
    (input: I) =>
      on(input.environmentId, (api) => op(api)(input));

  /**
   * apps/web's capable environments for the pull request list: the primary, then every other
   * machine connected now or whose server config is known (kept from an earlier session), so a
   * project only a disconnected machine holds is still read there, and fails there.
   */
  const pullRequestTargets = Effect.fnUntraced(function* (input: {
    readonly environmentId?: EnvironmentId | undefined;
  }) {
    const root = yield* environments.rootId;
    const entries = Option.getOrElse(yield* Stream.runHead(environments.entries), () => []);
    const known = (environmentId: EnvironmentId) =>
      Option.match(servers, {
        onNone: () => Effect.succeed(false),
        onSome: (service) =>
          Effect.map(Stream.runHead(service.config(environmentId)), (config) =>
            Option.exists(config, (value) => value !== null),
          ),
      });
    const others = yield* Effect.filter(
      entries.filter((env) => !env.primary && env.environmentId !== root),
      (env) => (env.phase === "connected" ? Effect.succeed(true) : known(env.environmentId)),
    );
    return {
      entries,
      environmentIds: [root, ...others.map((env) => env.environmentId)].filter(
        (environmentId) =>
          input.environmentId === undefined || input.environmentId === environmentId,
      ),
    };
  });

  /**
   * Every environment's projects, or null while one of them has not loaded its shell. As
   * apps/web's projects and allEnvironmentShellsBootstrapped: a switched-off machine holds none,
   * and one that stopped trying to connect without a shell counts as holding none.
   */
  const projectsOf = (
    entries: ReadonlyArray<Environments.EnvironmentEntry>,
    environmentIds: ReadonlyArray<EnvironmentId>,
  ): Effect.Effect<ReadonlyArray<AssignableProject> | null> =>
    Option.match(shells, {
      onNone: () => Effect.succeed(null),
      onSome: (service) =>
        Effect.map(
          Effect.forEach(environmentIds, (environmentId) => {
            const entry = entries.find((env) => env.environmentId === environmentId);
            if (entry?.enabled === false) return Effect.succeed([]);
            const settled =
              entry !== undefined &&
              entry.phase !== "connected" &&
              entry.phase !== "connecting" &&
              !(entry.phase === "backoff" && (entry.attempt ?? 0) <= 2);
            return Stream.runHead(service.changes(environmentId)).pipe(
              Effect.map((state) =>
                Option.match(
                  Option.flatMap(state, (value) => value.snapshot),
                  {
                    onNone: () => (settled ? [] : null),
                    onSome: (snapshot): ReadonlyArray<AssignableProject> =>
                      snapshot.projects.map((project) => ({
                        id: project.id,
                        environmentId,
                        repositoryIdentity: project.repositoryIdentity ?? null,
                      })),
                  },
                ),
              ),
            );
          }),
          (byEnvironment) =>
            byEnvironment.some((projects) => projects === null)
              ? null
              : byEnvironment.flatMap((projects) => projects ?? []),
        ),
    });

  /**
   * apps/web's environmentQueries: a list across environments reads each project on its one
   * environment, so a repository checked out on two machines is read once, preferring a reachable
   * one. A list scoped to a project, or to a server's projects, reads every environment as asked.
   * Loading more continues only the reads whose environment had more.
   */
  const listQueries = Effect.fnUntraced(function* (
    input: Parameters<SourceControlApi.SourceControlApi["Service"]["listPullRequests"]>[0],
  ) {
    const { entries, environmentIds } = yield* pullRequestTargets({
      environmentId: input.environmentId,
    });
    const plain = environmentIds.map((environmentId) => ({ environmentId }));
    const projects =
      input.projectId !== undefined || input.projectIds !== undefined
        ? null
        : yield* projectsOf(entries, environmentIds);
    const unreachable = new Set(
      entries.flatMap((env) =>
        UNREACHABLE_PHASES.has(env.connectionPhase ?? "") ? [env.environmentId] : [],
      ),
    );
    const queries: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }> =
      projects === null
        ? plain
        : pullRequestProjectQueries(
            projects,
            environmentIds,
            yield* Ref.get(hostReads),
            unreachable,
          );
    const cursors = input.cursors;
    return cursors === undefined
      ? queries
      : queries.filter(({ environmentId }) => cursors[environmentId] !== undefined);
  });

  /** Runs a list on every target; another environment that fails drops out, the primary fails. */
  const fanOut = <A>(
    list: ReadonlyArray<EnvironmentId>,
    run: (
      api: SourceControlApi.SourceControlApi["Service"],
      environmentId: EnvironmentId,
    ) => Effect.Effect<A, SourceControlApi.SourceControlError>,
  ): Effect.Effect<ReadonlyArray<Answer<A>>, SourceControlApi.SourceControlError> =>
    Effect.flatMap(environments.rootId, (primaryId) =>
      Effect.forEach(
        list,
        (environmentId): Effect.Effect<Answer<A> | null, SourceControlApi.SourceControlError> => {
          const attempt = Effect.map(
            on(environmentId, (api) => run(api, environmentId)),
            (value) => ({
              environmentId,
              value,
            }),
          );
          return environmentId === primaryId ? attempt : Effect.orElseSucceed(attempt, () => null);
        },
        { concurrency: "unbounded" },
      ),
    ).pipe(
      Effect.map((answers) => answers.filter((answer): answer is Answer<A> => answer !== null)),
    );

  type ListAnswer = SourceControlApi.PullRequestListAnswer;
  type ListRead =
    | { readonly _tag: "Answered"; readonly answer: Answer<ListAnswer> }
    | {
        readonly _tag: "Failed";
        readonly failure: SourceControlApi.ListReadFailure;
        readonly previous: Option.Option<Answer<ListAnswer>>;
      }
    | { readonly _tag: "Waiting"; readonly waiting: SourceControlApi.ListReadWaiting };

  // apps/web keeps one query per machine and read: its last answer stays shown while it fails,
  // and Retry repeats only the reads that failed or waited.
  const lastAnswers = new Map<string, ListAnswer>();
  const failedReads = new Set<string>();
  const reusable = new Set<string>();

  const persisted = <A>(effect: Effect.Effect<A>) =>
    Effect.provideService(effect, EnvironmentQueryStore, queryStore);

  /** One machine's read of `input`, as its own server takes it. */
  const sentFor = (
    environmentId: EnvironmentId,
    { environmentId: _scope, cursors, ...input }: ListInputOf,
  ): PullRequestListInput => {
    const own = cursors?.[environmentId];
    return own === undefined ? input : { ...input, cursors: own };
  };

  const answerOf = (environmentId: EnvironmentId, result: PullRequestListResult): ListAnswer => {
    const list = SourceControlApi.ownList(environmentId);
    return {
      ...result,
      entries: list.tag(result.entries),
      nextCursors: list.nextCursors(result.nextCursors),
      refinedProjects: result.providers.flatMap((provider) =>
        (provider.projectIds ?? []).map((id) => SourceControlApi.projectRefKey(environmentId, id)),
      ),
    };
  };

  const resultOf = (environmentId: EnvironmentId, answer: ListAnswer): PullRequestListResult => {
    const {
      refinedProjects: _refined,
      failed: _failed,
      waiting: _waiting,
      entries,
      nextCursors,
      ...rest
    } = answer;
    return {
      ...rest,
      entries: entries.map(({ environmentId: _environmentId, ...entry }) => entry),
      nextCursors: nextCursors[environmentId] ?? {},
    };
  };

  /** The read's last answer: this session's, else the one apps/web's per-query cache kept. */
  const previousAnswer = (
    environmentId: EnvironmentId,
    sent: PullRequestListInput,
    key: string,
  ) => {
    const held = lastAnswers.get(key);
    if (held !== undefined) return Effect.succeedSome(held);
    return persisted(
      pullRequestListQueryPersistence.load(environmentId, pullRequestListQueryKey(sent)),
    ).pipe(Effect.map(Option.map((result) => answerOf(environmentId, result))));
  };

  /**
   * client-runtime's environment query for a machine that is not connected: its last answer,
   * else the failure that keeps it away, else, while it is still connecting, a wait.
   */
  const unconnectedRead = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const state = yield* Stream.runHead(environments.connectionState(environmentId)).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
    const failed = (
      message: string | null,
      phase: SourceControlApi.ListReadFailure["phase"],
    ): ListRead => ({
      _tag: "Failed",
      failure: { environmentId, message, phase },
      previous: Option.none(),
    });
    const waiting = (phase: string, attempt: number): ListRead => ({
      _tag: "Waiting",
      waiting: { environmentId, phase, attempt },
    });
    if (state === null) return waiting("connecting", 0);
    switch (state.phase) {
      case "connected":
      case "connecting":
      case "backoff":
        return state.lastFailure === null
          ? waiting(state.phase, state.attempt)
          : failed(failureReason(state.lastFailure), null);
      case "available":
      case "offline":
      case "blocked":
        return state.lastFailure === null
          ? failed(null, state.phase)
          : failed(failureReason(state.lastFailure), null);
    }
  });

  const readList = Effect.fnUntraced(function* (
    query: {
      readonly environmentId: EnvironmentId;
      readonly projectIds?: ReadonlyArray<ProjectId>;
    },
    input: ListInputOf,
    connected: boolean,
  ) {
    const { environmentId } = query;
    const scoped =
      query.projectIds === undefined ? input : { ...input, projectIds: query.projectIds };
    const sent = sentFor(environmentId, scoped);
    const key = `${environmentId}\n${pullRequestListQueryKey(sent)}`;
    const held = lastAnswers.get(key);
    if (reusable.delete(key) && held !== undefined) {
      return { _tag: "Answered", answer: { environmentId, value: held } } satisfies ListRead;
    }
    if (!connected) {
      const previous = yield* previousAnswer(environmentId, sent, key);
      if (Option.isSome(previous)) {
        return {
          _tag: "Answered",
          answer: { environmentId, value: previous.value },
        } satisfies ListRead;
      }
      return yield* unconnectedRead(environmentId);
    }
    return yield* on(environmentId, (api) => api.listPullRequests(scoped)).pipe(
      Effect.tap((value) =>
        Effect.andThen(
          Effect.sync(() => {
            lastAnswers.set(key, value);
            failedReads.delete(key);
          }),
          persisted(
            pullRequestListQueryPersistence.save(
              environmentId,
              pullRequestListQueryKey(sent),
              resultOf(environmentId, value),
            ),
          ),
        ),
      ),
      Effect.map((value): ListRead => ({ _tag: "Answered", answer: { environmentId, value } })),
      Effect.catch((error) =>
        Effect.andThen(
          Effect.sync(() => failedReads.add(key)),
          Effect.map(previousAnswer(environmentId, sent, key), (previous): ListRead => ({
            _tag: "Failed",
            failure: {
              environmentId,
              message: SourceControlApi.describeSourceControlError(error),
              phase: null,
              ...(pullRequestAuthenticationSettingsProvider(error.cause) === undefined
                ? {}
                : { opensSettings: true }),
            },
            previous: Option.map(previous, (value) => ({ environmentId, value })),
          })),
        ),
      ),
    );
  });

  /**
   * apps/web's merged list reads: every machine's rows that answered, a failed one's last rows,
   * the first failure, and the machines still connecting. A list with only such machines waits
   * for one of them, as apps/web's first load does.
   */
  const listPullRequests: SourceControlApi.SourceControlApi["Service"]["listPullRequests"] =
    Effect.fnUntraced(function* (input) {
      const queries = yield* listQueries(input);
      const primaryId = yield* environments.rootId;
      const entries = Option.getOrElse(yield* Stream.runHead(environments.entries), () => []);
      const connected = new Set(
        entries.flatMap((env) => (env.phase === "connected" ? [env.environmentId] : [])),
      );
      const reads = yield* Effect.forEach(
        queries,
        (query) =>
          readList(
            query,
            input,
            query.environmentId === primaryId || connected.has(query.environmentId),
          ),
        { concurrency: "unbounded" },
      );
      const answers = reads.flatMap((read) =>
        read._tag === "Answered"
          ? [read.answer]
          : read._tag === "Failed"
            ? Option.toArray(read.previous)
            : [],
      );
      const failed = reads.flatMap((read) => (read._tag === "Failed" ? [read.failure] : []))[0];
      const waiting = reads.flatMap((read) => (read._tag === "Waiting" ? [read.waiting] : []));
      if (answers.length === 0 && failed === undefined && waiting.length > 0) {
        yield* Stream.runHead(
          Stream.mergeAll(
            waiting.map(({ environmentId }) =>
              environments.connectionState(environmentId).pipe(
                Stream.drop(1),
                Stream.catch(() => Stream.empty),
              ),
            ),
            { concurrency: "unbounded" },
          ),
        );
        return yield* listPullRequests(input);
      }
      const observedAt = yield* Clock.currentTimeMillis;
      yield* Ref.update(hostReads, (hostReadsNow) =>
        rememberPullRequestHosts(
          hostReadsNow,
          answers.map(({ environmentId, value }) => [environmentId, value, observedAt] as const),
        ),
      );
      return mergedListAnswer(answers, failed, waiting);
    });

  /** apps/web's Retry: the next read of each list repeats only the reads that failed or waited. */
  const retryPullRequestLists = Effect.sync(() => {
    reusable.clear();
    for (const key of lastAnswers.keys()) if (!failedReads.has(key)) reusable.add(key);
  });

  /**
   * One machine's issue read. One not connected yet answers with apps/web's saved list for the
   * same read, so the page shows at once after a restart; one connected saves its answer.
   */
  const readIssues = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    input: Parameters<SourceControlApi.SourceControlApi["Service"]["listIssues"]>[0],
    connected: boolean,
  ) {
    const { environmentId: _scope, cursors, ...rest } = input;
    const own = cursors?.[environmentId];
    const key = issueListQueryKey(own === undefined ? rest : { ...rest, cursors: own });
    if (!connected) {
      const saved = yield* persisted(issueListPersistence.load(environmentId, key));
      return Option.map(saved, (result): SavedIssueAnswer => ({
        environmentId,
        value: {
          ...result,
          entries: SourceControlApi.ownList(environmentId).tag(result.entries),
          errors: [],
          nextCursors: {},
          scopes: SourceControlApi.ownList(environmentId).tag(result.scopes ?? []),
        },
        saved: true,
      }));
    }
    const value = yield* on(environmentId, (api) => api.listIssues(input));
    yield* persisted(
      issueListPersistence.save(environmentId, key, {
        viewers: value.viewers,
        trackers: value.trackers,
        entries: value.entries.map(({ environmentId: _environmentId, ...entry }) => entry),
        errors: value.errors.map(({ repository: _repository, ...error }) => error),
        nextCursors: value.nextCursors[environmentId] ?? {},
        scopes: value.scopes.map(({ environmentId: _environmentId, ...scope }) => scope),
      }),
    );
    return Option.some<SavedIssueAnswer>({ environmentId, value, saved: false });
  });

  const listIssues: SourceControlApi.SourceControlApi["Service"]["listIssues"] = Effect.fnUntraced(
    function* (input) {
      const primaryId = yield* environments.rootId;
      const { entries: phases, environmentIds } = yield* pullRequestTargets({
        environmentId: input.environmentId,
      });
      const connected = new Set(
        phases.flatMap((env) => (env.phase === "connected" ? [env.environmentId] : [])),
      );
      const reads = yield* Effect.forEach(
        environmentIds.filter(
          (environmentId) =>
            input.cursors === undefined || input.cursors[environmentId] !== undefined,
        ),
        (environmentId) => {
          const read = readIssues(
            environmentId,
            input,
            environmentId === primaryId || connected.has(environmentId),
          );
          // Another environment that fails drops out; the primary fails the list.
          return environmentId === primaryId
            ? read
            : Effect.orElseSucceed(read, () => Option.none<SavedIssueAnswer>());
        },
        { concurrency: "unbounded" },
      );
      // apps/web's groupIssues: a saved list can be weeks old, so it adds nothing to a scope
      // another environment answered, and its scopes are not offered to the filters.
      const scopeKey = ({
        host,
        scope,
      }: {
        readonly host?: string | undefined;
        readonly scope: string;
      }) => `${host ?? ""} ${scope}`.toLowerCase();
      const fresh = reads.flatMap((read) =>
        Option.isSome(read) && !read.value.saved ? [read.value] : [],
      );
      const answered = new Set(
        fresh.flatMap(({ value }) =>
          (value.scopes.length > 0 ? value.scopes : value.entries).map(scopeKey),
        ),
      );
      const answers = reads.flatMap(
        (read): ReadonlyArray<Answer<SourceControlApi.IssueListAnswer>> => {
          if (Option.isNone(read)) return [];
          const { environmentId, value, saved } = read.value;
          return saved
            ? [
                {
                  environmentId,
                  value: {
                    ...value,
                    entries: value.entries.filter((entry) => !answered.has(scopeKey(entry))),
                    scopes: [],
                  },
                },
              ]
            : [{ environmentId, value }];
        },
      );
      const seen = new Set<string>();
      const trackers = new Set<string>();
      return {
        viewers: Object.assign({}, ...answers.toReversed().map(({ value }) => value.viewers)),
        trackers: answers
          .flatMap(({ value }) => value.trackers)
          .filter((tracker) => {
            const key = JSON.stringify([tracker.tracker, tracker.host]);
            return !trackers.has(key) && trackers.add(key);
          }),
        entries: answers.flatMap(({ value }) =>
          value.entries.filter((entry) => {
            const key = JSON.stringify([entry.tracker, entry.host, entry.scope, entry.key]);
            return !seen.has(key) && seen.add(key);
          }),
        ),
        errors: issueListErrors(answers),
        nextCursors: Object.assign({}, ...answers.map(({ value }) => value.nextCursors)),
        scopes: answers.flatMap(({ value }) => value.scopes),
      };
    },
  );

  const pullRequestListStats: SourceControlApi.SourceControlApi["Service"]["pullRequestListStats"] =
    Effect.fnUntraced(function* ({ refs }) {
      const groups = new Map<EnvironmentId, Array<(typeof refs)[number]>>();
      for (const ref of refs)
        groups.set(ref.environmentId, [...(groups.get(ref.environmentId) ?? []), ref]);
      const answers = yield* fanOut([...groups.keys()], (api, environmentId) =>
        api.pullRequestListStats({ refs: groups.get(environmentId) ?? [] }),
      );
      return { stats: answers.flatMap(({ value }) => value.stats) };
    });

  const pullRequestRefreshes: Stream.Stream<number> = Stream.unwrap(
    Effect.map(Effect.all([targets, environments.rootId]), ([list, primaryId]) =>
      Stream.mergeAll(
        list.map((environmentId) =>
          environmentId === primaryId
            ? primary.pullRequestRefreshes
            : Stream.unwrap(
                Effect.map(
                  Effect.service(SourceControlApi.SourceControlApi),
                  (api) => api.pullRequestRefreshes,
                ),
              ).pipe(
                Stream.provide(services.get(environmentId)),
                Stream.catch(() => Stream.empty),
              ),
        ),
        { concurrency: "unbounded" },
      ),
    ),
  );

  return SourceControlApi.SourceControlApi.of({
    listEnvironmentIds: Effect.fnUntraced(function* (input) {
      const queries = yield* listQueries(input);
      return [...new Set(queries.map(({ environmentId }) => environmentId))];
    }),
    listPullRequests,
    retryPullRequestLists,
    pullRequestListStats,
    listIssues,
    pullRequestRefreshes,
    pullRequestRefreshesFor: (reference) =>
      Stream.unwrap(
        Effect.map(environments.rootId, (primaryId) =>
          reference.environmentId === primaryId
            ? primary.pullRequestRefreshesFor(reference)
            : Stream.unwrap(
                Effect.map(Effect.service(SourceControlApi.SourceControlApi), (api) =>
                  api.pullRequestRefreshesFor(reference),
                ),
              ).pipe(
                Stream.provide(services.get(reference.environmentId)),
                Stream.catch(() => Stream.empty),
              ),
        ),
      ),
    pullRequestFilterOptions: byEnvironment((api) => api.pullRequestFilterOptions),
    pullRequestDetail: byEnvironment((api) => api.pullRequestDetail),
    pullRequestActivity: byEnvironment((api) => api.pullRequestActivity),
    pullRequestArtifacts: byEnvironment((api) => api.pullRequestArtifacts),
    pullRequestDiff: byEnvironment((api) => api.pullRequestDiff),
    pullRequestFilesViewed: byEnvironment((api) => api.pullRequestFilesViewed),
    pullRequestDiffFileContents: byEnvironment((api) => api.pullRequestDiffFileContents),
    pullRequestPreview: byEnvironment((api) => api.pullRequestPreview),
    pullRequestChangeBreakdown: byEnvironment((api) => api.pullRequestChangeBreakdown),
    setPullRequestFilesViewed: byEnvironment((api) => api.setPullRequestFilesViewed),
    pullRequestLinkedThreads: byEnvironment((api) => api.pullRequestLinkedThreads),
    pullRequestThreadComments: byEnvironment((api) => api.pullRequestThreadComments),
    runPullRequestAction: byEnvironment((api) => api.runPullRequestAction),
    updatePullRequest: byEnvironment((api) => api.updatePullRequest),
    commentOnPullRequest: byEnvironment((api) => api.commentOnPullRequest),
    updatePullRequestComment: byEnvironment((api) => api.updatePullRequestComment),
    submitPullRequestReview: byEnvironment((api) => api.submitPullRequestReview),
    replyToPullRequestThread: byEnvironment((api) => api.replyToPullRequestThread),
    setPullRequestThreadResolution: byEnvironment((api) => api.setPullRequestThreadResolution),
    setPullRequestReaction: byEnvironment((api) => api.setPullRequestReaction),
    pullRequestReviewerCandidates: byEnvironment((api) => api.pullRequestReviewerCandidates),
    requestPullRequestReviewers: byEnvironment((api) => api.requestPullRequestReviewers),
    pullRequestLabelCandidates: byEnvironment((api) => api.pullRequestLabelCandidates),
    setPullRequestLabels: byEnvironment((api) => api.setPullRequestLabels),
    // apps/web's refresh forgets which hosts each environment could read.
    invalidatePullRequests: Effect.fnUntraced(function* (input) {
      yield* Ref.update(hostReads, resetPullRequestHosts);
      return yield* on(input.environmentId, (api) => api.invalidatePullRequests(input));
    }),
    issueDetail: byEnvironment((api) => api.issueDetail),
    issueSummaries: byEnvironment((api) => api.issueSummaries),
    issueComments: byEnvironment((api) => api.issueComments),
    issueTemplates: byEnvironment((api) => api.issueTemplates),
    issueTrackers: byEnvironment((api) => api.issueTrackers),
    issueCandidates: byEnvironment((api) => api.issueCandidates),
    createIssue: byEnvironment((api) => api.createIssue),
    commentOnIssue: byEnvironment((api) => api.commentOnIssue),
    updateIssue: byEnvironment((api) => api.updateIssue),
    setIssueState: byEnvironment((api) => api.setIssueState),
    reactToIssue: byEnvironment((api) => api.reactToIssue),
    linkIssueToThread: byEnvironment((api) => api.linkIssueToThread),
    pullRequestStack: byEnvironment((api) => api.pullRequestStack),
    defaultBranchRefs: byEnvironment((api) => api.defaultBranchRefs),
    pullRequestReviewGuide: byEnvironment((api) => api.pullRequestReviewGuide),
    reviewGuidesEnabled: byEnvironment((api) => api.reviewGuidesEnabled),
    generatePullRequestReviewGuide: byEnvironment((api) => api.generatePullRequestReviewGuide),
    resolvePullRequest: byEnvironment((api) => api.resolvePullRequest),
    preparePullRequestCheckout: byEnvironment((api) => api.preparePullRequestCheckout),
    runStackedAction: byEnvironment((api) => api.runStackedAction),
    linkPullRequestToThread: byEnvironment((api) => api.linkPullRequestToThread),
    // An issue is a tracker's, not one machine's: every environment's threads that link it.
    issueLinkedThreads: Effect.fnUntraced(function* (input) {
      const answers = yield* fanOut(yield* targets, (api) => api.issueLinkedThreads(input));
      return { threads: answers.flatMap(({ value }) => value.threads) };
    }),
  });
});

/**
 * The primary's SourceControlApi widened to every connected environment, as apps/web's pull
 * request and issue pages are: lists merge every environment's answer (a pull request reachable
 * from two keeps the first, the primary's), and an operation on one pull request or issue goes to
 * the environment its input names.
 */
export const layer = Layer.effect(SourceControlApi.SourceControlApi, make);
