import {
  mergePullRequestLists,
  type AssignableProject,
  type PullRequestHostRead,
  pullRequestProjectQueries,
  rememberPullRequestHosts,
  resetPullRequestHosts,
} from "@t3tools/client-runtime/pull-request-list-merge";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Environments from "./Environments.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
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
 * the first environment's, providers add up, and rows are newest first. Viewers stay per host,
 * the first environment's.
 */
export function mergedListAnswer(
  answers: ReadonlyArray<Answer<SourceControlApi.PullRequestListAnswer>>,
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
    viewers: Object.assign({}, ...answers.toReversed().map(({ value }) => value.viewers)),
    providers: merged?.providers ?? [],
    entries: merged?.entries ?? [],
    errors: answers.flatMap(({ value }) => value.errors),
    truncated: merged?.truncated ?? false,
    nextCursors,
    refinedProjects: [...(merged?.refinedProjectKeys ?? [])],
  };
}

const make = Effect.gen(function* () {
  const primary = yield* SourceControlApi.SourceControlApi;
  const environments = yield* Environments.Environments;
  const services = yield* EnvironmentServices.EnvironmentServices;
  // Hosts without client-runtime's shells (component tests) read every project everywhere.
  const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
  /** apps/web's hostReads: which hosts each environment could read, for project assignment. */
  const hostReads = yield* Ref.make<ReadonlyMap<EnvironmentId, PullRequestHostRead>>(new Map());
  // The primary (or its stand-in), then the other environments connected now.
  const targets: Effect.Effect<ReadonlyArray<EnvironmentId>> = Effect.flatMap(
    environments.rootId,
    (root) =>
      environments.entries.pipe(
        Stream.runHead,
        Effect.map((entries) => [
          root,
          ...(entries._tag === "Some" ? entries.value : [])
            .filter(
              (env) => !env.primary && env.phase === "connected" && env.environmentId !== root,
            )
            .map((env) => env.environmentId),
        ]),
      ),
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

  /** Every environment a list covers; loading more continues only the ones that had more. */
  const listTargets = (input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly cursors?: SourceControlApi.EnvironmentCursors | undefined;
  }) =>
    Effect.map(targets, (all) =>
      all.filter(
        (environmentId) =>
          (input.environmentId === undefined || input.environmentId === environmentId) &&
          (input.cursors === undefined || input.cursors[environmentId] !== undefined),
      ),
    );

  /** Every environment's projects, or null while one of them has not loaded its shell. */
  const projectsOf = (
    environmentIds: ReadonlyArray<EnvironmentId>,
  ): Effect.Effect<ReadonlyArray<AssignableProject> | null> =>
    Option.match(shells, {
      onNone: () => Effect.succeed(null),
      onSome: (service) =>
        Effect.map(
          Effect.forEach(environmentIds, (environmentId) =>
            Stream.runHead(service.changes(environmentId)).pipe(
              Effect.map((state) =>
                Option.match(
                  Option.flatMap(state, (value) => value.snapshot),
                  {
                    onNone: () => null,
                    onSome: (snapshot): ReadonlyArray<AssignableProject> =>
                      snapshot.projects.map((project) => ({
                        id: project.id,
                        environmentId,
                        repositoryIdentity: project.repositoryIdentity ?? null,
                      })),
                  },
                ),
              ),
            ),
          ),
          (byEnvironment) =>
            byEnvironment.some((projects) => projects === null)
              ? null
              : byEnvironment.flatMap((projects) => projects ?? []),
        ),
    });

  /**
   * apps/web's environmentQueries: a list across environments reads each project on its one
   * environment, so a repository checked out on two machines is read once. A list scoped to a
   * project, or to a server's projects, reads every environment as asked. Loading more continues
   * only the reads whose environment had more.
   */
  const listQueries = Effect.fnUntraced(function* (
    input: Parameters<SourceControlApi.SourceControlApi["Service"]["listPullRequests"]>[0],
  ) {
    const environmentIds = yield* listTargets({ environmentId: input.environmentId });
    const plain = environmentIds.map((environmentId) => ({ environmentId }));
    const projects =
      input.projectId !== undefined || input.projectIds !== undefined
        ? null
        : yield* projectsOf(environmentIds);
    const queries: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }> =
      projects === null
        ? plain
        : pullRequestProjectQueries(projects, environmentIds, yield* Ref.get(hostReads));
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

  const listPullRequests: SourceControlApi.SourceControlApi["Service"]["listPullRequests"] =
    Effect.fnUntraced(function* (input) {
      const queries = yield* listQueries(input);
      const answers = yield* fanOutReads(queries, (api, query) =>
        api.listPullRequests(
          query.projectIds === undefined ? input : { ...input, projectIds: query.projectIds },
        ),
      );
      const observedAt = yield* Clock.currentTimeMillis;
      yield* Ref.update(hostReads, (reads) =>
        rememberPullRequestHosts(
          reads,
          answers.map(({ environmentId, value }) => [environmentId, value, observedAt] as const),
        ),
      );
      return mergedListAnswer(answers);
    });

  /** `fanOut` for one read per query: an environment can take several. */
  const fanOutReads = <Q extends { readonly environmentId: EnvironmentId }, A>(
    queries: ReadonlyArray<Q>,
    run: (
      api: SourceControlApi.SourceControlApi["Service"],
      query: Q,
    ) => Effect.Effect<A, SourceControlApi.SourceControlError>,
  ): Effect.Effect<ReadonlyArray<Answer<A>>, SourceControlApi.SourceControlError> =>
    Effect.flatMap(environments.rootId, (primaryId) =>
      Effect.forEach(
        queries,
        (query): Effect.Effect<Answer<A> | null, SourceControlApi.SourceControlError> => {
          const attempt = Effect.map(
            on(query.environmentId, (api) => run(api, query)),
            (value) => ({ environmentId: query.environmentId, value }),
          );
          return query.environmentId === primaryId
            ? attempt
            : Effect.orElseSucceed(attempt, () => null);
        },
        { concurrency: "unbounded" },
      ),
    ).pipe(
      Effect.map((answers) => answers.filter((answer): answer is Answer<A> => answer !== null)),
    );

  const listIssues: SourceControlApi.SourceControlApi["Service"]["listIssues"] = Effect.fnUntraced(
    function* (input) {
      const answers = yield* fanOut(yield* listTargets(input), (api) => api.listIssues(input));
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
    pullRequestListStats,
    listIssues,
    pullRequestRefreshes,
    pullRequestFilterOptions: byEnvironment((api) => api.pullRequestFilterOptions),
    pullRequestDetail: byEnvironment((api) => api.pullRequestDetail),
    pullRequestActivity: byEnvironment((api) => api.pullRequestActivity),
    pullRequestDiff: byEnvironment((api) => api.pullRequestDiff),
    pullRequestFilesViewed: byEnvironment((api) => api.pullRequestFilesViewed),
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
    issueComments: byEnvironment((api) => api.issueComments),
    issueTemplates: byEnvironment((api) => api.issueTemplates),
    issueCandidates: byEnvironment((api) => api.issueCandidates),
    createIssue: byEnvironment((api) => api.createIssue),
    commentOnIssue: byEnvironment((api) => api.commentOnIssue),
    updateIssue: byEnvironment((api) => api.updateIssue),
    setIssueState: byEnvironment((api) => api.setIssueState),
    reactToIssue: byEnvironment((api) => api.reactToIssue),
    linkIssueToThread: byEnvironment((api) => api.linkIssueToThread),
    pullRequestStack: byEnvironment((api) => api.pullRequestStack),
    pullRequestReviewGuide: byEnvironment((api) => api.pullRequestReviewGuide),
    reviewGuidesEnabled: byEnvironment((api) => api.reviewGuidesEnabled),
    generatePullRequestReviewGuide: byEnvironment((api) => api.generatePullRequestReviewGuide),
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
