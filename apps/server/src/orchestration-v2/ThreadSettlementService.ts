import * as NodeOS from "node:os";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  taskResultAwaitsDelivery,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectScripts, settleProjectScript } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2SharedWorktreeSettlement,
  type OrchestrationV2ThreadShell,
  type ThreadAutoSettledReason,
} from "@t3tools/contracts/orchestrationV2";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { linkCreatedPullRequest } from "../git/linkCreatedPullRequest.ts";
import * as ParkedWork from "./ParkedWork.ts";
import { checkMissingWorktreeBranch } from "./missingWorktreeBranch.ts";
import {
  committedWorkOf,
  makeCommittedBranchCheck,
  type CommittedBranchCheck,
} from "./committedBranches.ts";
import { observeWorkspaceStarts, withWorkspaceProcessStart } from "../workspace/workspaceLease.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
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
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { QUIET_AFTER_MS, QUIET_SYNC_INTERVAL_MS } from "./PullRequestSyncReactor.ts";
import {
  agentStartedSettlementBlockers,
  isCancelledBeforeStart,
  type AgentStartedSettlementBlocker,
  type CancelledBeforeStartThread,
} from "./agentStartedSettlement.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { withGitSpawnBudget } from "../vcs/GitSpawnBudget.ts";

export interface SettlementPullRequest {
  readonly state: "open" | "closed" | "merged";
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;
// Short grace window before sweeping a never-started cancelled agent launch, in case a retry follows.
const CANCELLED_BEFORE_START_GRACE_MS = 5 * 60 * 1_000;
// A thread kept active for unmerged work is rechecked this often, not on every sweep.
const UNMERGED_WORK_RECHECK_MS = HOUR_MS;
// Each attempt can run text generation for a commit and pull request, so failures back off.
const UNMERGED_WORK_RETRY_AFTER_FAILURE_MS = 6 * HOUR_MS;
// Each git spawn blocks the server's main thread on Windows, so a sweep stays far below this.
const SETTLEMENT_SWEEP_SPAWN_BUDGET = 150;
const DECISION_LOG_LIMIT = 200;
// A branch whose worktree folder is gone and that cannot be checked is rechecked on the unmerged
// work cadence this many times, then left to the user with one logged finding.
const MISSING_WORKTREE_CHECK_LIMIT = 6;
// A held parking may have run the handoff command, so it is not repeated on every sweep.
const PARK_RETRY_AFTER_MS = 15 * 60_000;
// One git process lists each folder, so the folders a chat committed in stay well inside the
// sweep's spawn budget.
const COMMITTED_BRANCH_FOLDERS_PER_SWEEP = { named: 12, searched: 12 };

interface SweepOutcome {
  readonly blocked: Array<{
    readonly threadId: ThreadId;
    readonly blockers: ReadonlyArray<AgentStartedSettlementBlocker>;
  }>;
  readonly decided: Set<ThreadId>;
  /** What the sweep read, for the rules that run after it. */
  candidates: ReadonlyArray<ProjectionStore.ProjectionSettlementCandidate>;
}

/** Why the service settled a thread, or kept an agent-started one active. Ids only: no text. */
export interface ThreadSettlementDecision {
  readonly at: string;
  readonly threadId: ThreadId;
  readonly outcome: "settled" | "held";
  readonly reason:
    | ThreadAutoSettledReason
    | "agent-started-blocked"
    | "unmerged-work"
    | "unlanded-branch"
    | "missing-worktree-unknown"
    | `park-held-${ParkedWork.ParkHoldReason | "unsupported-layout" | "unlanded-branch"}`;
  readonly blockers: ReadonlyArray<AgentStartedSettlementBlocker>;
  /** What parking reported, such as the failing git output's tail. Absent for other decisions. */
  readonly detail?: string;
}

/**
 * Open a pull request for a worktree's unmerged work, or keep the thread active. Keeping it active
 * holds the check for every thread on the worktree, or for this thread only.
 */
type UnmergedWorkAction =
  | "open-pull-request"
  | "keep-worktree-active"
  | "keep-thread-active"
  // A delegated task's work lands as its delegator decides: no pull request lookup or action.
  | "keep-for-delegator";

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

function threadActivityAtMs(thread: SettlementRuleThread): number {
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
  // A closed pull request settles under the same per-project rule as a merged one.
  if (!autoSettleOnMerge || pullRequest.state === "open") return false;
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

/** Drops holds that have run out, so threads and worktrees that are gone leave memory. */
export function dropExpiredHolds<K>(holds: Map<K, number>, nowMs: number): void {
  for (const [key, untilMs] of holds) if (untilMs <= nowMs) holds.delete(key);
}

/** The fields the inactivity and pull request rules read; delegated children add their parent's. */
type AgentStartedOnlyFields =
  | "hasPersonWrittenMessage"
  | "startedByScheduledTask"
  | "hasPendingScheduledWork"
  | "hasExecutedRun"
  | "hasTurnItems"
  | "hasScheduledFollowUp"
  | "hasActiveLaunchedChat";
type SettlementRuleThread = Omit<
  ProjectionStore.ProjectionSettlementCandidate,
  | "parentWorktreePath"
  | "parentResultAt"
  | "parentDone"
  | "parentResultKey"
  | "latestUserAuthoredMessageAt"
  | AgentStartedOnlyFields
>;

export function isAutoSettlementCandidate(
  thread: Omit<SettlementRuleThread, "latestResumingMessageAt">,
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
  if (threadHasQueuedTurnStart(thread, nowMs)) return false;
  if (taskResultAwaitsDelivery(thread.pendingTaskResultAt, nowMs)) return false;
  // Interrupted runs must keep the same snooze protection the sidebar shows.
  return !isSnoozed(thread, nowMs);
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

/**
 * A subagent or side chat in its parent's worktree leaves the worktree to the parent, as storage
 * cleanup does: the parent keeps its unmerged work in view and runs its settle action.
 */
function sharesParentWorktree(
  thread: Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    "lineage" | "worktreePath" | "parentWorktreePath"
  >,
): boolean {
  return (
    thread.worktreePath !== null &&
    thread.worktreePath === thread.parentWorktreePath &&
    !isListedThreadLineage(thread.lineage)
  );
}

/**
 * A subagent whose parent holds the result of its latest task, with no run of its own since, has
 * nothing left to do, whatever the inactivity and merge settings say. It settles at the run that
 * produced the result, or at the result for a provider-native subagent, which has no runs.
 */
function deliveredChildSettlementAt(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  nowMs: number,
): DateTime.Utc | null {
  const resultAtMs = toMillis(thread.parentResultAt);
  if (thread.lineage.relationshipToParent !== "subagent" || resultAtMs === null) return null;
  if (!isAutoSettlementCandidate(thread, nowMs)) return null;
  // A watched pull request will still wake the child.
  if ((thread.pullRequests ?? []).some((link) => link.watch !== undefined)) return null;
  if (thread.latestRunId === null) return thread.parentResultAt;
  const ranAt = thread.latestRunCompletedAt;
  if (thread.status !== "completed" || ranAt == null) return null;
  return DateTime.toEpochMillis(ranAt) <= resultAtMs ? ranAt : null;
}

type AutoSettlementInput = {
  readonly thread: SettlementRuleThread & CancelledBeforeStartThread;
  readonly pullRequest: SettlementPullRequest | null;
  readonly nowMs: number;
  readonly autoSettleAfterDays: number | null;
  /** Hours idle before a finished chat in a worktree settles; the unmerged-work check still gates it. */
  readonly autoSettleIdleLandedHours?: number | null;
  readonly autoSettleOnMerge: boolean;
  readonly autoSettleAgentStartedThreads?: boolean;
  readonly autoSettleLegacyRules?: boolean;
  readonly autoSettleKeepPullRequests?: boolean;
};

export function resolveAutoSettlementAt(input: AutoSettlementInput): DateTime.Utc | null {
  return resolveAutoSettlement(input)?.settledAt ?? null;
}

/** The rule that settles the thread now, if any, and the time it settles at. */
export function resolveAutoSettlement(input: AutoSettlementInput): {
  readonly settledAt: DateTime.Utc;
  readonly reason: Exclude<ThreadAutoSettledReason, "delivered">;
} | null {
  const { thread } = input;
  let pullRequest = input.pullRequest;
  const links = settlementPullRequestLinks(thread.pullRequests ?? []);
  if (links.some((link) => link.snapshot === null)) return null;
  // An open link means the pull request has not finished, so only inactivity
  // can settle the thread, never a merged or closed lookup.
  const hasOpenLink = links.some((link) => link.snapshot?.state === "open");
  // A watched merge has not woken the agent yet; its watch clears in the same command as that wake.
  const awaitsMergeWake = links.some(
    (link) => link.snapshot?.state === "merged" && link.watch !== undefined,
  );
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
  const hasPullRequest =
    hasOpenLink ||
    pullRequest !== null ||
    thread.linkedPullRequest != null ||
    thread.branchPullRequest != null;
  if (
    input.autoSettleAgentStartedThreads === true &&
    agentStartedSettlementBlockers(thread).length === 0 &&
    !hasOpenLink &&
    !(thread.pullRequests ?? []).some((link) => link.watch !== undefined) &&
    pullRequest?.state !== "open" &&
    (!hasPullRequest || pullRequest !== null)
  ) {
    return thread.latestRunCompletedAt == null
      ? null
      : { settledAt: thread.latestRunCompletedAt, reason: "agent_started_complete" };
  }
  if (
    input.autoSettleAgentStartedThreads === true &&
    isCancelledBeforeStart(thread) &&
    activityAtMs <= input.nowMs - CANCELLED_BEFORE_START_GRACE_MS
  ) {
    return {
      settledAt: thread.latestRunCompletedAt ?? DateTime.makeUnsafe(activityAtMs),
      reason: "cancelled_before_start",
    };
  }
  if (input.autoSettleLegacyRules === false) return null;
  if (
    pullRequest !== null &&
    !awaitsMergeWake &&
    pullRequestSettles(thread, pullRequest, input.autoSettleOnMerge)
  ) {
    return { settledAt: DateTime.makeUnsafe(activityAtMs), reason: "pull_request" };
  }
  if (input.autoSettleKeepPullRequests === true && hasPullRequest) return null;
  const idleLandedHours = input.autoSettleIdleLandedHours ?? null;
  if (input.autoSettleAfterDays === null && idleLandedHours === null) return null;
  const snoozedUntilMs = toMillis(thread.snoozedUntil);
  const timerWakeAtMs =
    snoozedUntilMs !== null && snoozedUntilMs <= input.nowMs ? snoozedUntilMs : null;
  const inactivityAtMs =
    latestMillis([activityAtMs, toMillis(thread.lastSnoozeWakeAt), timerWakeAtMs]) ?? activityAtMs;
  if (
    input.autoSettleAfterDays !== null &&
    inactivityAtMs < input.nowMs - input.autoSettleAfterDays * DAY_MS
  ) {
    return { settledAt: DateTime.makeUnsafe(inactivityAtMs), reason: "inactivity" };
  }
  // Only a chat with a worktree has work to land, and an open pull request is still unfinished.
  // The unmerged-work check decides whether the work landed; this only says the chat is idle.
  if (
    idleLandedHours !== null &&
    thread.worktreePath !== null &&
    !hasOpenLink &&
    thread.status === "completed" &&
    inactivityAtMs < input.nowMs - idleLandedHours * HOUR_MS
  ) {
    return { settledAt: DateTime.makeUnsafe(inactivityAtMs), reason: "idle_landed" };
  }
  return null;
}

export class ThreadSettlementServiceV2 extends Context.Service<
  ThreadSettlementServiceV2,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
    /** The latest decisions, oldest first, bounded to the last DECISION_LOG_LIMIT. */
    readonly recentDecisions: Effect.Effect<ReadonlyArray<ThreadSettlementDecision>>;
  }
>()("t3/orchestration-v2/ThreadSettlementService/ThreadSettlementServiceV2") {}

function autoSettlementConfigured(
  settings: import("@t3tools/contracts/settings").ServerSettings,
): boolean {
  if (
    settings.sidebarAutoSettleOnMerge ||
    settings.sidebarAutoSettleAfterDays !== null ||
    settings.sidebarAutoSettleIdleLandedHours !== null
  ) {
    return true;
  }
  return Object.values(settings.projectSettingsOverrides).some(
    (entry) =>
      entry.sidebarAutoSettleOnMerge === true ||
      (entry.sidebarAutoSettleAfterDays !== undefined &&
        entry.sidebarAutoSettleAfterDays !== null) ||
      (entry.sidebarAutoSettleIdleLandedHours !== undefined &&
        entry.sidebarAutoSettleIdleLandedHours !== null),
  );
}

/** @internal Exported for tests. */
export function autoSettlementSettingsKey(
  settings: import("@t3tools/contracts/settings").ServerSettings,
): string {
  return JSON.stringify([
    settings.sidebarAutoSettleScheduledThreads,
    settings.sidebarAutoSettleOnMerge,
    settings.sidebarAutoSettleAfterDays,
    settings.sidebarAutoSettleIdleLandedHours,
    settings.sidebarAutoParkIdleHours,
    settings.sidebarAutoSettleKeepPullRequests,
    settings.sidebarAutoSettleOpensPullRequests,
    Object.entries(settings.projectSettingsOverrides)
      .filter(
        ([, entry]) =>
          entry.sidebarAutoSettleScheduledThreads !== undefined ||
          entry.sidebarAutoSettleOnMerge !== undefined ||
          entry.sidebarAutoSettleAfterDays !== undefined ||
          entry.sidebarAutoSettleIdleLandedHours !== undefined ||
          entry.sidebarAutoSettleKeepPullRequests !== undefined ||
          entry.sidebarAutoSettleOpensPullRequests !== undefined,
      )
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([projectId, entry]) => [
        projectId,
        entry.sidebarAutoSettleScheduledThreads ?? "inherit",
        entry.sidebarAutoSettleOnMerge ?? "inherit",
        entry.sidebarAutoSettleAfterDays === undefined
          ? "inherit"
          : entry.sidebarAutoSettleAfterDays,
        entry.sidebarAutoSettleIdleLandedHours === undefined
          ? "inherit"
          : entry.sidebarAutoSettleIdleLandedHours,
        entry.sidebarAutoSettleKeepPullRequests ?? "inherit",
        entry.sidebarAutoSettleOpensPullRequests ?? "inherit",
      ]),
  ]);
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const parkedWork = Option.getOrUndefined(yield* Effect.serviceOption(ParkedWork.ParkedWork));
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitManager.GitManager;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projectService = yield* ProjectService.ProjectService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const decisions: Array<ThreadSettlementDecision> = [];
  // Every auto-settle is reversible with Unsettle, so wrong ones must be visible: each decision is
  // logged and kept in a bounded buffer.
  const recordDecision = Effect.fn("ThreadSettlementService.recordDecision")(function* (
    decision: Omit<ThreadSettlementDecision, "at">,
  ) {
    const entry = { ...decision, at: DateTime.formatIso(yield* DateTime.now) };
    decisions.push(entry);
    if (decisions.length > DECISION_LOG_LIMIT) decisions.shift();
    const log = entry.outcome === "settled" ? Effect.logInfo : Effect.logDebug;
    yield* log("thread auto-settle decision", entry);
  });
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
  const pauseQuietReads = Effect.fn("ThreadSettlementServiceV2.pauseQuietReads")(function* () {
    quietPausedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    quietOpenReadAt.clear();
  });
  const terminals = yield* TerminalManager.TerminalManager;
  const projectScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  // A launched chat's settle sweeps its launcher and every candidate at once, so two sweeps can read
  // the same snapshot. The orchestrator rejects the second settle, so it is never sent.
  const settleSentAtSnapshot = new Map<ThreadId, number>();
  // Repeated thread.settled retains settledAt; run the action only once per settlement.
  const settleActionRunAt = new Map<ThreadId, number>();
  // Keyed by worktree path: the unmerged work belongs to the worktree, whichever thread found it.
  const unmergedWorkHeldUntilMs = new Map<string, number>();
  // A thread the user never wrote in may not open a pull request, so it holds only itself: its
  // hold must not keep a thread on the same worktree that may open one from opening it.
  const threadsHeldUntilMs = new Map<ThreadId, number>();
  // A worktree another thread or sweep is checking counts as held until that check sets its hold.
  const worktreesBeingChecked = new Set<string>();
  // Deferring to another live chat in a worktree happens one chat at a time, so two chats that
  // share it cannot both count on the other to look after its unmerged work and settle together.
  const worktreeDecisions = yield* KeyedLock.make<string>();
  // Checks of a worktree's unmerged work running outside its lock, and the chats that deferred to
  // them meanwhile: such a chat may have left work after the check looked.
  const worktreeChecks = new Map<string, { checkers: number; deferrals: number }>();
  const holdsUnmergedWork = (cwd: string, nowMs: number) =>
    (unmergedWorkHeldUntilMs.get(cwd) ?? 0) > nowMs || worktreesBeingChecked.has(cwd);
  const holdsThread = (threadId: ThreadId, nowMs: number) =>
    (threadsHeldUntilMs.get(threadId) ?? 0) > nowMs;
  // A branch a chat left unlanded in any repository holds that chat alone.
  const unlandedBranchHeldUntilMs = new Map<ThreadId, number>();
  const accountedTips = new Set<string>();
  const makeBranchCheck = () =>
    makeCommittedBranchCheck({
      driver: gitDriver,
      branchPullRequest: git.branchPullRequest,
      accountedTips,
      maxFolders: COMMITTED_BRANCH_FOLDERS_PER_SWEEP,
    });
  /**
   * A branch this chat committed to or pushed that no default branch or pull request accounts for.
   * Its worktree's own branch is the worktree check's. A bare `cd` leaves no folder in the command
   * that commits, so the projects' checkouts are searched too.
   */
  const findUnlandedBranch = Effect.fnUntraced(function* (
    check: CommittedBranchCheck,
    thread: ProjectionStore.ProjectionSettlementCandidate,
    projects: ReadonlyArray<{ readonly id: string; readonly workspaceRoot: string }>,
  ) {
    const writes = yield* projections.getThreadGitWrites(thread.id);
    const work = committedWorkOf(writes.commands, NodeOS.homedir());
    const branches = new Set(work.branches);
    if (thread.worktreePath !== null && thread.branch !== null) branches.delete(thread.branch);
    const ownProject = projects.find((project) => project.id === thread.projectId);
    return yield* check.findUnlanded({
      branches,
      namedFolders: [
        ...(thread.worktreePath === null ? [] : [thread.worktreePath]),
        ...(ownProject === undefined ? [] : [ownProject.workspaceRoot]),
        ...work.folders,
        ...writes.commandTaskFolders,
      ],
      searchedFolders: projects.map((project) => project.workspaceRoot),
    });
  });
  const holdUnmergedWork = (
    threadId: ThreadId,
    cwd: string,
    action: UnmergedWorkAction,
    untilMs: number,
  ) => {
    if (action === "keep-thread-active" || action === "keep-for-delegator")
      threadsHeldUntilMs.set(threadId, untilMs);
    else unmergedWorkHeldUntilMs.set(cwd, untilMs);
  };

  const checkUnmergedWork = Effect.fnUntraced(function* (
    thread: ProjectionStore.ProjectionSettlementCandidate,
    cwd: string,
    action: UnmergedWorkAction,
    nowMs: number,
  ) {
    const hold = (durationMs: number) => {
      holdUnmergedWork(thread.id, cwd, action, nowMs + durationMs);
      return false;
    };
    const release = () => {
      unmergedWorkHeldUntilMs.delete(cwd);
      threadsHeldUntilMs.delete(thread.id);
      return true;
    };
    const work = yield* gitWorkflow.unmergedWork({ cwd });
    if (work.changedFileCount === 0 && work.unmergedCommitCount === 0) {
      return release();
    }
    const pullRequest =
      work.refName === null || action === "keep-for-delegator"
        ? null
        : yield* git.branchPullRequest({ cwd, branch: work.refName }, { freshGitState: true });
    // A pull request accounts for the commits up to its head: an open one ships them and a closed
    // one set them aside on purpose. Work made after its head is in no pull request yet.
    if (
      (pullRequest?.state === "open" || pullRequest?.state === "closed") &&
      work.changedFileCount === 0 &&
      pullRequest.headSha
    ) {
      // A head pushed from elsewhere may be missing here, so the work stays unaccounted for.
      const outsidePullRequest = yield* gitWorkflow
        .countUnmergedCommits({ cwd, baseRef: pullRequest.headSha })
        .pipe(Effect.orElseSucceed(() => null));
      if (outsidePullRequest === 0) return release();
    }
    // The user closed that pull request, so a new one for the same branch is theirs to open.
    if (pullRequest?.state === "closed") return hold(UNMERGED_WORK_RECHECK_MS);
    if (
      action !== "open-pull-request" ||
      work.refName === null ||
      !(yield* gitWorkflow.localStatus({ cwd })).hasPrimaryRemote
    ) {
      return hold(UNMERGED_WORK_RECHECK_MS);
    }
    const uuid = yield* random.uuidV4();
    const opened = yield* gitWorkflow
      .runStackedAction({
        actionId: `auto-settle:${thread.id}:${uuid}`,
        cwd,
        action: "commit_push_pr",
        threadId: thread.id,
        projectId: thread.projectId,
      })
      .pipe(
        Effect.tap((result) =>
          linkCreatedPullRequest({
            threadId: thread.id,
            cwd,
            result,
            commandId: Effect.succeed(CommandId.make(`server:auto-settle-pr:${thread.id}:${uuid}`)),
          }).pipe(
            Effect.provideService(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              identities,
            ),
          ),
        ),
        Effect.as(true),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("opening a pull request before automatic settlement failed", {
              threadId: thread.id,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
        ),
        Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
        Effect.provideService(ProjectService.ProjectService, projectService),
      );
    if (!opened) return hold(UNMERGED_WORK_RETRY_AFTER_FAILURE_MS);
    unmergedWorkHeldUntilMs.delete(cwd);
    return false;
  });

  // Consecutive checks of a missing worktree's branch that ended unknown, by the snapshot they
  // checked, and the threads whose checks ran out: those stay active for the user with no further
  // git calls until the chat changes.
  const missingWorktreeUnknownChecks = new Map<
    ThreadId,
    { readonly attempts: number; readonly snapshotMs: number }
  >();
  const missingWorktreeChecksExhausted = new Map<ThreadId, number>();
  const missingWorktreeChecksRunning = new Set<ThreadId>();
  const missingWorktreeChecksStopped = (thread: ProjectionStore.ProjectionSettlementCandidate) =>
    missingWorktreeChecksExhausted.get(thread.id) === DateTime.toEpochMillis(thread.updatedAt);

  /**
   * A chat whose worktree folder is gone settles as finished only once its recorded branch landed.
   * Unlanded or unknown work with a tip is parked instead, which pins the tip and frees the chat.
   */
  const checkMissingWorktree = Effect.fnUntraced(function* (
    thread: ProjectionStore.ProjectionSettlementCandidate,
    branch: string,
    nowMs: number,
  ) {
    const snapshotMs = DateTime.toEpochMillis(thread.updatedAt);
    const [current] = yield* projections.getSettlementCandidates(thread.id);
    if (current === undefined || DateTime.toEpochMillis(current.updatedAt) !== snapshotMs) {
      return "hold" as const;
    }
    const project = Option.getOrUndefined(yield* projectStore.getShell(thread.projectId));
    // git in a folder that is not itself a repository answers for the repository above it.
    const repositoryPath =
      project !== undefined &&
      (yield* fileSystem
        .exists(path.join(project.workspaceRoot, ".git"))
        .pipe(Effect.orElseSucceed(() => false)))
        ? project.workspaceRoot
        : null;
    const checked =
      repositoryPath === null
        ? ({
            status: "unknown",
            tip: null,
            detail: "the project folder is not a repository",
          } as const)
        : yield* checkMissingWorktreeBranch(
            { repositoryPath, branch },
            { driver: gitDriver, branchPullRequest: git.branchPullRequest },
          );
    if (checked.status === "landed") {
      missingWorktreeUnknownChecks.delete(thread.id);
      return "release" as const;
    }
    const pinned =
      checked.tip === null || repositoryPath === null || parkedWork === undefined
        ? null
        : yield* parkedWork.parkBranchTip({
            threadId: thread.id,
            repositoryPath,
            sha: checked.tip,
          });
    if (pinned?.status === "parked") {
      missingWorktreeUnknownChecks.delete(thread.id);
      // The settle refuses a chat whose work resumed; the pin is kept and retried on this cadence.
      threadsHeldUntilMs.set(thread.id, nowMs + UNMERGED_WORK_RECHECK_MS);
      yield* Effect.logInfo("parked work of a removed worktree", {
        threadId: thread.id,
        status: checked.status,
        ref: pinned.ref,
        sha: pinned.sha,
      });
      return "park" as const;
    }
    const detail =
      pinned?.status === "held"
        ? `parking the tip failed: ${pinned.detail}`
        : checked.status === "unknown"
          ? checked.detail
          : "the work is not landed and cannot be parked";
    const previous = missingWorktreeUnknownChecks.get(thread.id);
    const attempts = (previous?.snapshotMs === snapshotMs ? previous.attempts : 0) + 1;
    if (attempts < MISSING_WORKTREE_CHECK_LIMIT) {
      missingWorktreeUnknownChecks.set(thread.id, { attempts, snapshotMs });
      threadsHeldUntilMs.set(thread.id, nowMs + UNMERGED_WORK_RECHECK_MS);
      return "hold" as const;
    }
    missingWorktreeUnknownChecks.delete(thread.id);
    missingWorktreeChecksExhausted.set(thread.id, snapshotMs);
    yield* Effect.logWarning("the branch of a removed worktree could not be checked", {
      threadId: thread.id,
      attempts,
      detail,
    });
    yield* recordDecision({
      threadId: thread.id,
      outcome: "held",
      reason: "missing-worktree-unknown",
      blockers: [],
      detail,
    });
    return "held-with-finding" as const;
  });

  const releasesRemovedWorktree = Effect.fnUntraced(function* (
    thread: ProjectionStore.ProjectionSettlementCandidate,
    branch: string,
    nowMs: number,
  ) {
    if (
      holdsThread(thread.id, nowMs) ||
      missingWorktreeChecksStopped(thread) ||
      missingWorktreeChecksRunning.has(thread.id)
    ) {
      return "hold" as const;
    }
    missingWorktreeChecksRunning.add(thread.id);
    return yield* checkMissingWorktree(thread, branch, nowMs).pipe(
      Effect.ensuring(Effect.sync(() => missingWorktreeChecksRunning.delete(thread.id))),
    );
  });

  /**
   * "hold" keeps the thread active so its worktree's unmerged work stays in view. That work gets a
   * pull request first when the setting allows and the user wrote in the thread; the link it adds
   * sweeps the thread again. "park" settles it as parked rather than finished.
   */
  const releasesUnmergedWork = Effect.fnUntraced(function* (
    thread: ProjectionStore.ProjectionSettlementCandidate,
    opensPullRequests: boolean,
    handedBack: boolean,
    nowMs: number,
  ) {
    const cwd = thread.worktreePath;
    if (cwd === null) return "release" as const;
    if (!(yield* fileSystem.exists(cwd))) {
      // Work in other repositories than the project's is not tracked by a recorded branch yet.
      return thread.branch === null
        ? ("release" as const)
        : yield* releasesRemovedWorktree(thread, thread.branch, nowMs);
    }
    missingWorktreeUnknownChecks.delete(thread.id);
    missingWorktreeChecksExhausted.delete(thread.id);
    if (holdsThread(thread.id, nowMs) || holdsUnmergedWork(cwd, nowMs)) return "hold" as const;
    worktreesBeingChecked.add(cwd);
    return yield* Effect.gen(function* () {
      // A park that committed since the sweep read the chat has settled it; none commits while this
      // check is admitted to the checkout.
      const [current] = yield* projections.getSettlementCandidates(thread.id);
      if (
        current === undefined ||
        DateTime.toEpochMillis(current.updatedAt) !== DateTime.toEpochMillis(thread.updatedAt)
      )
        return "hold" as const;
      // Only a thread the user wrote in is theirs to publish; agents and scheduled tasks decide how
      // the work of the threads they started lands.
      const action: UnmergedWorkAction = handedBack
        ? "keep-for-delegator"
        : !opensPullRequests
          ? "keep-worktree-active"
          : thread.hasPersonWrittenMessage
            ? "open-pull-request"
            : "keep-thread-active";
      return yield* checkUnmergedWork(thread, cwd, action, nowMs).pipe(
        Effect.map((released) => (released ? ("release" as const) : ("hold" as const))),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("checking unmerged work before automatic settlement failed", {
              threadId: thread.id,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  holdUnmergedWork(thread.id, cwd, action, nowMs + UNMERGED_WORK_RECHECK_MS);
                  return "hold" as const;
                }),
              ),
            ),
        ),
      );
    }).pipe(
      (check) => withWorkspaceProcessStart(check, [cwd]),
      Effect.ensuring(Effect.sync(() => worktreesBeingChecked.delete(cwd))),
    );
  });
  const noPullRequestRechecks = makeNoPullRequestRechecks();
  // Dated by the chat's last activity, so a wake drops a hold without anyone clearing it.
  const parkSkips = new Map<
    ThreadId,
    { readonly activityAtMs: number; readonly untilMs: number }
  >();
  const parkQueued = new Set<ThreadId>();

  const isParkable = (
    thread: ProjectionStore.ProjectionSettlementCandidate,
    parkAfterHours: number,
    nowMs: number,
  ) =>
    thread.worktreePath !== null &&
    !isDelegatedAppThread(thread) &&
    thread.lineage.relationshipToParent !== "subagent" &&
    // A queued or held follow-up is work the chat still owes, however long it has waited.
    !thread.hasPendingScheduledWork &&
    !thread.hasScheduledFollowUp &&
    !thread.hasActiveLaunchedChat &&
    isAutoSettlementCandidate(thread, nowMs) &&
    threadActivityAtMs(thread) < nowMs - parkAfterHours * HOUR_MS;

  /** The thread as it reads now, while it is an idle chat that nothing else is using. */
  const readParkable = Effect.fnUntraced(function* (threadId: ThreadId, worktreePath: string) {
    // Side chats and subagents use the checkout without owning it, so their work holds it too.
    const bound = yield* projections.getCheckoutThreads(worktreePath);
    if (bound.some((other) => other.threadId !== threadId && other.turnActive)) return null;
    for (const user of new Set([threadId, ...bound.map((other) => other.threadId)])) {
      if (yield* terminals.hasActiveSubprocess({ threadId: user, includeStopOnSettle: true }))
        return null;
    }
    // Read after the terminal inspection, so a wake during it is seen.
    const settings = yield* settingsService.getSettings;
    const hours = settings.sidebarAutoParkIdleHours;
    if (hours === null) return null;
    const [thread] = yield* projections.getSettlementCandidates(threadId);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (thread?.worktreePath !== worktreePath || !isParkable(thread, hours, nowMs)) return null;
    const shared = yield* worktreeDecisions.withLock(
      worktreePath,
      projections.hasOtherLiveWorktreeOwner({ threadId, worktreePath }),
    );
    if (shared) return null;
    return {
      thread,
      handoffCommand: settings.sidebarAutoParkHandoffCommand?.trim() || null,
    };
  });

  const holdPark = Effect.fnUntraced(function* (
    thread: ProjectionStore.ProjectionSettlementCandidate,
    reason: `park-held-${ParkedWork.ParkHoldReason | "unsupported-layout" | "unlanded-branch"}`,
    detail: string,
  ) {
    yield* Effect.logWarning("parking idle work held", { threadId: thread.id, reason, detail });
    yield* recordDecision({
      threadId: thread.id,
      outcome: "held",
      reason,
      blockers: [],
      detail,
    });
    // Dated when the attempt ends, so a slow one does not use up its own backoff.
    parkSkips.set(thread.id, {
      activityAtMs: threadActivityAtMs(thread),
      untilMs: DateTime.toEpochMillis(yield* DateTime.now) + PARK_RETRY_AFTER_MS,
    });
  });

  /**
   * Pins one idle chat's branch tip, hands its work off and settles it. The checkout guard is
   * observed from the first read to the settle commit, so a use of the checkout meanwhile leaves the
   * chat open; what only the database records, the settle command rechecks in its transaction.
   */
  const parkThread = Effect.fnUntraced(function* (
    parked: ParkedWork.ParkedWork["Service"],
    threadId: ThreadId,
  ) {
    const [queued] = yield* projections.getSettlementCandidates(threadId);
    const queuedPath = queued?.worktreePath;
    if (queuedPath === undefined || queuedPath === null) return;
    // A removed worktree has nothing to keep, so the other settle rules decide.
    if (!(yield* fileSystem.exists(queuedPath))) return;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const commitPark = yield* observeWorkspaceStarts(queuedPath, { operation: "park" });
        const found = yield* readParkable(threadId, queuedPath);
        if (found === null) return;
        const { thread, handoffCommand } = found;
        // A multi-repository thread folder holds its checkouts beneath it, with no one branch tip.
        if (!(yield* fileSystem.exists(path.join(queuedPath, ".git")))) {
          return yield* holdPark(
            thread,
            "park-held-unsupported-layout",
            `${queuedPath} is not a single checkout`,
          );
        }
        // Parking keeps this checkout's branch only; work left in other repositories stays in view.
        const unlanded = yield* findUnlandedBranch(
          makeBranchCheck(),
          thread,
          yield* projectStore.listShells(),
        );
        if (unlanded !== null) {
          return yield* holdPark(
            thread,
            "park-held-unlanded-branch",
            unlanded === "deferred"
              ? "a repository it committed in could not be read"
              : `${unlanded.branch} in ${unlanded.folder}`,
          );
        }
        const stillIdle = readParkable(threadId, queuedPath).pipe(
          Effect.map(
            (current) =>
              current !== null &&
              current.handoffCommand === handoffCommand &&
              DateTime.toEpochMillis(current.thread.updatedAt) ===
                DateTime.toEpochMillis(thread.updatedAt),
          ),
          Effect.orElseSucceed(() => false),
        );
        const shell = yield* projections.getThread(threadId);
        const result = yield* parked.park({
          threadId,
          title: shell.title ?? threadId,
          worktreePath: queuedPath,
          branch: thread.branch,
          activityAtMs: threadActivityAtMs(thread),
          handoffCommand,
          stillIdle,
        });
        if (result.status === "held") {
          return yield* holdPark(thread, `park-held-${result.reason}`, result.detail);
        }
        const raced = (what: string) =>
          holdPark(thread, "park-held-wake-raced", `${result.ref} kept; ${what}`);
        if (!(yield* stillIdle)) return yield* raced("the chat changed");
        const used = yield* commitPark;
        if (used !== null) return yield* raced(used);
        const uuid = yield* random.uuidV4();
        const settled = yield* orchestrator
          .dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make(`server:park-settle:${threadId}:${uuid}`),
            threadId,
            snapshotAt: thread.updatedAt,
            settledReason: "parked",
          })
          .pipe(Effect.result);
        if (settled._tag === "Failure") return yield* raced("the settle was refused");
        yield* Effect.logInfo("parked idle work", {
          threadId,
          ref: result.ref,
          sha: result.sha,
          handoff: result.handoff,
        });
        yield* recordDecision({ threadId, outcome: "settled", reason: "parked", blockers: [] });
      }),
    );
  });

  // One park at a time, so a chat is never parked twice at once and its handoff cannot run twice.
  // Its own queue: a handoff must not delay the other settle rules.
  const parkWorker = yield* makeDrainableWorker((threadId: ThreadId) =>
    (parkedWork === undefined ? Effect.void : parkThread(parkedWork, threadId)).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("parking idle work failed", { threadId, cause: Cause.pretty(cause) }),
      ),
      Effect.ensuring(Effect.sync(() => parkQueued.delete(threadId))),
    ),
  );

  /** Queues the idle chats the other settle rules left open. */
  const queueParkable = Effect.fnUntraced(function* (
    threads: ReadonlyArray<ProjectionStore.ProjectionSettlementCandidate>,
  ) {
    if (parkedWork === undefined) return;
    const parkAfterHours = (yield* settingsService.getSettings).sidebarAutoParkIdleHours;
    if (parkAfterHours === null) return;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    for (const thread of threads) {
      if (!isParkable(thread, parkAfterHours, nowMs) || parkQueued.has(thread.id)) continue;
      // A settle is already on its way for what this sweep read.
      if (settleSentAtSnapshot.get(thread.id) === DateTime.toEpochMillis(thread.updatedAt))
        continue;
      const skip = parkSkips.get(thread.id);
      if (skip?.activityAtMs === threadActivityAtMs(thread) && skip.untilMs > nowMs) continue;
      parkQueued.add(thread.id);
      yield* parkWorker.enqueue(thread.id);
    }
  });

  const sweep = Effect.fn("ThreadSettlementServiceV2.sweep")(function* (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) {
    const outcome: SweepOutcome = { blocked: [], decided: new Set(), candidates: [] };
    yield* sweepCandidates(mergedPullRequest, threadId, outcome);
    // After the other rules, so a chat they settle is never parked.
    yield* queueParkable(outcome.candidates);
    // A blocked agent-started thread can still settle or hold by another rule in the same sweep.
    yield* Effect.forEach(
      outcome.blocked.filter((blocked) => !outcome.decided.has(blocked.threadId)),
      (blocked) => recordDecision({ ...blocked, outcome: "held", reason: "agent-started-blocked" }),
      { discard: true },
    );
  });

  // sweep owns the span.
  const sweepCandidates = Effect.fnUntraced(function* (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId: ThreadId | undefined,
    outcome: SweepOutcome,
  ) {
    // A thread that is not a candidate now (still running) must not keep a merged PR's quiet entry.
    if (mergedPullRequest !== null) yield* pauseQuietReads();
    const settings = yield* settingsService.getSettings;
    // Subagents settle with their parent or on their result even when no inactivity or merge rule is on.
    const automaticSettlementEnabled = autoSettlementConfigured(settings);
    if (threadId === undefined) {
      // An archived, deleted or hand-settled thread is no candidate, so only this drops its hold.
      const sweptAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      dropExpiredHolds(unmergedWorkHeldUntilMs, sweptAtMs);
      dropExpiredHolds(threadsHeldUntilMs, sweptAtMs);
      dropExpiredHolds(unlandedBranchHeldUntilMs, sweptAtMs);
      for (const [id, skip] of parkSkips) if (skip.untilMs <= sweptAtMs) parkSkips.delete(id);
    }
    const readCandidates = projections.getSettlementCandidates(threadId);
    const threads = yield* threadId === undefined
      ? NodeSqliteClient.inBackground(readCandidates)
      : readCandidates;
    if (threadId === undefined) {
      // A settled or changed thread no longer reads at the snapshot its settle was sent for.
      const snapshotMs = new Map(
        threads.map((thread) => [thread.id, DateTime.toEpochMillis(thread.updatedAt)]),
      );
      for (const [id, sentMs] of settleSentAtSnapshot) {
        if (snapshotMs.get(id) !== sentMs) settleSentAtSnapshot.delete(id);
      }
      for (const [id, exhaustedMs] of missingWorktreeChecksExhausted) {
        if (snapshotMs.get(id) !== exhaustedMs) missingWorktreeChecksExhausted.delete(id);
      }
      for (const [id, checks] of missingWorktreeUnknownChecks) {
        if (snapshotMs.get(id) !== checks.snapshotMs) missingWorktreeUnknownChecks.delete(id);
      }
    }
    if (threads.length === 0) return;
    outcome.candidates = threads;
    const projectShells = yield* projectStore.listShells();
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const projects = new Map(projectShells.map((project) => [project.id, project]));
    const branchCheck = makeBranchCheck();
    for (const [key, readAtMs] of quietOpenReadAt) {
      if (nowMs - readAtMs >= QUIET_SYNC_INTERVAL_MS) quietOpenReadAt.delete(key);
    }
    // Only a sweep a thread's own event started logs a hold; full sweeps would repeat it every minute.
    if (threadId !== undefined) {
      for (const thread of threads) {
        const blockers = agentStartedSettlementBlockers(thread);
        if (
          blockers.length > 0 &&
          !blockers.includes("not-agent-started") &&
          resolveProjectSettings(settings, thread.projectId).settings
            .sidebarAutoSettleScheduledThreads &&
          isAutoSettlementCandidate(thread, nowMs)
        ) {
          outcome.blocked.push({ threadId: thread.id, blockers });
        }
      }
    }
    // Merge events resweep all candidates because unlinked threads settle through branch lookup.
    const candidates = threads.filter(
      (thread) =>
        (automaticSettlementEnabled ||
          isDelegatedAppThread(thread) ||
          ((agentStartedSettlementBlockers(thread).length === 0 ||
            isCancelledBeforeStart(thread)) &&
            resolveProjectSettings(settings, thread.projectId).settings
              .sidebarAutoSettleScheduledThreads)) &&
        isAutoSettlementCandidate(thread, nowMs),
    );

    // Runs per candidate thread, thousands per sweep on busy servers; the sweep owns the span.
    const settleThread = Effect.fnUntraced(
      function* (thread: (typeof candidates)[number], pullRequest: SettlementPullRequest | null) {
        if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) return null;
        const decisionNowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const deliveredAt = deliveredChildSettlementAt(thread, decisionNowMs);
        // The store returns a subagent only once its parent is done or holds its result. One whose
        // parent is done settles with the parent and never runs its own lookup; a result it
        // delivered still dates the settle.
        const subagent = thread.lineage.relationshipToParent === "subagent";
        const settlesWithParent = subagent ? thread.parentDone : isDelegatedAppThread(thread);
        if (subagent && !settlesWithParent && deliveredAt === null) return null;
        let settledAt = deliveredAt;
        // A child settling with its parent has handed its work back like one that delivered it.
        let settledReason: ThreadAutoSettledReason = "delivered";
        let checkoutRemoved = false;
        const dispatchSettle = Effect.fnUntraced(function* (
          sharedWorktree?: OrchestrationV2SharedWorktreeSettlement,
        ) {
          const uuid = yield* random.uuidV4();
          // Its own prefix keeps settles on delivery apart from the other rules' settles.
          const rule = deliveredAt === null ? "auto-settle" : "settle-delivered-child";
          const snapshotMs = DateTime.toEpochMillis(thread.updatedAt);
          if (settleSentAtSnapshot.get(thread.id) === snapshotMs) {
            outcome.decided.add(thread.id);
            return;
          }
          settleSentAtSnapshot.set(thread.id, snapshotMs);
          yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make(`server:${rule}:${thread.id}:${uuid}`),
              threadId: thread.id,
              snapshotAt: thread.updatedAt,
              ...(settledAt === null ? {} : { settledAt }),
              settledReason,
              // Without it the recheck needs the parent still done, so a reopened parent keeps the child.
              ...(deliveredAt === null || settlesWithParent || thread.parentResultAt === null
                ? {}
                : { parentResultAt: thread.parentResultAt }),
              ...(deliveredAt === null || settlesWithParent || thread.parentResultKey === null
                ? {}
                : { parentResultKey: thread.parentResultKey }),
              ...(sharedWorktree === undefined ? {} : { sharedWorktree }),
              ...(checkoutRemoved ? { checkoutRemoved: true as const } : {}),
            })
            .pipe(
              // A settle that failed may be retried from the same snapshot.
              Effect.onError(() => Effect.sync(() => settleSentAtSnapshot.delete(thread.id))),
            );
          outcome.decided.add(thread.id);
          yield* recordDecision({
            threadId: thread.id,
            outcome: "settled",
            reason: settledReason,
            blockers: [],
          });
        });
        // Either way a delegator, not this chat, decides how its work lands. A done or remote
        // delegator may never do so, so unlanded work still keeps the chat in view.
        const handedBack = settlesWithParent || deliveredAt !== null;
        // thread.auto-settle does not recheck settings, so read them per decision; reads are cached.
        const currentSettings = resolveProjectSettings(
          yield* settingsService.getSettings,
          thread.projectId,
        ).settings;
        if (!handedBack) {
          const settlement = resolveAutoSettlement({
            thread,
            pullRequest,
            nowMs: decisionNowMs,
            autoSettleAfterDays: currentSettings.sidebarAutoSettleAfterDays,
            autoSettleIdleLandedHours: currentSettings.sidebarAutoSettleIdleLandedHours,
            autoSettleOnMerge: currentSettings.sidebarAutoSettleOnMerge,
            autoSettleAgentStartedThreads: currentSettings.sidebarAutoSettleScheduledThreads,
            autoSettleLegacyRules: automaticSettlementEnabled,
            autoSettleKeepPullRequests: currentSettings.sidebarAutoSettleKeepPullRequests,
          });
          if (settlement === null) return thread;
          ({ settledAt, reason: settledReason } = settlement);
        }
        const holdForUnmergedWork = Effect.fnUntraced(function* (recorded = false) {
          outcome.decided.add(thread.id);
          // A cached hold answers every full sweep, so only the thread's own sweep logs it.
          if (threadId !== undefined && !recorded) {
            yield* recordDecision({
              threadId: thread.id,
              outcome: "held",
              reason: "unmerged-work",
              blockers: [],
            });
          }
        });
        // A thread that never ran a single turn cannot have authored unlanded commits, and one in
        // its parent's worktree leaves its work to the parent.
        if (settledReason !== "cancelled_before_start" && !sharesParentWorktree(thread)) {
          if ((unlandedBranchHeldUntilMs.get(thread.id) ?? 0) > decisionNowMs) {
            outcome.decided.add(thread.id);
            return null;
          }
          const unlanded = yield* findUnlandedBranch(branchCheck, thread, projectShells);
          if (unlanded !== null) {
            outcome.decided.add(thread.id);
            // A repository left unread is read again on the next sweep, so nothing is held yet.
            if (unlanded === "deferred") return null;
            unlandedBranchHeldUntilMs.set(thread.id, decisionNowMs + UNMERGED_WORK_RECHECK_MS);
            yield* recordDecision({
              threadId: thread.id,
              outcome: "held",
              reason: "unlanded-branch",
              blockers: [],
              detail: `${unlanded.branch} in ${unlanded.folder}`,
            });
            return null;
          }
        }
        // Any co-owner still keeps the worktree alive.
        if (sharesParentWorktree(thread) || settledReason === "cancelled_before_start") {
          yield* dispatchSettle();
          return null;
        }
        const releases = releasesUnmergedWork(
          thread,
          // An hours-idle chat is not abandoned, so it never gets a pull request opened for it.
          currentSettings.sidebarAutoSettleOpensPullRequests && settledReason !== "idle_landed",
          handedBack,
          decisionNowMs,
        );
        const settleOrHold = Effect.fnUntraced(function* (
          released: Effect.Success<typeof releases>,
        ) {
          if (released === "hold") return yield* holdForUnmergedWork();
          if (released === "held-with-finding") return yield* holdForUnmergedWork(true);
          // Only a removed folder's check parks here, and its checkout no other chat can be using.
          if (released === "park") {
            settledAt = null;
            settledReason = "parked";
            checkoutRemoved = true;
          }
          yield* dispatchSettle();
        });
        if (thread.worktreePath === null) {
          yield* settleOrHold(yield* releases);
          return null;
        }
        // Chats of a removed folder each answer for their own recorded branch, so none defers.
        if (thread.branch !== null && !(yield* fileSystem.exists(thread.worktreePath))) {
          yield* settleOrHold(yield* releasesRemovedWorktree(thread, thread.branch, decisionNowMs));
          return null;
        }
        const worktreePath = thread.worktreePath;
        // Another live chat in the worktree keeps its unmerged work in view; the last one checks
        // it. A chat that would open its own pull request defers only to one that would too.
        const sharedWorktree = {
          worktreePath,
          requiresPersonWritten:
            !handedBack &&
            currentSettings.sidebarAutoSettleOpensPullRequests &&
            settledReason !== "idle_landed" &&
            thread.hasPersonWrittenMessage,
        };
        const check = yield* worktreeDecisions.withLock(
          worktreePath,
          Effect.gen(function* () {
            if (
              yield* projections.hasOtherLiveWorktreeOwner({
                threadId: thread.id,
                ...sharedWorktree,
              })
            ) {
              yield* dispatchSettle(sharedWorktree);
              const running = worktreeChecks.get(worktreePath);
              if (running !== undefined) running.deferrals += 1;
              return null;
            }
            const running = worktreeChecks.get(worktreePath) ?? { checkers: 0, deferrals: 0 };
            worktreeChecks.set(worktreePath, running);
            running.checkers += 1;
            return { running, deferralsBefore: running.deferrals };
          }),
        );
        if (check === null) return null;
        yield* Effect.gen(function* () {
          const released = yield* releases;
          if (released === "hold" || released === "held-with-finding") {
            return yield* settleOrHold(released);
          }
          // A chat that deferred to this one during the check stays this one's to check next sweep.
          yield* worktreeDecisions.withLock(
            worktreePath,
            Effect.suspend(() =>
              check.running.deferrals === check.deferralsBefore
                ? settleOrHold(released)
                : Effect.void,
            ),
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              check.running.checkers -= 1;
              if (check.running.checkers === 0) worktreeChecks.delete(worktreePath);
            }),
          ),
        );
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
        const settlement = resolveAutoSettlement({
          thread,
          pullRequest: null,
          nowMs,
          autoSettleAfterDays: projectSettings.sidebarAutoSettleAfterDays,
          autoSettleIdleLandedHours: projectSettings.sidebarAutoSettleIdleLandedHours,
          autoSettleOnMerge: projectSettings.sidebarAutoSettleOnMerge,
          autoSettleAgentStartedThreads: projectSettings.sidebarAutoSettleScheduledThreads,
          autoSettleLegacyRules: automaticSettlementEnabled,
          autoSettleKeepPullRequests: projectSettings.sidebarAutoSettleKeepPullRequests,
        });
        if (settlement === null) return Effect.succeed(thread);
        if (
          settlement.reason !== "cancelled_before_start" &&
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
    const removedWorktreeThreadIds = new Set<string>();
    yield* Effect.forEach(
      lookupCandidates,
      (thread) =>
        Effect.gen(function* () {
          const project = projects.get(thread.projectId);
          if (project === undefined || thread.branch === null) return;
          // A worktree folder can outlive its .git, and git there fails with not_a_repository.
          // An unreadable .git keeps the worktree, so git fails there and the thread is skipped.
          const worktreePath = thread.worktreePath;
          if (worktreePath === null) {
            lookupCwdByThreadId.set(thread.id, project.workspaceRoot);
            return;
          }
          const exists = (target: string) =>
            fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
          if (yield* exists(path.join(worktreePath, ".git"))) {
            lookupCwdByThreadId.set(thread.id, worktreePath);
            return;
          }
          lookupCwdByThreadId.set(thread.id, project.workspaceRoot);
          if (!(yield* exists(worktreePath))) removedWorktreeThreadIds.add(thread.id);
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
    // A held worktree settles no thread of its own before its hold ends, so looking up its branch
    // would only start git; a chat sharing it with another live one waits for the hold as well.
    const unheldCandidates = lookupCandidates.filter(
      (thread) =>
        thread.worktreePath === null ||
        (!holdsThread(thread.id, nowMs) &&
          (removedWorktreeThreadIds.has(thread.id)
            ? !missingWorktreeChecksStopped(thread)
            : !holdsUnmergedWork(thread.worktreePath, nowMs))),
    );
    const groups = Map.groupBy(unheldCandidates, lookupKey);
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
            autoSettleIdleLandedHours: settings.sidebarAutoSettleIdleLandedHours,
            autoSettleOnMerge: settings.sidebarAutoSettleOnMerge,
            autoSettleAgentStartedThreads: settings.sidebarAutoSettleScheduledThreads,
            autoSettleLegacyRules: automaticSettlementEnabled,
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
          if (
            current?.state === "open" &&
            project !== undefined &&
            pullRequestMatchesProject(current, project)
          ) {
            return current;
          }
        }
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
      noPullRequestRechecks.record(key, nowMs, remembered !== null);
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
        : noPullRequestRechecks.select(
            nowMs,
            [...groups]
              .filter(
                ([key, group]) =>
                  key.startsWith('["branch",') && !group.some((member) => deferred.has(member.id)),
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
  });

  const runSweep = (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) =>
    sweep(mergedPullRequest, threadId).pipe(
      Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
      withGitSpawnBudget("thread-settlement-sweep", SETTLEMENT_SWEEP_SPAWN_BUDGET),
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

  // Skip settle scripts in shared checkouts where other threads may still work.
  const cleanUpSettledThread = Effect.fn("ThreadSettlementServiceV2.cleanUpSettledThread")(
    function* (threadId: ThreadId) {
      const settled = yield* projections.getThread(threadId);
      if (settled.deletedAt !== null || settled.settledOverride !== "settled") return;
      // Parked work stays as it is: closing a terminal could end a command typed after parking last
      // inspected it, and a settle script may tear down what the work still needs.
      if (settled.settledReason === "parked") return;
      yield* terminals.closeOnSettle({ threadId });
      const worktreePath = settled.worktreePath;
      if (worktreePath === null) return;
      const parentThreadId = settled.lineage.parentThreadId;
      const parentWorktreePath =
        parentThreadId === null
          ? null
          : yield* projections.getThread(parentThreadId).pipe(
              Effect.map((parent) => parent.worktreePath),
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            );
      if (sharesParentWorktree({ ...settled, parentWorktreePath })) return;
      if (!(yield* fileSystem.exists(worktreePath))) {
        // A settle script that tears something down would otherwise be skipped with no trace.
        const project = Option.getOrUndefined(yield* projectStore.getShell(settled.projectId));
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
      // The settle action would run under a chat still working there; the last one to settle runs it.
      if (yield* projections.hasOtherLiveWorktreeOwner({ threadId, worktreePath })) return;
      // Recheck after closing and worktree I/O; only live, settled threads may run scripts.
      const thread = yield* projections.getThread(threadId);
      if (thread.deletedAt !== null || thread.settledOverride !== "settled") return;
      const settledAtMs = toMillis(thread.settledAt);
      if (settledAtMs === null || settleActionRunAt.get(threadId) === settledAtMs) return;
      const run = yield* projectScripts.runForThread({
        threadId,
        projectId: thread.projectId,
        worktreePath,
        trigger: "settle",
        observeCompletion: {},
      });
      settleActionRunAt.set(threadId, settledAtMs);
      if (run.status === "started" && run.completion) {
        yield* run.completion.pipe(Effect.forkDetach);
      }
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

  const enqueueLauncher = (launchedFrom: { readonly threadId: ThreadId } | undefined) =>
    launchedFrom === undefined ? Effect.void : enqueueThread(launchedFrom.threadId);

  const processEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      // A launched chat that settles, archives or goes away no longer holds its launcher.
      case "thread.settled":
        return Effect.andThen(
          enqueueLauncher(event.payload.launchedFrom),
          cleanUpSettledThread(event.threadId),
        ).pipe(Effect.andThen(enqueueFullSweep()));
      case "thread.archived":
      case "thread.deleted":
        return Effect.andThen(enqueueLauncher(event.payload.launchedFrom), enqueueFullSweep());
      case "thread.pull-request-link-updated":
      case "thread.pull-request-synced":
      case "thread.issue-synced":
      case "provider-session.detached":
      case "run.background-work-cancelled":
        return enqueueThread(event.threadId);
      // Sweep only when the work can have ended: progress updates cannot settle anything.
      case "subagent.updated": {
        if (isOrchestrationV2WorkActive(event.payload.status)) return Effect.void;
        // The parent's result is what settles a delegated child.
        const childThreadId = event.payload.childThreadId;
        return childThreadId === null
          ? enqueueThread(event.threadId)
          : Effect.andThen(enqueueThread(event.threadId), enqueueThread(childThreadId));
      }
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
      case "runtime-request.updated":
        return event.payload.status === "pending" ? Effect.void : enqueueThread(event.threadId);
      case "plan.updated":
        return event.payload.status === "active" ? Effect.void : enqueueThread(event.threadId);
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
        unmergedWorkHeldUntilMs.clear();
        threadsHeldUntilMs.clear();
        return enqueueFullSweep();
      }),
    );
    yield* forkParked(Stream.runForEach(mergedPullRequests, (event) => runSweep(event)));
    yield* forkParked(Stream.runForEach(pullRequests.subscribeRefreshes, pauseQuietReads));
    // A task that is disabled, deleted or has no next run no longer holds its thread active.
    const readFollowUps = projections.getScheduledFollowUpThreadIds().pipe(
      Effect.map((ids) => new Set(ids)),
      Effect.catch((error) =>
        Effect.logWarning("reading scheduled follow-ups for settlement failed", { error }).pipe(
          Effect.as(null),
        ),
      ),
    );
    // Subscribe before the first read so a change between them still arrives.
    const scheduledTaskChanges = yield* scheduledTasks.subscribeChanges;
    let followUpThreadIds = (yield* readFollowUps) ?? new Set<ThreadId>();
    yield* forkParked(
      Stream.runForEach(scheduledTaskChanges, () =>
        Effect.gen(function* () {
          const current = yield* readFollowUps;
          if (current === null) return;
          const ended = [...followUpThreadIds].filter((id) => !current.has(id));
          followUpThreadIds = current;
          yield* Effect.forEach(ended, enqueueThread, { discard: true });
        }),
      ),
    );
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
    drain: fullSweeps.drain.pipe(
      Effect.andThen(parkWorker.drain),
      Effect.andThen(FiberSet.awaitEmpty(threadSweeps)),
    ),
    recentDecisions: Effect.sync(() => [...decisions]),
  } satisfies ThreadSettlementServiceV2["Service"];
});
