import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectScripts, settleProjectScript } from "@t3tools/shared/projectScripts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import {
  CommandId,
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadLinkedPullRequest,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as GitManager from "../git/GitManager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeForegroundWorkTracker } from "./foregroundWork.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  legacyThreadPullRequestKey,
  resolveThreadPullRequestChains,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { QUIET_AFTER_MS, QUIET_SYNC_INTERVAL_MS } from "./PullRequestSyncReactor.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

export interface SettlementPullRequest {
  readonly state: "open" | "closed" | "merged";
  readonly closedAt?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const SETTLE_SCRIPT_SLOT_TIMEOUT = "5 minutes";

function toMillis(value: DateTime.Utc | null | undefined): number | null {
  return value == null ? null : DateTime.toEpochMillis(value);
}

function latestMillis(values: ReadonlyArray<number | null>): number | null {
  let latest: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (latest === null || value > latest) latest = value;
  }
  return latest;
}

function threadActivityAtMs(thread: ProjectionStore.ProjectionSettlementCandidate): number {
  return (
    latestMillis([
      toMillis(thread.latestUserMessageAt),
      toMillis(thread.latestRunRequestedAt),
      toMillis(thread.latestRunStartedAt),
      toMillis(thread.latestRunCompletedAt),
    ]) ?? DateTime.toEpochMillis(thread.createdAt)
  );
}

function branchPullRequestKey(pullRequest: GitManager.GitBranchPullRequest): string | null {
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(pullRequest.url)?.link;
  if (parsed !== undefined && parsed.number === pullRequest.number) {
    return threadPullRequestKeyOf({ ...parsed, url: pullRequest.url });
  }
  const separator = pullRequest.repositoryKey?.indexOf("/") ?? -1;
  if (pullRequest.repositoryKey == null || separator <= 0) return null;
  return threadPullRequestKeyOf({
    host: pullRequest.repositoryKey.slice(0, separator),
    repository: pullRequest.repositoryKey.slice(separator + 1),
    number: pullRequest.number,
  });
}

type SettlementPullRequestLink = NonNullable<
  ProjectionStore.ProjectionSettlementCandidate["pullRequests"]
>[number];

function settlementReferenceKey(reference: ThreadLinkedPullRequest): string {
  const key = legacyThreadPullRequestKey(reference);
  return JSON.stringify([
    reference.projectId,
    key.target === undefined ? reference.url : threadPullRequestKeyOf(key),
    key.repository,
    key.number,
  ]);
}

/** When the linked pull request merged or closed, or -Infinity if it has not. */
function linkTerminalAtMs(link: SettlementPullRequestLink): number {
  const snapshot = link.snapshot;
  const value = snapshot?.state === "merged" ? snapshot.mergedAt : snapshot?.closedAt;
  const timestamp = Date.parse(value ?? "");
  return Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp;
}

/** Exclude links added after merge or close; they record completed work rather than outcomes this thread awaits. */
function settlementPullRequestLinks(
  links: ReadonlyArray<SettlementPullRequestLink>,
): ReadonlyArray<SettlementPullRequestLink> {
  return visibleThreadPullRequests(links).filter((link) => {
    if (link.snapshot === null || link.snapshot.state === "open") return true;
    const linkedAtMs = Date.parse(link.linkedAt);
    return Number.isNaN(linkedAtMs) || linkTerminalAtMs(link) >= linkedAtMs;
  });
}

// Agents also link PRs they handle from another checkout. A branch name alone
// can match a different repository or a fork.
function threadOwnsPullRequest(thread: ProjectionStore.ProjectionSettlementCandidate) {
  const branch = thread.branchPullRequest && legacyThreadPullRequestKey(thread.branchPullRequest);
  return (link: SettlementPullRequestLink) =>
    link.source === "created" ||
    link.source === "manual" ||
    (branch != null && threadPullRequestKeysEqual(link, branch));
}

function latestOwnedPullRequest(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  links: ReadonlyArray<SettlementPullRequestLink>,
) {
  const owns = threadOwnsPullRequest(thread);
  if (!links.some(owns)) return null;
  const candidates = links.every(owns)
    ? links
    : resolveThreadPullRequestChains(links).flatMap(({ layers }) =>
        layers.some(owns) ? layers : [],
      );
  return candidates.reduce((current, candidate) =>
    linkTerminalAtMs(candidate) > linkTerminalAtMs(current) ? candidate : current,
  ).snapshot;
}

function needsPullRequestLookup(thread: ProjectionStore.ProjectionSettlementCandidate): boolean {
  const links = visibleThreadPullRequests(thread.pullRequests ?? []);
  if (links.length === 0) return true;
  // Never look up a legacy link again after the link-time check excluded it.
  if (thread.linkedPullRequest != null) return false;
  const owns = threadOwnsPullRequest(thread);
  return links.every(
    (link) => link.snapshot !== null && link.snapshot.state !== "open" && !owns(link),
  );
}

/** Absolute age bounds clock skew in both directions and expires stale pre-adoption data. */
export function threadHasQueuedTurnStart(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "latestUserMessageAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
    | "latestRunId"
    | "status"
  >,
  nowMs: number,
): boolean {
  const messageAtMs = toMillis(thread.latestUserMessageAt);
  if (messageAtMs === null || thread.status === "failed") return false;
  const age = nowMs - messageAtMs;
  if (Number.isNaN(age) || Math.abs(age) > Orchestrator.QUEUED_TURN_START_GRACE_MS) return false;
  if (thread.latestRunId === null) return true;
  return [
    toMillis(thread.latestRunRequestedAt),
    toMillis(thread.latestRunStartedAt),
    toMillis(thread.latestRunCompletedAt),
  ].every((value) => value === null || value < messageAtMs);
}

function pullRequestSettles(
  thread: Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    "createdAt" | "latestResumingMessageAt"
  >,
  pullRequest: SettlementPullRequest,
  autoSettleOnMerge: boolean,
): boolean {
  if (pullRequest.state !== "closed" && (pullRequest.state !== "merged" || !autoSettleOnMerge)) {
    return false;
  }
  const terminalAt = pullRequest.state === "merged" ? pullRequest.mergedAt : pullRequest.closedAt;
  if (terminalAt == null) return false;
  const userAnchorMs = latestMillis([
    toMillis(thread.createdAt),
    toMillis(thread.latestResumingMessageAt),
  ]);
  if (userAnchorMs === null) return false;
  const pullRequestAtMs = Date.parse(terminalAt);
  if (Number.isNaN(pullRequestAtMs)) return false;
  return pullRequestAtMs >= userAnchorMs;
}

export function isAutoSettlementCandidate(
  thread: Omit<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">,
  nowMs: number,
): boolean {
  if (thread.archivedAt !== null || thread.settledOverride !== null) return false;
  if (thread.pinnedAt != null || thread.autoSettleDisabledAt != null) return false;
  if (thread.pendingRuntimeRequest !== null) return false;
  // A guest is waiting on the owner; settling would hide the Request.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  if (thread.activityRunStatus != null) return false;
  const pendingTasks = thread.pendingBackgroundTasks ?? [];
  if (backgroundWorkHoldsCompletion(pendingTasks)) return false;
  // Settling ends a watch, which would silently drop a reviewer's later comments.
  if (pendingTasks.some(isPullRequestWatchTask)) return false;
  return !threadHasQueuedTurnStart(thread, nowMs);
}

export const isSnoozed = ProjectionStore.isSnoozed;

/**
 * Another open thread in the worktree may still need what a settle script tears down, so only the
 * last one to leave runs it. Children that leave cleanup to a parent there, archived or not, don't
 * hold it back.
 */
export function worktreeUsedByOtherThread(
  threadId: ThreadId,
  worktree: {
    readonly threads: ReadonlyArray<
      Pick<OrchestrationV2ThreadShell, "id" | "settledOverride" | "lineage">
    >;
    readonly archivedThreads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>;
  },
): boolean {
  const ids = new Set([...worktree.threads, ...worktree.archivedThreads].map(({ id }) => id));
  return worktree.threads.some(
    (other) =>
      other.id !== threadId &&
      other.settledOverride !== "settled" &&
      (other.lineage.parentThreadId === null || !ids.has(other.lineage.parentThreadId)),
  );
}

export function resolveAutoSettlementAt(input: {
  readonly thread: ProjectionStore.ProjectionSettlementCandidate;
  readonly pullRequest: SettlementPullRequest | null;
  readonly nowMs: number;
  readonly autoSettleAfterDays: number | null;
  readonly autoSettleOnMerge: boolean;
  readonly autoSettleKeepPullRequests?: boolean;
}): DateTime.Utc | null {
  const { thread } = input;
  let pullRequest = input.pullRequest;
  const links = settlementPullRequestLinks(thread.pullRequests ?? []);
  if (links.some((link) => link.snapshot === null)) return null;
  // An open link means the pull request has not finished, so only inactivity
  // can settle the thread, never a merged or closed lookup.
  const hasOpenLink = links.some((link) => link.snapshot?.state === "open");
  if (hasOpenLink) {
    pullRequest = null;
  } else if (links.length > 0) {
    pullRequest = latestOwnedPullRequest(thread, links) ?? input.pullRequest;
  }
  if (!isAutoSettlementCandidate(thread, input.nowMs)) return null;
  const activityAtMs = threadActivityAtMs(thread);
  if (pullRequest !== null && pullRequestSettles(thread, pullRequest, input.autoSettleOnMerge)) {
    return DateTime.makeUnsafe(activityAtMs);
  }
  // Snooze defers inactivity settlement only; a finished pull request still settles the thread.
  if (isSnoozed(thread, input.nowMs)) return null;
  const hasPullRequest =
    links.length > 0 ||
    pullRequest !== null ||
    thread.linkedPullRequest != null ||
    thread.branchPullRequest != null;
  if (input.autoSettleKeepPullRequests === true && hasPullRequest) return null;
  if (input.autoSettleAfterDays === null) return null;
  const snoozedUntilMs = toMillis(thread.snoozedUntil);
  const timerWakeAtMs =
    snoozedUntilMs !== null && snoozedUntilMs <= input.nowMs ? snoozedUntilMs : null;
  const inactivityAtMs =
    latestMillis([activityAtMs, toMillis(thread.lastSnoozeWakeAt), timerWakeAtMs]) ?? activityAtMs;
  return inactivityAtMs < input.nowMs - input.autoSettleAfterDays * DAY_MS
    ? DateTime.makeUnsafe(inactivityAtMs)
    : null;
}

class ThreadSettlementServiceV2 extends Context.Service<
  ThreadSettlementServiceV2,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadSettlementService/ThreadSettlementServiceV2") {}

function autoSettlementConfigured(settings: import("@t3tools/contracts").ServerSettings): boolean {
  if (settings.sidebarAutoSettleOnMerge || settings.sidebarAutoSettleAfterDays !== null) {
    return true;
  }
  return Object.values(settings.projectSettingsOverrides).some(
    (entry) =>
      entry.sidebarAutoSettleOnMerge === true ||
      (entry.sidebarAutoSettleAfterDays !== undefined && entry.sidebarAutoSettleAfterDays !== null),
  );
}

function autoSettlementSettingsKey(settings: import("@t3tools/contracts").ServerSettings): string {
  return JSON.stringify([
    settings.sidebarAutoSettleOnMerge,
    settings.sidebarAutoSettleAfterDays,
    settings.sidebarAutoSettleKeepPullRequests,
    Object.entries(settings.projectSettingsOverrides)
      .filter(
        ([, entry]) =>
          entry.sidebarAutoSettleOnMerge !== undefined ||
          entry.sidebarAutoSettleAfterDays !== undefined ||
          entry.sidebarAutoSettleKeepPullRequests !== undefined,
      )
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([projectId, entry]) => [
        projectId,
        entry.sidebarAutoSettleOnMerge ?? "inherit",
        entry.sidebarAutoSettleAfterDays === undefined
          ? "inherit"
          : entry.sidebarAutoSettleAfterDays,
        entry.sidebarAutoSettleKeepPullRequests ?? "inherit",
      ]),
  ]);
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitManager.GitManager;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const terminals = yield* TerminalManager.TerminalManager;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A shell merge or close sends no event, and the branch lookup caches an open pull request for
  // a minute, so these threads' next lookup reads the host fresh.
  const shellClosedThreads = new Set<ThreadId>();
  const resourceCleanup = yield* ResourceCleanupService.ResourceCleanupService;
  // Each summary read can be a host CLI process (one `az` per read on Azure DevOps), so a quiet
  // open pull request is read on the sync reactor's quiet cadence rather than every sweep.
  const quietOpenReadAt = new Map<string, number>();
  // A host can finish a merge minutes after the app's merge action and its refresh, and Azure's
  // updatedAt never moves while open, so pull requests stay on the fast cadence for a while after.
  // Sweeps that started before the pause fail the same check, so their reads record nothing.
  let quietPausedAtMs = Number.NEGATIVE_INFINITY;
  const pauseQuietReads = Effect.fn("ThreadSettlementServiceV2.pauseQuietReads")(function* () {
    quietPausedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    quietOpenReadAt.clear();
  });
  const projectScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const pendingResourceCleanup = new Set<ThreadId>();
  const cleanupLock = yield* KeyedLock.make<ThreadId>();
  const readThread = Effect.fn("ThreadSettlementServiceV2.readCleanupThread", {
    attributes: routineSpan,
  })(function* (threadId: ThreadId) {
    return yield* projections
      .getThread(threadId)
      .pipe(
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        Effect.orDie,
      );
  });
  const cleanUpRuntime = Effect.fn("ThreadSettlementServiceV2.cleanUpRuntime")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<"cleaned" | "changed" | "failed"> {
    const thread = yield* readThread(threadId);
    // The thread vanished before its runtime was retired, so nothing is left to clean.
    if (thread === null) return "changed";
    const result = yield* Effect.result(
      resourceCleanup.cleanupRuntime({
        threadId,
        mode: thread.archivedAt !== null || thread.deletedAt !== null ? "removed" : "settled",
      }),
    );
    if (result._tag === "Failure") {
      pendingResourceCleanup.add(threadId);
      yield* Effect.logWarning("thread resource cleanup failed", {
        threadId,
        cause: result.failure,
      });
      return "failed";
    }
    pendingResourceCleanup.delete(threadId);
    // A false result means the thread changed state while its runtime was cleaned: it was
    // re-engaged, archived, or deleted, so the retirement it was queued for no longer holds.
    return result.success ? "cleaned" : "changed";
  });
  const cleanUpRetiredResources = Effect.fn("ThreadSettlementServiceV2.cleanUpRetiredResources", {
    attributes: routineSpan,
  })(function* () {
    // Surviving processes and persisted device claims recover missed events without an in-memory queue.
    const ids = new Set([...pendingResourceCleanup, ...(yield* resourceCleanup.runtimeThreadIds)]);
    yield* Effect.forEach(
      ids,
      (threadId) =>
        readThread(threadId).pipe(
          Effect.flatMap((thread) =>
            // An archived thread still runs the settle script its settlement queued.
            thread?.settledOverride === "settled" && thread.deletedAt === null
              ? cleanUpSettledThread(threadId)
              : cleanupLock.withLock(
                  threadId,
                  readThread(threadId).pipe(
                    Effect.flatMap((current) =>
                      current?.settledOverride === "settled" && current.deletedAt === null
                        ? // It settled while this sweep waited for the lock; the event's own
                          // cleanup runs once the lock frees.
                          Effect.void
                        : cleanUpRuntime(threadId).pipe(
                            // No settle script runs for a gone or re-engaged thread, so its
                            // queued script must not keep storage cleanup off the worktree.
                            Effect.andThen(pendingSettleScripts.dequeue(threadId)),
                          ),
                    ),
                  ),
                ),
          ),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("thread resource recovery failed", {
                threadId,
                cause: Cause.pretty(cause),
              }),
          ),
        ),
      { discard: true },
    );
  });
  // Repeated thread.settled retains settledAt; run the action only once per settlement.
  const settleActionRunAt = new Map<string, number>();
  const noPullRequestRechecks = makeNoPullRequestRechecks();
  // A run seen completing, kept only until the thread's next targeted sweep. A quiet check settles
  // its thread then or never, so a guard lifted later or a restart does not settle it.
  const completedRunIds = new Map<ThreadId, RunId>();

  const sweep = Effect.fn("ThreadSettlementServiceV2.sweep", { attributes: routineSpan })(
    function* (
      mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
      threadId?: ThreadId,
    ) {
      // Consume before any yield; a completion that arrives during this sweep queues a rerun.
      const completedRunId = threadId === undefined ? undefined : completedRunIds.get(threadId);
      if (threadId !== undefined) completedRunIds.delete(threadId);
      const settlesWithoutTimer = (thread: ProjectionStore.ProjectionSettlementCandidate) =>
        isDelegatedAppThread(thread) ||
        (thread.latestRunQuiet === true && thread.latestRunId === completedRunId);
      // A thread that is not a candidate now (still running) must not keep a merged PR's quiet entry.
      if (mergedPullRequest !== null) yield* pauseQuietReads();
      const settings = yield* settingsService.getSettings;
      const automaticSettlementEnabled = autoSettlementConfigured(settings);
      const delegatedOnly = !automaticSettlementEnabled && threadId === undefined;
      const threads = yield* projections.getSettlementCandidates(
        threadId,
        delegatedOnly ? { delegatedOnly: true } : undefined,
      );
      if (threads.length === 0) return;
      let projectShells =
        threadId === undefined && automaticSettlementEnabled
          ? yield* projectStore.listShells()
          : [];
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const verifiedBranchRepository = Effect.fnUntraced(function* (
        thread: ProjectionStore.ProjectionSettlementCandidate,
        pullRequest: GitManager.GitBranchPullRequest,
      ) {
        const project = projects.get(thread.projectId);
        if (project === undefined) return false;
        const identity = yield* repositoryIdentities.resolve(project.workspaceRoot, {
          refresh: true,
        });
        return GitManager.branchPullRequestMatchesRepository(pullRequest, identity);
      });
      for (const [key, readAtMs] of quietOpenReadAt) {
        if (nowMs - readAtMs >= QUIET_SYNC_INTERVAL_MS) quietOpenReadAt.delete(key);
      }
      // Merge events resweep all candidates because unlinked threads settle through branch lookup.
      const candidates = threads.filter(
        (thread) =>
          (automaticSettlementEnabled || settlesWithoutTimer(thread)) &&
          isAutoSettlementCandidate(thread, nowMs),
      );

      // Runs per candidate thread, thousands per sweep on busy servers; the sweep owns the span.
      const settleThread = Effect.fnUntraced(
        function* (thread: (typeof candidates)[number], pullRequest: SettlementPullRequest | null) {
          if (settlesWithoutTimer(thread)) {
            if (isSnoozed(thread, nowMs)) return null;
            if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) return null;
            if (thread.status === "failed") {
              const currentSettings = yield* settingsService.getSettings;
              const decisionNow = yield* DateTime.now;
              const recoveries = yield* projections.getLimitRecoveryCandidates({
                threadId: thread.id,
                now: decisionNow,
                autoResume: currentSettings.autoResumeLimitedThreads,
                snooze: currentSettings.snoozeLimitedThreads,
                includePendingResumes: true,
              });
              const recovery = recoveries[0];
              const arm =
                recovery &&
                limitRecoveryCommand(
                  recovery,
                  currentSettings.autoResumeLimitedThreads,
                  DateTime.toEpochMillis(decisionNow),
                  currentSettings.snoozeLimitedThreads,
                );
              const armed =
                recovery?.limitRecovery?.autoResume === true &&
                recovery.limitRecovery.runId === recovery.latestRunId &&
                recovery.limitRecovery.resetAt === recovery.usageLimitResetAt;
              if (
                armed ||
                (arm?.type === "thread.metadata.update" &&
                  arm.limitRecovery?.autoResume === true &&
                  !(yield* projections.hasRunInterruptRequest(thread.id, arm.limitRecovery.runId)))
              ) {
                return null;
              }
            }
            // The store returns a subagent once its parent is done, or once its own run ended and
            // the parent holds its result. A task delegated from a linked environment has no parent
            // here, so it settles once its own work is done. Neither runs its own lookup.
            const uuid = yield* random.uuidV4();
            yield* orchestrator.dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make(`server:auto-settle:${thread.id}:${uuid}`),
              threadId: thread.id,
              snapshotAt: thread.updatedAt,
            });
            return null;
          }
          // thread.auto-settle does not recheck settings, so read them per decision; reads are cached.
          const currentSettings = resolveProjectSettings(
            yield* settingsService.getSettings,
            thread.projectId,
          ).settings;
          const decisionNow = yield* DateTime.now;
          const settledAt = resolveAutoSettlementAt({
            thread,
            pullRequest,
            nowMs: DateTime.toEpochMillis(decisionNow),
            autoSettleAfterDays: currentSettings.sidebarAutoSettleAfterDays,
            autoSettleOnMerge: currentSettings.sidebarAutoSettleOnMerge,
            autoSettleKeepPullRequests: currentSettings.sidebarAutoSettleKeepPullRequests,
          });
          if (settledAt === null) return thread;
          // A terminal still running a program keeps its thread open; a later sweep settles it.
          if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) return null;
          const uuid = yield* random.uuidV4();
          yield* orchestrator.dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make(`server:auto-settle:${thread.id}:${uuid}`),
            threadId: thread.id,
            snapshotAt: thread.updatedAt,
            settledAt,
          });
          return null;
        },
        (effect, thread) =>
          effect.pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("automatic thread settlement skipped", {
                  threadId: thread.id,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as(null)),
            ),
          ),
      );

      const deferred = new Set<ThreadId>();
      const lookupCandidates = (yield* Effect.forEach(
        candidates,
        (thread) => {
          if (settlesWithoutTimer(thread)) return settleThread(thread, null);
          const projectSettings = resolveProjectSettings(settings, thread.projectId).settings;
          // Skip no-op decisions; actual settlement still reads fresh settings before dispatch.
          const settledAt = resolveAutoSettlementAt({
            thread,
            pullRequest: null,
            nowMs,
            autoSettleAfterDays: projectSettings.sidebarAutoSettleAfterDays,
            autoSettleOnMerge: projectSettings.sidebarAutoSettleOnMerge,
            autoSettleKeepPullRequests: projectSettings.sidebarAutoSettleKeepPullRequests,
          });
          if (settledAt === null) return Effect.succeed(thread);
          if (
            projectSettings.sidebarAutoSettleKeepPullRequests &&
            thread.branch !== null &&
            visibleThreadPullRequests(thread.pullRequests ?? []).length === 0
          ) {
            // Retention needs the branch lookup to see whether an open PR keeps this thread.
            deferred.add(thread.id);
            return Effect.succeed(thread);
          }
          return settleThread(thread, null);
        },
        { concurrency: 8 },
      ))
        .filter((thread) => thread !== null)
        .filter(needsPullRequestLookup)
        .filter(
          (thread) =>
            thread.branch !== null ||
            thread.linkedPullRequest != null ||
            thread.branchPullRequest != null,
        );
      const [lookup] = lookupCandidates;
      if (threadId !== undefined && lookup !== undefined) {
        // The checkout belongs to the thread, but its pull request can belong to another project.
        const reference = lookup.linkedPullRequest ?? lookup.branchPullRequest;
        const projectIds = [lookup.projectId];
        if (reference != null && reference.projectId !== lookup.projectId) {
          projectIds.push(reference.projectId);
        }
        projectShells = yield* projectStore.listShells({ projectIds });
      }
      const projects = new Map(projectShells.map((project) => [project.id, project]));
      const lookupCwdByThreadId = new Map<string, string>();
      yield* Effect.forEach(
        lookupCandidates,
        (thread) =>
          Effect.gen(function* () {
            const project = projects.get(thread.projectId);
            if (project === undefined || thread.branch === null) return;
            // A worktree folder can outlive its .git, and git there fails with not_a_repository.
            // An unreadable .git keeps the worktree, so git fails there and the thread is skipped.
            lookupCwdByThreadId.set(
              thread.id,
              thread.worktreePath !== null &&
                (yield* fileSystem
                  .exists(path.join(thread.worktreePath, ".git"))
                  .pipe(Effect.orElseSucceed(() => true)))
                ? thread.worktreePath
                : project.workspaceRoot,
            );
          }),
        { concurrency: 8, discard: true },
      );
      if (mergedPullRequest !== null) {
        // Invalidate checkout caches on merge; cached open branches would delay settlement beyond this sweep.
        const cwds = [...new Set(lookupCwdByThreadId.values())];
        yield* Effect.forEach(cwds, (cwd) => git.invalidateStatus(cwd), {
          concurrency: 8,
          discard: true,
        });
      }
      const lookupKey = (thread: (typeof lookupCandidates)[number]) => {
        const reference = thread.linkedPullRequest ?? thread.branchPullRequest;
        if (reference != null) {
          return JSON.stringify([
            thread.linkedPullRequest != null ? "linked" : "branch-reference",
            settlementReferenceKey(reference),
            lookupCwdByThreadId.get(thread.id),
            thread.branch,
          ]);
        }
        if (thread.branch === null) return JSON.stringify(["none", thread.id]);
        const cwd = lookupCwdByThreadId.get(thread.id);
        return JSON.stringify(
          cwd === undefined ? ["missing-project", thread.id] : ["branch", cwd, thread.branch],
        );
      };
      const groups = Map.groupBy(lookupCandidates, lookupKey);
      // A thread with no link of its own does not settle from a pull request another thread links,
      // archived threads included.
      const explicitlyLinked = new Set(
        groups.size === 0
          ? []
          : (yield* projections.getThreadsWithPullRequests(undefined, {
              includeArchived: true,
            })).flatMap((thread) =>
              visibleThreadPullRequests(thread.pullRequests ?? []).map(threadPullRequestKeyOf),
            ),
      );
      const ownedByAnotherThread = (pullRequest: GitManager.GitBranchPullRequest | null) => {
        if (pullRequest === null || pullRequest.state === "open") return false;
        const key = branchPullRequestKey(pullRequest);
        return key !== null && explicitlyLinked.has(key);
      };

      // wouldSettle and pullRequestFor run per lookup group; the git and pull request reads they make carry the spans.
      const wouldSettle = Effect.fnUntraced(function* (
        group: ReadonlyArray<(typeof lookupCandidates)[number]>,
        pullRequest: SettlementPullRequest,
      ) {
        const currentSettings = yield* settingsService.getSettings;
        const decisionNow = yield* DateTime.now;
        return group.some((thread) => {
          const { settings } = resolveProjectSettings(currentSettings, thread.projectId);
          return (
            resolveAutoSettlementAt({
              thread,
              pullRequest,
              nowMs: DateTime.toEpochMillis(decisionNow),
              autoSettleAfterDays: settings.sidebarAutoSettleAfterDays,
              autoSettleOnMerge: settings.sidebarAutoSettleOnMerge,
              autoSettleKeepPullRequests: settings.sidebarAutoSettleKeepPullRequests,
            }) !== null
          );
        });
      });

      const pullRequestFor = Effect.fnUntraced(function* (
        group: ReadonlyArray<(typeof lookupCandidates)[number]>,
      ) {
        const thread = group[0]!;
        const reference = thread.linkedPullRequest ?? thread.branchPullRequest;
        if (
          thread.linkedPullRequest == null &&
          reference != null &&
          explicitlyLinked.has(threadPullRequestKeyOf(legacyThreadPullRequestKey(reference)))
        ) {
          return undefined;
        }
        if (reference != null) {
          const key = legacyThreadPullRequestKey(reference);
          if (key.target === undefined) return undefined;
          const matchesMerge =
            mergedPullRequest !== null &&
            (mergedPullRequest.target === undefined ||
              threadPullRequestKeyOf(legacyThreadPullRequestKey(mergedPullRequest)) ===
                threadPullRequestKeyOf({
                  ...legacyThreadPullRequestKey(mergedPullRequest),
                  target: mergedPullRequest.target,
                })) &&
            settlementReferenceKey(reference) === settlementReferenceKey(mergedPullRequest);
          if (!matchesMerge && !projects.has(reference.projectId)) {
            return yield* Effect.die(new Error("linked pull request project not found"));
          }
          const readKey = settlementReferenceKey(reference);
          const shellClosed =
            group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
          if (shellClosed) quietOpenReadAt.delete(readKey);
          else if (!matchesMerge && quietOpenReadAt.has(readKey)) {
            return {
              state: "open",
              closedAt: null,
              mergedAt: null,
            } satisfies SettlementPullRequest;
          }
          const summary = matchesMerge
            ? ({
                state: "merged",
                closedAt: null,
                mergedAt: mergedPullRequest.mergedAt,
              } satisfies SettlementPullRequest)
            : yield* pullRequests.summary(
                {
                  projectId: reference.projectId,
                  ...key,
                },
                { recoverTransientFailure: false, bypassCache: shellClosed },
              );
          if (
            "url" in summary &&
            summary.state !== "open" &&
            threadPullRequestKeyOf(legacyThreadPullRequestKey(summary)) !==
              threadPullRequestKeyOf(key)
          )
            return undefined;
          if (
            "updatedAt" in summary &&
            summary.state === "open" &&
            nowMs - quietPausedAtMs >= QUIET_SYNC_INTERVAL_MS &&
            nowMs - Date.parse(summary.updatedAt) >= QUIET_AFTER_MS
          ) {
            quietOpenReadAt.set(readKey, nowMs);
          }
          const terminal = {
            state: summary.state,
            closedAt: summary.closedAt ?? null,
            mergedAt: summary.mergedAt ?? null,
          } satisfies SettlementPullRequest;
          const cwd = lookupCwdByThreadId.get(thread.id);
          if (summary.state !== "open" && thread.branch !== null && cwd !== undefined) {
            if (!(yield* wouldSettle(group, terminal))) return undefined;
            const current = yield* git.branchPullRequest(
              { cwd, branch: thread.branch },
              { refresh: true },
            );
            const project = projects.get(thread.projectId);
            if (current?.state === "open" && project !== undefined) {
              const repositoryIdentity = yield* repositoryIdentities.resolve(
                project.workspaceRoot,
                {
                  refresh: true,
                },
              );
              if (repositoryIdentity === null) return undefined;
              if (GitManager.branchPullRequestMatchesRepository(current, repositoryIdentity)) {
                return current;
              }
            }
            if (thread.linkedPullRequest == null) {
              return current !== null &&
                branchPullRequestKey(current) === threadPullRequestKeyOf(key) &&
                (yield* verifiedBranchRepository(thread, current))
                ? current
                : undefined;
            }
          }
          if (summary.state !== "open" && thread.linkedPullRequest == null) return undefined;
          return terminal;
        }
        if (thread.branch === null) return null;
        const cwd = lookupCwdByThreadId.get(thread.id);
        if (cwd === undefined) {
          return yield* Effect.die(new Error("thread project not found"));
        }
        const refresh = group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
        const key = lookupKey(thread);
        const hasDeferred = group.some((member) => deferred.has(member.id));
        if (scheduledLookups !== null && !refresh && !hasDeferred && !scheduledLookups.has(key)) {
          return undefined;
        }
        // Remembered git state is enough to rule a thread out; only an answer
        // that would settle it is confirmed against fresh git state.
        const remembered = yield* git.branchPullRequest(
          { cwd, branch: thread.branch },
          { refresh, confirmTerminal: false },
        );
        const identity = projects.get(thread.projectId)?.repositoryIdentity;
        const matchesProject = (request: GitManager.GitBranchPullRequest | null) =>
          request === null ||
          identity == null ||
          GitManager.branchPullRequestMatchesRepository(request, identity);
        if (!matchesProject(remembered)) return undefined;
        noPullRequestRechecks.record(key, nowMs, remembered !== null);
        if (refresh || remembered === null || remembered.state === "open") {
          return ownedByAnotherThread(remembered) ||
            (remembered !== null &&
              remembered.state !== "open" &&
              !(yield* verifiedBranchRepository(thread, remembered)))
            ? undefined
            : remembered;
        }
        // A deferred thread confirms first: a reused branch can have a new open PR.
        if (
          !hasDeferred &&
          (ownedByAnotherThread(remembered) || !(yield* wouldSettle(group, remembered)))
        ) {
          return undefined;
        }
        const fresh = yield* git.branchPullRequest(
          { cwd, branch: thread.branch },
          { freshGitState: true },
        );
        return !matchesProject(fresh) ||
          ownedByAnotherThread(fresh) ||
          (fresh !== null &&
            fresh.state !== "open" &&
            !(yield* verifiedBranchRepository(thread, fresh)))
          ? undefined
          : fresh;
      });

      // A merge, a shell close and a thread's own events read at once; only scheduled sweeps wait.
      const scheduledLookups =
        mergedPullRequest !== null || threadId !== undefined
          ? null
          : noPullRequestRechecks.select(
              nowMs,
              [...groups]
                .filter(
                  ([key, group]) =>
                    key.startsWith('["branch",') &&
                    !group.some((member) => deferred.has(member.id)),
                )
                .map(([key, group]) => ({
                  key,
                  activityAtMs: Math.max(...group.map(threadActivityAtMs)),
                })),
            );

      const settleDeferred = (group: ReadonlyArray<(typeof lookupCandidates)[number]>) =>
        Effect.forEach(
          group.filter((thread) => deferred.has(thread.id)),
          (thread) => settleThread(thread, null),
          { discard: true },
        );

      yield* Effect.forEach(
        groups.values(),
        (group) =>
          Effect.gen(function* () {
            // A thread of a project whose folder is not a repository has no branch pull request.
            const pullRequest = yield* pullRequestFor(group).pipe(
              Effect.catchIf(
                (error) => error._tag === "GitCommandError" && error.reason === "not_a_repository",
                () => Effect.void,
              ),
            );
            if (pullRequest === undefined) return yield* settleDeferred(group);
            yield* Effect.forEach(
              group,
              (thread) =>
                settleThread(
                  thread,
                  deferred.has(thread.id) && pullRequest?.state !== "open" ? null : pullRequest,
                ),
              { discard: true },
            );
          }).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("automatic thread settlement skipped", {
                  threadIds: group.map((thread) => thread.id),
                  cause: Cause.pretty(cause),
                }).pipe(Effect.andThen(settleDeferred(group))),
            ),
          ),
        { concurrency: 8, discard: true },
      );
      if (threadId === undefined) noPullRequestRechecks.retain(groups);
    },
  );

  const runSweep = (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) =>
    sweep(mergedPullRequest, threadId).pipe(
      Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("automatic thread settlement sweep failed", {
            cause: Cause.pretty(cause),
          }),
      ),
    );
  let fullSweepPending = false;
  // A thread that just stopped must not wait behind a full sweep or another thread's host
  // reads: clients hold it in Working only briefly, so a late settle makes it appear and then vanish.
  const fullSweeps = yield* makeDrainableWorker(() => {
    // Clear at the start so events during this sweep can request one follow-up.
    fullSweepPending = false;
    return cleanUpRetiredResources().pipe(Effect.andThen(runSweep(null)));
  });
  const enqueueFullSweep = () =>
    Effect.suspend(() => {
      if (fullSweepPending) return Effect.void;
      fullSweepPending = true;
      return fullSweeps.enqueue(undefined);
    });
  const threadSweeps = yield* FiberSet.make<void>();
  const threadSweepSlots = yield* Semaphore.make(8);
  // One sweep per thread at a time; events during a running sweep coalesce into one more pass.
  const threadSweepStates = new Map<ThreadId, "queued" | "running" | "rerun">();
  const sweepThread = (
    threadId: ThreadId,
  ): Effect.Effect<void, Effect.Error<ReturnType<typeof runSweep>>> =>
    Effect.sync(() => threadSweepStates.set(threadId, "running")).pipe(
      Effect.andThen(runSweep(null, threadId)),
      threadSweepSlots.withPermits(1),
      Effect.andThen(
        Effect.suspend(() => {
          if (threadSweepStates.get(threadId) === "rerun") return sweepThread(threadId);
          threadSweepStates.delete(threadId);
          return Effect.void;
        }),
      ),
    );
  const enqueueThread = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const state = threadSweepStates.get(threadId);
      if (state === "running") threadSweepStates.set(threadId, "rerun");
      if (state !== undefined) return Effect.void;
      threadSweepStates.set(threadId, "queued");
      return sweepThread(threadId).pipe(FiberSet.run(threadSweeps), Effect.asVoid);
    });

  // Settle scripts run one at a time: a script may clean up across the repository, and a burst of
  // settlements (a restart sweep, a bulk settle) would otherwise start one shell per thread at once.
  const settleScriptRuns = yield* FiberSet.make<void>();
  const settleScriptSlot = yield* Semaphore.make(1);
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  // Scripts waiting for the last open thread in their worktree, bound to that worktree.
  const heldSettleScripts = new Map<
    ThreadId,
    { readonly worktreePath: string; readonly settledAt: DateTime.Utc }
  >();
  const clearHeldSettleScript = (threadId: ThreadId, settledAt?: DateTime.Utc) => {
    if (settledAt === undefined) {
      heldSettleScripts.delete(threadId);
      return;
    }
    const held = heldSettleScripts.get(threadId);
    if (held !== undefined && DateTime.Equivalence(held.settledAt, settledAt)) {
      heldSettleScripts.delete(threadId);
    }
  };
  const managedTargetPathsOf = (
    thread: Pick<OrchestrationV2ThreadShell, "worktreePath" | "workspace">,
  ): ReadonlyArray<string> =>
    thread.workspace !== undefined
      ? thread.workspace.resources
          .filter((resource) => resource.ownership === "managed")
          .map((resource) => resource.checkoutRoot)
      : thread.worktreePath === null
        ? []
        : [thread.worktreePath];

  // Skip settle scripts in shared checkouts where other threads may still work.
  const runSettleScript = Effect.fn("ThreadSettlementServiceV2.runSettleScript")(
    function* (threadId: ThreadId, queuedAt: DateTime.Utc) {
      // Leaving the script queued instead runs it again after a restart.
      const dequeue = Effect.sync(() => clearHeldSettleScript(threadId, queuedAt)).pipe(
        Effect.andThen(pendingSettleScripts.settle(threadId, queuedAt)),
      );
      const held = heldSettleScripts.get(threadId);
      const heldIn =
        held !== undefined && DateTime.Equivalence(held.settledAt, queuedAt)
          ? held.worktreePath
          : undefined;
      if (heldIn !== undefined) heldSettleScripts.delete(threadId);
      // Another thread's script in the same worktree already covered this one.
      if (!pendingSettleScripts.isQueued(threadId, queuedAt)) return;
      // Read the thread once the slot is held: it may have re-engaged, moved or gone while queued.
      const settled = yield* readThread(threadId);
      if (settled === null || settled.deletedAt !== null || settled.settledOverride !== "settled")
        return yield* dequeue;
      const settledAt = settled.settledAt;
      const settledAtMs = toMillis(settledAt);
      if (settledAt === null || settledAtMs === null) return yield* dequeue;
      // The run that started this settlement's script dequeues it once its command is written.
      if (settleActionRunAt.get(threadId) === settledAtMs) return;
      const workspace = settled.workspace;
      const targets = workspace
        ? workspace.resources
            .filter((resource) => resource.ownership === "managed")
            .map((resource) => ({
              path: resource.checkoutRoot,
              rootIds: workspace.bindings
                .filter((binding) => binding.resourceId === resource.id)
                .map((binding) => binding.rootId),
            }))
        : settled.worktreePath === null
          ? []
          : [{ path: settled.worktreePath, rootIds: undefined }];
      if (targets.length === 0) return yield* dequeue;
      // A held script tears down the worktree that held it, never the one its thread moved to.
      if (
        heldIn !== undefined &&
        !targets.some(
          (target) =>
            normalizeProjectPathForComparison(target.path) ===
            normalizeProjectPathForComparison(heldIn),
        )
      )
        return yield* dequeue;
      // A move drops the queued row in its own write; a waiting run still finds it in memory.
      if (!(yield* pendingSettleScripts.isPersisted(threadId))) return yield* dequeue;
      // An unwritten command stays queued: a re-emitted settlement or a restart retries it.
      let commandWritten = true;
      let settledQueue = false;
      const coverWorktreePeers = Effect.fnUntraced(function* (
        targetPath: string,
        worktree: Effect.Success<
          ReturnType<ProjectionStore.ProjectionStoreV2Shape["getShellSnapshot"]>
        >,
      ) {
        const normalizedTarget = normalizeProjectPathForComparison(targetPath);
        for (const other of [...worktree.threads, ...worktree.archivedThreads]) {
          if (
            other.id === threadId ||
            other.settledAt === null ||
            !pendingSettleScripts.isQueued(other.id, other.settledAt)
          ) {
            continue;
          }
          const otherSettledAtMs = DateTime.toEpochMillis(other.settledAt);
          settleActionRunAt.set(`${other.id}\0${normalizedTarget}`, otherSettledAtMs);
          const otherTargets = managedTargetPathsOf(other);
          if (
            otherTargets.every(
              (targetCheckout) =>
                settleActionRunAt.get(
                  `${other.id}\0${normalizeProjectPathForComparison(targetCheckout)}`,
                ) === otherSettledAtMs,
            )
          ) {
            // Covered like its own run: a repeated settle event must not queue it again.
            settleActionRunAt.set(other.id, otherSettledAtMs);
            clearHeldSettleScript(other.id, other.settledAt);
            yield* pendingSettleScripts.settle(other.id, other.settledAt);
          }
        }
      });
      const finalizeQueue = Effect.gen(function* () {
        if (settledQueue) return;
        settledQueue = true;
        if (commandWritten) {
          settleActionRunAt.set(threadId, settledAtMs);
          clearHeldSettleScript(threadId, settledAt);
          yield* pendingSettleScripts.settle(threadId, settledAt);
        } else if (settleActionRunAt.get(threadId) === settledAtMs) {
          settleActionRunAt.delete(threadId);
        }
      });
      for (const [index, target] of targets.entries()) {
        const normalizedTarget = normalizeProjectPathForComparison(target.path);
        const targetKey = `${threadId}\0${normalizedTarget}`;
        if (settleActionRunAt.get(targetKey) === settledAtMs) continue;
        if (!(yield* fileSystem.exists(target.path))) {
          const project = Option.getOrUndefined(yield* projectStore.getShell(settled.projectId));
          if (
            project !== undefined &&
            settleProjectScript(resolveProjectScripts(yield* settingsService.getSettings, project))
          ) {
            yield* Effect.logWarning(
              "settle script skipped: the thread's worktree no longer exists",
              {
                threadId,
                worktreePath: target.path,
              },
            );
          }
          continue;
        }
        // A fork, side chat or subagent must not clean any checkout its parent still owns.
        const parent =
          settled.lineage.parentThreadId === null
            ? null
            : yield* readThread(settled.lineage.parentThreadId);
        if (
          (parent?.worktreePath != null &&
            normalizeProjectPathForComparison(parent.worktreePath) === normalizedTarget) ||
          parent?.workspace?.resources.some(
            (resource) =>
              normalizeProjectPathForComparison(resource.checkoutRoot) === normalizedTarget,
          )
        )
          continue;
        const thread = yield* readThread(threadId);
        if (
          thread === null ||
          thread.deletedAt !== null ||
          thread.settledOverride !== "settled" ||
          toMillis(thread.settledAt) !== settledAtMs ||
          thread.worktreePath !== settled.worktreePath ||
          thread.workspace?.id !== workspace?.id
        )
          return yield* dequeue;
        const worktree = yield* projections.getShellSnapshot({ worktreePath: target.path });
        // Stays queued: the last thread to leave the worktree retries it.
        if (worktreeUsedByOtherThread(threadId, worktree)) {
          heldSettleScripts.set(threadId, { worktreePath: target.path, settledAt: queuedAt });
          return;
        }
        const run = yield* projectScripts.runForThread({
          threadId,
          projectId: thread.projectId,
          worktreePath: target.path,
          ...(target.rootIds ? { repositoryRootIds: target.rootIds } : {}),
          trigger: "settle",
          observeCompletion: {},
        });
        const written =
          run.status === "started" ? yield* run.commandWritten ?? Effect.succeed(true) : true;
        if (written) {
          settleActionRunAt.set(targetKey, settledAtMs);
          yield* coverWorktreePeers(target.path, worktree);
        } else {
          commandWritten = false;
        }
        if (index === targets.length - 1) {
          yield* finalizeQueue;
        }
        if (run.status === "started" && run.completion) {
          // Interrupting the completion closes the script's terminal, so only the wait is bounded.
          const completion = yield* run.completion.pipe(Effect.forkDetach);
          const finished = yield* Fiber.await(completion).pipe(
            Effect.timeoutOption(SETTLE_SCRIPT_SLOT_TIMEOUT),
          );
          if (Option.isNone(finished)) {
            yield* Effect.logWarning("settle script still running; starting the next one", {
              threadId,
              worktreePath: target.path,
              terminalId: run.terminalId,
            });
          }
        }
      }
      // Only a written command dequeues; otherwise a re-emitted settlement or a restart retries it.
      yield* finalizeQueue;
    },
    (effect, threadId, queuedAt) =>
      effect.pipe(
        // A failure would fail again on every start; only a shutdown leaves the script queued.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("running a settle script failed", {
              threadId,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.andThen(Effect.sync(() => clearHeldSettleScript(threadId, queuedAt))),
              Effect.andThen(pendingSettleScripts.settle(threadId, queuedAt)),
            ),
        ),
        settleScriptSlot.withPermits(1),
        pendingSettleScripts.track(threadId),
      ),
  );

  const cleanUpSettledThread = Effect.fn("ThreadSettlementServiceV2.cleanUpSettledThread")(
    function* (threadId: ThreadId) {
      const settled = yield* readThread(threadId);
      if (settled === null || settled.deletedAt !== null || settled.settledOverride !== "settled") {
        // Its settlement queued a script before this state change, but none will run now; without
        // clearing it, storage cleanup would keep the worktree forever.
        clearHeldSettleScript(threadId);
        yield* pendingSettleScripts.dequeue(threadId);
        return;
      }
      const settledAt =
        (settled.workspace !== undefined
          ? settled.workspace.resources.some((resource) => resource.ownership === "managed")
          : settled.worktreePath !== null) &&
        settled.settledAt !== null &&
        settleActionRunAt.get(threadId) !== toMillis(settled.settledAt) &&
        // Marking it here keeps storage cleanup off the worktree while its terminals close.
        (yield* pendingSettleScripts.enqueue(threadId, settled.settledAt))
          ? settled.settledAt
          : null;
      const releaseSettlement =
        settledAt === null
          ? Effect.sync(() => clearHeldSettleScript(threadId)).pipe(
              Effect.andThen(pendingSettleScripts.dequeue(threadId)),
            )
          : Effect.sync(() => clearHeldSettleScript(threadId, settledAt)).pipe(
              Effect.andThen(pendingSettleScripts.settle(threadId, settledAt)),
            );
      const cleanup = yield* cleanUpRuntime(threadId);
      // A failure keeps the queue for the recovery sweep to retry.
      if (cleanup === "failed") return;
      if (cleanup === "changed") {
        const latest = yield* readThread(threadId);
        // Re-engaged or deleted: the settlement that queued the script is gone.
        if (latest === null || latest.deletedAt !== null || latest.settledOverride !== "settled") {
          yield* releaseSettlement;
          return;
        }
        // Still settled but its retirement moved, such as a just-archived thread. Retry once with
        // the mode its latest state selects, then let the settle script run.
        const retried = yield* cleanUpRuntime(threadId);
        if (retried === "failed") return;
        if (retried === "changed") {
          yield* releaseSettlement;
          return;
        }
      }
      if (settledAt === null) return;
      yield* runSettleScript(threadId, settledAt).pipe(FiberSet.run(settleScriptRuns));
    },
    (effect, threadId) =>
      cleanupLock.withLock(threadId, effect).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("cleaning up a settled thread failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );

  // A thread that settles, archives, is deleted or moves may be the last one a held script waited
  // for. The event names only that thread's new state, so every held script re-checks its own worktree.
  const retryHeldSettleScripts = Effect.suspend(() =>
    Effect.forEach(
      [...heldSettleScripts],
      ([threadId, { settledAt }]) => {
        if (!pendingSettleScripts.isQueued(threadId, settledAt)) {
          clearHeldSettleScript(threadId, settledAt);
          return Effect.void;
        }
        return runSettleScript(threadId, settledAt).pipe(FiberSet.run(settleScriptRuns));
      },
      { discard: true },
    ),
  );

  const isForegroundItem = makeForegroundWorkTracker();
  const processEvent = (event: OrchestrationV2DomainEvent) => {
    const foreground = isForegroundItem(event);
    switch (event.type) {
      case "thread.settled":
        return cleanUpSettledThread(event.threadId).pipe(
          Effect.andThen(retryHeldSettleScripts),
          Effect.andThen(enqueueFullSweep()),
        );
      case "thread.archived":
      case "thread.deleted":
        return retryHeldSettleScripts.pipe(Effect.andThen(enqueueFullSweep()));
      case "thread.metadata-updated":
        return retryHeldSettleScripts;
      case "thread.pull-request-link-updated":
      case "thread.pull-request-synced":
      case "thread.issue-synced":
      case "provider-session.detached":
      case "run.background-work-cancelled":
        return enqueueThread(event.threadId);
      // Sweep only when the work can have ended: progress updates cannot settle anything.
      case "subagent.updated":
        return isOrchestrationV2WorkActive(event.payload.status)
          ? Effect.void
          : enqueueThread(event.threadId);
      case "provider-thread.updated":
        return backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])
          ? Effect.void
          : enqueueThread(event.threadId);
      case "turn-item.updated": {
        const item = event.payload;
        if (
          item.type === "command_execution" &&
          !isOrchestrationV2WorkActive(item.status) &&
          sourceControlDefinitions.definitions.some(
            (definition) => definition.changeRequestCloseCommand?.test(item.input) === true,
          )
        ) {
          shellClosedThreads.add(event.threadId);
        }
        return !foreground && turnItemUpdateCanEndBackgroundWork(item)
          ? enqueueThread(event.threadId)
          : Effect.void;
      }
      case "provider-session.updated":
        return event.payload.status !== "starting" && event.payload.status !== "running"
          ? enqueueThread(event.threadId)
          : Effect.void;
      case "run.updated":
        if (event.payload.status === "completed") {
          completedRunIds.set(event.threadId, event.payload.id);
        }
        return ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
          event.payload.status,
        )
          ? enqueueThread(event.threadId)
          : Effect.void;
      default:
        return Effect.void;
    }
  };

  const start: ThreadSettlementServiceV2["Service"]["start"] = Effect.fn(
    "ThreadSettlementServiceV2.start",
  )(function* () {
    const settingsChanges = yield* settingsService.subscribeChanges;
    const mergedPullRequests = yield* pullRequests.subscribeMerges;
    const events = orchestrator.streamDomainEvents;
    const initialSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    let lastSettlementSettings = autoSettlementSettingsKey(initialSettings);
    // Settlements whose script had not started before the last stop.
    yield* forkParked(
      Effect.forEach(pendingSettleScripts.unstarted, (script) =>
        runSettleScript(script.threadId, script.settledAt).pipe(FiberSet.run(settleScriptRuns)),
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        yield* enqueueFullSweep();
        yield* fullSweeps.drain;
      }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid),
    );
    yield* forkParked(
      Stream.runForEach(settingsChanges, (settings) => {
        const key = autoSettlementSettingsKey(settings);
        if (key === lastSettlementSettings) {
          return Effect.void;
        }
        lastSettlementSettings = key;
        return enqueueFullSweep();
      }),
    );
    yield* forkParked(Stream.runForEach(mergedPullRequests, (event) => runSweep(event)));
    yield* forkParked(Stream.runForEach(pullRequests.subscribeRefreshes, pauseQuietReads));
    yield* forkParked(
      Stream.runForEach(events, processEvent).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Thread settlement event stream failed", { cause }),
        ),
      ),
    );
  });

  return {
    start,
    drain: Effect.andThen(fullSweeps.drain, FiberSet.awaitEmpty(threadSweeps)),
  } satisfies ThreadSettlementServiceV2["Service"];
});
