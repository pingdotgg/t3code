import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type {
  RunId,
  EnvironmentId as EnvironmentIdType,
  ThreadId as ThreadIdType,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isOrchestrationV2WorkActive,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ThreadTextDelta,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";

import { observeServerTime } from "../clock.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { connectionProjectionPhase, type PreparedConnection } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { directAddressKind } from "../connection/routes.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  isAuthorizationFailure,
  request,
  subscribeDynamicWithInput,
  subscriptionRetryDelay,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
  getProjectionArrayReplacementIndex,
  recordProjectionArrayReplacement,
  restoreCachedProjectionVisibility,
} from "./orchestrationV2Projection.ts";
import { THREAD_SNAPSHOT_IDLE_TTL_MS } from "./threadRetention.ts";
import { removedEnvironmentIds } from "./environmentStreams.ts";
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
  heldRowsAbovePage,
  holdsHistoryCursor,
  keepHeldRowsAbovePage,
  mergeOlderHistoryIntoProjection,
  mergeOlderMessagesIntoProjection,
  mergeOlderSubagentsIntoProjection,
  mergeRestoredHistoryMessagesIntoProjection,
  nextEarlierHistoryContinuationBudget,
  oldestHistorySeam,
  type ThreadHistoryGap,
  type ThreadHistoryMeta,
} from "./threadHistoryMerge.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { makeThreadRequestsResolvedAnnouncer } from "./threadRequests.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  type EnvironmentThreadStatus,
  THREAD_SYNC_ERROR,
  ThreadSyncError,
} from "./threadState.ts";
import { MAX_TEXT_DELTA_RESYNCS, THREAD_SUBSCRIPTION_RETRY_DELAY } from "./threadStream.ts";

function statusWithoutLiveData(
  data: Option.Option<OrchestrationV2ThreadProjection>,
): EnvironmentThreadStatus {
  return Option.isSome(data) ? "cached" : "empty";
}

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
export function threadErrorText(error: string | ThreadSyncError, resolve: M = mSource): string {
  if (typeof error !== "string") return error.detail ?? resolve(THREAD_SYNC_ERROR);
  return THREAD_ERRORS.has(error) ? resolve(error) : error;
}

const isServerThreadSyncError = Schema.is(
  Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
);

function threadSyncError(cause: Cause.Cause<unknown>): ThreadSyncError {
  const error = Cause.squash(cause);
  if (isServerThreadSyncError(error)) {
    const detail = error.message.trim();
    if (detail.length > 0) return new ThreadSyncError({ detail, cause: error });
  }
  return new ThreadSyncError({ cause: error });
}

function historyMetaFromSnapshot(snapshot: OrchestrationV2ThreadDetailSnapshot): ThreadHistoryMeta {
  const historyCursor = snapshot.historyCursor ?? null;
  const hasMoreHistory = snapshot.hasMoreHistory ?? false;
  const visible = snapshot.projection.visibleTurnItems;
  const topSeam = historyCursor === null ? undefined : oldestHistorySeam(visible);
  // The window leads with its newest turn's prompt; the rows after it start the gap's seam.
  const prompt = visible[0];
  const gapSeam =
    snapshot.historyGapCursor === undefined ? undefined : oldestHistorySeam(visible.slice(1));
  const seamRunId = visible.find((row) => row.sourceItemId === gapSeam?.seamItemId)?.item.runId;
  const gap: ThreadHistoryGap | undefined =
    snapshot.historyGapCursor === undefined || prompt === undefined || gapSeam === undefined
      ? undefined
      : {
          ...gapSeam,
          afterOrdinal: prompt.item.ordinal,
          cursor: snapshot.historyGapCursor,
          ...(prompt.item.runId !== null && prompt.item.runId === seamRunId
            ? { runId: prompt.item.runId }
            : {}),
        };
  return {
    historyCursor,
    ...(topSeam === undefined ? {} : { topSeam }),
    hasMoreHistory,
    loading: false,
    error: null,
    expanded: false,
    latestLocalTurnOrdinal: snapshot.latestLocalTurnOrdinal ?? null,
    ...(gap === undefined ? {} : { gaps: [gap] }),
  };
}

function snapshotToPersist(
  snapshotSequence: number,
  eventLogId: string | undefined,
  projection: OrchestrationV2ThreadProjection,
  history: ThreadHistoryMeta,
  acceptsBoundedSnapshots: boolean,
): OrchestrationV2ThreadDetailSnapshot {
  const cursor = { snapshotSequence, ...(eventLogId === undefined ? {} : { eventLogId }) };
  // A complete bounded snapshot still proves paging support. Retain that evidence
  // so a thread that grows while closed can resume with a bounded fallback.
  if (
    acceptsBoundedSnapshots ||
    history.hasMoreHistory ||
    history.historyCursor !== null ||
    history.gaps !== undefined
  ) {
    return {
      ...cursor,
      projection,
      historyCursor: history.historyCursor,
      hasMoreHistory: history.hasMoreHistory,
      latestLocalTurnOrdinal: history.latestLocalTurnOrdinal,
      // Only the snapshot's own gap reaches here: loading a page expands the history.
      ...(history.gaps?.[0] === undefined ? {} : { historyGapCursor: history.gaps[0].cursor }),
    };
  }
  return { ...cursor, projection };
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
  readonly eventLogId?: string | undefined;
  readonly persisted: boolean;
  readonly acceptsBoundedSnapshots?: boolean;
}

const VIEWER_LEAVE_DELAY = Duration.seconds(2);

export interface ThreadResumeCache {
  snapshot: ThreadResumeSnapshot | undefined;
  owner: object | undefined;
  /** The sequence its environment deleted the thread at; the reader open then saves nothing older. */
  deletedAt?: number | undefined;
}

/**
 * Moves the resume snapshot of a thread nobody reads up to a newer page the store holds, so a
 * return within the idle TTL opens as current as the saved copy. Expanded history stays: the
 * page would drop the earlier turns the user loaded.
 */
function advanceResume(resume: ThreadResumeCache, page: OrchestrationV2ThreadDetailSnapshot) {
  const held = resume.snapshot;
  if (held === undefined || held.state.history.expanded) return;
  // As in the store: a copy saved without an id counts as the same log.
  const sameLog =
    held.eventLogId === undefined ||
    page.eventLogId === undefined ||
    held.eventLogId === page.eventLogId;
  if (sameLog && held.sequence >= page.snapshotSequence) return;
  resume.snapshot = {
    state: {
      ...held.state,
      data: Option.some(page.projection),
      error: Option.none(),
      history: historyMetaFromSnapshot(page),
      sequence: page.snapshotSequence,
    },
    sequence: page.snapshotSequence,
    eventLogId: page.eventLogId,
    persisted: true,
    acceptsBoundedSnapshots: true,
  };
}

function matchesThreadSnapshot(
  current: ThreadResumeSnapshot,
  projection: OrchestrationV2ThreadProjection | null,
  sequence: number,
  history: Pick<
    ThreadHistoryMeta,
    "historyCursor" | "hasMoreHistory" | "latestLocalTurnOrdinal" | "gaps"
  >,
): boolean {
  if (current.sequence !== sequence || Option.getOrNull(current.state.data) !== projection)
    return false;
  const currentHistory = current.state.history;
  return (
    currentHistory.historyCursor === history.historyCursor &&
    currentHistory.hasMoreHistory === history.hasMoreHistory &&
    currentHistory.gaps?.[0]?.cursor === history.gaps?.[0]?.cursor &&
    (!(history.hasMoreHistory || history.historyCursor !== null) ||
      currentHistory.latestLocalTurnOrdinal === history.latestLocalTurnOrdinal)
  );
}

// Search ranks come from the shell. On a warm reopen, keep the newer cursor in memory
// and let the next cold resume replay the opens from the saved transcript's own cursor.
function onlyOpenStatsChanged(
  previous: EnvironmentThreadState,
  items?: ReadonlyArray<OrchestrationV2ThreadStreamItem>,
): boolean {
  if (items === undefined || Option.isNone(previous.data)) return false;
  const visitedAt = previous.data.value.thread.lastVisitedAt?.epochMilliseconds;
  return items.every(
    (item) =>
      item.kind === "synchronized" ||
      (item.kind === "event" &&
        item.event.type === "thread.visit-recorded" &&
        item.event.payload.opens !== undefined &&
        item.event.payload.lastVisitedAt?.epochMilliseconds === visitedAt),
  );
}

function cachedThreadState(value: EnvironmentThreadState): EnvironmentThreadState {
  const live = value.status === "live" && Option.isSome(value.data);
  return {
    ...value,
    data: Option.map(value.data, restoreCachedProjectionVisibility),
    status: value.status === "deleted" || live ? value.status : statusWithoutLiveData(value.data),
    unconfirmed: live ? true : undefined,
    error: Option.none(),
    history: { ...value.history, loading: false, error: null },
  };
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

/** Whether a replayed item changes one of the records in `ids`. */
function changesRecord(
  item: OrchestrationV2ThreadStreamItem,
  ids: ReadonlySet<string> | undefined,
): boolean {
  if (ids === undefined) return false;
  if (item.kind === "text-delta") return ids.has(item.id);
  if (item.kind !== "event") return false;
  const { event } = item;
  return (
    (event.type === "turn-item.updated" ||
      event.type === "message.updated" ||
      event.type === "plan.updated" ||
      event.type === "subagent.updated") &&
    ids.has(event.payload.id)
  );
}

const PAGE_REQUEST_DELAYS_BESIDE_SILENT_SESSION = [0, 300].map((ms) => Duration.millis(ms));

// One full connection attempt. A replaced supervisor never gets a session, so the wait must end.
const BACKGROUND_SAVE_SESSION_WAIT = "90 seconds";

/**
 * Fetches the latest page of a thread nobody is reading, saves it, and returns it if it was
 * written. It never subscribes: the server counts a subscriber as a viewer and keeps the
 * provider session loaded. `unread` turns false once a reader takes the thread, the thread is
 * deleted, or its environment is removed.
 */
export const saveLatestThreadPage = Effect.fn("EnvironmentThreads.saveLatestThreadPage")(function* (
  threadId: ThreadIdType,
  unread: () => boolean,
  services: {
    readonly cache: Persistence.EnvironmentCacheStore["Service"];
    readonly snapshotLoader: ThreadSnapshotLoader.ThreadSnapshotLoader["Service"];
    readonly historyGap: boolean;
  },
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  // Rows loaded over HTTP can report a finished thread before the socket is ready.
  const session = yield* SubscriptionRef.changes(supervisor.session).pipe(
    Stream.filter(Option.isSome),
    Stream.runHead,
    Effect.timeoutOption(BACKGROUND_SAVE_SESSION_WAIT),
    Effect.map((waited) => Option.flatten(Option.flatten(waited))),
  );
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(session) || Option.isNone(prepared) || !unread()) return;
  const config = yield* Effect.option(session.value.initialConfig);
  // A server that does not page snapshots would answer with the whole thread.
  if (!Option.exists(config, (value) => value.threadSnapshotPagination === true)) return;
  const result = yield* services.snapshotLoader.load(
    prepared.value,
    threadId,
    services.historyGap ? { historyGap: true } : undefined,
  );
  if (result._tag !== "present" || result.history === undefined) return;
  const history = historyMetaFromSnapshot({ ...result.snapshot, ...result.history });
  if (!shouldPersistThread(result.snapshot.projection, history)) return;
  const page = snapshotToPersist(
    result.snapshot.snapshotSequence,
    result.snapshot.eventLogId,
    result.snapshot.projection,
    history,
    true,
  );
  const saved = yield* services.cache.saveThreadIfNewer(
    supervisor.target.environmentId,
    page,
    unread,
  );
  return saved ? page : undefined;
});

export const makeEnvironmentThreadState = Effect.fn("EnvironmentThreadState.make")(function* (
  threadId: ThreadIdType,
  resumeCache?: ThreadResumeCache,
  viewers?: SubscriptionRef.SubscriptionRef<number>,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const snapshotLoader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
  const historyGap = yield* ClientCapabilities.TimelineHistoryGaps;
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
  if (resumeCache) resumeCache.owner = owner;
  const loaded =
    retained === undefined
      ? yield* cache.loadThread(environmentId, threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached thread.").pipe(
              Effect.annotateLogs({
                environmentId,
                threadId,
                ...safeErrorLogAttributes(error),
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
    ? cachedThreadState(retained.state)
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
  // Read and written with `lastSequence`: the server checks the two together on a resume.
  let eventLogId = retained ? retained.eventLogId : Option.getOrUndefined(cached)?.eventLogId;
  // Rows kept above a page are still as of the cursor they were read with. Until a resume from
  // `sequence` has brought what changed in them, the state must not be saved or committed.
  let heldAbovePage:
    | { sequence: number; readonly ids: ReadonlySet<string>; resumedBy?: unknown }
    | undefined;
  let committed: ThreadResumeSnapshot = {
    state: initialState,
    sequence: initialSequence,
    eventLogId,
    persisted: retained?.persisted ?? Option.isSome(cached),
    acceptsBoundedSnapshots: canLoadHistory,
  };
  if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
  const awaitingCompletion = yield* Ref.make(false);
  const applyLock = yield* Semaphore.make(1);
  // Save only completed data/cursor updates. A canceled scope must not cache
  // a cursor whose event has not reached the data yet.
  const announceRequests = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
  const resumedFromMemory = retained !== undefined;
  const remember = Effect.fnUntraced(function* (
    items?: ReadonlyArray<OrchestrationV2ThreadStreamItem>,
  ) {
    if (heldAbovePage !== undefined) return;
    const current = yield* SubscriptionRef.get(state);
    const sequence = yield* SubscriptionRef.get(lastSequence);
    // Only a synchronized projection from the scope that owns the thread is
    // authoritative: a cached one can predate a request the user already has
    // drafts for, and a superseded scope can lag its successor.
    const owns = resumeCache === undefined || resumeCache.owner === owner;
    if (owns && current.status === "deleted") announceRequests([]);
    else if (owns && current.status === "live" && Option.isSome(current.data))
      announceRequests(current.data.value.runtimeRequests);
    const projection = Option.getOrNull(current.data);
    committed = {
      state: current,
      sequence,
      eventLogId,
      acceptsBoundedSnapshots: yield* Ref.get(acceptsBoundedSocketSnapshots),
      persisted:
        committed.persisted &&
        (matchesThreadSnapshot(committed, projection, sequence, current.history) ||
          (resumedFromMemory && onlyOpenStatsChanged(committed.state, items))),
    };
    if (resumeCache?.owner === owner) {
      resumeCache.snapshot = (yield* isEnvironmentRegistered) ? committed : undefined;
    }
  });
  const persistence = yield* Queue.sliding<OrchestrationV2ThreadDetailSnapshot>(1);
  let queuedSnapshot = Option.getOrUndefined(cached);
  let savedSnapshot = queuedSnapshot;
  const queuePersist = (snapshot: OrchestrationV2ThreadDetailSnapshot) =>
    Effect.suspend(() => {
      queuedSnapshot = snapshot;
      return Queue.offer(persistence, snapshot);
    });

  const persist = Effect.fn("EnvironmentThreadState.persist")(function* (
    snapshot: OrchestrationV2ThreadDetailSnapshot,
  ) {
    if (resumeCache !== undefined && resumeCache.owner !== owner) return;
    if (!(yield* isEnvironmentRegistered)) return;
    if (committed.state.status === "deleted") return;
    if (snapshot.snapshotSequence < (resumeCache?.deletedAt ?? 0)) return;
    if (
      committed.persisted &&
      matchesThreadSnapshot(
        committed,
        snapshot.projection,
        snapshot.snapshotSequence,
        historyMetaFromSnapshot(snapshot),
      )
    )
      return;
    yield* cache.saveThread(environmentId, snapshot).pipe(
      Effect.tap(() =>
        isEnvironmentRegistered.pipe(
          Effect.map((registered) => {
            savedSnapshot = snapshot;
            if (
              !matchesThreadSnapshot(
                committed,
                snapshot.projection,
                snapshot.snapshotSequence,
                historyMetaFromSnapshot(snapshot),
              )
            )
              return;
            committed = { ...committed, persisted: true };
            if (resumeCache?.owner === owner) {
              resumeCache.snapshot = registered ? committed : undefined;
            }
          }),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not persist the thread cache.").pipe(
          Effect.annotateLogs({
            environmentId,
            threadId,
            ...safeErrorLogAttributes(error),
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
      const { state: current, sequence: snapshotSequence, eventLogId } = committed;
      yield* Option.match(current.data, {
        onNone: () => Effect.void,
        onSome: (projection) =>
          !current.history.expanded
            ? persist(
                snapshotToPersist(
                  snapshotSequence,
                  eventLogId,
                  projection,
                  current.history,
                  committed.acceptsBoundedSnapshots === true,
                ),
              )
            : // The consumer may still be waiting out its delay; an expanded thread queues
              // only cache repairs, which must survive leaving the thread.
              queuedSnapshot !== undefined && queuedSnapshot !== savedSnapshot
              ? persist(queuedSnapshot)
              : Effect.void,
      });
    }),
  );

  // Each save rewrites the whole snapshot (often an IndexedDB blob file), and
  // closing the thread saves the latest state anyway, so this only bounds crash staleness.
  yield* runCachePersistence(persistence, persist, "2 minutes").pipe(Effect.forkScoped);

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
  const setStreamError = (error: ThreadSyncError) =>
    Ref.set(awaitingCompletion, false).pipe(
      Effect.andThen(
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status:
            current.status === "deleted" ? current.status : statusWithoutLiveData(current.data),
          error: Option.some(error),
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
    if (replacesHistory) heldAbovePage = undefined;
    const waiting = yield* Ref.get(awaitingCompletion);
    const sequence = yield* SubscriptionRef.get(lastSequence);
    // Atomic with concurrent history meta updates: never get-then-set the whole
    // state when only the projection changes. Bounded installs pass history so
    // projection + cursor persist together in one enqueue.
    yield* SubscriptionRef.update(state, (previous) => {
      if (replacesHistory) snapshotGeneration += 1;
      const history =
        options?.history !== undefined
          ? options.history.loading
            ? { ...options.history, loading: false }
            : options.history
          : options?.resetHistory === true
            ? EMPTY_THREAD_HISTORY_META
            : previous.history;
      // An error from before the first load is over once the thread loads.
      const error = Option.isNone(previous.data) ? Option.none<ThreadSyncError>() : previous.error;
      return {
        ...previous,
        data: Option.some(thread),
        status: Option.isSome(error)
          ? ("cached" as const)
          : waiting
            ? ("synchronizing" as const)
            : ("live" as const),
        unconfirmed: undefined,
        error,
        history,
        sequence,
      };
    });
    // Active projections can update many times per second and retain large tool
    // payloads. Persist once the run settles so cache encoding stays off the
    // streaming path. Progressive meta rides along when the window is incomplete.
    yield* queueSettled;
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
    heldAbovePage = undefined;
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
    yield* remember();
    if (resumeCache !== undefined && resumeCache.owner !== owner) return;
    yield* cache.removeThread(environmentId, threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the cached thread.").pipe(
          Effect.annotateLogs({
            environmentId,
            threadId,
            ...safeErrorLogAttributes(error),
          }),
        ),
      ),
    );
  });

  const queueSettled = Effect.gen(function* () {
    const { data, history } = yield* SubscriptionRef.get(state);
    if (heldAbovePage !== undefined || Option.isNone(data)) return;
    if (!shouldPersistThread(data.value, history)) return;
    yield* queuePersist(
      snapshotToPersist(
        yield* SubscriptionRef.get(lastSequence),
        eventLogId,
        data.value,
        history,
        yield* Ref.get(acceptsBoundedSocketSnapshots),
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
    let heldSequence = heldAbovePage?.sequence ?? appliedSequence;
    for (const item of items) {
      if (item.sequence <= seenSequence) {
        // The page holds this change, except in the rows kept above it.
        if (item.sequence > heldSequence && changesRecord(item, heldAbovePage?.ids)) {
          heldSequence = item.sequence;
          fresh.push(item);
        }
        continue;
      }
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
      | { readonly _tag: "applied"; readonly sequence: number };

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

    const canCoalesceTextDeltas = (
      prev: OrchestrationV2ThreadTextDelta,
      expectedOffset: number,
      item: (typeof fresh)[number],
    ): item is OrchestrationV2ThreadTextDelta => {
      if (item.kind !== "text-delta") return false;
      if (prev.target !== item.target || prev.id !== item.id) return false;
      if (expectedOffset !== item.offset) return false;
      if (prev.target === "plan") {
        return item.target === "plan" && prev.mirrorItemId === item.mirrorItemId;
      }
      if (prev.done === true) return false;
      if (prev.target === "message") {
        return item.target === "message" && prev.mirrorItemId === item.mirrorItemId;
      }
      return item.target === "turn-item";
    };

    const coalescedFresh = (() => {
      if (fresh.length <= 1) return fresh;
      let out: Array<(typeof fresh)[number]> | undefined;
      for (let i = 0; i < fresh.length; i += 1) {
        const first = fresh[i]!;
        if (first.kind === "text-delta") {
          let runEnd = i;
          let prevDelta = first;
          let expectedOffset = first.offset + first.chunk.length;
          while (runEnd + 1 < fresh.length) {
            const candidate = fresh[runEnd + 1]!;
            if (!canCoalesceTextDeltas(prevDelta, expectedOffset, candidate)) break;
            runEnd += 1;
            prevDelta = candidate;
            expectedOffset += candidate.chunk.length;
          }
          if (runEnd > i) {
            let chunk = first.chunk;
            for (let k = i + 1; k <= runEnd; k += 1) {
              chunk += (fresh[k] as OrchestrationV2ThreadTextDelta).chunk;
            }
            const merged: OrchestrationV2ThreadTextDelta = {
              ...prevDelta,
              offset: first.offset,
              chunk,
            };
            if (i === 0 && runEnd === fresh.length - 1) return [merged];
            out ??= fresh.slice(0, i);
            out.push(merged);
            i = runEnd;
            continue;
          }
        }
        if (out !== undefined) out.push(first);
      }
      return out ?? fresh;
    })();

    const result = yield* SubscriptionRef.modify(
      state,
      (initial): readonly [BatchApplyResult, EnvironmentThreadState] => {
        let current = initial;
        let committedSequence = appliedSequence;
        let applied = false;
        let deleted = false;
        let mismatch: OrchestrationV2ThreadTextDelta | null = null;
        const trackTransitive = coalescedFresh.length > 1;
        const initialProjection =
          trackTransitive && Option.isSome(initial.data) ? initial.data.value : null;
        let msgReplacement: number | null | undefined = undefined;
        let itemReplacement: number | null | undefined = undefined;
        let visibleReplacement: number | null | undefined = undefined;
        const trackReplacements = (
          prev: OrchestrationV2ThreadProjection | null,
          next: OrchestrationV2ThreadProjection | null,
        ) => {
          if (initialProjection === null || prev === null || next === null) {
            msgReplacement = null;
            itemReplacement = null;
            visibleReplacement = null;
            return;
          }
          if (msgReplacement !== null && prev.messages !== next.messages) {
            const idx = getProjectionArrayReplacementIndex(prev.messages, next.messages);
            msgReplacement =
              idx !== undefined && (msgReplacement === undefined || msgReplacement === idx)
                ? idx
                : null;
          }
          if (itemReplacement !== null && prev.turnItems !== next.turnItems) {
            const idx = getProjectionArrayReplacementIndex(prev.turnItems, next.turnItems);
            itemReplacement =
              idx !== undefined && (itemReplacement === undefined || itemReplacement === idx)
                ? idx
                : null;
          }
          if (visibleReplacement !== null && prev.visibleTurnItems !== next.visibleTurnItems) {
            const idx = getProjectionArrayReplacementIndex(
              prev.visibleTurnItems,
              next.visibleTurnItems,
            );
            visibleReplacement =
              idx !== undefined && (visibleReplacement === undefined || visibleReplacement === idx)
                ? idx
                : null;
          }
        };
        for (const item of coalescedFresh) {
          if (item.kind === "unknown-event") {
            committedSequence = item.sequence;
            continue;
          }
          if (item.kind === "text-delta") {
            if (current.status === "deleted") {
              committedSequence = item.sequence;
              continue;
            }
            const prevProj =
              initialProjection !== null && Option.isSome(current.data) ? current.data.value : null;
            const [ok, next] = applyTextDelta(current, item);
            if (!ok) {
              mismatch = item;
              break;
            }
            if (initialProjection !== null) {
              trackReplacements(prevProj, Option.isSome(next.data) ? next.data.value : null);
            }
            current = next;
            committedSequence = item.sequence;
            applied = true;
            continue;
          }
          const prevProj =
            initialProjection !== null && Option.isSome(current.data) ? current.data.value : null;
          const [step, next] = applyEvent(current, item);
          if (initialProjection !== null) {
            trackReplacements(prevProj, Option.isSome(next.data) ? next.data.value : null);
          }
          current = next;
          committedSequence = item.sequence;
          if (step._tag === "delete") {
            deleted = true;
            break;
          }
          if (step._tag === "applied") {
            applied = true;
          }
        }
        if (initialProjection !== null && Option.isSome(current.data)) {
          const finalProjection = current.data.value;
          if (typeof msgReplacement === "number") {
            recordProjectionArrayReplacement(
              initialProjection.messages,
              finalProjection.messages,
              msgReplacement,
            );
          }
          if (typeof itemReplacement === "number") {
            recordProjectionArrayReplacement(
              initialProjection.turnItems,
              finalProjection.turnItems,
              itemReplacement,
            );
          }
          if (typeof visibleReplacement === "number") {
            recordProjectionArrayReplacement(
              initialProjection.visibleTurnItems,
              finalProjection.visibleTurnItems,
              visibleReplacement,
            );
          }
        }
        // Updating rows above the page must not move the page's activity time backwards.
        if (
          heldAbovePage &&
          Option.isSome(initial.data) &&
          Option.isSome(current.data) &&
          DateTime.isLessThan(current.data.value.updatedAt, initial.data.value.updatedAt)
        ) {
          current = {
            ...current,
            data: Option.some({ ...current.data.value, updatedAt: initial.data.value.updatedAt }),
          };
        }
        committedSequence = Math.max(committedSequence, appliedSequence);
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
            { _tag: "applied", sequence: committedSequence },
            {
              ...current,
              status: liveAfterBatch ? ("live" as const) : ("synchronizing" as const),
              unconfirmed: undefined,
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
    if (heldAbovePage !== undefined) heldAbovePage.sequence = heldSequence;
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
    if (result._tag === "applied") yield* queueSettled;
    return false;
  });

  // Folds loading their work. A page installed meanwhile would fail them.
  let workLoads = 0;
  // The page read over HTTP during this subscription. A snapshot the socket sent earlier can
  // still arrive after it, and must not bring the older rows back.
  let pageInAttempt:
    | { readonly sequence: number; readonly eventLogId?: string | undefined }
    | undefined;
  const isCoveredByPage = (sequence: number, logId: string | undefined) =>
    pageInAttempt !== undefined &&
    pageInAttempt.eventLogId === logId &&
    sequence <= pageInAttempt.sequence;
  const applyItemLocked = Effect.fn("EnvironmentThreadState.applyItemLocked")(function* (
    item: OrchestrationV2ThreadStreamItem,
  ) {
    if (item.kind === "synchronized") {
      yield* Ref.set(awaitingCompletion, false);
      yield* SubscriptionRef.updateSome(state, (current) =>
        Option.isSome(current.data) &&
        current.status !== "deleted" &&
        (current.status !== "live" || current.unconfirmed === true) &&
        Option.isNone(current.error)
          ? Option.some({ ...current, status: "live" as const, unconfirmed: undefined })
          : Option.none(),
      );
      if (heldAbovePage !== undefined && heldAbovePage.resumedBy === attempt) {
        heldAbovePage = undefined;
        yield* queueSettled;
      }
      return;
    }

    if (item.kind === "snapshot") {
      yield* Ref.set(forceSnapshot, false);
      if (isCoveredByPage(item.snapshotSequence, eventLogId)) return;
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
      pageInAttempt = undefined;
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
          if (item.kind === "synchronized") {
            completes = true;
            // Set before the held items apply, so a save of them carries the id they came with.
            eventLogId = item.eventLogId ?? eventLogId;
          }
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
        yield* remember(items);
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
    const throughStart =
      range?.throughStart === true && !jumping && !fromGap && workAnchorId === undefined;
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
    if (!hasOlderHistory && deferredTurnAnchors.length === 0) return { _tag: "noop" };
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
    const markLoading =
      workAnchorId === undefined
        ? patchHistoryMeta((history) =>
            holdsPosition(history, requestCursor)
              ? { ...history, loading: true, error: null }
              : history,
          )
        : Effect.void;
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
          detach: detach || throughStart,
          throughStart: throughStart && fetchCursor === initialCursor,
          deferTurns,
          signer: dpopSigner,
          remoteAuthorization,
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient.value), Effect.result);
        // Transport errors carry the request URL and cursor; the fetch span keeps them.
        if (Result.isFailure(pageResult)) return yield* failLoad(HISTORY_LOAD_ERROR);
        const page = pageResult.success;
        if (workAnchorId !== undefined && expectsDeferredTurn && page.deferredTurn !== true) {
          yield* Ref.set(deferTurnsDisabled, true);
          const reloadResult = yield* snapshotLoader.load(preparedOption.value, threadId, {
            deferTurns: false,
            ...(historyGap ? { historyGap } : {}),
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
                eventLogId = reloadResult.snapshot.eventLogId;
                const history: ThreadHistoryMeta =
                  reloadResult.history !== undefined
                    ? historyMetaFromSnapshot({
                        ...reloadResult.snapshot,
                        ...reloadResult.history,
                      })
                    : EMPTY_THREAD_HISTORY_META;
                yield* setThread(reloadResult.snapshot.projection, { history });
                yield* remember();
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
          workAnchorId !== undefined || jumping || throughStart || closesGap
            ? null
            : nextEarlierHistoryContinuationBudget(page, continuationBudget);
        const keepPaging =
          workAnchorId !== undefined
            ? page.nextCursor !== null
            : page.detached !== true &&
              page.hasMoreHistory &&
              (throughStart ||
                (jumping
                  ? !page.items.some(({ item }) => reachesTarget(item))
                  : nextBudget !== null));
        if (keepPaging && (page.nextCursor === null || page.nextCursor === fetchCursor))
          return yield* failLoad(
            workAnchorId === undefined
              ? "History did not advance."
              : "Work history did not advance.",
          );
        held.push(page);
        if ((jumping || throughStart) && keepPaging && page.nextCursor !== null) {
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
            if (applied._tag === "loaded") yield* remember();
            return applied;
          }),
        );
        if (result._tag !== "loaded") return result;
        if (!keepPaging || page.nextCursor === null) return { _tag: "loaded" } as const;
        if (nextBudget !== null) continuationBudget = nextBudget;
        requestCursor = activeCursor = fetchCursor = page.nextCursor;
      }
    });
    return yield* Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (workAnchorId !== undefined) workLoads += 1;
        return markLoading;
      }),
      () => runLoad,
      (_, exit) => {
        if (workAnchorId !== undefined) workLoads -= 1;
        return Exit.hasInterrupts(exit)
          ? SubscriptionRef.update(state, (latest) => ({
              ...latest,
              history:
                workAnchorId !== undefined || snapshotGeneration !== startGeneration
                  ? latest.history
                  : requestCursor !== null
                    ? clearActiveHistoryLoading(requestCursor, latest.history)
                    : latest.history.historyCursor === null && latest.history.loading
                      ? { ...latest.history, loading: false }
                      : latest.history,
            }))
          : Effect.void;
      },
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
            yield* remember();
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
          if (projection !== saved.projection) yield* queuePersist({ ...saved, projection });
        }),
      );
    },
  );

  if (Option.isSome(historyController)) {
    const scope = yield* Scope.Scope;
    const registration = yield* historyController.value.register(environmentId, threadId, {
      loadEarlier: (throughEntryId, workAnchorId, range) => {
        const loading = Effect.forkIn(loadEarlier(throughEntryId, workAnchorId, range), scope);
        return range?.throughStart
          ? Effect.acquireUseRelease(loading, Fiber.join, Fiber.interrupt)
          : Effect.flatMap(loading, Fiber.join);
      },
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
  const forceSnapshot = yield* Ref.make(
    Option.exists(cachedThread, (thread) =>
      thread.subagents.some((subagent) => isOrchestrationV2WorkActive(subagent.status)),
    ),
  );
  const deltaResyncs = yield* Ref.make(0);
  const pendingDeltaResyncDelay = yield* Ref.make<Duration.Duration | undefined>(undefined);
  // Retries run several times a second, so a thread that never loaded keeps its error through
  // them instead of flickering back to loading. A new connection starts over.
  let attemptedSession: RpcSession | undefined;
  const markSynchronizing = Effect.fnUntraced(function* (session?: RpcSession) {
    const retrying = session !== undefined && session === attemptedSession;
    attemptedSession = session;
    if (yield* Ref.get(resumingLive)) return;
    yield* SubscriptionRef.update(state, (current) =>
      current.status === "deleted" ||
      (retrying && Option.isNone(current.data) && Option.isSome(current.error))
        ? current
        : { ...current, status: "synchronizing" as const, error: Option.none() },
    );
  });

  // The server learns who reads the thread from the subscription, which resumes from its cursor.
  // Leaving waits, so moving between screens of one thread does not resubscribe.
  let subscribedBackground: boolean | undefined;
  const viewingResubscriptions =
    viewers === undefined
      ? Stream.never
      : SubscriptionRef.changes(viewers).pipe(
          Stream.map((count) => count > 0),
          Stream.changes,
          Stream.switchMap((viewed) =>
            Stream.fromEffect(viewed ? Effect.void : Effect.sleep(VIEWER_LEAVE_DELAY)).pipe(
              Stream.as(viewed),
            ),
          ),
          Stream.filter((viewed) => viewed === subscribedBackground),
          Stream.tap(() =>
            Effect.flatMap(SubscriptionRef.get(state), (current) =>
              Ref.set(resumingLive, current.status === "live"),
            ),
          ),
        );

  yield* markSynchronizing();
  let defectRetries = 0;
  const backOffAfterDefect = Effect.suspend(() => {
    const retryDelay = subscriptionRetryDelay(THREAD_SUBSCRIPTION_RETRY_DELAY, defectRetries);
    defectRetries += 1;
    return setStreamError(new ThreadSyncError()).pipe(Effect.andThen(Effect.sleep(retryDelay)));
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
          yield* setStreamError(new ThreadSyncError());
          yield* Effect.sleep(deltaRetryDelay);
        }
        const current = yield* SubscriptionRef.get(state);
        // Imports can restore a deleted thread under its id. Check once per attempt
        // for an event-confirmed deletion, distinct from a cold open that got a 404.
        const recheckDeletion = current.status === "deleted" && httpMisses === 0;

        const config = yield* Effect.option(session.initialConfig);
        yield* Ref.set(awaitingCompletion, true);
        yield* markSynchronizing(session);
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
              allowDeferredTurns && !historyGap
                ? undefined
                : {
                    ...(historyGap ? { historyGap } : {}),
                    ...(allowDeferredTurns ? {} : { deferTurns: false }),
                  },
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
                  const { snapshotSequence, eventLogId: logId } = httpResult.snapshot;
                  if (isCoveredByPage(snapshotSequence, logId)) return;
                  yield* SubscriptionRef.set(lastSequence, httpResult.snapshot.snapshotSequence);
                  eventLogId = httpResult.snapshot.eventLogId;
                  const history: ThreadHistoryMeta =
                    httpResult.history !== undefined
                      ? historyMetaFromSnapshot({ ...httpResult.snapshot, ...httpResult.history })
                      : EMPTY_THREAD_HISTORY_META;
                  yield* setThread(httpResult.snapshot.projection, { history });
                  yield* remember();
                }),
              );
              break;
            }
            case "missing": {
              if (recheckDeletion) return yield* Effect.never;
              const pageArrived = yield* applyLock.withPermits(1)(
                Effect.suspend(() => {
                  if (pageInAttempt !== undefined) return Effect.succeed(true);
                  return (current.status === "deleted" ? Effect.void : setDeleted()).pipe(
                    Effect.as(false),
                  );
                }),
              );
              if (pageArrived) break;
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

            subscribedBackground =
              viewers !== undefined && SubscriptionRef.getUnsafe(viewers) === 0;
            const input = {
              threadId,
              ...(canResume ? { afterSequence: heldAbovePage?.sequence ?? sequence } : {}),
              ...(canResume && eventLogId !== undefined ? { eventLogId } : {}),
              requestCompletionMarker: true as const,
              ...(acceptBoundedSnapshot
                ? {
                    acceptBoundedSnapshot: true as const,
                    acceptDeferredWork: true as const,
                    ...(acceptDeferredTurns ? { acceptDeferredTurns: true as const } : {}),
                    acceptCompactTurnItems: true as const,
                    acceptCompactIds: true as const,
                    acceptPrunedOffWindowMessages: true as const,
                    ...(historyGap ? { acceptHistoryGap: true as const } : {}),
                  }
                : {}),
              acceptDedupedBodies: true as const,
              ...(acceptTextDeltas ? { acceptTextDeltas: true as const } : {}),
              acceptCompactItemBodies: true as const,
              ...(subscribedBackground ? { background: true as const } : {}),
            };
            attempt = input;
            if (heldAbovePage !== undefined) heldAbovePage.resumedBy = input;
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
            return yield* setStreamError(new ThreadSyncError());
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
          if (!retryOverHttp) yield* setStreamError(threadSyncError(cause));
        }),
        retryExpectedFailureAfter: THREAD_SUBSCRIPTION_RETRY_DELAY,
        resubscribe: foregroundResubscriptions.pipe(
          Stream.merge(viewingResubscriptions),
          Stream.merge(Stream.fromQueue(resubscribes)),
        ),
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
              ...safeErrorLogAttributes(Cause.squash(cause)),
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

  // Never touches the status or the subscription: a replay from the older cursor skips what the
  // page already holds, and only the socket can say that the thread is live.
  const loadPageWhileConnecting = Effect.fn("EnvironmentThreadState.loadPageWhileConnecting")(
    function* (prepared: PreparedConnection) {
      // A loopback socket opens as fast as a page loads. A private address can be a distant VPN.
      if (
        prepared.target._tag !== "SshConnectionTarget" &&
        directAddressKind(new URL(prepared.httpBaseUrl).hostname) === "loopback"
      ) {
        return;
      }
      // Installing a page would drop the older ones the user loaded, so do not ask for it.
      const held = yield* SubscriptionRef.get(state);
      if (held.status === "deleted" || held.history.expanded) return;
      const deferTurns = !(yield* Ref.get(deferTurnsDisabled));
      const load = snapshotLoader
        .load(prepared, threadId, {
          ...(historyGap ? { historyGap } : {}),
          ...(deferTurns ? {} : { deferTurns: false }),
        })
        .pipe(Effect.filterOrFail((result) => result._tag === "present"));
      // Beside a silent session, pooled HTTP connections are often dead too.
      const waits = Option.isSome(yield* SubscriptionRef.get(supervisor.session))
        ? PAGE_REQUEST_DELAYS_BESIDE_SILENT_SESSION
        : [Duration.zero];
      const loaded = yield* Effect.raceAll(
        waits.map((wait) => Effect.sleep(wait).pipe(Effect.andThen(load))),
      ).pipe(Effect.option);
      if (Option.isNone(loaded) || loaded.value.history === undefined) return;
      const { snapshot } = loaded.value;
      const history = historyMetaFromSnapshot({ ...snapshot, ...loaded.value.history });
      yield* applyLock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          if (
            current.status === "deleted" ||
            current.history.expanded ||
            current.history.loading ||
            workLoads > 0
          ) {
            return;
          }
          const cursor = yield* SubscriptionRef.get(lastSequence);
          const held = Option.getOrUndefined(current.data);
          if (
            held !== undefined &&
            (eventLogId !== snapshot.eventLogId || snapshot.snapshotSequence <= cursor)
          ) {
            return;
          }
          const above = heldRowsAbovePage(
            held?.visibleTurnItems ?? [],
            snapshot.projection.visibleTurnItems,
            history.gaps,
          );
          // The resume from the cursor brings the new rows without dropping these.
          if (above === null) return;
          const page = { data: snapshot.projection, history };
          const joined =
            held === undefined || above.length === 0
              ? undefined
              : keepHeldRowsAbovePage({ data: held, history: current.history }, above, page);
          yield* SubscriptionRef.set(lastSequence, snapshot.snapshotSequence);
          eventLogId = snapshot.eventLogId;
          if (joined === undefined) {
            heldAbovePage = undefined;
            pageInAttempt = { sequence: snapshot.snapshotSequence, eventLogId };
            // The page is the snapshot that a forced attempt would ask the socket for.
            yield* Ref.set(forceSnapshot, false);
          } else {
            heldAbovePage = { sequence: heldAbovePage?.sequence ?? cursor, ids: joined.heldIds };
          }
          const next = joined ?? page;
          yield* SubscriptionRef.update(state, (latest) => {
            snapshotGeneration += 1;
            return {
              ...latest,
              data: Option.some(next.data),
              error: Option.isNone(latest.data) ? Option.none() : latest.error,
              history: next.history,
              sequence: snapshot.snapshotSequence,
            };
          });
          yield* remember();
          yield* queueSettled;
          // A session that answers after all is not replaced, so it must resume for the rows above.
          if (
            joined !== undefined &&
            Option.isSome(yield* SubscriptionRef.get(supervisor.session))
          ) {
            yield* Queue.offer(resubscribes, undefined);
          }
        }).pipe(Effect.uninterruptible),
      );
    },
  );
  if (supervisor.connecting !== undefined && canLoadHistory) {
    yield* SubscriptionRef.changes(supervisor.connecting).pipe(
      Stream.changesWith(
        (left, right) =>
          Option.getOrUndefined(left)?.httpBaseUrl === Option.getOrUndefined(right)?.httpBaseUrl,
      ),
      Stream.switchMap(
        Option.match({
          onNone: () => Stream.empty,
          onSome: (prepared) => Stream.fromEffectDrain(loadPageWhileConnecting(prepared)),
        }),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }

  return state;
});

/**
 * Every open thread's live state, synced once per thread and shared by everyone reading it.
 * The sync starts with the first reader and stops as soon as the last one leaves; its resume
 * snapshot outlives it for the thread snapshot idle TTL, so a warm return paints at once and
 * catches up from its cursor.
 */
export class EnvironmentThreads extends Context.Service<
  EnvironmentThreads,
  {
    /**
     * With onlyIfOpen, leave an unopened thread alone and return an empty stream. With background,
     * keep the thread open without telling the server that somebody reads it.
     */
    readonly changes: (
      ref: ScopedThreadRef,
      options?: { readonly onlyIfOpen?: boolean; readonly background?: boolean },
    ) => Stream.Stream<EnvironmentThreadState>;
    /**
     * Loads the open thread's earlier history, or with `workAnchorId` that fold's deferred work
     * pages; through `throughEntryId`, loads until that entry. `detach` takes a far-back target's
     * page alone, leaving a gap, and `gapSeamItemId` fills the gap before that row. A thread
     * nobody reads is a noop.
     */
    readonly loadEarlier: (
      ref: ScopedThreadRef,
      options?: {
        readonly throughEntryId?: string | undefined;
        readonly workAnchorId?: string | undefined;
        readonly detach?: boolean | undefined;
        readonly gapSeamItemId?: string | undefined;
        readonly runId?: RunId | null | undefined;
        readonly throughStart?: boolean | undefined;
      },
    ) => Effect.Effect<ThreadHistoryController.ThreadHistoryLoadEarlierResult>;
    /** Asks the server about the open thread's pending background items and settles them. */
    readonly reconcilePendingWork: (ref: ScopedThreadRef) => Effect.Effect<void>;
    /**
     * Saves the latest page of a thread nobody is reading, and moves a resume snapshot left
     * within the TTL up to it, so the next open paints the finished turn even offline. A thread
     * someone reads is skipped: that reader saves without a sequence check when it leaves.
     * Failures are logged.
     */
    readonly saveLatestPage: (ref: ScopedThreadRef) => Effect.Effect<void>;
    /**
     * Removes the saved copy of a thread its environment deleted. A reader that leaves before its
     * own delete event arrives does not save the thread again.
     */
    readonly forget: (ref: ScopedThreadRef, deletedAt: number) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/state/environmentThreads") {}

// Covers a slow phone's launch. After this the thread's fibers take their turn like any other.
const FIRST_THREAD_LIMIT_MS = 10_000;

/** Runs one sync's fibers ahead of other work until `end`. */
export interface FirstSyncScheduler {
  readonly scheduler: Scheduler.Scheduler;
  readonly end: () => void;
}

let firstThread:
  | {
      readonly key: string;
      readonly until: number;
      readonly makeScheduler: (limitMs: number) => FirstSyncScheduler;
    }
  | undefined;

/**
 * For the thread a launch opens, on a client whose fibers wait behind renders: the next
 * sync of that thread runs on a scheduler from `makeScheduler` until the thread is current or fails.
 */
export const syncThreadFirst = (
  ref: ScopedThreadRef,
  makeScheduler: (limitMs: number) => FirstSyncScheduler,
): void => {
  firstThread = {
    key: threadKey(ref),
    until: performance.now() + FIRST_THREAD_LIMIT_MS,
    makeScheduler,
  };
};

const takeFirstScheduler = (key: string) => {
  if (firstThread?.key !== key) return undefined;
  const { makeScheduler, until } = firstThread;
  firstThread = undefined;
  const left = until - performance.now();
  return left > 0 ? makeScheduler(left) : undefined;
};

const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const historyController = yield* Effect.serviceOption(
    ThreadHistoryController.ThreadHistoryController,
  );
  const cache = yield* Persistence.EnvironmentCacheStore;
  const snapshotLoader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
  const historyGap = yield* ClientCapabilities.TimelineHistoryGaps;
  const activeResumes = new Map<EnvironmentIdType, Map<string, ThreadResumeCache>>();
  // Each sync's end, saving on the way out included. A thread can reopen before the last one ends.
  const activeSyncs = new Map<string, Set<Deferred.Deferred<void>>>();
  // Threads whose latest page is loading. A deletion takes its thread out, which drops the page.
  const loadingPages = new Set<string>();
  // Keyed like the live syncs, and held by each one, so it lives the idle TTL past the last.
  const resumes = yield* RcMap.make({
    lookup: (key: string) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const { environmentId } = parseThreadKey(key);
          const cache: ThreadResumeCache = { snapshot: undefined, owner: undefined };
          let entries = activeResumes.get(environmentId);
          if (entries === undefined) {
            entries = new Map();
            activeResumes.set(environmentId, entries);
          }
          entries.set(key, cache);
          return cache;
        }),
        (cache) =>
          Effect.sync(() => {
            const { environmentId } = parseThreadKey(key);
            const entries = activeResumes.get(environmentId);
            if (entries === undefined || entries.get(key) !== cache) return;
            entries.delete(key);
            if (entries.size === 0) activeResumes.delete(environmentId);
          }),
      ),
    idleTimeToLive: THREAD_SNAPSHOT_IDLE_TTL_MS,
  });
  // Clear idle resume snapshots on explicit removal when no live thread sync owns them;
  // mounted thread syncs clear their own resume after stopping inside `onRemoved`.
  yield* removedEnvironmentIds(registry).pipe(
    Stream.runForEach((environmentId) =>
      Effect.sync(() => {
        for (const [key, cache] of activeResumes.get(environmentId) ?? []) {
          if (activeSyncs.has(key)) continue;
          cache.snapshot = undefined;
          cache.owner = undefined;
        }
      }),
    ),
    Effect.forkScoped,
  );
  const states = yield* RcMap.make({
    lookup: Effect.fn("EnvironmentThreads.sync")(function* (key: string) {
      const { environmentId, threadId } = parseThreadKey(key);
      const resume = yield* RcMap.get(resumes, key);
      // A restored backup can bring a deleted thread back under lower sequences, so a new reader
      // inherits neither the deletion nor the page it kept from being saved.
      if (resume.deletedAt !== undefined) {
        resume.deletedAt = undefined;
        resume.snapshot = undefined;
        resume.owner = undefined;
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const ended = Deferred.makeUnsafe<void>();
          activeSyncs.set(key, (activeSyncs.get(key) ?? new Set()).add(ended));
          return ended;
        }),
        (ended) => {
          const syncs = activeSyncs.get(key);
          syncs?.delete(ended);
          if (syncs?.size === 0) activeSyncs.delete(key);
          return Deferred.succeed(ended, undefined);
        },
      );
      const state = yield* SubscriptionRef.make(
        resume.snapshot === undefined
          ? EMPTY_ENVIRONMENT_THREAD_STATE
          : cachedThreadState(resume.snapshot.state),
      );
      const viewers = yield* SubscriptionRef.make(0);
      const started = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(started, undefined));
      const first = takeFirstScheduler(key);
      const follow = followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          makeEnvironmentThreadState(threadId, resume, viewers).pipe(
            Effect.map(SubscriptionRef.changes),
          ),
        ),
        {
          onRemoved: Stream.fromEffect(
            Effect.sync(() => {
              resume.snapshot = undefined;
              resume.owner = undefined;
              return EMPTY_ENVIRONMENT_THREAD_STATE;
            }),
          ),
        },
      ).pipe(
        Stream.runForEach((next) => {
          if (
            first !== undefined &&
            ((next.status === "live" && next.unconfirmed !== true) ||
              next.status === "deleted" ||
              Option.isSome(next.error))
          ) {
            first.end();
          }
          return SubscriptionRef.set(state, next).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
          );
        }),
      );
      if (first === undefined) yield* Effect.forkScoped(follow);
      else {
        yield* Effect.addFinalizer(() => Effect.sync(first.end));
        // A fork starts on its parent's scheduler, so this one yields on its own first.
        yield* Effect.yieldNow.pipe(
          Effect.andThen(follow),
          Effect.provideService(Scheduler.Scheduler, first.scheduler),
          Effect.forkScoped({ startImmediately: true }),
        );
      }
      return { state, viewers, started };
    }),
    // A thread's subscription and its large projection go when its last reader leaves.
    idleTimeToLive: 0,
  });
  return EnvironmentThreads.of({
    changes: (ref, options) => {
      const key = threadKey(ref);
      if (!options?.onlyIfOpen)
        return Stream.unwrap(
          Effect.gen(function* () {
            const { state, viewers } = yield* RcMap.get(states, key);
            if (!options?.background)
              yield* Effect.acquireRelease(
                SubscriptionRef.update(viewers, (count) => count + 1),
                () => SubscriptionRef.update(viewers, (count) => count - 1),
              );
            return SubscriptionRef.changes(state);
          }),
        );
      return Stream.unwrap(
        Effect.map(
          RcMap.getOption(states, key),
          Option.match({
            onNone: () => Stream.empty,
            onSome: ({ state }) => SubscriptionRef.changes(state),
          }),
        ),
      );
    },
    loadEarlier: Effect.fn("EnvironmentThreads.loadEarlier")(function* (ref, options) {
      if (Option.isNone(historyController)) return { _tag: "noop" } as const;
      // A thread kept in memory shows before its sync registers the history loader. Wait without
      // holding the sync open, so a reader that leaves still ends it.
      const open = yield* Effect.scoped(RcMap.getOption(states, threadKey(ref)));
      if (Option.isSome(open)) yield* Deferred.await(open.value.started);
      return yield* historyController.value.loadEarlier(
        ref.environmentId,
        ref.threadId,
        options?.throughEntryId,
        options?.workAnchorId,
        options?.detach === undefined &&
          options?.gapSeamItemId === undefined &&
          options?.runId === undefined &&
          options?.throughStart === undefined
          ? undefined
          : {
              ...(options.detach === undefined ? {} : { detach: options.detach }),
              ...(options.gapSeamItemId === undefined
                ? {}
                : { gapSeamItemId: options.gapSeamItemId }),
              ...(options.runId === undefined ? {} : { runId: options.runId }),
              ...(options.throughStart === undefined ? {} : { throughStart: options.throughStart }),
            },
      );
    }),
    reconcilePendingWork: Effect.fn("EnvironmentThreads.reconcilePendingWork")(function* (ref) {
      if (Option.isNone(historyController)) return;
      yield* historyController.value.reconcilePendingWork(ref.environmentId, ref.threadId);
    }),
    saveLatestPage: Effect.fn("EnvironmentThreads.saveLatestPage")(function* (ref) {
      const key = threadKey(ref);
      const resume = () => activeResumes.get(ref.environmentId)?.get(key);
      const unread = () =>
        !activeSyncs.has(key) &&
        loadingPages.has(key) &&
        resume()?.snapshot?.state.status !== "deleted" &&
        SubscriptionRef.getUnsafe(registry.entries).has(ref.environmentId);
      // Without the history controller a client cannot page past a saved bounded window.
      if (Option.isNone(historyController) || (yield* RcMap.has(states, key))) return;
      yield* Effect.acquireRelease(
        Effect.sync(() => loadingPages.add(key)),
        () => Effect.sync(() => loadingPages.delete(key)),
      );
      // A reader that just left may still be saving the unfinished turn.
      yield* Effect.forEach([...(activeSyncs.get(key) ?? [])], Deferred.await);
      if (!unread()) return;
      yield* registry
        .run(
          ref.environmentId,
          saveLatestThreadPage(ref.threadId, unread, { cache, snapshotLoader, historyGap }),
        )
        .pipe(
          Effect.flatMap(
            Effect.fnUntraced(function* (page) {
              const held = resume();
              if (held?.snapshot === undefined || !unread()) return;
              // The store refuses a page that another tab already saved; read that copy instead.
              const stored =
                page ??
                Option.getOrUndefined(yield* cache.loadThread(ref.environmentId, ref.threadId));
              if (stored !== undefined && unread()) advanceResume(held, stored);
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not save the thread's latest page.").pipe(
              Effect.annotateLogs({ ...ref, ...safeErrorLogAttributes(error) }),
            ),
          ),
        );
    }, Effect.scoped),
    forget: Effect.fn("EnvironmentThreads.forget")(function* (ref, deletedAt) {
      const key = threadKey(ref);
      loadingPages.delete(key);
      const resume = yield* RcMap.get(resumes, key);
      resume.deletedAt = deletedAt;
      yield* cache
        .removeThread(ref.environmentId, ref.threadId)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not remove the deleted thread's saved copy.").pipe(
              Effect.annotateLogs({ ...ref, ...safeErrorLogAttributes(error) }),
            ),
          ),
        );
    }, Effect.scoped),
  });
});

export const layer = Layer.effect(EnvironmentThreads, make);
