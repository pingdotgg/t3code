import {
  EnvironmentAuthorizationError,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ProjectedTurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { recordServerClock, toServerClock } from "../clock.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
  decodeOrDiscardOrchestrationCache,
} from "../platform/orchestrationCache.ts";
import * as RpcSession from "../rpc/session.ts";
import { v2MessageRow, v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { onThreadRequestsResolved, type ThreadRequestsResolved } from "./threadRequests.ts";
import {
  EMPTY_THREAD_HISTORY_META,
  MAX_AUTO_CONTINUE_HISTORY_BYTES,
  MAX_AUTO_CONTINUE_HISTORY_PAGES,
} from "./threadHistoryMerge.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  makeEnvironmentThreadState,
  type EnvironmentThreadState,
  type ThreadSnapshotLoadResult,
} from "./threads.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const THREAD_ID = v2ThreadId;
const CACHED_SNAPSHOT_SEQUENCE = 7;
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};
const BASE_PROJECTION: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, title: "Cached thread" },
};

const TEST_DEFECT = { defect: "Malformed snapshot" } as const;
const decodeProjectedTurnItem = Schema.decodeEffect(
  Schema.toCodecJson(OrchestrationV2ProjectedTurnItem),
);

type TestThreadInput = OrchestrationV2ThreadStreamItem | Error | typeof TEST_DEFECT;

function testSession(
  client: WsRpcProtocolClient,
  initialConfig: Effect.Effect<object> = Effect.succeed({}),
): RpcSession.RpcSession {
  return {
    client,
    initialConfig: initialConfig as never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

function awaitThreadState(
  observed: Queue.Queue<EnvironmentThreadState>,
  predicate: (state: EnvironmentThreadState) => boolean,
) {
  return Queue.take(observed).pipe(
    Effect.repeat({
      until: predicate,
    }),
  );
}

const makeHarness = Effect.fn("TestEnvironmentThreads.makeHarness")(function* (options?: {
  readonly cached?: OrchestrationV2ThreadProjection;
  readonly cachedHistory?: {
    readonly historyCursor: string | null;
    readonly hasMoreHistory: boolean;
    readonly latestLocalTurnOrdinal?: number | null;
  };
  readonly httpSnapshot?: ThreadSnapshotLoadResult;
  /** Answers per load call; the last one repeats. Overrides `httpSnapshot`. */
  readonly httpSnapshots?: readonly ThreadSnapshotLoadResult[];
  /** The test sends the completion marker itself instead of the fake server sending it first. */
  readonly completionMarker?: boolean;
  readonly resumeCache?: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]>;
  readonly loadCached?: ReturnType<Persistence.EnvironmentCacheStore["Service"]["loadThread"]>;
  readonly readBootSyncCursorSync?: Persistence.EnvironmentCacheStore["Service"]["readBootSyncCursorSync"];
  readonly leaseVerified?: PubSub.PubSub<RpcSession.RpcSession>;
  readonly saveThread?: Persistence.EnvironmentCacheStore["Service"]["saveThread"];
  readonly historyPaging?: "enabled" | "no-http" | "no-controller";
  readonly socketSnapshots?: true;
  readonly initialConfig?: Effect.Effect<object>;
  readonly historyHttpClient?: HttpClient.HttpClient;
  readonly getTurnItem?: (input: {
    readonly itemId: TurnItemId;
  }) => Effect.Effect<{ readonly item: OrchestrationV2TurnItem | null }>;
  readonly streamFor?: (
    subscription: number,
  ) => Stream.Stream<OrchestrationV2ThreadStreamItem> | undefined;
}) {
  const inputs = yield* Queue.unbounded<TestThreadInput>();
  const observed = yield* Queue.unbounded<EnvironmentThreadState>();
  const latest = yield* Ref.make<EnvironmentThreadState>(EMPTY_ENVIRONMENT_THREAD_STATE);
  const retryCount = yield* Ref.make(0);
  const subscriptionCount = yield* SubscriptionRef.make(0);
  const loaderCalls = yield* Ref.make(0);
  const lastSubscribeAfterSequence = yield* Ref.make<number | undefined>(undefined);
  const lastRequestCompletionMarker = yield* Ref.make(false);
  const lastAcceptBoundedSnapshot = yield* Ref.make<true | undefined>(undefined);
  const lastAcceptCompactTurnItems = yield* Ref.make<true | undefined>(undefined);
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const savedThreads = yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>>([]);
  const removedThreads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>(
    AVAILABLE_CONNECTION_STATE,
  );
  const streamFrom = (queue: Queue.Queue<TestThreadInput>) =>
    Stream.fromQueue(queue).pipe(
      Stream.mapEffect((input) =>
        input === TEST_DEFECT
          ? Effect.die(input)
          : input instanceof Error
            ? Effect.fail(input)
            : Effect.succeed(input),
      ),
    );
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
      readonly afterSequence?: number;
      readonly requestCompletionMarker?: true;
      readonly acceptBoundedSnapshot?: true;
      readonly acceptCompactTurnItems?: true;
    }) =>
      Stream.unwrap(
        Effect.all([
          Ref.set(lastSubscribeAfterSequence, input.afterSequence),
          Ref.set(lastRequestCompletionMarker, input.requestCompletionMarker === true),
          Ref.set(lastAcceptBoundedSnapshot, input.acceptBoundedSnapshot),
          Ref.set(lastAcceptCompactTurnItems, input.acceptCompactTurnItems),
        ]).pipe(
          Effect.andThen(SubscriptionRef.updateAndGet(subscriptionCount, (count) => count + 1)),
          Effect.map(
            (count) =>
              options?.streamFor?.(count) ??
              (options?.completionMarker === true
                ? streamFrom(inputs)
                : Stream.concat(Stream.make(synchronized()), streamFrom(inputs))),
          ),
        ),
      ),
    [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input: { readonly itemId: TurnItemId }) =>
      options?.getTurnItem?.(input) ?? Effect.die("Unexpected getTurnItem request"),
  } as unknown as WsRpcProtocolClient;
  const sessionConfig =
    options?.initialConfig ??
    Effect.succeed(options?.socketSnapshots ? { threadSnapshotPagination: true } : {});
  const supervisorSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.some(testSession(client, sessionConfig)),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
    Option.some(PREPARED),
  );
  const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
    load: (_prepared, threadId) =>
      Ref.updateAndGet(loaderCalls, (count) => count + 1).pipe(
        Effect.map((count) =>
          threadId === THREAD_ID
            ? (options?.httpSnapshots?.[Math.min(count, options.httpSnapshots.length) - 1] ??
              options?.httpSnapshot ??
              ({ _tag: "unavailable" } satisfies ThreadSnapshotLoadResult))
            : ({ _tag: "unavailable" } satisfies ThreadSnapshotLoadResult),
        ),
      ),
  });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: supervisorState,
    session: supervisorSession,
    prepared,
    ...(options?.leaseVerified === undefined
      ? {}
      : { leaseVerified: Stream.fromPubSub(options.leaseVerified) }),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    ...(options?.readBootSyncCursorSync === undefined
      ? {}
      : { readBootSyncCursorSync: options.readBootSyncCursorSync }),
    loadThread: (_environmentId, threadId) =>
      options?.loadCached ??
      Effect.succeed(
        threadId === THREAD_ID && options?.cached !== undefined
          ? Option.some({
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: options.cached,
              ...(options.cachedHistory === undefined
                ? {}
                : {
                    historyCursor: options.cachedHistory.historyCursor,
                    hasMoreHistory: options.cachedHistory.hasMoreHistory,
                    ...(options.cachedHistory.latestLocalTurnOrdinal === undefined
                      ? {}
                      : {
                          latestLocalTurnOrdinal: options.cachedHistory.latestLocalTurnOrdinal,
                        }),
                  }),
            })
          : Option.none(),
      ),
    saveThread: (environmentId, thread) =>
      Ref.update(savedThreads, (current) => [...current, thread]).pipe(
        Effect.andThen(options?.saveThread?.(environmentId, thread) ?? Effect.void),
      ),
    removeThread: (_environmentId, threadId) =>
      Ref.update(removedThreads, (current) => [...current, threadId]),
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  let makeThreadState = makeEnvironmentThreadState(THREAD_ID, options?.resumeCache).pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
    Effect.provideService(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
    Effect.provideService(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
    ),
  );
  if (options?.historyPaging !== "no-http") {
    makeThreadState = makeThreadState.pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        options?.historyHttpClient ??
          HttpClient.make(() => Effect.die("Unexpected history HTTP request")),
      ),
    );
  }
  const historyController = yield* ThreadHistoryController.ThreadHistoryController.pipe(
    Effect.provide(ThreadHistoryController.layer),
  );
  if (options?.historyPaging !== "no-controller") {
    makeThreadState = makeThreadState.pipe(
      Effect.provideService(ThreadHistoryController.ThreadHistoryController, historyController),
    );
  }
  const threadState = yield* makeThreadState;
  yield* SubscriptionRef.changes(threadState).pipe(
    Stream.runForEach((state) =>
      Ref.set(latest, state).pipe(Effect.andThen(Queue.offer(observed, state))),
    ),
    Effect.forkScoped,
  );

  return {
    threadState,
    loadWork: (anchorId: string) =>
      historyController.loadEarlier(TARGET.environmentId, THREAD_ID, undefined, anchorId),
    loadEarlier: (
      throughEntryId?: string,
      range?: { readonly detach?: boolean; readonly gapSeamItemId?: string },
    ) =>
      historyController.loadEarlier(
        TARGET.environmentId,
        THREAD_ID,
        throughEntryId,
        undefined,
        range,
      ),
    reconcilePendingWork: historyController.reconcilePendingWork(TARGET.environmentId, THREAD_ID),
    inputs,
    observed,
    latest,
    retryCount,
    subscriptionCount,
    loaderCalls,
    lastSubscribeAfterSequence,
    lastRequestCompletionMarker,
    lastAcceptBoundedSnapshot,
    lastAcceptCompactTurnItems,
    supervisorState,
    supervisorSession,
    savedThreads,
    removedThreads,
    wakeups,
    replaceSession: SubscriptionRef.set(
      supervisorSession,
      Option.some(testSession(client, sessionConfig)),
    ),
  };
});

const awaitSubscriptionCount = (
  harness: { readonly subscriptionCount: SubscriptionRef.SubscriptionRef<number> },
  count: number,
) =>
  SubscriptionRef.changes(harness.subscriptionCount).pipe(
    Stream.filter((current) => current >= count),
    Stream.runHead,
  );

const snapshot = (
  projection: OrchestrationV2ThreadProjection,
  snapshotSequence = 1,
): Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "snapshot" }> => ({
  kind: "snapshot",
  snapshotSequence,
  projection,
});

const synchronized = (): OrchestrationV2ThreadStreamItem => ({ kind: "synchronized" });

const PENDING_QUESTION = {
  id: RuntimeRequestId.make("question"),
  nodeId: NodeId.make("question-node"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input" as const,
  status: "pending" as const,
  responseCapability: { type: "message" as const },
  createdAt: v2Now,
  resolvedAt: null,
};

const QUESTION_CARD: OrchestrationV2TurnItem = {
  id: TurnItemId.make("question-card"),
  threadId: THREAD_ID,
  runId: null,
  nodeId: PENDING_QUESTION.nodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running",
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
  type: "user_input_request",
  requestId: PENDING_QUESTION.id,
  questions: [{ id: "scope", header: "Scope", question: "Which scope?", options: [] }],
};

const PROJECTION_WITH_QUESTION = {
  ...BASE_PROJECTION,
  runtimeRequests: [PENDING_QUESTION],
  turnItems: [QUESTION_CARD],
};

const questionResolved = (sequence: number): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: {
    id: EventId.make("event-request"),
    type: "runtime-request.updated",
    threadId: THREAD_ID,
    occurredAt: v2Now,
    payload: { ...PENDING_QUESTION, status: "resolved", resolvedAt: v2Now },
  },
});

const titleUpdated = (title: string, sequence = 2): OrchestrationV2ThreadStreamItem => {
  const occurredAt = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
  return {
    kind: "event",
    sequence,
    event: {
      id: EventId.make("event-title"),
      type: "thread.metadata-updated",
      threadId: THREAD_ID,
      occurredAt,
      payload: { ...v2Projection.thread, title, updatedAt: occurredAt },
    },
  };
};

const deleted = (sequence = 3): OrchestrationV2ThreadStreamItem => {
  const occurredAt = DateTime.makeUnsafe("2026-06-20T02:00:00.000Z");
  return {
    kind: "event",
    sequence,
    event: {
      id: EventId.make("event-deleted"),
      type: "thread.deleted",
      threadId: THREAD_ID,
      occurredAt,
      payload: { ...v2Projection.thread, updatedAt: occurredAt, deletedAt: occurredAt },
    },
  };
};

describe("EnvironmentThreads", () => {
  it.effect.each(["disk", "retained"] as const)(
    "shows a delivered queued message that an older %s cache hid",
    (cacheKind) =>
      Effect.gen(function* () {
        // The former rule hid the queued message of a started run that a restart cancelled.
        const runId = RunId.make("run-cancelled-after-start");
        const later = v2MessageRow("Later input", 2);
        const delivered = {
          ...v2MessageRow("Delivered before restart", 1).item,
          runId,
          inputIntent: "queued_turn",
        } as OrchestrationV2TurnItem;
        const projection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          runs: [
            {
              id: runId,
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
              modelSelection: BASE_PROJECTION.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("Delivered before restart"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "cancelled",
              requestedAt: v2Now,
              startedAt: v2Now,
              completedAt: v2Now,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          turnItems: [delivered, later.item],
          visibleTurnItems: [later],
        };
        const h = yield* makeHarness({
          loadCached: Effect.succeedSome({
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection,
          }),
          ...(cacheKind === "retained"
            ? {
                resumeCache: {
                  owner: undefined,
                  snapshot: {
                    state: {
                      ...EMPTY_ENVIRONMENT_THREAD_STATE,
                      data: Option.some(projection),
                      status: "live",
                    },
                    sequence: CACHED_SNAPSHOT_SEQUENCE,
                    persisted: true,
                  },
                },
              }
            : {}),
          completionMarker: true,
        });
        yield* Queue.offer(h.inputs, synchronized());
        const state = yield* awaitThreadState(h.observed, (value) => value.status === "live");
        expect(
          Option.getOrThrow(state.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([delivered.id, later.sourceItemId]);
        expect(yield* Ref.get(h.loaderCalls)).toBe(0);
      }),
  );

  it.effect.each([
    ["disk", false],
    ["retained", false],
    ["disk", true],
    ["retained", true],
  ] as const)(
    "recovers a %s cache only when its pending question card is missing: %s",
    ([cacheKind, hasCard]) =>
      Effect.gen(function* () {
        const projection = {
          ...PROJECTION_WITH_QUESTION,
          turnItems: hasCard ? [QUESTION_CARD] : [],
        };
        const schema = Schema.fromJsonString(StoredOrchestrationThreadSnapshot);
        const encoded = yield* Schema.encodeEffect(schema)({
          schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
          environmentId: TARGET.environmentId,
          threadId: THREAD_ID,
          snapshot: { snapshotSequence: CACHED_SNAPSHOT_SEQUENCE, projection },
        });
        const stored = yield* Schema.decodeEffect(schema)(encoded);
        const h = yield* makeHarness({
          loadCached: Effect.succeedSome(stored.snapshot),
          ...(cacheKind === "retained"
            ? {
                resumeCache: {
                  owner: undefined,
                  snapshot: {
                    state: {
                      ...EMPTY_ENVIRONMENT_THREAD_STATE,
                      data: Option.some(projection),
                      status: "live",
                    },
                    sequence: CACHED_SNAPSHOT_SEQUENCE,
                    persisted: true,
                  },
                },
              }
            : {}),
          httpSnapshot: {
            _tag: "present",
            snapshot: {
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: PROJECTION_WITH_QUESTION,
            },
          },
          completionMarker: true,
        });
        yield* Queue.offer(h.inputs, synchronized());
        const state = yield* awaitThreadState(h.observed, (value) => value.status === "live");
        expect(yield* Ref.get(h.loaderCalls)).toBe(hasCard ? 0 : 1);
        expect(Option.getOrThrow(state.data)).toEqual(PROJECTION_WITH_QUESTION);
        expect(yield* Ref.get(h.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
      }),
  );

  it.effect("discards an oversized version-4 cache and requests a fresh bounded snapshot", () =>
    Effect.gen(function* () {
      const item: OrchestrationV2TurnItem = {
        id: TurnItemId.make("old-unbounded-cache-item"),
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: BASE_PROJECTION.updatedAt,
        completedAt: BASE_PROJECTION.updatedAt,
        updatedAt: BASE_PROJECTION.updatedAt,
        type: "system_notice",
        message: "x".repeat(1_100_000),
      };
      const schema = Schema.fromJsonString(StoredOrchestrationThreadSnapshot);
      const encoded = yield* Schema.encodeEffect(schema)({
        schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        environmentId: TARGET.environmentId,
        threadId: THREAD_ID,
        snapshot: {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: { ...BASE_PROJECTION, turnItems: [item] },
        },
      });
      const stale = encoded.replace(
        `"schemaVersion":${ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION}`,
        '"schemaVersion":4',
      );
      let discarded = false;
      const h = yield* makeHarness({
        loadCached: decodeOrDiscardOrchestrationCache(
          Schema.decodeEffect(schema)(stale).pipe(
            Effect.map((stored) => Option.some(stored.snapshot)),
          ),
          Effect.sync(() => {
            discarded = true;
          }),
        ),
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: CACHED_SNAPSHOT_SEQUENCE, projection: BASE_PROJECTION },
          history: { historyCursor: "fresh-bounded-cursor", hasMoreHistory: true },
        },
      });
      const state = yield* awaitThreadState(h.observed, (value) => value.status === "live");
      expect(discarded).toBe(true);
      expect(yield* Ref.get(h.loaderCalls)).toBe(1);
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(state.history.historyCursor).toBe("fresh-bounded-cursor");
      expect(state.history.hasMoreHistory).toBe(true);
    }),
  );

  it.effect.each(["read failure", "cache miss"] as const)(
    "loads the server thread after a %s",
    (scenario) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          loadCached:
            scenario === "cache miss"
              ? Effect.succeedNone
              : Effect.fail(
                  new Persistence.ConnectionPersistenceError({
                    operation: "load-thread",
                    message: "The database connection is closing.",
                  }),
                ),
          httpSnapshot: {
            _tag: "present",
            snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION },
          },
        });

        const state = yield* awaitThreadState(h.observed, (value) => value.status === "live");
        expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
        expect(yield* Ref.get(h.loaderCalls)).toBe(1);
        expect(yield* SubscriptionRef.get(h.subscriptionCount)).toBe(1);
      }),
  );

  it.effect("flushes newer data after an older background write completes", () =>
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const saved = yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeHarness({
            cached: BASE_PROJECTION,
            saveThread: (_environmentId, snapshot) =>
              snapshot.snapshotSequence === 8
                ? Deferred.succeed(writing, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(Deferred.succeed(written, undefined)),
                  )
                : Effect.void,
          });
          yield* Queue.offer(h.inputs, titleUpdated("First update", 8));
          yield* awaitThreadState(
            h.observed,
            (value) => Option.getOrNull(value.data)?.thread.title === "First update",
          );
          yield* TestClock.adjust("500 millis");
          yield* Deferred.await(writing);
          yield* Queue.offer(h.inputs, titleUpdated("Newer update", 9));
          yield* awaitThreadState(
            h.observed,
            (value) => Option.getOrNull(value.data)?.thread.title === "Newer update",
          );
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(written);
          return h.savedThreads;
        }),
      );
      expect(
        (yield* Ref.get(saved)).map((snapshot) => [
          snapshot.snapshotSequence,
          snapshot.projection.thread.title,
        ]),
      ).toEqual([
        [8, "First update"],
        [9, "Newer update"],
      ]);
    }),
  );

  it.effect("does not resume past a canceled event whose data was not applied", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const first = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: {
            projection: BASE_PROJECTION,
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          },
        },
        resumeCache,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* awaitThreadState(first.observed, (value) => value.status === "live");
      const applying = yield* Deferred.make<void>();
      const update = titleUpdated("Not applied", 8);
      if (update.kind !== "event") return yield* Effect.die("Expected an event");
      let sequenceReads = 0;
      Object.defineProperty(update, "sequence", {
        get: () => {
          if (++sequenceReads === 2) Deferred.doneUnsafe(applying, Exit.void);
          return 8;
        },
      });
      yield* first.threadState.semaphore.take(1);
      yield* Queue.offer(first.inputs, update);
      yield* Deferred.await(applying);
      yield* Scope.close(scope, Exit.void);
      yield* first.threadState.semaphore.release(1);

      const resumed = yield* makeHarness({ resumeCache });
      const state = yield* awaitThreadState(resumed.observed, (value) => value.status === "live");
      expect(Option.getOrThrow(state.data).thread.title).toBe(BASE_PROJECTION.thread.title);
      expect(yield* Ref.get(resumed.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(yield* Ref.get(first.savedThreads)).toEqual([
        {
          projection: BASE_PROJECTION,
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        },
      ]);
    }),
  );

  it.effect("prevents an old scope from replacing its successor's cached data", () =>
    Effect.gen(function* () {
      const announced: ThreadRequestsResolved[] = [];
      yield* Effect.acquireRelease(
        Effect.sync(() => onThreadRequestsResolved((event) => announced.push(event))),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      const oldScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const old = yield* makeHarness({
        cached: PROJECTION_WITH_QUESTION,
        resumeCache,
      }).pipe(Effect.provideService(Scope.Scope, oldScope));
      yield* awaitThreadState(old.observed, (value) => value.status === "live");
      const successor = yield* makeHarness({ resumeCache });
      yield* Queue.offer(successor.inputs, titleUpdated("Successor title", 10));
      yield* awaitThreadState(
        successor.observed,
        (value) => Option.getOrNull(value.data)?.thread.title === "Successor title",
      );
      announced.length = 0;
      yield* Queue.offerAll(old.inputs, [questionResolved(8), titleUpdated("Old scope title", 9)]);
      yield* awaitThreadState(
        old.observed,
        (value) => Option.getOrNull(value.data)?.thread.title === "Old scope title",
      );
      yield* Scope.close(oldScope, Exit.void);

      // Draft pruners would delete the answer the successor still waits on.
      expect(announced).toEqual([]);
      expect(resumeCache.snapshot?.sequence).toBe(10);
      expect(Option.getOrThrow(resumeCache.snapshot!.state.data).thread.title).toBe(
        "Successor title",
      );
      expect(yield* Ref.get(old.savedThreads)).toEqual([]);
    }),
  );

  it.effect("does not let a delayed cache read replace an initialized successor", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      const loading = yield* Deferred.make<void>();
      const response = yield* Deferred.make<Option.Option<OrchestrationV2ThreadDetailSnapshot>>();
      const oldFiber = yield* makeHarness({
        resumeCache,
        loadCached: Deferred.succeed(loading, undefined).pipe(
          Effect.andThen(Deferred.await(response)),
        ),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(loading);
      const successor = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
      yield* awaitThreadState(successor.observed, (value) => value.status === "live");
      yield* Deferred.succeed(
        response,
        Option.some({
          snapshotSequence: 3,
          projection: {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Old disk data" },
          },
        }),
      );
      const old = yield* Fiber.join(oldFiber);
      yield* awaitThreadState(old.observed, (value) => value.status === "live");

      expect(resumeCache.snapshot?.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(Option.getOrThrow(resumeCache.snapshot!.state.data).thread.title).toBe(
        BASE_PROJECTION.thread.title,
      );
    }),
  );

  it.effect("does not let an old deletion remove its successor's persisted cache", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      const old = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
      yield* awaitThreadState(old.observed, (value) => value.status === "live");
      const successor = yield* makeHarness({ resumeCache });
      yield* Queue.offer(successor.inputs, titleUpdated("Successor title", 9));
      yield* awaitThreadState(
        successor.observed,
        (value) => Option.getOrNull(value.data)?.thread.title === "Successor title",
      );
      const update = deleted();
      if (update.kind !== "event") return yield* Effect.die("Expected an event");
      yield* Queue.offer(old.inputs, { ...update, sequence: 8 });
      yield* awaitThreadState(old.observed, (value) => value.status === "deleted");

      expect(resumeCache.snapshot?.sequence).toBe(9);
      expect(yield* Ref.get(old.removedThreads)).toEqual([]);
    }),
  );

  it.effect("retains a deletion instead of restoring the old disk snapshot", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
          const update = deleted();
          if (update.kind !== "event") return yield* Effect.die("Expected an event");
          yield* Queue.offer(first.inputs, { ...update, sequence: 8 });
          yield* awaitThreadState(first.observed, (value) => value.status === "deleted");
        }),
      );
      const resumed = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
      const state = yield* awaitThreadState(
        resumed.observed,
        (value) => value.status === "deleted",
      );
      expect(Option.isNone(state.data)).toBe(true);
      // One HTTP check, then it parks: the old snapshot stays out and no socket opens.
      yield* TestClock.adjust("1 minute");
      expect(yield* Ref.get(resumed.loaderCalls)).toBe(1);
      expect(yield* SubscriptionRef.get(resumed.subscriptionCount)).toBe(0);
    }),
  );

  it.effect("opens a deleted thread again once the server has it back", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
          const update = deleted();
          if (update.kind !== "event") return yield* Effect.die("Expected an event");
          yield* Queue.offer(first.inputs, { ...update, sequence: 8 });
          yield* awaitThreadState(first.observed, (value) => value.status === "deleted");
        }),
      );
      const resumed = yield* makeHarness({
        resumeCache,
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 12, projection: BASE_PROJECTION },
        },
      });
      yield* Queue.offer(resumed.inputs, synchronized());
      const state = yield* awaitThreadState(resumed.observed, (value) => value.status === "live");
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(resumed.loaderCalls)).toBe(1);
    }),
  );

  it.effect(
    "loads a re-imported thread after reconnecting when the first request was unavailable",
    () => {
      const dispatcher = new Scheduler.MixedScheduler("sync").makeDispatcher();
      return Effect.gen(function* () {
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
            const update = deleted(8);
            yield* Queue.offer(first.inputs, update);
            yield* awaitThreadState(first.observed, (value) => value.status === "deleted");
          }),
        );

        const restored = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Re-imported thread" },
        };
        const reopened = yield* makeHarness({
          resumeCache,
          httpSnapshots: [
            { _tag: "unavailable" },
            { _tag: "missing" },
            { _tag: "present", snapshot: { snapshotSequence: 12, projection: restored } },
          ],
        });
        dispatcher.flush();
        expect(yield* Ref.get(reopened.loaderCalls)).toBe(1);

        yield* reopened.replaceSession;
        dispatcher.flush();
        yield* reopened.replaceSession;
        dispatcher.flush();

        const state = yield* SubscriptionRef.get(reopened.threadState);
        expect(state.status).toBe("live");
        expect(Option.getOrNull(state.data)?.thread.title).toBe("Re-imported thread");
      }).pipe(
        Effect.scoped,
        Effect.provideService(Scheduler.Scheduler, {
          executionMode: "sync",
          shouldYield: () => false,
          makeDispatcher: () => dispatcher,
        }),
      );
    },
  );

  it.effect("asks the server again after an HTTP miss, since the thread may not exist yet", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* makeHarness({ httpSnapshot: { _tag: "missing" }, resumeCache });
          yield* awaitThreadState(first.observed, (value) => value.status === "deleted");
        }),
      );
      const resumed = yield* makeHarness({
        resumeCache,
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: CACHED_SNAPSHOT_SEQUENCE, projection: BASE_PROJECTION },
        },
      });
      const state = yield* awaitThreadState(resumed.observed, (value) => value.status === "live");
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(resumed.loaderCalls)).toBe(1);
    }),
  );

  it.effect("keeps asking a mounted thread over HTTP after a miss until it exists", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshots: [
          { _tag: "missing" },
          { _tag: "missing" },
          {
            _tag: "present",
            snapshot: { snapshotSequence: CACHED_SNAPSHOT_SEQUENCE, projection: BASE_PROJECTION },
          },
        ],
      });
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
      yield* TestClock.adjust("250 millis");
      yield* TestClock.adjust("500 millis");
      const state = yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(3);
    }),
  );

  it.effect.each([
    // The HTTP retry decides, so a missing thread never flashes an error.
    {
      label: "a socket-only open asks HTTP",
      socketSnapshots: true,
      httpSnapshot: { _tag: "missing" },
      failure: new Error("Thread not found"),
      status: "deleted",
      loads: [0, 1],
    },
    // A defect never retries on its own, so the socket-only open resubscribes once.
    {
      label: "a socket-only open that hits a defect asks HTTP",
      socketSnapshots: true,
      httpSnapshot: { _tag: "missing" },
      failure: TEST_DEFECT,
      status: "deleted",
      loads: [0, 1],
    },
    // Authorization failures are never retried, so the error must show at once.
    {
      label: "a socket-only open shows an authorization error",
      socketSnapshots: true,
      httpSnapshot: { _tag: "missing" },
      failure: new EnvironmentAuthorizationError({
        message: "Not allowed",
        requiredScope: "orchestration:read",
      }),
      status: "empty",
      loads: [0, 0],
    },
    // HTTP already answered this attempt, so the error shows before the usual retry.
    {
      label: "an HTTP open shows the error",
      socketSnapshots: undefined,
      httpSnapshot: { _tag: "unavailable" },
      failure: new Error("Socket closed"),
      status: "empty",
      loads: [1, 2],
    },
  ] as const)(
    "after a cold open fails, $label",
    ({ socketSnapshots, httpSnapshot, failure, status, loads: [before, after] }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          httpSnapshot,
          ...(socketSnapshots ? { socketSnapshots } : {}),
        });
        yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
          Stream.filter((count) => count === 1),
          Stream.runHead,
        );
        expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);
        expect(yield* Ref.get(harness.loaderCalls)).toBe(before);

        yield* Queue.offer(harness.inputs, failure);
        yield* TestClock.adjust("250 millis");
        const settled = yield* awaitThreadState(
          harness.observed,
          (value) => value.status === "deleted" || Option.isSome(value.error),
        );
        expect(settled.status).toBe(status);
        expect(yield* Ref.get(harness.loaderCalls)).toBe(after);
      }),
  );

  it.effect("retries a defective socket-only open over HTTP only once", () =>
    Effect.gen(function* () {
      let configReads = 0;
      const harness = yield* makeHarness({
        httpSnapshot: { _tag: "missing" },
        // The retry's config read dies too, so a stale flag would resubscribe without backing off.
        initialConfig: Effect.suspend(() =>
          ++configReads === 1
            ? Effect.succeed({ threadSnapshotPagination: true })
            : Effect.die("Config lost"),
        ),
      });
      yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
        Stream.filter((count) => count === 1),
        Stream.runHead,
      );

      yield* Queue.offer(harness.inputs, TEST_DEFECT);
      const settled = yield* awaitThreadState(harness.observed, (value) =>
        Option.isSome(value.error),
      );
      expect(settled.status).toBe("empty");
      expect(configReads).toBe(2);
    }),
  );

  it.effect("asks HTTP when a socket-only open loses its session before any data", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshot: { _tag: "missing" },
        socketSnapshots: true,
      });
      yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
        Stream.filter((count) => count === 1),
        Stream.runHead,
      );
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);

      // A timed-out session never reaches onExpectedFailure.
      yield* harness.replaceSession;
      const settled = yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "deleted",
      );
      expect(settled.status).toBe("deleted");
      expect(yield* Ref.get(harness.loaderCalls)).toBe(1);
    }),
  );

  it.effect("resumes a warm cache via afterSequence without an HTTP fetch", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });

      yield* Queue.offer(harness.inputs, titleUpdated("Live title", CACHED_SNAPSHOT_SEQUENCE + 1));
      const live = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Live title",
      );

      // Readers compare this to a command's commit sequence; it moves with the data it describes.
      expect(live.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
    }),
  );

  it.effect("opens a cached live subagent with a snapshot instead of resuming (#44183)", () =>
    Effect.gen(function* () {
      const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const waiting: OrchestrationV2Subagent = {
        id: NodeId.make("subagent"),
        threadId: THREAD_ID,
        runId: null,
        parentNodeId: NodeId.make("parent-node"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("opencode"),
        providerInstanceId: ProviderInstanceId.make("opencode"),
        providerThreadId: null,
        childThreadId: ThreadId.make("thread:child"),
        nativeTaskRef: null,
        prompt: "Reply pong",
        title: "Pong response",
        model: null,
        status: "waiting",
        result: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
      };
      const completed = { ...waiting, status: "completed" as const, completedAt: at };
      const harness = yield* makeHarness({
        cached: { ...BASE_PROJECTION, subagents: [waiting] },
        completionMarker: true,
      });

      yield* Queue.offer(
        harness.inputs,
        snapshot({ ...BASE_PROJECTION, subagents: [completed] }, CACHED_SNAPSHOT_SEQUENCE),
      );
      yield* Queue.offer(harness.inputs, synchronized());
      const live = yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "live" && Option.isSome(value.data),
      );

      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBeUndefined();
      expect(Option.getOrThrow(live.data).subagents.map((subagent) => subagent.status)).toEqual([
        "completed",
      ]);
    }),
  );

  describe("cached work (#18188)", () => {
    const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const parentThreadId = ThreadId.make("thread:parent");
    const command = (
      id: string,
      status: "running" | "completed",
      exitCode?: number,
      ordinal = id === "older-command" ? 1 : 2,
    ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
      id: TurnItemId.make(id),
      threadId: THREAD_ID,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status,
      title: null,
      startedAt: at,
      completedAt: status === "completed" ? at : null,
      updatedAt: at,
      type: "command_execution",
      input: `run ${id}`,
      output: "",
      ...(exitCode === undefined ? {} : { exitCode }),
    });
    const localRow = (item: OrchestrationV2TurnItem, position: number) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: THREAD_ID,
      sourceItemId: item.id,
      item,
    });
    const cachedItem = (item: OrchestrationV2TurnItem) => ({
      ...BASE_PROJECTION,
      turnItems: [item],
      visibleTurnItems: [localRow(item, 0)],
    });
    const historyPage = (
      request: Parameters<typeof HttpClientResponse.fromWeb>[0],
      items: ReadonlyArray<ReturnType<typeof localRow>>,
      nextCursor: string | null,
      hasEarlierUserMessage = false,
    ) =>
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          items,
          nextCursor,
          hasMoreHistory: nextCursor !== null,
          ...(hasEarlierUserMessage ? { hasEarlierUserMessage: true } : {}),
        }),
      );
    it.effect("loads a long unwrapped turn through its user message and resumes failed pages", () =>
      Effect.gen(function* () {
        const prompt = {
          ...command("prompt", "completed", 0, 0),
          type: "user_message" as const,
          messageId: MessageId.make("prompt"),
          inputIntent: "turn_start" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          text: "Do the work",
          attachments: [],
        };
        const work = Array.from({ length: 1_000 }, (_, index) =>
          command(`work-${index + 1}`, "completed", 0, index + 1),
        );
        const older = [prompt, ...work.slice(0, -1)];
        const tail = work.at(-1)!;
        const requests: string[] = [];
        let failed = false;
        const harness = yield* makeHarness({
          cached: cachedItem(tail),
          cachedHistory: { historyCursor: "1000", hasMoreHistory: true },
          historyHttpClient: HttpClient.make((request, url) => {
            const cursor = url.searchParams.get("cursor")!;
            requests.push(cursor);
            if (cursor === "before-user") return Effect.succeed(historyPage(request, [], cursor));
            if (cursor === "925" && !failed) {
              failed = true;
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
              );
            }
            const end = Number(cursor);
            expect(Number.isFinite(end)).toBe(true);
            const start = Math.max(0, end - 75);
            return Effect.succeed(
              historyPage(
                request,
                older.slice(start, end).map(localRow),
                start === 0 ? "before-user" : String(start),
              ),
            );
          }),
        });
        expect((yield* harness.loadEarlier())._tag).toBe("error");
        expect(requests).toEqual(["1000", "925"]);
        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        const state = yield* SubscriptionRef.get(harness.threadState);
        expect(
          Option.getOrThrow(state.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([prompt, ...work].map((item) => item.id));
        expect(state.history).toMatchObject({
          historyCursor: "before-user",
          hasMoreHistory: true,
          loading: false,
        });
        expect(requests.slice(1, 3)).toEqual(["925", "925"]);
        expect(yield* harness.loadEarlier()).toEqual({
          _tag: "error",
          message: "History did not advance.",
        });
        expect((yield* SubscriptionRef.get(harness.threadState)).history.loading).toBe(false);
      }),
    );
    const boundary = (fields: object, id = "boundary", ordinal = 2) => ({
      ...command(id, "completed", 0, ordinal),
      ...fields,
    });
    const message = (
      inputIntent: "turn_start" | "steer",
      createdBy: "agent" | "user",
      id = "boundary",
      ordinal = 2,
    ) =>
      boundary(
        {
          type: "user_message",
          messageId: MessageId.make(id),
          inputIntent,
          createdBy,
          creationSource: "mcp",
          text: "Run every check",
          attachments: [],
        },
        id,
        ordinal,
      );
    it.effect.each([
      ["an agent-started turn", message("turn_start", "agent"), false, ["3"]],
      [
        "a notification",
        boundary({
          type: "notification",
          source: { kind: "delegated_task", taskIds: [] },
          outcome: "completed",
          summary: "Checks finished",
        }),
        false,
        ["3"],
      ],
      ["a lone human steer", message("steer", "user"), false, ["3"]],
      ["the human turn before a steer", message("steer", "user"), true, ["3", "2", "1"]],
    ] as const)("stops paging earlier history at %s", ([, item, hasEarlierHumanTurn, expected]) =>
      Effect.gen(function* () {
        const pages: Record<string, ReadonlyArray<unknown>> = {
          "3": [item],
          "2": [command("work-1", "completed", 0, 1)],
          "1": [message("turn_start", hasEarlierHumanTurn ? "user" : "agent", "opener", 0)],
        };
        const requests: string[] = [];
        const harness = yield* makeHarness({
          cached: cachedItem(command("tail", "completed", 0, 3)),
          cachedHistory: { historyCursor: "3", hasMoreHistory: true },
          historyHttpClient: HttpClient.make((request, url) => {
            const cursor = url.searchParams.get("cursor")!;
            requests.push(cursor);
            const items = (pages[cursor] ?? []) as ReadonlyArray<OrchestrationV2TurnItem>;
            return Effect.succeed(
              historyPage(
                request,
                items.map(localRow),
                String(Number(cursor) - 1),
                hasEarlierHumanTurn && cursor !== "1",
              ),
            );
          }),
        });
        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        expect(requests).toEqual(expected);
      }),
    );
    it.effect(
      "keeps paging past notifications and agent turns when hasEarlierUserMessage is set",
      () =>
        Effect.gen(function* () {
          const notice = boundary({
            type: "notification",
            source: { kind: "delegated_task", taskIds: [] },
            outcome: "completed",
            summary: "Checks finished",
          });
          const agentPrompt = message("turn_start", "agent", "agent-turn", 1);
          const userPrompt = message("turn_start", "user", "opener", 0);
          const pages: Record<
            string,
            {
              readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
              readonly nextCursor: string | null;
              readonly hasEarlierUserMessage?: true;
            }
          > = {
            "3": {
              items: [notice as OrchestrationV2TurnItem],
              nextCursor: "2",
              hasEarlierUserMessage: true,
            },
            "2": {
              items: [agentPrompt as OrchestrationV2TurnItem],
              nextCursor: "1",
              hasEarlierUserMessage: true,
            },
            "1": { items: [userPrompt as OrchestrationV2TurnItem], nextCursor: "0" },
          };
          const requests: string[] = [];
          const harness = yield* makeHarness({
            cached: cachedItem(command("tail", "completed", 0, 3)),
            cachedHistory: { historyCursor: "3", hasMoreHistory: true },
            historyHttpClient: HttpClient.make((request, url) => {
              const cursor = url.searchParams.get("cursor")!;
              requests.push(cursor);
              const entry = pages[cursor]!;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                    items: entry.items.map(localRow),
                    nextCursor: entry.nextCursor,
                    hasMoreHistory: entry.nextCursor !== null,
                    ...(entry.hasEarlierUserMessage ? { hasEarlierUserMessage: true } : {}),
                  }),
                ),
              );
            }),
          });
          expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
          expect(requests).toEqual(["3", "2", "1"]);
          const state = yield* SubscriptionRef.get(harness.threadState);
          expect(
            Option.getOrThrow(state.data).visibleTurnItems.some(
              (row) => row.sourceItemId === userPrompt.id,
            ),
          ).toBe(true);
          expect(state.history.loading).toBe(false);
        }),
    );

    it.effect(
      "caps automatic history continuation per Load earlier click and resumes on the next click",
      () =>
        Effect.gen(function* () {
          const totalPages = MAX_AUTO_CONTINUE_HISTORY_PAGES + 2;
          const userPrompt = message("turn_start", "user", "opener", 0);
          const requests: string[] = [];
          const harness = yield* makeHarness({
            cached: cachedItem(command("tail", "completed", 0, totalPages + 1)),
            cachedHistory: { historyCursor: String(totalPages), hasMoreHistory: true },
            historyHttpClient: HttpClient.make((request, url) => {
              const cursor = url.searchParams.get("cursor")!;
              requests.push(cursor);
              const ordinal = Number(cursor);
              const isPrompt = ordinal === 1;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                    items: [
                      localRow(
                        (isPrompt
                          ? userPrompt
                          : command(
                              `step-${ordinal}`,
                              "completed",
                              0,
                              ordinal,
                            )) as OrchestrationV2TurnItem,
                        0,
                      ),
                    ],
                    nextCursor: isPrompt ? null : String(ordinal - 1),
                    hasMoreHistory: !isPrompt,
                    ...(isPrompt ? {} : { hasEarlierUserMessage: true }),
                  }),
                ),
              );
            }),
          });
          const expectedFirst = Array.from(
            { length: MAX_AUTO_CONTINUE_HISTORY_PAGES },
            (_, index) => String(totalPages - index),
          );
          expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
          expect(requests).toEqual(expectedFirst);
          const afterFirst = yield* SubscriptionRef.get(harness.threadState);
          expect(afterFirst.history.loading).toBe(false);
          expect(afterFirst.history.hasMoreHistory).toBe(true);
          expect(afterFirst.history.historyCursor).toBe("2");

          expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
          expect(requests).toEqual([...expectedFirst, "2", "1"]);
          const afterSecond = yield* SubscriptionRef.get(harness.threadState);
          expect(afterSecond.history.loading).toBe(false);
          expect(afterSecond.history.hasMoreHistory).toBe(false);
          expect(
            Option.getOrThrow(afterSecond.data).visibleTurnItems.some(
              (row) => row.sourceItemId === userPrompt.id,
            ),
          ).toBe(true);
        }),
    );

    it.effect(
      "stops automatic history continuation when cumulative page bytes hit the per-click cap",
      () =>
        Effect.gen(function* () {
          const userPrompt = message("turn_start", "user", "opener", 0);
          const largeOutput = "x".repeat(Math.ceil(MAX_AUTO_CONTINUE_HISTORY_BYTES / 4));
          const requests: string[] = [];
          const harness = yield* makeHarness({
            cached: cachedItem(command("tail", "completed", 0, 6)),
            cachedHistory: { historyCursor: "5", hasMoreHistory: true },
            historyHttpClient: HttpClient.make((request, url) => {
              const cursor = url.searchParams.get("cursor")!;
              requests.push(cursor);
              const ordinal = Number(cursor);
              const isPrompt = ordinal === 1;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                    items: [
                      localRow(
                        (isPrompt
                          ? userPrompt
                          : {
                              ...command(`heavy-${ordinal}`, "completed", 0, ordinal),
                              output: largeOutput,
                            }) as OrchestrationV2TurnItem,
                        0,
                      ),
                    ],
                    nextCursor: isPrompt ? null : String(ordinal - 1),
                    hasMoreHistory: !isPrompt,
                    ...(isPrompt ? {} : { hasEarlierUserMessage: true }),
                  }),
                ),
              );
            }),
          });
          expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
          expect(requests).toEqual(["5", "4", "3", "2"]);
          const afterFirst = yield* SubscriptionRef.get(harness.threadState);
          expect(afterFirst.history.loading).toBe(false);
          expect(afterFirst.history.hasMoreHistory).toBe(true);
          expect(afterFirst.history.historyCursor).toBe("1");

          expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
          expect(requests).toEqual(["5", "4", "3", "2", "1"]);
          const afterSecond = yield* SubscriptionRef.get(harness.threadState);
          expect(afterSecond.history.hasMoreHistory).toBe(false);
          expect(
            Option.getOrThrow(afterSecond.data).visibleTurnItems.some(
              (row) => row.sourceItemId === userPrompt.id,
            ),
          ).toBe(true);
        }),
    );

    it.effect("pages through a gap until reaching a user message or closing the gap", () =>
      Effect.gen(function* () {
        const retainedStop = boundary(
          { type: "run_interrupt_request", message: "Stop" },
          "retained-stop",
          5,
        );
        const notice = boundary(
          {
            type: "notification",
            source: { kind: "monitor" },
            outcome: "completed",
            summary: "Update",
          },
          "notice-in-gap",
          50,
        );
        const userInGap = message("turn_start", "user", "user-in-gap", 30);
        const above = command("above-gap", "completed", 0, 10);
        const below = command("below-gap", "completed", 0, 100);
        const requests: string[] = [];
        const harness = yield* makeHarness({
          cached: cachedItem(below),
          cachedHistory: { historyCursor: "gap-100", hasMoreHistory: true },
          historyHttpClient: HttpClient.make((request, url) => {
            const cursor = url.searchParams.get("cursor")!;
            requests.push(cursor);
            const body =
              cursor === "gap-100" && url.searchParams.get("detach") === "1"
                ? {
                    snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                    items: [localRow(above, 0)],
                    nextCursor: null,
                    hasMoreHistory: false,
                    detached: true as const,
                  }
                : cursor === "gap-100"
                  ? {
                      snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                      items: [
                        localRow(retainedStop as OrchestrationV2TurnItem, 0),
                        localRow(notice as OrchestrationV2TurnItem, 1),
                      ],
                      nextCursor: "gap-50",
                      hasMoreHistory: true,
                      hasEarlierUserMessage: true as const,
                    }
                  : {
                      snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                      items: [localRow(userInGap as OrchestrationV2TurnItem, 0)],
                      nextCursor: "gap-30",
                      hasMoreHistory: true,
                    };
            return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
          }),
        });
        expect(yield* harness.loadEarlier(above.id, { detach: true })).toEqual({ _tag: "loaded" });
        requests.length = 0;
        expect(yield* harness.loadEarlier(undefined, { gapSeamItemId: below.id })).toEqual({
          _tag: "loaded",
        });
        expect(requests).toEqual(["gap-100", "gap-50"]);
        const state = yield* SubscriptionRef.get(harness.threadState);
        expect(
          Option.getOrThrow(state.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([retainedStop.id, above.id, userInGap.id, notice.id, below.id]);
        expect(state.history.loading).toBe(false);
        expect(state.history.gaps).toEqual([
          { seamItemId: userInGap.id, ordinal: 30, afterOrdinal: 10, cursor: "gap-30" },
        ]);
      }),
    );

    it.effect("loads deferred work on demand and resumes a failed page", () =>
      Effect.gen(function* () {
        const anchor = {
          ...command("anchor", "completed", 0, 1),
          deferredWork: { cursor: "first", itemCount: 3, lastOrdinal: 3 },
        };
        const requests: string[] = [];
        let failed = false;
        const harness = yield* makeHarness({
          cached: cachedItem(anchor),
          cachedHistory: { historyCursor: "older", hasMoreHistory: true },
          historyHttpClient: HttpClient.make((request, url) => {
            expect(url.searchParams.get("view")).toBe("work");
            const cursor = url.searchParams.get("cursor")!;
            requests.push(cursor);
            if (cursor === "second" && !failed) {
              failed = true;
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("Unavailable", { status: 503 })),
              );
            }
            return Effect.succeed(
              historyPage(
                request,
                [
                  localRow(
                    command(`work-${cursor}`, "completed", 0, cursor === "first" ? 3 : 2),
                    0,
                  ),
                ],
                cursor === "first" ? "second" : null,
              ),
            );
          }),
        });
        expect(requests).toEqual([]);
        expect((yield* harness.loadWork(anchor.id))._tag).toBe("error");
        const partial = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
        expect(partial.visibleTurnItems[0]?.item.deferredWork?.cursor).toBe("second");
        expect(yield* harness.loadWork(anchor.id)).toEqual({ _tag: "loaded" });
        const state = yield* SubscriptionRef.get(harness.threadState);
        expect(
          Option.getOrThrow(state.data).visibleTurnItems.map((row) => row.item.ordinal),
        ).toEqual([1, 2, 3]);
        expect(state.history.historyCursor).toBe("older");
        expect(requests).toEqual(["first", "second", "second"]);
      }),
    );

    it.effect.each(["deferred", "complete"] as const)(
      "settles a replaced work request when the new snapshot is %s",
      (mode) =>
        Effect.gen(function* () {
          const anchor = {
            ...command("anchor", "completed"),
            deferredWork: { cursor: "before", itemCount: 80, lastOrdinal: 80 },
          };
          const asked = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            cached: cachedItem(anchor),
            historyHttpClient: HttpClient.make((request) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(asked, undefined);
                yield* Deferred.await(release);
                return historyPage(request, [], null);
              }),
            ),
          });
          const loading = yield* harness.loadWork(anchor.id).pipe(Effect.forkChild);
          yield* Deferred.await(asked);
          const replacement =
            mode === "deferred"
              ? { ...anchor, deferredWork: { ...anchor.deferredWork, cursor: "after" } }
              : command("anchor", "completed");
          yield* Queue.offer(
            harness.inputs,
            snapshot(
              {
                ...BASE_PROJECTION,
                thread: { ...BASE_PROJECTION.thread, title: "Replacement" },
                turnItems: [replacement],
                visibleTurnItems: [localRow(replacement, 0)],
              },
              CACHED_SNAPSHOT_SEQUENCE + 1,
            ),
          );
          yield* awaitThreadState(
            harness.observed,
            (value) => Option.getOrNull(value.data)?.thread.title === "Replacement",
          );
          yield* Deferred.succeed(release, undefined);
          expect((yield* Fiber.join(loading))._tag).toBe(mode === "deferred" ? "error" : "noop");
        }),
    );

    it.effect("does not mark replacement history loading when a queued request becomes stale", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          cachedHistory: { historyCursor: "older", hasMoreHistory: true },
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(historyPage(request, [], null)),
          ),
        });
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const replacement = yield* SubscriptionRef.updateEffect(harness.threadState, (latest) =>
          Deferred.succeed(held, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ ...latest, history: { ...latest.history, historyCursor: "replacement" } }),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(held);
        const dispatcher = new Scheduler.MixedScheduler("sync").makeDispatcher();
        const loading = yield* harness.loadEarlier().pipe(
          Effect.forkChild({ startImmediately: true }),
          Effect.provideService(Scheduler.Scheduler, {
            executionMode: "sync",
            shouldYield: () => false,
            makeDispatcher: () => dispatcher,
          }),
        );
        dispatcher.flush();
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(replacement);
        dispatcher.flush();
        expect(yield* Fiber.join(loading)).toEqual({ _tag: "noop" });
        expect((yield* SubscriptionRef.get(harness.threadState)).history).toMatchObject({
          historyCursor: "replacement",
          loading: false,
        });
      }),
    );

    it.effect("loads targeted messages without fetching unrelated deferred work", () =>
      Effect.gen(function* () {
        const anchor = {
          ...command("anchor", "completed"),
          deferredWork: { cursor: "work", itemCount: 80, lastOrdinal: 80 },
        };
        const message = {
          ...command("older-message", "completed"),
          type: "assistant_message" as const,
          messageId: MessageId.make("older-message"),
          text: "Older response",
          streaming: false,
        };
        const views: Array<string | null> = [];
        const harness = yield* makeHarness({
          cached: cachedItem(anchor),
          cachedHistory: { historyCursor: "older", hasMoreHistory: true },
          historyHttpClient: HttpClient.make((request, url) => {
            views.push(url.searchParams.get("view"));
            return Effect.succeed(
              url.searchParams.get("view") === "work"
                ? HttpClientResponse.fromWeb(request, new Response("Unavailable", { status: 503 }))
                : historyPage(request, [localRow(message, 0)], null),
            );
          }),
        });
        expect(yield* harness.loadEarlier(message.messageId)).toEqual({ _tag: "loaded" });
        const state = yield* SubscriptionRef.get(harness.threadState);
        expect(
          Option.getOrThrow(state.data).visibleTurnItems.some(
            (row) => row.sourceItemId === message.id,
          ),
        ).toBe(true);
        expect(views).toEqual([null]);
      }),
    );

    // A fork's parent row keeps its own source; the child's Stop must not touch it.
    const inheritedRow = {
      position: 0,
      visibility: "inherited" as const,
      sourceThreadId: parentThreadId,
      sourceItemId: TurnItemId.make("cached-command"),
      item: { ...command("cached-command", "running"), threadId: parentThreadId },
    };
    const cachedProjection = (items: ReadonlyArray<OrchestrationV2TurnItem>) => ({
      ...BASE_PROJECTION,
      turnItems: items,
      visibleTurnItems: [inheritedRow, ...items.map((item, index) => localRow(item, index + 1))],
    });
    // Loaded older history the bounded window would drop, next to the stale item.
    const cached: OrchestrationV2ThreadProjection = cachedProjection([
      command("older-command", "completed", 0),
      command("cached-command", "running"),
    ]);
    const cachedHistory = { historyCursor: "older", hasMoreHistory: true };
    const projectionStatuses = (projection: OrchestrationV2ThreadProjection) => ({
      items: projection.turnItems.map((item) => [String(item.id), item.status]),
      rows: projection.visibleTurnItems.map((row) => [
        row.visibility,
        String(row.sourceItemId),
        row.item.status,
      ]),
      pending: pendingBackgroundTurnItems(projection).map((item) => String(item.id)),
    });
    const statuses = (state: EnvironmentThreadState) =>
      projectionStatuses(Option.getOrThrow(state.data));
    const settledStatuses = {
      items: [
        ["older-command", "completed"],
        ["cached-command", "completed"],
      ],
      rows: [
        ["inherited", "cached-command", "running"],
        ["local", "older-command", "completed"],
        ["local", "cached-command", "completed"],
      ],
      pending: [],
    };
    const serverItems = (items: Record<string, OrchestrationV2TurnItem | null>) => ({
      getTurnItem: ({ itemId }: { readonly itemId: TurnItemId }) =>
        Effect.succeed({ item: items[itemId] ?? null }),
    });

    it.effect("settles an item the server finished without any new event, keeping history", () =>
      Effect.gen(function* () {
        const written = yield* Deferred.make<OrchestrationV2ThreadDetailSnapshot>();
        const harness = yield* makeHarness({
          cached,
          cachedHistory,
          saveThread: (_environmentId, thread) => Deferred.succeed(written, thread),
          ...serverItems({ "cached-command": command("cached-command", "completed", 0) }),
        });
        const before = yield* SubscriptionRef.get(harness.threadState);

        yield* harness.reconcilePendingWork;

        const after = yield* SubscriptionRef.get(harness.threadState);
        expect(statuses(after)).toEqual(settledStatuses);
        const settled = Option.getOrThrow(after.data);
        expect(settled.visibleTurnItems[0]).toBe(inheritedRow);
        expect(settled.visibleTurnItems[2]!.item).toBe(settled.turnItems[1]);
        expect(after.history).toEqual(before.history);
        yield* TestClock.adjust("500 millis");
        const saved = yield* Deferred.await(written);
        expect(projectionStatuses(saved.projection)).toEqual(settledStatuses);
        expect(saved).toMatchObject({ historyCursor: "older", hasMoreHistory: true });
      }),
    );

    it.effect("saves the repair after older history was loaded, without the expansion", () =>
      Effect.gen(function* () {
        const evenOlder = command("even-older-command", "completed", 0, 0);
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          cached,
          cachedHistory,
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                  items: [localRow(evenOlder, 0)],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
          ),
          ...serverItems({ "cached-command": command("cached-command", "completed", 0) }),
        }).pipe(Scope.provide(scope));
        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        expect((yield* SubscriptionRef.get(harness.threadState)).history.expanded).toBe(true);

        yield* harness.reconcilePendingWork;
        const after = yield* SubscriptionRef.get(harness.threadState);
        expect(after.history).toMatchObject({ expanded: true, historyCursor: null });
        expect(statuses(after).pending).toEqual([]);
        yield* TestClock.adjust("500 millis");
        yield* Scope.close(scope, Exit.void);

        const saved = (yield* Ref.get(harness.savedThreads)).at(-1);
        expect(saved).toMatchObject({
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          historyCursor: "older",
          hasMoreHistory: true,
        });
        expect(projectionStatuses(saved!.projection)).toEqual(settledStatuses);

        const reloaded = yield* makeHarness({
          cached: saved!.projection,
          cachedHistory: { historyCursor: saved!.historyCursor!, hasMoreHistory: true },
        });
        expect(statuses(yield* SubscriptionRef.get(reloaded.threadState))).toEqual(settledStatuses);
      }),
    );

    const expandedHarness = Effect.fn("expandedHarness")(function* (
      scope: Scope.Closeable,
      options?: Pick<NonNullable<Parameters<typeof makeHarness>[0]>, "getTurnItem">,
    ) {
      const harness = yield* makeHarness({
        cached,
        cachedHistory,
        historyHttpClient: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                items: [localRow(command("even-older-command", "completed", 0, 0), 0)],
                nextCursor: null,
                hasMoreHistory: false,
              }),
            ),
          ),
        ),
        ...serverItems({ "cached-command": command("cached-command", "completed", 0) }),
        ...options,
      }).pipe(Scope.provide(scope));
      return harness;
    });
    const expand = (harness: Effect.Success<ReturnType<typeof expandedHarness>>) =>
      Effect.gen(function* () {
        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        expect((yield* SubscriptionRef.get(harness.threadState)).history.expanded).toBe(true);
      });
    const lastSaved = (harness: Effect.Success<ReturnType<typeof expandedHarness>>) =>
      Ref.get(harness.savedThreads).pipe(Effect.map((saved) => saved.at(-1)));

    it.effect("saves an expanded thread's repair when its scope closes before the save runs", () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const harness = yield* expandedHarness(scope);
        yield* expand(harness);

        yield* harness.reconcilePendingWork;
        yield* Scope.close(scope, Exit.void);

        const saved = yield* lastSaved(harness);
        expect(saved).toMatchObject({ historyCursor: "older", hasMoreHistory: true });
        expect(projectionStatuses(saved!.projection)).toEqual(settledStatuses);
      }),
    );

    it.effect(
      "saves an expanded thread's repair when its scope closes during the save cooldown",
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const harness = yield* expandedHarness(scope);
          yield* Queue.offer(harness.inputs, titleUpdated("Renamed", CACHED_SNAPSHOT_SEQUENCE + 1));
          yield* awaitThreadState(
            harness.observed,
            (value) => Option.getOrThrow(value.data).thread.title === "Renamed",
          );
          yield* TestClock.adjust("500 millis");
          expect((yield* lastSaved(harness))?.projection.thread.title).toBe("Renamed");
          yield* expand(harness);

          yield* harness.reconcilePendingWork;
          yield* Scope.close(scope, Exit.void);

          const saved = yield* lastSaved(harness);
          expect(saved).toMatchObject({
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 1,
            historyCursor: "older",
            hasMoreHistory: true,
          });
          expect(saved!.projection.thread.title).toBe("Renamed");
          expect(projectionStatuses(saved!.projection)).toEqual(settledStatuses);
        }),
    );

    it.effect("saves a completion event that lands while the server is asked", () =>
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<OrchestrationV2TurnItem>();
        const scope = yield* Scope.make();
        const harness = yield* expandedHarness(scope, {
          getTurnItem: () =>
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.map((item) => ({ item })),
            ),
        });
        yield* expand(harness);
        const reconciling = yield* harness.reconcilePendingWork.pipe(Effect.forkChild);
        yield* Deferred.await(asked);
        const fromEvent = command("cached-command", "completed", 1);
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
          event: {
            id: EventId.make("event-cached-command-completed"),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt: at,
            payload: fromEvent,
          },
        });
        yield* awaitThreadState(harness.observed, (value) =>
          Option.getOrThrow(value.data).turnItems.some(
            (item) => item.id === fromEvent.id && item.status === "completed",
          ),
        );

        yield* Deferred.succeed(answer, command("cached-command", "completed", 0));
        yield* Fiber.join(reconciling);
        yield* Scope.close(scope, Exit.void);

        const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
        expect(live.turnItems.find((item) => item.id === fromEvent.id)).toEqual(fromEvent);
        const saved = yield* lastSaved(harness);
        expect(saved).toMatchObject({ historyCursor: "older", hasMoreHistory: true });
        expect(projectionStatuses(saved!.projection)).toEqual(settledStatuses);
        expect(saved!.projection.turnItems.find((item) => item.id === fromEvent.id)).toEqual(
          fromEvent,
        );
      }),
    );

    // The event is newer than any reply, so the saved copy follows it however the lookup ends.
    it.effect.each(["running", "missing", "timed out"] as const)(
      "saves a completion event that overtakes a %s lookup reply",
      (reply) =>
        Effect.gen(function* () {
          const asked = yield* Deferred.make<void>();
          const answer = yield* Deferred.make<void>();
          const scope = yield* Scope.make();
          const harness = yield* expandedHarness(scope, {
            getTurnItem: () =>
              Deferred.succeed(asked, undefined).pipe(
                Effect.andThen(reply === "timed out" ? Effect.never : Deferred.await(answer)),
                Effect.as({
                  item: reply === "running" ? command("cached-command", "running") : null,
                }),
              ),
          });
          yield* expand(harness);
          const reconciling = yield* harness.reconcilePendingWork.pipe(Effect.forkChild);
          yield* Deferred.await(asked);
          const fromEvent = command("cached-command", "completed", 1);
          yield* Queue.offer(harness.inputs, {
            kind: "event",
            sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
            event: {
              id: EventId.make("event-cached-command-completed"),
              type: "turn-item.updated",
              threadId: THREAD_ID,
              occurredAt: at,
              payload: fromEvent,
            },
          });
          yield* awaitThreadState(harness.observed, (value) =>
            Option.getOrThrow(value.data).turnItems.some(
              (item) => item.id === fromEvent.id && item.status === "completed",
            ),
          );

          if (reply === "timed out") yield* TestClock.adjust("10 seconds");
          else yield* Deferred.succeed(answer, undefined);
          yield* Fiber.join(reconciling);
          yield* Scope.close(scope, Exit.void);

          const saved = yield* lastSaved(harness);
          expect(saved).toMatchObject({ historyCursor: "older", hasMoreHistory: true });
          expect(projectionStatuses(saved!.projection)).toEqual(settledStatuses);
          expect(saved!.projection.turnItems.find((item) => item.id === fromEvent.id)).toEqual(
            fromEvent,
          );
        }),
    );

    it.effect("saves the repair for an expanded thread resumed in the same session", () =>
      Effect.gen(function* () {
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: {
            state: {
              data: Option.some(cached),
              status: "cached",
              error: Option.none(),
              history: { ...EMPTY_THREAD_HISTORY_META, historyCursor: null, expanded: true },
              sequence: CACHED_SNAPSHOT_SEQUENCE,
            },
            sequence: CACHED_SNAPSHOT_SEQUENCE,
            persisted: true,
          },
          owner: undefined,
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          cached,
          cachedHistory,
          resumeCache,
          ...serverItems({ "cached-command": command("cached-command", "completed", 0) }),
        }).pipe(Scope.provide(scope));

        yield* harness.reconcilePendingWork;
        yield* TestClock.adjust("500 millis");
        yield* Scope.close(scope, Exit.void);

        const saved = (yield* Ref.get(harness.savedThreads)).at(-1);
        expect(saved).toMatchObject({ historyCursor: "older", hasMoreHistory: true });
        expect(projectionStatuses(saved!.projection)).toEqual(settledStatuses);
      }),
    );

    it.effect("gives up on a lookup the server never answers, settling the rest", () =>
      Effect.gen(function* () {
        const askedCached = yield* Deferred.make<void>();
        const askedSilent = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          cached: cachedProjection([...cached.turnItems, command("silent-command", "running")]),
          cachedHistory,
          getTurnItem: ({ itemId }) =>
            itemId === "silent-command"
              ? Deferred.succeed(askedSilent, undefined).pipe(Effect.andThen(Effect.never))
              : Deferred.succeed(askedCached, undefined).pipe(
                  Effect.as({ item: command("cached-command", "completed", 0) }),
                ),
        });
        const reconciling = yield* harness.reconcilePendingWork.pipe(Effect.forkChild);
        yield* Deferred.await(askedCached);
        yield* Deferred.await(askedSilent);

        yield* TestClock.adjust("10 seconds");

        expect(reconciling.pollUnsafe()).toEqual(Exit.void);
        expect(statuses(yield* SubscriptionRef.get(harness.threadState)).items).toEqual([
          ["older-command", "completed"],
          ["cached-command", "completed"],
          ["silent-command", "running"],
        ]);
      }),
    );

    it.effect("keeps items the server still runs or does not return", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          cached: cachedProjection([...cached.turnItems, command("missing-command", "running")]),
          cachedHistory,
          ...serverItems({ "cached-command": command("cached-command", "running") }),
        });

        yield* harness.reconcilePendingWork;

        expect(statuses(yield* SubscriptionRef.get(harness.threadState)).items).toEqual([
          ["older-command", "completed"],
          ["cached-command", "running"],
          ["missing-command", "running"],
        ]);
      }),
    );

    it.effect("keeps events that land while the server is asked", () =>
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<OrchestrationV2TurnItem>();
        const harness = yield* makeHarness({
          cached,
          cachedHistory,
          getTurnItem: () =>
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.map((item) => ({ item })),
            ),
        });
        const reconciling = yield* harness.reconcilePendingWork.pipe(Effect.forkChild);
        yield* Deferred.await(asked);
        yield* Queue.offer(harness.inputs, titleUpdated("Renamed", CACHED_SNAPSHOT_SEQUENCE + 1));
        yield* awaitThreadState(
          harness.observed,
          (value) => Option.getOrThrow(value.data).thread.title === "Renamed",
        );

        yield* Deferred.succeed(answer, command("cached-command", "completed", 0));
        yield* Fiber.join(reconciling);

        const after = yield* SubscriptionRef.get(harness.threadState);
        expect(Option.getOrThrow(after.data).thread.title).toBe("Renamed");
        expect(statuses(after)).toEqual(settledStatuses);
      }),
    );
  });

  it.effect("keeps progressive history metadata from a bounded socket fallback", () =>
    Effect.gen(function* () {
      const olderItem = {
        id: "item:older",
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z",
        type: "command_execution",
        input: "pwd",
        output: "older history",
        exitCode: 0,
      };
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request, url) => {
          expect(url.searchParams.get("cursor")).toBe("socket-history-cursor");
          expect(url.searchParams.get("throughEntryId")).toBe(olderItem.id);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: 14,
                items: [
                  {
                    position: 0,
                    visibility: "local",
                    sourceThreadId: THREAD_ID,
                    sourceItemId: olderItem.id,
                    item: olderItem,
                  },
                ],
                nextCursor: null,
                hasMoreHistory: false,
              }),
            ),
          );
        }),
      });
      yield* Queue.offer(harness.inputs, {
        kind: "snapshot",
        snapshotSequence: 14,
        projection: BASE_PROJECTION,
        historyCursor: "socket-history-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 47,
      });

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" && value.history.historyCursor === "socket-history-cursor",
      );
      expect(state.history).toMatchObject({
        historyCursor: "socket-history-cursor",
        hasMoreHistory: true,
        loading: false,
        error: null,
        expanded: false,
        latestLocalTurnOrdinal: 47,
      });
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBeUndefined();
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);

      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      expect((yield* Ref.get(harness.savedThreads)).at(-1)).toMatchObject({
        snapshotSequence: 14,
        historyCursor: "socket-history-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 47,
      });
      expect(yield* harness.loadEarlier(olderItem.id)).toEqual({ _tag: "loaded" });
      const expanded = yield* SubscriptionRef.get(harness.threadState);
      expect(
        Option.getOrThrow(expanded.data).turnItems.some((item) => item.id === olderItem.id),
      ).toBe(true);
      expect(expanded.history.hasMoreHistory).toBe(false);
    }),
  );

  it.effect.each(["complete", "replacement snapshot", "retry"] as const)(
    "holds the pages of a jump until its target loads, then handles %s",
    (mode) =>
      Effect.gen(function* () {
        const common = {
          threadId: THREAD_ID,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed",
          title: null,
          startedAt: "2026-06-20T00:00:00.000Z",
          completedAt: "2026-06-20T00:00:00.000Z",
          updatedAt: "2026-06-20T00:00:00.000Z",
        };
        const message = {
          ...common,
          id: "item:older-message",
          ordinal: 1,
          type: "assistant_message",
          messageId: "message:older",
          text: "COD4 result",
          streaming: false,
        };
        const prompt = {
          ...message,
          id: "item:older-prompt",
          messageId: "message:older-prompt",
          ordinal: 0,
          type: "user_message",
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
          attachments: [],
        };
        const activity = {
          ...common,
          id: "item:older-command",
          ordinal: 2,
          type: "command_execution",
          input: "pwd",
          output: "",
          exitCode: 0,
        };
        const projected = (item: typeof message | typeof activity, position: number) => ({
          position,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          sourceItemId: item.id,
          item,
        });
        const targetStarted = yield* Deferred.make<void>();
        const releaseTarget = yield* Deferred.make<void>();
        let targetRequests = 0;
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request, url) =>
            Effect.gen(function* () {
              expect(url.searchParams.get("throughEntryId")).toBe(prompt.messageId);
              expect(url.searchParams.get("deferWork")).toBe("1");
              expect(url.searchParams.get("view")).toBeNull();
              if (url.searchParams.get("cursor") === "jump-cursor")
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    snapshotSequence: 14,
                    items: [projected(message, 0), projected(activity, 1)],
                    nextCursor: "next-cursor",
                    hasMoreHistory: true,
                  }),
                );
              expect(url.searchParams.get("cursor")).toBe("next-cursor");
              if (targetRequests++ === 0) {
                yield* Deferred.succeed(targetStarted, undefined);
                yield* Deferred.await(releaseTarget);
                if (mode === "retry")
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response("History unavailable", { status: 503 }),
                  );
              }
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 14,
                  items: [projected(prompt, 0)],
                  nextCursor: "before-prompt",
                  hasMoreHistory: true,
                }),
              );
            }),
          ),
        });
        yield* Queue.offer(harness.inputs, {
          ...snapshot(BASE_PROJECTION, 14),
          historyCursor: "jump-cursor",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 47,
        });
        yield* awaitThreadState(
          harness.observed,
          (state) => state.history.historyCursor === "jump-cursor",
        );
        const loading = yield* harness.loadEarlier(prompt.messageId).pipe(Effect.forkScoped);
        yield* Deferred.await(targetStarted);
        // The first page is in hand, and the timeline has not moved for it.
        const held = yield* SubscriptionRef.get(harness.threadState);
        expect(held.history).toMatchObject({ loading: true, historyCursor: "jump-cursor" });
        expect(Option.getOrThrow(held.data).visibleTurnItems).toEqual(
          BASE_PROJECTION.visibleTurnItems,
        );
        if (mode === "replacement snapshot") {
          yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION, 15));
          yield* awaitThreadState(
            harness.observed,
            (state) => state.history.historyCursor === null,
          );
        }
        yield* Deferred.succeed(releaseTarget, undefined);
        const result = yield* Fiber.join(loading);
        if (mode === "replacement snapshot") {
          expect(result).toEqual({ _tag: "noop" });
          const state = yield* SubscriptionRef.get(harness.threadState);
          expect(Option.getOrThrow(state.data).visibleTurnItems).toEqual(
            BASE_PROJECTION.visibleTurnItems,
          );
          expect(state.history.historyCursor).toBeNull();
          return;
        }
        if (mode === "retry") {
          expect(result._tag).toBe("error");
          const failed = yield* SubscriptionRef.get(harness.threadState);
          expect(failed.history).toMatchObject({ loading: false, historyCursor: "jump-cursor" });
          expect(yield* harness.loadEarlier(prompt.messageId)).toEqual({ _tag: "loaded" });
        } else expect(result).toEqual({ _tag: "loaded" });
        const complete = yield* SubscriptionRef.get(harness.threadState);
        expect(complete.history).toMatchObject({
          loading: false,
          historyCursor: "before-prompt",
          error: null,
          latestLocalTurnOrdinal: 47,
        });
        expect(
          Option.getOrThrow(complete.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([prompt.id, message.id, activity.id]);
        expect(Option.getOrThrow(complete.data).turnItems).toHaveLength(3);
      }),
  );

  it.effect.each([false, true])("fills gaps with history start reached: %s", (reachesStart) =>
    Effect.gen(function* () {
      const command = (id: string, ordinal: number) => ({
        id,
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z",
        type: "command_execution",
        input: "pwd",
        output: "",
        exitCode: 0,
      });
      const projected = (item: ReturnType<typeof command>) => ({
        position: 0,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: item.id,
        item,
      });
      const [target, between, late, recent] = [
        command("item:target", 1),
        command("item:between", 2),
        command("item:late", 20),
        command("item:recent", 50),
      ];
      const requests: Array<Record<string, string | null>> = [];
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request, url) => {
          const cursor = url.searchParams.get("cursor");
          const through = url.searchParams.get("throughEntryId");
          requests.push({
            cursor,
            through,
            detach: url.searchParams.get("detach"),
          });
          const page =
            through === between.id
              ? cursor === "before-late"
                ? { items: [projected(between)], nextCursor: "before-between" }
                : { items: [projected(late)], nextCursor: "before-late" }
              : {
                  items: [projected(target)],
                  nextCursor: reachesStart ? null : "before-target",
                  ...(through === null ? {} : { detached: true }),
                };
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                ...page,
                snapshotSequence: 14,
                hasMoreHistory: page.nextCursor !== null,
              }),
            ),
          );
        }),
      });
      const decodeRecent = yield* decodeProjectedTurnItem(projected(recent)).pipe(Effect.orDie);
      yield* Queue.offer(harness.inputs, {
        ...snapshot(
          {
            ...BASE_PROJECTION,
            turnItems: [decodeRecent.item],
            visibleTurnItems: [decodeRecent],
          },
          14,
        ),
        historyCursor: "top-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 47,
      });
      yield* awaitThreadState(
        harness.observed,
        (state) => state.history.historyCursor === "top-cursor",
      );
      const shown = Effect.map(SubscriptionRef.get(harness.threadState), (state) => ({
        rows: Option.getOrThrow(state.data).visibleTurnItems.map((row) => row.sourceItemId),
        history: state.history,
      }));

      expect(yield* harness.loadEarlier(target.id, { detach: true })).toEqual({ _tag: "loaded" });
      expect(yield* shown).toMatchObject({
        rows: [target.id, recent.id],
        history: {
          loading: false,
          historyCursor: reachesStart ? null : "before-target",
          hasMoreHistory: !reachesStart,
          gaps: [{ cursor: "top-cursor", seamItemId: recent.id, afterOrdinal: 1 }],
        },
      });

      const lateUpdate = yield* decodeProjectedTurnItem(projected(late)).pipe(Effect.orDie);
      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 15,
        event: {
          id: EventId.make("late-gap-update"),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt: v2Now,
          payload: lateUpdate.item,
        },
      });
      yield* Queue.offer(harness.inputs, titleUpdated("After the late update", 16));
      yield* awaitThreadState(harness.observed, (value) => value.sequence === 16);
      expect((yield* shown).rows).toEqual([target.id, recent.id]);

      expect(yield* harness.loadEarlier(between.id, { detach: true })).toEqual({
        _tag: "loaded",
      });
      expect(yield* shown).toMatchObject({
        rows: [target.id, between.id, late.id, recent.id],
        history: {
          gaps: [{ cursor: "before-between", seamItemId: between.id, afterOrdinal: 1 }],
        },
      });

      expect(yield* harness.loadEarlier(undefined, { gapSeamItemId: between.id })).toEqual({
        _tag: "loaded",
      });
      const filled = yield* shown;
      expect(filled.rows).toEqual([target.id, between.id, late.id, recent.id]);
      expect(filled.history.gaps).toBeUndefined();
      expect(filled.history).toMatchObject({
        historyCursor: reachesStart ? null : "before-target",
        hasMoreHistory: !reachesStart,
      });
      expect(requests).toEqual([
        { cursor: "top-cursor", through: target.id, detach: "1" },
        { cursor: "top-cursor", through: between.id, detach: "1" },
        { cursor: "before-late", through: between.id, detach: "1" },
        { cursor: "before-between", through: null, detach: null },
      ]);
    }),
  );

  it.effect("restores compact socket snapshot turnItems before reducing and caching", () =>
    Effect.gen(function* () {
      const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const command = (id: string, ordinal: number, threadId = THREAD_ID) =>
        ({
          id: TurnItemId.make(id),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed" as const,
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
          type: "command_execution" as const,
          input: id,
          output: id,
          exitCode: 0,
        }) satisfies OrchestrationV2TurnItem;
      const parentThread = ThreadId.make("thread:compact-parent");
      const inherited = command("parent-item", 1, parentThread);
      const local = [command("local-1", 1), command("local-2", 2)];
      const retainedRequest = {
        ...command("retained-request", 0),
        type: "run_interrupt_request" as const,
        message: "Stop",
      } as unknown as OrchestrationV2TurnItem;
      const visibleTurnItems = [
        {
          position: 0,
          visibility: "inherited" as const,
          sourceThreadId: parentThread,
          sourceItemId: inherited.id,
          item: inherited,
        },
        ...local.map((item, index) => ({
          position: index + 1,
          visibility: "local" as const,
          sourceThreadId: THREAD_ID,
          sourceItemId: item.id,
          item,
        })),
      ];
      const harness = yield* makeHarness();
      yield* Queue.offer(harness.inputs, {
        kind: "snapshot",
        snapshotSequence: 5,
        projection: { ...BASE_PROJECTION, turnItems: [retainedRequest], visibleTurnItems },
        historyCursor: "compact-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 2,
        turnItemsOmitLocalVisible: true,
      });

      const seeded = yield* awaitThreadState(
        harness.observed,
        (value) => value.history.historyCursor === "compact-cursor",
      );
      expect(Option.getOrThrow(seeded.data).turnItems).toEqual([...local, retainedRequest]);
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);
      expect(yield* Ref.get(harness.lastAcceptCompactTurnItems)).toBe(true);

      const updated = { ...local[1]!, output: "updated", ordinal: 2 };
      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 6,
        event: {
          id: EventId.make("event-compact-update"),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt: at,
          payload: updated,
        },
      });
      const live = yield* awaitThreadState(harness.observed, (value) =>
        Option.exists(value.data, (data) =>
          data.turnItems.some(
            (item) => item.type === "command_execution" && item.output === "updated",
          ),
        ),
      );
      expect(Option.getOrThrow(live.data).turnItems.map((item) => String(item.id))).toEqual([
        "local-1",
        "local-2",
        "retained-request",
      ]);

      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const saved = (yield* Ref.get(harness.savedThreads)).at(-1);
      expect(saved?.projection.turnItems.map((item) => String(item.id))).toEqual([
        "local-1",
        "local-2",
        "retained-request",
      ]);
      expect(saved && "turnItemsOmitLocalVisible" in saved).toBe(false);
    }),
  );

  it.effect("installs bounded snapshot history meta and resumes via afterSequence", () =>
    Effect.gen(function* () {
      const httpProjection: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        thread: { ...BASE_PROJECTION.thread, title: "Bounded title" },
      };
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 11, projection: httpProjection },
          history: {
            historyCursor: "opaque-cursor",
            hasMoreHistory: true,
          },
        },
      });
      yield* Queue.offer(harness.inputs, titleUpdated("Live after bounded", 12));

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Live after bounded" &&
          value.history.hasMoreHistory,
      );

      expect(state.history).toMatchObject({
        historyCursor: "opaque-cursor",
        hasMoreHistory: true,
        loading: false,
        error: null,
        expanded: false,
      });
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(11);
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);
      expect(Option.getOrThrow(state.data).thread.title).toBe("Live after bounded");
    }),
  );

  it.effect("legacy warm cache without history meta stays complete (no false load-earlier)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      const state = yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));
      expect(state.history).toMatchObject({
        historyCursor: null,
        hasMoreHistory: false,
        expanded: false,
      });
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBeUndefined();
    }),
  );

  it.effect.each(["disk", "retained"] as const)(
    "retains paging support through a complete bounded %s cache",
    (cacheKind) =>
      Effect.gen(function* () {
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const cold = yield* Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              resumeCache,
              httpSnapshot: {
                _tag: "present",
                snapshot: { snapshotSequence: 4, projection: BASE_PROJECTION },
                history: {
                  historyCursor: null,
                  hasMoreHistory: false,
                  latestLocalTurnOrdinal: null,
                },
              },
            });
            yield* Queue.offer(harness.inputs, titleUpdated("Complete bounded", 5));
            yield* awaitThreadState(
              harness.observed,
              (value) =>
                value.status === "live" &&
                Option.isSome(value.data) &&
                value.data.value.thread.title === "Complete bounded",
            );
            return harness;
          }),
        );
        const saved = (yield* Ref.get(cold.savedThreads)).at(-1);
        expect(saved).toMatchObject({
          snapshotSequence: 5,
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        });

        const warm = yield* makeHarness(
          cacheKind === "retained" ? { resumeCache } : { loadCached: Effect.succeedSome(saved!) },
        );
        yield* Queue.offer(warm.inputs, titleUpdated("Grown while closed", 200));
        yield* awaitThreadState(
          warm.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Grown while closed",
        );
        expect(yield* Ref.get(warm.loaderCalls)).toBe(0);
        expect(yield* Ref.get(warm.lastSubscribeAfterSequence)).toBe(5);
        expect(yield* Ref.get(warm.lastAcceptBoundedSnapshot)).toBe(true);
      }),
  );

  it.effect("socket snapshot clears progressive history meta left from a bounded window", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        cached: {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Warm progressive" },
        },
        cachedHistory: {
          historyCursor: "stale-cursor",
          hasMoreHistory: true,
        },
      });

      yield* Queue.offer(
        harness.inputs,
        snapshot(
          {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Full socket snapshot" },
          },
          CACHED_SNAPSHOT_SEQUENCE + 1,
        ),
      );

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Full socket snapshot" &&
          value.history.historyCursor === null &&
          value.history.hasMoreHistory === false,
      );

      expect(state.history).toMatchObject({
        historyCursor: null,
        hasMoreHistory: false,
        expanded: false,
        loading: false,
        error: null,
      });

      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const saved = (yield* Ref.get(harness.savedThreads)).at(-1);
      expect(saved?.projection.thread.title).toBe("Full socket snapshot");
      expect(saved?.historyCursor).toBeNull();
      expect(saved?.hasMoreHistory).toBe(false);
    }),
  );

  it.effect("installs and advances latestLocalTurnOrdinal for partial progressive windows", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: {
            snapshotSequence: 3,
            projection: {
              ...BASE_PROJECTION,
              thread: { ...BASE_PROJECTION.thread, title: "Watermark seed" },
            },
            latestLocalTurnOrdinal: 15,
          },
          history: {
            historyCursor: "wm-cursor",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 15,
          },
        },
      });

      const seeded = yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Watermark seed" &&
          value.history.latestLocalTurnOrdinal === 15,
      );
      expect(seeded.history.latestLocalTurnOrdinal).toBe(15);

      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const savedSeed = (yield* Ref.get(harness.savedThreads)).at(-1);
      expect(savedSeed?.latestLocalTurnOrdinal).toBe(15);

      const newer = {
        id: TurnItemId.make("item-newer-live"),
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 22,
        status: "completed" as const,
        title: null,
        startedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        type: "command_execution" as const,
        input: "echo newer",
        output: "newer",
        exitCode: 0,
      } satisfies OrchestrationV2TurnItem;

      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 4,
        event: {
          id: EventId.make("event-newer-item"),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
          payload: newer,
        },
      });

      const advanced = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.history.latestLocalTurnOrdinal === 22 &&
          value.data.value.turnItems.some((item) => String(item.id) === String(newer.id)),
      );
      expect(advanced.history.latestLocalTurnOrdinal).toBe(22);
      expect(advanced.history.historyCursor).toBe("wm-cursor");
    }),
  );

  it.effect("falls back to the socket when the HTTP snapshot is only unavailable", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshot: { _tag: "unavailable" },
      });

      yield* Queue.offer(
        harness.inputs,
        snapshot({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Socket title" },
        }),
      );

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Socket title",
      );

      expect(Option.getOrThrow(state.data).thread.title).toBe("Socket title");
      expect(yield* Ref.get(harness.loaderCalls)).toBeGreaterThanOrEqual(1);
      expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);
      expect(yield* Ref.get(harness.removedThreads)).toEqual([]);
    }),
  );

  it.effect("does not recreate a deleted cache from a queued save or finalizer", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const harness = yield* makeHarness().pipe(Effect.provideService(Scope.Scope, scope));
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      yield* TestClock.adjust("500 millis");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);

      yield* Queue.offer(harness.inputs, titleUpdated("Queued before deletion"));
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) && value.data.value.thread.title === "Queued before deletion",
      );
      yield* Queue.offer(harness.inputs, deleted());
      const state = yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "deleted",
      );
      expect(Option.isNone(state.data)).toBe(true);
      expect(yield* Ref.get(harness.removedThreads)).toEqual([THREAD_ID]);

      yield* TestClock.adjust("10 seconds");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);
    }),
  );

  it.effect("caches a running thread once when its view closes, not on each update", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const harness = yield* makeHarness().pipe(Effect.provideService(Scope.Scope, scope));
      const running: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        runs: [
          {
            id: RunId.make("run-running"),
            threadId: THREAD_ID,
            ordinal: 1,
            providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
            modelSelection: BASE_PROJECTION.thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("message-running"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: v2Now,
            startedAt: v2Now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
      };
      yield* Queue.offer(harness.inputs, snapshot(running, 4));
      yield* Queue.offer(harness.inputs, titleUpdated("Streaming update", 5));
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) && value.data.value.thread.title === "Streaming update",
      );
      yield* TestClock.adjust("10 seconds");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(0);

      yield* Scope.close(scope, Exit.void);
      const saved = yield* Ref.get(harness.savedThreads);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.snapshotSequence).toBe(5);
      expect(saved[0]?.projection.thread.title).toBe("Streaming update");
      expect(saved[0]?.projection.runs[0]?.status).toBe("running");
    }),
  );

  it.effect("preserves data after a domain failure and resumes on a replacement session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* Queue.offer(harness.inputs, new Error("stream failed"));

      const state = yield* awaitThreadState(harness.observed, (value) =>
        Option.isSome(value.error),
      );

      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(Option.getOrThrow(state.error)).toBe("stream failed");
      expect(yield* Ref.get(harness.retryCount)).toBe(0);

      yield* harness.replaceSession;
      yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
        Stream.filter((count) => count >= 2),
        Stream.runHead,
      );
      yield* Queue.offer(
        harness.inputs,
        snapshot({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Recovered thread" },
        }),
      );
      const recovered = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Recovered thread",
      );

      expect(Option.isNone(recovered.error)).toBe(true);
      expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
    }),
  );

  it.effect(
    "resubscribes after a snapshot decode defect ends the thread subscription (#23041)",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ httpSnapshot: { _tag: "unavailable" } });
        yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
          Stream.filter((count) => count >= 1),
          Stream.runHead,
        );
        yield* Queue.offer(harness.inputs, TEST_DEFECT);
        const failed = yield* awaitThreadState(harness.observed, (value) =>
          Option.isSome(value.error),
        );
        expect(failed.status).toBe("empty");
        expect(Option.getOrThrow(failed.error)).toBe("Could not synchronize the thread.");

        yield* TestClock.adjust("60 seconds");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);

        yield* Queue.offer(
          harness.inputs,
          snapshot({
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Recovered thread" },
          }),
        );
        const recovered = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Recovered thread",
        );
        expect(Option.isNone(recovered.error)).toBe(true);
      }),
  );

  it.effect("reloads the full snapshot after a resumed replay hits a defect", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      const awaitSubscriptions = (count: number) =>
        SubscriptionRef.changes(harness.subscriptionCount).pipe(
          Stream.filter((value) => value >= count),
          Stream.runHead,
        );
      yield* awaitSubscriptions(1);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);

      // The cursor that died would die again, so the retry drops it at once, without an error.
      yield* Queue.offer(harness.inputs, TEST_DEFECT);
      yield* awaitSubscriptions(2);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBeUndefined();
      expect(Option.isNone((yield* Ref.get(harness.latest)).error)).toBe(true);

      // A failed reload backs off, still from the snapshot.
      yield* Queue.offer(harness.inputs, TEST_DEFECT);
      yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.error));
      yield* TestClock.adjust("60 seconds");
      yield* awaitSubscriptions(3);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBeUndefined();

      yield* Queue.offerAll(harness.inputs, [
        snapshot(
          { ...BASE_PROJECTION, thread: { ...BASE_PROJECTION.thread, title: "Reloaded thread" } },
          CACHED_SNAPSHOT_SEQUENCE + 5,
        ),
        synchronized(),
      ]);
      const live = yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      expect(Option.isNone(live.error)).toBe(true);
      expect(Option.getOrThrow(live.data).thread.title).toBe("Reloaded thread");

      yield* harness.replaceSession;
      yield* awaitSubscriptions(4);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE + 5);
    }),
  );

  it.effect("publishes a 20-event catch-up as one state change at its marker", () =>
    Effect.gen(function* () {
      // Replayed events can predate a backward host clock correction, so only live ones
      // may raise the recorded offset.
      recordServerClock(PREPARED.environmentId, {
        serverTimeMs: 0,
        requestedAtMs: 0,
        receivedAtMs: 0,
      });
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      yield* awaitSubscriptionCount(harness, 1);
      expect(yield* Ref.get(harness.lastRequestCompletionMarker)).toBe(true);
      // The observer replays the current state when it starts; take it so clearing drops it.
      yield* Queue.take(harness.observed);
      yield* Queue.clear(harness.observed);
      // Separate frames, as the server sends a replay.
      for (let index = 1; index <= 20; index += 1) {
        yield* Queue.offer(
          harness.inputs,
          titleUpdated(`Title ${index}`, CACHED_SNAPSHOT_SEQUENCE + index),
        );
        yield* Effect.yieldNow;
      }
      yield* Queue.offer(harness.inputs, synchronized());
      const live = yield* Queue.take(harness.observed);
      expect(live.status).toBe("live");
      expect(Option.getOrThrow(live.data).thread.title).toBe("Title 20");
      expect(toServerClock(PREPARED.environmentId, 0)).toBe(0);

      yield* Queue.offer(harness.inputs, titleUpdated("Live title", CACHED_SNAPSHOT_SEQUENCE + 21));
      const next = yield* Queue.take(harness.observed);
      expect(Option.getOrThrow(next.data).thread.title).toBe("Live title");
      expect(toServerClock(PREPARED.environmentId, 0)).toBe(
        DateTime.toEpochMillis(Option.getOrThrow(next.data).thread.updatedAt),
      );
    }),
  );

  it.effect("announces request resolution only from a synchronized projection", () =>
    Effect.gen(function* () {
      const announced = yield* Queue.unbounded<ThreadRequestsResolved>();
      yield* Effect.acquireRelease(
        Effect.sync(() => onThreadRequestsResolved((event) => Queue.offerUnsafe(announced, event))),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      const harness = yield* makeHarness({
        cached: PROJECTION_WITH_QUESTION,
        completionMarker: true,
      });
      yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "synchronizing" && Option.isSome(value.data),
      );

      // Answered on another device while this client was away.
      yield* Queue.offerAll(harness.inputs, [
        questionResolved(CACHED_SNAPSHOT_SEQUENCE + 1),
        synchronized(),
      ]);

      expect(yield* Queue.take(announced)).toEqual({
        environmentId: TARGET.environmentId,
        threadId: THREAD_ID,
        pendingRequestIds: [],
        unansweredRequestIds: [],
      });
      expect(yield* Queue.size(announced)).toBe(0);
    }),
  );

  // A long batch yields to the scheduler while it applies, so the next attempt
  // can start while the replaced attempt's batch and items are still landing.
  const LONG_BATCH = 1000;

  it.effect(
    "does not apply a replaced attempt's snapshot after the next attempt reads its cursor",
    () =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          streamFor: (subscription) =>
            subscription === 1
              ? Stream.fromArray([
                  synchronized(),
                  snapshot(BASE_PROJECTION, 8),
                  ...Array.from({ length: LONG_BATCH }, (_, index) =>
                    titleUpdated(`Title ${index + 9}`, index + 9),
                  ),
                  snapshot({
                    ...BASE_PROJECTION,
                    thread: { ...BASE_PROJECTION.thread, title: "Stale" },
                  }),
                ]).pipe(
                  Stream.rechunk(1),
                  Stream.concat(
                    Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(Stream.drain),
                  ),
                  Stream.concat(Stream.never),
                )
              : undefined,
        });
        yield* Deferred.await(sent);
        yield* Queue.offer(harness.wakeups, "application-active");
        yield* awaitSubscriptionCount(harness, 2);
        yield* Queue.offer(harness.inputs, titleUpdated("Live", LONG_BATCH + 9));
        const titles: Array<string | undefined> = [];
        yield* awaitThreadState(harness.observed, (value) => {
          titles.push(Option.getOrNull(value.data)?.thread.title);
          return Option.getOrNull(value.data)?.thread.title === "Live";
        });
        // The next attempt started with the snapshot still buffered: its cursor
        // is past the replaced snapshot's sequence but short of the batch end.
        const cursor = yield* Ref.get(harness.lastSubscribeAfterSequence);
        expect(cursor).toBeGreaterThan(8);
        expect(cursor).toBeLessThan(LONG_BATCH + 8);
        expect(titles).not.toContain("Stale");
      }).pipe(
        // A small budget lets the next attempt start between the consumer's
        // batches, before it takes the queued snapshot.
        Effect.provideService(Scheduler.MaxOpsBeforeYield, 50),
      ),
  );

  it.effect("does not apply a replaced attempt's late marker without its dropped prefix", () =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();
      const replay = [
        questionResolved(CACHED_SNAPSHOT_SEQUENCE + 1),
        ...Array.from({ length: 40 }, (_, index) =>
          titleUpdated(`Title ${index}`, CACHED_SNAPSHOT_SEQUENCE + 2 + index),
        ),
        synchronized(),
      ];
      const harness = yield* makeHarness({
        cached: PROJECTION_WITH_QUESTION,
        completionMarker: true,
        streamFor: (subscription) =>
          subscription === 1
            ? Stream.fromArray(replay).pipe(
                Stream.rechunk(1),
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(Stream.drain),
                ),
                Stream.concat(Stream.never),
              )
            : undefined,
      });
      yield* Deferred.await(sent);
      yield* Queue.offer(harness.wakeups, "application-active");
      yield* awaitSubscriptionCount(harness, 2);
      // The next attempt started before the replaced attempt's buffered marker landed.
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
      yield* Queue.offerAll(harness.inputs, [
        ...replay,
        titleUpdated("Live", CACHED_SNAPSHOT_SEQUENCE + 42),
      ]);
      const live = yield* awaitThreadState(
        harness.observed,
        (value) => Option.getOrNull(value.data)?.thread.title === "Live",
      );
      expect(Option.getOrThrow(live.data).runtimeRequests.map((request) => request.status)).toEqual(
        ["resolved"],
      );
    }).pipe(
      // The replaced attempt's items fill the switch buffer, and a small budget
      // lets the next attempt start while the consumer still drains them.
      Effect.provideService(Scheduler.MaxOpsBeforeYield, 5),
    ),
  );

  it.effect("skips an unknown event type and resumes after it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      const unknown = (sequence: number): OrchestrationV2ThreadStreamItem => ({
        kind: "unknown-event",
        sequence,
        eventType: "run.from-a-future-server",
      });
      const occurredAt = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
      yield* Queue.offerAll(harness.inputs, [
        {
          kind: "event",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
          event: {
            id: EventId.make("event-message"),
            type: "message.updated",
            threadId: THREAD_ID,
            occurredAt,
            payload: {
              id: MessageId.make("message-before"),
              threadId: THREAD_ID,
              runId: null,
              nodeId: null,
              role: "assistant",
              text: "Before",
              streaming: false,
              attachments: [],
              createdBy: "agent",
              creationSource: "provider",
              createdAt: occurredAt,
              updatedAt: occurredAt,
            },
          },
        },
        unknown(CACHED_SNAPSHOT_SEQUENCE + 2),
        titleUpdated("After", CACHED_SNAPSHOT_SEQUENCE + 3),
        unknown(CACHED_SNAPSHOT_SEQUENCE + 4),
        synchronized(),
      ]);
      const live = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "After",
      );
      expect(Option.isNone(live.error)).toBe(true);
      expect(Option.getOrThrow(live.data).messages.map((message) => message.text)).toEqual([
        "Before",
      ]);

      yield* harness.replaceSession;
      yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
        Stream.filter((count) => count >= 2),
        Stream.runHead,
      );
      expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE + 4);
    }),
  );

  it.effect(
    "does not resubscribe onto an unprobed lease on wake when supervisor exposes leaseVerified",
    () =>
      Effect.gen(function* () {
        const leaseVerified = yield* PubSub.unbounded<RpcSession.RpcSession>();
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          leaseVerified,
        });
        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);

        // Raw wakeup must NOT trigger a resubscribe while lease probe is unverified.
        yield* Queue.offer(harness.wakeups, "application-active-long");
        yield* TestClock.adjust("50 millis");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);

        // Emitting leaseVerified for the active session resyncs once.
        const active = Option.getOrThrow(yield* SubscriptionRef.get(harness.supervisorSession));
        yield* PubSub.publish(leaseVerified, active);
        yield* awaitSubscriptionCount(harness, 2);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
      }),
  );

  it.effect(
    "pipelines subscribeThread via readBootSyncCursorSync before loadThread resolves and merges deltas",
    () =>
      Effect.gen(function* () {
        const releaseCache =
          yield* Deferred.make<Option.Option<OrchestrationV2ThreadDetailSnapshot>>();
        const streamConsumed = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          completionMarker: true,
          initialConfig: Effect.never,
          readBootSyncCursorSync: () => ({
            activeThreadId: THREAD_ID,
            threadSequence: CACHED_SNAPSHOT_SEQUENCE,
          }),
          loadCached: Deferred.await(releaseCache),
          streamFor: () =>
            Stream.make(
              titleUpdated("Boot pipelined", CACHED_SNAPSHOT_SEQUENCE + 1),
              synchronized(),
            ).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.succeed(streamConsumed, undefined)).pipe(Stream.drain),
              ),
              Stream.concat(Stream.never),
            ),
        });

        // subscribeThread fires immediately from the boot cursor without waiting on loadThread or initialConfig!
        yield* awaitSubscriptionCount(harness, 1);
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
        expect(yield* Ref.get(harness.loaderCalls)).toBe(0);

        // Wait until the subscription stream has pulled both items while loadThread is still pending.
        yield* Deferred.await(streamConsumed);
        expect(Option.isNone((yield* Ref.get(harness.latest)).data)).toBe(true);
        expect((yield* Ref.get(harness.latest)).status).not.toBe("live");

        // Completing loadThread hydrates the thread and applies the buffered delta cleanly.
        yield* Deferred.succeed(
          releaseCache,
          Option.some({
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: BASE_PROJECTION,
          }),
        );
        const live = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.getOrNull(value.data)?.thread.title === "Boot pipelined",
        );
        expect(live.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
      }),
  );

  it.effect(
    "self-heals when readBootSyncCursorSync had a cursor but loadThread returns missing cache",
    () =>
      Effect.gen(function* () {
        const releaseCache =
          yield* Deferred.make<Option.Option<OrchestrationV2ThreadDetailSnapshot>>();
        const harness = yield* makeHarness({
          completionMarker: true,
          socketSnapshots: true,
          readBootSyncCursorSync: () => ({
            activeThreadId: THREAD_ID,
            threadSequence: CACHED_SNAPSHOT_SEQUENCE,
          }),
          loadCached: Deferred.await(releaseCache),
        });

        yield* awaitSubscriptionCount(harness, 1);
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);

        // Boot-cursor replay batch arrives, then disk cache turns out to be missing.
        yield* Queue.offerAll(harness.inputs, [
          titleUpdated("Should be discarded", CACHED_SNAPSHOT_SEQUENCE + 1),
          synchronized(),
        ]);
        yield* Deferred.succeed(releaseCache, Option.none());

        // Subscription self-heals by resubscribing without afterSequence (full snapshot).
        yield* awaitSubscriptionCount(harness, 2);
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBeUndefined();
        yield* Queue.offerAll(harness.inputs, [
          snapshot(
            { ...BASE_PROJECTION, thread: { ...BASE_PROJECTION.thread, title: "Self-healed" } },
            CACHED_SNAPSHOT_SEQUENCE + 5,
          ),
          synchronized(),
        ]);
        const live = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" && Option.getOrNull(value.data)?.thread.title === "Self-healed",
        );
        expect(live.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 5);
      }),
  );

  it.effect(
    "notifies perf probe when thread synchronized completes on initial sync and warm resume even with unchanged message count",
    () =>
      Effect.gen(function* () {
        const synced: Array<readonly [string, string, number]> = [];
        const previousProbe = (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe;
        (
          globalThis as {
            __t3PerfProbe?: {
              onThreadSynchronized: (
                environmentId: string,
                threadId: string,
                messageCount: number,
              ) => void;
            };
          }
        ).__t3PerfProbe = {
          onThreadSynchronized: (environmentId, threadId, messageCount) => {
            synced.push([environmentId, threadId, messageCount]);
          },
        };
        return yield* Effect.gen(function* () {
          const harness = yield* makeHarness({
            completionMarker: true,
            socketSnapshots: true,
          });

          yield* awaitSubscriptionCount(harness, 1);
          yield* Queue.offerAll(harness.inputs, [snapshot(BASE_PROJECTION, 10), synchronized()]);
          yield* awaitThreadState(harness.observed, (value) => value.status === "live");
          expect(synced).toEqual([
            [TARGET.environmentId, THREAD_ID, BASE_PROJECTION.messages.length],
          ]);

          // Seamless speculative replacement swaps Some(s1) -> Some(s2) with 0 new messages.
          yield* harness.replaceSession;
          yield* awaitSubscriptionCount(harness, 2);
          // Nothing emits before the server's synchronized marker arrives.
          expect(synced).toEqual([
            [TARGET.environmentId, THREAD_ID, BASE_PROJECTION.messages.length],
          ]);
          yield* Queue.offer(harness.inputs, synchronized());
          yield* awaitThreadState(harness.observed, (value) => value.status === "live");
          expect(synced).toEqual([
            [TARGET.environmentId, THREAD_ID, BASE_PROJECTION.messages.length],
            [TARGET.environmentId, THREAD_ID, BASE_PROJECTION.messages.length],
          ]);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (previousProbe === undefined) {
                delete (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe;
              } else {
                (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe = previousProbe;
              }
            }),
          ),
        );
      }),
  );
});
