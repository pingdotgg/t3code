import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectScripts, settleProjectScript } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import {
  CommandId,
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type ProjectId,
  type ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import {
  makeNoPullRequestRechecks,
  nextNoPullRequestRecheckAtMs,
  NO_PR_RECHECK_MIN_MS,
} from "./noPullRequestRechecks.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { QUIET_AFTER_MS, QUIET_SYNC_INTERVAL_MS } from "./PullRequestSyncReactor.ts";

export interface SettlementPullRequest {
  readonly state: "open" | "closed" | "merged";
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const MIN_SWEEP_INTERVAL_MS = 60 * 1_000;
const MAX_DEADLINE_SLEEP_MS = 5 * 60 * 1_000;
const NO_REMOTE_SWEEP_INTERVAL_MS = 15 * 60 * 1_000;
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

function pullRequestMatchesProject(
  pullRequest: GitManager.GitBranchPullRequest,
  project: {
    readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
  },
): boolean {
  return (
    pullRequest.repositoryKey !== null &&
    project.repositoryIdentity != null &&
    sourceControlDefinitions.canonicalRepositoryKey(pullRequest.repositoryKey) ===
      sourceControlDefinitions.canonicalRepositoryKey(project.repositoryIdentity.canonicalKey)
  );
}

function branchPullRequestKey(pullRequest: GitManager.GitBranchPullRequest): string | null {
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(pullRequest.url)?.link;
  if (parsed !== undefined && parsed.number === pullRequest.number) {
    return threadPullRequestKeyOf(parsed);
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

/** Match client effectiveSnoozed so agents and sidebar agree. */
export function isSnoozed(
  thread: Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    | "snoozedUntil"
    | "snoozedAt"
    | "latestRunCompletedAt"
    | "status"
    | "pendingRuntimeRequest"
    | "pendingGuestMessageCount"
  >,
  nowMs: number,
): boolean {
  const snoozedUntilMs = toMillis(thread.snoozedUntil);
  if (snoozedUntilMs === null || snoozedUntilMs <= nowMs) return false;
  // Same as the client: a waiting guest message wakes the thread, and the snooze stays stored.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  const snoozedAtMs = toMillis(thread.snoozedAt);
  if (
    thread.pendingRuntimeRequest !== null &&
    (thread.pendingRuntimeRequest.kind !== "user_input" ||
      snoozedAtMs === null ||
      DateTime.toEpochMillis(thread.pendingRuntimeRequest.createdAt) > snoozedAtMs)
  ) {
    return false;
  }
  const completedAtMs = toMillis(thread.latestRunCompletedAt);
  const wokeOnError =
    thread.status === "failed" &&
    (snoozedAtMs === null || (completedAtMs !== null && completedAtMs > snoozedAtMs));
  return !wokeOnError;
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
    const latest = links.reduce((current, candidate) =>
      linkTerminalAtMs(candidate) > linkTerminalAtMs(current) ? candidate : current,
    );
    pullRequest =
      latest.snapshot === null
        ? null
        : {
            state: latest.snapshot.state,
            mergedAt: latest.snapshot.mergedAt ?? null,
            closedAt: latest.snapshot.closedAt ?? null,
          };
  }
  if (!isAutoSettlementCandidate(thread, input.nowMs)) return null;
  const activityAtMs = threadActivityAtMs(thread);
  if (pullRequest !== null && pullRequestSettles(thread, pullRequest, input.autoSettleOnMerge)) {
    return DateTime.makeUnsafe(activityAtMs);
  }
  // Snooze defers inactivity settlement only; a finished pull request still settles the thread.
  if (isSnoozed(thread, input.nowMs)) return null;
  const hasPullRequest =
    hasOpenLink ||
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

export class ThreadSettlementServiceV2 extends Context.Service<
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
  const pullRequests = yield* PullRequestService.PullRequestService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  // A shell merge or close sends no event, and the branch lookup caches an open pull request for
  // a minute, so these threads' next lookup reads the host fresh.
  const shellClosedThreads = new Set<ThreadId>();
  // Each summary read can be a host CLI process (one `az` per read on Azure DevOps), so a quiet
  // open pull request is read on the sync reactor's quiet cadence rather than every sweep.
  const quietOpenReadAt = new Map<string, number>();
  const quietReadKey = (reference: {
    readonly projectId: string;
    readonly repository: string;
    readonly number: number;
  }) => `${reference.projectId}\0${reference.repository.toLowerCase()}\0${reference.number}`;
  // A host can finish a merge minutes after the app's merge action and its refresh, and Azure's
  // updatedAt never moves while open, so pull requests stay on the fast cadence for a while after.
  // Sweeps that started before the pause fail the same check, so their reads record nothing.
  let quietPausedAtMs = Number.NEGATIVE_INFINITY;
  type SweepDeadlineKind = "required" | "opportunistic";
  interface ThreadDeadlineEntry {
    readonly requiredMs: number | null;
    readonly opportunisticMs: number | null;
    readonly epoch: number;
  }
  const minNullable = (left: number | null, right: number | null): number | null => {
    if (left === null) return right;
    if (right === null) return left;
    return Math.min(left, right);
  };
  const sweepScheduleWake = yield* Queue.sliding<void>(1);
  let nextRequiredSweepAtMs: number | null = null;
  let nextOpportunisticSweepAtMs: number | null = null;
  let fullRequiredDeadlineMs: number | null = null;
  let fullOpportunisticDeadlineMs: number | null = null;
  const threadDeadlines = new Map<ThreadId, ThreadDeadlineEntry>();
  let deadlineEpoch = 0;
  let scheduleVersion = 0;
  const setScheduledSweeps = (requiredMs: number | null, opportunisticMs: number | null) => {
    if (nextRequiredSweepAtMs === requiredMs && nextOpportunisticSweepAtMs === opportunisticMs) {
      return;
    }
    nextRequiredSweepAtMs = requiredMs;
    nextOpportunisticSweepAtMs = opportunisticMs;
    scheduleVersion += 1;
    Queue.offerUnsafe(sweepScheduleWake, undefined);
  };
  const recomputeScheduledSweepAt = () => {
    let earliestRequired = fullRequiredDeadlineMs;
    let earliestOpportunistic = fullOpportunisticDeadlineMs;
    for (const entry of threadDeadlines.values()) {
      earliestRequired = minNullable(earliestRequired, entry.requiredMs);
      earliestOpportunistic = minNullable(earliestOpportunistic, entry.opportunisticMs);
    }
    setScheduledSweeps(earliestRequired, earliestOpportunistic);
  };
  const setFullSweepDeadlines = (
    requiredMs: number | null,
    opportunisticMs: number | null,
    sweepStartEpoch: number,
  ) => {
    for (const [id, entry] of threadDeadlines) {
      if (entry.epoch <= sweepStartEpoch) threadDeadlines.delete(id);
    }
    fullRequiredDeadlineMs = requiredMs;
    fullOpportunisticDeadlineMs = opportunisticMs;
    recomputeScheduledSweepAt();
  };
  const pullFullSweepDeadlineEarlier = (targetMs: number | null, kind: SweepDeadlineKind) => {
    if (targetMs === null) return;
    if (kind === "required") {
      if (fullRequiredDeadlineMs === null || targetMs < fullRequiredDeadlineMs) {
        fullRequiredDeadlineMs = targetMs;
        recomputeScheduledSweepAt();
      }
    } else if (fullOpportunisticDeadlineMs === null || targetMs < fullOpportunisticDeadlineMs) {
      fullOpportunisticDeadlineMs = targetMs;
      recomputeScheduledSweepAt();
    }
  };
  const setThreadDeadlines = (
    threadId: ThreadId,
    requiredMs: number | null,
    opportunisticMs: number | null,
  ) => {
    if (requiredMs === null && opportunisticMs === null) {
      if (!threadDeadlines.delete(threadId)) return;
    } else {
      threadDeadlines.set(threadId, {
        requiredMs,
        opportunisticMs,
        epoch: ++deadlineEpoch,
      });
    }
    recomputeScheduledSweepAt();
  };
  const pullThreadDeadlineEarlier = (
    threadId: ThreadId,
    targetMs: number | null,
    kind: SweepDeadlineKind,
  ) => {
    if (targetMs === null) return;
    const existing = threadDeadlines.get(threadId);
    const requiredMs =
      kind === "required"
        ? minNullable(existing?.requiredMs ?? null, targetMs)
        : (existing?.requiredMs ?? null);
    const opportunisticMs =
      kind === "opportunistic"
        ? minNullable(existing?.opportunisticMs ?? null, targetMs)
        : (existing?.opportunisticMs ?? null);
    threadDeadlines.set(threadId, {
      requiredMs,
      opportunisticMs,
      epoch: ++deadlineEpoch,
    });
    recomputeScheduledSweepAt();
  };
  const clearElapsedDeadlines = (nowMs: number, clearOpportunistic: boolean) => {
    if (fullRequiredDeadlineMs !== null && fullRequiredDeadlineMs <= nowMs) {
      fullRequiredDeadlineMs = null;
    }
    if (
      clearOpportunistic &&
      fullOpportunisticDeadlineMs !== null &&
      fullOpportunisticDeadlineMs <= nowMs
    ) {
      fullOpportunisticDeadlineMs = null;
    }
    for (const [id, entry] of threadDeadlines) {
      const nextRequired =
        entry.requiredMs !== null && entry.requiredMs <= nowMs ? null : entry.requiredMs;
      const nextOpportunistic =
        clearOpportunistic && entry.opportunisticMs !== null && entry.opportunisticMs <= nowMs
          ? null
          : entry.opportunisticMs;
      if (nextRequired === null && nextOpportunistic === null) {
        threadDeadlines.delete(id);
      } else if (nextRequired !== entry.requiredMs || nextOpportunistic !== entry.opportunisticMs) {
        threadDeadlines.set(id, {
          requiredMs: nextRequired,
          opportunisticMs: nextOpportunistic,
          epoch: entry.epoch,
        });
      }
    }
    recomputeScheduledSweepAt();
  };
  const pauseQuietReads = Effect.fn("ThreadSettlementServiceV2.pauseQuietReads")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    quietPausedAtMs = nowMs;
    const hadQuietOpenReads = quietOpenReadAt.size > 0;
    quietOpenReadAt.clear();
    if (hadQuietOpenReads) {
      pullFullSweepDeadlineEarlier(nowMs + MIN_SWEEP_INTERVAL_MS, "opportunistic");
    }
  });
  const terminals = yield* TerminalManager.TerminalManager;
  const projectScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  // Repeated thread.settled retains settledAt; run the action only once per settlement.
  const settleActionRunAt = new Map<ThreadId, number>();
  const noPullRequestRechecks = makeNoPullRequestRechecks();
  const branchRecheckReads = new Map<
    string,
    { readonly readAtMs: number; readonly found: boolean }
  >();
  const noRemoteGroups = new Set<string>();
  const noRemoteProjects = new Set<ProjectId>();

  const sweep = Effect.fn("ThreadSettlementServiceV2.sweep")(function* (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) {
    const sweepStartEpoch = ++deadlineEpoch;
    // A thread that is not a candidate now (still running) must not keep a merged PR's quiet entry.
    if (mergedPullRequest !== null) yield* pauseQuietReads();
    const settings = yield* settingsService.getSettings;
    const automaticSettlementEnabled = autoSettlementConfigured(settings);
    const threads = yield* projections.getSettlementCandidates(threadId);
    if (threads.length === 0) {
      if (threadId === undefined) setFullSweepDeadlines(null, null, sweepStartEpoch);
      else setThreadDeadlines(threadId, null, null);
      return;
    }
    const opportunisticAllowed =
      mergedPullRequest !== null ||
      threadId !== undefined ||
      (yield* backgroundPolicy.shouldRunOpportunisticWork);
    const projectShells = yield* projectStore.listShells();
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const projects = new Map(projectShells.map((project) => [project.id, project]));
    for (const [key, readAtMs] of quietOpenReadAt) {
      if (nowMs - readAtMs >= QUIET_SYNC_INTERVAL_MS) quietOpenReadAt.delete(key);
    }
    // Merge events resweep all candidates because unlinked threads settle through branch lookup.
    const candidates = threads.filter(
      (thread) =>
        (automaticSettlementEnabled || isDelegatedAppThread(thread)) &&
        isAutoSettlementCandidate(thread, nowMs),
    );
    const settledThreadIds = new Set<ThreadId>();
    const terminalBlockedThreadIds = new Set<ThreadId>();

    // Runs per candidate thread, thousands per sweep on busy servers; the sweep owns the span.
    const settleThread = Effect.fnUntraced(
      function* (thread: (typeof candidates)[number], pullRequest: SettlementPullRequest | null) {
        if (isDelegatedAppThread(thread)) {
          if (isSnoozed(thread, nowMs)) return null;
          if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) {
            terminalBlockedThreadIds.add(thread.id);
            return null;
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
          settledThreadIds.add(thread.id);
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
        if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) {
          terminalBlockedThreadIds.add(thread.id);
          return null;
        }
        const uuid = yield* random.uuidV4();
        yield* orchestrator.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make(`server:auto-settle:${thread.id}:${uuid}`),
          threadId: thread.id,
          snapshotAt: thread.updatedAt,
          settledAt,
        });
        settledThreadIds.add(thread.id);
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
        if (isDelegatedAppThread(thread)) return settleThread(thread, null);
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
      .filter((thread) => visibleThreadPullRequests(thread.pullRequests ?? []).length === 0)
      .filter(
        (thread) =>
          thread.branch !== null ||
          thread.linkedPullRequest != null ||
          thread.branchPullRequest != null,
      );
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
          reference.projectId,
          reference.repository,
          reference.number,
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
        // Only matching PR links settle from this merge event; unrelated links require fresh lookup.
        const matchesMerge =
          mergedPullRequest !== null &&
          reference.projectId === mergedPullRequest.projectId &&
          reference.repository.toLowerCase() === mergedPullRequest.repository.toLowerCase() &&
          reference.number === mergedPullRequest.number;
        if (!matchesMerge && !projects.has(reference.projectId)) {
          return yield* Effect.die(new Error("linked pull request project not found"));
        }
        const readKey = quietReadKey(reference);
        const shellClosed =
          group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
        const hasDeferred = group.some((member) => deferred.has(member.id));
        if (!opportunisticAllowed && !matchesMerge && !shellClosed && !hasDeferred) {
          return undefined;
        }
        if (shellClosed) quietOpenReadAt.delete(readKey);
        else if (!matchesMerge && quietOpenReadAt.has(readKey)) {
          return { state: "open", closedAt: null, mergedAt: null } satisfies SettlementPullRequest;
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
                repository: reference.repository,
                number: reference.number,
              },
              { recoverTransientFailure: false, bypassCache: shellClosed },
            );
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
            const repositoryIdentity = yield* repositoryIdentities.resolve(project.workspaceRoot, {
              refresh: true,
            });
            if (repositoryIdentity === null) return undefined;
            if (pullRequestMatchesProject(current, { repositoryIdentity })) {
              return current;
            }
          }
        }
        return terminal;
      }
      if (thread.branch === null) return null;
      const cwd = lookupCwdByThreadId.get(thread.id);
      const project = projects.get(thread.projectId);
      if (cwd === undefined || project === undefined) {
        return yield* Effect.die(new Error("thread project not found"));
      }
      const refresh = group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
      const key = lookupKey(thread);
      const hasDeferred = group.some((member) => deferred.has(member.id));
      if (!opportunisticAllowed && !refresh && !hasDeferred) {
        return undefined;
      }
      if (scheduledLookups !== null && !refresh && !hasDeferred && !scheduledLookups.has(key)) {
        return undefined;
      }
      const repositoryIdentity = yield* repositoryIdentities.resolve(project.workspaceRoot, {
        refresh,
      });
      if (repositoryIdentity === null) {
        noRemoteGroups.add(key);
        noRemoteProjects.add(project.id);
        return undefined;
      }
      noRemoteGroups.delete(key);
      noRemoteProjects.delete(project.id);
      // Remembered git state is enough to rule a thread out; only an answer
      // that would settle it is confirmed against fresh git state.
      const remembered = yield* git.branchPullRequest(
        { cwd, branch: thread.branch },
        { refresh, confirmTerminal: false },
      );
      noPullRequestRechecks.record(key, nowMs, remembered !== null);
      branchRecheckReads.set(key, { readAtMs: nowMs, found: remembered !== null });
      if (refresh || remembered === null || remembered.state === "open") {
        return ownedByAnotherThread(remembered) ? undefined : remembered;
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
      return ownedByAnotherThread(fresh) ? undefined : fresh;
    });

    // A merge, a shell close and a thread's own events read at once; only scheduled sweeps wait.
    const scheduledLookups =
      mergedPullRequest !== null || threadId !== undefined
        ? null
        : opportunisticAllowed
          ? noPullRequestRechecks.select(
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
            )
          : new Set<string>();
    if (scheduledLookups !== null) {
      for (const key of scheduledLookups) {
        if (branchRecheckReads.get(key)?.found !== true) {
          branchRecheckReads.set(key, { readAtMs: nowMs, found: false });
        }
      }
    }

    const settleDeferred = (group: ReadonlyArray<(typeof lookupCandidates)[number]>) =>
      Effect.forEach(
        group.filter((thread) => deferred.has(thread.id)),
        (thread) => settleThread(thread, null),
        { discard: true },
      );

    // Record failed/non-repo branch reads so idle local repositories back off instead of polling every minute.
    const recordNegativeBranchRecheck = (
      group: ReadonlyArray<(typeof lookupCandidates)[number]>,
    ) => {
      const first = group[0];
      if (
        first === undefined ||
        first.branch === null ||
        first.linkedPullRequest != null ||
        first.branchPullRequest != null
      ) {
        return;
      }
      const key = lookupKey(first);
      noPullRequestRechecks.record(key, nowMs, false);
      branchRecheckReads.set(key, { readAtMs: nowMs, found: false });
    };

    yield* Effect.forEach(
      groups.values(),
      (group) =>
        Effect.gen(function* () {
          // A thread of a project whose folder is not a repository has no branch pull request.
          const pullRequest = yield* pullRequestFor(group).pipe(
            Effect.catchIf(
              (error) => error._tag === "GitCommandError" && error.reason === "not_a_repository",
              () => Effect.sync(() => recordNegativeBranchRecheck(group)),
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
              Effect.sync(() => recordNegativeBranchRecheck(group)).pipe(
                Effect.andThen(
                  Effect.logWarning("automatic thread settlement skipped", {
                    threadIds: group.map((thread) => thread.id),
                    cause: Cause.pretty(cause),
                  }),
                ),
                Effect.andThen(settleDeferred(group)),
              ),
          ),
        ),
      { concurrency: 8, discard: true },
    );
    if (threadId === undefined) {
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

    let nextRequiredDeadlineMs: number | null = null;
    let nextOpportunisticDeadlineMs: number | null = null;
    const noteRequiredDeadline = (atMs: number) => {
      if (nextRequiredDeadlineMs === null || atMs < nextRequiredDeadlineMs) {
        nextRequiredDeadlineMs = atMs;
      }
    };
    const noteOpportunisticDeadline = (atMs: number) => {
      if (nextOpportunisticDeadlineMs === null || atMs < nextOpportunisticDeadlineMs) {
        nextOpportunisticDeadlineMs = atMs;
      }
    };
    for (const thread of threads) {
      if (settledThreadIds.has(thread.id)) continue;
      if (
        thread.archivedAt !== null ||
        thread.settledOverride !== null ||
        thread.pinnedAt != null ||
        thread.autoSettleDisabledAt != null
      ) {
        continue;
      }
      if (terminalBlockedThreadIds.has(thread.id)) {
        noteRequiredDeadline(nowMs + MIN_SWEEP_INTERVAL_MS);
        continue;
      }
      if (threadHasQueuedTurnStart(thread, nowMs)) {
        const messageAtMs = toMillis(thread.latestUserMessageAt);
        if (messageAtMs !== null) {
          noteRequiredDeadline(messageAtMs + Orchestrator.QUEUED_TURN_START_GRACE_MS + 1);
        }
        continue;
      }
      const delegated = isDelegatedAppThread(thread);
      if (!automaticSettlementEnabled && !delegated) continue;
      if (!isAutoSettlementCandidate(thread, nowMs)) continue;
      if (delegated) {
        const snoozedUntilMs = toMillis(thread.snoozedUntil);
        if (snoozedUntilMs !== null && isSnoozed(thread, nowMs)) {
          noteRequiredDeadline(snoozedUntilMs);
        }
        continue;
      }
      const projectSettings = resolveProjectSettings(settings, thread.projectId).settings;
      const visibleLinks = visibleThreadPullRequests(thread.pullRequests ?? []);
      const hasOpenLink = visibleLinks.some((link) => link.snapshot?.state === "open");
      const hasPullRequest =
        hasOpenLink || thread.linkedPullRequest != null || thread.branchPullRequest != null;
      if (
        projectSettings.sidebarAutoSettleAfterDays !== null &&
        !(projectSettings.sidebarAutoSettleKeepPullRequests && hasPullRequest)
      ) {
        const activityAtMs = threadActivityAtMs(thread);
        const snoozedUntilMs = toMillis(thread.snoozedUntil);
        if (snoozedUntilMs !== null && isSnoozed(thread, nowMs)) {
          noteRequiredDeadline(
            snoozedUntilMs + projectSettings.sidebarAutoSettleAfterDays * DAY_MS + 1,
          );
        } else {
          const timerWakeAtMs =
            snoozedUntilMs !== null && snoozedUntilMs <= nowMs ? snoozedUntilMs : null;
          const inactivityAtMs =
            latestMillis([activityAtMs, toMillis(thread.lastSnoozeWakeAt), timerWakeAtMs]) ??
            activityAtMs;
          noteRequiredDeadline(
            inactivityAtMs + projectSettings.sidebarAutoSettleAfterDays * DAY_MS + 1,
          );
        }
      }
      if (visibleLinks.length === 0) {
        const reference = thread.linkedPullRequest ?? thread.branchPullRequest;
        if (reference != null) {
          const readKey = quietReadKey(reference);
          const quietReadAt = quietOpenReadAt.get(readKey);
          if (quietReadAt !== undefined && nowMs - quietPausedAtMs >= QUIET_SYNC_INTERVAL_MS) {
            noteOpportunisticDeadline(quietReadAt + QUIET_SYNC_INTERVAL_MS);
          } else {
            noteOpportunisticDeadline(opportunisticAllowed ? nowMs + MIN_SWEEP_INTERVAL_MS : nowMs);
          }
        } else if (thread.branch !== null) {
          const key = lookupKey(thread);
          if (noRemoteGroups.has(key) || noRemoteProjects.has(thread.projectId)) {
            const read = branchRecheckReads.get(key);
            const minRecheckAtMs =
              read !== undefined && !read.found
                ? nextNoPullRequestRecheckAtMs(read.readAtMs, threadActivityAtMs(thread))
                : nowMs + NO_REMOTE_SWEEP_INTERVAL_MS;
            noteOpportunisticDeadline(
              Math.max(nowMs + NO_REMOTE_SWEEP_INTERVAL_MS, minRecheckAtMs),
            );
          } else {
            const read = branchRecheckReads.get(key);
            if (read === undefined || read.found) {
              noteOpportunisticDeadline(
                opportunisticAllowed ? nowMs + MIN_SWEEP_INTERVAL_MS : nowMs,
              );
            } else {
              noteOpportunisticDeadline(
                nextNoPullRequestRecheckAtMs(read.readAtMs, threadActivityAtMs(thread)),
              );
            }
          }
        }
      }
    }
    const clampedRequiredMs =
      nextRequiredDeadlineMs === null
        ? null
        : Math.max(nowMs + MIN_SWEEP_INTERVAL_MS, nextRequiredDeadlineMs);
    const clampedOpportunisticMs =
      nextOpportunisticDeadlineMs === null
        ? null
        : opportunisticAllowed
          ? Math.max(nowMs + MIN_SWEEP_INTERVAL_MS, nextOpportunisticDeadlineMs)
          : nextOpportunisticDeadlineMs;
    if (threadId === undefined) {
      setFullSweepDeadlines(clampedRequiredMs, clampedOpportunisticMs, sweepStartEpoch);
    } else {
      setThreadDeadlines(threadId, clampedRequiredMs, clampedOpportunisticMs);
    }
  });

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
          }).pipe(
            Effect.andThen(
              DateTime.now.pipe(
                Effect.tap((now) =>
                  Effect.sync(() => {
                    const retryAtMs = DateTime.toEpochMillis(now) + MIN_SWEEP_INTERVAL_MS;
                    if (threadId === undefined) {
                      pullFullSweepDeadlineEarlier(retryAtMs, "required");
                    } else {
                      pullThreadDeadlineEarlier(threadId, retryAtMs, "required");
                    }
                  }),
                ),
                Effect.asVoid,
              ),
            ),
          ),
      ),
    );
  let fullSweepPending = false;
  // A thread that just stopped must not wait behind a full sweep or another thread's host
  // reads: clients hold it in Working only briefly, so a late settle makes it appear and then vanish.
  const fullSweeps = yield* makeDrainableWorker(() => {
    // Clear at the start so events during this sweep can request one follow-up.
    fullSweepPending = false;
    return runSweep(null);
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

  // Skip settle scripts in shared checkouts where other threads may still work.
  const runSettleScript = Effect.fn("ThreadSettlementServiceV2.runSettleScript")(
    function* (threadId: ThreadId, queuedAt: DateTime.Utc) {
      // Leaving the script queued instead runs it again after a restart.
      const dequeue = pendingSettleScripts.settle(threadId, queuedAt);
      // Read the thread once the slot is held: it may have re-engaged, moved or gone while queued.
      const queued = yield* projections.getThread(threadId);
      if (queued.deletedAt !== null || queued.settledOverride !== "settled") return yield* dequeue;
      const worktreePath = queued.worktreePath;
      if (worktreePath === null) return yield* dequeue;
      if (!(yield* fileSystem.exists(worktreePath))) {
        yield* dequeue;
        // A settle script that tears something down would otherwise be skipped with no trace.
        const project = Option.getOrUndefined(yield* projectStore.getShell(queued.projectId));
        if (
          project !== undefined &&
          settleProjectScript(resolveProjectScripts(yield* settingsService.getSettings, project))
        ) {
          yield* Effect.logWarning(
            "settle script skipped: the thread's worktree no longer exists",
            { threadId, worktreePath },
          );
        }
        return;
      }
      // Recheck after worktree I/O; only live, settled threads may run scripts.
      const thread = yield* projections.getThread(threadId);
      if (thread.deletedAt !== null || thread.settledOverride !== "settled") return yield* dequeue;
      if (thread.worktreePath !== worktreePath) return yield* dequeue;
      const settledAt = thread.settledAt;
      const settledAtMs = toMillis(settledAt);
      if (settledAt === null || settledAtMs === null) return yield* dequeue;
      // The run that started this settlement's script dequeues it once its command is written.
      if (settleActionRunAt.get(threadId) === settledAtMs) return;
      // The parent's worktree belongs to the parent; shared-worktree children
      // (subagents, forks, side chats) skip duplicate cleanup there.
      if (thread.lineage.parentThreadId !== null) {
        const parent = yield* projections.getThread(thread.lineage.parentThreadId).pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
          }),
        );
        if (parent?.worktreePath === worktreePath) return yield* dequeue;
      }
      const run = yield* projectScripts.runForThread({
        threadId,
        projectId: thread.projectId,
        worktreePath,
        trigger: "settle",
        observeCompletion: {},
      });
      settleActionRunAt.set(threadId, settledAtMs);
      yield* (
        run.status === "started"
          ? (run.commandWritten ?? Effect.succeed(true))
          : Effect.succeed(true)
      ).pipe(
        // An unwritten command stays queued: a re-emitted settlement or a restart retries it.
        Effect.flatMap((written) =>
          written
            ? // The script that ran is for the thread's current settlement, which may be newer.
              pendingSettleScripts.settle(threadId, settledAt)
            : Effect.sync(() => {
                if (settleActionRunAt.get(threadId) === settledAtMs) {
                  settleActionRunAt.delete(threadId);
                }
              }),
        ),
        FiberSet.run(settleScriptRuns),
      );
      if (run.status === "started" && run.completion) {
        // Interrupting the completion closes the script's terminal, so only the wait is bounded:
        // a script that never finishes keeps running but stops holding back later settlements.
        const completion = yield* run.completion.pipe(Effect.forkDetach);
        const finished = yield* Fiber.await(completion).pipe(
          Effect.timeoutOption(SETTLE_SCRIPT_SLOT_TIMEOUT),
        );
        if (Option.isNone(finished)) {
          yield* Effect.logWarning("settle script still running; starting the next one", {
            threadId,
            worktreePath,
            terminalId: run.terminalId,
          });
        }
      }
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
            }).pipe(Effect.andThen(pendingSettleScripts.settle(threadId, queuedAt))),
        ),
        settleScriptSlot.withPermits(1),
        pendingSettleScripts.track(threadId),
      ),
  );

  const cleanUpSettledThread = Effect.fn("ThreadSettlementServiceV2.cleanUpSettledThread")(
    function* (threadId: ThreadId) {
      const settled = yield* projections.getThread(threadId);
      if (settled.deletedAt !== null || settled.settledOverride !== "settled") return;
      const settledAt =
        settled.worktreePath !== null &&
        settled.settledAt !== null &&
        settleActionRunAt.get(threadId) !== toMillis(settled.settledAt)
          ? settled.settledAt
          : null;
      // The settlement's write persisted the queue entry; marking it here keeps storage cleanup
      // off the worktree while its terminals close.
      if (settledAt !== null) yield* pendingSettleScripts.enqueue(threadId, settledAt);
      yield* terminals.closeOnSettle({ threadId });
      if (settledAt === null) return;
      yield* runSettleScript(threadId, settledAt).pipe(FiberSet.run(settleScriptRuns));
    },
    (effect, threadId) =>
      effect.pipe(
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

  const scheduleThreadWakeFromNow = (
    threadId: ThreadId,
    offsetMs: number,
    kind: SweepDeadlineKind,
  ) =>
    DateTime.now.pipe(
      Effect.tap((now) =>
        Effect.sync(() =>
          pullThreadDeadlineEarlier(threadId, DateTime.toEpochMillis(now) + offsetMs, kind),
        ),
      ),
      Effect.asVoid,
    );

  const processEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "thread.created":
      case "thread.metadata-updated":
        return Effect.gen(function* () {
          const settings = yield* settingsService.getSettings.pipe(
            Effect.orElseSucceed(() => null),
          );
          const inactivityConfigured =
            settings !== null &&
            (settings.sidebarAutoSettleAfterDays !== null ||
              Object.values(settings.projectSettingsOverrides).some(
                (entry) =>
                  entry.sidebarAutoSettleAfterDays !== undefined &&
                  entry.sidebarAutoSettleAfterDays !== null,
              ));
          yield* scheduleThreadWakeFromNow(
            event.threadId,
            event.payload.linkedPullRequest != null || event.payload.branchPullRequest != null
              ? MIN_SWEEP_INTERVAL_MS
              : NO_PR_RECHECK_MIN_MS,
            "opportunistic",
          );
          if (inactivityConfigured) {
            yield* scheduleThreadWakeFromNow(event.threadId, MIN_SWEEP_INTERVAL_MS, "required");
          }
        });
      case "thread.snoozed": {
        const snoozedUntilMs = toMillis(event.payload.snoozedUntil);
        return snoozedUntilMs === null
          ? Effect.void
          : DateTime.now.pipe(
              Effect.tap((now) =>
                Effect.sync(() =>
                  pullThreadDeadlineEarlier(
                    event.threadId,
                    Math.max(DateTime.toEpochMillis(now) + MIN_SWEEP_INTERVAL_MS, snoozedUntilMs),
                    "required",
                  ),
                ),
              ),
              Effect.asVoid,
            );
      }
      case "thread.unarchived":
      case "thread.unsettled":
      case "thread.unsnoozed":
      case "thread.unpinned":
      case "thread.auto-settle-set":
        return scheduleThreadWakeFromNow(event.threadId, MIN_SWEEP_INTERVAL_MS, "required");
      case "thread.settled":
        return cleanUpSettledThread(event.threadId).pipe(Effect.andThen(enqueueFullSweep()));
      case "thread.archived":
        return Effect.sync(() => setThreadDeadlines(event.threadId, null, null)).pipe(
          Effect.andThen(enqueueFullSweep()),
        );
      case "thread.deleted":
        return Effect.sync(() => {
          settleActionRunAt.delete(event.threadId);
          setThreadDeadlines(event.threadId, null, null);
        }).pipe(Effect.andThen(enqueueFullSweep()));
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
        return turnItemUpdateCanEndBackgroundWork(item)
          ? enqueueThread(event.threadId)
          : Effect.void;
      }
      case "provider-session.updated":
        return event.payload.status !== "starting" && event.payload.status !== "running"
          ? enqueueThread(event.threadId)
          : Effect.void;
      case "run.updated":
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
    // Sleep until the earliest real settlement/PR-recheck deadline instead of polling every minute;
    // parks completely (0 wakeups/s) when nothing can settle on a timer.
    yield* forkParked(
      Effect.gen(function* () {
        yield* enqueueFullSweep();
        yield* fullSweeps.drain;
        while (true) {
          const version = scheduleVersion;
          const requiredTarget = nextRequiredSweepAtMs;
          const opportunisticTarget = nextOpportunisticSweepAtMs;
          if (requiredTarget === null && opportunisticTarget === null) {
            if (scheduleVersion !== version) continue;
            yield* Queue.take(sweepScheduleWake);
            continue;
          }
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const requiredDue = requiredTarget !== null && requiredTarget <= nowMs;
          const opportunisticDue = opportunisticTarget !== null && opportunisticTarget <= nowMs;
          if (!requiredDue && !opportunisticDue) {
            const target = minNullable(requiredTarget, opportunisticTarget)!;
            // A timer does not count time the host spends asleep, so recheck the clock at least this often.
            const delayMs = Math.min(target - nowMs, MAX_DEADLINE_SLEEP_MS);
            yield* Queue.clear(sweepScheduleWake);
            if (scheduleVersion !== version) continue;
            yield* Queue.take(sweepScheduleWake).pipe(
              Effect.timeoutOption(Duration.millis(delayMs)),
            );
            continue;
          }
          if (requiredDue) {
            const opportunisticAllowed = yield* backgroundPolicy.shouldRunOpportunisticWork;
            clearElapsedDeadlines(Math.max(nowMs, requiredTarget), opportunisticAllowed);
            yield* enqueueFullSweep();
            yield* fullSweeps.drain;
            continue;
          }
          // Only opportunistic PR-recheck work is due: park until a client is active
          // or the next genuine settlement deadline / schedule change arrives.
          if (!(yield* backgroundPolicy.shouldRunOpportunisticWork)) {
            yield* Queue.clear(sweepScheduleWake);
            if (scheduleVersion !== version) continue;
            const park = Effect.raceFirst(
              Queue.take(sweepScheduleWake),
              backgroundPolicy.waitForOpportunisticWork,
            );
            if (requiredTarget !== null) {
              const requiredDelayMs = Math.min(
                Math.max(0, requiredTarget - nowMs),
                MAX_DEADLINE_SLEEP_MS,
              );
              yield* park.pipe(Effect.timeoutOption(Duration.millis(requiredDelayMs)));
            } else {
              yield* park;
            }
            continue;
          }
          clearElapsedDeadlines(Math.max(nowMs, opportunisticTarget!), true);
          yield* enqueueFullSweep();
          yield* fullSweeps.drain;
        }
      }),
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
