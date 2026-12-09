// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest of the ref snapshot already in memory.
import * as NodeCrypto from "node:crypto";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import type {
  GitManagerServiceError,
  VcsStatusInput,
  VcsBranchStatus,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsRefreshStatusResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
  VcsStatusSubscriptionInput,
} from "@t3tools/contracts";
import { DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL } from "@t3tools/contracts";
import { mergeGitStatusParts } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { routineSpan, withoutRoutineSpans } from "@t3tools/shared/observability";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import * as StandbyWorktreePool from "./StandbyWorktreePool.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";

const VCS_STATUS_REFRESH_FAILURE_BASE_DELAY = Duration.seconds(30);
const VCS_STATUS_REFRESH_FAILURE_MAX_DELAY = Duration.minutes(15);
// Polls that publish nothing back off up to this; any published change resumes the interval.
const VCS_STATUS_IDLE_POLL_MAX_DELAY = Duration.minutes(5);
const VCS_STATUS_NO_REMOTE_POLL_INTERVAL = Duration.minutes(5);
const FRESH_CLAIM_STATUS_SETTLE_MS = 600;
const FRESH_CLAIM_LOCAL_RECONCILE_DELAY = Duration.millis(5_000);
const FRESH_CLAIM_REMOTE_POLL_DELAY = Duration.millis(6_000);
const VCS_STATUS_CACHE_CAPACITY = 8;
const VCS_STATUS_IDLE_TTL_MS = 30_000;
const MAX_FAILURE_DIAGNOSTIC_VALUES = 8;
// A held index.lock fails the read, and its removal moves no HEAD to trigger another.
const CHECKOUT_REFRESH_RETRY = Schedule.exponential(Duration.seconds(1)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);
const MAX_FAILURE_DIAGNOSTIC_VALUE_LENGTH = 128;
const GIT_INIT_PROBE_INTERVAL = Duration.millis(100);
const GIT_INIT_PROBE_RETRY = 50;
// @effect-diagnostics-next-line globalDate:off -- Wall-clock idle TTL tracking outside TestClock.
const wallClockNow = () => Date.now();

function boundedDiagnosticValue(value: string): string {
  return value.slice(0, MAX_FAILURE_DIAGNOSTIC_VALUE_LENGTH);
}

function diagnosticValueTag(value: unknown): string {
  try {
    if (
      typeof value === "object" &&
      value !== null &&
      "_tag" in value &&
      typeof value._tag === "string"
    ) {
      return boundedDiagnosticValue(value._tag);
    }
    if (value instanceof Error) {
      return boundedDiagnosticValue(value.name);
    }
    return typeof value;
  } catch {
    return "Uninspectable";
  }
}

function diagnosticFailureOperation(value: unknown): string | undefined {
  try {
    if (
      typeof value === "object" &&
      value !== null &&
      "operation" in value &&
      typeof value.operation === "string"
    ) {
      return boundedDiagnosticValue(value.operation);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function addUniqueDiagnosticValue(values: Array<string>, value: string | undefined): void {
  if (
    value !== undefined &&
    values.length < MAX_FAILURE_DIAGNOSTIC_VALUES &&
    !values.includes(value)
  ) {
    values.push(value);
  }
}

function remoteRefreshFailureDiagnostics(cause: Cause.Cause<unknown>) {
  const failureTags: Array<string> = [];
  const failureOperations: Array<string> = [];
  const defectTags: Array<string> = [];
  let failureCount = 0;
  let defectCount = 0;
  let interruptionCount = 0;

  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) {
      failureCount += 1;
      addUniqueDiagnosticValue(failureTags, diagnosticValueTag(reason.error));
      addUniqueDiagnosticValue(failureOperations, diagnosticFailureOperation(reason.error));
      continue;
    }
    if (Cause.isDieReason(reason)) {
      defectCount += 1;
      addUniqueDiagnosticValue(defectTags, diagnosticValueTag(reason.defect));
      continue;
    }
    interruptionCount += 1;
  }

  return {
    reasonCount: cause.reasons.length,
    failureCount,
    failureTags,
    failureOperations,
    defectCount,
    defectTags,
    interruptionCount,
  };
}

interface VcsStatusChange {
  readonly cwd: string;
  readonly revision: number;
  readonly event: VcsStatusStreamEvent;
}

const MAX_PENDING_CHANGES = 16;

interface PendingChanges<C, S> {
  readonly recent: ReadonlyArray<C>;
  readonly droppedRevision: number;
  readonly latest: S;
}

// Each subscription is drained into a one-slot buffer from the stream's first pull, before the
// reader takes `first`, so a connection that stops reading keeps a bounded backlog. A reader
// that keeps up gets every change; one more than MAX_PENDING_CHANGES behind gets `catchUp`.
const withBoundedBacklog = <C extends { readonly revision: number }, S, A>(
  changes: Stream.Stream<C>,
  options: {
    readonly first: ReadonlyArray<A>;
    readonly sinceRevision: number;
    readonly initial: S;
    readonly apply: (latest: S, change: C) => S;
    readonly toEvent: (change: C) => A;
    readonly catchUp: (latest: S) => ReadonlyArray<A>;
  },
): Stream.Stream<A> =>
  changes.pipe(
    Stream.scan(
      (): PendingChanges<C, S> => ({ recent: [], droppedRevision: 0, latest: options.initial }),
      (pending, change) => {
        const recent = [...pending.recent, change];
        const dropped = recent.length > MAX_PENDING_CHANGES ? recent.shift() : undefined;
        return {
          recent,
          droppedRevision: dropped?.revision ?? pending.droppedRevision,
          latest: options.apply(pending.latest, change),
        };
      },
    ),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.mapAccum(
      (): number | null => null,
      (previousRevision, pending) => {
        const sentRevision = previousRevision ?? options.sinceRevision;
        const unsent =
          pending.droppedRevision > sentRevision
            ? options.catchUp(pending.latest)
            : pending.recent
                .filter((change) => change.revision > sentRevision)
                .map(options.toEvent);
        return [
          Math.max(sentRevision, pending.recent.at(-1)?.revision ?? sentRevision),
          previousRevision === null ? [...options.first, ...unsent] : unsent,
        ] as const;
      },
    ),
  );

interface CachedValue<T> {
  readonly fingerprint: string;
  readonly value: T;
}

interface CachedRemoteStatus extends CachedValue<VcsStatusRemoteResult | null> {
  readonly branch: string | null;
}

interface CachedLocalStatus extends CachedValue<VcsStatusLocalResult> {
  readonly includesBranchChanges: boolean;
}

interface CachedVcsStatus {
  readonly local: CachedLocalStatus | null;
  readonly remote: CachedRemoteStatus | null;
}

interface ActiveHeadWatcher {
  readonly fiber: Fiber.Fiber<void, never>;
  readonly ready: Deferred.Deferred<void>;
  readonly watching: Deferred.Deferred<void>;
  readonly subscriberCount: number;
}

interface ActiveRemotePoller {
  readonly fiber: Fiber.Fiber<void, never>;
  readonly subscriberCount: number;
  readonly demandCwds: Ref.Ref<ReadonlyMap<string, number>>;
}

export class VcsAutoPullPolicy extends Context.Reference<{
  readonly isEnabled: (cwd: string) => Effect.Effect<boolean, never>;
}>("t3/vcs/VcsAutoPullPolicy", {
  defaultValue: () => ({ isEnabled: () => Effect.succeed(false) }),
}) {}

export const layerAutoPullPolicy = Layer.effect(
  VcsAutoPullPolicy,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    return {
      isEnabled: Effect.fn("VcsAutoPullPolicy.isEnabled")(
        function* (cwd: string) {
          const project = yield* projects.findActiveByWorkspaceRoot(cwd);
          if (project._tag === "None") return false;
          const settings = yield* serverSettings.getSettings;
          return resolveProjectSettings(settings, project.value.projectId).settings.defaultAutoPull;
        },
        Effect.orElseSucceed(() => false),
      ),
    };
  }),
);

function remoteRefreshFailureDelay(
  consecutiveFailures: number,
  configuredInterval: Duration.Duration,
) {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const backoffMs =
    Duration.toMillis(VCS_STATUS_REFRESH_FAILURE_BASE_DELAY) * Math.pow(2, exponent);
  const cappedBackoff = Duration.min(
    Duration.millis(backoffMs),
    VCS_STATUS_REFRESH_FAILURE_MAX_DELAY,
  );
  return Duration.max(configuredInterval, cappedBackoff);
}

export class VcsStatusBroadcaster extends Context.Service<
  VcsStatusBroadcaster,
  {
    readonly streamBranchStatus: (
      input: VcsStatusInput,
    ) => Stream.Stream<VcsBranchStatus, GitManagerServiceError>;
    readonly refreshBranchStatus: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsBranchStatus, GitManagerServiceError>;
    readonly streamBranchChanges: Stream.Stream<{
      readonly cwd: string;
      readonly refName: string | null;
    }>;
    readonly getStatus: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly refreshLocalStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    /**
     * For a checkout someone is waiting on. Returns once the new branch is published, so the
     * caller's reply does not outrun it, and finishes the slower remote read in the background.
     */
    readonly refreshAfterCheckout: (cwd: string) => Effect.Effect<void>;
    readonly refreshStatus: (
      cwd: string,
      options?: { readonly localOnly?: boolean },
    ) => Effect.Effect<VcsRefreshStatusResult, GitManagerServiceError>;
    readonly refreshPullRequestStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly streamStatus: (
      input: VcsStatusSubscriptionInput,
    ) => Stream.Stream<VcsStatusStreamEvent, GitManagerServiceError>;
  }
>()("t3/vcs/VcsStatusBroadcaster") {}

function fingerprintStatusPart(status: unknown): string {
  return JSON.stringify(status);
}

function workingTreeFilesDigest(
  files: ReadonlyArray<VcsStatusLocalResult["workingTree"]["files"][number]>,
): string {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(files.map((file) => [file.path, file.insertions, file.deletions])))
    .digest("hex")
    .slice(0, 32);
}

function projectLocalStatusForSubscriber(
  local: VcsStatusLocalResult,
  omitWorkingTreeFiles: boolean,
): VcsStatusLocalResult {
  if (!omitWorkingTreeFiles) return local;
  const { files } = local.workingTree;
  return {
    ...local,
    workingTree: {
      ...local.workingTree,
      files: [],
      filesOmitted: true,
      fileCount: files.length,
      ...(files.length === 0 ? {} : { filesDigest: workingTreeFilesDigest(files) }),
    },
  };
}

function projectStatusEventForSubscriber(
  event: VcsStatusStreamEvent,
  omitWorkingTreeFiles: boolean,
): VcsStatusStreamEvent {
  if (!omitWorkingTreeFiles) return event;
  switch (event._tag) {
    case "snapshot":
      return {
        ...event,
        local: projectLocalStatusForSubscriber(event.local, true),
      };
    case "localUpdated":
      return {
        ...event,
        local: projectLocalStatusForSubscriber(event.local, true),
      };
    case "remoteUpdated":
      return event;
  }
}

const normalizeCwd = (cwd: string) =>
  Effect.service(FileSystem.FileSystem).pipe(
    Effect.flatMap((fs) => fs.realPath(cwd)),
    Effect.orElseSucceed(() => cwd),
  );

/** @public */
export const make = Effect.gen(function* () {
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
  const autoPullPolicy = yield* VcsAutoPullPolicy;
  const workflow = yield* GitWorkflowService.GitWorkflowService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<VcsStatusChange>(),
    (pubsub) => PubSub.shutdown(pubsub),
  );
  let statusRevision = 0;
  // Per polled cwd, bumped on every published change so an idle poller can tell nothing moved.
  const pollerActivity = new Map<string, { changes: number }>();
  const noteActivity = (cwd: string) => {
    const activity = pollerActivity.get(cwd);
    if (activity) activity.changes += 1;
  };
  const publishChange = (cwd: string, event: VcsStatusStreamEvent) =>
    Effect.suspend(() => {
      noteActivity(cwd);
      return PubSub.publish(changesPubSub, { cwd, revision: ++statusRevision, event });
    });
  const branchChangesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<{
      readonly cwd: string;
      readonly refName: string | null;
      readonly isRepo: boolean;
      readonly revision: number;
    }>(),
    (pubsub) => PubSub.shutdown(pubsub),
  );
  const broadcasterScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const detailedSubscribers = new Map<string, number>();
  const watchedHeadCwds = new Set<string>();
  const cacheTouchedAt = new Map<string, number>();
  const branchTouchedAt = new Map<string, number>();
  let idleEvictionTimer: ReturnType<typeof setTimeout> | undefined;
  let broadcasterClosed = false;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      broadcasterClosed = true;
      if (idleEvictionTimer !== undefined) {
        clearTimeout(idleEvictionTimer);
        idleEvictionTimer = undefined;
      }
    }),
  );
  const branches = new Map<
    string,
    {
      readonly refName: string | null;
      readonly isRepo: boolean;
      readonly revision: number;
      readonly observation: number;
    }
  >();
  let branchRevision = 0;
  // A slow detailed read must not replace a newer HEAD-only observation.
  let branchObservation = 0;
  const evictExcessBranches = (retainedCwd?: string) => {
    for (const candidate of branches.keys()) {
      if (branches.size <= VCS_STATUS_CACHE_CAPACITY) break;
      if (
        candidate === retainedCwd ||
        detailedSubscribers.has(candidate) ||
        watchedHeadCwds.has(candidate)
      ) {
        continue;
      }
      branches.delete(candidate);
      branchTouchedAt.delete(candidate);
    }
  };
  const publishBranch = Effect.fn("VcsStatusBroadcaster.publishBranch")(function* (
    cwd: string,
    { refName, isRepo }: { readonly refName: string | null; readonly isRepo: boolean },
    observation: number,
  ) {
    const previous = branches.get(cwd);
    if (previous && previous.observation > observation) return;
    branchTouchedAt.set(cwd, wallClockNow());
    if (previous?.refName === refName && previous.isRepo === isRepo) {
      branches.delete(cwd);
      branches.set(cwd, { ...previous, observation });
      evictExcessBranches(cwd);
      if (!detailedSubscribers.has(cwd) && !watchedHeadCwds.has(cwd)) {
        scheduleIdleCacheEviction();
      }
      return;
    }
    const revision = ++branchRevision;
    branches.delete(cwd);
    branches.set(cwd, { refName, isRepo, revision, observation });
    evictExcessBranches(cwd);
    if (!detailedSubscribers.has(cwd) && !watchedHeadCwds.has(cwd)) {
      scheduleIdleCacheEviction();
    }
    noteActivity(cwd);
    yield* PubSub.publish(branchChangesPubSub, { cwd, refName, isRepo, revision });
  });
  const localRefreshLocks = yield* KeyedLock.make<string>();
  const cacheRef = yield* Ref.make(new Map<string, CachedVcsStatus>());
  // One permit per cwd for remote reads that write the cache. Without it a
  // periodic poll that started before an agent creates a PR can finish after the
  // turn-end refresh and overwrite the fresh PR with its stale `pr: null`.
  const remoteWriteLocks = yield* KeyedLock.make<string>();
  const activeRemoteReads = new Map<string, number>();
  const withRemoteWriteLock = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => activeRemoteReads.set(cwd, (activeRemoteReads.get(cwd) ?? 0) + 1)),
      () => remoteWriteLocks.withLock(cwd, effect),
      () =>
        Effect.sync(() => {
          const remaining = (activeRemoteReads.get(cwd) ?? 1) - 1;
          if (remaining === 0) {
            activeRemoteReads.delete(cwd);
            if (!detailedSubscribers.has(cwd) && cacheTouchedAt.has(cwd)) {
              cacheTouchedAt.set(cwd, wallClockNow());
              scheduleIdleCacheEviction();
            }
          } else {
            activeRemoteReads.set(cwd, remaining);
          }
        }).pipe(Effect.andThen(trimCachedStatuses)),
    );
  const pollersRef = yield* SynchronizedRef.make(new Map<string, ActiveRemotePoller>());
  const headWatchersRef = yield* SynchronizedRef.make(new Map<string, ActiveHeadWatcher>());
  // A refresh that started after a request saw every change that request could mean, so queued
  // callers share it instead of each running git status again.
  const localRefreshRequests = new Map<string, number>();
  // Upstream details the turn-end refreshLocalStatus just read, handed once to the PR lookup that
  // follows it so the same no-fetch read is not repeated. Any remote write in between drops them.
  const upstreamReads = new Map<string, GitVcsDriver.GitRemoteStatusDetails>();
  const localRefreshResults = new Map<
    string,
    {
      readonly startedAt: number;
      readonly local: VcsStatusLocalResult;
      readonly includesBranchChanges: boolean;
    }
  >();

  const runIdleCacheEviction = () => {
    idleEvictionTimer = undefined;
    if (broadcasterClosed) return;
    const now = wallClockNow();
    let nextExpiryDelayMs: number | undefined;
    runSync(
      Ref.update(cacheRef, (cache) => {
        let changed = false;
        let next = cache;
        for (const candidate of cache.keys()) {
          if (detailedSubscribers.has(candidate) || activeRemoteReads.has(candidate)) continue;
          const touchedAt = cacheTouchedAt.get(candidate) ?? 0;
          const remainingMs = touchedAt + VCS_STATUS_IDLE_TTL_MS - now;
          if (remainingMs <= 0) {
            if (!changed) {
              next = new Map(cache);
              changed = true;
            }
            next.delete(candidate);
            cacheTouchedAt.delete(candidate);
            localRefreshResults.delete(candidate);
            upstreamReads.delete(candidate);
            localRefreshRequests.delete(candidate);
          } else {
            nextExpiryDelayMs =
              nextExpiryDelayMs === undefined
                ? remainingMs
                : Math.min(nextExpiryDelayMs, remainingMs);
          }
        }
        return next;
      }),
    );
    for (const candidate of branches.keys()) {
      if (detailedSubscribers.has(candidate) || watchedHeadCwds.has(candidate)) continue;
      const touchedAt = branchTouchedAt.get(candidate) ?? 0;
      const remainingMs = touchedAt + VCS_STATUS_IDLE_TTL_MS - now;
      if (remainingMs <= 0) {
        branches.delete(candidate);
        branchTouchedAt.delete(candidate);
      } else {
        nextExpiryDelayMs =
          nextExpiryDelayMs === undefined ? remainingMs : Math.min(nextExpiryDelayMs, remainingMs);
      }
    }
    if (nextExpiryDelayMs !== undefined) {
      // @effect-diagnostics-next-line globalTimers:off -- Single coalesced unref'd timer parks completely when idle cache is empty.
      idleEvictionTimer = setTimeout(runIdleCacheEviction, Math.max(100, nextExpiryDelayMs));
      idleEvictionTimer.unref();
    }
  };

  const scheduleIdleCacheEviction = () => {
    if (broadcasterClosed || idleEvictionTimer !== undefined) return;
    // @effect-diagnostics-next-line globalTimers:off -- Single coalesced unref'd timer parks completely when idle cache is empty.
    idleEvictionTimer = setTimeout(runIdleCacheEviction, VCS_STATUS_IDLE_TTL_MS);
    idleEvictionTimer.unref();
  };

  // Keep watched snapshots and remote operations coherent until their consumers finish.
  const evictExcessStatuses = (cache: Map<string, CachedVcsStatus>, retainedCwd?: string) => {
    for (const candidate of cache.keys()) {
      if (cache.size <= VCS_STATUS_CACHE_CAPACITY) break;
      if (
        candidate === retainedCwd ||
        detailedSubscribers.has(candidate) ||
        activeRemoteReads.has(candidate)
      )
        continue;
      cache.delete(candidate);
      cacheTouchedAt.delete(candidate);
      // A queued caller can read git again. Keep the monotonic request counter so it cannot
      // mistake an older result for a later request.
      localRefreshResults.delete(candidate);
      upstreamReads.delete(candidate);
    }
    return cache;
  };
  const trimCachedStatuses = Ref.update(cacheRef, (cache) => evictExcessStatuses(new Map(cache)));
  const retainCachedStatus = (
    cache: ReadonlyMap<string, CachedVcsStatus>,
    cwd: string,
    status: CachedVcsStatus,
  ) => {
    const next = new Map(cache);
    next.delete(cwd);
    next.set(cwd, status);
    cacheTouchedAt.set(cwd, wallClockNow());
    if (!detailedSubscribers.has(cwd) && !activeRemoteReads.has(cwd)) {
      scheduleIdleCacheEviction();
    }
    return evictExcessStatuses(next, cwd);
  };

  const getCachedStatus = Effect.fn("VcsStatusBroadcaster.getCachedStatus")(function* (
    cwd: string,
  ) {
    return yield* Ref.modify(cacheRef, (cache) => {
      const cached = cache.get(cwd) ?? null;
      return [cached, cached ? retainCachedStatus(cache, cwd, cached) : cache] as const;
    });
  });

  // Only full subscribers and direct reads show Changes totals. Command palette rows subscribe
  // without remote status and skip them, which halves the git processes a burst of rows spawns.
  const branchChangesDemand = new Map<string, number>();
  const wantsBranchChanges = (cwd: string) => branchChangesDemand.has(cwd);
  const acquireBranchChangesDemand = (cwd: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        branchChangesDemand.set(cwd, (branchChangesDemand.get(cwd) ?? 0) + 1);
      }),
      () =>
        Effect.sync(() => {
          const count = (branchChangesDemand.get(cwd) ?? 1) - 1;
          if (count > 0) branchChangesDemand.set(cwd, count);
          else branchChangesDemand.delete(cwd);
        }),
    );

  const readLocalStatus = Effect.fn("VcsStatusBroadcaster.readLocalStatus")(function* (
    cwd: string,
  ) {
    const includeBranchChanges = wantsBranchChanges(cwd);
    const local = yield* workflow.localStatus({ cwd }, { includeBranchChanges });
    // A subscriber that shows totals arrived during the read and must not receive it without them.
    if (!includeBranchChanges && wantsBranchChanges(cwd)) {
      return {
        local: yield* workflow.localStatus({ cwd }, { includeBranchChanges: true }),
        includesBranchChanges: true,
      };
    }
    return { local, includesBranchChanges: includeBranchChanges };
  });

  const updateCachedLocalStatus = Effect.fn("VcsStatusBroadcaster.updateCachedLocalStatus")(
    function* (
      cwd: string,
      read: { readonly local: VcsStatusLocalResult; readonly includesBranchChanges: boolean },
      observation: number,
      options?: { publish?: boolean },
    ) {
      const { local, includesBranchChanges } = read;
      const nextLocal = {
        fingerprint: fingerprintStatusPart(local),
        value: local,
        includesBranchChanges,
      };
      const [localChanged, remoteCleared] = yield* Ref.modify(cacheRef, (cache) => {
        const previous = cache.get(cwd) ?? { local: null, remote: null };
        const remote = previous.remote?.branch === local.refName ? previous.remote : null;
        return [
          [previous.local?.fingerprint !== nextLocal.fingerprint, previous.remote !== remote],
          retainCachedStatus(cache, cwd, { local: nextLocal, remote }),
        ] as const;
      });
      yield* publishBranch(cwd, local, observation);
      if (options?.publish && remoteCleared) {
        yield* publishChange(cwd, { _tag: "remoteUpdated", remote: null });
      }
      if (options?.publish && localChanged) {
        yield* publishChange(cwd, { _tag: "localUpdated", local });
      }
      return local;
    },
  );

  const updateCachedRemoteStatus = Effect.fn("VcsStatusBroadcaster.updateCachedRemoteStatus")(
    function* (cwd: string, remote: CachedRemoteStatus | null, options?: { publish?: boolean }) {
      upstreamReads.delete(cwd);
      const [changed, value] = yield* Ref.modify(cacheRef, (cache) => {
        const previous = cache.get(cwd) ?? { local: null, remote: null };
        const next = remote?.branch === previous.local?.value.refName ? remote : null;
        return [
          [previous.remote?.fingerprint !== next?.fingerprint, next?.value ?? null],
          retainCachedStatus(cache, cwd, { ...previous, remote: next }),
        ] as const;
      });
      if (options?.publish && changed) {
        yield* publishChange(cwd, { _tag: "remoteUpdated", remote: value });
      }
      return value;
    },
  );

  const loadLocalStatus = Effect.fn("VcsStatusBroadcaster.loadLocalStatus")(function* (
    cwd: string,
    options?: { publish?: boolean },
  ) {
    const observation = ++branchObservation;
    return yield* updateCachedLocalStatus(cwd, yield* readLocalStatus(cwd), observation, options);
  });

  // A branch read while a HEAD watch was ready stays current for that watch's lifetime: any
  // checkout after it reaches the cache through the watch. A reconnect burst then forks git once.
  const branchConfirmedUnder = new Map<string, Fiber.Fiber<void, never>>();
  // Bumped on every HEAD event, so a read that a checkout overtook cannot confirm its branch.
  const headGenerations = new Map<string, number>();
  const freshClaimSettleWakes = new Map<string, Deferred.Deferred<void>>();
  const freshClaimReconcileFibers = new Map<string, Fiber.Fiber<void, never>>();
  const invalidateFreshClaim = (cwd: string) => {
    StandbyWorktreePool.clearFreshClaimedWorktreeMetadata(cwd);
    const wake = freshClaimSettleWakes.get(cwd);
    if (wake !== undefined) {
      freshClaimSettleWakes.delete(cwd);
      Deferred.doneUnsafe(wake, Exit.void);
    }
  };
  const buildFreshClaimLocalStatus = (
    freshClaim: StandbyWorktreePool.FreshClaimedWorktreeMetadata,
    includeBranchChanges: boolean,
  ): VcsStatusLocalResult => ({
    isRepo: true,
    hasPrimaryRemote: freshClaim.hasPrimaryRemote,
    isDefaultRef: false,
    refName: freshClaim.refName,
    hasWorkingTreeChanges: false,
    workingTree: {
      rootPath: freshClaim.realPath,
      files: [],
      insertions: 0,
      deletions: 0,
    },
    ...(includeBranchChanges
      ? {
          branchChanges: {
            baseRef: freshClaim.baseRefName,
            insertions: 0,
            deletions: 0,
          },
        }
      : {}),
  });
  const readyHeadWatch = (cwd: string) =>
    SynchronizedRef.get(headWatchersRef).pipe(
      Effect.map((watchers) => {
        const watcher = watchers.get(cwd);
        return watcher &&
          watcher.fiber.pollUnsafe() === undefined &&
          Deferred.isDoneUnsafe(watcher.watching)
          ? watcher.fiber
          : undefined;
      }),
    );

  const getOrLoadLocalStatusUnlocked = Effect.fn("VcsStatusBroadcaster.getOrLoadLocalStatus")(
    function* (cwd: string, options?: { readonly reload?: boolean }) {
      const watch = yield* readyHeadWatch(cwd);
      const generation = headGenerations.get(cwd);
      const confirm = <A>(value: A) => {
        if (watch !== undefined && headGenerations.get(cwd) === generation) {
          branchConfirmedUnder.set(cwd, watch);
        }
        return value;
      };
      const cached = yield* getCachedStatus(cwd);
      if (cached?.local && !options?.reload) {
        if (cached.local.includesBranchChanges || !wantsBranchChanges(cwd)) {
          if (watch !== undefined && branchConfirmedUnder.get(cwd) === watch) {
            return cached.local.value;
          }
          if (
            StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd)?.refName ===
            cached.local.value.refName
          ) {
            return confirm(cached.local.value);
          }
          const branch = yield* workflow.currentBranch(cwd);
          if (branch === cached.local.value.refName) return confirm(cached.local.value);
        } else {
          const freshClaim = StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd);
          if (freshClaim !== null) {
            const upgraded = buildFreshClaimLocalStatus(freshClaim, true);
            const observation = ++branchObservation;
            yield* updateCachedLocalStatus(
              cwd,
              { local: upgraded, includesBranchChanges: true },
              observation,
              { publish: false },
            );
            return confirm(upgraded);
          }
        }
        yield* workflow.invalidateLocalStatus(cwd);
        return confirm(yield* loadLocalStatus(cwd, { publish: true }));
      }
      if (!options?.reload) {
        const freshClaim = StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd);
        if (freshClaim !== null) {
          const includeBranchChanges = wantsBranchChanges(cwd);
          const local = buildFreshClaimLocalStatus(freshClaim, includeBranchChanges);
          const observation = ++branchObservation;
          yield* updateCachedLocalStatus(
            cwd,
            { local, includesBranchChanges: includeBranchChanges },
            observation,
            { publish: false },
          );
          return confirm(local);
        }
      }
      // GitManager can still hold totals read before this caller asked for fresh ones.
      if (options?.reload) yield* workflow.invalidateLocalStatus(cwd);
      return confirm(yield* loadLocalStatus(cwd));
    },
  );

  const seedFreshClaimLocalStatus = (
    cwd: string,
    freshClaim: StandbyWorktreePool.FreshClaimedWorktreeMetadata,
  ) =>
    localRefreshLocks.withLock(
      cwd,
      Effect.gen(function* () {
        if (StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd) !== freshClaim) {
          return {
            local: yield* getOrLoadLocalStatusUnlocked(cwd, { reload: true }),
            seededFromFreshClaim: false,
          } as const;
        }
        const watch = yield* readyHeadWatch(cwd);
        const generation = headGenerations.get(cwd);
        const includeBranchChanges = wantsBranchChanges(cwd);
        const freshLocal = buildFreshClaimLocalStatus(freshClaim, includeBranchChanges);
        const observation = ++branchObservation;
        yield* updateCachedLocalStatus(
          cwd,
          { local: freshLocal, includesBranchChanges: includeBranchChanges },
          observation,
          { publish: false },
        );
        if (watch !== undefined && headGenerations.get(cwd) === generation) {
          branchConfirmedUnder.set(cwd, watch);
        }
        return { local: freshLocal, seededFromFreshClaim: true } as const;
      }),
    );

  const getOrLoadLocalStatus = (cwd: string, options?: { readonly reload?: boolean }) =>
    localRefreshLocks.withLock(cwd, getOrLoadLocalStatusUnlocked(cwd, options));

  const getStatusParts = Effect.fn("VcsStatusBroadcaster.getStatusParts")(function* (cwd: string) {
    const cached = yield* getCachedStatus(cwd);
    if (cached?.local) {
      return { local: cached.local.value, remote: cached.remote?.value ?? null };
    }
    return { local: yield* getOrLoadLocalStatus(cwd), remote: null };
  });

  const withFileSystem = Effect.provideService(FileSystem.FileSystem, fs);

  const getStatus: VcsStatusBroadcaster["Service"]["getStatus"] = Effect.fn(
    "VcsStatusBroadcaster.getStatus",
  )(function* (input) {
    const cwd = yield* withFileSystem(normalizeCwd(input.cwd));
    yield* acquireBranchChangesDemand(cwd);
    yield* getOrLoadLocalStatus(cwd);
    const cached = yield* getCachedStatus(cwd);
    if (cached?.local && cached.remote) {
      return mergeGitStatusParts(cached.local.value, cached.remote.value);
    }
    return yield* withRemoteWriteLock(
      cwd,
      Effect.gen(function* () {
        const latest = yield* getCachedStatus(cwd);
        const refreshUpstream = !Duration.isZero(yield* automaticFetchInterval);
        const remote = latest?.remote ?? (yield* readRemoteStatus(cwd, { refreshUpstream })).remote;
        yield* updateCachedRemoteStatus(cwd, remote);
        const parts = yield* getStatusParts(cwd);
        return mergeGitStatusParts(parts.local, parts.remote);
      }),
    );
  }, Effect.scoped);

  const refreshLocalStatusCore = Effect.fn("VcsStatusBroadcaster.refreshLocalStatusCore")(
    function* (cwd: string) {
      const requestedAt = (localRefreshRequests.get(cwd) ?? 0) + 1;
      localRefreshRequests.set(cwd, requestedAt);
      return yield* localRefreshLocks.withLock(
        cwd,
        Effect.gen(function* () {
          const shared = localRefreshResults.get(cwd);
          if (
            shared !== undefined &&
            shared.startedAt >= requestedAt &&
            (shared.includesBranchChanges || !wantsBranchChanges(cwd))
          ) {
            return shared.local;
          }
          const startedAt = localRefreshRequests.get(cwd) ?? requestedAt;
          yield* workflow.invalidateLocalStatus(cwd);
          const observation = ++branchObservation;
          const read = yield* readLocalStatus(cwd);
          localRefreshResults.set(cwd, { startedAt, ...read });
          return yield* updateCachedLocalStatus(cwd, read, observation, { publish: true });
        }),
      );
    },
  );

  const refreshLocalStatus: VcsStatusBroadcaster["Service"]["refreshLocalStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshLocalStatus",
  )(function* (rawCwd) {
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    invalidateFreshClaim(cwd);
    upstreamReads.delete(cwd);
    const local = yield* refreshLocalStatusCore(cwd);
    const cached = yield* getCachedStatus(cwd);
    // Divergence is local Git data; a slow forge lookup must not delay turn-end updates.
    if (cached?.remote?.value?.hasUpstream) {
      const divergence = yield* workflow.upstreamDivergence(cwd);
      const latest = yield* getCachedStatus(cwd);
      if (divergence && latest?.remote?.value && latest.remote.branch === divergence.refName) {
        const value = {
          ...latest.remote.value,
          aheadCount: divergence.aheadCount,
          behindCount: divergence.behindCount,
        };
        yield* updateCachedRemoteStatus(
          cwd,
          {
            branch: divergence.refName,
            value,
            fingerprint: fingerprintStatusPart(value),
          },
          { publish: true },
        );
        upstreamReads.set(cwd, divergence.details);
      }
    }
    return local;
  });

  const readRemoteStatus = Effect.fn("VcsStatusBroadcaster.readRemoteStatus")(function* (
    cwd: string,
    options?: Parameters<GitWorkflowService.GitWorkflowService["Service"]["remoteStatus"]>[1],
    readPollInputs = false,
  ) {
    const branch = yield* workflow.currentBranch(cwd);
    // GitManager's remote TTL cache is keyed by cwd, not the checked-out branch.
    yield* workflow.invalidateRemoteStatus(cwd);
    const previousRemote = (yield* getCachedStatus(cwd))?.remote;
    const { statusDetails, ...remoteOptions } = options ?? {};
    const poll = readPollInputs
      ? yield* workflow.readStatusPoll(cwd, branch, remoteOptions.refreshUpstream !== false)
      : null;
    const details = poll?.details ?? statusDetails;
    const remote = yield* workflow.remoteStatus(
      { cwd },
      {
        ...remoteOptions,
        ...(readPollInputs ? { refreshUpstream: false } : {}),
        ...(details?.branch === branch ? { statusDetails: details } : {}),
      },
    );
    const latest = yield* getCachedStatus(cwd);
    // An overlapping turn refresh and fetch can both move divergence during the forge lookup.
    const refreshed =
      remote?.hasUpstream && latest?.remote !== previousRemote && latest?.remote?.branch === branch
        ? yield* workflow.upstreamDivergence(cwd)
        : null;
    // Lets open branch pickers reload once a background fetch has moved refs.
    const refsRevision = poll?.refsGeneration ?? previousRemote?.value?.refsRevision;
    const value =
      remote === null
        ? remote
        : {
            ...remote,
            ...(refreshed?.refName === branch
              ? { aheadCount: refreshed.aheadCount, behindCount: refreshed.behindCount }
              : {}),
            ...(refsRevision === undefined ? {} : { refsRevision }),
          };
    const currentBranch = yield* workflow.currentBranch(cwd);
    const cached = yield* getCachedStatus(cwd);
    const refreshedLocal =
      branch !== currentBranch || cached?.local?.value.refName !== currentBranch;
    // Read before the local refresh: a base that moves after it changes the next poll's stamp.
    const inputStamp = branch === currentBranch && poll ? yield* poll.inputStampAfterLookup : null;
    if (refreshedLocal) {
      yield* refreshLocalStatusCore(cwd);
    }
    return {
      remote:
        branch === currentBranch
          ? { branch, value, fingerprint: fingerprintStatusPart(value) }
          : null,
      inputStamp,
      refreshedLocal,
    };
  });

  const maybeAutoPull = Effect.fn("VcsStatusBroadcaster.maybeAutoPull")(function* (
    cwd: string,
    remoteRead: CachedRemoteStatus | null,
    policyCwds: ReadonlyArray<string>,
  ) {
    const remote = remoteRead?.value ?? null;
    let pullAttempted = false;
    return yield* Effect.gen(function* () {
      const autoPullEnabled = (yield* Effect.forEach(policyCwds, autoPullPolicy.isEnabled, {
        concurrency: "unbounded",
      })).some(Boolean);
      if (
        remote === null ||
        !remote.hasUpstream ||
        remote.aheadCount > 0 ||
        remote.behindCount <= 0 ||
        !autoPullEnabled
      ) {
        return null;
      }

      yield* workflow.invalidateLocalStatus(cwd);
      const local = yield* workflow.localStatus({ cwd });
      if (
        !local.isRepo ||
        !local.isDefaultRef ||
        local.hasWorkingTreeChanges ||
        local.refName !== remoteRead?.branch
      )
        return null;

      pullAttempted = true;
      yield* withoutRoutineSpans(workflow.pullCurrentBranch(cwd));
      yield* workflow.invalidateStatus(cwd);
      yield* refreshLocalStatusCore(cwd);
      const { remote: refreshedRemote } = yield* readRemoteStatus(cwd, { refreshUpstream: false });
      yield* updateCachedRemoteStatus(cwd, refreshedRemote, { publish: true });
      return yield* getStatusParts(cwd);
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Automatic project pull failed", {
            cwdLength: cwd.length,
            errorTag: error._tag,
          });
          if (!pullAttempted) return null;
          // A pull or its follow-up reads can fail after local state has changed.
          // Let a failed reconciliation reach the caller instead of publishing old status.
          yield* refreshLocalStatusCore(cwd);
          yield* updateCachedRemoteStatus(cwd, remoteRead, { publish: true });
          return yield* getStatusParts(cwd);
        }),
      ),
    );
  });

  const refreshRemoteStatus = Effect.fn("VcsStatusBroadcaster.refreshRemoteStatus")(function* (
    cwd: string,
    options?: {
      readonly refreshUpstream?: boolean;
      readonly policyCwds?: ReadonlyArray<string>;
      /** Git inputs seen before this poller's last full local read. */
      readonly inputsAtLocalRead?: Ref.Ref<string | null>;
    },
  ) {
    return yield* withRemoteWriteLock(
      cwd,
      Effect.gen(function* () {
        const inputsAtLocalRead = options?.inputsAtLocalRead;
        const {
          remote: remoteRead,
          inputStamp,
          refreshedLocal,
        } = yield* readRemoteStatus(cwd, options, inputsAtLocalRead !== undefined);
        const pulled =
          options?.refreshUpstream === false
            ? null
            : yield* maybeAutoPull(cwd, remoteRead, options?.policyCwds ?? [cwd]);
        if (pulled !== null) {
          if (inputsAtLocalRead !== undefined) yield* Ref.set(inputsAtLocalRead, null);
          return pulled.remote;
        }
        // Base refs and merge bases can move without changing divergence counts.
        if (inputsAtLocalRead === undefined) {
          if (!refreshedLocal) yield* refreshLocalStatusCore(cwd);
        } else if (inputStamp === null || inputStamp !== (yield* Ref.get(inputsAtLocalRead))) {
          yield* Ref.set(inputsAtLocalRead, null);
          if (!refreshedLocal) yield* refreshLocalStatusCore(cwd);
          yield* Ref.set(inputsAtLocalRead, inputStamp);
        }
        return yield* updateCachedRemoteStatus(cwd, remoteRead, { publish: true });
      }),
    );
  });

  const refreshRemoteAndLocalTotals = Effect.fn("VcsStatusBroadcaster.refreshRemoteAndLocalTotals")(
    function* (cwd: string, policyCwd: string, refsBeforeLocalRead: string | null) {
      return yield* withRemoteWriteLock(
        cwd,
        Effect.gen(function* () {
          const refreshUpstream = !Duration.isZero(yield* automaticFetchInterval);
          // Bump the PR lookup epoch after earlier remote writers have finished.
          yield* workflow.invalidateStatus(cwd);
          const { remote: remoteRead } = yield* readRemoteStatus(cwd, { refreshUpstream });
          // Without a fetch, the cached behind count cannot justify an automatic pull.
          const pulled = refreshUpstream
            ? yield* maybeAutoPull(cwd, remoteRead, [policyCwd])
            : null;
          if (pulled !== null) {
            return { status: mergeGitStatusParts(pulled.local, pulled.remote), refs: null };
          }
          yield* updateCachedRemoteStatus(cwd, remoteRead, { publish: true });
          // A fetch, ours or not, can move the base used for local Changes totals.
          const refs =
            refsBeforeLocalRead === null ? null : yield* workflow.readStatusRefreshRefs(cwd);
          if (refs === null || refs !== refsBeforeLocalRead) {
            yield* refreshLocalStatusCore(cwd);
          }
          const parts = yield* getStatusParts(cwd);
          return { status: mergeGitStatusParts(parts.local, parts.remote), refs };
        }),
      );
    },
  );

  const refreshStatus: VcsStatusBroadcaster["Service"]["refreshStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshStatus",
  )(function* (rawCwd, options) {
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    invalidateFreshClaim(cwd);
    yield* acquireBranchChangesDemand(cwd);
    // Lets the client keep its cached branch list when refs and worktree paths match its last refresh.
    const withRefsDigest = (status: VcsStatusResult, refs: string | null) =>
      refs === null
        ? status
        : {
            ...status,
            refsDigest: NodeCrypto.createHash("sha256").update(refs).digest("hex").slice(0, 32),
          };
    if (options?.localOnly) {
      const [refs] = yield* Effect.all(
        [workflow.readRefSnapshot(cwd), refreshLocalStatusCore(cwd)],
        { concurrency: "unbounded" },
      );
      // Never cache a remote here: readers take `value: null` as "read and found no PR".
      const parts = yield* getStatusParts(cwd);
      return withRefsDigest(mergeGitStatusParts(parts.local, parts.remote), refs);
    }
    const refsBeforeLocalRead = yield* workflow.readStatusRefreshRefs(cwd);
    yield* refreshLocalStatusCore(cwd);
    const { status, refs } = yield* refreshRemoteAndLocalTotals(cwd, rawCwd, refsBeforeLocalRead);
    return withRefsDigest(
      status,
      refs === null ? null : yield* workflow.readRefSnapshot(cwd, refs),
    );
  }, Effect.scoped);

  const refreshAfterCheckout: VcsStatusBroadcaster["Service"]["refreshAfterCheckout"] = Effect.fn(
    "VcsStatusBroadcaster.refreshAfterCheckout",
  )(function* (rawCwd) {
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    invalidateFreshClaim(cwd);
    const localDone = yield* Deferred.make<void>();
    // Owned by the broadcaster so a client disconnecting mid-switch still leaves status correct.
    yield* refreshLocalStatusCore(cwd).pipe(
      Effect.ensuring(Deferred.succeed(localDone, undefined)),
      Effect.andThen(refreshRemoteAndLocalTotals(cwd, rawCwd, null)),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(broadcasterScope),
    );
    yield* Deferred.await(localDone);
  });

  const refreshPullRequestStatus: VcsStatusBroadcaster["Service"]["refreshPullRequestStatus"] =
    Effect.fn("VcsStatusBroadcaster.refreshPullRequestStatus")(function* (rawCwd) {
      const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
      return yield* withRemoteWriteLock(
        cwd,
        Effect.gen(function* () {
          const cached = yield* getCachedStatus(cwd);
          if (!cached || cached.remote?.value === null) return null;
          // Turn completion must update divergence even when background polling is paused.
          const statusDetails = upstreamReads.get(cwd);
          upstreamReads.delete(cwd);
          const { remote: remoteRead } = yield* readRemoteStatus(cwd, {
            refreshUpstream: false,
            refreshMissingPullRequest: true,
            ...(statusDetails ? { statusDetails } : {}),
          });
          return yield* updateCachedRemoteStatus(cwd, remoteRead, { publish: true });
        }),
      );
    });

  // A subscription owns this loop; keep each poll's spans out of a never-ending parent span.
  const makeRemoteRefreshLoop = Effect.fnUntraced(function* (
    cwd: string,
    demandCwdsRef: Ref.Ref<ReadonlyMap<string, number>>,
    refreshImmediately: boolean,
    initialDelay?: Duration.Duration,
  ) {
    const consecutiveFailuresRef = yield* Ref.make(0);
    const needsInitialRefreshRef = yield* Ref.make(refreshImmediately);
    const inputsAtLocalReadRef = yield* Ref.make<string | null>(null);
    const nextPollIntervalFor = (activeInterval: Duration.Duration) =>
      Ref.get(cacheRef).pipe(
        Effect.map((cache) => {
          const cached = cache.get(cwd);
          const local = cached?.local?.value;
          const remote = cached?.remote?.value;
          if (
            local !== undefined &&
            (!local.isRepo ||
              (!local.hasPrimaryRemote && remote?.hasUpstream !== true && remote?.pr == null))
          ) {
            return Duration.max(activeInterval, VCS_STATUS_NO_REMOTE_POLL_INTERVAL);
          }
          return activeInterval;
        }),
      );

    // `ticks` counts intervals since the last poll; `activity` is pollerActivity when it ended.
    const idleRef = yield* Ref.make({ streak: 0, ticks: 0, activity: 0 });
    const activity = { changes: 0 };
    const refreshRemoteStatusIfEnabled = Effect.gen(function* () {
      const configuredInterval = yield* automaticFetchInterval;
      const activeInterval = Duration.isZero(configuredInterval)
        ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL
        : configuredInterval;
      const needsInitialRefresh = yield* Ref.get(needsInitialRefreshRef);
      if (Duration.isZero(configuredInterval) && !needsInitialRefresh) {
        return yield* nextPollIntervalFor(activeInterval);
      }

      const idle = yield* Ref.updateAndGet(idleRef, (state) => ({
        ...state,
        ticks: state.ticks + 1,
      }));
      const maxIdleTicks = Math.max(
        1,
        Math.floor(
          Duration.toMillis(VCS_STATUS_IDLE_POLL_MAX_DELAY) / Duration.toMillis(activeInterval),
        ),
      );
      if (
        !needsInitialRefresh &&
        activity.changes === idle.activity &&
        idle.ticks < Math.min(2 ** idle.streak, maxIdleTicks)
      ) {
        return activeInterval;
      }

      const demandCwds = yield* Ref.get(demandCwdsRef);
      const shouldRun =
        needsInitialRefresh ||
        (yield* Effect.forEach(
          [...demandCwds.keys()],
          (demandCwd) =>
            backgroundPolicy.shouldRunScopeWork({
              type: "vcs-status",
              cwd: demandCwd,
            }),
          { concurrency: "unbounded" },
        )).some(Boolean);
      if (!shouldRun) {
        return yield* nextPollIntervalFor(activeInterval);
      }

      const exit = yield* refreshRemoteStatus(cwd, {
        refreshUpstream: !Duration.isZero(configuredInterval),
        policyCwds: [...demandCwds.keys()],
        inputsAtLocalRead: inputsAtLocalReadRef,
      }).pipe(Effect.exit);
      const changes = activity.changes;
      if (Exit.isSuccess(exit)) {
        yield* Ref.set(needsInitialRefreshRef, false);
        yield* Ref.set(consecutiveFailuresRef, 0);
        yield* Ref.set(idleRef, {
          streak: changes === idle.activity ? Math.min(idle.streak + 1, 30) : 0,
          ticks: 0,
          activity: changes,
        });
        return yield* nextPollIntervalFor(activeInterval);
      }
      yield* Ref.set(idleRef, { streak: 0, ticks: 0, activity: changes });

      const interruptionReasons = exit.cause.reasons.filter(Cause.isInterruptReason);
      if (interruptionReasons.length > 0) {
        return yield* Effect.failCause(Cause.fromReasons<never>(interruptionReasons));
      }

      const consecutiveFailures = yield* Ref.updateAndGet(
        consecutiveFailuresRef,
        (count) => count + 1,
      );
      const nextDelay = remoteRefreshFailureDelay(consecutiveFailures, activeInterval);
      yield* Effect.logWarning("VCS remote status refresh failed", {
        cwdLength: cwd.length,
        ...remoteRefreshFailureDiagnostics(exit.cause),
        consecutiveFailures,
        nextDelayMs: Duration.toMillis(nextDelay),
      });
      return nextDelay;
    });

    if (!refreshImmediately) {
      const configuredInterval = yield* automaticFetchInterval;
      const activeInterval = Duration.isZero(configuredInterval)
        ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL
        : configuredInterval;
      yield* Effect.sleep(yield* nextPollIntervalFor(activeInterval));
    } else if (initialDelay !== undefined && !Duration.isZero(initialDelay)) {
      yield* Effect.sleep(initialDelay);
    }

    pollerActivity.set(cwd, activity);
    // Each idle poll runs about ten fast Git processes; let the local trace file sample them.
    return yield* Effect.updateService(
      refreshRemoteStatusIfEnabled,
      References.TracerSpanAnnotations,
      (annotations) => ({ ...annotations, ...routineSpan }),
    ).pipe(
      Effect.repeat(
        Schedule.identity<Duration.Duration>().pipe(
          Schedule.addDelay(({ output: delay }) => Effect.succeed(delay)),
        ),
      ),
      Effect.asVoid,
      Effect.ensuring(
        Effect.sync(() => {
          if (pollerActivity.get(cwd) === activity) pollerActivity.delete(cwd);
        }),
      ),
    );
  });

  const retainRemotePoller = Effect.fn("VcsStatusBroadcaster.retainRemotePoller")(function* (
    cwd: string,
    demandCwd: string,
    refreshImmediately: boolean,
    initialDelay?: Duration.Duration,
  ) {
    yield* SynchronizedRef.modifyEffect(pollersRef, (activePollers) => {
      const existing = activePollers.get(cwd);
      if (existing) {
        return Ref.update(existing.demandCwds, (demandCwds) => {
          const next = new Map(demandCwds);
          next.set(demandCwd, (next.get(demandCwd) ?? 0) + 1);
          return next;
        }).pipe(
          Effect.map(() => {
            const nextPollers = new Map(activePollers);
            nextPollers.set(cwd, {
              ...existing,
              subscriberCount: existing.subscriberCount + 1,
            });
            return [undefined, nextPollers] as const;
          }),
        );
      }

      return Ref.make<ReadonlyMap<string, number>>(new Map([[demandCwd, 1]])).pipe(
        Effect.flatMap((demandCwds) =>
          makeRemoteRefreshLoop(cwd, demandCwds, refreshImmediately, initialDelay).pipe(
            Effect.forkIn(broadcasterScope),
            Effect.map((fiber) => {
              const nextPollers = new Map(activePollers);
              nextPollers.set(cwd, {
                fiber,
                subscriberCount: 1,
                demandCwds,
              });
              return [undefined, nextPollers] as const;
            }),
          ),
        ),
      );
    });
  });

  const releaseRemotePoller = Effect.fn("VcsStatusBroadcaster.releaseRemotePoller")(function* (
    cwd: string,
    demandCwd: string,
  ) {
    const pollerToInterrupt = yield* SynchronizedRef.modifyEffect(pollersRef, (activePollers) => {
      const existing = activePollers.get(cwd);
      if (!existing) {
        return Effect.succeed([null, activePollers] as const);
      }

      if (existing.subscriberCount > 1) {
        return Ref.update(existing.demandCwds, (demandCwds) => {
          const nextDemandCwds = new Map(demandCwds);
          const count = nextDemandCwds.get(demandCwd) ?? 0;
          if (count <= 1) {
            nextDemandCwds.delete(demandCwd);
          } else {
            nextDemandCwds.set(demandCwd, count - 1);
          }
          return nextDemandCwds;
        }).pipe(
          Effect.as([
            null,
            new Map(activePollers).set(cwd, {
              ...existing,
              subscriberCount: existing.subscriberCount - 1,
            }),
          ] as const),
        );
      }

      return Effect.succeed([
        existing.fiber,
        new Map([...activePollers].filter(([activeCwd]) => activeCwd !== cwd)),
      ] as const);
    });

    if (pollerToInterrupt) {
      yield* Fiber.interrupt(pollerToInterrupt).pipe(Effect.ignore);
    }
  });

  // A request made during a refresh needs a read that starts after it, so overlapping requests
  // share one follow-up. Keyed by raw cwd because auto-pull policy depends on it.
  // Missing means idle; null means running with no follow-up queued.
  type SharedRefresh = Deferred.Deferred<VcsRefreshStatusResult, GitManagerServiceError>;
  const queuedRefreshesRef = yield* Ref.make(new Map<string, SharedRefresh | null>());

  const runQueuedRefreshes = Effect.fn("VcsStatusBroadcaster.runQueuedRefreshes")(function* (
    rawCwd: string,
    first: SharedRefresh,
  ) {
    let next: SharedRefresh | null = first;
    while (next !== null) {
      yield* Deferred.into(refreshStatus(rawCwd), next);
      next = yield* Ref.modify(queuedRefreshesRef, (queued) => {
        const followUp = queued.get(rawCwd) ?? null;
        const nextQueued = new Map(queued);
        if (followUp === null) {
          nextQueued.delete(rawCwd);
        } else {
          nextQueued.set(rawCwd, null);
        }
        return [followUp, nextQueued] as const;
      });
    }
  });

  const shareQueuedRefreshStatus: VcsStatusBroadcaster["Service"]["refreshStatus"] = Effect.fn(
    "VcsStatusBroadcaster.shareQueuedRefreshStatus",
  )(function* (rawCwd, options) {
    if (options?.localOnly) return yield* refreshStatus(rawCwd, options);
    const requested = yield* Deferred.make<VcsRefreshStatusResult, GitManagerServiceError>();
    // Registering and forking together keeps an interrupt from leaving an entry with no worker.
    const shared = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const followUp = yield* Ref.modify(
          queuedRefreshesRef,
          (queued): readonly [SharedRefresh | undefined, Map<string, SharedRefresh | null>] => {
            if (!queued.has(rawCwd)) return [undefined, new Map(queued).set(rawCwd, null)];
            const followUp = queued.get(rawCwd) ?? requested;
            return [followUp, new Map(queued).set(rawCwd, followUp)];
          },
        );
        if (followUp !== undefined) return followUp;
        // The broadcaster scope owns the work, so one caller's interrupt does not cancel it for the rest.
        yield* runQueuedRefreshes(rawCwd, requested).pipe(Effect.forkIn(broadcasterScope));
        return requested;
      }),
    );
    return yield* Deferred.await(shared);
  });

  const readHeadBranch = Effect.fn("VcsStatusBroadcaster.readHeadBranch")(function* (cwd: string) {
    const observation = ++branchObservation;
    const refName = yield* workflow.currentBranch(cwd);
    // A null branch is a detached HEAD or a checkout that is gone, such as a removed worktree.
    const isRepo = refName !== null || (yield* workflow.repositoryRoot(cwd)) !== null;
    return { observation, refName, isRepo };
  });

  // Keep cache invalidation serialized with detailed reads and refreshes.
  const refreshBranchStatusCore = Effect.fn("VcsStatusBroadcaster.refreshBranchStatusCore")(
    (cwd: string) =>
      localRefreshLocks.withLock(
        cwd,
        Effect.gen(function* () {
          if (detailedSubscribers.has(cwd)) {
            const local = yield* getOrLoadLocalStatusUnlocked(cwd);
            return (
              branches.get(cwd) ?? { refName: local.refName, isRepo: local.isRepo, revision: 0 }
            );
          }
          const freshClaim = StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd);
          if (freshClaim !== null) {
            const observation = ++branchObservation;
            yield* publishBranch(cwd, { refName: freshClaim.refName, isRepo: true }, observation);
            return branches.get(cwd) ?? { refName: freshClaim.refName, isRepo: true, revision: 0 };
          }
          const { observation, refName, isRepo } = yield* readHeadBranch(cwd);
          // HEAD cannot certify working-tree totals, even when it has not moved.
          localRefreshResults.delete(cwd);
          yield* workflow.invalidateLocalStatus(cwd);
          yield* Ref.update(cacheRef, (cache) => {
            const previous = cache.get(cwd);
            return previous ? new Map(cache).set(cwd, { ...previous, local: null }) : cache;
          });
          if (detailedSubscribers.has(cwd)) {
            const local = yield* loadLocalStatus(cwd, { publish: true });
            return (
              branches.get(cwd) ?? { refName: local.refName, isRepo: local.isRepo, revision: 0 }
            );
          }
          yield* publishBranch(cwd, { refName, isRepo }, observation);
          return branches.get(cwd) ?? { refName, isRepo, revision: 0 };
        }),
      ),
  );

  // A checkout outside T3 Code, such as `git switch` in the terminal, calls no refresh RPC.
  // Rereading remote too, without a fetch, sends the new branch with its own PR and counts.
  const publishCheckedOutRef = Effect.fn("VcsStatusBroadcaster.publishCheckedOutRef")(function* (
    cwd: string,
  ) {
    if (!detailedSubscribers.has(cwd)) return yield* refreshBranchStatusCore(cwd);
    const { observation, refName, isRepo } = yield* readHeadBranch(cwd);
    yield* publishBranch(cwd, { refName, isRepo }, observation);
  });

  const reconcileCheckedOutRef = Effect.fn("VcsStatusBroadcaster.reconcileCheckedOutRef")(
    function* (cwd: string) {
      if (!detailedSubscribers.has(cwd)) return;
      if ((yield* getCachedStatus(cwd))?.remote) {
        yield* refreshRemoteStatus(cwd, { refreshUpstream: false });
      } else {
        yield* refreshLocalStatusCore(cwd);
      }
    },
  );

  const retryCheckedOutRef = <E>(cwd: string, refresh: Effect.Effect<unknown, E>) =>
    refresh.pipe(
      Effect.retry(CHECKOUT_REFRESH_RETRY),
      Effect.catchCause((cause) =>
        Effect.logWarning("VCS checked-out ref refresh failed", {
          cwdLength: cwd.length,
          ...remoteRefreshFailureDiagnostics(cause),
        }),
      ),
    );

  // `git init` in the terminal calls no RPC, so a plain folder waits for its `.git` to appear.
  // Git recognizes the repository only once its HEAD and refs (or reftable/) are written, and a
  // gitfile's target can lag the gitfile, so each `.git` event retries until Git sees it.
  // Untraced like `watchHead`: a folder that never gets a repository waits for its whole subscription.
  const awaitInitializedHead = Effect.fnUntraced(function* (
    cwd: string,
    ready: Deferred.Deferred<void>,
  ) {
    return yield* fs.watch(cwd, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) }).pipe(
      // On Windows a watch outlives its deleted directory and reports it ~150k times a second.
      Stream.takeUntilEffect((event) =>
        event._tag === "Remove"
          ? fs.exists(cwd).pipe(Effect.map((exists) => !exists))
          : Effect.succeed(false),
      ),
      Stream.filter((event) => path.basename(event.path) === ".git" && event._tag !== "Remove"),
      Stream.map(() => GIT_INIT_PROBE_RETRY),
      // A repository created before the watch registered sent it no event, and may still be partial.
      (events) =>
        Stream.merge(
          Stream.fromEffect(
            Deferred.await(ready).pipe(
              Effect.andThen(fs.exists(path.join(cwd, ".git"))),
              Effect.orElseSucceed(() => false),
              Effect.map((exists) => (exists ? GIT_INIT_PROBE_RETRY : 0)),
            ),
          ),
          events,
        ),
      Stream.mapEffect((times) =>
        workflow.headPath(cwd).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(GIT_INIT_PROBE_INTERVAL),
            times,
            until: (headPath) => headPath !== null,
          }),
        ),
      ),
      Stream.filter((headPath) => headPath !== null),
      Stream.runHead,
      Effect.map(Option.getOrNull),
      // A folder that is gone, such as a removed worktree, has nothing to watch.
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
  });

  // Runs for the subscription lifetime, so tracing would leave a span open indefinitely.
  // `ready` releases subscribers; `watching` means HEAD itself is watched, so branches can be trusted.
  const watchHead = Effect.fnUntraced(function* (
    cwd: string,
    ready: Deferred.Deferred<void>,
    watching: Deferred.Deferred<void>,
  ) {
    const freshClaimHeadPath = StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd)?.headPath;
    const existingHead = freshClaimHeadPath ?? (yield* workflow.headPath(cwd));
    const headPath = existingHead ?? (yield* awaitInitializedHead(cwd, ready));
    if (headPath === null) return;
    const headDirectory = path.dirname(headPath);
    const isDir = (dir: string) =>
      fs.stat(dir).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      );
    const reftableDirs: Array<string> = [];
    const headReftable = path.resolve(headDirectory, "reftable");
    if (yield* isDir(headReftable)) {
      reftableDirs.push(headReftable);
      const common = yield* fs.readFileString(path.join(headDirectory, "commondir")).pipe(
        Effect.map((v) => (v.trim() ? path.resolve(headDirectory, v.trim(), "reftable") : null)),
        Effect.orElseSucceed(() => null),
      );
      if (common && common !== headReftable && (yield* isDir(common))) reftableDirs.push(common);
    }
    const readyDirs = new Set<string>();
    const markReady = (dir: string) => {
      readyDirs.add(dir);
      if (readyDirs.size < 1 + reftableDirs.length) return;
      Deferred.doneUnsafe(watching, Exit.void);
      Deferred.doneUnsafe(ready, Exit.void);
    };
    const watchReftable = (dir: string) =>
      fs.watch(dir, { onReady: () => markReady(dir) }).pipe(
        Stream.takeUntilEffect((e) =>
          e._tag === "Remove"
            ? fs.exists(dir).pipe(Effect.map((ok) => !ok))
            : Effect.succeed(false),
        ),
        Stream.filter((e) => path.basename(e.path) === "tables.list" && e._tag !== "Remove"),
        Stream.catchIf(
          (e) => e.reason._tag === "NotFound",
          () => Stream.empty,
        ),
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Stream.failCause(cause)
            : Stream.drain(
                Stream.fromEffect(
                  Effect.logWarning("VCS reftable watch failed", {
                    cwdLength: cwd.length,
                    ...remoteRefreshFailureDiagnostics(cause),
                  }),
                ),
              ),
        ),
        Stream.ensuring(Effect.sync(() => markReady(dir))),
      );
    // Git replaces HEAD by renaming HEAD.lock, which a watch on the file itself would lose.
    yield* fs
      .watch(headDirectory, {
        onReady: () => markReady(headDirectory),
      })
      .pipe(
        // On Windows a watch outlives its deleted directory and reports it ~150k times a second.
        Stream.takeUntilEffect((event) =>
          event._tag === "Remove"
            ? fs.exists(headDirectory).pipe(Effect.map((exists) => !exists))
            : Effect.succeed(false),
        ),
        // Commits rewrite index; soft resets and other ref moves through HEAD unlink HEAD.lock
        // after updating the branch ref (filtering to Remove avoids firing while the lock is held).
        Stream.filter((event) => {
          const name = path.basename(event.path);
          return (
            name === "HEAD" || name === "index" || (name === "HEAD.lock" && event._tag === "Remove")
          );
        }),
        // Reftable repos keep a static HEAD placeholder and replace tables.list (and commondir's in worktrees).
        (headEvents) =>
          reftableDirs.reduce(
            (merged, dir) => Stream.merge(merged, watchReftable(dir), { haltStrategy: "left" }),
            headEvents,
          ),
        // A new repository may have moved HEAD before its watch was ready, so it reads once then.
        (headEvents) =>
          existingHead === null
            ? Stream.merge(headEvents, Stream.fromEffect(Deferred.await(watching)))
            : headEvents,
        // On arrival: the cache keeps the old branch until reads below land, and they can retry.
        Stream.tap(() =>
          Effect.sync(() => {
            invalidateFreshClaim(cwd);
            branchConfirmedUnder.delete(cwd);
            headGenerations.set(cwd, (headGenerations.get(cwd) ?? 0) + 1);
          }),
        ),
        // A rebase moves HEAD many times; refresh once for whatever arrived during a refresh.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.mapEffect(() => retryCheckedOutRef(cwd, publishCheckedOutRef(cwd))),
        // Detailed status waits behind its own reads; the branch keeps up on the stage above.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.runForEach(() => retryCheckedOutRef(cwd, reconcileCheckedOutRef(cwd))),
      );
  });

  const retainHeadWatcher = Effect.fn("VcsStatusBroadcaster.retainHeadWatcher")(function* (
    cwd: string,
  ) {
    const ready = yield* SynchronizedRef.modifyEffect(headWatchersRef, (activeWatchers) => {
      const existing = activeWatchers.get(cwd);
      if (existing && existing.fiber.pollUnsafe() === undefined) {
        const nextWatchers = new Map(activeWatchers).set(cwd, {
          ...existing,
          subscriberCount: existing.subscriberCount + 1,
        });
        return Effect.succeed([existing.ready, nextWatchers] as const);
      }
      // A watch that ended, say before the repository existed, restarts for everyone holding it.
      return Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const watching = yield* Deferred.make<void>();
        const fiber = yield* watchHead(cwd, ready, watching).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("VCS HEAD watch failed", {
              cwdLength: cwd.length,
              ...remoteRefreshFailureDiagnostics(cause),
            }),
          ),
          // Subscribers wait for the watch, so one that cannot start must not hold them.
          Effect.ensuring(Deferred.succeed(ready, undefined)),
          Effect.forkIn(broadcasterScope),
        );
        const nextWatchers = new Map(activeWatchers).set(cwd, {
          fiber,
          ready,
          watching,
          subscriberCount: (existing?.subscriberCount ?? 0) + 1,
        });
        watchedHeadCwds.add(cwd);
        return [ready, nextWatchers] as const;
      });
    });
    yield* Deferred.await(ready);
  });

  const releaseHeadWatcher = Effect.fn("VcsStatusBroadcaster.releaseHeadWatcher")(function* (
    cwd: string,
  ) {
    const watcherToInterrupt = yield* SynchronizedRef.modify(headWatchersRef, (activeWatchers) => {
      const existing = activeWatchers.get(cwd);
      if (!existing) return [null, activeWatchers] as const;
      const nextWatchers = new Map(activeWatchers);
      if (existing.subscriberCount > 1) {
        nextWatchers.set(cwd, { ...existing, subscriberCount: existing.subscriberCount - 1 });
        return [null, nextWatchers] as const;
      }
      nextWatchers.delete(cwd);
      watchedHeadCwds.delete(cwd);
      // In this step, so a watch that registers next for cwd cannot lose its generation.
      if (branchConfirmedUnder.get(cwd) === existing.fiber) branchConfirmedUnder.delete(cwd);
      headGenerations.delete(cwd);
      if (branches.has(cwd)) {
        branchTouchedAt.set(cwd, wallClockNow());
        evictExcessBranches();
        scheduleIdleCacheEviction();
      }
      return [existing.fiber, nextWatchers] as const;
    });
    if (watcherToInterrupt) {
      yield* Fiber.interrupt(watcherToInterrupt).pipe(Effect.ignore);
    }
  });

  const scheduleFreshClaimLocalReconcile = Effect.fnUntraced(function* (
    cwd: string,
    freshClaim: StandbyWorktreePool.FreshClaimedWorktreeMetadata,
  ) {
    if (freshClaimReconcileFibers.has(cwd)) return;
    let fiber: Fiber.Fiber<void, never> | undefined;
    fiber = yield* Effect.sleep(FRESH_CLAIM_LOCAL_RECONCILE_DELAY).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          if (
            !detailedSubscribers.has(cwd) ||
            StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd) !== freshClaim
          ) {
            return;
          }
          invalidateFreshClaim(cwd);
          yield* refreshLocalStatusCore(cwd);
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Deferred fresh-worktree VCS status reconciliation failed", {
              cwdLength: cwd.length,
              ...remoteRefreshFailureDiagnostics(cause),
            }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (fiber !== undefined && freshClaimReconcileFibers.get(cwd) === fiber) {
            freshClaimReconcileFibers.delete(cwd);
          }
        }),
      ),
      Effect.forkIn(broadcasterScope),
    );
    freshClaimReconcileFibers.set(cwd, fiber);
  });

  const streamStatus: VcsStatusBroadcaster["Service"]["streamStatus"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const cwd = yield* withFileSystem(normalizeCwd(input.cwd));
        const firstSubscriber = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const previous = detailedSubscribers.get(cwd) ?? 0;
            detailedSubscribers.set(cwd, previous + 1);
            return previous === 0;
          }),
          () =>
            Effect.suspend(() => {
              let reconcileToInterrupt: Fiber.Fiber<void, never> | undefined;
              const remaining = (detailedSubscribers.get(cwd) ?? 1) - 1;
              if (remaining === 0) {
                detailedSubscribers.delete(cwd);
                reconcileToInterrupt = freshClaimReconcileFibers.get(cwd);
                if (reconcileToInterrupt !== undefined) {
                  freshClaimReconcileFibers.delete(cwd);
                }
                const now = wallClockNow();
                if (cacheTouchedAt.has(cwd)) cacheTouchedAt.set(cwd, now);
                if (branches.has(cwd)) branchTouchedAt.set(cwd, now);
                evictExcessBranches();
                scheduleIdleCacheEviction();
              } else {
                detailedSubscribers.set(cwd, remaining);
              }
              return (
                reconcileToInterrupt !== undefined
                  ? Fiber.interrupt(reconcileToInterrupt).pipe(Effect.ignore)
                  : Effect.void
              ).pipe(Effect.andThen(trimCachedStatuses));
            }),
        );
        if (input.includeRemote !== false) yield* acquireBranchChangesDemand(cwd);
        const subscription = yield* PubSub.subscribe(changesPubSub);
        // Watch before reading so a checkout in between still publishes.
        yield* Effect.acquireRelease(retainHeadWatcher(cwd), () => releaseHeadWatcher(cwd));
        // Nothing reconciled index or worktree edits while no subscriber was open, so totals
        // cached here or in GitManager may predate them.
        const freshClaim = firstSubscriber
          ? StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd)
          : null;
        let loadedLocal: VcsStatusLocalResult;
        if (freshClaim !== null) {
          const seeded = yield* seedFreshClaimLocalStatus(cwd, freshClaim);
          loadedLocal = seeded.local;
        } else {
          loadedLocal = yield* getOrLoadLocalStatus(cwd, { reload: firstSubscriber });
        }
        const activeFreshClaim = StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd);
        if (activeFreshClaim !== null) {
          // Ensure background reconciliation is scheduled even if streamBranchStatus or a
          // concurrent subscriber seeded cacheRef before this subscriber ran.
          yield* scheduleFreshClaimLocalReconcile(cwd, activeFreshClaim);
          const remainingMs = Math.ceil(
            FRESH_CLAIM_STATUS_SETTLE_MS - (performance.now() - activeFreshClaim.claimedAtMs),
          );
          if (
            remainingMs > 0 &&
            StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd) === activeFreshClaim
          ) {
            let wake = freshClaimSettleWakes.get(cwd);
            if (wake === undefined) {
              wake = yield* Deferred.make<void>();
              freshClaimSettleWakes.set(cwd, wake);
            }
            yield* Effect.raceFirst(
              Effect.sleep(Duration.millis(remainingMs)),
              Deferred.await(wake),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (freshClaimSettleWakes.get(cwd) === wake) {
                    freshClaimSettleWakes.delete(cwd);
                  }
                }),
              ),
            );
          }
        }
        // Read the snapshot and the last published revision together: every earlier change is
        // already in this cache, so replaying it could only roll the snapshot back.
        const [snapshotRevision, cachedStatus] = yield* Ref.modify(cacheRef, (cache) => {
          const cached = cache.get(cwd) ?? null;
          return [
            [statusRevision, cached] as const,
            cached ? retainCachedStatus(cache, cwd, cached) : cache,
          ] as const;
        });
        const initialLocal = cachedStatus?.local?.value ?? loadedLocal;
        const initialRemote = cachedStatus?.remote?.value ?? null;
        if (input.includeRemote !== false) {
          const remoteInitialDelay =
            StandbyWorktreePool.getFreshClaimedWorktreeMetadata(cwd) !== null
              ? FRESH_CLAIM_REMOTE_POLL_DELAY
              : undefined;
          yield* Effect.acquireRelease(
            retainRemotePoller(
              cwd,
              input.cwd,
              cachedStatus?.remote === null || cachedStatus?.remote === undefined,
              remoteInitialDelay,
            ),
            () => releaseRemotePoller(cwd, input.cwd).pipe(Effect.ignore, Effect.asVoid),
          );
        }

        const omitWorkingTreeFiles = input.omitWorkingTreeFiles === true;
        const initial = { local: initialLocal, remote: initialRemote };
        return withBoundedBacklog(
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => change.cwd === cwd && change.revision > snapshotRevision),
          ),
          {
            first: [{ _tag: "snapshot", ...initial } satisfies VcsStatusStreamEvent],
            sinceRevision: snapshotRevision,
            initial,
            apply: (latest, { event }) =>
              event._tag === "localUpdated"
                ? { ...latest, local: event.local }
                : event._tag === "remoteUpdated"
                  ? { ...latest, remote: event.remote }
                  : latest,
            toEvent: ({ event }) => event,
            // Cleared first, as a checkout publishes, so no state pairs one branch's local status
            // with another branch's remote.
            catchUp: ({ local, remote }): ReadonlyArray<VcsStatusStreamEvent> => [
              { _tag: "remoteUpdated", remote: null },
              { _tag: "localUpdated", local },
              ...(remote ? [{ _tag: "remoteUpdated" as const, remote }] : []),
            ],
          },
        ).pipe(Stream.map((event) => projectStatusEventForSubscriber(event, omitWorkingTreeFiles)));
      }),
    );

  const refreshBranchStatus: VcsStatusBroadcaster["Service"]["refreshBranchStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshBranchStatus",
  )(function* (input) {
    const cwd = yield* withFileSystem(normalizeCwd(input.cwd));
    invalidateFreshClaim(cwd);
    if (!detailedSubscribers.has(cwd)) {
      const { refName, isRepo } = yield* refreshBranchStatusCore(cwd);
      return { refName, isRepo };
    }
    const { observation, refName, isRepo } = yield* readHeadBranch(cwd);
    yield* publishBranch(cwd, { refName, isRepo }, observation);
    yield* refreshBranchStatusCore(cwd).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("VCS branch refresh failed", {
          cwdLength: cwd.length,
          ...remoteRefreshFailureDiagnostics(cause),
        }),
      ),
      Effect.forkIn(broadcasterScope),
    );
    return { refName, isRepo };
  });

  const streamBranchStatus: VcsStatusBroadcaster["Service"]["streamBranchStatus"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const cwd = yield* withFileSystem(normalizeCwd(input.cwd));
        const subscription = yield* PubSub.subscribe(branchChangesPubSub);
        yield* Effect.acquireRelease(retainHeadWatcher(cwd), () => releaseHeadWatcher(cwd));
        const branch = yield* refreshBranchStatusCore(cwd);
        const initial = { refName: branch.refName, isRepo: branch.isRepo };
        return withBoundedBacklog(
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((event) => event.cwd === cwd && event.revision > branch.revision),
          ),
          {
            first: [initial],
            sinceRevision: branch.revision,
            initial,
            apply: (_, { refName, isRepo }) => ({ refName, isRepo }),
            toEvent: ({ refName, isRepo }) => ({ refName, isRepo }),
            catchUp: (latest) => [latest],
          },
        ).pipe(
          Stream.changesWith(
            (left, right) => left.refName === right.refName && left.isRepo === right.isRepo,
          ),
        );
      }),
    );

  return VcsStatusBroadcaster.of({
    streamBranchStatus,
    refreshBranchStatus,
    streamBranchChanges: Stream.fromPubSub(branchChangesPubSub).pipe(
      Stream.map(({ cwd, refName }) => ({ cwd, refName })),
    ),
    getStatus,
    refreshLocalStatus,
    refreshAfterCheckout,
    refreshStatus: shareQueuedRefreshStatus,
    refreshPullRequestStatus,
    streamStatus,
  });
});

export const layer = Layer.effect(VcsStatusBroadcaster, make);
