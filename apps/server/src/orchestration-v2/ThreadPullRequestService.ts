import {
  CommandId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type PullRequestSummary,
  type RunId,
  type ThreadId,
  ThreadLinkedPullRequest,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { makeLinkedThreadsChangeDetector } from "../pullRequest/linkedThreads.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import * as Orchestrator from "./Orchestrator.ts";

class ThreadPullRequestServiceV2 extends Context.Service<
  ThreadPullRequestServiceV2,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadPullRequestService/ThreadPullRequestServiceV2") {}

function samePullRequest(
  left: ThreadLinkedPullRequest | null | undefined,
  right: ThreadLinkedPullRequest | null,
): boolean {
  if (left == null || right === null) return left == null && right === null;
  return (
    left.projectId === right.projectId &&
    left.repository.toLowerCase() === right.repository.toLowerCase() &&
    left.number === right.number &&
    left.url === right.url
  );
}

function pullRequestPredatesThread(
  pullRequest: Pick<PullRequestSummary, "state" | "closedAt" | "mergedAt">,
  createdAt: DateTime.Utc,
): boolean {
  const terminalAt =
    pullRequest.state === "merged"
      ? pullRequest.mergedAt
      : pullRequest.state === "closed"
        ? pullRequest.closedAt
        : null;
  return terminalAt != null && Date.parse(terminalAt) < DateTime.toEpochMillis(createdAt);
}

const resolveProjectForPullRequestDiscovery = Effect.fn(
  "ThreadPullRequestServiceV2.resolveProject",
)(function* (
  project: OrchestrationProjectShell,
  repositoryIdentities: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
  options?: { readonly refresh?: boolean },
) {
  // Post-turn discovery refreshes 15-minute identity caches because agents may add remotes.
  const repositoryIdentity = yield* repositoryIdentities.resolve(project.workspaceRoot, {
    refresh: options?.refresh ?? false,
  });
  return {
    project: { ...project, repositoryIdentity },
    repository: sourceControlDefinitions.repositorySelector(repositoryIdentity),
  };
});

const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

function projectWorkspaceMatchesSnapshot(
  currentProject: Option.Option<Pick<OrchestrationProjectShell, "workspaceRoot">>,
  expectedWorkspaceRoot: string,
): boolean {
  return (
    Option.isSome(currentProject) && currentProject.value.workspaceRoot === expectedWorkspaceRoot
  );
}

function threadMatchesPullRequestSnapshot(
  currentThread: Pick<
    OrchestrationV2ThreadShell,
    | "archivedAt"
    | "deletedAt"
    | "projectId"
    | "branch"
    | "worktreePath"
    | "linkedPullRequest"
    | "branchPullRequest"
  > | null,
  expectedThread: Pick<
    OrchestrationV2ThreadShell,
    "branch" | "worktreePath" | "linkedPullRequest" | "branchPullRequest"
  >,
  expectedProjectId: ProjectId,
): boolean {
  return (
    currentThread !== null &&
    currentThread.archivedAt === null &&
    currentThread.deletedAt === null &&
    currentThread.projectId === expectedProjectId &&
    currentThread.branch === expectedThread.branch &&
    currentThread.worktreePath === expectedThread.worktreePath &&
    threadPullRequestLinksEqual(
      currentThread.linkedPullRequest ?? null,
      expectedThread.linkedPullRequest ?? null,
    ) &&
    threadPullRequestLinksEqual(
      currentThread.branchPullRequest ?? null,
      expectedThread.branchPullRequest ?? null,
    )
  );
}

const BACKFILL_ATTEMPTS = 5;
const BACKFILL_THREADS = 64;
const REPOSITORY_LOOKUP_CONCURRENCY = 4;

interface RefreshRequest {
  readonly threadId: ThreadId | null;
  readonly refresh: boolean;
  readonly backfill?: boolean;
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projectionStore = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const git = yield* GitManager.GitManager;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const pendingBackfill = new Map<ThreadId, number>();
  const noPullRequestRechecks = makeNoPullRequestRechecks();

  const finishBackfill = (threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>) => {
    for (const thread of threads) pendingBackfill.delete(thread.id);
  };
  const failBackfill = (threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>) => {
    for (const thread of threads) {
      const remaining = pendingBackfill.get(thread.id);
      if (remaining === undefined) continue;
      if (remaining <= 1) pendingBackfill.delete(thread.id);
      else pendingBackfill.set(thread.id, remaining - 1);
    }
  };

  // Subagents refresh after their own runs, so sweeps can skip their payloads.
  const readThreadSnapshot = ({ threadId, backfill }: RefreshRequest) =>
    orchestrator.getPullRequestSnapshot(
      threadId === null
        ? { excludeSubagents: true, unsettledOnly: !(backfill || pendingBackfill.size > 0) }
        : { threadId },
    );

  // The tracked repositories a thread changed each have their own branch, so an open pull
  // request there is linked like one the thread opened. Only a thread's own events ask: the
  // sweep would query the host for every repository of every thread each minute.
  const linkRepositoryPullRequests = Effect.fn(
    "ThreadPullRequestServiceV2.linkRepositoryPullRequests",
    { attributes: routineSpan },
  )(function* (
    thread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "worktreePath" | "branch" | "archivedAt" | "pullRequests" | "linkedPullRequest"
    >,
    project: OrchestrationProjectShell,
    refresh: boolean,
  ) {
    const tracked = project.trackedFolders ?? [];
    if (tracked.length === 0 || thread.archivedAt !== null) return;
    const { checkpointScopes } = yield* orchestrator.getThreadRecords(thread.id, [
      "checkpointScopes",
    ]);
    const cwds = new Set(
      checkpointScopes.flatMap((scope) =>
        typeof scope.repositoryPath === "string" &&
        tracked.some((folder) => folder.path === scope.repositoryPath)
          ? [scope.cwd]
          : [],
      ),
    );
    yield* Effect.forEach(
      cwds,
      (cwd) =>
        Effect.gen(function* () {
          const local = yield* git.localStatus({ cwd });
          if (!local.isRepo || local.refName === null || local.isDefaultRef) return;
          // A worktree thread's repositories are on its branch. A scope recorded before the
          // thread moved still names the shared checkout, whose branch is someone else's.
          if (thread.worktreePath !== null && local.refName !== thread.branch) return;
          const detected = yield* git.branchPullRequest(
            { cwd, branch: local.refName },
            { refresh, confirmTerminal: false },
          );
          if (detected === null || detected.state !== "open") return;
          const parsed = sourceControlDefinitions.parseChangeRequestUrl(detected.url)?.link;
          const key = parsed && normalizeThreadPullRequestKey({ ...parsed, url: detected.url });
          // A link the user removed from a stack stays as a tombstone and is not added back.
          if (
            key === undefined ||
            threadPullRequestsOf(thread).some((link) => threadPullRequestKeysEqual(link, key))
          ) {
            return;
          }
          const uuid = yield* random.uuidV4();
          yield* orchestrator.dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make(`server:thread-repository-pull-request:${thread.id}:${uuid}`),
            threadId: thread.id,
            ...key,
            url: detected.url,
            source: "created",
          });
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("repository pull request lookup failed", {
                threadId: thread.id,
                cwd,
                cause: Cause.pretty(cause),
              }),
          ),
        ),
      { concurrency: REPOSITORY_LOOKUP_CONCURRENCY, discard: true },
    );
  });

  const synchronize = Effect.fn("ThreadPullRequestServiceV2.synchronize")(function* (
    request: RefreshRequest,
  ) {
    const { threads: snapshotThreads, snapshotSequence } = yield* readThreadSnapshot(request);
    const requested =
      request.threadId === null
        ? undefined
        : snapshotThreads.find((thread) => thread.id === request.threadId);
    // A thread without a branch can still link pull requests from its tracked folders.
    const projectShells =
      request.threadId === null
        ? yield* projectStore.listShells()
        : requested?.archivedAt === null
          ? yield* projectStore.listShells({ projectIds: [requested.projectId] })
          : [];
    const projects = new Map(projectShells.map((project) => [project.id, project]));
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (request.backfill) {
      // Nothing records a lookup that found no pull request, so every start repeats this.
      // Only the most recently updated threads are read; older ones wait for their own events.
      const candidates = snapshotThreads.filter(
        (thread) =>
          thread.archivedAt === null &&
          thread.branch !== null &&
          (thread.settledOverride === "settled" || thread.settledAt !== null) &&
          thread.branchPullRequest == null,
      );
      const recent = candidates
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
        )
        .slice(0, BACKFILL_THREADS);
      for (const thread of recent) {
        pendingBackfill.set(thread.id, BACKFILL_ATTEMPTS);
      }
    }
    const visibleThreadIds = new Set(
      snapshotThreads.filter((thread) => thread.branch !== null).map((thread) => thread.id),
    );
    const checkedIds = request.threadId === null ? [...pendingBackfill.keys()] : [request.threadId];
    for (const threadId of checkedIds) {
      if (!visibleThreadIds.has(threadId)) pendingBackfill.delete(threadId);
    }
    const threads = snapshotThreads.filter(
      (thread) =>
        thread.archivedAt === null &&
        ((thread.settledOverride !== "settled" && thread.settledAt === null) ||
          request.threadId !== null ||
          pendingBackfill.has(thread.id)) &&
        (thread.branch !== null || thread.branchPullRequest != null),
    );
    // Threads whose worktree is gone fall back to the project root, so they share its lookup.
    // A worktree folder can outlive its .git, and git there fails with not_a_repository.
    // An unreadable .git keeps the worktree rather than failing the whole group.
    const lookupCwds = new Map<ThreadId, string | null>();
    yield* Effect.forEach(
      threads,
      (thread) =>
        Effect.gen(function* () {
          const project = projects.get(thread.projectId);
          const cwd =
            thread.worktreePath !== null &&
            (yield* fileSystem
              .exists(path.join(thread.worktreePath, ".git"))
              .pipe(Effect.orElseSucceed(() => true)))
              ? thread.worktreePath
              : (project?.workspaceRoot ?? null);
          lookupCwds.set(thread.id, cwd);
        }),
      { concurrency: 32, discard: true },
    );
    const groups = Map.groupBy(threads, (thread) =>
      JSON.stringify([thread.projectId, lookupCwds.get(thread.id), thread.branch]),
    );

    // A thread's own events and a backfill read at once; only scheduled sweeps wait.
    const scheduled = new Map(
      request.threadId !== null
        ? []
        : [...groups].filter(
            ([, group]) =>
              group[0]!.branch !== null &&
              group.every(
                (thread) => thread.branchPullRequest == null && !pendingBackfill.has(thread.id),
              ),
          ),
    );
    const scheduledLookups = noPullRequestRechecks.select(
      nowMs,
      Array.from(scheduled, ([key, group]) => ({
        key,
        activityAtMs: Math.max(...group.map((thread) => DateTime.toEpochMillis(thread.updatedAt))),
      })),
    );

    yield* Effect.forEach(
      groups,
      ([key, group]) =>
        Effect.gen(function* () {
          const first = group[0]!;
          const project = projects.get(first.projectId);
          if (project === undefined) return finishBackfill(group);
          if (scheduled.has(key) && !scheduledLookups.has(key)) return;
          const { project: resolvedProject, repository } =
            yield* resolveProjectForPullRequestDiscovery(project, repositoryIdentities, {
              refresh: request.refresh,
            });
          if (first.branch !== null && repository === null) return finishBackfill(group);
          const cwd = lookupCwds.get(first.id) ?? project.workspaceRoot;
          // A detected PR is confirmed against fresh git state before it is saved.
          const detected =
            first.branch === null
              ? null
              : yield* git.branchPullRequest(
                  { cwd, branch: first.branch },
                  { refresh: request.refresh, confirmTerminal: false },
                );
          if (first.branch !== null) noPullRequestRechecks.record(key, nowMs, detected !== null);
          if (
            detected !== null &&
            !GitManager.branchPullRequestMatchesRepository(
              detected,
              resolvedProject.repositoryIdentity,
            )
          ) {
            return finishBackfill(group);
          }
          const detectedReference =
            detected !== null && repository !== null
              ? {
                  projectId: project.id,
                  repository,
                  number: detected.number,
                  url: detected.url,
                }
              : null;

          // Only a new association is refused: a thread keeps a PR it already saved, and a PR the
          // user checked out stays with the threads made for it, however long ago it closed.
          const isHistoricalFor = (thread: (typeof group)[number]) =>
            detected !== null &&
            pullRequestPredatesThread(detected, thread.createdAt) &&
            !samePullRequest(thread.branchPullRequest, detectedReference);
          const dropsHistorical =
            detected !== null &&
            first.branch !== null &&
            group.some(isHistoricalFor) &&
            !(yield* git.checkedOutPullRequest({ cwd, branch: first.branch, url: detected.url }));

          const plans = yield* Effect.forEach(group, (thread) =>
            Effect.gen(function* () {
              let branchPullRequest =
                dropsHistorical && isHistoricalFor(thread) ? null : detectedReference;
              if (
                branchPullRequest === null &&
                thread.branch !== null &&
                thread.worktreePath === null &&
                thread.branchPullRequest != null
              ) {
                const previous = yield* pullRequests.summary(thread.branchPullRequest, {
                  recoverTransientFailure: false,
                });
                if (
                  previous.headBranch === thread.branch &&
                  (previous.state === "merged" || previous.state === "closed")
                ) {
                  branchPullRequest = thread.branchPullRequest;
                }
              }

              let replacement: ThreadLinkedPullRequest | undefined;
              if (
                (thread.pullRequests ?? []).length === 0 &&
                thread.linkedPullRequest != null &&
                detected?.state === "open" &&
                detectedReference !== null &&
                !samePullRequest(thread.linkedPullRequest, detectedReference)
              ) {
                const linked = yield* pullRequests.summary(thread.linkedPullRequest, {
                  recoverTransientFailure: false,
                });
                if (linked.state === "merged" || linked.state === "closed") {
                  replacement = detectedReference;
                }
              }
              if (
                samePullRequest(thread.branchPullRequest, branchPullRequest) &&
                replacement === undefined
              ) {
                pendingBackfill.delete(thread.id);
                return null;
              }
              return { thread, branchPullRequest, replacement };
            }).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning("thread pull request discovery failed", {
                    threadId: thread.id,
                    cause: Cause.pretty(cause),
                  }).pipe(
                    Effect.tap(() => Effect.sync(() => failBackfill([thread]))),
                    Effect.as(null),
                  ),
              ),
            ),
          );
          const updates = plans.filter((plan) => plan !== null);
          if (updates.length === 0) return;

          if (detected !== null && first.branch !== null) {
            const current = yield* git.branchPullRequest(
              { cwd, branch: first.branch },
              { freshGitState: true },
            );
            const currentIdentity = yield* repositoryIdentities.resolve(project.workspaceRoot, {
              refresh: true,
            });
            if (
              current === null ||
              current.number !== detected.number ||
              current.url !== detected.url ||
              current.state !== detected.state ||
              current.repositoryKey !== detected.repositoryKey ||
              !GitManager.branchPullRequestMatchesRepository(current, currentIdentity)
            ) {
              return failBackfill(updates.map((update) => update.thread));
            }
          }

          yield* Effect.forEach(
            updates,
            ({ thread, branchPullRequest, replacement }) =>
              Effect.gen(function* () {
                // Discovery yields to network I/O; recheck project and thread at commit to skip stale updates.
                const currentProject = yield* projectStore.getShell(project.id);
                if (!projectWorkspaceMatchesSnapshot(currentProject, project.workspaceRoot)) {
                  return failBackfill([thread]);
                }
                if (Option.isSome(projectionStore)) {
                  const currentThread = yield* projectionStore.value.getThreadShell(thread.id);
                  if (!threadMatchesPullRequestSnapshot(currentThread, thread, project.id)) {
                    return failBackfill([thread]);
                  }
                }
                const uuid = yield* random.uuidV4();
                yield* orchestrator.dispatch({
                  type: "thread.pull-request.sync",
                  commandId: CommandId.make(`server:thread-pull-request:${thread.id}:${uuid}`),
                  threadId: thread.id,
                  projectId: project.id,
                  snapshotSequence,
                  expected: {
                    workspaceRoot: project.workspaceRoot,
                    branch: thread.branch,
                    worktreePath: thread.worktreePath,
                    linkedPullRequest: thread.linkedPullRequest ?? null,
                    branchPullRequest: thread.branchPullRequest ?? null,
                  },
                  branchPullRequest,
                  ...(replacement === undefined ? {} : { linkedPullRequest: replacement }),
                });
                pendingBackfill.delete(thread.id);
              }).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logWarning("thread pull request update failed", {
                      threadId: thread.id,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.tap(() => Effect.sync(() => failBackfill([thread])))),
                ),
              ),
            { discard: true },
          );
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("thread branch pull request lookup failed", {
                threadIds: group.map((thread) => thread.id),
                cause: Cause.pretty(cause),
              }).pipe(Effect.tap(() => Effect.sync(() => failBackfill(group)))),
          ),
        ),
      // Batch concurrent branch lookups into one GitHub GraphQL document.
      { concurrency: 32, discard: true },
    );

    const requestedProject =
      requested === undefined ? undefined : projects.get(requested.projectId);
    if (requested !== undefined && requestedProject !== undefined) {
      yield* linkRepositoryPullRequests(requested, requestedProject, request.refresh).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("repository pull request discovery failed", {
              threadId: requested.id,
              cause: Cause.pretty(cause),
            }),
        ),
      );
    }
    if (request.threadId === null) noPullRequestRechecks.retain(groups);
  });

  // At most one queued request per thread, so a turn end's events share one lookup.
  // A request after that lookup starts queues another, so later host changes are still read.
  const queuedThreadRequests = new Map<ThreadId, { threadId: ThreadId; refresh: boolean }>();

  const worker = yield* makeDrainableWorker((request: RefreshRequest) =>
    Effect.suspend(() => {
      if (request.threadId !== null) queuedThreadRequests.delete(request.threadId);
      return synchronize(request);
    }).pipe(
      Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("thread pull request refresh failed", {
            cause: Cause.pretty(cause),
          }),
      ),
    ),
  );

  const enqueueThread = (threadId: ThreadId, refresh: boolean) =>
    Effect.suspend(() => {
      const queued = queuedThreadRequests.get(threadId);
      if (queued !== undefined) {
        queued.refresh ||= refresh;
        return Effect.void;
      }
      const request = { threadId, refresh };
      queuedThreadRequests.set(threadId, request);
      return worker.enqueue(request);
    });

  const linkedThreadsChange = makeLinkedThreadsChangeDetector();
  // A running linked thread can reorder its answers on every event, so reorders refresh readers at
  // most once per 10s, the cadence clients used to poll at.
  const linkedThreadReorders = yield* Queue.dropping<void>(1);

  const notifyLinkedThreads = (event: OrchestrationV2DomainEvent) => {
    switch (linkedThreadsChange(event)) {
      case "changed":
        return pullRequests.notifyLinkedThreadsChanged;
      case "reordered":
        return Queue.offer(linkedThreadReorders, undefined).pipe(Effect.asVoid);
      case null:
        return Effect.void;
    }
  };

  const processEvent = (event: OrchestrationV2DomainEvent) =>
    Effect.andThen(notifyLinkedThreads(event), refreshForEvent(event));

  const pendingFinalizationWaits = yield* FiberMap.make<ThreadId, void, never>();

  const enqueueAfterFinalization = (threadId: ThreadId, runId: RunId) =>
    // RunCheckoutReconciler writes branch changes inside checkpoint.capture finalization; wait so
    // discovery snapshots the reconciled branch instead of racing and failing optimistic checks.
    FiberMap.run(
      pendingFinalizationWaits,
      threadId,
      orchestrator.awaitRunFinalization(runId).pipe(Effect.andThen(enqueueThread(threadId, true))),
    );

  const refreshForEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "thread.created":
      case "thread.unarchived":
      case "thread.metadata-updated":
        return enqueueThread(event.threadId, false);
      case "thread.unsettled":
        return enqueueThread(event.threadId, true);
      case "checkpoint.captured": {
        const runId = event.payload?.runId ?? event.runId;
        return runId != null
          ? enqueueAfterFinalization(event.threadId, runId)
          : enqueueThread(event.threadId, true);
      }
      case "run.updated":
        if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "cancelled" ||
          event.payload.status === "interrupted"
        ) {
          return enqueueAfterFinalization(event.threadId, event.payload.id);
        }
        break;
    }
    return Effect.void;
  };

  const start: ThreadPullRequestServiceV2["Service"]["start"] = Effect.fn(
    "ThreadPullRequestServiceV2.start",
  )(function* () {
    yield* forkParked(Stream.runForEach(orchestrator.streamDomainEvents, processEvent));
    yield* forkParked(
      Queue.take(linkedThreadReorders).pipe(
        Effect.andThen(pullRequests.notifyLinkedThreadsChanged),
        Effect.andThen(Effect.sleep("10 seconds")),
        Effect.forever,
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        yield* worker.enqueue({ threadId: null, refresh: false, backfill: true });
        yield* worker.drain;
        yield* Effect.gen(function* () {
          // The sweep only catches pull requests opened outside a turn, which
          // nobody sees without a client. Thread events still refresh headless work.
          if (!(yield* backgroundPolicy.shouldRunOpportunisticWork)) return;
          yield* worker.enqueue({ threadId: null, refresh: false });
          yield* worker.drain;
        }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.delay("1 minute"));
      }).pipe(Effect.asVoid),
    );
  });

  const drain = Effect.gen(function* () {
    yield* FiberMap.awaitEmpty(pendingFinalizationWaits);
    yield* worker.drain;
    yield* FiberMap.awaitEmpty(pendingFinalizationWaits);
    yield* worker.drain;
  });

  return { start, drain } satisfies ThreadPullRequestServiceV2["Service"];
});
