import {
  mergePullRequestLists,
  type AssignableProject,
  type PullRequestHostRead,
  pullRequestProjectQueries,
  rememberPullRequestHosts,
  resetPullRequestHosts,
} from "@t3tools/client-runtime/pull-request-list-merge";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { failureReason } from "../lib/failureReason.ts";
import * as Environments from "./Environments.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
import { restorePullRequestListAnswers } from "./pullRequestListCache.ts";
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
  };
}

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

  type ListRead =
    | { readonly _tag: "Answered"; readonly answer: Answer<SourceControlApi.PullRequestListAnswer> }
    | { readonly _tag: "Failed"; readonly failure: SourceControlApi.ListReadFailure }
    | { readonly _tag: "Waiting" };

  /**
   * client-runtime's environment query for a machine that is not connected: the answer it kept
   * from its last read, else the failure that keeps it away. One still connecting with no failure
   * yet stays waiting, as apps/web's read does, without holding up the others' rows.
   */
  const unconnectedRead = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    input: Parameters<SourceControlApi.SourceControlApi["Service"]["listPullRequests"]>[0],
  ) {
    const { environmentId: _scope, cursors, ...scope } = input;
    const [kept] =
      cursors === undefined ? restorePullRequestListAnswers(scope, [environmentId]) : [];
    if (kept !== undefined) {
      const [, result] = kept;
      const answer: SourceControlApi.PullRequestListAnswer = {
        ...result,
        entries: result.entries.map((entry) => ({ ...entry, environmentId })),
        nextCursors: {},
        refinedProjects: result.providers.flatMap((provider) =>
          (provider.projectIds ?? []).map((id) =>
            SourceControlApi.projectRefKey(environmentId, id),
          ),
        ),
      };
      return { _tag: "Answered", answer: { environmentId, value: answer } } satisfies ListRead;
    }
    const state = yield* Stream.runHead(environments.connectionState(environmentId)).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
    if (state === null) return { _tag: "Waiting" } satisfies ListRead;
    const failed = (
      message: string | null,
      phase: SourceControlApi.ListReadFailure["phase"],
    ): ListRead => ({ _tag: "Failed", failure: { environmentId, message, phase } });
    switch (state.phase) {
      case "connected":
      case "connecting":
      case "backoff":
        return state.lastFailure === null
          ? ({ _tag: "Waiting" } satisfies ListRead)
          : failed(failureReason(state.lastFailure), null);
      case "available":
      case "offline":
      case "blocked":
        return state.lastFailure === null
          ? failed(null, state.phase)
          : failed(failureReason(state.lastFailure), null);
    }
  });

  /**
   * apps/web's merged list reads: every machine's rows that answered, and the first failure among
   * the others. The primary's failure still fails the list, which keeps the rows loaded before.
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
        (query): Effect.Effect<ListRead, SourceControlApi.SourceControlError> => {
          const sent =
            query.projectIds === undefined ? input : { ...input, projectIds: query.projectIds };
          if (query.environmentId !== primaryId && !connected.has(query.environmentId)) {
            return unconnectedRead(query.environmentId, sent);
          }
          const attempt = Effect.map(
            on(query.environmentId, (api) => api.listPullRequests(sent)),
            (value): ListRead => ({
              _tag: "Answered",
              answer: { environmentId: query.environmentId, value },
            }),
          );
          return query.environmentId === primaryId
            ? attempt
            : Effect.catch(attempt, (error) =>
                Effect.succeed<ListRead>({
                  _tag: "Failed",
                  failure: {
                    environmentId: query.environmentId,
                    message: SourceControlApi.describeSourceControlError(error),
                    phase: null,
                  },
                }),
              );
        },
        { concurrency: "unbounded" },
      );
      const answers = reads.flatMap((read) => (read._tag === "Answered" ? [read.answer] : []));
      const failed = reads.find((read) => read._tag === "Failed");
      const observedAt = yield* Clock.currentTimeMillis;
      yield* Ref.update(hostReads, (hostReadsNow) =>
        rememberPullRequestHosts(
          hostReadsNow,
          answers.map(({ environmentId, value }) => [environmentId, value, observedAt] as const),
        ),
      );
      return mergedListAnswer(answers, failed?._tag === "Failed" ? failed.failure : undefined);
    });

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
