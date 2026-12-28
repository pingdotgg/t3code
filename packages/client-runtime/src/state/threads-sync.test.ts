import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "../platform/orchestrationCache.ts";
import * as RpcSession from "../rpc/session.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { onThreadRequestsResolved, type ThreadRequestsResolved } from "./threadRequests.ts";
import { MAX_AUTO_CONTINUE_HISTORY_PAGES } from "./threadHistoryMerge.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import { makeEnvironmentThreadState, saveLatestThreadPage } from "./environmentThreads.ts";
import { isThreadCatchingUp, resolveThreadSyncPhase } from "./threadState.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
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
    socketOpened: Effect.void,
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
  readonly connected?: boolean;
  readonly resumeCache?: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]>;
  readonly loadCached?: ReturnType<Persistence.EnvironmentCacheStore["Service"]["loadThread"]>;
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
  const lastBackground = yield* Ref.make<true | undefined>(undefined);
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const savedThreads = yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>>([]);
  const backgroundSaves = yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>>([]);
  const removedThreads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>(
    options?.connected === true
      ? { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "connected" }
      : AVAILABLE_CONNECTION_STATE,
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
      readonly background?: true;
    }) =>
      Stream.unwrap(
        Effect.all([
          Ref.set(lastSubscribeAfterSequence, input.afterSequence),
          Ref.set(lastRequestCompletionMarker, input.requestCompletionMarker === true),
          Ref.set(lastAcceptBoundedSnapshot, input.acceptBoundedSnapshot),
          Ref.set(lastAcceptCompactTurnItems, input.acceptCompactTurnItems),
          Ref.set(lastBackground, input.background),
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
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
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
    saveThreadIfNewer: (_environmentId, thread, wanted) =>
      wanted()
        ? Ref.update(backgroundSaves, (current) => [...current, thread]).pipe(Effect.as(true))
        : Effect.succeed(false),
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
      range?: ThreadHistoryController.ThreadHistoryRangeRequest,
    ) =>
      historyController.loadEarlier(
        TARGET.environmentId,
        THREAD_ID,
        throughEntryId,
        undefined,
        range,
      ),
    reconcilePendingWork: historyController.reconcilePendingWork(TARGET.environmentId, THREAD_ID),
    saveLatestThreadPage: (unread: () => boolean) =>
      saveLatestThreadPage(THREAD_ID, unread, { cache, snapshotLoader, historyGap: false }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      ),
    /** The service over this harness's connection, as the one registered environment. */
    threads: Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(new Map([[TARGET.environmentId, {}]]));
      const registry = {
        entries,
        run: (_environmentId: EnvironmentId, effect: Effect.Effect<unknown>) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId: EnvironmentId, stream: Stream.Stream<unknown>) =>
          // Switches on the entries like the real registry, so a stream starts after its reader.
          SubscriptionRef.changes(entries).pipe(
            Stream.switchMap(() =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            ),
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      const context = yield* Layer.build(
        EnvironmentThreads.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
              Layer.succeed(Persistence.EnvironmentCacheStore, cache),
              Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
              // The harness's own sync registers a loader for the same thread, which would answer here.
              ThreadHistoryController.layer,
              options?.historyHttpClient === undefined
                ? Layer.empty
                : Layer.succeed(HttpClient.HttpClient, options.historyHttpClient),
            ),
          ),
        ),
      );
      return Context.get(context, EnvironmentThreads.EnvironmentThreads);
    }),
    backgroundSaves,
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
    lastBackground,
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
    payload: {
      ...PENDING_QUESTION,
      status: "resolved",
      resolvedAt: v2Now,
      answers: { color: "Red" },
    },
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

  describe("a saved copy that may lack items", () => {
    const loadCached = Effect.succeedSome({
      snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
      projection: BASE_PROJECTION,
      mayMissItems: true as const,
    });

    it.effect("resumes first, then takes a snapshot without leaving live", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ loadCached, completionMarker: true });
        yield* awaitSubscriptionCount(harness, 1);
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
        yield* Queue.offer(harness.inputs, synchronized());
        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        yield* awaitSubscriptionCount(harness, 2);
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBeUndefined();
        expect((yield* SubscriptionRef.get(harness.threadState)).status).toBe("live");

        const complete = { ...BASE_PROJECTION, turnItems: [QUESTION_CARD] };
        yield* Queue.offerAll(harness.inputs, [
          snapshot(complete, CACHED_SNAPSHOT_SEQUENCE),
          synchronized(),
        ]);
        yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" && Option.getOrThrow(value.data).turnItems.length === 1,
        );
        yield* TestClock.adjust("500 millis");
        expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
      }),
    );

    it.effect("resumes again when the snapshot fails, and is not saved as complete", () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({ loadCached, completionMarker: true }).pipe(
          Effect.provideService(Scope.Scope, scope),
        );
        yield* Queue.offer(harness.inputs, synchronized());
        yield* awaitSubscriptionCount(harness, 2);
        yield* Queue.offer(
          harness.inputs,
          new OrchestrationV2GetThreadProjectionError({ threadId: THREAD_ID, message: "gone" }),
        );
        yield* TestClock.adjust("1 second");
        yield* awaitSubscriptionCount(harness, 3);
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
        const resumed = yield* SubscriptionRef.get(harness.threadState);
        expect(Option.isSome(resumed.data) && Option.isNone(resumed.error)).toBe(true);

        yield* Queue.offerAll(harness.inputs, [
          titleUpdated("Live title", CACHED_SNAPSHOT_SEQUENCE + 1),
          synchronized(),
        ]);
        yield* awaitThreadState(
          harness.observed,
          (value) => Option.getOrNull(value.data)?.thread.title === "Live title",
        );
        yield* Scope.close(scope, Exit.void);
        expect(yield* Ref.get(harness.savedThreads)).toEqual([]);
      }),
    );

    it.effect("a replayed deletion clears it without asking for a snapshot", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ loadCached, completionMarker: true });
        yield* Queue.offerAll(harness.inputs, [
          deleted(CACHED_SNAPSHOT_SEQUENCE + 1),
          synchronized(),
        ]);
        yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
        expect(yield* Ref.get(harness.removedThreads)).toEqual([THREAD_ID]);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);
      }),
    );
  });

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
    it.effect("a failed earlier page shows no request URL or cursor", () =>
      Effect.gen(function* () {
        const cursor = "eyJ2IjoxLCJzZXEiOjE2NjR9";
        const harness = yield* makeHarness({
          cached: cachedItem(command("tail", "completed", 0, 1)),
          cachedHistory: { historyCursor: cursor, hasMoreHistory: true },
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
            ),
          ),
        });
        const result = yield* harness.loadEarlier();
        const shown = (yield* SubscriptionRef.get(harness.threadState)).history.error ?? "";
        expect(result._tag).toBe("error");
        for (const text of [shown, result._tag === "error" ? result.message : ""]) {
          expect(text).not.toContain("/api/orchestration/threads/");
          expect(text).not.toContain(cursor);
          expect(text).not.toMatch(/^Remote environment endpoint/);
        }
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
      ["a lone human steer", message("steer", "user"), false, ["3"]],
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
          expect(
            Option.getOrThrow(afterSecond.data).messages.some(
              (entry) => entry.id === MessageId.make("opener") && entry.text === "Run every check",
            ),
          ).toBe(true);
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

    it.effect(
      "does not revert live status to synchronizing when history merge races with synchronized",
      () =>
        Effect.gen(function* () {
          const older = command("older-command", "completed", 0, 1);
          const httpStarted = yield* Deferred.make<void>();
          const releaseHttp = yield* Deferred.make<void>();
          const streamReady = yield* Deferred.make<void>();
          const applying = yield* Deferred.make<void>();
          const batchDone = yield* Deferred.make<void>();
          const update = titleUpdated("Catch-up", CACHED_SNAPSHOT_SEQUENCE + 1);
          if (update.kind !== "event") return yield* Effect.die("Expected an event");
          let sequenceReads = 0;
          Object.defineProperty(update, "sequence", {
            get: () => {
              if (++sequenceReads === 2) Deferred.doneUnsafe(applying, Exit.void);
              return CACHED_SNAPSHOT_SEQUENCE + 1;
            },
          });

          let decodedBeforeRelease = false;
          const harness = yield* makeHarness({
            cached: BASE_PROJECTION,
            cachedHistory: { historyCursor: "older", hasMoreHistory: true },
            completionMarker: true,
            streamFor: () =>
              Stream.unwrap(
                Deferred.await(streamReady).pipe(
                  Effect.as(
                    Stream.concat(
                      Stream.fromArray([update, synchronized()]),
                      Stream.concat(
                        Stream.fromEffect(Deferred.succeed(batchDone, undefined)).pipe(
                          Stream.drain,
                        ),
                        Stream.never,
                      ),
                    ),
                  ),
                ),
              ),
            historyHttpClient: HttpClient.make((request) =>
              Deferred.succeed(httpStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHttp)),
                Effect.map(() => {
                  const payload = {
                    snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                    items: [localRow(older, 0)],
                    nextCursor: null,
                    hasMoreHistory: false,
                  };
                  const response = historyPage(request, [localRow(older, 0)], null);
                  const bytes = new TextEncoder().encode(JSON.stringify(payload));
                  const buffer = bytes.buffer.slice(
                    bytes.byteOffset,
                    bytes.byteOffset + bytes.byteLength,
                  );
                  Object.defineProperty(response, "arrayBuffer", {
                    value: Effect.sync(() => {
                      decodedBeforeRelease = true;
                      return buffer;
                    }),
                  });
                  return response;
                }),
              ),
            ),
          });

          yield* awaitSubscriptionCount(harness, 1);
          yield* awaitThreadState(harness.observed, (value) => value.status === "synchronizing");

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
          yield* Deferred.await(httpStarted);

          // Hold threadState so receiveItems acquires applyLock while awaitingCompletion is still
          // true, then blocks before committing "live" and clearing awaitingCompletion.
          yield* harness.threadState.semaphore.take(1);
          yield* Effect.gen(function* () {
            yield* Deferred.succeed(streamReady, undefined);
            yield* Deferred.await(applying);

            yield* Deferred.succeed(releaseHttp, undefined);
            dispatcher.flush();
          }).pipe(Effect.ensuring(harness.threadState.semaphore.release(1)));

          expect(decodedBeforeRelease).toBe(true);
          yield* Deferred.await(batchDone);
          dispatcher.flush();
          expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });

          const final = yield* SubscriptionRef.get(harness.threadState);
          expect(final.status).toBe("live");
          expect(Option.getOrThrow(final.data).thread.title).toBe("Catch-up");
          expect(
            Option.getOrThrow(final.data).visibleTurnItems.some(
              (row) => row.sourceItemId === older.id,
            ),
          ).toBe(true);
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

    it.effect("does not save a copy that may lack items after a snapshot replaced it", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          loadCached: Effect.succeedSome({
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: cached,
            mayMissItems: true as const,
          }),
          completionMarker: true,
          ...serverItems({ "cached-command": command("cached-command", "completed", 0) }),
        });
        yield* Queue.offer(harness.inputs, synchronized());
        yield* awaitSubscriptionCount(harness, 2);
        // An active run keeps the replacement itself out of the cache.
        const running: OrchestrationV2ThreadProjection = {
          ...cached,
          thread: { ...cached.thread, title: "Replacement" },
          runs: [
            {
              id: RunId.make("run-running"),
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: cached.thread.providerInstanceId,
              modelSelection: cached.thread.modelSelection,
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
        yield* Queue.offerAll(harness.inputs, [
          snapshot(running, CACHED_SNAPSHOT_SEQUENCE),
          synchronized(),
        ]);
        yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" && Option.getOrThrow(value.data).thread.title === "Replacement",
        );

        yield* harness.reconcilePendingWork;
        yield* TestClock.adjust("500 millis");

        expect(statuses(yield* SubscriptionRef.get(harness.threadState)).pending).toEqual([]);
        expect(yield* Ref.get(harness.savedThreads)).toEqual([]);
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

    it.effect(
      "keeps an in-flight earlier-history load valid during reconcilePendingWork while replacement snapshots abort it",
      () =>
        Effect.gen(function* () {
          const firstStarted = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          const secondStarted = yield* Deferred.make<void>();
          const releaseSecond = yield* Deferred.make<void>();
          const page1Prompt = message("turn_start", "user", "page-1-prompt", 0);
          const page2Command = command("page-2-command", "completed", 0, 0);
          const harness = yield* makeHarness({
            cached,
            cachedHistory,
            historyHttpClient: HttpClient.make((request, url) => {
              const cursor = url.searchParams.get("cursor");
              if (cursor === "older") {
                return Deferred.succeed(firstStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFirst)),
                  Effect.as(
                    historyPage(
                      request,
                      [localRow(page1Prompt as OrchestrationV2TurnItem, 0)],
                      "oldest",
                    ),
                  ),
                );
              }
              return Deferred.succeed(secondStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSecond)),
                Effect.as(historyPage(request, [localRow(page2Command, 0)], null)),
              );
            }),
            ...serverItems({ "cached-command": command("cached-command", "completed", 0) }),
          });

          const firstLoad = yield* harness.loadEarlier().pipe(Effect.forkChild);
          yield* Deferred.await(firstStarted);
          expect((yield* SubscriptionRef.get(harness.threadState)).history.loading).toBe(true);

          yield* harness.reconcilePendingWork;
          const midFetch = yield* SubscriptionRef.get(harness.threadState);
          expect(statuses(midFetch)).toEqual(settledStatuses);
          expect(midFetch.history.loading).toBe(true);

          yield* Deferred.succeed(releaseFirst, undefined);
          expect(yield* Fiber.join(firstLoad)).toEqual({ _tag: "loaded" });

          const afterFirst = yield* SubscriptionRef.get(harness.threadState);
          expect(afterFirst.history).toMatchObject({
            historyCursor: "oldest",
            hasMoreHistory: true,
            loading: false,
            error: null,
          });
          expect(
            Option.getOrThrow(afterFirst.data).visibleTurnItems.some(
              (row) => row.sourceItemId === page1Prompt.id,
            ),
          ).toBe(true);
          expect(
            Option.getOrThrow(afterFirst.data).turnItems.find(
              (item) => item.id === TurnItemId.make("cached-command"),
            )?.status,
          ).toBe("completed");

          // Subsequent non-work load is not stuck on busy, and a replacement snapshot sharing
          // the same cursor still aborts the stale fetch and clears history.loading.
          const secondLoad = yield* harness.loadEarlier().pipe(Effect.forkChild);
          yield* Deferred.await(secondStarted);
          expect((yield* SubscriptionRef.get(harness.threadState)).history.loading).toBe(true);

          const replacement: OrchestrationV2ThreadProjection = {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Replacement" },
          };
          yield* Queue.offer(harness.inputs, {
            ...snapshot(replacement, CACHED_SNAPSHOT_SEQUENCE + 10),
            historyCursor: "oldest",
            hasMoreHistory: true,
          });
          yield* awaitThreadState(
            harness.observed,
            (value) => Option.getOrNull(value.data)?.thread.title === "Replacement",
          );
          expect((yield* SubscriptionRef.get(harness.threadState)).history.loading).toBe(false);

          yield* Deferred.succeed(releaseSecond, undefined);
          expect(yield* Fiber.join(secondLoad)).toEqual({ _tag: "noop" });
          const afterReplace = yield* SubscriptionRef.get(harness.threadState);
          expect(afterReplace.history).toMatchObject({
            historyCursor: "oldest",
            hasMoreHistory: true,
            loading: false,
            error: null,
          });
          expect(Option.getOrThrow(afterReplace.data).visibleTurnItems).toEqual([]);
        }),
    );
  });

  it.effect.each(["complete", "replacement snapshot", "retry", "a cancelled Home jump"] as const)(
    "holds the pages of a jump until its target loads, then handles %s",
    (mode) =>
      Effect.gen(function* () {
        const throughStart = mode === "a cancelled Home jump";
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
        const targetInterrupted = yield* Deferred.make<void>();
        let targetRequests = 0;
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request, url) =>
            Effect.gen(function* () {
              expect(url.searchParams.get("throughEntryId")).toBe(
                throughStart ? null : prompt.messageId,
              );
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
                yield* Deferred.await(releaseTarget).pipe(
                  Effect.onInterrupt(() => Deferred.succeed(targetInterrupted, undefined)),
                );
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
                  nextCursor: throughStart ? null : "before-prompt",
                  hasMoreHistory: !throughStart,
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
        const loading = yield* harness
          .loadEarlier(
            throughStart ? undefined : prompt.messageId,
            throughStart ? { throughStart } : undefined,
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(targetStarted);
        // The first page is in hand, and the timeline has not moved for it.
        const held = yield* SubscriptionRef.get(harness.threadState);
        expect(held.history).toMatchObject({ loading: true, historyCursor: "jump-cursor" });
        expect(Option.getOrThrow(held.data).visibleTurnItems).toEqual(
          BASE_PROJECTION.visibleTurnItems,
        );
        if (throughStart) {
          yield* Fiber.interrupt(loading);
          expect(yield* Deferred.isDone(targetInterrupted)).toBe(true);
          const cancelled = yield* SubscriptionRef.get(harness.threadState);
          expect(cancelled.history).toMatchObject({ loading: false, historyCursor: "jump-cursor" });
          expect(Option.getOrThrow(cancelled.data).visibleTurnItems).toEqual(
            BASE_PROJECTION.visibleTurnItems,
          );
          expect(yield* harness.loadEarlier(undefined, { throughStart })).toEqual({
            _tag: "loaded",
          });
          return;
        }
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

  it.effect("fills gaps before reaching the start of history", () =>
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
                  nextCursor: "before-target",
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
          historyCursor: "before-target",
          hasMoreHistory: true,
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
        historyCursor: "before-target",
        hasMoreHistory: true,
      });
      expect(requests).toEqual([
        { cursor: "top-cursor", through: target.id, detach: "1" },
        { cursor: "top-cursor", through: between.id, detach: "1" },
        { cursor: "before-late", through: between.id, detach: "1" },
        { cursor: "before-between", through: null, detach: null },
      ]);
    }),
  );

  it.effect("a snapshot's prompt gap fills up to the prompt and passes older rows to the top", () =>
    Effect.gen(function* () {
      const command = (id: string, ordinal: number, runId: string | null = null) => ({
        id,
        threadId: THREAD_ID,
        runId,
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
      const [older, prompt, middle, recent] = [
        command("item:older", 5),
        command("item:prompt", 10, "run:long"),
        command("item:middle", 20, "run:long"),
        command("item:recent", 50, "run:long"),
      ];
      const cursors: Array<string | null> = [];
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request, url) => {
          cursors.push(url.searchParams.get("cursor"));
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                items: [projected(older), projected(prompt), projected(middle)],
                nextCursor: "before-older",
                hasMoreHistory: true,
                snapshotSequence: 14,
              }),
            ),
          );
        }),
      });
      const shownItems = yield* Effect.forEach([prompt, recent], (item) =>
        decodeProjectedTurnItem(projected(item)),
      ).pipe(Effect.orDie);
      yield* Queue.offer(harness.inputs, {
        ...snapshot(
          {
            ...BASE_PROJECTION,
            turnItems: shownItems.map((row) => row.item),
            visibleTurnItems: shownItems,
          },
          14,
        ),
        historyCursor: "before-prompt",
        historyGapCursor: "before-recent",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 50,
      });
      const opened = yield* awaitThreadState(
        harness.observed,
        (state) => state.history.historyCursor === "before-prompt",
      );
      expect(opened.history.gaps).toEqual([
        {
          cursor: "before-recent",
          seamItemId: recent.id,
          ordinal: 50,
          afterOrdinal: 10,
          runId: "run:long",
        },
      ]);

      expect(yield* harness.loadEarlier(undefined, { gapSeamItemId: recent.id })).toEqual({
        _tag: "loaded",
      });
      const filled = yield* SubscriptionRef.get(harness.threadState);
      expect(
        Option.getOrThrow(filled.data).visibleTurnItems.map((row) => row.sourceItemId),
      ).toEqual([older.id, prompt.id, middle.id, recent.id]);
      expect(filled.history.gaps).toBeUndefined();
      expect(filled.history).toMatchObject({ historyCursor: "before-older", hasMoreHistory: true });
      expect(cursors).toEqual(["before-recent"]);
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

  it.effect("saves a finished thread's latest page unless someone is reading the thread", () =>
    Effect.gen(function* () {
      const latestPage: ThreadSnapshotLoadResult = {
        _tag: "present",
        snapshot: {
          snapshotSequence: 11,
          projection: {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Latest page" },
          },
        },
        history: { historyCursor: "opaque-cursor", hasMoreHistory: true },
      };
      const harness = yield* makeHarness({
        cached: BASE_PROJECTION,
        socketSnapshots: true,
        httpSnapshot: latestPage,
      });
      yield* awaitSubscriptionCount(harness, 1);
      const ref = { environmentId: TARGET.environmentId, threadId: THREAD_ID };
      const threads = yield* harness.threads;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const live = yield* Deferred.make<void>();
          yield* threads.changes(ref).pipe(
            Stream.filter((value) => value.status === "live"),
            Stream.runForEach(() => Deferred.succeed(live, undefined)),
            Effect.forkScoped,
          );
          yield* Deferred.await(live);
          const loads = yield* Ref.get(harness.loaderCalls);
          yield* threads.saveLatestPage(ref);
          expect(yield* Ref.get(harness.loaderCalls)).toBe(loads);
        }),
      );

      // The turn finishes just after the reader leaves, inside the resume TTL. The next open
      // paints it before the server answers.
      const subscriptions = yield* SubscriptionRef.get(harness.subscriptionCount);
      yield* threads.saveLatestPage(ref);
      const reopened = yield* threads.changes(ref).pipe(Stream.runHead);
      expect(Option.getOrThrow(Option.getOrThrow(reopened).data).thread.title).toBe("Latest page");
      expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(subscriptions);
      expect(yield* Ref.get(harness.backgroundSaves)).toMatchObject([
        {
          snapshotSequence: 11,
          historyCursor: "opaque-cursor",
          hasMoreHistory: true,
          projection: { thread: { title: "Latest page" } },
        },
      ]);

      // A reader that opens while the page is on its way keeps the saved copy to itself.
      yield* harness.saveLatestThreadPage(() => false);
      expect(yield* Ref.get(harness.backgroundSaves)).toHaveLength(1);

      // The shell can list a finished thread over HTTP before the socket is ready.
      yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
      const early = yield* harness
        .saveLatestThreadPage(() => true)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* harness.replaceSession;
      yield* Fiber.join(early);
      expect(yield* Ref.get(harness.backgroundSaves)).toHaveLength(2);

      // A server that does not page snapshots would answer with the whole thread.
      const unpaged = yield* makeHarness({ httpSnapshot: latestPage, completionMarker: true });
      yield* awaitSubscriptionCount(unpaged, 1);
      const unpagedLoads = yield* Ref.get(unpaged.loaderCalls);
      yield* unpaged.saveLatestThreadPage(() => true);
      expect(yield* Ref.get(unpaged.loaderCalls)).toBe(unpagedLoads);
    }),
  );

  it.effect(
    "tells the server when a warm thread gains and loses its reader, without a reload",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          httpSnapshot: {
            _tag: "present",
            snapshot: { snapshotSequence: 11, projection: BASE_PROJECTION },
          },
        });
        yield* awaitSubscriptionCount(harness, 1);
        const ref = { environmentId: TARGET.environmentId, threadId: THREAD_ID };
        const threads = yield* harness.threads;
        const statuses: Array<string> = [];
        const live = yield* Deferred.make<void>();
        yield* threads.changes(ref, { background: true }).pipe(
          Stream.runForEach((value) => {
            statuses.push(value.status);
            return value.status === "live" ? Deferred.succeed(live, undefined) : Effect.void;
          }),
          Effect.forkScoped,
        );
        yield* Deferred.await(live);
        expect(yield* Ref.get(harness.lastBackground)).toBe(true);
        const loads = yield* Ref.get(harness.loaderCalls);
        statuses.length = 0;

        const reader = yield* threads.changes(ref).pipe(Stream.runDrain, Effect.forkChild);
        yield* awaitSubscriptionCount(harness, 3);
        expect(yield* Ref.get(harness.lastBackground)).toBeUndefined();
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(11);

        yield* Fiber.interrupt(reader);
        yield* TestClock.adjust("2 seconds");
        yield* awaitSubscriptionCount(harness, 4);
        expect(yield* Ref.get(harness.lastBackground)).toBe(true);
        expect(yield* Ref.get(harness.loaderCalls)).toBe(loads);
        expect(statuses.every((status) => status === "live")).toBe(true);
      }),
  );

  it.effect("loads earlier history as soon as a thread reopened from memory shows (#69563)", () =>
    Effect.gen(function* () {
      const requests: Array<string | null> = [];
      const harness = yield* makeHarness({
        cached: BASE_PROJECTION,
        cachedHistory: { historyCursor: "older", hasMoreHistory: true },
        historyHttpClient: HttpClient.make((request, url) => {
          requests.push(url.searchParams.get("throughEntryId"));
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                items: [],
                nextCursor: null,
                hasMoreHistory: false,
              }),
            ),
          );
        }),
      });
      const ref = { environmentId: TARGET.environmentId, threadId: THREAD_ID };
      const threads = yield* harness.threads;
      const awaitLive = threads
        .changes(ref)
        .pipe(Stream.filter((state) => state.status === "live"));

      yield* awaitLive.pipe(Stream.runHead);

      const answer = yield* awaitLive.pipe(
        Stream.mapEffect((state) => {
          expect(state.history.hasMoreHistory).toBe(true);
          return threads.loadEarlier(ref, { throughEntryId: "first-message" });
        }),
        Stream.runHead,
      );
      expect(Option.getOrThrow(answer)).toEqual({ _tag: "loaded" });
      expect(requests).toEqual(["first-message"]);
    }),
  );

  it.effect.each(["with news", "without news"] as const)(
    "a thread reopened from memory is catching up until its sync answers %s (#69562)",
    (kind) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          completionMarker: true,
          connected: true,
          resumeCache: {
            owner: undefined,
            snapshot: {
              state: {
                ...EMPTY_ENVIRONMENT_THREAD_STATE,
                data: Option.some(BASE_PROJECTION),
                status: "live",
              },
              sequence: CACHED_SNAPSHOT_SEQUENCE,
              persisted: true,
            },
          },
        });
        yield* awaitSubscriptionCount(harness, 1);
        const reopened = yield* SubscriptionRef.get(harness.threadState);
        expect(reopened.status).toBe("live");
        expect(isThreadCatchingUp(reopened)).toBe(true);

        yield* Queue.offerAll(harness.inputs, [
          ...(kind === "with news" ? [titleUpdated("News", CACHED_SNAPSHOT_SEQUENCE + 1)] : []),
          synchronized(),
        ]);
        // The state that stops catching up must already hold what the sync brought.
        const caughtUp = yield* awaitThreadState(
          harness.observed,
          (state) => !isThreadCatchingUp(state),
        );
        expect(caughtUp.status).toBe("live");
        expect(Option.getOrThrow(caughtUp.data).thread.title).toBe(
          kind === "with news" ? "News" : BASE_PROJECTION.thread.title,
        );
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

  it.effect(
    "reopening a saved thread advances its warm cursor without rewriting the transcript",
    () =>
      Effect.gen(function* () {
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const visit = (
          sequence: number,
          lastVisitedAt: DateTime.Utc,
        ): OrchestrationV2ThreadStreamItem => ({
          kind: "event",
          sequence,
          event: {
            id: EventId.make(`open-${sequence}`),
            type: "thread.visit-recorded",
            threadId: THREAD_ID,
            occurredAt: v2Now,
            payload: { lastVisitedAt, opens: { openedAt: sequence, score: 1, picks: [] } },
          },
        });
        const open = (sequence: number, lastVisitedAt: DateTime.Utc) =>
          Effect.scoped(
            Effect.gen(function* () {
              const harness = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
              yield* Queue.offer(harness.inputs, visit(sequence, lastVisitedAt));
              yield* awaitThreadState(harness.observed, (state) => state.sequence === sequence);
              yield* TestClock.adjust("500 millis");
              return harness.savedThreads;
            }),
          );

        const first = yield* open(8, v2Now);
        expect(yield* Ref.get(first)).toHaveLength(1);
        const reopened = yield* open(9, DateTime.makeUnsafe(v2Now.epochMilliseconds));
        expect(yield* Ref.get(reopened)).toHaveLength(0);
        expect(resumeCache.snapshot?.sequence).toBe(9);
        expect(Option.getOrThrow(resumeCache.snapshot!.state.data).thread.opens?.openedAt).toBe(9);
        const read = yield* open(10, DateTime.add(v2Now, { seconds: 1 }));
        expect(yield* Ref.get(read)).toMatchObject([{ snapshotSequence: 10 }]);
      }),
  );

  it.effect("rewrites an open thread's cache at most every two minutes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      yield* TestClock.adjust("500 millis");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);

      yield* Queue.offer(harness.inputs, titleUpdated("Settled later"));
      yield* awaitThreadState(
        harness.observed,
        (value) => Option.isSome(value.data) && value.data.value.thread.title === "Settled later",
      );
      yield* TestClock.adjust("119 seconds");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);

      yield* TestClock.adjust("1 second");
      const saved = yield* Ref.get(harness.savedThreads);
      expect(saved).toHaveLength(2);
      expect(saved[1]?.projection.thread.title).toBe("Settled later");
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
      yield* Queue.offer(
        harness.inputs,
        new OrchestrationV2GetThreadProjectionError({
          threadId: BASE_PROJECTION.thread.id,
          message: "stream failed",
        }),
      );

      const state = yield* awaitThreadState(harness.observed, (value) =>
        Option.isSome(value.error),
      );

      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(Option.getOrThrow(state.error).detail).toBe("stream failed");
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
        const syncError = Option.getOrThrow(failed.error);
        expect(syncError.detail).toBeUndefined();
        expect(syncError.message).toBe("Could not synchronize the thread.");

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

  it.effect("a thread that fails before its first snapshot does not report loading (#65634)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ httpSnapshot: { _tag: "unavailable" } });
      yield* Queue.offer(
        harness.inputs,
        new OrchestrationV2GetThreadProjectionError({
          threadId: BASE_PROJECTION.thread.id,
          message: "stream failed",
        }),
      );
      const failed = yield* awaitThreadState(harness.observed, (value) =>
        Option.isSome(value.error),
      );

      expect(Option.isNone(failed.data)).toBe(true);
      expect(
        resolveThreadSyncPhase({
          detailExists: Option.isSome(failed.data),
          shellExists: true,
          status: failed.status,
          hasError: Option.isSome(failed.error),
        }),
      ).toBe("failed");
    }),
  );

  it.effect("a failed first load keeps its error through retries until the thread loads", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ httpSnapshot: { _tag: "unavailable" } });
      yield* Queue.offer(
        harness.inputs,
        new OrchestrationV2GetThreadProjectionError({
          threadId: BASE_PROJECTION.thread.id,
          message: "stream failed",
        }),
      );
      yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.error));

      yield* TestClock.adjust("250 millis");
      yield* awaitSubscriptionCount(harness, 2);
      expect(Option.isSome((yield* SubscriptionRef.get(harness.threadState)).error)).toBe(true);

      yield* harness.replaceSession;
      yield* awaitSubscriptionCount(harness, 3);
      const reconnected = yield* SubscriptionRef.get(harness.threadState);
      expect(reconnected.status).toBe("synchronizing");
      expect(Option.isNone(reconnected.error)).toBe(true);

      yield* Queue.offer(
        harness.inputs,
        new OrchestrationV2GetThreadProjectionError({
          threadId: BASE_PROJECTION.thread.id,
          message: "stream failed again",
        }),
      );
      yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.error));
      yield* TestClock.adjust("250 millis");
      yield* awaitSubscriptionCount(harness, 4);
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      const loaded = yield* awaitThreadState(harness.observed, (value) =>
        Option.isSome(value.data),
      );
      expect(loaded.status).toBe("live");
      expect(Option.isNone(loaded.error)).toBe(true);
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
});
