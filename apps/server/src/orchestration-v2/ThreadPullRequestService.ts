import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadLinkedPullRequest } from "@t3tools/contracts/threadPullRequest";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { makeLinkedThreadsChangeDetector } from "../pullRequest/linkedThreads.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import {
  threadPullRequestKeyOf,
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
  const repositoryIdentity = yield* repositoryIdentities
    .resolve(project.workspaceRoot, { refresh: options?.refresh ?? false })
    .pipe(Effect.orElseSucceed(() => null));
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

interface RefreshRequest {
  readonly threadId: ThreadId | null;
  readonly refresh: boolean;
  readonly backfill?: boolean;
  /** Checks only the thread's tracked repositories, not its own branch. */
  readonly repositoriesOnly?: boolean;
  /** Set when the thread's turn just ended: its agent may have switched the project folder's branch. */
  readonly turnStartedAt?: DateTime.Utc | null;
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
  const rateLimits = yield* SourceControlRateLimit.SourceControlRateLimit;
  const pendingBackfill = new Map<ThreadId, number>();
  const noPullRequestRechecks = makeNoPullRequestRechecks();
  const lastHostKeys = new Map<ProjectId, string>();
  let hostSlots = new Map<string, number>();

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
        ? {
            excludeSubagents: true,
            settled: backfill
              ? { recent: BACKFILL_THREADS }
              : pendingBackfill.size > 0
                ? { threadIds: [...pendingBackfill.keys()] }
                : "none",
          }
        : { threadId },
    );

  // Tracked repositories checked out in a thread's own worktrees have their own branch, so an
  // open pull request there is linked like one the thread opened. Shared project checkouts
  // (cwd === repositoryPath) are skipped because another thread or user can move them at any time.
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
        scope.cwd !== scope.repositoryPath &&
        tracked.some((folder) => folder.path === scope.repositoryPath)
          ? [scope.cwd]
          : [],
      ),
    );
    yield* Effect.forEach(
      cwds,
      (cwd) =>
        Effect.gen(function* () {
          const branch = yield* git.readNonDefaultBranch(cwd);
          if (branch === null) return;
          // A worktree thread's repositories follow its branch; skip checkouts switched elsewhere.
          if (thread.worktreePath !== null && branch !== thread.branch) return;
          const detected = yield* git.branchPullRequest(
            { cwd, branch },
            { refresh, confirmTerminal: false },
          );
          if (detected === null || detected.state !== "open") return;
          const key = sourceControlDefinitions.parseChangeRequestUrl(detected.url)?.link;
          // A link the user removed stays as a tombstone and is not added back.
          if (
            key === undefined ||
            threadPullRequestsOf(thread).some((link) => threadPullRequestKeysEqual(link, key))
          ) {
            return;
          }
          yield* orchestrator.dispatch({
            type: "thread.pull-request.link",
            // Stable per thread and PR so discovery links it at most once and cannot race an unlink.
            commandId: CommandId.make(
              `server:thread-repository-pull-request:${thread.id}:${threadPullRequestKeyOf(key)}`,
            ),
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

  // Worktree threads follow WorktreeBranchSync. A return to the default branch keeps the thread's
  // finished pull request. When an unrelated thread ran in the folder during the turn, either one
  // may have switched it, so the branch stays.
  const followProjectFolderBranch = Effect.fn(
    "ThreadPullRequestServiceV2.followProjectFolderBranch",
  )(
    function* (
      thread: Pick<OrchestrationV2ThreadShell, "id" | "branch" | "worktreePath">,
      project: OrchestrationProjectShell,
      turnStartedAt: DateTime.Utc,
    ) {
      if (thread.worktreePath !== null) return false;
      const branch = yield* git.readNonDefaultBranch(project.workspaceRoot);
      if (branch === null || branch === thread.branch) return false;
      const shared = yield* orchestrator.hasOtherProjectFolderRun({
        threadId: thread.id,
        projectId: project.id,
        workspaceRoot: project.workspaceRoot,
        since: turnStartedAt,
      });
      if (shared) return false;
      const currentProject = yield* projectStore.getShell(project.id);
      if (!projectWorkspaceMatchesSnapshot(currentProject, project.workspaceRoot)) return false;
      const uuid = yield* random.uuidV4();
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`server:thread-project-folder-branch:${thread.id}:${uuid}`),
        threadId: thread.id,
        branch,
        expectedBranch: thread.branch,
        expectedWorktreePath: null,
      });
      return true;
    },
    (effect, thread) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("project folder branch update failed", {
              threadId: thread.id,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
        ),
      ),
  );

  const synchronize = Effect.fn("ThreadPullRequestServiceV2.synchronize")(function* (
    request: RefreshRequest,
  ) {
    let snapshot = yield* readThreadSnapshot(request);
    const findRequested = () =>
      request.threadId === null
        ? undefined
        : snapshot.threads.find((thread) => thread.id === request.threadId);
    let requested = findRequested();
    // A thread without a branch can still link pull requests from its tracked folders.
    const projectShells =
      request.threadId === null
        ? yield* projectStore.listShells()
        : requested?.archivedAt === null
          ? yield* projectStore.listShells({ projectIds: [requested.projectId] })
          : [];
    const projects = new Map(projectShells.map((project) => [project.id, project]));
    const turnProject = requested && projects.get(requested.projectId);
    if (
      requested !== undefined &&
      turnProject !== undefined &&
      request.turnStartedAt != null &&
      (yield* followProjectFolderBranch(requested, turnProject, request.turnStartedAt))
    ) {
      snapshot = yield* readThreadSnapshot(request);
      requested = findRequested();
    }
    const { threads: snapshotThreads, snapshotSequence } = snapshot;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (request.backfill) {
      for (const thread of snapshotThreads) {
        if (thread.settledOverride === "settled" || thread.settledAt !== null) {
          pendingBackfill.set(thread.id, BACKFILL_ATTEMPTS);
        }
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
        request.repositoriesOnly !== true &&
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

    // Startup backfill shares the sweep schedule. A thread's own events still read at once.
    const periodic = request.threadId === null;
    // A sweep's branch lookups do not check the host's background pause themselves, and a host
    // that reads each branch separately spreads lookups that cannot find a new pull request.
    const hosts = new Map<
      ProjectId,
      {
        readonly resolved: Effect.Success<ReturnType<typeof resolveProjectForPullRequestDiscovery>>;
        readonly pausedAtStart: boolean;
        readonly isPaused: Effect.Effect<boolean>;
        readonly spread: number;
        readonly slot: number;
      }
    >();
    if (periodic) {
      const projectIds = new Set(threads.map((thread) => thread.projectId));
      const nextSlots = new Map<string, number>();
      yield* Effect.forEach(
        projectIds,
        (projectId) =>
          Effect.gen(function* () {
            const project = projects.get(projectId);
            if (project === undefined) return;
            const resolved = yield* resolveProjectForPullRequestDiscovery(
              project,
              repositoryIdentities,
            );
            const identity = resolved.project.repositoryIdentity;
            const provider = identity?.provider;
            if (identity == null || provider === undefined) return;
            const host = sourceControlDefinitions.changeRequestHost(identity, provider);
            const key = `${provider}\0${host.trim().toLowerCase()}`;
            lastHostKeys.set(projectId, key);
            const spread = sourceControlDefinitions.get(provider).linkedBranchRecheckSweeps ?? 1;
            const previous = hostSlots.get(key) ?? 0;
            const slot = (previous + 1) % spread;
            if (!nextSlots.has(key)) nextSlots.set(key, slot);
            const check = Effect.isFailure(rateLimits.check({ provider, host }));
            const isPaused = Effect.gen(function* () {
              const paused = yield* check;
              // A pause before or during discovery must not consume this host's slot.
              if (paused) nextSlots.set(key, previous);
              return paused;
            });
            hosts.set(projectId, {
              resolved,
              pausedAtStart: yield* isPaused,
              isPaused,
              spread,
              slot,
            });
          }),
        { concurrency: REPOSITORY_LOOKUP_CONCURRENCY, discard: true },
      );
      // A missing identity preserves only the rotation, never permission to read from a stale host.
      for (const [projectId, key] of lastHostKeys) {
        if (!projectIds.has(projectId)) lastHostKeys.delete(projectId);
        else if (!nextSlots.has(key)) nextSlots.set(key, hostSlots.get(key) ?? 0);
      }
      hostSlots = nextSlots;
    }
    // Exclude paused and unresolved hosts before selection stamps their branches as read.
    const scheduled = new Map(
      request.threadId !== null
        ? []
        : [...groups].filter(
            ([, group]) =>
              group[0]!.branch !== null &&
              hosts.get(group[0]!.projectId)?.pausedAtStart === false &&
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
          const host = hosts.get(first.projectId);
          if (periodic && first.branch !== null) {
            // A sweep that cannot attempt a lookup must not spend a backfill retry.
            if (host === undefined || host.pausedAtStart) return;
            // Branches that already have a pull request or are being backfilled take a share
            // of the sweeps; scheduled ones are paced by `noPullRequestRechecks`.
            if (!scheduled.has(key) && Math.abs(Hash.string(key)) % host.spread !== host.slot) {
              return;
            }
          }
          if (scheduled.has(key) && !scheduledLookups.has(key)) return;
          const { project: resolvedProject, repository } =
            host?.resolved ??
            (yield* resolveProjectForPullRequestDiscovery(project, repositoryIdentities, {
              refresh: request.refresh,
            }));
          if (first.branch !== null && repository === null) return finishBackfill(group);
          const cwd = lookupCwds.get(first.id) ?? project.workspaceRoot;
          // Another read can pause the host while this group waits for a lookup slot.
          if (first.branch !== null && host !== undefined && (yield* host.isPaused)) {
            if (scheduledLookups.has(key)) noPullRequestRechecks.skip(key);
            return;
          }
          // A detected PR is confirmed against fresh git state before it is saved.
          const detected =
            first.branch === null
              ? null
              : yield* git.branchPullRequest(
                  { cwd, branch: first.branch },
                  { refresh: request.refresh, confirmTerminal: false },
                );
          if (first.branch !== null) noPullRequestRechecks.record(key, nowMs, detected !== null);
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
                  Effect.gen(function* () {
                    yield* Effect.logWarning("thread pull request discovery failed", {
                      threadId: thread.id,
                      cause: Cause.pretty(cause),
                    });
                    if (host === undefined || !(yield* host.isPaused)) failBackfill([thread]);
                    return null;
                  }),
              ),
            ),
          );
          const updates = plans.filter((plan) => plan !== null);
          if (updates.length === 0) return;

          if (detected !== null && first.branch !== null) {
            if (host !== undefined && (yield* host.isPaused)) return;
            const current = yield* git.branchPullRequest(
              { cwd, branch: first.branch },
              { freshGitState: true },
            );
            const currentIdentity = yield* repositoryIdentities
              .resolve(project.workspaceRoot, { refresh: true })
              .pipe(Effect.orElseSucceed(() => null));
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
              Effect.gen(function* () {
                yield* Effect.logWarning("thread branch pull request lookup failed", {
                  threadIds: group.map((thread) => thread.id),
                  cause: Cause.pretty(cause),
                });
                const host = hosts.get(group[0]!.projectId);
                if (host !== undefined && (yield* host.isPaused)) {
                  if (scheduledLookups.has(key)) noPullRequestRechecks.skip(key);
                  return;
                }
                failBackfill(group);
              }),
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
  const queuedThreadRequests = new Map<
    ThreadId,
    {
      threadId: ThreadId;
      refresh: boolean;
      repositoriesOnly: boolean;
      turnStartedAt: DateTime.Utc | null;
    }
  >();

  const worker = yield* makeDrainableWorker((request: RefreshRequest) =>
    Effect.suspend(() => {
      if (request.threadId !== null) queuedThreadRequests.delete(request.threadId);
      return synchronize(request);
    }).pipe(
      Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
      Effect.provideService(VcsProcess.Background, true),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("thread pull request refresh failed", {
            cause: Cause.pretty(cause),
          }),
      ),
    ),
  );

  const enqueueThread = (
    threadId: ThreadId,
    refresh: boolean,
    {
      repositoriesOnly = false,
      turnStartedAt = null,
    }: { repositoriesOnly?: boolean; turnStartedAt?: DateTime.Utc | null } = {},
  ) =>
    Effect.suspend(() => {
      const queued = queuedThreadRequests.get(threadId);
      if (queued !== undefined) {
        queued.refresh ||= refresh;
        queued.repositoriesOnly &&= repositoriesOnly;
        queued.turnStartedAt ??= turnStartedAt;
        return Effect.void;
      }
      const request = { threadId, refresh, repositoriesOnly, turnStartedAt };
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

  const processEvent = (event: OrchestrationV2DomainEvent, listeningSince: DateTime.Utc) =>
    Effect.andThen(notifyLinkedThreads(event), refreshForEvent(event, listeningSince));

  const refreshForEvent = (event: OrchestrationV2DomainEvent, listeningSince: DateTime.Utc) => {
    switch (event.type) {
      case "thread.created":
      case "thread.unarchived":
      case "thread.metadata-updated":
        return enqueueThread(event.threadId, false);
      case "thread.unsettled":
        return enqueueThread(event.threadId, true);
      case "checkpoint.captured":
        // A rollback marks checkpoints stale; a turn's own capture follows its run's lookup.
        if (event.payload.status === "stale") return enqueueThread(event.threadId, true);
        break;
      case "checkpoint-scope.created":
        // Capture records a tracked repository after the run's own lookup could have read it.
        if (typeof event.payload.repositoryPath === "string") {
          return enqueueThread(event.threadId, true, { repositoriesOnly: true });
        }
        break;
      case "run.updated":
        if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "cancelled" ||
          event.payload.status === "interrupted"
        ) {
          // Capture repeats a settled run's update to add its checkpoint. A run from before this
          // server listened may settle, or be seen settled, only there. Delegated task updates
          // carry `delegatedCompletion`; capture omits it.
          if (
            event.payload.checkpointId !== null &&
            event.payload.delegatedCompletion === undefined &&
            DateTime.isGreaterThanOrEqualTo(event.payload.requestedAt, listeningSince)
          ) {
            return Effect.void;
          }
          // Only the update that ends a run happens at its completion. A delegated task can update
          // the run long after its turn, when the folder may have moved.
          const turnEnded =
            event.payload.completedAt !== null &&
            DateTime.Equivalence(event.occurredAt, event.payload.completedAt);
          return enqueueThread(event.threadId, true, {
            turnStartedAt: turnEnded ? event.payload.startedAt : null,
          });
        }
        break;
    }
    return Effect.void;
  };

  const start: ThreadPullRequestServiceV2["Service"]["start"] = Effect.fn(
    "ThreadPullRequestServiceV2.start",
  )(function* () {
    yield* forkParked(
      Effect.gen(function* () {
        const listeningSince = yield* DateTime.now;
        yield* Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          processEvent(event, listeningSince),
        );
      }),
    );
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

  return { start, drain: worker.drain } satisfies ThreadPullRequestServiceV2["Service"];
});
