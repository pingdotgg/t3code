import {
  CommandId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type PullRequestSummary,
  type ThreadId,
  type ThreadLinkedPullRequest,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { makeLinkedThreadsChangeDetector } from "../pullRequest/linkedThreads.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import {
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

function pullRequestMatchesProject(
  pullRequest: GitManager.GitBranchPullRequest,
  project: OrchestrationProjectShell,
): boolean {
  return (
    pullRequest.repositoryKey !== null &&
    project.repositoryIdentity != null &&
    sourceControlDefinitions.canonicalRepositoryKey(pullRequest.repositoryKey) ===
      sourceControlDefinitions.canonicalRepositoryKey(project.repositoryIdentity.canonicalKey)
  );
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

function projectWorkspaceMatchesSnapshot(
  currentProject: Option.Option<Pick<OrchestrationProjectShell, "workspaceRoot">>,
  expectedWorkspaceRoot: string,
): boolean {
  return (
    Option.isSome(currentProject) && currentProject.value.workspaceRoot === expectedWorkspaceRoot
  );
}

const BACKFILL_ATTEMPTS = 5;
const BACKFILL_THREADS = 64;
const REPOSITORY_LOOKUP_CONCURRENCY = 4;
const ACTIVE_SWEEP_INTERVAL_MS = 60 * 1_000;
const NO_REMOTE_SWEEP_INTERVAL_MS = 15 * 60 * 1_000;
const NO_PR_RECHECK_MIN_MS = 30 * 60 * 1_000;
const NO_PR_RECHECK_MAX_MS = 24 * 60 * 60 * 1_000;
const NO_PR_RECHECK_IDLE_DIVISOR = 12;

function nextNoPullRequestRecheckAtMs(readAtMs: number, activityAtMs: number): number {
  const linearDueAtMs = Math.ceil(
    (NO_PR_RECHECK_IDLE_DIVISOR * readAtMs - activityAtMs) / (NO_PR_RECHECK_IDLE_DIVISOR - 1),
  );
  return Math.min(
    readAtMs + NO_PR_RECHECK_MAX_MS,
    Math.max(readAtMs + NO_PR_RECHECK_MIN_MS, linearDueAtMs),
  );
}

interface RefreshRequest {
  readonly threadId: ThreadId | null;
  readonly refresh: boolean;
  readonly backfill?: boolean;
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitManager.GitManager;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const pendingBackfill = new Map<ThreadId, number>();
  const noPullRequestRechecks = makeNoPullRequestRechecks();
  const branchRecheckReads = new Map<
    string,
    { readonly readAtMs: number; readonly found: boolean }
  >();
  const noRemoteGroups = new Set<string>();
  const noRemoteProjects = new Set<ProjectId>();
  const sweepScheduleWake = yield* Queue.sliding<void>(1);
  let nextScheduledSweepAtMs: number | null = null;
  let fullSweepDeadlineMs: number | null = null;
  const threadDeadlines = new Map<
    ThreadId,
    { readonly deadlineMs: number; readonly epoch: number }
  >();
  let deadlineEpoch = 0;
  let scheduleVersion = 0;
  const setScheduledSweepAt = (targetMs: number | null) => {
    if (nextScheduledSweepAtMs === targetMs) return;
    nextScheduledSweepAtMs = targetMs;
    scheduleVersion += 1;
    Queue.offerUnsafe(sweepScheduleWake, undefined);
  };
  const recomputeScheduledSweepAt = () => {
    let earliest = fullSweepDeadlineMs;
    for (const entry of threadDeadlines.values()) {
      if (earliest === null || entry.deadlineMs < earliest) {
        earliest = entry.deadlineMs;
      }
    }
    setScheduledSweepAt(earliest);
  };
  const setFullSweepDeadline = (targetMs: number | null, sweepStartEpoch: number) => {
    for (const [id, entry] of threadDeadlines) {
      if (entry.epoch <= sweepStartEpoch) threadDeadlines.delete(id);
    }
    fullSweepDeadlineMs = targetMs;
    recomputeScheduledSweepAt();
  };
  const pullFullSweepDeadlineEarlier = (targetMs: number | null) => {
    if (targetMs === null) return;
    if (fullSweepDeadlineMs === null || targetMs < fullSweepDeadlineMs) {
      fullSweepDeadlineMs = targetMs;
      recomputeScheduledSweepAt();
    }
  };
  const setThreadDeadline = (threadId: ThreadId, targetMs: number | null) => {
    if (targetMs === null) {
      if (!threadDeadlines.delete(threadId)) return;
    } else {
      threadDeadlines.set(threadId, { deadlineMs: targetMs, epoch: ++deadlineEpoch });
    }
    recomputeScheduledSweepAt();
  };
  const clearElapsedDeadlines = (nowMs: number) => {
    if (fullSweepDeadlineMs !== null && fullSweepDeadlineMs <= nowMs) {
      fullSweepDeadlineMs = null;
    }
    for (const [id, entry] of threadDeadlines) {
      if (entry.deadlineMs <= nowMs) threadDeadlines.delete(id);
    }
    recomputeScheduledSweepAt();
  };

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

  const readThreadSnapshot = ({ threadId, backfill }: RefreshRequest) =>
    orchestrator.getPullRequestSnapshot(
      threadId === null ? { unsettledOnly: !(backfill || pendingBackfill.size > 0) } : { threadId },
    );

  // The tracked repositories a thread changed each have their own branch, so an open pull
  // request there is linked like one the thread opened. Only a thread's own events ask: the
  // sweep would query the host for every repository of every thread each minute.
  const linkRepositoryPullRequests = Effect.fn(
    "ThreadPullRequestServiceV2.linkRepositoryPullRequests",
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
          const key = sourceControlDefinitions.parseChangeRequestUrl(detected.url)?.link;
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
            host: key.host,
            repository: key.repository,
            number: key.number,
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
    const sweepStartEpoch = ++deadlineEpoch;
    const [threadSnapshot, projectShells] = yield* Effect.all([
      readThreadSnapshot(request),
      projectStore.listShells(),
    ]);
    // Subagent children refresh after their own runs; sweeping them costs a lookup each per minute.
    const snapshotThreads =
      request.threadId === null
        ? threadSnapshot.threads.filter(
            (thread) => thread.lineage.relationshipToParent !== "subagent",
          )
        : threadSnapshot.threads;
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
    for (const key of scheduledLookups) {
      if (branchRecheckReads.get(key)?.found !== true) {
        branchRecheckReads.set(key, { readAtMs: nowMs, found: false });
      }
    }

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
          if (repository === null) {
            noRemoteProjects.add(project.id);
          } else {
            noRemoteProjects.delete(project.id);
          }
          if (first.branch !== null && repository === null) {
            noRemoteGroups.add(key);
            return finishBackfill(group);
          }
          noRemoteGroups.delete(key);
          const cwd = lookupCwds.get(first.id) ?? project.workspaceRoot;
          // A detected PR is confirmed against fresh git state before it is saved.
          const detected =
            first.branch === null
              ? null
              : yield* git.branchPullRequest(
                  { cwd, branch: first.branch },
                  { refresh: request.refresh, confirmTerminal: false },
                );
          if (first.branch !== null) {
            noPullRequestRechecks.record(key, nowMs, detected !== null);
            branchRecheckReads.set(key, { readAtMs: nowMs, found: detected !== null });
          }
          if (detected !== null && !pullRequestMatchesProject(detected, resolvedProject)) {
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
              !pullRequestMatchesProject(current, {
                ...project,
                repositoryIdentity: currentIdentity,
              })
            ) {
              return failBackfill(updates.map((update) => update.thread));
            }
          }

          yield* Effect.forEach(
            updates,
            ({ thread, branchPullRequest, replacement }) =>
              Effect.gen(function* () {
                // Discovery yields to network I/O; recheck the project at commit to reject deleted projects or changed checkouts.
                const currentProject = yield* projectStore.getShell(project.id);
                if (!projectWorkspaceMatchesSnapshot(currentProject, project.workspaceRoot)) {
                  return failBackfill([thread]);
                }
                const uuid = yield* random.uuidV4();
                yield* orchestrator.dispatch({
                  type: "thread.pull-request.sync",
                  commandId: CommandId.make(`server:thread-pull-request:${thread.id}:${uuid}`),
                  threadId: thread.id,
                  projectId: project.id,
                  snapshotSequence: threadSnapshot.snapshotSequence,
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
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    failBackfill(group);
                    if (
                      group[0]?.branch !== null &&
                      group.every(
                        (thread) =>
                          thread.branchPullRequest == null && !pendingBackfill.has(thread.id),
                      )
                    ) {
                      noPullRequestRechecks.record(key, nowMs, false);
                      branchRecheckReads.set(key, { readAtMs: nowMs, found: false });
                    }
                  }),
                ),
              ),
          ),
        ),
      // Batch concurrent branch lookups into one GitHub GraphQL document.
      { concurrency: 32, discard: true },
    );

    const requested =
      request.threadId === null
        ? undefined
        : snapshotThreads.find((thread) => thread.id === request.threadId);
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
    if (request.threadId === null) {
      noPullRequestRechecks.retain(groups);
      for (const key of branchRecheckReads.keys()) {
        if (!groups.has(key)) branchRecheckReads.delete(key);
      }
      for (const key of noRemoteGroups) {
        if (!groups.has(key)) noRemoteGroups.delete(key);
      }
      const groupProjectIds = new Set(Array.from(groups.values(), (group) => group[0]!.projectId));
      for (const projectId of noRemoteProjects) {
        if (!groupProjectIds.has(projectId)) noRemoteProjects.delete(projectId);
      }
    }

    let nextDeadlineMs: number | null = null;
    const noteDeadline = (atMs: number) => {
      if (nextDeadlineMs === null || atMs < nextDeadlineMs) nextDeadlineMs = atMs;
    };
    if (
      request.threadId === null ? pendingBackfill.size > 0 : pendingBackfill.has(request.threadId)
    ) {
      noteDeadline(nowMs + ACTIVE_SWEEP_INTERVAL_MS);
    }
    for (const [key, group] of groups) {
      const first = group[0]!;
      if (!projects.has(first.projectId)) continue;
      if (
        noRemoteGroups.has(key) ||
        (first.branch !== null && noRemoteProjects.has(first.projectId))
      ) {
        const read = branchRecheckReads.get(key);
        const minRecheckAtMs =
          read !== undefined && !read.found
            ? nextNoPullRequestRecheckAtMs(
                read.readAtMs,
                Math.max(...group.map((thread) => DateTime.toEpochMillis(thread.updatedAt))),
              )
            : nowMs + NO_REMOTE_SWEEP_INTERVAL_MS;
        noteDeadline(Math.max(nowMs + NO_REMOTE_SWEEP_INTERVAL_MS, minRecheckAtMs));
        continue;
      }
      if (
        first.branch === null ||
        group.some((thread) => thread.branchPullRequest != null || pendingBackfill.has(thread.id))
      ) {
        noteDeadline(nowMs + ACTIVE_SWEEP_INTERVAL_MS);
        continue;
      }
      const read = branchRecheckReads.get(key);
      if (read === undefined || read.found) {
        noteDeadline(nowMs + ACTIVE_SWEEP_INTERVAL_MS);
      } else {
        const activityAtMs = Math.max(
          ...group.map((thread) => DateTime.toEpochMillis(thread.updatedAt)),
        );
        noteDeadline(nextNoPullRequestRecheckAtMs(read.readAtMs, activityAtMs));
      }
    }
    const clampedDeadlineMs =
      nextDeadlineMs === null ? null : Math.max(nowMs + ACTIVE_SWEEP_INTERVAL_MS, nextDeadlineMs);
    if (request.threadId === null) {
      setFullSweepDeadline(clampedDeadlineMs, sweepStartEpoch);
    } else {
      setThreadDeadline(request.threadId, clampedDeadlineMs);
    }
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
          }).pipe(
            Effect.andThen(
              request.threadId === null
                ? DateTime.now.pipe(
                    Effect.tap((now) =>
                      Effect.sync(() =>
                        pullFullSweepDeadlineEarlier(
                          DateTime.toEpochMillis(now) + ACTIVE_SWEEP_INTERVAL_MS,
                        ),
                      ),
                    ),
                    Effect.asVoid,
                  )
                : Effect.void,
            ),
          ),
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

  const refreshForEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "thread.created":
      case "thread.unarchived":
      case "thread.metadata-updated":
        return enqueueThread(event.threadId, false);
      case "thread.unsettled":
      case "checkpoint.captured":
        return enqueueThread(event.threadId, true);
      case "thread.archived":
      case "thread.deleted":
        return Effect.sync(() => {
          pendingBackfill.delete(event.threadId);
          setThreadDeadline(event.threadId, null);
        });
      case "run.updated":
        if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "cancelled" ||
          event.payload.status === "interrupted"
        ) {
          return enqueueThread(event.threadId, true);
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
    // Sleep until the earliest branch/PR sweep deadline instead of polling every minute;
    // parks completely (0 wakeups/s) when no unsettled branches or pull requests exist.
    yield* forkParked(
      Effect.gen(function* () {
        yield* worker.enqueue({ threadId: null, refresh: false, backfill: true });
        yield* worker.drain;
        while (true) {
          const version = scheduleVersion;
          const target = nextScheduledSweepAtMs;
          if (target === null) {
            if (scheduleVersion !== version) continue;
            yield* Queue.take(sweepScheduleWake);
            continue;
          }
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const delayMs = target - nowMs;
          if (delayMs > 0) {
            yield* Queue.clear(sweepScheduleWake);
            if (scheduleVersion !== version) continue;
            yield* Queue.take(sweepScheduleWake).pipe(
              Effect.timeoutOption(Duration.millis(delayMs)),
            );
            continue;
          }
          // The sweep only catches pull requests opened outside a turn, which
          // nobody sees without a client. Thread events still refresh headless work.
          if (!(yield* backgroundPolicy.shouldRunOpportunisticWork)) {
            yield* Queue.clear(sweepScheduleWake);
            if (scheduleVersion !== version) continue;
            yield* Effect.raceFirst(
              Queue.take(sweepScheduleWake),
              backgroundPolicy.waitForOpportunisticWork,
            );
            continue;
          }
          clearElapsedDeadlines(Math.max(nowMs, target));
          yield* worker.enqueue({ threadId: null, refresh: false });
          yield* worker.drain;
        }
      }).pipe(Effect.asVoid),
    );
  });

  return { start, drain: worker.drain } satisfies ThreadPullRequestServiceV2["Service"];
});
