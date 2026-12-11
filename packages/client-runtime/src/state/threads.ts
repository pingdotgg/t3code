import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  isOrchestrationV2WorkActive,
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId as EnvironmentIdType,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ThreadTextDelta,
  type OrchestrationV2TurnItem,
  type ThreadId as ThreadIdType,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";

import { observeServerTime } from "../clock.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { connectionProjectionPhase } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  isAuthorizationFailure,
  request,
  subscribeDynamicWithInput,
  subscriptionRetryDelay,
} from "../rpc/client.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
  restoreCachedProjectionVisibility,
} from "./orchestrationV2Projection.ts";
import { DEFAULT_THREAD_RETENTION, type ThreadRetention } from "./threadRetention.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";
import {
  applyHistoryPageMeta,
  applyHistoryRangeMeta,
  clearActiveHistoryLoading,
  deferredWorkRequiresDeferredTurnPage,
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  EMPTY_THREAD_HISTORY_META,
  holdsHistoryCursor,
  mergeOlderHistoryIntoProjection,
  mergeOlderMessagesIntoProjection,
  mergeOlderSubagentsIntoProjection,
  mergeRestoredHistoryMessagesIntoProjection,
  nextEarlierHistoryContinuationBudget,
  oldestHistorySeam,
  type ThreadHistoryMeta,
} from "./threadHistoryMerge.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { makeThreadRequestsResolvedAnnouncer } from "./threadRequests.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  type EnvironmentThreadStatus,
} from "./threadState.ts";

const THREAD_SUBSCRIPTION_RETRY_DELAY = "250 millis";
const MAX_TEXT_DELTA_RESYNCS = 2;

function statusWithoutLiveData(
  data: Option.Option<OrchestrationV2ThreadProjection>,
): EnvironmentThreadStatus {
  return Option.isSome(data) ? "cached" : "empty";
}

const THREAD_SYNC_ERROR = msg("Could not synchronize the thread.");
const HISTORY_LOAD_ERROR = msg("Could not load earlier activity.");
const WORK_HISTORY_CHANGED_ERROR = msg("Work history changed. Retry loading it.");
const THREAD_ERRORS: ReadonlySet<string> = new Set([
  THREAD_SYNC_ERROR,
  HISTORY_LOAD_ERROR,
  WORK_HISTORY_CHANGED_ERROR,
]);

/**
 * A thread or history error in the active language. Errors this module wrote translate;
 * messages from the server or another error stay as they are.
 * @public
 */
export function threadErrorText(error: string, resolve: M = mFallback): string {
  return THREAD_ERRORS.has(error) ? resolve(error) : error;
}

function formatThreadError(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : THREAD_SYNC_ERROR;
}

function formatHistoryError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return HISTORY_LOAD_ERROR;
}

function historyMetaFromSnapshot(snapshot: OrchestrationV2ThreadDetailSnapshot): ThreadHistoryMeta {
  const historyCursor = snapshot.historyCursor ?? null;
  const hasMoreHistory = snapshot.hasMoreHistory ?? false;
  const topSeam =
    historyCursor === null ? undefined : oldestHistorySeam(snapshot.projection.visibleTurnItems);
  return {
    historyCursor,
    ...(topSeam === undefined ? {} : { topSeam }),
    hasMoreHistory,
    loading: false,
    error: null,
    expanded: false,
    latestLocalTurnOrdinal: snapshot.latestLocalTurnOrdinal ?? null,
  };
}

function snapshotToPersist(
  snapshotSequence: number,
  projection: OrchestrationV2ThreadProjection,
  history: ThreadHistoryMeta,
  acceptsBoundedSnapshots: boolean,
): OrchestrationV2ThreadDetailSnapshot {
  // A complete bounded snapshot still proves paging support. Retain that evidence
  // so a thread that grows while closed can resume with a bounded fallback.
  if (acceptsBoundedSnapshots || history.hasMoreHistory || history.historyCursor !== null) {
    return {
      snapshotSequence,
      projection,
      historyCursor: history.historyCursor,
      hasMoreHistory: history.hasMoreHistory,
      latestLocalTurnOrdinal: history.latestLocalTurnOrdinal,
    };
  }
  return { snapshotSequence, projection };
}

// Above server THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT (502), so bounded server snapshots keep
// their real historyCursor while huge in-memory threads trim down before IndexedDB encoding.
const MAX_PERSISTED_VISIBLE_TURN_ITEMS = 520;
const TRIMMED_PERSISTED_VISIBLE_TURN_ITEMS = 120;

function trimSnapshotForCache(
  snapshot: OrchestrationV2ThreadDetailSnapshot,
): OrchestrationV2ThreadDetailSnapshot {
  const { projection } = snapshot;
  if (projection.visibleTurnItems.length <= MAX_PERSISTED_VISIBLE_TURN_ITEMS) {
    return snapshot;
  }
  const threadId = projection.thread.id;
  const visibleTurnItems = projection.visibleTurnItems
    .slice(-TRIMMED_PERSISTED_VISIBLE_TURN_ITEMS)
    .map((row, position) => (row.position === position ? row : { ...row, position }));

  const pendingRequestIds = new Set<string>();
  for (const request of projection.runtimeRequests) {
    if (request.status === "pending") pendingRequestIds.add(request.id);
  }
  const activeRunIds = new Set<string>();
  const failedRunIds = new Set<string>();
  let latestFailedRun: OrchestrationV2ThreadProjection["runs"][number] | null = null;
  for (const run of projection.runs) {
    if (
      run.status === "preparing" ||
      run.status === "queued" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting"
    ) {
      activeRunIds.add(run.id);
    } else if (run.status === "failed") {
      failedRunIds.add(run.id);
      if (latestFailedRun === null || run.ordinal > latestFailedRun.ordinal) {
        latestFailedRun = run;
      }
    }
  }
  const pendingBackgroundIds = new Set(
    pendingBackgroundTurnItems({
      turnItems: projection.turnItems,
      runs: projection.runs,
    }).map((item) => item.id),
  );

  // Place local visible rows first in `turnItems` so compact cache encoding can still omit them.
  const keptTurnItems: Array<OrchestrationV2TurnItem> = [];
  const keptTurnItemIds = new Set<string>();
  let latestLocalTurnOrdinal = snapshot.latestLocalTurnOrdinal ?? null;
  for (const row of visibleTurnItems) {
    if (row.visibility === "local" || row.sourceThreadId === threadId) {
      if (!keptTurnItemIds.has(row.item.id)) {
        keptTurnItemIds.add(row.item.id);
        keptTurnItems.push(row.item);
      }
      if (latestLocalTurnOrdinal === null || row.item.ordinal > latestLocalTurnOrdinal) {
        latestLocalTurnOrdinal = row.item.ordinal;
      }
    }
  }
  for (const item of projection.turnItems) {
    if (item.threadId !== threadId) continue;
    if (latestLocalTurnOrdinal === null || item.ordinal > latestLocalTurnOrdinal) {
      latestLocalTurnOrdinal = item.ordinal;
    }
    if (keptTurnItemIds.has(item.id)) continue;
    const keepPendingCard =
      (item.type === "user_input_request" || item.type === "approval_request") &&
      pendingRequestIds.has(item.requestId);
    const keepInterrupt =
      item.type === "run_interrupt_request" && item.runId !== null && activeRunIds.has(item.runId);
    const keepProviderFailure =
      item.type === "error" &&
      item.status === "failed" &&
      (item.failure.class === "usage_limit" ||
        (item.runId !== null && failedRunIds.has(item.runId)));
    const keepUsageLimitNotice =
      latestFailedRun !== null &&
      item.runId === latestFailedRun.id &&
      item.type === "system_notice" &&
      item.nodeId === latestFailedRun.rootNodeId &&
      item.parentItemId === null &&
      item.nativeItemRef?.driver === "claudeAgent" &&
      item.nativeItemRef.nativeId?.startsWith("usage-limit:") === true;
    const keepPendingBackground = pendingBackgroundIds.has(item.id);
    if (
      keepPendingCard ||
      keepInterrupt ||
      keepProviderFailure ||
      keepUsageLimitNotice ||
      keepPendingBackground
    ) {
      keptTurnItemIds.add(item.id);
      keptTurnItems.push(item);
    }
  }

  const keptRunIds = new Set<string>(activeRunIds);
  const keptMessageIds = new Set<string>();
  const keptNodeIds = new Set<string>();
  const keptProviderTurnIds = new Set<string>();
  for (const item of keptTurnItems) {
    if (item.runId !== null) keptRunIds.add(item.runId);
    if (item.nodeId !== null) keptNodeIds.add(item.nodeId);
    if (item.providerTurnId !== null) keptProviderTurnIds.add(item.providerTurnId);
    if ("messageId" in item && typeof item.messageId === "string") {
      keptMessageIds.add(item.messageId);
    }
  }
  for (const run of projection.runs) {
    if (keptRunIds.has(run.id)) {
      keptMessageIds.add(run.userMessageId);
      if (run.rootNodeId !== null) keptNodeIds.add(run.rootNodeId);
    }
  }
  const minTailMessages = Math.max(
    0,
    projection.messages.length - TRIMMED_PERSISTED_VISIBLE_TURN_ITEMS,
  );
  const messages = projection.messages.filter(
    (message, index) =>
      index >= minTailMessages ||
      keptMessageIds.has(message.id) ||
      (message.runId !== null && keptRunIds.has(message.runId)),
  );
  const minTailNodes = Math.max(0, projection.nodes.length - TRIMMED_PERSISTED_VISIBLE_TURN_ITEMS);
  const nodes = projection.nodes.filter(
    (node, index) =>
      index >= minTailNodes ||
      keptNodeIds.has(node.id) ||
      (node.runId !== null && keptRunIds.has(node.runId)),
  );
  const minTailProviderTurns = Math.max(
    0,
    projection.providerTurns.length - TRIMMED_PERSISTED_VISIBLE_TURN_ITEMS,
  );
  const providerTurns = projection.providerTurns.filter(
    (turn, index) => index >= minTailProviderTurns || keptProviderTurnIds.has(turn.id),
  );

  // Older rows exist but only live resync supplies their cursor, and `snapshotSequence: 0`
  // makes reopening request an authoritative snapshot instead of replaying.
  return {
    snapshotSequence: 0,
    projection: {
      ...projection,
      messages,
      nodes,
      providerTurns,
      turnItems: keptTurnItems,
      visibleTurnItems,
    },
    historyCursor: null,
    hasMoreHistory: true,
    latestLocalTurnOrdinal,
  };
}

function hasActiveStreamingRun(thread: OrchestrationV2ThreadProjection): boolean {
  return thread.runs.some(
    (run) =>
      run.status === "preparing" ||
      run.status === "queued" ||
      run.status === "starting" ||
      run.status === "running",
  );
}

function shouldPersistThread(
  thread: OrchestrationV2ThreadProjection,
  history: ThreadHistoryMeta,
): boolean {
  // After the user loads older pages the in-memory timeline can grow large.
  // Keep those expanded projections out of the monolithic cache.
  if (history.expanded) {
    return false;
  }
  return !thread.runs.some(
    (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
  );
}

// Only still-active local copies take the server's item: events applied meanwhile win,
// and inherited rows belong to another thread.
function settleTurnItems(
  threadId: ThreadIdType,
  projection: OrchestrationV2ThreadProjection,
  settled: ReadonlyMap<string, OrchestrationV2TurnItem>,
): OrchestrationV2ThreadProjection {
  let changed = false;
  const settle = (item: OrchestrationV2TurnItem, id: string) => {
    const server = settled.get(id);
    if (server === undefined || !isOrchestrationV2WorkActive(item.status)) return item;
    changed = true;
    return server;
  };
  const turnItems = projection.turnItems.map((item) => settle(item, item.id));
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    if (row.sourceThreadId !== threadId) return row;
    const item = settle(row.item, row.sourceItemId);
    return item === row.item ? row : { ...row, item };
  });
  return changed ? { ...projection, turnItems, visibleTurnItems } : projection;
}

interface ThreadResumeSnapshot {
  readonly state: EnvironmentThreadState;
  readonly sequence: number;
  readonly persisted: boolean;
  readonly acceptsBoundedSnapshots?: boolean;
  cachedState?: EnvironmentThreadState;
}

interface ThreadResumeCache {
  snapshot: ThreadResumeSnapshot | undefined;
  owner: object | undefined;
  evicted?: boolean;
}

function cachedThreadState(value: EnvironmentThreadState): EnvironmentThreadState {
  return {
    ...value,
    data: Option.map(value.data, restoreCachedProjectionVisibility),
    status:
      value.status === "deleted" || (value.status === "live" && Option.isSome(value.data))
        ? value.status
        : statusWithoutLiveData(value.data),
    error: Option.none(),
    history: { ...value.history, loading: false, error: null },
  };
}

function usableRetainedCachedState(
  cache: ThreadResumeCache | undefined,
): EnvironmentThreadState | undefined {
  if (cache === undefined || cache.evicted === true) return undefined;
  const candidate = cache.snapshot;
  if (candidate === undefined) return undefined;
  if (
    Option.isSome(candidate.state.data) &&
    hasMissingPendingQuestionCard(candidate.state.data.value)
  ) {
    return undefined;
  }
  return (candidate.cachedState ??= cachedThreadState(candidate.state));
}

function hasMissingPendingQuestionCard(projection: OrchestrationV2ThreadProjection): boolean {
  const pending = new Set(
    projection.runtimeRequests
      .filter((request) => request.kind === "user_input" && request.status === "pending")
      .map((request) => request.id),
  );
  if (pending.size === 0) return false;
  for (const item of projection.turnItems) {
    if (item.type === "user_input_request") pending.delete(item.requestId);
    if (pending.size === 0) return false;
  }
  return true;
}

function isVisitOnlyThreadEvent(
  event: Extract<OrchestrationV2ThreadStreamItem, { kind: "event" }>["event"],
): boolean {
  return event.type === "thread.visit-recorded" || event.type === "thread.visited";
}

interface PendingPersistenceItem {
  readonly snapshot: OrchestrationV2ThreadDetailSnapshot;
  readonly version: number;
  readonly isRepair?: boolean;
}

export const makeEnvironmentThreadState = Effect.fn("EnvironmentThreadState.make")(function* (
  threadId: ThreadIdType,
  resumeCache?: ThreadResumeCache,
  precomputedInitialState?: EnvironmentThreadState,
  skipPersistWhileRunActive = false,
  trimPersistedSnapshots = false,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const snapshotLoader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
  const historyController = yield* Effect.serviceOption(
    ThreadHistoryController.ThreadHistoryController,
  );
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const dpopSigner = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
  const environmentId = supervisor.target.environmentId;
  const inRegistry = Option.match(registry, {
    onNone: () => Effect.succeed(true),
    onSome: (service) =>
      SubscriptionRef.get(service.entries).pipe(Effect.map((map) => map.has(environmentId))),
  });
  // Only a removal counts: an environment the registry never listed still saves its cache.
  const isEnvironmentRegistered = (yield* inRegistry) ? inRegistry : Effect.succeed(true);
  const candidate = resumeCache?.snapshot;
  const retained =
    candidate &&
    Option.isSome(candidate.state.data) &&
    hasMissingPendingQuestionCard(candidate.state.data.value)
      ? undefined
      : candidate;
  const owner = {};
  if (resumeCache) {
    resumeCache.owner = owner;
    resumeCache.evicted = false;
  }
  const loaded =
    retained === undefined
      ? yield* cache.loadThread(environmentId, threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached thread.").pipe(
              Effect.annotateLogs({
                environmentId,
                threadId,
                error: error.message,
              }),
              Effect.as(Option.none<OrchestrationV2ThreadDetailSnapshot>()),
            ),
          ),
        )
      : Option.none<OrchestrationV2ThreadDetailSnapshot>();
  // Old bounded caches can omit a pending question's card; replay alone cannot restore it.
  const cached = Option.filter(
    loaded,
    (snapshot) => !hasMissingPendingQuestionCard(snapshot.projection),
  );
  const cachedThread = Option.map(cached, (snapshot) =>
    restoreCachedProjectionVisibility(snapshot.projection),
  );
  // Seed the resume cursor from the cached snapshot so a warm cache can catch up
  // via `afterSequence` instead of re-downloading the full thread body.
  const initialSequence =
    retained?.sequence ??
    Option.match(cached, { onNone: () => 0, onSome: (snapshot) => snapshot.snapshotSequence });
  const initialState: EnvironmentThreadState = retained
    ? (precomputedInitialState ?? cachedThreadState(retained.state))
    : {
        data: cachedThread,
        status: statusWithoutLiveData(cachedThread),
        error: Option.none(),
        history: Option.match(cached, {
          onNone: () => EMPTY_THREAD_HISTORY_META,
          onSome: historyMetaFromSnapshot,
        }),
        sequence: initialSequence,
      };
  const state = yield* SubscriptionRef.make(initialState);
  const canLoadHistory = Option.isSome(httpClient) && Option.isSome(historyController);
  const acceptsBoundedSocketSnapshots = yield* Ref.make(canLoadHistory);
  const lastSequence = yield* SubscriptionRef.make(initialSequence);
  let contentVersion = 0;
  let persistedVersion = (retained?.persisted ?? Option.isSome(cached)) ? 0 : -1;
  let committed: ThreadResumeSnapshot = {
    state: initialState,
    sequence: initialSequence,
    persisted: persistedVersion === contentVersion,
    acceptsBoundedSnapshots: canLoadHistory,
    ...(retained !== undefined ? { cachedState: initialState } : {}),
  };
  if (resumeCache?.owner === owner && resumeCache.evicted !== true)
    resumeCache.snapshot = committed;
  const awaitingCompletion = yield* Ref.make(false);
  const applyLock = yield* Semaphore.make(1);
  // Save only completed data/cursor updates. A canceled scope must not cache
  // a cursor whose event has not reached the data yet.
  const announceRequests = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
  const remember = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(state);
    const sequence = yield* SubscriptionRef.get(lastSequence);
    // Only a synchronized projection from the scope that owns the thread is
    // authoritative: a cached one can predate a request the user already has
    // drafts for, and a superseded scope can lag its successor.
    const owns = resumeCache === undefined || resumeCache.owner === owner;
    if (owns && current.status === "deleted") announceRequests([]);
    else if (owns && current.status === "live" && Option.isSome(current.data))
      announceRequests(current.data.value.runtimeRequests);
    committed = {
      state: current,
      sequence,
      acceptsBoundedSnapshots: yield* Ref.get(acceptsBoundedSocketSnapshots),
      persisted: persistedVersion === contentVersion,
    };
    if (resumeCache?.owner === owner && resumeCache.evicted !== true) {
      resumeCache.snapshot = (yield* isEnvironmentRegistered) ? committed : undefined;
    }
  });
  const persistence = yield* Queue.sliding<PendingPersistenceItem>(1);
  let queuedSnapshot = Option.getOrUndefined(cached);
  let savedSnapshot = queuedSnapshot;
  const queuePersist = (
    snapshot: OrchestrationV2ThreadDetailSnapshot,
    version: number,
    isRepair = false,
  ) =>
    Effect.suspend(() => {
      queuedSnapshot = snapshot;
      return Queue.offer(persistence, { snapshot, version, ...(isRepair ? { isRepair } : {}) });
    });

  const persist = Effect.fn("EnvironmentThreadState.persist")(function* (
    item: PendingPersistenceItem,
  ) {
    if (resumeCache !== undefined && resumeCache.owner !== owner) return;
    if (!(yield* isEnvironmentRegistered)) return;
    if (committed.state.status === "deleted") return;
    const { snapshot, version, isRepair } = item;
    if (isRepair === true) {
      if (savedSnapshot === snapshot) return;
    } else if (committed.persisted && version <= persistedVersion) {
      return;
    }
    const toSave = trimPersistedSnapshots ? trimSnapshotForCache(snapshot) : snapshot;
    yield* cache.saveThread(environmentId, toSave).pipe(
      Effect.tap(() =>
        isEnvironmentRegistered.pipe(
          Effect.map((registered) => {
            savedSnapshot = snapshot;
            if (isRepair !== true) {
              if (version > persistedVersion) persistedVersion = version;
              if (persistedVersion === contentVersion) {
                committed = { ...committed, persisted: true };
                if (resumeCache?.owner === owner && resumeCache.evicted !== true) {
                  resumeCache.snapshot = registered ? committed : undefined;
                }
              }
            }
          }),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not persist the thread cache.").pipe(
          Effect.annotateLogs({
            environmentId,
            threadId,
            error: error.message,
          }),
        ),
      ),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (!(yield* isEnvironmentRegistered)) {
        if (resumeCache?.owner === owner) resumeCache.snapshot = undefined;
        return;
      }
      const { state: current, sequence: snapshotSequence } = committed;
      yield* Option.match(current.data, {
        onNone: () => Effect.void,
        onSome: (projection) =>
          !current.history.expanded
            ? committed.persisted && persistedVersion === contentVersion
              ? Effect.void
              : persist({
                  snapshot: snapshotToPersist(
                    snapshotSequence,
                    projection,
                    current.history,
                    committed.acceptsBoundedSnapshots === true,
                  ),
                  version: contentVersion,
                })
            : // The consumer may still be waiting out its delay; an expanded thread queues
              // only cache repairs, which must survive leaving the thread.
              queuedSnapshot !== undefined && queuedSnapshot !== savedSnapshot
              ? persist({ snapshot: queuedSnapshot, version: contentVersion, isRepair: true })
              : Effect.void,
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            queuedSnapshot = undefined;
            savedSnapshot = undefined;
          }),
        ),
      );
    }),
  );

  // Each save rewrites the whole snapshot (often an IndexedDB blob file), and
  // closing the thread saves the latest state anyway, so this only bounds crash staleness.
  yield* runCachePersistence(
    persistence,
    persist,
    "2 minutes",
    skipPersistWhileRunActive
      ? {
          shouldSkip: (item) =>
            SubscriptionRef.get(state).pipe(
              Effect.map(
                (current) =>
                  hasActiveStreamingRun(item.snapshot.projection) ||
                  Option.exists(current.data, hasActiveStreamingRun),
              ),
            ),
        }
      : undefined,
  ).pipe(Effect.forkScoped);

  const setConnecting = SubscriptionRef.update(state, (current) =>
    current.status === "deleted" || Option.isSome(current.error)
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        },
  );
  const setReady = SubscriptionRef.update(state, (current) =>
    current.status === "live" || current.status === "deleted" || Option.isSome(current.error)
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        },
  );
  const setDisconnected = Effect.gen(function* () {
    yield* Ref.set(awaitingCompletion, false);
    yield* SubscriptionRef.update(state, (current) => ({
      ...current,
      status: current.status === "deleted" ? current.status : statusWithoutLiveData(current.data),
    }));
  });
  const setStreamError = (message: string) =>
    Ref.set(awaitingCompletion, false).pipe(
      Effect.andThen(
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status:
            current.status === "deleted" ? current.status : statusWithoutLiveData(current.data),
          error: Option.some(message),
        })),
      ),
    );

  // Bumped whenever a snapshot or deletion replaces history so in-flight loads detect
  // replacement even when both snapshots share a cursor (including null), without
  // invalidating loads on incremental reconciliations that keep history.loading.
  let snapshotGeneration = 0;
  // Set once a server ignores deferred-turn expansion (e.g. downgrade) so subsequent
  // snapshots and history pages stop requesting `deferTurns` / `acceptDeferredTurns`.
  const deferTurnsDisabled = yield* Ref.make(false);

  const setThread = Effect.fn("EnvironmentThreadState.setThread")(function* (
    thread: OrchestrationV2ThreadProjection,
    options?: {
      readonly resetHistory?: boolean;
      readonly history?: ThreadHistoryMeta;
    },
  ) {
    const replacesHistory = options?.history !== undefined || options?.resetHistory === true;
    const waiting = yield* Ref.get(awaitingCompletion);
    const sequence = yield* SubscriptionRef.get(lastSequence);
    // Atomic with concurrent history meta updates: never get-then-set the whole
    // state when only the projection changes. Bounded installs pass history so
    // projection + cursor persist together in one enqueue.
    const next = yield* SubscriptionRef.updateAndGet(state, (previous) => {
      if (replacesHistory) snapshotGeneration += 1;
      const history =
        options?.history !== undefined
          ? options.history.loading
            ? { ...options.history, loading: false }
            : options.history
          : options?.resetHistory === true
            ? EMPTY_THREAD_HISTORY_META
            : previous.history;
      return {
        ...previous,
        data: Option.some(thread),
        status: Option.isSome(previous.error)
          ? ("cached" as const)
          : waiting
            ? ("synchronizing" as const)
            : ("live" as const),
        error: previous.error,
        history,
        sequence,
      };
    });
    // Active projections can update many times per second and retain large tool
    // payloads. Persist once the run settles so cache encoding stays off the
    // streaming path. Progressive meta rides along when the window is incomplete.
    contentVersion += 1;
    if (shouldPersistThread(thread, next.history)) {
      const snapshotSequence = yield* SubscriptionRef.get(lastSequence);
      yield* queuePersist(
        snapshotToPersist(
          snapshotSequence,
          thread,
          next.history,
          yield* Ref.get(acceptsBoundedSocketSnapshots),
        ),
        contentVersion,
      );
    }
  });

  const patchHistoryMeta = (patch: (history: ThreadHistoryMeta) => ThreadHistoryMeta) =>
    SubscriptionRef.update(state, (current) => ({
      ...current,
      history: patch(current.history),
    }));

  // A 404 can arrive before the thread exists, so a miss asks HTTP again while mounted.
  let httpMisses = 0;
  const setDeleted = Effect.fn("EnvironmentThreadState.setDeleted")(function* () {
    yield* Ref.set(awaitingCompletion, false);
    const sequence = yield* SubscriptionRef.get(lastSequence);
    yield* SubscriptionRef.update(state, () => {
      snapshotGeneration += 1;
      return {
        data: Option.none(),
        status: "deleted" as const,
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence,
      };
    });
    yield* remember;
    if (resumeCache !== undefined && resumeCache.owner !== owner) return;
    yield* cache.removeThread(environmentId, threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the cached thread.").pipe(
          Effect.annotateLogs({
            environmentId,
            threadId,
            error: error.message,
          }),
        ),
      ),
    );
  });

  type EventItem = Extract<OrchestrationV2ThreadStreamItem, { kind: "event" }>;
  type SequencedItem = Extract<
    OrchestrationV2ThreadStreamItem,
    { kind: "event" | "text-delta" | "unknown-event" }
  >;
  // Per-batch streaming spans add trace volume without a useful timing boundary.
  const applyEventsLocked = Effect.fnUntraced(function* (
    items: ReadonlyArray<SequencedItem>,
    // Replayed catch-up events may predate a backward host clock correction.
    live: boolean,
    completeCatchUp = false,
  ) {
    const appliedSequence = yield* SubscriptionRef.get(lastSequence);
    let seenSequence = appliedSequence;
    const fresh: SequencedItem[] = [];
    for (const item of items) {
      if (item.sequence <= seenSequence) continue;
      seenSequence = item.sequence;
      fresh.push(item);
      if (item.kind === "unknown-event") {
        yield* Effect.logDebug("Skipped a thread event type this client does not know.").pipe(
          Effect.annotateLogs({
            environmentId,
            threadId,
            eventType: item.eventType.slice(0, 64),
            sequence: item.sequence,
          }),
        );
      }
    }
    if (fresh.length === 0) return false;

    const waiting = yield* Ref.get(awaitingCompletion);
    const liveAfterBatch = !waiting || completeCatchUp;
    // Apply against the latest projection/history in one update so a concurrent
    // loadEarlier merge (or history-meta patch) cannot be clobbered by a stale
    // get-then-set rebuild.
    type EventApplyStep =
      | { readonly _tag: "noop" }
      | { readonly _tag: "delete" }
      | { readonly _tag: "applied" };

    type BatchApplyResult =
      | { readonly _tag: "noop"; readonly sequence: number }
      | { readonly _tag: "delete"; readonly sequence: number }
      | {
          readonly _tag: "resync";
          readonly sequence: number;
          readonly mismatch: OrchestrationV2ThreadTextDelta;
        }
      | {
          readonly _tag: "applied";
          readonly sequence: number;
          readonly projection: OrchestrationV2ThreadProjection;
          readonly history: ThreadHistoryMeta;
          readonly hasNonVisitChange: boolean;
        };

    const partialFor = (current: EnvironmentThreadState) =>
      current.history.hasMoreHistory ||
      current.history.historyCursor !== null ||
      (current.history.gaps?.length ?? 0) > 0
        ? {
            partialTimeline: true as const,
            latestLocalTurnOrdinal: current.history.latestLocalTurnOrdinal,
          }
        : undefined;

    const applyEvent = (
      current: EnvironmentThreadState,
      item: EventItem,
    ): readonly [EventApplyStep, EnvironmentThreadState] => {
      if (current.status === "deleted") {
        return [{ _tag: "noop" }, current];
      }
      if (Option.isNone(current.data)) {
        return [
          item.event.type === "thread.deleted" ? { _tag: "delete" } : { _tag: "noop" },
          current,
        ];
      }
      if (item.event.type === "thread.deleted") {
        return [{ _tag: "delete" }, current];
      }

      // Expanded can remain true after the last page. Only unloaded history needs partial updates.
      const partial = partialFor(current);
      const next = applyOrchestrationV2ProjectionEvent(current.data.value, item.event, partial);
      if (next === null || next === current.data.value) {
        return [{ _tag: "noop" }, current];
      }

      let history = current.history;
      if (partial !== undefined && item.event.type === "turn-item.updated") {
        const ordinal = item.event.payload.ordinal;
        const watermark = history.latestLocalTurnOrdinal;
        if (watermark === null || ordinal > watermark) {
          history = { ...history, latestLocalTurnOrdinal: ordinal };
        }
      }

      const updated: EnvironmentThreadState = {
        ...current,
        data: Option.some(next),
        error: Option.none(),
        history,
      };
      return [{ _tag: "applied" }, updated];
    };

    const applyTextDelta = (
      current: EnvironmentThreadState,
      item: OrchestrationV2ThreadTextDelta,
    ): readonly [boolean, EnvironmentThreadState] => {
      if (Option.isNone(current.data)) return [false, current];
      const next = applyOrchestrationV2ThreadTextDelta(
        current.data.value,
        item,
        partialFor(current),
      );
      if (next === null) return [false, current];
      return [true, { ...current, data: Option.some(next), error: Option.none() }];
    };

    const result = yield* SubscriptionRef.modify(
      state,
      (initial): readonly [BatchApplyResult, EnvironmentThreadState] => {
        let current = initial;
        let committedSequence = appliedSequence;
        let applied = false;
        let hasNonVisitChange = false;
        let deleted = false;
        let mismatch: OrchestrationV2ThreadTextDelta | null = null;
        for (const item of fresh) {
          if (item.kind === "unknown-event") {
            committedSequence = item.sequence;
            continue;
          }
          if (item.kind === "text-delta") {
            if (current.status === "deleted") {
              committedSequence = item.sequence;
              continue;
            }
            const [ok, next] = applyTextDelta(current, item);
            if (!ok) {
              mismatch = item;
              break;
            }
            current = next;
            committedSequence = item.sequence;
            applied = true;
            hasNonVisitChange = true;
            continue;
          }
          const [step, next] = applyEvent(current, item);
          current = next;
          committedSequence = item.sequence;
          if (step._tag === "delete") {
            deleted = true;
            break;
          }
          if (step._tag === "applied") {
            applied = true;
            if (!isVisitOnlyThreadEvent(item.event)) hasNonVisitChange = true;
          }
        }
        if (mismatch !== null) {
          // Keep failed catch-up or live delta batches out of "live" until snapshot repair completes.
          const nextStatus =
            initial.status === "live" || applied ? ("synchronizing" as const) : initial.status;
          if (applied) {
            return [
              { _tag: "resync", sequence: committedSequence, mismatch },
              { ...current, status: nextStatus, sequence: committedSequence },
            ];
          }
          return [
            { _tag: "resync", sequence: committedSequence, mismatch },
            nextStatus === initial.status ? initial : { ...initial, status: nextStatus },
          ];
        }
        if (deleted) {
          return [{ _tag: "delete", sequence: committedSequence }, initial];
        }
        // A batch that changed nothing keeps its state object, so readers do not re-render.
        if (applied && Option.isSome(current.data)) {
          return [
            {
              _tag: "applied",
              sequence: committedSequence,
              projection: current.data.value,
              history: current.history,
              hasNonVisitChange,
            },
            {
              ...current,
              status: liveAfterBatch ? ("live" as const) : ("synchronizing" as const),
              sequence: committedSequence,
            },
          ];
        }
        return [{ _tag: "noop", sequence: committedSequence }, initial];
      },
    );

    if (result.sequence > appliedSequence) {
      yield* SubscriptionRef.set(lastSequence, result.sequence);
    }
    if (live && result.sequence > appliedSequence) {
      const receivedAtMs = yield* Clock.currentTimeMillis;
      for (const item of fresh) {
        if (item.sequence > result.sequence) break;
        if (item.kind === "event") {
          observeServerTime(
            environmentId,
            DateTime.toEpochMillis(item.event.occurredAt),
            receivedAtMs,
          );
        } else if (item.kind === "text-delta") {
          observeServerTime(environmentId, DateTime.toEpochMillis(item.occurredAt), receivedAtMs);
        }
      }
    }

    if (result._tag === "resync") {
      const resyncCount = yield* Ref.updateAndGet(deltaResyncs, (count) => count + 1);
      const fallingBackToFullEvents = resyncCount >= MAX_TEXT_DELTA_RESYNCS;
      const retryDelay =
        resyncCount > MAX_TEXT_DELTA_RESYNCS
          ? subscriptionRetryDelay(
              THREAD_SUBSCRIPTION_RETRY_DELAY,
              resyncCount - MAX_TEXT_DELTA_RESYNCS - 1,
            )
          : undefined;
      yield* Effect.logWarning(
        fallingBackToFullEvents
          ? "Thread text delta repeatedly mismatched local state; falling back to full thread events."
          : "Thread text delta did not match local state; requesting a fresh snapshot.",
      ).pipe(
        Effect.annotateLogs({
          environmentId,
          threadId,
          sequence: result.mismatch.sequence,
          target: result.mismatch.target,
          entityId: result.mismatch.id,
          offset: result.mismatch.offset,
          deltaResyncs: resyncCount,
          ...(retryDelay === undefined ? {} : { retryDelayMs: Duration.toMillis(retryDelay) }),
        }),
      );
      yield* Ref.set(forceSnapshot, true);
      if (retryDelay !== undefined) {
        yield* Ref.set(pendingDeltaResyncDelay, retryDelay);
      }
      yield* Queue.offer(resubscribes, undefined);
      return true;
    }
    if (result._tag === "delete") {
      httpMisses = 0;
      yield* setDeleted();
      return false;
    }
    if (result._tag === "applied" && result.hasNonVisitChange) {
      contentVersion += 1;
      if (shouldPersistThread(result.projection, result.history)) {
        const snapshotSequence = yield* SubscriptionRef.get(lastSequence);
        yield* queuePersist(
          snapshotToPersist(
            snapshotSequence,
            result.projection,
            result.history,
            yield* Ref.get(acceptsBoundedSocketSnapshots),
          ),
          contentVersion,
        );
      }
    }
    return false;
  });

  const applyItemLocked = Effect.fn("EnvironmentThreadState.applyItemLocked")(function* (
    item: OrchestrationV2ThreadStreamItem,
  ) {
    if (item.kind === "synchronized") {
      yield* Ref.set(awaitingCompletion, false);
      yield* SubscriptionRef.updateSome(state, (current) =>
        Option.isSome(current.data) &&
        current.status !== "deleted" &&
        current.status !== "live" &&
        Option.isNone(current.error)
          ? Option.some({ ...current, status: "live" as const })
          : Option.none(),
      );
      return;
    }

    if (item.kind === "snapshot") {
      yield* Ref.set(forceSnapshot, false);
      yield* SubscriptionRef.set(lastSequence, item.snapshotSequence);
      const hasProgressiveHistory =
        item.historyCursor !== undefined ||
        item.hasMoreHistory !== undefined ||
        item.latestLocalTurnOrdinal !== undefined;
      const projection = boundedSnapshotProjection(item);
      yield* setThread(
        projection,
        hasProgressiveHistory
          ? { history: historyMetaFromSnapshot({ ...item, projection }) }
          : { resetHistory: true },
      );
      return;
    }

    yield* applyEventsLocked([item], false);
  });

  // Items held until the completion marker apply together, so a replay-only resume renders once.
  // A new attempt drops the previous attempt's held and late items (unapplied, so its cursor
  // replays them). Both run under applyLock: each batch lands wholly before or after an attempt.
  let attempt: unknown;
  let catchUp: OrchestrationV2ThreadStreamItem[] = [];
  const startAttempt = applyLock.withPermits(1)(
    Effect.sync(() => {
      attempt = undefined;
      catchUp = [];
    }),
  );
  // Keep this per-batch streaming path untraced for the same reason as applyEventsLocked.
  const receiveItems = Effect.fnUntraced(function* (
    received: ReadonlyArray<readonly [input: unknown, item: OrchestrationV2ThreadStreamItem]>,
  ) {
    yield* applyLock.withPermits(1)(
      Effect.gen(function* () {
        let completes = false;
        for (const [input, item] of received) {
          if (input !== attempt) continue;
          catchUp.push(item);
          if (item.kind === "synchronized") completes = true;
        }
        if (catchUp.length === 0) return;
        if (!completes && (yield* Ref.get(awaitingCompletion))) {
          // A warm resume keeps its "live" status until it learns it is behind.
          yield* SubscriptionRef.updateSome(state, (current) =>
            current.status === "live"
              ? Option.some({ ...current, status: "synchronizing" as const })
              : Option.none(),
          );
          return;
        }
        const items = catchUp;
        catchUp = [];
        let live = !(yield* Ref.get(awaitingCompletion));
        let events: SequencedItem[] = [];
        let resyncing = false;
        for (const item of items) {
          if (
            item.kind === "unknown-event" ||
            item.kind === "text-delta" ||
            (item.kind === "event" && item.event.type !== "thread.deleted")
          ) {
            events.push(item);
            continue;
          }
          // Pass completeCatchUp rather than clearing awaitingCompletion early, so a clean
          // catch-up still publishes "live" in one change while a failed delta stays "synchronizing".
          if (yield* applyEventsLocked(events, live, item.kind === "synchronized")) {
            resyncing = true;
            events = [];
            break;
          }
          events = [];
          yield* applyItemLocked(item);
          if (item.kind === "synchronized") live = true;
        }
        if (!resyncing) {
          resyncing = yield* applyEventsLocked(events, live);
        }
        if (resyncing) {
          attempt = undefined;
          yield* Ref.set(awaitingCompletion, true);
        }
        yield* remember;
      }),
    );
  });

  const loadEarlier: ThreadHistoryController.ThreadHistoryHandler["loadEarlier"] = Effect.fn(
    "EnvironmentThreadState.loadEarlier",
  )(function* (throughEntryId, workAnchorId, range) {
    const workDeferredOf = (latest: EnvironmentThreadState, anchorId: string) =>
      Option.getOrNull(latest.data)?.visibleTurnItems.find((row) => row.sourceItemId === anchorId)
        ?.item.deferredWork;
    const workCursorOf = (latest: EnvironmentThreadState, anchorId: string) =>
      workDeferredOf(latest, anchorId)?.cursor ?? null;
    const workCursor = (latest: EnvironmentThreadState) =>
      workAnchorId === undefined ? null : workCursorOf(latest, workAnchorId);
    const [current, startGeneration] = yield* Effect.sync(
      () => [SubscriptionRef.getUnsafe(state), snapshotGeneration] as const,
    );
    const initialDeferredWork =
      workAnchorId === undefined ? undefined : workDeferredOf(current, workAnchorId);
    const expectsDeferredTurn =
      initialDeferredWork !== undefined &&
      deferredWorkRequiresDeferredTurnPage(initialDeferredWork);
    const gaps = current.history.gaps ?? [];
    const gapSeamItemId = workAnchorId === undefined ? range?.gapSeamItemId : undefined;
    const detach =
      range?.detach === true && throughEntryId !== undefined && workAnchorId === undefined;
    // Every row the timeline lacks is older than its lowest gap, so a jump asks from there.
    const gap =
      gapSeamItemId === undefined
        ? detach
          ? gaps.at(-1)
          : undefined
        : gaps.find((candidate) => candidate.seamItemId === gapSeamItemId);
    const fromGap = gapSeamItemId !== undefined || gap !== undefined;
    const initialCursor =
      workAnchorId !== undefined
        ? workCursor(current)
        : fromGap
          ? (gap?.cursor ?? null)
          : current.history.historyCursor;
    const jumping = workAnchorId === undefined && throughEntryId !== undefined;
    const reachesTarget = (item: OrchestrationV2TurnItem) =>
      item.id === throughEntryId || ("messageId" in item && item.messageId === throughEntryId);
    if (current.status === "deleted" || Option.isNone(current.data)) return { _tag: "noop" };
    const alreadyLoaded =
      jumping && current.data.value.visibleTurnItems.some(({ item }) => reachesTarget(item));
    const targetRunId = range?.runId ?? null;
    const allDeferredTurnAnchors =
      jumping && !alreadyLoaded && gapSeamItemId === undefined
        ? current.data.value.visibleTurnItems
            .filter(
              (row) =>
                row.item.deferredWork?.deferredTurn === true &&
                (targetRunId === null || row.item.runId === targetRunId),
            )
            .map((row) => String(row.sourceItemId))
            .reverse()
        : [];
    // Jumps without a known runId (mobile / citations) expand folds in bounded steps
    // newest-first so they stop as soon as the target loads instead of blasting every fold.
    const MAX_UNTARGETED_DEFERRED_TURN_EXPANDS = 2;
    const deferredTurnAnchors =
      targetRunId === null
        ? allDeferredTurnAnchors.slice(0, MAX_UNTARGETED_DEFERRED_TURN_EXPANDS)
        : allDeferredTurnAnchors;
    const hasRemainingUntargetedDeferredTurns =
      targetRunId === null && allDeferredTurnAnchors.length > deferredTurnAnchors.length;
    const hasOlderHistory =
      initialCursor !== null &&
      (workAnchorId !== undefined || fromGap || current.history.hasMoreHistory);
    if (!hasOlderHistory && deferredTurnAnchors.length === 0) {
      if (!trimPersistedSnapshots || initialCursor !== null || !current.history.hasMoreHistory) {
        return { _tag: "noop" };
      }
      // A trimmed cache copy has older rows before resync hands back their cursor; offline it can't.
      const resynced = yield* SubscriptionRef.changes(state).pipe(
        Stream.filter(
          (latest) =>
            latest.status === "deleted" ||
            latest.history.historyCursor !== null ||
            !latest.history.hasMoreHistory,
        ),
        Stream.runHead,
        Effect.raceFirst(
          SubscriptionRef.changes(supervisor.state).pipe(
            Stream.filter((connection) => connectionProjectionPhase(connection) === "disconnected"),
            Stream.runHead,
            Effect.as(Option.none()),
          ),
        ),
      );
      if (Option.isNone(resynced)) return { _tag: "noop" };
      return yield* loadEarlier(throughEntryId, workAnchorId, range);
    }
    if (workAnchorId === undefined && current.history.loading) return { _tag: "busy" };
    let requestCursor: string | null = initialCursor;
    const holdsPosition = (history: ThreadHistoryMeta, cursor: string | null) =>
      snapshotGeneration === startGeneration &&
      (cursor === null ? history.historyCursor === null : holdsHistoryCursor(history, cursor));
    const isCurrent = (latest: EnvironmentThreadState) =>
      snapshotGeneration === startGeneration &&
      (workAnchorId === undefined
        ? holdsPosition(latest.history, requestCursor)
        : requestCursor !== null && workCursor(latest) === requestCursor);
    const staleResult = (
      latest: EnvironmentThreadState,
    ): ThreadHistoryController.ThreadHistoryLoadEarlierResult =>
      workAnchorId !== undefined && workCursor(latest) !== null
        ? { _tag: "error", message: WORK_HISTORY_CHANGED_ERROR }
        : { _tag: "noop" };
    if (workAnchorId === undefined)
      yield* patchHistoryMeta((history) =>
        holdsPosition(history, requestCursor)
          ? { ...history, loading: true, error: null }
          : history,
      );
    const failLoad = (message: string) =>
      SubscriptionRef.modify(
        state,
        (
          latest,
        ): readonly [
          ThreadHistoryController.ThreadHistoryLoadEarlierResult,
          EnvironmentThreadState,
        ] =>
          isCurrent(latest)
            ? [
                { _tag: "error", message },
                {
                  ...latest,
                  history:
                    workAnchorId === undefined
                      ? { ...latest.history, loading: false, error: message }
                      : latest.history,
                },
              ]
            : [staleResult(latest), latest],
      );
    const clearLoadingIfCurrent = () =>
      patchHistoryMeta((history) =>
        holdsPosition(history, requestCursor) && history.loading
          ? { ...history, loading: false }
          : history,
      );

    // A jump holds its pages back and applies them together, so the timeline lands on the
    // target in one step instead of re-rendering and re-scrolling for each page on the way.
    const runLoad = Effect.gen(function* () {
      if (deferredTurnAnchors.length > 0) {
        let expandedAnyDeferredTurn = false;
        for (const anchorId of deferredTurnAnchors) {
          let latest = yield* SubscriptionRef.get(state);
          if (!isCurrent(latest)) return staleResult(latest);
          if (latest.status === "deleted" || Option.isNone(latest.data)) {
            yield* clearLoadingIfCurrent();
            return { _tag: "noop" } as const;
          }
          if (latest.data.value.visibleTurnItems.some(({ item }) => reachesTarget(item))) {
            yield* clearLoadingIfCurrent();
            return { _tag: "loaded" } as const;
          }
          if (workCursorOf(latest, anchorId) === null) continue;
          const expanded = yield* loadEarlier(undefined, anchorId);
          if (expanded._tag === "error") return yield* failLoad(expanded.message);
          if (expanded._tag === "loaded") expandedAnyDeferredTurn = true;
          latest = yield* SubscriptionRef.get(state);
          if (!isCurrent(latest)) {
            return expanded._tag === "loaded" ? ({ _tag: "loaded" } as const) : staleResult(latest);
          }
          if (
            latest.status !== "deleted" &&
            Option.isSome(latest.data) &&
            latest.data.value.visibleTurnItems.some(({ item }) => reachesTarget(item))
          ) {
            yield* clearLoadingIfCurrent();
            return { _tag: "loaded" } as const;
          }
        }
        const afterDeferred = yield* SubscriptionRef.get(state);
        if (
          !isCurrent(afterDeferred) ||
          afterDeferred.status === "deleted" ||
          Option.isNone(afterDeferred.data)
        ) {
          yield* clearLoadingIfCurrent();
          return { _tag: "noop" } as const;
        }
        if (hasRemainingUntargetedDeferredTurns && expandedAnyDeferredTurn) {
          yield* clearLoadingIfCurrent();
          return { _tag: "loaded" } as const;
        }
        if (requestCursor === null || (!fromGap && !afterDeferred.history.hasMoreHistory)) {
          yield* clearLoadingIfCurrent();
          return { _tag: "noop" } as const;
        }
      }
      if (requestCursor === null) {
        yield* clearLoadingIfCurrent();
        return { _tag: "noop" } as const;
      }
      const held: Array<OrchestrationV2ThreadHistoryPage> = [];
      let activeCursor: string = requestCursor;
      let fetchCursor: string = activeCursor;
      let continuationBudget = EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET;
      while (true) {
        const preparedOption = yield* SubscriptionRef.get(supervisor.prepared);
        if (Option.isNone(preparedOption) || Option.isNone(httpClient))
          return yield* failLoad("Environment is not connected.");
        const deferTurns = !(yield* Ref.get(deferTurnsDisabled));
        const pageResult = yield* fetchEnvironmentThreadHistoryPage({
          prepared: preparedOption.value,
          threadId,
          cursor: fetchCursor,
          throughEntryId: workAnchorId ?? throughEntryId,
          view: workAnchorId === undefined ? undefined : "work",
          detach,
          deferTurns,
          signer: dpopSigner,
          remoteAuthorization,
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient.value), Effect.result);
        if (Result.isFailure(pageResult))
          return yield* failLoad(formatHistoryError(pageResult.failure));
        const page = pageResult.success;
        if (workAnchorId !== undefined && expectsDeferredTurn && page.deferredTurn !== true) {
          yield* Ref.set(deferTurnsDisabled, true);
          const reloadResult = yield* snapshotLoader.load(preparedOption.value, threadId, {
            deferTurns: false,
          });
          if (reloadResult._tag === "present") {
            const applied = yield* applyLock.withPermits(1)(
              Effect.gen(function* () {
                const latest = yield* SubscriptionRef.get(state);
                if (!isCurrent(latest)) return staleResult(latest);
                if (latest.status === "deleted") return { _tag: "noop" } as const;
                attempt = undefined;
                catchUp = [];
                yield* Ref.set(awaitingCompletion, true);
                yield* SubscriptionRef.set(lastSequence, reloadResult.snapshot.snapshotSequence);
                const history: ThreadHistoryMeta =
                  reloadResult.history !== undefined
                    ? historyMetaFromSnapshot({
                        ...reloadResult.snapshot,
                        ...reloadResult.history,
                      })
                    : EMPTY_THREAD_HISTORY_META;
                yield* setThread(reloadResult.snapshot.projection, { history });
                yield* remember;
                yield* Queue.offer(resubscribes, undefined);
                return { _tag: "loaded" } as const;
              }),
            );
            if (applied._tag !== "loaded") return applied;
            // The legacy snapshot keeps more rows per turn, so its window can stop short of the fold.
            const holdsAnchor = (latest: EnvironmentThreadState) =>
              Option.getOrNull(latest.data)?.visibleTurnItems.some(
                (row) => row.sourceItemId === workAnchorId,
              ) === true;
            let reloaded = yield* SubscriptionRef.get(state);
            if (!holdsAnchor(reloaded) && reloaded.history.hasMoreHistory) {
              const throughAnchor = yield* loadEarlier(workAnchorId);
              if (throughAnchor._tag !== "loaded") return throughAnchor;
              reloaded = yield* SubscriptionRef.get(state);
            }
            if (!holdsAnchor(reloaded)) {
              return { _tag: "error", message: WORK_HISTORY_CHANGED_ERROR } as const;
            }
            const reloadedDeferred = workDeferredOf(reloaded, workAnchorId);
            if (reloadedDeferred !== undefined) {
              if (!deferredWorkRequiresDeferredTurnPage(reloadedDeferred)) {
                return yield* loadEarlier(undefined, workAnchorId);
              }
              return { _tag: "error", message: WORK_HISTORY_CHANGED_ERROR } as const;
            }
            return applied;
          }
          if (reloadResult._tag === "missing") {
            return yield* applyLock.withPermits(1)(
              Effect.gen(function* () {
                const latest = yield* SubscriptionRef.get(state);
                if (!isCurrent(latest)) return staleResult(latest);
                yield* setDeleted();
                return { _tag: "noop" } as const;
              }),
            );
          }
          yield* Ref.set(forceSnapshot, true);
          yield* Queue.offer(resubscribes, undefined);
          return yield* failLoad(WORK_HISTORY_CHANGED_ERROR);
        }
        const closesGap =
          fromGap &&
          gap !== undefined &&
          page.items.some(
            (row) =>
              row.item.type !== "run_interrupt_request" && row.item.ordinal <= gap.afterOrdinal,
          );
        const nextBudget =
          workAnchorId !== undefined || jumping || closesGap
            ? null
            : nextEarlierHistoryContinuationBudget(page, continuationBudget);
        const keepPaging =
          workAnchorId !== undefined
            ? page.nextCursor !== null
            : page.detached !== true &&
              page.hasMoreHistory &&
              (jumping ? !page.items.some(({ item }) => reachesTarget(item)) : nextBudget !== null);
        if (keepPaging && (page.nextCursor === null || page.nextCursor === fetchCursor))
          return yield* failLoad(
            workAnchorId === undefined
              ? "History did not advance."
              : "Work history did not advance.",
          );
        held.push(page);
        if (jumping && keepPaging && page.nextCursor !== null) {
          fetchCursor = page.nextCursor;
          continue;
        }
        const pages = held.splice(0);
        const result = yield* applyLock.withPermits(1)(
          Effect.gen(function* () {
            const waiting = yield* Ref.get(awaitingCompletion);
            const applied = yield* SubscriptionRef.modify(
              state,
              (
                latest,
              ): readonly [
                ThreadHistoryController.ThreadHistoryLoadEarlierResult,
                EnvironmentThreadState,
              ] => {
                if (!isCurrent(latest)) return [staleResult(latest), latest];
                if (Option.isNone(latest.data) || latest.status === "deleted")
                  return [{ _tag: "noop" }, { ...latest, history: EMPTY_THREAD_HISTORY_META }];
                let projection = latest.data.value;
                let history = latest.history;
                let pageCursor = activeCursor;
                for (const entry of pages) {
                  const placed = fromGap || entry.detached === true;
                  history =
                    workAnchorId !== undefined
                      ? { ...history, expanded: true }
                      : placed
                        ? {
                            ...applyHistoryRangeMeta(
                              history,
                              projection.visibleTurnItems,
                              entry,
                              pageCursor,
                            ),
                            loading: keepPaging,
                          }
                        : { ...applyHistoryPageMeta(history, entry), loading: keepPaging };
                  projection = mergeRestoredHistoryMessagesIntoProjection(
                    mergeOlderMessagesIntoProjection(
                      mergeOlderSubagentsIntoProjection(
                        mergeOlderHistoryIntoProjection(
                          projection,
                          entry.items,
                          workAnchorId === undefined
                            ? undefined
                            : {
                                anchorId: workAnchorId,
                                nextCursor: entry.nextCursor,
                                ...(entry.deferredTurn === true ? { deferredTurn: true } : {}),
                              },
                          placed,
                        ),
                        entry.subagents,
                      ),
                      entry.messages,
                    ),
                    entry.items,
                  );
                  pageCursor = entry.nextCursor ?? pageCursor;
                }
                return [
                  { _tag: "loaded" },
                  {
                    ...latest,
                    data: Option.some(projection),
                    status: workAnchorId === undefined && waiting ? "synchronizing" : latest.status,
                    history,
                  },
                ];
              },
            );
            if (applied._tag === "loaded") yield* remember;
            return applied;
          }),
        );
        if (result._tag !== "loaded") return result;
        if (!keepPaging || page.nextCursor === null) return { _tag: "loaded" } as const;
        if (nextBudget !== null) continuationBudget = nextBudget;
        requestCursor = activeCursor = fetchCursor = page.nextCursor;
      }
    });
    return yield* runLoad.pipe(
      Effect.onInterrupt(() =>
        SubscriptionRef.update(state, (latest) => ({
          ...latest,
          history:
            workAnchorId !== undefined || snapshotGeneration !== startGeneration
              ? latest.history
              : requestCursor !== null
                ? clearActiveHistoryLoading(requestCursor, latest.history)
                : latest.history.historyCursor === null && latest.history.loading
                  ? { ...latest.history, loading: false }
                  : latest.history,
        })),
      ),
    );
  });

  // A cached item can stay running after the server finished it, and no event will ever
  // name it again: it can sit outside every bounded window, and a repeated Stop records
  // nothing new. Stop asks the server about each pending item instead of
  // inferring status from what a snapshot omits, and settles only those items.
  const reconcilePendingWork = Effect.fn("EnvironmentThreadState.reconcilePendingWork")(
    function* () {
      const current = yield* SubscriptionRef.get(state);
      if (current.status === "deleted" || Option.isNone(current.data)) return;
      const pending = pendingBackgroundTurnItems(current.data.value);
      if (pending.length === 0) return;
      const queried = new Set<string>(pending.map((item) => item.id));
      const fetched = yield* Effect.forEach(
        pending,
        (item) =>
          request(ORCHESTRATION_V2_WS_METHODS.getTurnItem, { threadId, itemId: item.id }).pipe(
            Effect.timeout("10 seconds"),
            Effect.map((result) => result.item),
            Effect.orElseSucceed(() => null),
          ),
        { concurrency: 4 },
      );
      const settled = new Map(
        fetched.flatMap((item) =>
          item === null || isOrchestrationV2WorkActive(item.status) ? [] : [[item.id, item]],
        ),
      );
      yield* applyLock.withPermits(1)(
        Effect.gen(function* () {
          const latest = yield* SubscriptionRef.get(state);
          if (latest.status === "deleted" || Option.isNone(latest.data)) return;
          const thread = settleTurnItems(threadId, latest.data.value, settled);
          if (thread !== latest.data.value) {
            yield* setThread(thread);
            yield* remember;
          }
          // An expanded timeline is never saved, so reload would bring the stale row back.
          // Repair the snapshot last handed to the cache instead, keeping its window and cursor.
          // A resumed state skipped the cache load, so read the saved snapshot then.
          if (shouldPersistThread(thread, latest.history)) return;
          // A terminal event that landed during the lookup is newer than any reply, and the
          // expanded live state never saves it, whatever the lookup returned.
          const latestItems = new Map(settled);
          for (const item of thread.turnItems) {
            if (queried.has(item.id) && !isOrchestrationV2WorkActive(item.status)) {
              latestItems.set(item.id, item);
            }
          }
          if (latestItems.size === 0) return;
          const saved =
            queuedSnapshot ??
            Option.getOrUndefined(
              yield* cache
                .loadThread(environmentId, threadId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            );
          if (saved === undefined) return;
          const projection = settleTurnItems(threadId, saved.projection, latestItems);
          if (projection !== saved.projection) {
            yield* queuePersist({ ...saved, projection }, contentVersion, true);
          }
        }),
      );
    },
  );

  if (Option.isSome(historyController)) {
    const scope = yield* Scope.Scope;
    const registration = yield* historyController.value.register(environmentId, threadId, {
      loadEarlier: (throughEntryId, workAnchorId, range) =>
        loadEarlier(throughEntryId, workAnchorId, range).pipe(
          Effect.forkIn(scope),
          Effect.flatMap(Fiber.join),
        ),
      reconcilePendingWork: () =>
        reconcilePendingWork().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkIn(scope),
          Effect.flatMap(Fiber.join),
        ),
    });
    yield* Effect.addFinalizer(() => historyController.value.unregister(registration));
  }

  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.runForEach((connectionState) => {
      switch (connectionProjectionPhase(connectionState)) {
        case "synchronizing":
          return setConnecting;
        case "disconnected":
          return setDisconnected;
        case "ready":
          return setReady;
      }
    }),
    Effect.forkScoped,
  );

  const foregroundResubscriptions = Option.match(wakeups, {
    onNone: () => Stream.never,
    onSome: (service) =>
      service.changes.pipe(Stream.filter(ConnectionWakeups.shouldResubscribeAfterWakeup)),
  });

  // Only the first subscription after a warm live resume keeps the retained
  // status. A replacement session or foreground resubscribe on the same scope
  // may have missed events, so those show sync progress until confirmed.
  const resumingLive = yield* Ref.make(initialState.status === "live");
  // A cold open tries the socket snapshot once. Any later cold attempt, after a
  // failure or a dropped session, asks HTTP, which also tells a missing thread
  // apart from a failed load.
  const socketOpenTried = yield* Ref.make(false);
  const socketOnlyOpen = yield* Ref.make(false);
  const failedSocketOnlyOpen = Effect.gen(function* () {
    return (
      (yield* Ref.get(socketOnlyOpen)) && Option.isNone((yield* SubscriptionRef.get(state)).data)
    );
  });
  // A stream defect parks the subscription until something resubscribes it.
  const resubscribes = yield* Queue.unbounded<void>();
  // A resumed replay that dies (an event this client cannot decode) dies the same
  // way from the same cursor, so later attempts reload the full snapshot until one applies.
  const resuming = yield* Ref.make(false);
  // A subagent can settle on the server without an event a replay would carry, so a cached
  // live subagent opens with a snapshot rather than resuming from the saved cursor.
  // A client-trimmed cache copy (snapshotSequence 0 with rows, or legacy hasMoreHistory without a
  // server historyCursor) also requests a fresh authoritative snapshot after displaying its tail.
  const forceSnapshot = yield* Ref.make(
    (trimPersistedSnapshots &&
      Option.exists(
        cached,
        (snapshot) =>
          (snapshot.snapshotSequence === 0 && snapshot.projection.visibleTurnItems.length > 0) ||
          (snapshot.hasMoreHistory === true && (snapshot.historyCursor ?? null) === null),
      )) ||
      Option.exists(cachedThread, (thread) =>
        thread.subagents.some((subagent) => isOrchestrationV2WorkActive(subagent.status)),
      ),
  );
  const deltaResyncs = yield* Ref.make(0);
  const pendingDeltaResyncDelay = yield* Ref.make<Duration.Duration | undefined>(undefined);
  const markSynchronizing = Effect.gen(function* () {
    if (yield* Ref.get(resumingLive)) return;
    yield* SubscriptionRef.update(state, (current) =>
      current.status === "deleted"
        ? current
        : { ...current, status: "synchronizing" as const, error: Option.none() },
    );
  });

  yield* markSynchronizing;
  let defectRetries = 0;
  const backOffAfterDefect = Effect.suspend(() => {
    const retryDelay = subscriptionRetryDelay(THREAD_SUBSCRIPTION_RETRY_DELAY, defectRetries);
    defectRetries += 1;
    return setStreamError(THREAD_SYNC_ERROR).pipe(Effect.andThen(Effect.sleep(retryDelay)));
  });
  const followThread = (): Effect.Effect<
    void,
    never,
    EnvironmentSupervisor.EnvironmentSupervisor
  > =>
    subscribeDynamicWithInput(
      ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      Effect.fn("EnvironmentThreadState.makeSubscribeInput")(function* (session) {
        yield* startAttempt;
        const deltaRetryDelay = yield* Ref.getAndSet(pendingDeltaResyncDelay, undefined);
        if (deltaRetryDelay !== undefined) {
          yield* setStreamError(THREAD_SYNC_ERROR);
          yield* Effect.sleep(deltaRetryDelay);
        }
        const current = yield* SubscriptionRef.get(state);
        // Imports can restore a deleted thread under its id. Check once per attempt
        // for an event-confirmed deletion, distinct from a cold open that got a 404.
        const recheckDeletion = current.status === "deleted" && httpMisses === 0;

        const config = yield* Effect.option(session.initialConfig);
        yield* Ref.set(awaitingCompletion, true);
        yield* markSynchronizing;
        yield* Ref.set(resumingLive, false);

        // A server that pages snapshots sends the same bounded window over the
        // socket, so a cold open can skip the HTTP round trip.
        const socketOnly =
          !recheckDeletion &&
          Option.isNone(current.data) &&
          canLoadHistory &&
          Option.exists(config, (value) => value.threadSnapshotPagination === true) &&
          !(yield* Ref.getAndSet(socketOpenTried, true));
        yield* Ref.set(socketOnlyOpen, socketOnly);

        if (Option.isNone(current.data) && !socketOnly) {
          const prepared = yield* SubscriptionRef.get(supervisor.prepared).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () =>
                  SubscriptionRef.changes(supervisor.prepared).pipe(
                    Stream.filter(Option.isSome),
                    Stream.map((value) => value.value),
                    Stream.runHead,
                    Effect.map(Option.getOrThrow),
                  ),
              }),
            ),
          );
          const allowDeferredTurns = !(yield* Ref.get(deferTurnsDisabled));
          const httpResult: ThreadSnapshotLoader.ThreadSnapshotLoadResult =
            yield* snapshotLoader.load(
              prepared,
              threadId,
              allowDeferredTurns ? undefined : { deferTurns: false },
            );
          switch (httpResult._tag) {
            case "present": {
              httpMisses = 0;
              if (canLoadHistory && httpResult.history !== undefined) {
                yield* Ref.set(acceptsBoundedSocketSnapshots, true);
              }
              // Atomic projection + progressive meta so a settled bounded window
              // never persists as a complete full-timeline cache entry. Socket
              // snapshots still go through applyItem (resetHistory).
              yield* applyLock.withPermits(1)(
                Effect.gen(function* () {
                  yield* SubscriptionRef.set(lastSequence, httpResult.snapshot.snapshotSequence);
                  const history: ThreadHistoryMeta =
                    httpResult.history !== undefined
                      ? historyMetaFromSnapshot({ ...httpResult.snapshot, ...httpResult.history })
                      : EMPTY_THREAD_HISTORY_META;
                  yield* setThread(httpResult.snapshot.projection, { history });
                  yield* remember;
                }),
              );
              break;
            }
            case "missing": {
              if (recheckDeletion) return yield* Effect.never;
              if (current.status !== "deleted") yield* setDeleted();
              // A 404 also means "not created yet". Only a delete event may outlive this mount.
              if (resumeCache?.owner === owner) resumeCache.snapshot = undefined;
              yield* Effect.sleep(
                subscriptionRetryDelay(THREAD_SUBSCRIPTION_RETRY_DELAY, httpMisses++),
              );
              yield* Queue.offer(resubscribes, undefined);
              return yield* Effect.never;
            }
            case "unavailable": {
              if (recheckDeletion) return yield* Effect.never;
              break;
            }
          }
        }

        return yield* applyLock.withPermits(1)(
          Effect.gen(function* () {
            const latest = yield* SubscriptionRef.get(state);
            const sequence = yield* SubscriptionRef.get(lastSequence);
            const canResume = Option.isSome(latest.data) && !(yield* Ref.get(forceSnapshot));
            yield* Ref.set(resuming, canResume);
            const acceptBoundedSnapshot = yield* Ref.get(acceptsBoundedSocketSnapshots);
            const acceptTextDeltas = (yield* Ref.get(deltaResyncs)) < MAX_TEXT_DELTA_RESYNCS;
            const acceptDeferredTurns = !(yield* Ref.get(deferTurnsDisabled));

            const input = {
              threadId,
              ...(canResume ? { afterSequence: sequence } : {}),
              requestCompletionMarker: true as const,
              ...(acceptBoundedSnapshot
                ? {
                    acceptBoundedSnapshot: true as const,
                    acceptDeferredWork: true as const,
                    ...(acceptDeferredTurns ? { acceptDeferredTurns: true as const } : {}),
                    acceptCompactTurnItems: true as const,
                    acceptCompactIds: true as const,
                    acceptPrunedOffWindowMessages: true as const,
                  }
                : {}),
              acceptDedupedBodies: true as const,
              ...(acceptTextDeltas ? { acceptTextDeltas: true as const } : {}),
              acceptCompactItemBodies: true as const,
            };
            attempt = input;
            return input;
          }),
        );
      }),
      {
        // A socket-only open that fails retries over HTTP, which tells a
        // missing thread apart from a failure, before showing an error.
        onDefect: Effect.fn("EnvironmentThreadState.onDefect")(function* (cause) {
          if (yield* failedSocketOnlyOpen) {
            yield* Ref.set(socketOnlyOpen, false);
            return yield* Queue.offer(resubscribes, undefined);
          }
          if (!Cause.hasDies(cause)) {
            return yield* setStreamError(THREAD_SYNC_ERROR);
          }
          yield* Ref.set(forceSnapshot, true);
          if (yield* Ref.getAndSet(resuming, false)) {
            return yield* Queue.offer(resubscribes, undefined);
          }
          yield* backOffAfterDefect;
          yield* Queue.offer(resubscribes, undefined);
        }),
        onExpectedFailure: Effect.fn("EnvironmentThreadState.onExpectedFailure")(function* (cause) {
          const retryOverHttp = !isAuthorizationFailure(cause) && (yield* failedSocketOnlyOpen);
          if (!retryOverHttp) yield* setStreamError(formatThreadError(cause));
        }),
        retryExpectedFailureAfter: THREAD_SUBSCRIPTION_RETRY_DELAY,
        resubscribe: Stream.merge(foregroundResubscriptions, Stream.fromQueue(resubscribes)),
      },
    ).pipe(
      Stream.runForEachArray((items) =>
        receiveItems(items).pipe(
          Effect.andThen(
            Effect.sync(() => {
              defectRetries = 0;
            }),
          ),
        ),
      ),
      // A defect while applying items ends the stream; resubscribe for a fresh snapshot.
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread subscription failed; resubscribing.", {
              cause: Cause.pretty(cause),
              environmentId,
              threadId,
            }).pipe(
              Effect.andThen(Ref.set(forceSnapshot, true)),
              Effect.andThen(backOffAfterDefect),
              Effect.andThen(Effect.suspend(followThread)),
            ),
      ),
    );
  yield* Effect.forkScoped(followThread());

  return state;
});

// Following stops at removal but leaves the last value, so an open screen would keep the thread.
const environmentRemovals = (environmentId: EnvironmentIdType) =>
  Stream.unwrap(
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.map((registry) =>
        SubscriptionRef.changes(registry.entries).pipe(
          Stream.map((entries) => entries.has(environmentId)),
          Stream.changes,
          Stream.dropWhile((registered) => !registered),
          Stream.filter((registered) => !registered),
        ),
      ),
    ),
  );

function threadStateChanges(
  environmentId: EnvironmentIdType,
  threadId: ThreadIdType,
  resumeCache?: ThreadResumeCache,
  precomputedInitialState?: EnvironmentThreadState,
  skipPersistWhileRunActive?: boolean,
  trimPersistedSnapshots?: boolean,
) {
  return Stream.merge(
    followStreamInEnvironment(
      environmentId,
      Stream.unwrap(
        makeEnvironmentThreadState(
          threadId,
          resumeCache,
          precomputedInitialState,
          skipPersistWhileRunActive,
          trimPersistedSnapshots,
        ).pipe(Effect.map(SubscriptionRef.changes)),
      ),
    ),
    environmentRemovals(environmentId).pipe(
      Stream.map(() => {
        if (resumeCache !== undefined) {
          resumeCache.snapshot = undefined;
          resumeCache.owner = undefined;
          resumeCache.evicted = true;
        }
        return EMPTY_ENVIRONMENT_THREAD_STATE;
      }),
    ),
  );
}

export function createEnvironmentThreadStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | Persistence.EnvironmentCacheStore
    | ThreadSnapshotLoader.ThreadSnapshotLoader
    | R,
    E
  >,
  retention: ThreadRetention = DEFAULT_THREAD_RETENTION,
) {
  const { idleTtlMs, resumeLruMax, skipPersistWhileRunActive, trimPersistedSnapshots } = retention;
  // Cache definitions must outlive collectible live-atom definitions. The
  // registry retains these nodes without retaining environment or RPC scopes.
  // Cap retained in-memory snapshots with a small LRU so switching between hot threads stays O(1)
  // while navigating across many threads bounds renderer memory.
  const resumeLru = new Map<string, ThreadResumeCache>();
  const activeResumeCounts = new Map<string, number>();
  const evictOverflowResumeSnapshots = () => {
    let inactiveCount = 0;
    for (const candidateKey of resumeLru.keys()) {
      if ((activeResumeCounts.get(candidateKey) ?? 0) === 0) inactiveCount += 1;
    }
    if (inactiveCount <= resumeLruMax && resumeLru.size <= resumeLruMax) {
      return;
    }
    for (const [candidateKey, candidateCache] of resumeLru) {
      if (inactiveCount <= resumeLruMax && resumeLru.size <= resumeLruMax) {
        break;
      }
      if ((activeResumeCounts.get(candidateKey) ?? 0) > 0) continue;
      // Clear only the retained snapshot so any finalizing persist from the outgoing scope can
      // still flush to disk, while `evicted` prevents it from repopulating this cache entry.
      candidateCache.snapshot = undefined;
      candidateCache.evicted = true;
      resumeLru.delete(candidateKey);
      inactiveCount -= 1;
    }
  };
  const touchResumeLru = (key: string, cache: ThreadResumeCache) => {
    // Re-mounting an evicted cache entry before its idle TTL expires allows caching again.
    cache.evicted = false;
    resumeLru.delete(key);
    resumeLru.set(key, cache);
    evictOverflowResumeSnapshots();
  };
  const resumeFamily = Atom.family((key: string) =>
    Atom.make((get): ThreadResumeCache => {
      const cache: ThreadResumeCache = {
        snapshot: undefined,
        owner: undefined,
      };
      get.addFinalizer(() => {
        cache.snapshot = undefined;
        cache.owner = undefined;
        cache.evicted = true;
        if (resumeLru.get(key) === cache) resumeLru.delete(key);
      });
      return cache;
    }).pipe(Atom.setIdleTTL(idleTtlMs), Atom.withLabel(`environment-thread-resume:${key}`)),
  );
  const family = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    const resumeAtom = resumeFamily(key);
    return runtime
      .atom(
        (get) => {
          get.mount(resumeAtom);
          const resume = get.once(resumeAtom);
          activeResumeCounts.set(key, (activeResumeCounts.get(key) ?? 0) + 1);
          touchResumeLru(key, resume);
          get.addFinalizer(() => {
            const remaining = (activeResumeCounts.get(key) ?? 1) - 1;
            if (remaining <= 0) {
              activeResumeCounts.delete(key);
              if (resumeLru.get(key) === resume && resume.evicted !== true) {
                resumeLru.delete(key);
                resumeLru.set(key, resume);
              }
            } else {
              activeResumeCounts.set(key, remaining);
            }
            evictOverflowResumeSnapshots();
          });
          const initialCachedState = usableRetainedCachedState(resume);
          const live = threadStateChanges(
            environmentId,
            threadId,
            resume,
            initialCachedState,
            skipPersistWhileRunActive,
            trimPersistedSnapshots,
          );
          return initialCachedState === undefined
            ? live
            : Stream.concat(Stream.succeed(initialCachedState), live);
        },
        {
          initialValue: EMPTY_ENVIRONMENT_THREAD_STATE,
        },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state:${key}`));
  });

  return {
    stateAtom: (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
      family(threadKey({ environmentId, threadId })),
    peekRetainedState: (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
      usableRetainedCachedState(resumeLru.get(threadKey({ environmentId, threadId }))),
  };
}

export * from "./archivedThreads.ts";
export * from "./checkpointDiff.ts";
export * as BoundedThreadSnapshotLoader from "./boundedThreadSnapshotHttp.ts";
export * as ThreadHistoryController from "./threadHistoryController.ts";
export type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
export * from "./threadHistoryAutoLoad.ts";
export * from "./threadHistoryMerge.ts";
export * from "./threadSnapshotHttp.ts";
export * from "./composerPathSearch.ts";
export * from "./threadCommands.ts";
export * from "./threadFeedback.ts";
export * from "./threadDetail.ts";
export * from "./threadFamilies.ts";
export * from "./olderSettledThreads.ts";
export * from "./threadShell.ts";
export * from "./threadState.ts";
export * from "./threadTagFilter.ts";
