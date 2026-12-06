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
  type PullRequestRef,
  type ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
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
import type { MergeCommitChecks } from "@t3tools/source-control-core/server/mergeCommitChecks";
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
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { QUIET_AFTER_MS, QUIET_SYNC_INTERVAL_MS } from "./PullRequestSyncReactor.ts";

export interface SettlementPullRequest {
  readonly state: "open" | "closed" | "merged";
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  /** Where to read the merge commit's checks; absent when the pull request cannot be addressed. */
  readonly ref?: Pick<PullRequestRef, "projectId" | "repository" | "number"> | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
/** A merge with no check on its commit this long afterwards has no post-merge workflow to wait for. */
export const POST_MERGE_CHECKS_GRACE_MS = 5 * 60 * 1_000;
/** Post-merge checks never hold a thread longer than this after the merge. */
export const POST_MERGE_CHECKS_MAX_WAIT_MS = DAY_MS;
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

/** The pull request a GitHub-style URL names, or undefined for any other shape. */
function pullRequestRefFromUrl(
  projectId: PullRequestRef["projectId"],
  url: string,
): SettlementPullRequest["ref"] {
  const match = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#]|$)/u.exec(url);
  return match === null
    ? undefined
    : { projectId, repository: match[1]!, number: Number(match[2]) };
}

/** Cheap checks that run before any source control lookup. */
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

/**
 * The pull request that decides a thread: the latest of its visible links when it has any, else
 * the branch lookup. Null while any link is still open or unread.
 */
function effectiveSettlementPullRequest(
  thread: Pick<ProjectionStore.ProjectionSettlementCandidate, "pullRequests" | "projectId">,
  lookup: SettlementPullRequest | null,
): SettlementPullRequest | null {
  const links = settlementPullRequestLinks(thread.pullRequests ?? []);
  if (links.some((link) => link.snapshot === null || link.snapshot.state === "open")) return null;
  if (links.length === 0) return lookup;
  const latest = links.reduce((current, candidate) =>
    linkTerminalAtMs(candidate) > linkTerminalAtMs(current) ? candidate : current,
  );
  return latest.snapshot === null
    ? null
    : {
        state: latest.snapshot.state,
        mergedAt: latest.snapshot.mergedAt ?? null,
        closedAt: latest.snapshot.closedAt ?? null,
        ref: { projectId: thread.projectId, repository: latest.repository, number: latest.number },
      };
}

/**
 * Whether a merged pull request's post-merge checks let its thread settle. `checks` is what the
 * merge commit's check runs say, or null where they could not be read or there is nothing to wait
 * for, which settles as it always did. Pending and failed checks hold the thread, so a red
 * deploy stays in front of the user, but never past the cap.
 */
function postMergeChecksAllowSettling(input: {
  readonly mergedAt: string | null | undefined;
  readonly nowMs: number;
  readonly checks: MergeCommitChecks | null | undefined;
}): boolean {
  if (input.checks == null) return true;
  const mergedAtMs = Date.parse(input.mergedAt ?? "");
  if (Number.isNaN(mergedAtMs)) return true;
  const sinceMergeMs = input.nowMs - mergedAtMs;
  if (sinceMergeMs >= POST_MERGE_CHECKS_MAX_WAIT_MS) return true;
  switch (input.checks.state) {
    case "passed":
      return true;
    // Workflows register within moments of a push; none by now means none are coming.
    case "none":
      return sinceMergeMs >= POST_MERGE_CHECKS_GRACE_MS;
    case "pending":
    case "failed":
      return false;
  }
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
  /** The merge commit's checks; leave out to settle on the merge alone. */
  readonly postMergeChecks?: MergeCommitChecks | null;
  readonly autoSettleKeepPullRequests?: boolean;
}): DateTime.Utc | null {
  const { thread } = input;
  const links = settlementPullRequestLinks(thread.pullRequests ?? []);
  if (links.some((link) => link.snapshot === null)) return null;
  // An open link means the pull request has not finished, so only inactivity
  // can settle the thread, never a merged or closed lookup.
  const hasOpenLink = links.some((link) => link.snapshot?.state === "open");
  const pullRequest = effectiveSettlementPullRequest(thread, input.pullRequest);
  if (!isAutoSettlementCandidate(thread, input.nowMs)) return null;
  const activityAtMs = threadActivityAtMs(thread);
  if (
    pullRequest !== null &&
    pullRequestSettles(thread, pullRequest, input.autoSettleOnMerge) &&
    (pullRequest.state !== "merged" ||
      postMergeChecksAllowSettling({
        mergedAt: pullRequest.mergedAt,
        nowMs: input.nowMs,
        checks: input.postMergeChecks,
      }))
  ) {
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
  // Repeated thread.settled retains settledAt; run the action only once per settlement.
  const settleActionRunAt = new Map<ThreadId, number>();
  const noPullRequestRechecks = makeNoPullRequestRechecks();

  const sweep = Effect.fn("ThreadSettlementServiceV2.sweep")(function* (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) {
    // A thread that is not a candidate now (still running) must not keep a merged PR's quiet entry.
    if (mergedPullRequest !== null) yield* pauseQuietReads();
    const settings = yield* settingsService.getSettings;
    const automaticSettlementEnabled = autoSettlementConfigured(settings);
    const threads = yield* projections.getSettlementCandidates(threadId);
    if (threads.length === 0) return;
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

    // A read that failed (rate limit pause, network) holds the thread as pending checks do, so a
    // blip never settles a thread whose deploy is still running; the cap still bounds the wait.
    const postMergeChecks = (ref: NonNullable<SettlementPullRequest["ref"]>) =>
      pullRequests.mergeCommitChecks(ref).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("post-merge checks unavailable", {
              repository: ref.repository,
              number: ref.number,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as({ state: "pending" } satisfies MergeCommitChecks)),
        ),
      );

    // Runs per candidate thread, thousands per sweep on busy servers; the sweep owns the span.
    const settleThread = Effect.fnUntraced(
      function* (thread: (typeof candidates)[number], pullRequest: SettlementPullRequest | null) {
        if (isDelegatedAppThread(thread)) {
          if (isSnoozed(thread, nowMs)) return null;
          if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) return null;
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
        const decide = (postMergeChecks?: MergeCommitChecks | null) =>
          resolveAutoSettlementAt({
            thread,
            pullRequest,
            nowMs: DateTime.toEpochMillis(decisionNow),
            autoSettleAfterDays: currentSettings.sidebarAutoSettleAfterDays,
            autoSettleOnMerge: currentSettings.sidebarAutoSettleOnMerge,
            autoSettleKeepPullRequests: currentSettings.sidebarAutoSettleKeepPullRequests,
            ...(postMergeChecks === undefined ? {} : { postMergeChecks }),
          });
        // Settling on the merge alone is the most that can happen; only then is the merge
        // commit worth a GitHub read, and not when inactivity would settle the thread anyway.
        const settled = decide();
        const merged = effectiveSettlementPullRequest(thread, pullRequest);
        const waitsOnMerge =
          settled !== null &&
          merged?.state === "merged" &&
          merged.ref !== undefined &&
          currentSettings.sidebarAutoSettleOnMerge &&
          resolveAutoSettlementAt({
            thread,
            pullRequest,
            nowMs: DateTime.toEpochMillis(decisionNow),
            autoSettleAfterDays: currentSettings.sidebarAutoSettleAfterDays,
            autoSettleOnMerge: false,
            autoSettleKeepPullRequests: currentSettings.sidebarAutoSettleKeepPullRequests,
          }) === null;
        const settledAt =
          waitsOnMerge && merged?.ref !== undefined
            ? decide(yield* postMergeChecks(merged.ref))
            : settled;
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
          ref: {
            projectId: reference.projectId,
            repository: reference.repository,
            number: reference.number,
          },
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
      if (cwd === undefined) {
        return yield* Effect.die(new Error("thread project not found"));
      }
      const refresh = group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
      const key = lookupKey(thread);
      const hasDeferred = group.some((member) => deferred.has(member.id));
      if (scheduledLookups !== null && !refresh && !hasDeferred && !scheduledLookups.has(key)) {
        return undefined;
      }
      const withRef = (found: GitManager.GitBranchPullRequest | null) => {
        const project = projects.get(thread.projectId);
        const ref =
          found?.state === "merged" &&
          project !== undefined &&
          pullRequestMatchesProject(found, project)
            ? pullRequestRefFromUrl(thread.projectId, found.url)
            : undefined;
        return found !== null && ref !== undefined ? { ...found, ref } : found;
      };
      // Remembered git state is enough to rule a thread out; only an answer
      // that would settle it is confirmed against fresh git state.
      const remembered = yield* git.branchPullRequest(
        { cwd, branch: thread.branch },
        { refresh, confirmTerminal: false },
      );
      noPullRequestRechecks.record(key, nowMs, remembered !== null);
      if (refresh || remembered === null || remembered.state === "open") {
        return ownedByAnotherThread(remembered) ? undefined : withRef(remembered);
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
      return ownedByAnotherThread(fresh) ? undefined : withRef(fresh);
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

  const processEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "thread.settled":
        return cleanUpSettledThread(event.threadId).pipe(Effect.andThen(enqueueFullSweep()));
      case "thread.archived":
      case "thread.deleted":
        return enqueueFullSweep();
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
