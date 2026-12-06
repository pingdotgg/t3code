import {
  EnvironmentAuthorizationError,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ProjectedTurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ShellStreamItem,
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
} from "../platform/orchestrationCache.ts";
import { makeThreadCacheWriteOrder } from "../platform/threadCacheEncoding.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  v2Now,
  v2Projection,
  v2ShellSnapshot,
  v2ThreadId,
  v2ThreadShell,
} from "./orchestrationV2TestFixtures.ts";
import { makeEnvironmentShellState } from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { hasWatchedShellThreads } from "./shellThreadPresence.ts";
import { onThreadRequestsResolved, type ThreadRequestsResolved } from "./threadRequests.ts";
import { MAX_AUTO_CONTINUE_HISTORY_PAGES } from "./threadHistoryMerge.ts";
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
  /** Custom HTTP snapshot loader effect. Overrides `httpSnapshots` and `httpSnapshot`. */
  readonly loadHttpSnapshot?: (call: number) => Effect.Effect<ThreadSnapshotLoadResult>;
  readonly withShell?: boolean;
  /** The test sends the completion marker itself instead of the fake server sending it first. */
  readonly completionMarker?: boolean;
  readonly resumeCache?: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]>;
  readonly loadCached?: ReturnType<Persistence.EnvironmentCacheStore["Service"]["loadThread"]>;
  readonly saveThread?: Persistence.EnvironmentCacheStore["Service"]["saveThread"];
  readonly updateThread?: Persistence.EnvironmentCacheStore["Service"]["updateThread"];
  readonly invalidateThreadWrites?: Persistence.EnvironmentCacheStore["Service"]["invalidateThreadWrites"];
  readonly historyPaging?: "enabled" | "no-http" | "no-controller";
  readonly socketSnapshots?: true;
  readonly initialConfig?: Effect.Effect<object>;
  readonly historyHttpClient?: HttpClient.HttpClient;
  readonly getTurnItem?: (input: {
    readonly itemId: TurnItemId;
  }) => Effect.Effect<{ readonly item: OrchestrationV2TurnItem | null }>;
  readonly streamFor?: (
    subscription: number,
  ) => Stream.Stream<OrchestrationV2ThreadStreamItem, unknown> | undefined;
}) {
  const inputs = yield* Queue.unbounded<TestThreadInput>();
  const shellInputs = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
  const observed = yield* Queue.unbounded<EnvironmentThreadState>();
  const latest = yield* Ref.make<EnvironmentThreadState>(EMPTY_ENVIRONMENT_THREAD_STATE);
  const retryCount = yield* Ref.make(0);
  const subscriptionCount = yield* SubscriptionRef.make(0);
  const loaderCalls = yield* SubscriptionRef.make(0);
  const lastSubscribeAfterSequence = yield* Ref.make<number | undefined>(undefined);
  const lastRequestCompletionMarker = yield* Ref.make(false);
  const lastAcceptBoundedSnapshot = yield* Ref.make<true | undefined>(undefined);
  const lastAcceptCompactTurnItems = yield* Ref.make<true | undefined>(undefined);
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const savedThreads = yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>>([]);
  const removedThreads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const invalidatedThreads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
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
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(shellInputs),
    [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input: { readonly itemId: TurnItemId }) =>
      options?.getTurnItem?.(input) ?? Effect.die("Unexpected getTurnItem request"),
  } as unknown as WsRpcProtocolClient;
  const sessionConfig =
    options?.initialConfig ??
    Effect.succeed({
      ...(options?.socketSnapshots ? { threadSnapshotPagination: true } : {}),
      ...(options?.withShell
        ? { shellResumeCompletionMarker: true, environment: { serverVersion: "1.0.0" } }
        : {}),
    });
  const supervisorSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.some(testSession(client, sessionConfig)),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
    Option.some(PREPARED),
  );
  let startedLoaderCalls = 0;
  const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
    load: (_prepared, threadId) =>
      Effect.suspend(() => {
        const count = ++startedLoaderCalls;
        return threadId === THREAD_ID
          ? options?.loadHttpSnapshot !== undefined
            ? options.loadHttpSnapshot(count)
            : Effect.succeed(
                options?.httpSnapshots?.[Math.min(count, options.httpSnapshots.length) - 1] ??
                  options?.httpSnapshot ??
                  ({ _tag: "unavailable" } satisfies ThreadSnapshotLoadResult),
              )
          : Effect.succeed({ _tag: "unavailable" } satisfies ThreadSnapshotLoadResult);
      }).pipe(Effect.tap(() => SubscriptionRef.update(loaderCalls, (count) => count + 1))),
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
    ...(options?.updateThread === undefined
      ? {}
      : {
          updateThread: (environmentId, threadId, update) =>
            options.updateThread!(environmentId, threadId, update).pipe(
              Effect.tap((saved) =>
                Option.isSome(saved)
                  ? Ref.update(savedThreads, (current) => [...current, saved.value])
                  : Effect.void,
              ),
            ),
        }),
    removeThread: (_environmentId, threadId) =>
      Ref.update(removedThreads, (current) => [...current, threadId]),
    invalidateThreadWrites: (environmentId, threadId) =>
      Ref.update(invalidatedThreads, (current) => [...current, threadId]).pipe(
        Effect.andThen(options?.invalidateThreadWrites?.(environmentId, threadId) ?? Effect.void),
      ),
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
  const shellState =
    options?.withShell === true
      ? yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({
              load: () => Effect.succeedNone,
            }),
          ),
          Effect.provideService(
            ConnectionWakeups.ConnectionWakeups,
            ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
          ),
        )
      : undefined;
  yield* SubscriptionRef.changes(threadState).pipe(
    Stream.runForEach((state) =>
      Ref.set(latest, state).pipe(Effect.andThen(Queue.offer(observed, state))),
    ),
    Effect.forkScoped,
  );

  return {
    supervisor,
    threadState,
    shellState,
    shellInputs,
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
    invalidatedThreads,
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

const awaitLoaderCalls = (
  harness: { readonly loaderCalls: SubscriptionRef.SubscriptionRef<number> },
  count: number,
) =>
  SubscriptionRef.changes(harness.loaderCalls).pipe(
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
        expect(yield* SubscriptionRef.get(h.loaderCalls)).toBe(hasCard ? 0 : 1);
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
        expect(yield* SubscriptionRef.get(h.loaderCalls)).toBe(1);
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
      expect(yield* SubscriptionRef.get(resumed.loaderCalls)).toBe(1);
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
      expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(3);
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
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(before);

        yield* Queue.offer(harness.inputs, failure);
        yield* TestClock.adjust("250 millis");
        const settled = yield* awaitThreadState(
          harness.observed,
          (value) => value.status === "deleted" || Option.isSome(value.error),
        );
        expect(settled.status).toBe(status);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(after);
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
      expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(0);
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

  it.effect.each([false])("fills gaps with history start reached: %s", (reachesStart) =>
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
        expect(yield* SubscriptionRef.get(warm.loaderCalls)).toBe(0);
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
      expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBeGreaterThanOrEqual(1);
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

  it.effect(
    "stops retrying on confirmedDeleted without removing disk cache, checks once via socket when HTTP is unavailable, and parks on a second confirmed deletion",
    () =>
      Effect.gen(function* () {
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        });
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          httpSnapshot: { _tag: "unavailable" },
          resumeCache,
          streamFor: () => Stream.fail(confirmedDeletedError),
        });

        const deletedState = yield* awaitThreadState(
          harness.observed,
          (value) => value.status === "deleted",
        );
        expect(Option.isNone(deletedState.data)).toBe(true);
        // One initial attempt + one fresh socket recheck when HTTP is unavailable, then parked.
        yield* awaitSubscriptionCount(harness, 2);
        yield* TestClock.adjust("5 seconds");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBeUndefined();
        expect(yield* Ref.get(harness.removedThreads)).toEqual([]);
        expect(yield* Ref.get(harness.invalidatedThreads)).toEqual([THREAD_ID, THREAD_ID]);
        expect(resumeCache.snapshot).toBeUndefined();

        // A foreground wakeup rechecks once via socket when HTTP is unavailable, then parks again.
        yield* Queue.offer(harness.wakeups, "application-active");
        yield* awaitSubscriptionCount(harness, 3);
        yield* TestClock.adjust("5 seconds");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(3);
      }),
  );

  it.effect("does not announce empty requests when confirmedDeleted races with loadEarlier", () =>
    Effect.gen(function* () {
      const announced: ThreadRequestsResolved[] = [];
      yield* Effect.acquireRelease(
        Effect.sync(() => onThreadRequestsResolved((event) => announced.push(event))),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      const historyStarted = yield* Deferred.make<void>();
      const releaseHistory = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        cached: PROJECTION_WITH_QUESTION,
        cachedHistory: { historyCursor: "older", hasMoreHistory: true },
        historyHttpClient: HttpClient.make((request) =>
          Deferred.succeed(historyStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseHistory)),
            Effect.as(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    items: [],
                    subagents: [],
                    nextCursor: null,
                    hasMoreHistory: false,
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              ),
            ),
          ),
        ),
        httpSnapshot: { _tag: "missing" },
      });

      yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      announced.length = 0;

      const loading = yield* harness.loadEarlier().pipe(Effect.forkScoped);
      yield* Deferred.await(historyStarted);

      yield* Queue.offer(
        harness.inputs,
        new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        }),
      );
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");

      yield* Deferred.succeed(releaseHistory, undefined);
      expect(yield* Fiber.join(loading)).toEqual({ _tag: "noop" });
      expect(announced).toEqual([]);
    }),
  );

  it.effect(
    "reloads a mounted deleted thread once when thread.created arrives without advancing cursor past ignored events",
    () =>
      Effect.gen(function* () {
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored import" },
        };
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        });
        const occurredAt = DateTime.makeUnsafe("2026-06-20T02:00:00.000Z");
        const firstLoadStarted = yield* Deferred.make<void>();
        const releaseFirstLoad = yield* Deferred.make<void>();
        const recoveryLoadStarted = yield* Deferred.make<void>();
        const releaseRecoveryLoad = yield* Deferred.make<void>();
        const restoredSequence = CACHED_SNAPSHOT_SEQUENCE + 2;
        let streamAttempt = 0;
        const attempt3Queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem | Error>();
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          loadHttpSnapshot: (call) =>
            call === 1
              ? Deferred.succeed(firstLoadStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFirstLoad)),
                  Effect.as({ _tag: "unavailable" as const }),
                )
              : Deferred.succeed(recoveryLoadStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseRecoveryLoad)),
                  Effect.as({
                    _tag: "present" as const,
                    snapshot: {
                      snapshotSequence: restoredSequence,
                      projection: restoredProjection,
                    },
                  }),
                ),
          streamFor: (count) => {
            streamAttempt = count;
            if (count === 1) {
              return Stream.make(
                synchronized(),
                deleted(CACHED_SNAPSHOT_SEQUENCE + 1),
                {
                  kind: "event",
                  sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
                  event: {
                    id: EventId.make("event-recreated"),
                    type: "thread.created",
                    threadId: THREAD_ID,
                    occurredAt,
                    payload: restoredProjection.thread,
                  },
                },
                titleUpdated("Pinned after restore", CACHED_SNAPSHOT_SEQUENCE + 3),
              );
            }
            if (count === 2) {
              return Stream.fail(confirmedDeletedError);
            }
            return Stream.concat(
              Stream.make(synchronized()),
              Stream.fromQueue(attempt3Queue).pipe(
                Stream.mapEffect((item) =>
                  item instanceof Error ? Effect.fail(item) : Effect.succeed(item),
                ),
              ),
            );
          },
        });

        yield* Deferred.await(firstLoadStarted);
        const beforeReload = yield* SubscriptionRef.get(harness.threadState);
        expect(beforeReload.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
        expect(Option.isNone(beforeReload.data)).toBe(true);

        // Expose the private lastSequence cursor via confirmedDeleted before allowing recovery.
        yield* Deferred.succeed(releaseFirstLoad, undefined);
        yield* Deferred.await(recoveryLoadStarted);
        const afterFailedReload = yield* SubscriptionRef.get(harness.threadState);
        expect(afterFailedReload.status).toBe("deleted");
        expect(afterFailedReload.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
        expect(Option.isNone(afterFailedReload.data)).toBe(true);

        yield* Deferred.succeed(releaseRecoveryLoad, undefined);
        yield* awaitSubscriptionCount(harness, 3);
        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored import",
        );
        expect(streamAttempt).toBe(3);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(2);
        expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(restoredSequence);
        expect(restored.sequence).toBe(restoredSequence);
        expect(Option.isNone(restored.error)).toBe(true);

        yield* Queue.offer(
          attempt3Queue,
          titleUpdated("Pinned after restore", CACHED_SNAPSHOT_SEQUENCE + 3),
        );
        const replayed = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Pinned after restore",
        );
        expect(replayed.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 3);
      }),
  );

  it.effect(
    "retries temporary projection failures after thread.created and clears stale errors on restore",
    () =>
      Effect.gen(function* () {
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored over socket" },
        };
        const occurredAt = DateTime.makeUnsafe("2026-06-20T02:00:00.000Z");
        const temporaryError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Temporary projection error",
        });
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted again",
          confirmedDeleted: true,
        });
        const attempt3Queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem | Error>();
        let httpResult: ThreadSnapshotLoadResult = { _tag: "unavailable" };
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          loadHttpSnapshot: () => Effect.sync(() => httpResult),
          streamFor: (count) => {
            if (count === 1) {
              return Stream.make(synchronized(), deleted(CACHED_SNAPSHOT_SEQUENCE + 1), {
                kind: "event",
                sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
                event: {
                  id: EventId.make("event-recreated-socket"),
                  type: "thread.created",
                  threadId: THREAD_ID,
                  occurredAt,
                  payload: restoredProjection.thread,
                },
              });
            }
            if (count === 2) {
              return Stream.fail(temporaryError);
            }
            return Stream.concat(
              Stream.make(
                snapshot(restoredProjection, CACHED_SNAPSHOT_SEQUENCE + 2),
                synchronized(),
              ),
              Stream.fromQueue(attempt3Queue).pipe(
                Stream.mapEffect((item) =>
                  item instanceof Error ? Effect.fail(item) : Effect.succeed(item),
                ),
              ),
            );
          },
        });

        yield* awaitSubscriptionCount(harness, 2);
        yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.error));
        yield* TestClock.adjust("250 millis");
        yield* awaitSubscriptionCount(harness, 3);
        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored over socket",
        );
        expect(Option.isNone(restored.error)).toBe(true);

        // Parks again only after another confirmed deletion.
        httpResult = { _tag: "missing" };
        const loadsBeforeSecondDelete = yield* SubscriptionRef.get(harness.loaderCalls);
        yield* Queue.offer(attempt3Queue, confirmedDeletedError);
        yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
        yield* awaitLoaderCalls(harness, loadsBeforeSecondDelete + 1);
        yield* TestClock.adjust("30 seconds");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(3);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(loadsBeforeSecondDelete + 1);
      }),
  );

  it.effect(
    "clears stale error and becomes live when HTTP restoration succeeds after a temporary reload failure",
    () =>
      Effect.gen(function* () {
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored over HTTP" },
        };
        const occurredAt = DateTime.makeUnsafe("2026-06-20T02:00:00.000Z");
        const temporaryError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Temporary projection error",
        });
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          httpSnapshots: [
            { _tag: "unavailable" },
            {
              _tag: "present",
              snapshot: {
                snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 2,
                projection: restoredProjection,
              },
            },
          ],
          streamFor: (count) => {
            if (count === 1) {
              return Stream.make(synchronized(), deleted(CACHED_SNAPSHOT_SEQUENCE + 1), {
                kind: "event",
                sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
                event: {
                  id: EventId.make("event-recreated-http"),
                  type: "thread.created",
                  threadId: THREAD_ID,
                  occurredAt,
                  payload: restoredProjection.thread,
                },
              });
            }
            if (count === 2) {
              return Stream.fail(temporaryError);
            }
            return Stream.concat(Stream.make(synchronized()), Stream.never);
          },
        });

        yield* awaitSubscriptionCount(harness, 2);
        yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.error));
        yield* TestClock.adjust("250 millis");
        yield* awaitSubscriptionCount(harness, 3);
        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored over HTTP",
        );
        expect(Option.isNone(restored.error)).toBe(true);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(2);
      }),
  );

  it.effect.each(["event", "confirmedDeleted"] as const)(
    "invalidates a delayed pre-deletion save when restored with a running projection (%s)",
    (deletionPath) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const runningRestored: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored running" },
          runs: [
            {
              id: RunId.make("run-restored-running"),
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
              modelSelection: BASE_PROJECTION.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message-restored-running"),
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
        const occurredAt = DateTime.makeUnsafe("2026-06-20T02:00:00.000Z");
        const attempt1Queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem | Error>();
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          httpSnapshot: {
            _tag: "present",
            snapshot: {
              snapshotSequence: 11,
              projection: runningRestored,
            },
          },
          streamFor: (count) =>
            count === 1
              ? Stream.concat(
                  Stream.make(synchronized()),
                  Stream.fromQueue(attempt1Queue).pipe(
                    Stream.mapEffect((item) =>
                      item instanceof Error ? Effect.fail(item) : Effect.succeed(item),
                    ),
                  ),
                )
              : Stream.concat(Stream.make(synchronized()), Stream.never),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitSubscriptionCount(harness, 1);
        yield* Queue.offer(attempt1Queue, titleUpdated("Stale before delete", 9));
        yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Stale before delete",
        );

        if (deletionPath === "event") {
          yield* Queue.offerAll(attempt1Queue, [
            deleted(10),
            {
              kind: "event",
              sequence: 11,
              event: {
                id: EventId.make("event-recreated-running"),
                type: "thread.created",
                threadId: THREAD_ID,
                occurredAt,
                payload: runningRestored.thread,
              },
            },
          ]);
        } else {
          yield* Queue.offer(
            attempt1Queue,
            new OrchestrationV2GetThreadProjectionError({
              threadId: THREAD_ID,
              message: "Deleted on host",
              confirmedDeleted: true,
            }),
          );
        }

        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored running",
        );
        expect(restored.sequence).toBe(11);

        yield* TestClock.adjust("500 millis");
        yield* TestClock.adjust("10 seconds");
        expect(yield* Ref.get(harness.savedThreads)).toEqual([]);

        yield* Scope.close(scope, Exit.void);
        const saved = yield* Ref.get(harness.savedThreads);
        expect(saved).toHaveLength(1);
        expect(saved[0]?.snapshotSequence).toBe(11);
        expect(saved[0]?.projection.thread.title).toBe("Restored running");
      }),
  );

  it.effect.each(["application-active-probe", "application-active-long"] as const)(
    "rechecks a parked confirmedDeleted thread once on mobile %s wakeup without resubscribing healthy live threads",
    (wakeup) =>
      Effect.gen(function* () {
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored on another device" },
        };
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        });
        let httpResult: ThreadSnapshotLoadResult = { _tag: "missing" };
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          loadHttpSnapshot: () => Effect.sync(() => httpResult),
          streamFor: (count) =>
            count === 1
              ? Stream.fail(confirmedDeletedError)
              : Stream.concat(Stream.make(synchronized()), Stream.never),
        });

        yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
        yield* awaitLoaderCalls(harness, 1);
        yield* TestClock.adjust("5 seconds");
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(1);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);

        // Still missing on first mobile resume: rechecks HTTP once and parks again.
        yield* Queue.offer(harness.wakeups, wakeup);
        yield* awaitLoaderCalls(harness, 2);
        yield* TestClock.adjust("5 seconds");
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(2);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);

        // Once restored on another device, the next mobile resume recovers it on the same session.
        httpResult = {
          _tag: "present",
          snapshot: {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 2,
            projection: restoredProjection,
          },
        };
        yield* Queue.offer(harness.wakeups, wakeup);
        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored on another device",
        );
        expect(Option.isNone(restored.error)).toBe(true);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(3);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);

        // Now healthy and live: mobile wakeups stay probe-only and do not resubscribe.
        yield* Queue.offer(harness.wakeups, wakeup);
        yield* TestClock.adjust("5 seconds");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(3);
      }),
  );

  it.effect(
    "reloads a parked confirmedDeleted thread when its shell entry reappears on the same healthy socket",
    () =>
      Effect.gen(function* () {
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored via shell" },
        };
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        });
        let httpResult: ThreadSnapshotLoadResult = { _tag: "missing" };
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          withShell: true,
          loadHttpSnapshot: () => Effect.sync(() => httpResult),
          streamFor: (count) =>
            count === 1
              ? Stream.fail(confirmedDeletedError)
              : Stream.concat(Stream.make(synchronized()), Stream.never),
        });

        const initialShellItems: ReadonlyArray<OrchestrationV2ShellStreamItem> = [
          {
            kind: "snapshot",
            snapshot: { ...v2ShellSnapshot, snapshotSequence: CACHED_SNAPSHOT_SEQUENCE },
          },
          { kind: "synchronized" },
          {
            kind: "thread.removed",
            sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
            location: "active",
            threadId: THREAD_ID,
          },
        ];
        yield* Queue.offerAll(harness.shellInputs, initialShellItems);
        yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
        yield* awaitLoaderCalls(harness, 1);
        yield* TestClock.adjust("5 seconds");
        yield* SubscriptionRef.changes(harness.shellState!).pipe(
          Stream.filter(
            (shell) =>
              shell.status === "live" &&
              Option.exists(
                shell.snapshot,
                (snap) => !snap.threads.some((thread) => thread.id === THREAD_ID),
              ),
          ),
          Stream.runHead,
        );
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(1);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);

        httpResult = {
          _tag: "present",
          snapshot: {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 2,
            projection: restoredProjection,
          },
        };
        yield* Queue.offer(harness.shellInputs, {
          kind: "thread.updated",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
          location: "active",
          thread: { ...v2ThreadShell, title: "Restored via shell" },
        });
        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored via shell",
        );
        expect(Option.isNone(restored.error)).toBe(true);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(2);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(false);
      }),
  );

  it.effect.each(["first-snapshot", "coalesced-update"] as const)(
    "reloads a parked confirmedDeleted thread via %s without watching healthy details",
    (mode) =>
      Effect.gen(function* () {
        const restoredTitle =
          mode === "first-snapshot" ? "Restored via first snapshot" : "Restored via coalesced";
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: restoredTitle },
        };
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        });
        let httpResult: ThreadSnapshotLoadResult = { _tag: "missing" };
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          withShell: true,
          loadHttpSnapshot: () => Effect.sync(() => httpResult),
          streamFor: (count) =>
            count === 1
              ? Stream.fail(confirmedDeletedError)
              : Stream.concat(Stream.make(synchronized()), Stream.never),
        });

        if (mode === "coalesced-update") {
          yield* Queue.offerAll(harness.shellInputs, [
            {
              kind: "snapshot",
              snapshot: { ...v2ShellSnapshot, snapshotSequence: CACHED_SNAPSHOT_SEQUENCE },
            },
            { kind: "synchronized" },
          ]);
          yield* SubscriptionRef.changes(harness.shellState!).pipe(
            Stream.filter(
              (shell) =>
                shell.status === "live" &&
                Option.exists(shell.snapshot, (snap) =>
                  snap.threads.some((thread) => thread.id === THREAD_ID),
                ),
            ),
            Stream.runHead,
          );
        }

        yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
        yield* awaitLoaderCalls(harness, 1);
        yield* TestClock.adjust("5 seconds");
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(1);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(true);

        if (mode === "coalesced-update") {
          // Unrelated updates and metadata-only enrichments do not wake a parked thread.
          const otherThreadId = ThreadId.make("thread:other");
          yield* Queue.offerAll(harness.shellInputs, [
            {
              kind: "thread.updated",
              sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
              location: "active",
              thread: { ...v2ThreadShell, id: otherThreadId, title: "Unrelated" },
            },
            {
              kind: "snapshot",
              snapshot: { ...v2ShellSnapshot, snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 1 },
              resolvedRepositoryIdentityRoots: [v2ShellSnapshot.projects[0]!.workspaceRoot],
            },
          ]);
          yield* SubscriptionRef.changes(harness.shellState!).pipe(
            Stream.filter((shell) =>
              Option.exists(shell.snapshot, (snap) =>
                snap.threads.some((thread) => thread.id === otherThreadId),
              ),
            ),
            Stream.runHead,
          );
          yield* TestClock.adjust("5 seconds");
          expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(1);
        }

        httpResult = {
          _tag: "present",
          snapshot: {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 2,
            projection: restoredProjection,
          },
        };
        if (mode === "first-snapshot") {
          yield* Queue.offerAll(harness.shellInputs, [
            {
              kind: "snapshot",
              snapshot: {
                ...v2ShellSnapshot,
                snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 2,
                threads: [{ ...v2ThreadShell, title: restoredTitle }],
              },
            },
            { kind: "synchronized" },
          ]);
        } else {
          yield* Queue.offer(harness.shellInputs, {
            kind: "thread.updated",
            sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
            location: "active",
            thread: { ...v2ThreadShell, title: restoredTitle },
          });
        }

        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === restoredTitle,
        );
        expect(Option.isNone(restored.error)).toBe(true);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(2);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(false);
      }),
  );

  it.effect(
    "preserves non-destructive confirmedDeletionRecovery when a shell-triggered reload misses HTTP",
    () =>
      Effect.gen(function* () {
        const announced: ThreadRequestsResolved[] = [];
        yield* Effect.acquireRelease(
          Effect.sync(() => onThreadRequestsResolved((event) => announced.push(event))),
          (unsubscribe) => Effect.sync(unsubscribe),
        );
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored later" },
        };
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        });
        let httpResult: ThreadSnapshotLoadResult = { _tag: "missing" };
        const harness = yield* makeHarness({
          socketSnapshots: true,
          withShell: true,
          loadHttpSnapshot: () => Effect.sync(() => httpResult),
          streamFor: (count) =>
            count === 1
              ? Stream.fail(confirmedDeletedError)
              : Stream.concat(Stream.make(synchronized()), Stream.never),
        });

        yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
        yield* awaitLoaderCalls(harness, 1);
        yield* TestClock.adjust("5 seconds");
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(1);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);

        // Delayed shell snapshot arrives while HTTP still misses: rechecks once and re-parks
        // without pruning shared cache or announcing empty requests.
        yield* Queue.offerAll(harness.shellInputs, [
          {
            kind: "snapshot",
            snapshot: { ...v2ShellSnapshot, snapshotSequence: CACHED_SNAPSHOT_SEQUENCE },
          },
          { kind: "synchronized" },
        ]);
        yield* awaitLoaderCalls(harness, 2);
        yield* TestClock.adjust("30 seconds");

        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(2);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);
        expect(yield* Ref.get(harness.removedThreads)).toEqual([]);
        expect(announced).toEqual([]);
        expect((yield* SubscriptionRef.get(harness.threadState)).status).toBe("deleted");
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(true);

        // A later fresh shell update still recovers once HTTP returns the restored thread.
        httpResult = {
          _tag: "present",
          snapshot: {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 2,
            projection: restoredProjection,
          },
        };
        yield* Queue.offer(harness.shellInputs, {
          kind: "thread.updated",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
          location: "active",
          thread: { ...v2ThreadShell, title: "Restored later" },
        });
        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored later",
        );
        expect(Option.isNone(restored.error)).toBe(true);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(3);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(false);
      }),
  );

  it.effect(
    "cancels queued restoration, advances deletion cursor, and parks on deleted -> created -> deleted",
    () =>
      Effect.gen(function* () {
        const occurredAt = DateTime.makeUnsafe("2026-06-20T02:00:00.000Z");
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        });
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          httpSnapshot: { _tag: "unavailable" },
          streamFor: (count) =>
            count === 1
              ? Stream.concat(
                  Stream.make(
                    synchronized(),
                    deleted(CACHED_SNAPSHOT_SEQUENCE + 1),
                    {
                      kind: "event",
                      sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
                      event: {
                        id: EventId.make("event-recreated-then-deleted"),
                        type: "thread.created",
                        threadId: THREAD_ID,
                        occurredAt,
                        payload: BASE_PROJECTION.thread,
                      },
                    },
                    deleted(CACHED_SNAPSHOT_SEQUENCE + 3),
                  ),
                  Stream.never,
                )
              : Stream.fail(confirmedDeletedError),
        });

        const secondDeletion = yield* awaitThreadState(
          harness.observed,
          (value) => value.status === "deleted" && value.sequence === CACHED_SNAPSHOT_SEQUENCE + 3,
        );
        expect(Option.isNone(secondDeletion.data)).toBe(true);
        yield* TestClock.adjust("30 seconds");
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(0);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(1);

        // Confirm private lastSequence also advanced to 10 via a replacement session recheck.
        yield* harness.replaceSession;
        yield* awaitSubscriptionCount(harness, 2);
        yield* TestClock.adjust("5 seconds");
        const parked = yield* SubscriptionRef.get(harness.threadState);
        expect(parked.status).toBe("deleted");
        expect(parked.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 3);
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(true);
      }),
  );

  it.effect.each(["running", "expanded-running"] as const)(
    "drops late reconcilePendingWork and expanded-history cache repairs from before deletion (%s)",
    (mode) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const pendingCommand = (
          status: "running" | "completed",
        ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
          id: TurnItemId.make("stale-bg-command"),
          threadId: THREAD_ID,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status,
          title: null,
          startedAt: at,
          completedAt: status === "completed" ? at : null,
          updatedAt: at,
          type: "command_execution",
          input: "sleep 10",
          output: "",
          ...(status === "completed" ? { exitCode: 0 } : {}),
        });
        const runningItem = pendingCommand("running");
        const cachedWithPending: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          turnItems: [runningItem],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: runningItem.id,
              item: runningItem,
            },
          ],
        };
        const restoredRunning: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored running" },
          turnItems: [runningItem],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: runningItem.id,
              item: runningItem,
            },
          ],
          runs: [
            {
              id: RunId.make("run-restored-reconcile"),
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
              modelSelection: BASE_PROJECTION.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message-restored-reconcile"),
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
        const asked = yield* Deferred.make<void>();
        const releaseAnswer = yield* Deferred.make<OrchestrationV2TurnItem>();
        const attempt1Queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem | Error>();
        const harness = yield* makeHarness({
          cached: cachedWithPending,
          cachedHistory: { historyCursor: "older-7", hasMoreHistory: true },
          httpSnapshot: {
            _tag: "present",
            snapshot: {
              snapshotSequence: 9,
              projection: restoredRunning,
            },
            ...(mode === "expanded-running"
              ? {
                  history: {
                    historyCursor: "older-9",
                    hasMoreHistory: true,
                    latestLocalTurnOrdinal: 2,
                  },
                }
              : {}),
          },
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 9,
                  items: [],
                  subagents: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
          ),
          getTurnItem: () =>
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(releaseAnswer)),
              Effect.map((item) => ({ item })),
            ),
          streamFor: (count) =>
            count === 1
              ? Stream.concat(
                  Stream.make(synchronized()),
                  Stream.fromQueue(attempt1Queue).pipe(
                    Stream.mapEffect((item) =>
                      item instanceof Error ? Effect.fail(item) : Effect.succeed(item),
                    ),
                  ),
                )
              : Stream.concat(Stream.make(synchronized()), Stream.never),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        const reconciling = yield* harness.reconcilePendingWork.pipe(Effect.forkChild);
        yield* Deferred.await(asked);

        yield* Queue.offer(
          attempt1Queue,
          new OrchestrationV2GetThreadProjectionError({
            threadId: THREAD_ID,
            message: "Deleted on host",
            confirmedDeleted: true,
          }),
        );
        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored running",
        );
        expect(restored.sequence).toBe(9);

        if (mode === "expanded-running") {
          expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
          expect((yield* SubscriptionRef.get(harness.threadState)).history.expanded).toBe(true);
        }

        yield* Deferred.succeed(releaseAnswer, pendingCommand("completed"));
        yield* Fiber.join(reconciling);
        const afterStaleReply = Option.getOrThrow(
          (yield* SubscriptionRef.get(harness.threadState)).data,
        );
        expect(afterStaleReply.turnItems[0]?.status).toBe("running");
        expect(afterStaleReply.visibleTurnItems[0]?.item.status).toBe("running");

        if (mode === "running") {
          yield* TestClock.adjust("500 millis");
          yield* TestClock.adjust("10 seconds");
          expect(yield* Ref.get(harness.savedThreads)).toEqual([]);

          yield* Scope.close(scope, Exit.void);
          const saved = yield* Ref.get(harness.savedThreads);
          expect(saved).toHaveLength(1);
          expect(saved[0]?.snapshotSequence).toBe(9);
          expect(saved[0]?.projection.thread.title).toBe("Restored running");
        } else {
          // Close before the 500ms timer so the expanded-history finalizer runs directly.
          yield* Scope.close(scope, Exit.void);
          expect(yield* Ref.get(harness.savedThreads)).toEqual([]);
        }
      }),
  );

  it.effect("flushes same-generation expanded-history cache repair in finalizer on unmount", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const pendingCommand = (
        status: "running" | "completed",
      ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
        id: TurnItemId.make("expanded-bg-command"),
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status,
        title: null,
        startedAt: at,
        completedAt: status === "completed" ? at : null,
        updatedAt: at,
        type: "command_execution",
        input: "sleep 10",
        output: "",
        ...(status === "completed" ? { exitCode: 0 } : {}),
      });
      const runningItem = pendingCommand("running");
      const cachedWithPending: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        turnItems: [runningItem],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: THREAD_ID,
            sourceItemId: runningItem.id,
            item: runningItem,
          },
        ],
      };
      const harness = yield* makeHarness({
        cached: cachedWithPending,
        cachedHistory: { historyCursor: "older", hasMoreHistory: true },
        historyHttpClient: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                items: [],
                subagents: [],
                nextCursor: null,
                hasMoreHistory: false,
              }),
            ),
          ),
        ),
        getTurnItem: () => Effect.succeed({ item: pendingCommand("completed") }),
      }).pipe(Effect.provideService(Scope.Scope, scope));

      yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
      expect((yield* SubscriptionRef.get(harness.threadState)).history.expanded).toBe(true);

      yield* harness.reconcilePendingWork;
      // Unmount before the 500ms cache persistence delay elapses.
      yield* Scope.close(scope, Exit.void);

      const saved = yield* Ref.get(harness.savedThreads);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(saved[0]?.projection.turnItems[0]?.status).toBe("completed");
    }),
  );

  it.effect(
    "retains a shell restore signal arriving during an in-flight HTTP deletion recheck or shell reload",
    () =>
      Effect.gen(function* () {
        const confirmedDeletedError = new OrchestrationV2GetThreadProjectionError({
          threadId: THREAD_ID,
          message: "Deleted on host",
          confirmedDeleted: true,
        });
        const firstHttpStarted = yield* Deferred.make<void>();
        const releaseFirstHttp = yield* Deferred.make<ThreadSnapshotLoadResult>();
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored during in-flight HTTP" },
        };
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          withShell: true,
          loadHttpSnapshot: (call) =>
            call === 1
              ? Deferred.succeed(firstHttpStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFirstHttp)),
                )
              : Effect.succeed({
                  _tag: "present",
                  snapshot: { snapshotSequence: 9, projection: restoredProjection },
                }),
          streamFor: (count) =>
            count === 1
              ? Stream.fail(confirmedDeletedError)
              : Stream.concat(Stream.make(synchronized()), Stream.never),
        });

        yield* Deferred.await(firstHttpStarted);
        // Shell learns the thread was restored while the first HTTP recheck is still in flight.
        yield* Queue.offerAll(harness.shellInputs, [
          {
            kind: "snapshot",
            snapshot: {
              ...v2ShellSnapshot,
              snapshotSequence: 9,
              threads: [{ ...v2ThreadShell, title: "Restored during in-flight HTTP" }],
            },
          },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(harness.shellState!).pipe(
          Stream.filter((shell) => shell.status === "live"),
          Stream.runHead,
        );

        // Delayed first HTTP recheck resolves with a stale miss.
        yield* Deferred.succeed(releaseFirstHttp, { _tag: "missing" });

        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored during in-flight HTTP",
        );
        expect(restored.sequence).toBe(9);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(2);
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(false);
      }),
  );

  it.effect(
    "reopening a retained deletion parks without re-announcing empty requests and allows one socket recheck when HTTP is unavailable",
    () =>
      Effect.gen(function* () {
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const announced: ThreadRequestsResolved[] = [];
        yield* Effect.acquireRelease(
          Effect.sync(() => onThreadRequestsResolved((event) => announced.push(event))),
          (unsubscribe) => Effect.sync(unsubscribe),
        );

        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          cached: BASE_PROJECTION,
          resumeCache,
        }).pipe(Effect.provideService(Scope.Scope, scope1));
        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        yield* Queue.offer(harness1.inputs, deleted(CACHED_SNAPSHOT_SEQUENCE + 1));
        yield* awaitThreadState(harness1.observed, (value) => value.status === "deleted");
        const announcementsAfterDelete = announced.length;
        expect(announcementsAfterDelete).toBeGreaterThan(0);
        yield* Scope.close(scope1, Exit.void);
        expect(resumeCache.snapshot?.state.status).toBe("deleted");

        // Reopen with HTTP missing: must park without re-announcing empty requests.
        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          resumeCache,
          httpSnapshot: { _tag: "missing" },
        }).pipe(Effect.provideService(Scope.Scope, scope2));
        yield* awaitLoaderCalls(harness2, 1);
        yield* TestClock.adjust("5 seconds");
        expect(yield* SubscriptionRef.get(harness2.loaderCalls)).toBe(1);
        expect(announced.length).toBe(announcementsAfterDelete);
        expect(resumeCache.snapshot?.state.status).toBe("deleted");
        yield* Scope.close(scope2, Exit.void);

        // Reopen with HTTP unavailable: must allow one socket recheck and recover restored snapshot.
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored on retained remount" },
        };
        const scope3 = yield* Scope.make();
        const harness3 = yield* makeHarness({
          resumeCache,
          httpSnapshot: { _tag: "unavailable" },
          streamFor: () =>
            Stream.concat(
              Stream.make(
                { kind: "snapshot", snapshotSequence: 10, projection: restoredProjection },
                synchronized(),
              ),
              Stream.never,
            ),
        }).pipe(Effect.provideService(Scope.Scope, scope3));
        const restored = yield* awaitThreadState(
          harness3.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored on retained remount",
        );
        expect(restored.sequence).toBe(10);
        expect(yield* SubscriptionRef.get(harness3.subscriptionCount)).toBe(1);
        yield* Scope.close(scope3, Exit.void);
      }),
  );

  it.effect(
    "repairs expanded-history pending work against the current generation's replacement snapshot without deletion",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const runId = RunId.make("run-replacement-repair");
        const pendingCommand = (
          status: "running" | "completed",
        ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
          id: TurnItemId.make("replacement-bg-command"),
          threadId: THREAD_ID,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status,
          title: null,
          startedAt: at,
          completedAt: status === "completed" ? at : null,
          updatedAt: at,
          type: "command_execution",
          input: "sleep 10",
          output: "",
          ...(status === "completed" ? { exitCode: 0 } : {}),
        });
        const runningRun = (status: "running" | "completed") => ({
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
          modelSelection: BASE_PROJECTION.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message-replacement-repair"),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: at,
          startedAt: at,
          completedAt: status === "completed" ? at : null,
          checkpointId: null,
          contextHandoffId: null,
        });
        const runningItem = pendingCommand("running");
        const runningProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          runs: [runningRun("running")],
          turnItems: [runningItem],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: runningItem.id,
              item: runningItem,
            },
          ],
        };
        const attempt2Queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          cached: runningProjection,
          cachedHistory: { historyCursor: "older-7", hasMoreHistory: true },
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                  items: [],
                  subagents: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
          ),
          getTurnItem: () => Effect.succeed({ item: pendingCommand("completed") }),
          streamFor: (count) =>
            count === 1
              ? Stream.fromEffect(Effect.die("replay decode defect"))
              : Stream.concat(
                  Stream.make(
                    {
                      kind: "snapshot",
                      snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                      projection: runningProjection,
                      historyCursor: "older-7",
                      hasMoreHistory: true,
                      latestLocalTurnOrdinal: 1,
                    },
                    synchronized(),
                  ),
                  Stream.fromQueue(attempt2Queue),
                ),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(2);
        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        expect((yield* SubscriptionRef.get(harness.threadState)).history.expanded).toBe(true);

        yield* Queue.offer(attempt2Queue, {
          kind: "event",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
          event: {
            id: EventId.make("event-replacement-repair-run-completed"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId,
            occurredAt: at,
            payload: runningRun("completed"),
          },
        });
        yield* awaitThreadState(
          harness.observed,
          (value) => value.sequence === CACHED_SNAPSHOT_SEQUENCE + 1,
        );

        yield* harness.reconcilePendingWork;
        yield* Scope.close(scope, Exit.void);

        const saved = yield* Ref.get(harness.savedThreads);
        expect(saved).toHaveLength(1);
        expect(saved[0]?.projection.turnItems[0]?.status).toBe("completed");
      }),
  );

  it.effect(
    "retains a shell restore signal arriving during a post-deletion reconnect recheck",
    () =>
      Effect.gen(function* () {
        const reconnectHttpStarted = yield* Deferred.make<void>();
        const releaseReconnectHttp = yield* Deferred.make<ThreadSnapshotLoadResult>();
        const restoredProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Restored during reconnect recheck" },
        };
        const harness = yield* makeHarness({
          cached: BASE_PROJECTION,
          withShell: true,
          loadHttpSnapshot: (call) =>
            call === 1
              ? Deferred.succeed(reconnectHttpStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseReconnectHttp)),
                )
              : Effect.succeed({
                  _tag: "present",
                  snapshot: { snapshotSequence: 9, projection: restoredProjection },
                }),
        });

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        yield* Queue.offer(harness.inputs, deleted(CACHED_SNAPSHOT_SEQUENCE + 1));
        yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(false);

        yield* harness.replaceSession;
        yield* Deferred.await(reconnectHttpStarted);
        expect(hasWatchedShellThreads(harness.supervisor)).toBe(true);

        yield* Queue.offerAll(harness.shellInputs, [
          {
            kind: "snapshot",
            snapshot: {
              ...v2ShellSnapshot,
              snapshotSequence: 9,
              threads: [{ ...v2ThreadShell, title: "Restored during reconnect recheck" }],
            },
          },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(harness.shellState!).pipe(
          Stream.filter((shell) => shell.status === "live"),
          Stream.runHead,
        );

        yield* Deferred.succeed(releaseReconnectHttp, { _tag: "missing" });
        const restored = yield* awaitThreadState(
          harness.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Restored during reconnect recheck",
        );
        expect(restored.sequence).toBe(9);
        expect(yield* SubscriptionRef.get(harness.loaderCalls)).toBe(2);
      }),
  );

  it.effect(
    "preserves the replacement repair baseline across remounts and settles in-flight Stop repairs across ordinary replacements",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const runId = RunId.make("run-remount-repair");
        const pendingCommand = (
          status: "running" | "completed",
        ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
          id: TurnItemId.make("remount-bg-command"),
          threadId: THREAD_ID,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status,
          title: null,
          startedAt: at,
          completedAt: status === "completed" ? at : null,
          updatedAt: at,
          type: "command_execution",
          input: "sleep 10",
          output: "",
          ...(status === "completed" ? { exitCode: 0 } : {}),
        });
        const makeRun = (status: "running" | "completed") => ({
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
          modelSelection: BASE_PROJECTION.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message-remount-repair"),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: at,
          startedAt: at,
          completedAt: status === "completed" ? at : null,
          checkpointId: null,
          contextHandoffId: null,
        });
        const runningItem = pendingCommand("running");
        const oldDiskProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Old disk title" },
          runs: [makeRun("running")],
          turnItems: [runningItem],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: runningItem.id,
              item: runningItem,
            },
          ],
        };
        const replacementProjection: OrchestrationV2ThreadProjection = {
          ...oldDiskProjection,
          thread: { ...BASE_PROJECTION.thread, title: "Replaced title" },
        };
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const asked = yield* Deferred.make<void>();
        const releaseAnswer = yield* Deferred.make<OrchestrationV2TurnItem>();
        const attempt2Queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          cached: oldDiskProjection,
          cachedHistory: { historyCursor: "older-7", hasMoreHistory: true },
          resumeCache,
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 9,
                  items: [],
                  subagents: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
          ),
          getTurnItem: () =>
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(releaseAnswer)),
              Effect.map((item) => ({ item })),
            ),
          streamFor: (count) =>
            count === 1
              ? Stream.concat(Stream.make(synchronized()), Stream.never)
              : Stream.concat(
                  Stream.make(
                    {
                      kind: "snapshot",
                      snapshotSequence: 9,
                      projection: replacementProjection,
                      historyCursor: "older-9",
                      hasMoreHistory: true,
                      latestLocalTurnOrdinal: 1,
                    },
                    synchronized(),
                  ),
                  Stream.fromQueue(attempt2Queue),
                ),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        const reconciling = yield* harness1.reconcilePendingWork.pipe(Effect.forkChild);
        yield* Deferred.await(asked);

        // Trigger an ordinary foreground resubscription with a replacement snapshot.
        yield* Queue.offer(harness1.wakeups, "application-active");
        yield* awaitThreadState(
          harness1.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Replaced title",
        );

        // In-flight Stop reply must still settle the same active item after an ordinary replacement.
        yield* Deferred.succeed(releaseAnswer, pendingCommand("completed"));
        yield* Fiber.join(reconciling);
        const settledInScope1 = Option.getOrThrow(
          (yield* SubscriptionRef.get(harness1.threadState)).data,
        );
        expect(settledInScope1.turnItems[0]?.status).toBe("completed");
        expect(settledInScope1.visibleTurnItems[0]?.item.status).toBe("completed");
        yield* Scope.close(scope1, Exit.void);

        // Now verify remount after replacement + expanded history never falls back to seq 7 disk.
        const remountCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const scope2 = yield* Scope.make();
        const scope2Queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const harness2 = yield* makeHarness({
          cached: oldDiskProjection,
          cachedHistory: { historyCursor: "older-7", hasMoreHistory: true },
          resumeCache: remountCache,
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 9,
                  items: [],
                  subagents: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
          ),
          streamFor: (count) =>
            count === 1
              ? Stream.fromEffect(Effect.die("replay defect"))
              : Stream.concat(
                  Stream.make(
                    {
                      kind: "snapshot",
                      snapshotSequence: 9,
                      projection: replacementProjection,
                      historyCursor: "older-9",
                      hasMoreHistory: true,
                      latestLocalTurnOrdinal: 1,
                    },
                    synchronized(),
                  ),
                  Stream.fromQueue(scope2Queue),
                ),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
        expect(yield* harness2.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* Queue.offer(scope2Queue, {
          kind: "event",
          sequence: 10,
          event: {
            id: EventId.make("event-remount-run-completed"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId,
            occurredAt: at,
            payload: makeRun("completed"),
          },
        });
        yield* awaitThreadState(harness2.observed, (value) => value.sequence === 10);
        yield* Scope.close(scope2, Exit.void);

        const scope3 = yield* Scope.make();
        const harness3 = yield* makeHarness({
          cached: oldDiskProjection,
          resumeCache: remountCache,
          getTurnItem: () => Effect.succeed({ item: pendingCommand("completed") }),
          streamFor: () => Stream.concat(Stream.make(synchronized()), Stream.never),
        }).pipe(Effect.provideService(Scope.Scope, scope3));
        yield* awaitThreadState(harness3.observed, (value) => value.status === "live");
        yield* harness3.reconcilePendingWork;
        yield* Scope.close(scope3, Exit.void);

        const saved = yield* Ref.get(harness3.savedThreads);
        expect(saved).toHaveLength(1);
        expect(saved[0]?.snapshotSequence).toBe(9);
        expect(saved[0]?.projection.thread.title).toBe("Replaced title");
        expect(saved[0]?.projection.turnItems[0]?.status).toBe("completed");
      }),
  );

  const makeStopCommand = (
    id: TurnItemId,
    ordinal: number,
    status: "running" | "completed",
    at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
  ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
    id,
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
    input: `sleep ${ordinal}`,
    output: "",
    ...(status === "completed" ? { exitCode: 0 } : {}),
  });

  const makeStopCommandProjection = (
    items: ReadonlyArray<OrchestrationV2TurnItem>,
  ): OrchestrationV2ThreadProjection => ({
    ...BASE_PROJECTION,
    turnItems: items,
    visibleTurnItems: items.map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: THREAD_ID,
      sourceItemId: item.id,
      item,
    })),
  });

  const emptyHistoryClient = (snapshotSequence: number) =>
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            snapshotSequence,
            items: [],
            subagents: [],
            nextCursor: null,
            hasMoreHistory: false,
          }),
        ),
      ),
    );

  it.effect(
    "transfers outstanding Stop repairs across quick remounts and preserves another tab's disk repair when disk is not superseded",
    () =>
      Effect.gen(function* () {
        const cmdAId = TurnItemId.make("remount-stop-cmd-a");
        const cmdBId = TurnItemId.make("remount-stop-cmd-b");
        const makeProj = (
          aStatus: "running" | "completed",
          bStatus: "running" | "completed",
        ): OrchestrationV2ThreadProjection =>
          makeStopCommandProjection([
            makeStopCommand(cmdAId, 1, aStatus),
            makeStopCommand(cmdBId, 2, bStatus),
          ]);

        // Scenario 1: quick remount while unmount finalizer save for A is still in flight.
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeProj("running", "running"),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const resumeCache1: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const saveAStarted = yield* Deferred.make<void>();
        const releaseSaveA = yield* Deferred.make<void>();
        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache: resumeCache1,
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed")
                  : makeStopCommand(cmdBId, 2, "running"),
            }),
          saveThread: (_env, snapshot) =>
            Deferred.succeed(saveAStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSaveA)),
              Effect.andThen(
                Effect.sync(() => {
                  diskSnapshot = snapshot;
                }),
              ),
            ),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        expect(yield* harness1.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* harness1.reconcilePendingWork;

        const closing1 = yield* Scope.close(scope1, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(saveAStarted);

        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache: resumeCache1,
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item: itemId === cmdBId ? makeStopCommand(cmdBId, 2, "completed") : null,
            }),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* Deferred.succeed(releaseSaveA, undefined);
        yield* Fiber.join(closing1);
        yield* awaitThreadState(harness2.observed, (value) => value.status === "live");

        yield* harness2.reconcilePendingWork;
        yield* TestClock.adjust("500 millis");
        yield* Scope.close(scope2, Exit.void);

        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );

        // Scenario 2: another tab saves A completed on disk while this expanded thread is closed.
        let sharedDisk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeProj("running", "running"),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const resumeCache2: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const scope3 = yield* Scope.make();
        const harness3 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(sharedDisk)),
          resumeCache: resumeCache2,
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
        }).pipe(Effect.provideService(Scope.Scope, scope3));
        yield* awaitThreadState(harness3.observed, (value) => value.status === "live");
        expect(yield* harness3.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* Scope.close(scope3, Exit.void);

        // Another tab settles A on disk.
        sharedDisk = {
          ...sharedDisk,
          projection: makeProj("completed", "running"),
        };

        const scope4 = yield* Scope.make();
        const harness4 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(sharedDisk)),
          resumeCache: resumeCache2,
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item: itemId === cmdBId ? makeStopCommand(cmdBId, 2, "completed") : null,
            }),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              sharedDisk = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope4));
        yield* awaitThreadState(harness4.observed, (value) => value.status === "live");
        yield* harness4.reconcilePendingWork;
        yield* TestClock.adjust("500 millis");
        yield* Scope.close(scope4, Exit.void);

        expect(sharedDisk.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(sharedDisk.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );

        // Scenario 3: after previous owner's in-flight Stop repair succeeds, remount must NOT
        // autosave a duplicate copy over another tab's subsequent repair of B.
        let disk3: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeProj("running", "running"),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const resumeCache3: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const save3Started = yield* Deferred.make<void>();
        const releaseSave3 = yield* Deferred.make<void>();
        const scope5 = yield* Scope.make();
        const harness5 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk3)),
          resumeCache: resumeCache3,
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed")
                  : makeStopCommand(cmdBId, 2, "running"),
            }),
          saveThread: (_env, snapshot) =>
            Deferred.succeed(save3Started, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSave3)),
              Effect.andThen(
                Effect.sync(() => {
                  disk3 = snapshot;
                }),
              ),
            ),
        }).pipe(Effect.provideService(Scope.Scope, scope5));

        yield* awaitThreadState(harness5.observed, (value) => value.status === "live");
        expect(yield* harness5.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* harness5.reconcilePendingWork;

        const closing5 = yield* Scope.close(scope5, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(save3Started);

        const scope6 = yield* Scope.make();
        const harness6 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk3)),
          resumeCache: resumeCache3,
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              disk3 = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope6));

        yield* Deferred.succeed(releaseSave3, undefined);
        yield* Fiber.join(closing5);
        yield* awaitThreadState(harness6.observed, (value) => value.status === "live");

        // Another tab repairs B on disk after scope5's save finishes.
        disk3 = { ...disk3, projection: makeProj("completed", "completed") };

        yield* TestClock.adjust("500 millis");
        yield* TestClock.adjust("5 seconds");
        yield* Scope.close(scope6, Exit.void);

        expect(yield* Ref.get(harness6.savedThreads)).toEqual([]);
        expect(disk3.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe("completed");
        expect(disk3.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe("completed");
      }),
  );

  it.effect(
    "does not roll back a newer running-thread finalizer save with an older ordinary autosave on quick remount",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const runId = RunId.make("run-quick-remount");
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: BASE_PROJECTION,
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const finalizerSaveStarted = yield* Deferred.make<void>();
        const releaseFinalizerSave = yield* Deferred.make<void>();

        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          saveThread: (_env, snapshot) =>
            snapshot.snapshotSequence === 9
              ? Deferred.succeed(finalizerSaveStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFinalizerSave)),
                  Effect.andThen(
                    Effect.sync(() => {
                      diskSnapshot = snapshot;
                    }),
                  ),
                )
              : Effect.sync(() => {
                  diskSnapshot = snapshot;
                }),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        // Sequence 8 metadata update queues an ordinary autosave (delayed 500ms).
        yield* Queue.offer(harness1.inputs, {
          kind: "event",
          sequence: 8,
          event: {
            id: EventId.make("event-meta-8"),
            type: "thread.metadata-updated",
            threadId: THREAD_ID,
            occurredAt: at,
            payload: { ...BASE_PROJECTION.thread, title: "Updated at 8", updatedAt: at },
          },
        });
        yield* awaitThreadState(harness1.observed, (value) => value.sequence === 8);

        // Sequence 9 starts a running run (suppresses regular autosave).
        yield* Queue.offer(harness1.inputs, {
          kind: "event",
          sequence: 9,
          event: {
            id: EventId.make("event-run-9"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId,
            occurredAt: at,
            payload: {
              id: runId,
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
              modelSelection: BASE_PROJECTION.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message-run-9"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running",
              requestedAt: at,
              startedAt: at,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        });
        yield* awaitThreadState(harness1.observed, (value) => value.sequence === 9);

        // Unmount triggers finalizer save of sequence 9.
        const closing1 = yield* Scope.close(scope1, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(finalizerSaveStarted);

        // Remount while finalizer save of 9 is in flight.
        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 9,
                  items: [],
                  subagents: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
          ),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* Deferred.succeed(releaseFinalizerSave, undefined);
        yield* Fiber.join(closing1);
        yield* awaitThreadState(harness2.observed, (value) => value.status === "live");

        expect(yield* harness2.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* TestClock.adjust("500 millis");
        yield* TestClock.adjust("5 seconds");
        yield* Scope.close(scope2, Exit.void);

        expect(yield* Ref.get(harness2.savedThreads)).toEqual([]);
        expect(diskSnapshot.snapshotSequence).toBe(9);
        expect(diskSnapshot.projection.runs).toHaveLength(1);
      }),
  );

  it.effect(
    "does not roll back the disk cursor when stopping a second command while a newer-sequence inherited repair is in flight",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdAId = TurnItemId.make("cursor-cmd-a");
        const cmdBId = TurnItemId.make("cursor-cmd-b");
        const cmdARunning = makeStopCommand(cmdAId, 1, "running", at);
        const cmdBRunning = makeStopCommand(cmdBId, 2, "running", at);
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([cmdARunning]),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const saveBStarted = yield* Deferred.make<void>();
        const releaseSaveB = yield* Deferred.make<void>();

        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          historyHttpClient: emptyHistoryClient(8),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdBId
                  ? makeStopCommand(cmdBId, 2, "completed", at)
                  : makeStopCommand(cmdAId, 1, "running", at),
            }),
          saveThread: (_env, snapshot) =>
            Deferred.succeed(saveBStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSaveB)),
              Effect.andThen(
                Effect.sync(() => {
                  diskSnapshot = snapshot;
                }),
              ),
            ),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        yield* Queue.offer(harness1.inputs, {
          kind: "event",
          sequence: 8,
          event: {
            id: EventId.make("event-cmd-b-8"),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt: at,
            payload: cmdBRunning,
          },
        });
        yield* awaitThreadState(harness1.observed, (value) => value.sequence === 8);

        expect(yield* harness1.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* harness1.reconcilePendingWork;

        const closing1 = yield* Scope.close(scope1, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(saveBStarted);

        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item: itemId === cmdAId ? makeStopCommand(cmdAId, 1, "completed", at) : null,
            }),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
        // Stop A while scope1's sequence 8 repair is still paused and disk is still at sequence 7.
        yield* harness2.reconcilePendingWork;

        yield* Deferred.succeed(releaseSaveB, undefined);
        yield* Fiber.join(closing1);
        yield* TestClock.adjust("500 millis");
        yield* Scope.close(scope2, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(8);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect.each(["succeeds", "fails"] as const)(
    "retains a repair baseline across remount when an ordinary replacement finalizer save %s",
    (finalizerOutcome) =>
      Effect.gen(function* () {
        const cmdAId = TurnItemId.make(`repl-cmd-a-${finalizerOutcome}`);
        const cmdBId = TurnItemId.make(`repl-cmd-b-${finalizerOutcome}`);
        const makeProj = (aStatus: "running" | "completed", bStatus: "running" | "completed") =>
          makeStopCommandProjection([
            makeStopCommand(cmdAId, 1, aStatus),
            makeStopCommand(cmdBId, 2, bStatus),
          ]);

        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: 5,
          projection: BASE_PROJECTION,
          historyCursor: "older-5",
          hasMoreHistory: true,
        };
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const finalizerStarted = yield* Deferred.make<void>();
        const releaseFinalizer = yield* Deferred.make<void>();

        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          saveThread: (_env, snapshot) =>
            Deferred.succeed(finalizerStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFinalizer)),
              Effect.andThen(
                finalizerOutcome === "succeeds"
                  ? Effect.sync(() => {
                      diskSnapshot = snapshot;
                    })
                  : Effect.fail(
                      new Persistence.ConnectionPersistenceError({
                        operation: "save-thread",
                        message: "Disk temporarily unavailable.",
                      }),
                    ),
              ),
            ),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        yield* Queue.offer(harness1.inputs, {
          kind: "snapshot",
          snapshotSequence: 9,
          projection: makeProj("running", "running"),
          historyCursor: "older-9",
          hasMoreHistory: true,
        });
        yield* awaitThreadState(harness1.observed, (value) => value.sequence === 9);

        const closing1 = yield* Scope.close(scope1, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(finalizerStarted);

        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          historyHttpClient: emptyHistoryClient(9),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed")
                  : makeStopCommand(cmdBId, 2, "completed"),
            }),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* Deferred.succeed(releaseFinalizer, undefined);
        yield* Fiber.join(closing1);
        yield* awaitThreadState(harness2.observed, (value) => value.status === "live");

        expect(yield* harness2.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* harness2.reconcilePendingWork;
        yield* TestClock.adjust("500 millis");
        yield* Scope.close(scope2, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(9);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect.each(["autosave", "finalizer"] as const)(
    "reloads disk before retrying a failed inherited Stop repair via %s so another tab's repair is preserved",
    (retryPath) =>
      Effect.gen(function* () {
        const cmdAId = TurnItemId.make(`retry-cmd-a-${retryPath}`);
        const cmdBId = TurnItemId.make(`retry-cmd-b-${retryPath}`);
        const makeProj = (aStatus: "running" | "completed", bStatus: "running" | "completed") =>
          makeStopCommandProjection([
            makeStopCommand(cmdAId, 1, aStatus),
            makeStopCommand(cmdBId, 2, bStatus),
          ]);

        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeProj("running", "running"),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const saveAStarted = yield* Deferred.make<void>();
        const releaseSaveA = yield* Deferred.make<void>();

        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed")
                  : makeStopCommand(cmdBId, 2, "running"),
            }),
          saveThread: () =>
            Deferred.succeed(saveAStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSaveA)),
              Effect.andThen(
                Effect.fail(
                  new Persistence.ConnectionPersistenceError({
                    operation: "save-thread",
                    message: "Write interrupted.",
                  }),
                ),
              ),
            ),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        expect(yield* harness1.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* harness1.reconcilePendingWork;

        const closing1 = yield* Scope.close(scope1, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(saveAStarted);

        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        // Another tab repairs B on disk while scope1's write for A is paused.
        diskSnapshot = {
          ...diskSnapshot,
          projection: makeProj("running", "completed"),
        };

        if (retryPath === "autosave") {
          yield* Deferred.succeed(releaseSaveA, undefined);
          yield* Fiber.join(closing1);
          yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
          yield* TestClock.adjust("500 millis");
          yield* Scope.close(scope2, Exit.void);
        } else {
          const closing2 = yield* Scope.close(scope2, Exit.void).pipe(Effect.forkChild);
          yield* Deferred.succeed(releaseSaveA, undefined);
          yield* Fiber.join(closing1);
          yield* Fiber.join(closing2);
        }

        expect(diskSnapshot.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect(
    "does not clear a newer Stop settlement when an older ordinary autosave completes",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdAId = TurnItemId.make("older-autosave-cmd-a");
        const cmdBId = TurnItemId.make("older-autosave-cmd-b");
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([
            makeStopCommand(cmdAId, 1, "running", at),
            makeStopCommand(cmdBId, 2, "running", at),
          ]),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const firstWriteStarted = yield* Deferred.make<void>();
        const releaseFirstWrite = yield* Deferred.make<void>();
        let writes = 0;
        let settleB = false;

        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          historyHttpClient: emptyHistoryClient(8),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed", at)
                  : makeStopCommand(cmdBId, 2, settleB ? "completed" : "running", at),
            }),
          saveThread: (_env, snapshot) => {
            writes += 1;
            if (writes === 1) {
              return Deferred.succeed(firstWriteStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirstWrite)),
                Effect.andThen(
                  Effect.sync(() => {
                    diskSnapshot = snapshot;
                  }),
                ),
              );
            }
            return Effect.sync(() => {
              diskSnapshot = snapshot;
            });
          },
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence: 8,
          event: {
            id: EventId.make("event-meta-older-autosave-8"),
            type: "thread.metadata-updated",
            threadId: THREAD_ID,
            occurredAt: at,
            payload: { ...BASE_PROJECTION.thread, title: "Updated at 8", updatedAt: at },
          },
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 8);

        // Start ordinary autosave at sequence 8 and pause its write.
        yield* TestClock.adjust("500 millis");
        yield* Deferred.await(firstWriteStarted);

        // Stop A before the older sequence 8 write completes.
        yield* harness.reconcilePendingWork;

        // Complete the older write, expand history, Stop B, then unmount.
        yield* Deferred.succeed(releaseFirstWrite, undefined);
        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        settleB = true;
        yield* harness.reconcilePendingWork;
        yield* Scope.close(scope, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(8);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect(
    "preserves unsaved ordinary Stop settlements across remount when finalizer save fails",
    () =>
      Effect.gen(function* () {
        const cmdAId = TurnItemId.make("failed-ordinary-cmd-a");
        const cmdBId = TurnItemId.make("failed-ordinary-cmd-b");
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([
            makeStopCommand(cmdAId, 1, "running"),
            makeStopCommand(cmdBId, 2, "running"),
          ]),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };

        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed")
                  : makeStopCommand(cmdBId, 2, "running"),
            }),
          saveThread: () =>
            Effect.fail(
              new Persistence.ConnectionPersistenceError({
                operation: "save-thread",
                message: "Finalizer disk error.",
              }),
            ),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        yield* harness1.reconcilePendingWork;
        yield* Scope.close(scope1, Exit.void);

        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          resumeCache,
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item: itemId === cmdBId ? makeStopCommand(cmdBId, 2, "completed") : null,
            }),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
        expect(yield* harness2.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* harness2.reconcilePendingWork;
        yield* Scope.close(scope2, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect(
    "does not roll back a newer disk cursor written by another tab after a replacement snapshot",
    () =>
      Effect.gen(function* () {
        const cmdAId = TurnItemId.make("repl-newer-disk-a");
        const cmdBId = TurnItemId.make("repl-newer-disk-b");
        const makeProj = (aStatus: "running" | "completed", bStatus: "running" | "completed") =>
          makeStopCommandProjection([
            makeStopCommand(cmdAId, 1, aStatus),
            makeStopCommand(cmdBId, 2, bStatus),
          ]);
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: BASE_PROJECTION,
          historyCursor: "older-7",
          hasMoreHistory: true,
        };

        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          historyHttpClient: emptyHistoryClient(8),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed")
                  : makeStopCommand(cmdBId, 2, "running"),
            }),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 8,
          projection: makeProj("running", "running"),
          historyCursor: "older-8",
          hasMoreHistory: true,
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 8);

        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* harness.reconcilePendingWork;

        // Another tab advances disk to sequence 9 with B completed before this tab unmounts.
        diskSnapshot = {
          snapshotSequence: 9,
          projection: makeProj("running", "completed"),
          historyCursor: "older-9",
          hasMoreHistory: true,
        };

        yield* Scope.close(scope, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(9);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect(
    "merges concurrent tab repairs atomically across both expanded repairs and ordinary saves",
    () =>
      Effect.gen(function* () {
        const cmdAId = TurnItemId.make("concurrent-tab-cmd-a");
        const cmdBId = TurnItemId.make("concurrent-tab-cmd-b");
        const makeProj = (aStatus: "running" | "completed", bStatus: "running" | "completed") =>
          makeStopCommandProjection([
            makeStopCommand(cmdAId, 1, aStatus),
            makeStopCommand(cmdBId, 2, bStatus),
          ]);

        // Case 1: Tab A pauses after reading disk inside updateThread while Tab B completes its repair.
        let diskVersion = 0;
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeProj("running", "running"),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const tabAReadPaused = yield* Deferred.make<void>();
        const releaseTabA = yield* Deferred.make<void>();
        let tabAPausedOnce = false;
        const makeCasUpdate =
          (pauseFirstRead: boolean): Persistence.EnvironmentCacheStore["Service"]["updateThread"] =>
          (_env, _threadId, update) =>
            Effect.gen(function* () {
              for (;;) {
                const observedVersion = diskVersion;
                const current = Option.some(diskSnapshot);
                const next = update(current);
                if (Option.isNone(next)) return Option.none();
                if (pauseFirstRead && !tabAPausedOnce) {
                  tabAPausedOnce = true;
                  yield* Deferred.succeed(tabAReadPaused, undefined);
                  yield* Deferred.await(releaseTabA);
                }
                if (diskVersion === observedVersion) {
                  diskSnapshot = next.value;
                  diskVersion += 1;
                  return next;
                }
              }
            });

        const scopeA = yield* Scope.make();
        const harnessA = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed")
                  : makeStopCommand(cmdBId, 2, "running"),
            }),
          updateThread: makeCasUpdate(true),
        }).pipe(Effect.provideService(Scope.Scope, scopeA));

        const scopeB = yield* Scope.make();
        const harnessB = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdBId
                  ? makeStopCommand(cmdBId, 2, "completed")
                  : makeStopCommand(cmdAId, 1, "running"),
            }),
          updateThread: makeCasUpdate(false),
        }).pipe(Effect.provideService(Scope.Scope, scopeB));

        yield* awaitThreadState(harnessA.observed, (value) => value.status === "live");
        yield* awaitThreadState(harnessB.observed, (value) => value.status === "live");
        expect(yield* harnessA.loadEarlier()).toEqual({ _tag: "loaded" });
        expect(yield* harnessB.loadEarlier()).toEqual({ _tag: "loaded" });

        yield* harnessA.reconcilePendingWork;
        const closingA = yield* Scope.close(scopeA, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(tabAReadPaused);

        // Tab B completes its repair and persists while Tab A is paused after reading disk.
        yield* harnessB.reconcilePendingWork;
        yield* Scope.close(scopeB, Exit.void);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );

        yield* Deferred.succeed(releaseTabA, undefined);
        yield* Fiber.join(closingA);

        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );

        // Case 2: Non-expanded Stop A followed by another tab repairing B before ordinary finalizer runs.
        diskSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeProj("running", "running"),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        diskVersion = 0;

        const scopeOrdinary = yield* Scope.make();
        const harnessOrdinary = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({
              item:
                itemId === cmdAId
                  ? makeStopCommand(cmdAId, 1, "completed")
                  : makeStopCommand(cmdBId, 2, "running"),
            }),
          updateThread: makeCasUpdate(false),
        }).pipe(Effect.provideService(Scope.Scope, scopeOrdinary));

        yield* awaitThreadState(harnessOrdinary.observed, (value) => value.status === "live");
        yield* harnessOrdinary.reconcilePendingWork;

        // Another tab repairs B on disk before the ordinary finalizer writes A.
        diskSnapshot = {
          ...diskSnapshot,
          projection: makeProj("running", "completed"),
        };
        diskVersion += 1;

        yield* Scope.close(scopeOrdinary, Exit.void);

        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect("does not let a stale tab overwrite a newer recreated thread incarnation on disk", () =>
    Effect.gen(function* () {
      const oldAt = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const recreatedAt = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");
      const cmdAId = TurnItemId.make("stale-incarnation-cmd-a");
      const oldProjection: OrchestrationV2ThreadProjection = {
        ...makeStopCommandProjection([makeStopCommand(cmdAId, 1, "running", oldAt)]),
        thread: { ...BASE_PROJECTION.thread, title: "Old incarnation", createdAt: oldAt },
      };
      let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
        snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
        projection: oldProjection,
        historyCursor: "older-7",
        hasMoreHistory: true,
      };

      const scopeA = yield* Scope.make();
      const harnessA = yield* makeHarness({
        loadCached: Effect.sync(() => Option.some(diskSnapshot)),
        historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
        getTurnItem: () => Effect.succeed({ item: makeStopCommand(cmdAId, 1, "completed", oldAt) }),
        saveThread: (_env, snapshot) =>
          Effect.sync(() => {
            diskSnapshot = snapshot;
          }),
      }).pipe(Effect.provideService(Scope.Scope, scopeA));

      yield* awaitThreadState(harnessA.observed, (value) => value.status === "live");
      expect(yield* harnessA.loadEarlier()).toEqual({ _tag: "loaded" });
      yield* harnessA.reconcilePendingWork;

      // Tab B saves a newer recreated incarnation at sequence 10 with a newer createdAt.
      const recreatedProjection: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        thread: {
          ...BASE_PROJECTION.thread,
          title: "Recreated thread",
          createdAt: recreatedAt,
          updatedAt: recreatedAt,
        },
        updatedAt: recreatedAt,
      };
      diskSnapshot = {
        snapshotSequence: 10,
        projection: recreatedProjection,
      };

      yield* Scope.close(scopeA, Exit.void);

      expect(diskSnapshot.snapshotSequence).toBe(10);
      expect(diskSnapshot.projection.thread.title).toBe("Recreated thread");
      expect(DateTime.Equivalence(diskSnapshot.projection.thread.createdAt, recreatedAt)).toBe(
        true,
      );
      expect(diskSnapshot.projection.turnItems).toEqual([]);
    }),
  );

  it.effect(
    "preserves another tab's concurrent Stop repair on disk when a replacement snapshot advances sequence",
    () =>
      Effect.gen(function* () {
        const cmdAId = TurnItemId.make("repl-preserves-stop-cmd-a");
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([makeStopCommand(cmdAId, 1, "running")]),
          historyCursor: "older-7",
          hasMoreHistory: true,
        };

        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 8,
          projection: makeStopCommandProjection([makeStopCommand(cmdAId, 1, "running")]),
          historyCursor: "older-8",
          hasMoreHistory: true,
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 8);

        // Tab B settles the command on disk at sequence 7 before Tab A saves sequence 8.
        diskSnapshot = {
          ...diskSnapshot,
          projection: makeStopCommandProjection([makeStopCommand(cmdAId, 1, "completed")]),
        };

        yield* Scope.close(scope, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(8);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect(
    "carries an active-run Stop settlement through run completion so a newer disk snapshot still settles it",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const runId = RunId.make("run-stop-carry");
        const cmdAId = TurnItemId.make("active-run-stop-cmd-a");
        const makeRun = (status: "running" | "completed") => ({
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
          modelSelection: BASE_PROJECTION.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-stop-carry"),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: at,
          startedAt: at,
          completedAt: status === "completed" ? at : null,
          checkpointId: null,
          contextHandoffId: null,
        });
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: {
            ...makeStopCommandProjection([makeStopCommand(cmdAId, 1, "running", at)]),
            runs: [makeRun("running")],
          },
        };

        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          getTurnItem: () => Effect.succeed({ item: makeStopCommand(cmdAId, 1, "completed", at) }),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        // Stop settles command A while the run is still active at sequence 7.
        yield* harness.reconcilePendingWork;

        // Run completes at sequence 8 before autosave fires, replacing the queued repair.
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence: 8,
          event: {
            id: EventId.make("event-run-stop-carry-8"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId,
            occurredAt: at,
            payload: makeRun("completed"),
          },
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 8);

        // Another tab advances disk to sequence 9 with the command still running.
        diskSnapshot = {
          snapshotSequence: 9,
          projection: {
            ...makeStopCommandProjection([makeStopCommand(cmdAId, 1, "running", at)]),
            runs: [makeRun("completed")],
          },
        };

        yield* Scope.close(scope, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(9);
        expect(diskSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
          "completed",
        );
      }),
  );

  it.effect("persists authoritative same-sequence subagent corrections back to disk on close", () =>
    Effect.gen(function* () {
      const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const waiting: OrchestrationV2Subagent = {
        id: NodeId.make("subagent-same-seq"),
        threadId: THREAD_ID,
        runId: null,
        parentNodeId: NodeId.make("parent-node-same-seq"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("opencode"),
        providerInstanceId: ProviderInstanceId.make("opencode"),
        providerThreadId: null,
        childThreadId: ThreadId.make("thread:child-same-seq"),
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
      const completed: OrchestrationV2Subagent = {
        ...waiting,
        status: "completed",
        completedAt: at,
      };
      let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
        snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
        projection: { ...BASE_PROJECTION, subagents: [waiting] },
        historyCursor: "older-7",
        hasMoreHistory: true,
      };

      const scope = yield* Scope.make();
      const harness = yield* makeHarness({
        loadCached: Effect.sync(() => Option.some(diskSnapshot)),
        completionMarker: true,
        saveThread: (_env, snapshot) =>
          Effect.sync(() => {
            diskSnapshot = snapshot;
          }),
      }).pipe(Effect.provideService(Scope.Scope, scope));

      yield* Queue.offer(harness.inputs, {
        kind: "snapshot",
        snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
        projection: { ...BASE_PROJECTION, subagents: [completed] },
        historyCursor: "older-7",
        hasMoreHistory: true,
      });
      yield* Queue.offer(harness.inputs, synchronized());
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.exists(value.data, (data) => data.subagents[0]?.status === "completed"),
      );

      yield* Scope.close(scope, Exit.void);

      expect(diskSnapshot.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(diskSnapshot.projection.subagents.map((s) => s.status)).toEqual(["completed"]);
    }),
  );

  it.effect(
    "does not overwrite a legitimately reopened subagent with an older completed turn item from disk",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-06-20T00:05:00.000Z");
        const subagentId = NodeId.make("subagent-reopen");
        const itemId = TurnItemId.make("subagent-item-reopen");
        const makeSubagent = (
          status: "completed" | "running",
          startedAt: DateTime.Utc,
          updatedAt: DateTime.Utc,
        ): OrchestrationV2Subagent => ({
          id: subagentId,
          threadId: THREAD_ID,
          runId: null,
          parentNodeId: NodeId.make("parent-reopen"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId: ThreadId.make("thread:child-reopen"),
          nativeTaskRef: null,
          prompt: "Check again",
          title: "Subagent",
          model: null,
          status,
          result: status === "completed" ? "done" : null,
          startedAt,
          completedAt: status === "completed" ? updatedAt : null,
          updatedAt,
        });
        const makeSubagentItem = (
          status: "completed" | "running",
          startedAt: DateTime.Utc,
          updatedAt: DateTime.Utc,
        ): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
          id: itemId,
          threadId: THREAD_ID,
          runId: null,
          nodeId: subagentId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status,
          title: "Subagent",
          startedAt,
          completedAt: status === "completed" ? updatedAt : null,
          updatedAt,
          type: "subagent",
          subagentId,
          origin: "provider_native",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make("thread:child-reopen"),
          prompt: "Check again",
          result: status === "completed" ? "done" : null,
        });

        const completedItem = makeSubagentItem("completed", t1, t1);
        const reopenedItem = makeSubagentItem("running", t2, t2);
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: {
            ...makeStopCommandProjection([completedItem]),
            subagents: [makeSubagent("completed", t1, t1)],
            updatedAt: t1,
          },
          historyCursor: "older-7",
          hasMoreHistory: true,
        };

        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(diskSnapshot)),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 9,
          projection: {
            ...makeStopCommandProjection([reopenedItem]),
            subagents: [makeSubagent("running", t2, t2)],
            updatedAt: t2,
          },
          historyCursor: "older-9",
          hasMoreHistory: true,
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 9);

        yield* Scope.close(scope, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(9);
        expect(diskSnapshot.projection.subagents[0]?.status).toBe("running");
        expect(diskSnapshot.projection.turnItems[0]?.status).toBe("running");
        expect(diskSnapshot.projection.visibleTurnItems[0]?.item.status).toBe("running");
      }),
  );

  it.effect(
    "prevents Stop settlements from crossing into a newer recreated thread incarnation",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");
        const cmdId = TurnItemId.make("cross-incarnation-cmd");
        const oldProjection: OrchestrationV2ThreadProjection = {
          ...makeStopCommandProjection([makeStopCommand(cmdId, 1, "running", t1)]),
          thread: {
            ...BASE_PROJECTION.thread,
            title: "Same Title",
            createdAt: t1,
            updatedAt: t1,
          },
          updatedAt: t1,
        };
        const newProjection: OrchestrationV2ThreadProjection = {
          ...makeStopCommandProjection([makeStopCommand(cmdId, 1, "running", t1)]),
          thread: {
            ...BASE_PROJECTION.thread,
            title: "Same Title",
            createdAt: t2,
            updatedAt: t1,
          },
          updatedAt: t1,
        };

        // Case 1: delayed Stop reply returns after a recreation snapshot replaces the thread without a deletion event.
        let disk1: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: oldProjection,
        };
        const asked = yield* Deferred.make<void>();
        const releaseAnswer = yield* Deferred.make<OrchestrationV2TurnItem>();
        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk1)),
          getTurnItem: () =>
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(releaseAnswer)),
              Effect.map((item) => ({ item })),
            ),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              disk1 = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
        const reconciling = yield* harness1.reconcilePendingWork.pipe(Effect.forkChild);
        yield* Deferred.await(asked);

        yield* Queue.offer(harness1.inputs, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: newProjection,
        });
        yield* awaitThreadState(harness1.observed, (value) => value.sequence === 10);

        yield* Deferred.succeed(releaseAnswer, makeStopCommand(cmdId, 1, "completed", t1));
        yield* Fiber.join(reconciling);
        yield* Scope.close(scope1, Exit.void);

        expect(disk1.snapshotSequence).toBe(10);
        expect(DateTime.Equivalence(disk1.projection.thread.createdAt, t2)).toBe(true);
        expect(disk1.projection.turnItems[0]?.status).toBe("running");

        // Case 2: expanded-history remount with no retained baseline must not settle a newer disk incarnation.
        let disk2: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: oldProjection,
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk2)),
          resumeCache,
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
        expect(yield* harness2.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* Scope.close(scope2, Exit.void);

        // Another tab replaces disk with the newer incarnation while this tab is closed.
        disk2 = {
          snapshotSequence: 10,
          projection: newProjection,
          historyCursor: "older-10",
          hasMoreHistory: true,
        };
        if (resumeCache.snapshot !== undefined) {
          resumeCache.snapshot = {
            state: resumeCache.snapshot.state,
            sequence: resumeCache.snapshot.sequence,
            persisted: resumeCache.snapshot.persisted,
            ...(resumeCache.snapshot.acceptsBoundedSnapshots === undefined
              ? {}
              : { acceptsBoundedSnapshots: resumeCache.snapshot.acceptsBoundedSnapshots }),
          };
        }

        const scope3 = yield* Scope.make();
        const harness3 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk2)),
          resumeCache,
          getTurnItem: () => Effect.succeed({ item: makeStopCommand(cmdId, 1, "completed", t1) }),
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              disk2 = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope3));

        yield* awaitThreadState(harness3.observed, (value) => value.status === "live");
        yield* harness3.reconcilePendingWork;
        yield* Scope.close(scope3, Exit.void);

        expect(disk2.snapshotSequence).toBe(10);
        expect(DateTime.Equivalence(disk2.projection.thread.createdAt, t2)).toBe(true);
        expect(disk2.projection.turnItems[0]?.status).toBe("running");
      }),
  );

  it.effect(
    "does not let a delayed same-sequence authoritative save reverse another tab's newer subagent completion",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-06-20T00:05:00.000Z");
        const waiting: OrchestrationV2Subagent = {
          id: NodeId.make("subagent-delayed-same-seq"),
          threadId: THREAD_ID,
          runId: null,
          parentNodeId: NodeId.make("parent-delayed-same-seq"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("opencode"),
          providerInstanceId: ProviderInstanceId.make("opencode"),
          providerThreadId: null,
          childThreadId: ThreadId.make("thread:child-delayed-same-seq"),
          nativeTaskRef: null,
          prompt: "Reply pong",
          title: "Pong response",
          model: null,
          status: "waiting",
          result: null,
          startedAt: t1,
          completedAt: null,
          updatedAt: t1,
        };
        const completed: OrchestrationV2Subagent = {
          ...waiting,
          status: "completed",
          completedAt: t2,
          updatedAt: t2,
        };

        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot | undefined;
        const scopeA = yield* Scope.make();
        const harnessA = yield* makeHarness({
          loadCached: Effect.sync(() => Option.fromNullishOr(diskSnapshot)),
          completionMarker: true,
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scopeA));

        yield* Queue.offer(harnessA.inputs, {
          kind: "snapshot",
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: { ...BASE_PROJECTION, subagents: [waiting], updatedAt: t1 },
          historyCursor: "older-7",
          hasMoreHistory: true,
        });
        yield* Queue.offer(harnessA.inputs, synchronized());
        yield* awaitThreadState(
          harnessA.observed,
          (value) =>
            value.status === "live" &&
            Option.exists(value.data, (data) => data.subagents[0]?.status === "waiting"),
        );

        // Tab B persists the completed subagent at the same sequence with a later updatedAt.
        diskSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: { ...BASE_PROJECTION, subagents: [completed], updatedAt: t2 },
          historyCursor: "older-7",
          hasMoreHistory: true,
        };

        yield* Scope.close(scopeA, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
        expect(diskSnapshot.projection.subagents[0]?.status).toBe("completed");
        expect(DateTime.Equivalence(diskSnapshot.projection.subagents[0]!.updatedAt, t2)).toBe(
          true,
        );
      }),
  );

  it.effect(
    "preserves another tab's newer subagent completion across metadata updates while keeping genuine reopenings",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-06-20T00:05:00.000Z");
        const t3 = DateTime.makeUnsafe("2026-06-20T00:10:00.000Z");
        const waiting: OrchestrationV2Subagent = {
          id: NodeId.make("subagent-advancing-meta"),
          threadId: THREAD_ID,
          runId: null,
          parentNodeId: NodeId.make("parent-advancing-meta"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("opencode"),
          providerInstanceId: ProviderInstanceId.make("opencode"),
          providerThreadId: null,
          childThreadId: ThreadId.make("thread:child-advancing-meta"),
          nativeTaskRef: null,
          prompt: "Reply pong",
          title: "Pong response",
          model: null,
          status: "waiting",
          result: null,
          startedAt: t1,
          completedAt: null,
          updatedAt: t1,
        };
        const completed: OrchestrationV2Subagent = {
          ...waiting,
          status: "completed",
          completedAt: t2,
          updatedAt: t2,
        };
        const reopened: OrchestrationV2Subagent = {
          ...waiting,
          status: "running",
          startedAt: t3,
          completedAt: null,
          updatedAt: t3,
        };

        // Case 1: Tab B saves completion at seq 7; Tab A receives a title change at seq 8 and closes.
        let diskSnapshot: OrchestrationV2ThreadDetailSnapshot | undefined;
        const scopeA = yield* Scope.make();
        const harnessA = yield* makeHarness({
          loadCached: Effect.sync(() => Option.fromNullishOr(diskSnapshot)),
          completionMarker: true,
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scopeA));

        yield* Queue.offer(harnessA.inputs, {
          kind: "snapshot",
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: { ...BASE_PROJECTION, subagents: [waiting], updatedAt: t1 },
          historyCursor: "older-7",
          hasMoreHistory: true,
        });
        yield* Queue.offer(harnessA.inputs, synchronized());
        yield* awaitThreadState(
          harnessA.observed,
          (value) =>
            value.status === "live" &&
            Option.exists(value.data, (data) => data.subagents[0]?.status === "waiting"),
        );

        diskSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: { ...BASE_PROJECTION, subagents: [completed], updatedAt: t2 },
          historyCursor: "older-7",
          hasMoreHistory: true,
        };

        yield* Queue.offer(harnessA.inputs, titleUpdated("Renamed", 8));
        yield* awaitThreadState(harnessA.observed, (value) => value.sequence === 8);
        yield* Scope.close(scopeA, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(8);
        expect(diskSnapshot.projection.thread.title).toBe("Renamed");
        expect(diskSnapshot.projection.subagents[0]?.status).toBe("completed");
        expect(DateTime.Equivalence(diskSnapshot.projection.subagents[0]!.updatedAt, t2)).toBe(
          true,
        );

        // Case 2: Tab A already saved seq 8 with waiting subagent + running item; Tab B closes with seq 7 completion.
        const subagentItemId = TurnItemId.make("subagent-turn-item-advancing");
        const runningItem = makeStopCommand(subagentItemId, 1, "running", t1);
        const completedItem = {
          ...runningItem,
          status: "completed" as const,
          completedAt: t2,
          updatedAt: t2,
        };
        const reopenedItem = makeStopCommand(subagentItemId, 1, "running", t3);
        diskSnapshot = {
          snapshotSequence: 8,
          projection: {
            ...makeStopCommandProjection([runningItem]),
            thread: { ...BASE_PROJECTION.thread, title: "Renamed" },
            subagents: [waiting],
            updatedAt: t1,
          },
          historyCursor: "older-8",
          hasMoreHistory: true,
        };
        const scopeB = yield* Scope.make();
        const harnessB = yield* makeHarness({
          loadCached: Effect.sync(() => Option.none()),
          completionMarker: true,
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.fromNullishOr(diskSnapshot));
              if (Option.isSome(next)) diskSnapshot = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scopeB));

        yield* Queue.offer(harnessB.inputs, {
          kind: "snapshot",
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: {
            ...makeStopCommandProjection([completedItem]),
            subagents: [completed],
            updatedAt: t2,
          },
          historyCursor: "older-7",
          hasMoreHistory: true,
        });
        yield* Queue.offer(harnessB.inputs, synchronized());
        yield* awaitThreadState(harnessB.observed, (value) => value.status === "live");
        yield* Scope.close(scopeB, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(8);
        expect(diskSnapshot.projection.thread.title).toBe("Renamed");
        expect(diskSnapshot.projection.subagents[0]?.status).toBe("completed");
        expect(DateTime.Equivalence(diskSnapshot.projection.subagents[0]!.updatedAt, t2)).toBe(
          true,
        );
        expect(diskSnapshot.projection.turnItems[0]?.status).toBe("completed");
        expect(diskSnapshot.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        expect(pendingBackgroundTurnItems(diskSnapshot.projection)).toHaveLength(0);

        // Case 2b: Lower-sequence stale completion must not overwrite a genuinely reopened item at seq 8.
        diskSnapshot = {
          snapshotSequence: 8,
          projection: {
            ...makeStopCommandProjection([reopenedItem]),
            thread: { ...BASE_PROJECTION.thread, title: "Reopened" },
            subagents: [reopened],
            updatedAt: t3,
          },
          historyCursor: "older-8",
          hasMoreHistory: true,
        };
        const scopeB2 = yield* Scope.make();
        const harnessB2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.none()),
          completionMarker: true,
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.fromNullishOr(diskSnapshot));
              if (Option.isSome(next)) diskSnapshot = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scopeB2));

        yield* Queue.offer(harnessB2.inputs, {
          kind: "snapshot",
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: {
            ...makeStopCommandProjection([completedItem]),
            subagents: [completed],
            updatedAt: t2,
          },
          historyCursor: "older-7",
          hasMoreHistory: true,
        });
        yield* Queue.offer(harnessB2.inputs, synchronized());
        yield* awaitThreadState(harnessB2.observed, (value) => value.status === "live");
        yield* Scope.close(scopeB2, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(8);
        expect(diskSnapshot.projection.subagents[0]?.status).toBe("running");
        expect(diskSnapshot.projection.turnItems[0]?.status).toBe("running");
        expect(diskSnapshot.projection.visibleTurnItems[0]?.item.status).toBe("running");

        // Case 3: Genuine reopening at seq 8 (newer startedAt) must not be reverted to seq 7 completion.
        diskSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: { ...BASE_PROJECTION, subagents: [completed], updatedAt: t2 },
          historyCursor: "older-7",
          hasMoreHistory: true,
        };
        const scopeC = yield* Scope.make();
        const harnessC = yield* makeHarness({
          loadCached: Effect.sync(() => Option.fromNullishOr(diskSnapshot)),
          completionMarker: true,
          saveThread: (_env, snapshot) =>
            Effect.sync(() => {
              diskSnapshot = snapshot;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scopeC));

        yield* Queue.offer(harnessC.inputs, {
          kind: "snapshot",
          snapshotSequence: 8,
          projection: { ...BASE_PROJECTION, subagents: [reopened], updatedAt: t3 },
          historyCursor: "older-8",
          hasMoreHistory: true,
        });
        yield* Queue.offer(harnessC.inputs, synchronized());
        yield* awaitThreadState(harnessC.observed, (value) => value.sequence === 8);
        yield* Scope.close(scopeC, Exit.void);

        expect(diskSnapshot.snapshotSequence).toBe(8);
        expect(diskSnapshot.projection.subagents[0]?.status).toBe("running");
        expect(DateTime.Equivalence(diskSnapshot.projection.subagents[0]!.startedAt!, t3)).toBe(
          true,
        );
      }),
  );

  it.effect("prevents an in-flight autosave from defeating an authoritative cursor reset", () =>
    Effect.gen(function* () {
      const makeTitled = (title: string): OrchestrationV2ThreadProjection => ({
        ...BASE_PROJECTION,
        thread: { ...BASE_PROJECTION.thread, title },
      });

      // Case 1: Ticket invalidation cancels an in-flight autosave paused during encoding.
      let disk1: OrchestrationV2ThreadDetailSnapshot = {
        snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
        projection: makeTitled("Base"),
      };
      const writeOrder = makeThreadCacheWriteOrder();
      const encodingStarted1 = yield* Deferred.make<void>();
      const releaseEncoding1 = yield* Deferred.make<void>();
      const staleFinished1 = yield* Deferred.make<void>();
      let pausedOnce1 = false;
      const scope1 = yield* Scope.make();
      const harness1 = yield* makeHarness({
        loadCached: Effect.sync(() => Option.some(disk1)),
        invalidateThreadWrites: (env, threadId) =>
          Effect.sync(() => {
            writeOrder.removeThread(env, threadId);
          }),
        updateThread: (env, threadId, update) =>
          Effect.gen(function* () {
            const isLatest = writeOrder.beginSave(env, threadId);
            if (!isLatest()) return Option.none();
            const next = update(Option.some(disk1));
            if (Option.isNone(next)) return Option.none();
            if (!pausedOnce1 && next.value.snapshotSequence === 8) {
              pausedOnce1 = true;
              yield* Deferred.succeed(encodingStarted1, undefined);
              yield* Deferred.await(releaseEncoding1);
              yield* Deferred.succeed(staleFinished1, undefined);
            }
            if (!isLatest()) return Option.none();
            disk1 = next.value;
            return next;
          }),
      }).pipe(Effect.provideService(Scope.Scope, scope1));

      yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
      yield* Queue.offer(harness1.inputs, titleUpdated("Stale", 8));
      yield* awaitThreadState(harness1.observed, (value) => value.sequence === 8);
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(encodingStarted1);

      // Reconnect delivers an authoritative lower-sequence snapshot (cursor reset to 6).
      yield* Queue.offer(harness1.inputs, {
        kind: "snapshot",
        snapshotSequence: 6,
        projection: makeTitled("Restored"),
      });
      yield* awaitThreadState(harness1.observed, (value) => value.sequence === 6);

      // Release the paused stale save, let it observe ticket cancellation, then close the thread.
      yield* Deferred.succeed(releaseEncoding1, undefined);
      yield* Deferred.await(staleFinished1);
      yield* Scope.close(scope1, Exit.void);

      expect(disk1.snapshotSequence).toBe(6);
      expect(disk1.projection.thread.title).toBe("Restored");

      // Case 2: Even if the superseded in-flight write already committed during replacement,
      // the authoritative replacement still supersedes it on disk.
      let disk2: OrchestrationV2ThreadDetailSnapshot = {
        snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
        projection: makeTitled("Base"),
      };
      const commitStarted2 = yield* Deferred.make<void>();
      const releaseCommit2 = yield* Deferred.make<void>();
      const commitDone2 = yield* Deferred.make<void>();
      let pausedOnce2 = false;
      const scope2 = yield* Scope.make();
      const harness2 = yield* makeHarness({
        loadCached: Effect.sync(() => Option.some(disk2)),
        updateThread: (_env, _threadId, update) =>
          Effect.gen(function* () {
            const next = update(Option.some(disk2));
            if (Option.isNone(next)) return Option.none();
            if (!pausedOnce2 && next.value.snapshotSequence === 8) {
              pausedOnce2 = true;
              yield* Deferred.succeed(commitStarted2, undefined);
              yield* Deferred.await(releaseCommit2);
              disk2 = next.value;
              yield* Deferred.succeed(commitDone2, undefined);
              return next;
            }
            disk2 = next.value;
            return next;
          }),
      }).pipe(Effect.provideService(Scope.Scope, scope2));

      yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
      yield* Queue.offer(harness2.inputs, titleUpdated("Stale", 8));
      yield* awaitThreadState(harness2.observed, (value) => value.sequence === 8);
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(commitStarted2);

      yield* Queue.offer(harness2.inputs, {
        kind: "snapshot",
        snapshotSequence: 6,
        projection: makeTitled("Restored"),
      });
      yield* awaitThreadState(harness2.observed, (value) => value.sequence === 6);

      // Simulate the in-flight write committing to disk despite replacement, then close.
      yield* Deferred.succeed(releaseCommit2, undefined);
      yield* Deferred.await(commitDone2);
      expect(disk2.snapshotSequence).toBe(8);
      expect(disk2.projection.thread.title).toBe("Stale");

      yield* Scope.close(scope2, Exit.void);

      expect(disk2.snapshotSequence).toBe(6);
      expect(disk2.projection.thread.title).toBe("Restored");
    }),
  );

  it.effect(
    "prevents a previous mount's in-flight finalizer write from defeating an authoritative cursor reset",
    () =>
      Effect.gen(function* () {
        const makeTitled = (title: string): OrchestrationV2ThreadProjection => ({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title },
        });

        for (const closeSecondBeforeRelease of [false, true] as const) {
          let disk: OrchestrationV2ThreadDetailSnapshot = {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeTitled("Base"),
          };
          const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
            snapshot: undefined,
            owner: undefined,
          };
          const writeStarted = yield* Deferred.make<void>();
          const releaseWrite = yield* Deferred.make<void>();
          let pausedOnce = false;
          const makeUpdateThread =
            (): NonNullable<Persistence.EnvironmentCacheStore["Service"]["updateThread"]> =>
            (_env, _threadId, update) =>
              Effect.gen(function* () {
                const next = update(Option.some(disk));
                if (Option.isNone(next)) return Option.none();
                if (!pausedOnce && next.value.snapshotSequence === 8) {
                  pausedOnce = true;
                  yield* Deferred.succeed(writeStarted, undefined);
                  yield* Deferred.await(releaseWrite);
                }
                disk = next.value;
                return next;
              });

          const scope1 = yield* Scope.make();
          const harness1 = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            resumeCache,
            updateThread: makeUpdateThread(),
          }).pipe(Effect.provideService(Scope.Scope, scope1));

          yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
          yield* Queue.offer(harness1.inputs, titleUpdated("Stale", 8));
          yield* awaitThreadState(harness1.observed, (value) => value.sequence === 8);

          // Pause Mount 1's finalizer write at seq 8, then remount Mount 2.
          const closing1 = yield* Scope.close(scope1, Exit.void).pipe(Effect.forkChild);
          yield* Deferred.await(writeStarted);

          const scope2 = yield* Scope.make();
          const harness2 = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            resumeCache,
            updateThread: makeUpdateThread(),
          }).pipe(Effect.provideService(Scope.Scope, scope2));

          yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
          yield* Queue.offer(harness2.inputs, {
            kind: "snapshot",
            snapshotSequence: 6,
            projection: makeTitled("Restored"),
          });
          yield* awaitThreadState(harness2.observed, (value) => value.sequence === 6);

          if (closeSecondBeforeRelease) {
            const closing2 = yield* Scope.close(scope2, Exit.void).pipe(Effect.forkChild);
            yield* Deferred.succeed(releaseWrite, undefined);
            yield* Fiber.join(closing1);
            yield* Fiber.join(closing2);
          } else {
            yield* Deferred.succeed(releaseWrite, undefined);
            yield* Fiber.join(closing1);
            expect(disk.snapshotSequence).toBe(8);
            expect(disk.projection.thread.title).toBe("Stale");
            yield* Scope.close(scope2, Exit.void);
          }

          expect(disk.snapshotSequence).toBe(6);
          expect(disk.projection.thread.title).toBe("Restored");
        }
      }),
  );

  it.effect(
    "keeps timeline rows and pagination metadata paired during same-sequence authoritative merges",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-06-20T00:05:00.000Z");
        const t3 = DateTime.makeUnsafe("2026-06-20T00:10:00.000Z");
        const olderCmd = makeStopCommand(TurnItemId.make("older-cmd"), 1, "completed", t1);
        const recentCmdOld = makeStopCommand(TurnItemId.make("recent-cmd"), 2, "running", t1);
        const recentCmdNew = {
          ...recentCmdOld,
          status: "completed" as const,
          completedAt: t3,
          updatedAt: t3,
        };
        const boundedBaseline: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: {
            ...makeStopCommandProjection([recentCmdOld]),
            updatedAt: t1,
          },
          historyCursor: "older-7",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 2,
        };
        const completeDisk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: {
            ...makeStopCommandProjection([olderCmd, recentCmdOld]),
            updatedAt: t2,
          },
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        };
        const boundedReplacement: OrchestrationV2ThreadProjection = {
          ...makeStopCommandProjection([recentCmdNew]),
          updatedAt: t3,
        };

        let disk: OrchestrationV2ThreadDetailSnapshot = boundedBaseline;
        const scope1 = yield* Scope.make();
        const harness1 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          completionMarker: true,
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope1));

        // Another tab saves a complete disk snapshot at the same sequence.
        disk = completeDisk;

        // This tab receives a newer bounded authoritative replacement at the same sequence.
        yield* Queue.offer(harness1.inputs, {
          kind: "snapshot",
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: boundedReplacement,
          historyCursor: "older-7",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 2,
        });
        yield* Queue.offer(harness1.inputs, synchronized());
        yield* awaitThreadState(
          harness1.observed,
          (value) =>
            value.status === "live" &&
            Option.exists(value.data, (data) => data.turnItems[0]?.status === "completed"),
        );
        yield* Scope.close(scope1, Exit.void);

        expect(disk.projection.visibleTurnItems).toHaveLength(1);
        expect(disk.historyCursor).toBe("older-7");
        expect(disk.hasMoreHistory).toBe(true);

        // Reopen from disk and verify loadEarlier() actually loads the older row instead of returning noop.
        const olderRow = makeStopCommandProjection([olderCmd]).visibleTurnItems[0]!;
        const scope2 = yield* Scope.make();
        const harness2 = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          historyHttpClient: HttpClient.make((request, url) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                  items: url.searchParams.get("cursor") === "older-7" ? [olderRow] : [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
          ),
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
        expect(yield* harness2.loadEarlier()).toEqual({ _tag: "loaded" });
        const afterLoad = yield* SubscriptionRef.get(harness2.threadState);
        expect(
          Option.getOrThrow(afterLoad.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([olderCmd.id, recentCmdNew.id]);
        yield* Scope.close(scope2, Exit.void);
      }),
  );

  it.effect(
    "supersedes an interrupted autosave that still commits after put across single and overlapping mounts",
    () =>
      Effect.gen(function* () {
        const makeTitled = (title: string): OrchestrationV2ThreadProjection => ({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title },
        });

        for (const overlapping of [false, true] as const) {
          let disk: OrchestrationV2ThreadDetailSnapshot = {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeTitled("Base"),
          };
          const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
            snapshot: undefined,
            owner: undefined,
          };
          const putIssued = yield* Deferred.make<void>();
          let releaseComplete: (() => void) | undefined;
          let pendingCommit: Promise<void> | undefined;
          let pausedOnce = false;
          const makeUpdateThread =
            (): NonNullable<Persistence.EnvironmentCacheStore["Service"]["updateThread"]> =>
            (_env, _threadId, update) =>
              Effect.gen(function* () {
                if (pendingCommit !== undefined) {
                  yield* Effect.promise(() => pendingCommit!);
                }
                const next = update(Option.some(disk));
                if (Option.isNone(next)) return Option.none();
                if (!pausedOnce && next.value.snapshotSequence === 8) {
                  pausedOnce = true;
                  const committedValue = next.value;
                  let resolveCommit!: () => void;
                  pendingCommit = new Promise<void>((res) => {
                    resolveCommit = res;
                  });
                  releaseComplete = () => {
                    disk = committedValue;
                    pendingCommit = undefined;
                    resolveCommit();
                  };
                  yield* Deferred.succeed(putIssued, undefined);
                  yield* Effect.promise(() => pendingCommit!);
                  return next;
                }
                disk = next.value;
                return next;
              });

          const scope1 = yield* Scope.make();
          const harness1 = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            resumeCache,
            updateThread: makeUpdateThread(),
          }).pipe(Effect.provideService(Scope.Scope, scope1));

          yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
          yield* Queue.offer(harness1.inputs, titleUpdated("Stale", 8));
          yield* awaitThreadState(harness1.observed, (value) => value.sequence === 8);
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(putIssued);

          if (overlapping) {
            const scope2 = yield* Scope.make();
            const harness2 = yield* makeHarness({
              loadCached: Effect.sync(() => Option.some(disk)),
              resumeCache,
              updateThread: makeUpdateThread(),
            }).pipe(Effect.provideService(Scope.Scope, scope2));

            yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
            yield* Queue.offer(harness2.inputs, {
              kind: "snapshot",
              snapshotSequence: 6,
              projection: makeTitled("Restored"),
            });
            yield* awaitThreadState(harness2.observed, (value) => value.sequence === 6);

            // Closing Mount 1 interrupts its autosave after put, before complete.
            yield* Scope.close(scope1, Exit.void);
            const closing2 = yield* Scope.close(scope2, Exit.void).pipe(Effect.forkChild);
            releaseComplete?.();
            yield* Fiber.join(closing2);
          } else {
            yield* Queue.offer(harness1.inputs, {
              kind: "snapshot",
              snapshotSequence: 6,
              projection: makeTitled("Restored"),
            });
            yield* awaitThreadState(harness1.observed, (value) => value.sequence === 6);

            const closing1 = yield* Scope.close(scope1, Exit.void).pipe(Effect.forkChild);
            releaseComplete?.();
            yield* Fiber.join(closing1);
          }

          expect(disk.snapshotSequence).toBe(6);
          expect(disk.projection.thread.title).toBe("Restored");
        }
      }),
  );

  it.effect(
    "persists an authoritative running replacement baseline even after expanding history",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const makeTitled = (title: string): OrchestrationV2ThreadProjection => ({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title },
        });
        const runningRestored: OrchestrationV2ThreadProjection = {
          ...makeTitled("Restored running"),
          runs: [
            {
              id: RunId.make("run-expanded-reset"),
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
              modelSelection: BASE_PROJECTION.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("msg-expanded-reset"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running",
              requestedAt: at,
              startedAt: at,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
        };

        for (const closeSecondBeforeRelease of [false, true] as const) {
          let disk: OrchestrationV2ThreadDetailSnapshot = {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeTitled("Base"),
          };
          const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
            snapshot: undefined,
            owner: undefined,
          };
          const writeStarted = yield* Deferred.make<void>();
          const releaseWrite = yield* Deferred.make<void>();
          let pausedOnce = false;
          const makeUpdateThread =
            (): NonNullable<Persistence.EnvironmentCacheStore["Service"]["updateThread"]> =>
            (_env, _threadId, update) =>
              Effect.gen(function* () {
                const next = update(Option.some(disk));
                if (Option.isNone(next)) return Option.none();
                if (!pausedOnce && next.value.snapshotSequence === 8) {
                  pausedOnce = true;
                  yield* Deferred.succeed(writeStarted, undefined);
                  yield* Deferred.await(releaseWrite);
                }
                disk = next.value;
                return next;
              });

          const scope1 = yield* Scope.make();
          const harness1 = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            resumeCache,
            updateThread: makeUpdateThread(),
          }).pipe(Effect.provideService(Scope.Scope, scope1));

          yield* awaitThreadState(harness1.observed, (value) => value.status === "live");
          yield* Queue.offer(harness1.inputs, titleUpdated("Stale", 8));
          yield* awaitThreadState(harness1.observed, (value) => value.sequence === 8);

          const closing1 = yield* Scope.close(scope1, Exit.void).pipe(Effect.forkChild);
          yield* Deferred.await(writeStarted);

          const scope2 = yield* Scope.make();
          const harness2 = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            resumeCache,
            historyHttpClient: emptyHistoryClient(6),
            updateThread: makeUpdateThread(),
          }).pipe(Effect.provideService(Scope.Scope, scope2));

          yield* awaitThreadState(harness2.observed, (value) => value.status === "live");
          yield* Queue.offer(harness2.inputs, {
            kind: "snapshot",
            snapshotSequence: 6,
            projection: runningRestored,
            historyCursor: "older-6",
            hasMoreHistory: true,
          });
          yield* awaitThreadState(harness2.observed, (value) => value.sequence === 6);

          // Expanding history must not discard the bounded authoritative replacement baseline.
          expect(yield* harness2.loadEarlier()).toEqual({ _tag: "loaded" });

          if (closeSecondBeforeRelease) {
            const closing2 = yield* Scope.close(scope2, Exit.void).pipe(Effect.forkChild);
            yield* Deferred.succeed(releaseWrite, undefined);
            yield* Fiber.join(closing1);
            yield* Fiber.join(closing2);
          } else {
            yield* Deferred.succeed(releaseWrite, undefined);
            yield* Fiber.join(closing1);
            yield* Scope.close(scope2, Exit.void);
          }

          expect(disk.snapshotSequence).toBe(6);
          expect(disk.projection.thread.title).toBe("Restored running");
          expect(disk.historyCursor).toBe("older-6");
          expect(disk.hasMoreHistory).toBe(true);
        }
      }),
  );

  it.effect(
    "does not let a skipped autosave authorize a later delayed replacement to overwrite another tab's newer snapshot",
    () =>
      Effect.gen(function* () {
        const makeTitled = (title: string): OrchestrationV2ThreadProjection => ({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title },
        });
        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeTitled("Base"),
        };
        const skippedOnce = yield* Deferred.make<void>();
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          updateThread: (_env, _threadId, update) =>
            Effect.gen(function* () {
              const next = update(Option.some(disk));
              if (Option.isNone(next)) {
                yield* Deferred.succeed(skippedOnce, undefined);
                return Option.none();
              }
              disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");
        yield* Queue.offer(harness.inputs, titleUpdated("Tab A at 8", 8));
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 8);

        // Another tab advances disk to sequence 10 before Tab A's seq 8 autosave runs.
        disk = {
          snapshotSequence: 10,
          projection: makeTitled("Tab B at 10"),
        };

        // Tab A's seq 8 autosave runs and correctly skips Tab B's seq 10.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(skippedOnce);

        // A delayed authoritative replacement at sequence 9 arrives in Tab A and Tab A closes.
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 9,
          projection: makeTitled("Delayed 9"),
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 9);
        yield* Scope.close(scope, Exit.void);

        expect(disk.snapshotSequence).toBe(10);
        expect(disk.projection.thread.title).toBe("Tab B at 10");
      }),
  );

  it.effect(
    "does not let a Stop repair patching another tab's newer cursor authorize a later cursor rollback",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("stop-repair-foreign-cursor-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", t1);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", t1);
        const makeTitled = (
          title: string,
          item: OrchestrationV2TurnItem,
        ): OrchestrationV2ThreadProjection => ({
          ...makeStopCommandProjection([item]),
          thread: { ...BASE_PROJECTION.thread, title },
        });

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeTitled("Base 7", runningCmd),
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          getTurnItem: () => Effect.succeed({ item: completedCmd }),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        // Tab B advances disk to sequence 10 with the command still running.
        disk = {
          snapshotSequence: 10,
          projection: makeTitled("Tab B at 10", runningCmd),
        };

        // Tab A reconciles Stop at sequence 7 and merges the completion into Tab B's sequence 10.
        yield* harness.reconcilePendingWork;
        yield* TestClock.adjust("1 second");
        expect(disk.snapshotSequence).toBe(10);
        expect(disk.projection.thread.title).toBe("Tab B at 10");
        expect(disk.projection.turnItems[0]?.status).toBe("completed");

        // Tab A receives a delayed authoritative replacement at sequence 9 and closes.
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 9,
          projection: makeTitled("Delayed 9", runningCmd),
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 9);
        yield* Scope.close(scope, Exit.void);

        expect(disk.snapshotSequence).toBe(10);
        expect(disk.projection.thread.title).toBe("Tab B at 10");
        expect(disk.projection.turnItems[0]?.status).toBe("completed");
      }),
  );

  it.effect(
    "preserves a completed Stop repair when a buffered pre-Stop replacement snapshot synchronizes afterward",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("buffered-replacement-stop-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", t1);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", t1);

        for (const flushBeforeSync of [false, true] as const) {
          let disk: OrchestrationV2ThreadDetailSnapshot = {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeStopCommandProjection([runningCmd]),
          };
          const scope = yield* Scope.make();
          const harness = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            getTurnItem: () => Effect.succeed({ item: completedCmd }),
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope));

          // Buffer a pre-Stop replacement snapshot before its synchronized marker arrives.
          yield* Queue.offer(harness.inputs, {
            kind: "snapshot",
            snapshotSequence: 8,
            projection: {
              ...makeStopCommandProjection([runningCmd]),
              thread: { ...BASE_PROJECTION.thread, title: "Buffered 8" },
            },
          });

          // Stop reply arrives while the replacement snapshot is still buffered.
          yield* harness.reconcilePendingWork;
          if (flushBeforeSync) {
            yield* TestClock.adjust("1 second");
            expect(disk.projection.turnItems[0]?.status).toBe("completed");
          }

          // The synchronization marker now flushes the buffered replacement snapshot.
          yield* Queue.offer(harness.inputs, synchronized());
          yield* awaitThreadState(
            harness.observed,
            (value) => value.status === "live" && value.sequence === 8,
          );

          const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
          expect(live.thread.title).toBe("Buffered 8");
          expect(live.turnItems[0]?.status).toBe("completed");
          expect(live.visibleTurnItems[0]?.item.status).toBe("completed");

          yield* Scope.close(scope, Exit.void);

          expect(disk.snapshotSequence).toBe(8);
          expect(disk.projection.thread.title).toBe("Buffered 8");
          expect(disk.projection.turnItems[0]?.status).toBe("completed");
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        }
      }),
  );

  it.effect(
    "requires an exact invalidated snapshot match before an older incarnation can overwrite disk",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");
        const makeIncarnation = (
          title: string,
          createdAt: DateTime.Utc,
        ): OrchestrationV2ThreadProjection => ({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title, createdAt, updatedAt: createdAt },
          updatedAt: createdAt,
        });

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeIncarnation("Incarnation 2 at 7", t2),
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        // Tab B advances Incarnation 2 on disk to sequence 10.
        disk = {
          snapshotSequence: 10,
          projection: makeIncarnation("Incarnation 2 at 10", t2),
        };

        // Tab A receives a delayed snapshot from older Incarnation 1 (createdAt t1 < t2) at seq 9.
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 9,
          projection: makeIncarnation("Delayed Incarnation 1 at 9", t1),
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 9);
        yield* Scope.close(scope, Exit.void);

        expect(disk.snapshotSequence).toBe(10);
        expect(disk.projection.thread.title).toBe("Incarnation 2 at 10");
        expect(DateTime.Equivalence(disk.projection.thread.createdAt, t2)).toBe(true);
      }),
  );

  it.effect(
    "settles Stop reconciliation even when a backward server clock correction makes completedAt/updatedAt earlier than startedAt",
    () =>
      Effect.gen(function* () {
        const startedAt = DateTime.makeUnsafe("2026-06-20T12:05:00.000Z");
        const clockAdjustedAt = DateTime.makeUnsafe("2026-06-20T12:00:00.000Z");
        const cmdId = TurnItemId.make("clock-skew-stop-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", startedAt);
        const completedAfterClockStep: Extract<
          OrchestrationV2TurnItem,
          { type: "command_execution" }
        > = {
          ...runningCmd,
          status: "completed",
          completedAt: clockAdjustedAt,
          updatedAt: clockAdjustedAt,
          exitCode: 0,
        };

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([runningCmd]),
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          getTurnItem: () => Effect.succeed({ item: completedAfterClockStep }),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        // Repeated Stop attempts against the same execution must settle cleanly despite backward clock jump.
        yield* harness.reconcilePendingWork;
        yield* harness.reconcilePendingWork;
        yield* Scope.close(scope, Exit.void);

        expect(disk.projection.turnItems[0]?.status).toBe("completed");
        expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        expect(pendingBackgroundTurnItems(disk.projection)).toHaveLength(0);
      }),
  );

  it.effect(
    "does not leak foreign disk cursor ownership when an active run repairs another tab's newer snapshot",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("active-run-foreign-repair-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", at);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", at);
        const activeRun: OrchestrationV2ThreadProjection["runs"][number] = {
          id: RunId.make("run-active-foreign-repair"),
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
          modelSelection: BASE_PROJECTION.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-active-foreign-repair"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: at,
          startedAt: at,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([runningCmd]),
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          getTurnItem: () => Effect.succeed({ item: completedCmd }),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        // Tab A receives an authoritative active-run snapshot at sequence 8 (pending authoritative replacement).
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 8,
          projection: {
            ...makeStopCommandProjection([runningCmd]),
            thread: { ...BASE_PROJECTION.thread, title: "Active Run 8" },
            runs: [activeRun],
          },
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 8);

        // Meanwhile, Tab B writes sequence 10 (running) to shared disk.
        disk = {
          snapshotSequence: 10,
          projection: {
            ...makeStopCommandProjection([runningCmd]),
            thread: { ...BASE_PROJECTION.thread, title: "Tab B at 10" },
          },
        };

        // Tab A clicks Stop while the active run keeps shouldPersistThread false, repairing Tab B's sequence 10.
        yield* harness.reconcilePendingWork;
        yield* TestClock.adjust("1 second");
        expect(disk.snapshotSequence).toBe(10);
        expect(disk.projection.turnItems[0]?.status).toBe("completed");

        // A delayed replacement at sequence 9 arrives on Tab A and Tab A closes; Tab B's sequence 10 must survive.
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 9,
          projection: {
            ...makeStopCommandProjection([runningCmd]),
            thread: { ...BASE_PROJECTION.thread, title: "Delayed 9" },
          },
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 9);
        yield* Scope.close(scope, Exit.void);

        expect(disk.snapshotSequence).toBe(10);
        expect(disk.projection.thread.title).toBe("Tab B at 10");
        expect(disk.projection.turnItems[0]?.status).toBe("completed");
      }),
  );

  it.effect(
    "preserves disk ownership across a same-sequence Stop repair so a later authoritative reset rolls back disk",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("same-seq-repair-reset-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", at);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", at);

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([runningCmd]),
          historyCursor: "cursor-7",
          hasMoreHistory: true,
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
          getTurnItem: () => Effect.succeed({ item: completedCmd }),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        // Expand history and run a same-sequence Stop repair on the client's own sequence 7 disk snapshot.
        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        yield* harness.reconcilePendingWork;
        yield* TestClock.adjust("1 second");
        expect(disk.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
        expect(disk.projection.turnItems[0]?.status).toBe("completed");

        // Server now sends an authoritative cursor reset to sequence 6 with running work.
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 6,
          projection: {
            ...makeStopCommandProjection([runningCmd]),
            thread: { ...BASE_PROJECTION.thread, title: "Reset to 6" },
          },
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 6);
        yield* Scope.close(scope, Exit.void);

        expect(disk.snapshotSequence).toBe(6);
        expect(disk.projection.thread.title).toBe("Reset to 6");
        expect(disk.projection.turnItems[0]?.status).toBe("running");
      }),
  );

  it.effect(
    "drops an in-flight Stop reply when an authoritative rollback arrives before getTurnItem finishes",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("inflight-stop-rollback-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", at);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", at);
        const lookupStarted = yield* Deferred.make<void>();
        const releaseLookup = yield* Deferred.make<void>();

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([runningCmd]),
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          getTurnItem: () =>
            Deferred.succeed(lookupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseLookup)),
              Effect.as({ item: completedCmd }),
            ),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        // Start Stop lookup at sequence 7 and pause before it returns.
        const stopFiber = yield* harness.reconcilePendingWork.pipe(Effect.forkChild);
        yield* Deferred.await(lookupStarted);

        // An authoritative rollback snapshot to sequence 6 arrives while Stop is in flight.
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 6,
          projection: {
            ...makeStopCommandProjection([runningCmd]),
            thread: { ...BASE_PROJECTION.thread, title: "Rolled back to 6" },
          },
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 6);

        // Release the delayed pre-rollback Stop completion; both live state and disk must stay running at 6.
        yield* Deferred.succeed(releaseLookup, undefined);
        yield* Fiber.join(stopFiber);
        yield* TestClock.adjust("1 second");

        const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
        expect(live.thread.title).toBe("Rolled back to 6");
        expect(live.turnItems[0]?.status).toBe("running");

        yield* Scope.close(scope, Exit.void);

        expect(disk.snapshotSequence).toBe(6);
        expect(disk.projection.thread.title).toBe("Rolled back to 6");
        expect(disk.projection.turnItems[0]?.status).toBe("running");
      }),
  );

  it.effect(
    "preserves Stop settlements in live state when a buffered replay event flushes after Stop completes",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const replayAt = DateTime.makeUnsafe("2026-06-20T00:00:05.000Z");
        const cmdId = TurnItemId.make("buffered-replay-stop-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", at);
        const replayedRunningCmd: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> =
          {
            ...runningCmd,
            updatedAt: replayAt,
          };
        const completedCmd = makeStopCommand(cmdId, 1, "completed", at);

        for (const flushBeforeSync of [false, true] as const) {
          let disk: OrchestrationV2ThreadDetailSnapshot = {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeStopCommandProjection([runningCmd]),
          };
          const scope = yield* Scope.make();
          const harness = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            getTurnItem: () => Effect.succeed({ item: completedCmd }),
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope));

          // Buffer a replay-only running turn-item.updated event before the synchronization marker.
          yield* Queue.offer(harness.inputs, {
            kind: "event",
            sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
            event: {
              id: EventId.make(`buffered-running-replay-event-${String(flushBeforeSync)}`),
              type: "turn-item.updated",
              threadId: THREAD_ID,
              occurredAt: replayAt,
              payload: replayedRunningCmd,
            },
          });
          yield* awaitThreadState(harness.observed, (value) => value.status === "synchronizing");

          // Stop completes and settles live state (and optionally disk) before synchronized flushes catchUp.
          yield* harness.reconcilePendingWork;
          if (flushBeforeSync) {
            yield* TestClock.adjust("1 second");
            expect(disk.projection.turnItems[0]?.status).toBe("completed");
          }

          // Flush the buffered replay with synchronized; both live state and disk must remain completed.
          yield* Queue.offer(harness.inputs, synchronized());
          yield* awaitThreadState(
            harness.observed,
            (value) => value.status === "live" && value.sequence === CACHED_SNAPSHOT_SEQUENCE + 1,
          );

          const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
          expect(live.turnItems[0]?.status).toBe("completed");
          expect(live.visibleTurnItems[0]?.item.status).toBe("completed");

          yield* Scope.close(scope, Exit.void);

          expect(disk.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
          expect(disk.projection.turnItems[0]?.status).toBe("completed");
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        }
      }),
  );

  it.effect(
    "does not let a delayed foreign Stop repair reverse another tab's authoritative rollback or cache deletion",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("foreign-repair-rollback-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", at);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", at);

        for (const tabBOutcome of ["rollback", "deleted"] as const) {
          let disk: Option.Option<OrchestrationV2ThreadDetailSnapshot> = Option.some({
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeStopCommandProjection([runningCmd]),
            historyCursor: "cursor-7",
            hasMoreHistory: true,
          });
          const scopeA = yield* Scope.make();
          const harnessA = yield* makeHarness({
            loadCached: Effect.sync(() => disk),
            historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
            getTurnItem: () => Effect.succeed({ item: completedCmd }),
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(disk);
                if (Option.isSome(next)) disk = next;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scopeA));

          yield* awaitThreadState(harnessA.observed, (value) => value.status === "live");
          expect(yield* harnessA.loadEarlier()).toEqual({ _tag: "loaded" });

          // Tab B advances shared disk to sequence 10 (running).
          disk = Option.some({
            snapshotSequence: 10,
            projection: {
              ...makeStopCommandProjection([runningCmd]),
              thread: { ...BASE_PROJECTION.thread, title: "Tab B at 10" },
            },
          });

          // Tab A clicks Stop while expanded, queuing a foreign repair against Tab B's sequence 10 (not flushed yet).
          yield* harnessA.reconcilePendingWork;

          // Before Tab A flushes, Tab B authoritatively resets disk to sequence 6 (running) or clears disk.
          disk =
            tabBOutcome === "rollback"
              ? Option.some({
                  snapshotSequence: 6,
                  projection: {
                    ...makeStopCommandProjection([runningCmd]),
                    thread: { ...BASE_PROJECTION.thread, title: "Tab B reset 6" },
                  },
                })
              : Option.none();

          // Closing Tab A flushes its delayed foreign repair; it must skip Tab B's rollback / deletion.
          yield* Scope.close(scopeA, Exit.void);

          if (tabBOutcome === "rollback") {
            const final = Option.getOrThrow(disk);
            expect(final.snapshotSequence).toBe(6);
            expect(final.projection.thread.title).toBe("Tab B reset 6");
            expect(final.projection.turnItems[0]?.status).toBe("running");
          } else {
            expect(Option.isNone(disk)).toBe(true);
          }
        }
      }),
  );

  it.effect(
    "preserves a newer execution's Stop settlement when buffered replay flushes an older execution's terminal event before the newer execution's running event",
    () =>
      Effect.gen(function* () {
        const t1 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-06-20T00:01:00.000Z");
        const cmdId = TurnItemId.make("reopened-buffered-replay-cmd");
        const run1Id = RunId.make("run-exec-1");
        const run2Id = RunId.make("run-exec-2");
        const olderCompleted: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "completed", t1),
          runId: run1Id,
          providerTurnId: null,
        };
        const newerRunning: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "running", t2),
          runId: run2Id,
          providerTurnId: null,
        };
        const newerCompleted: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "completed", t2),
          runId: run2Id,
          providerTurnId: null,
        };

        for (const flushBeforeSync of [false, true] as const) {
          let disk: OrchestrationV2ThreadDetailSnapshot = {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeStopCommandProjection([newerRunning]),
          };
          const scope = yield* Scope.make();
          const harness = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            getTurnItem: () => Effect.succeed({ item: newerCompleted }),
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope));

          // Buffer an older execution's terminal event followed by the newer execution's running event.
          yield* Queue.offer(harness.inputs, {
            kind: "event",
            sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
            event: {
              id: EventId.make(`older-exec-completed-${String(flushBeforeSync)}`),
              type: "turn-item.updated",
              threadId: THREAD_ID,
              occurredAt: t1,
              payload: olderCompleted,
            },
          });
          yield* Queue.offer(harness.inputs, {
            kind: "event",
            sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
            event: {
              id: EventId.make(`newer-exec-running-${String(flushBeforeSync)}`),
              type: "turn-item.updated",
              threadId: THREAD_ID,
              occurredAt: t2,
              payload: newerRunning,
            },
          });
          yield* awaitThreadState(harness.observed, (value) => value.status === "synchronizing");

          // Stop settles the newer execution before synchronized flushes the buffered replay.
          yield* harness.reconcilePendingWork;
          if (flushBeforeSync) {
            yield* TestClock.adjust("1 second");
            expect(disk.projection.turnItems[0]?.status).toBe("completed");
          }

          yield* Queue.offer(harness.inputs, synchronized());
          yield* awaitThreadState(
            harness.observed,
            (value) => value.status === "live" && value.sequence === CACHED_SNAPSHOT_SEQUENCE + 2,
          );

          const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
          expect(live.turnItems[0]?.runId).toBe(run2Id);
          expect(live.turnItems[0]?.status).toBe("completed");
          expect(live.visibleTurnItems[0]?.item.runId).toBe(run2Id);
          expect(live.visibleTurnItems[0]?.item.status).toBe("completed");

          yield* Scope.close(scope, Exit.void);

          expect(disk.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 2);
          expect(disk.projection.turnItems[0]?.runId).toBe(run2Id);
          expect(disk.projection.turnItems[0]?.status).toBe("completed");
          expect(disk.projection.visibleTurnItems[0]?.item.runId).toBe(run2Id);
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        }
      }),
  );

  it.effect(
    "preserves the foreign repair constraint in the unexpanded active-run finalizer after another tab rolls back or deletes disk",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("active-unexpanded-foreign-repair-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", at);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", at);
        const activeRun: OrchestrationV2ThreadProjection["runs"][number] = {
          id: RunId.make("run-active-unexpanded-foreign"),
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
          modelSelection: BASE_PROJECTION.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-active-unexpanded-foreign"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: at,
          startedAt: at,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };

        for (const flushRepairFirst of [false, true] as const) {
          for (const tabBOutcome of ["rollback", "deleted"] as const) {
            let disk: Option.Option<OrchestrationV2ThreadDetailSnapshot> = Option.some({
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: {
                ...makeStopCommandProjection([runningCmd]),
                runs: [activeRun],
              },
            });
            const scopeA = yield* Scope.make();
            const harnessA = yield* makeHarness({
              loadCached: Effect.sync(() => disk),
              getTurnItem: () => Effect.succeed({ item: completedCmd }),
              updateThread: (_env, _threadId, update) =>
                Effect.sync(() => {
                  const next = update(disk);
                  if (Option.isSome(next)) disk = next;
                  return next;
                }),
            }).pipe(Effect.provideService(Scope.Scope, scopeA));

            yield* awaitThreadState(harnessA.observed, (value) => value.status === "live");

            // Tab B advances shared disk to sequence 10 (running).
            disk = Option.some({
              snapshotSequence: 10,
              projection: {
                ...makeStopCommandProjection([runningCmd]),
                thread: { ...BASE_PROJECTION.thread, title: "Tab B at 10" },
              },
            });

            // Tab A (unexpanded active run at seq 7) triggers Stop, creating a foreign repair against seq 10.
            yield* harnessA.reconcilePendingWork;
            if (flushRepairFirst) {
              yield* TestClock.adjust("1 second");
              expect(Option.getOrThrow(disk).projection.turnItems[0]?.status).toBe("completed");
            }

            // Tab B rolls back disk to sequence 6 (running) or deletes the cache entry.
            disk =
              tabBOutcome === "rollback"
                ? Option.some({
                    snapshotSequence: 6,
                    projection: {
                      ...makeStopCommandProjection([runningCmd]),
                      thread: { ...BASE_PROJECTION.thread, title: "Tab B reset 6" },
                    },
                  })
                : Option.none();

            // Closing Tab A must not write its stale sequence 7 over Tab B's rollback or deletion.
            yield* Scope.close(scopeA, Exit.void);

            if (tabBOutcome === "rollback") {
              const final = Option.getOrThrow(disk);
              expect(final.snapshotSequence).toBe(6);
              expect(final.projection.thread.title).toBe("Tab B reset 6");
              expect(final.projection.turnItems[0]?.status).toBe("running");
            } else {
              expect(Option.isNone(disk)).toBe(true);
            }
          }
        }
      }),
  );

  it.effect(
    "preserves a genuine live reopening with a new runId even when a backward clock correction makes startedAt earlier",
    () =>
      Effect.gen(function* () {
        const oldStartedAt = DateTime.makeUnsafe("2026-06-20T12:05:00.000Z");
        const clockCorrectedStartedAt = DateTime.makeUnsafe("2026-06-20T12:00:00.000Z");
        const cmdId = TurnItemId.make("clock-corrected-live-reopen-cmd");
        const oldRunId = RunId.make("run-old-before-clock-step");
        const newRunId = RunId.make("run-new-after-clock-step");
        const oldRunning: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "running", oldStartedAt),
          runId: oldRunId,
          providerTurnId: null,
        };
        const oldCompleted: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "completed", oldStartedAt),
          runId: oldRunId,
          providerTurnId: null,
        };
        const newRunningAfterClockStep: Extract<
          OrchestrationV2TurnItem,
          { type: "command_execution" }
        > = {
          ...makeStopCommand(cmdId, 1, "running", clockCorrectedStartedAt),
          runId: newRunId,
          providerTurnId: null,
        };

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([oldRunning]),
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          getTurnItem: () => Effect.succeed({ item: oldCompleted }),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        // Stop settles the first execution to completed.
        yield* harness.reconcilePendingWork;
        yield* TestClock.adjust("1 second");
        expect(disk.projection.turnItems[0]?.status).toBe("completed");

        // A genuinely new execution (different runId) reopens with an earlier startedAt after a backward clock correction.
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
          event: {
            id: EventId.make("live-reopen-after-clock-step"),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt: clockCorrectedStartedAt,
            payload: newRunningAfterClockStep,
          },
        });
        yield* awaitThreadState(
          harness.observed,
          (value) => value.sequence === CACHED_SNAPSHOT_SEQUENCE + 1,
        );

        const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
        expect(live.turnItems[0]?.runId).toBe(newRunId);
        expect(live.turnItems[0]?.status).toBe("running");
        expect(live.visibleTurnItems[0]?.item.runId).toBe(newRunId);
        expect(live.visibleTurnItems[0]?.item.status).toBe("running");

        yield* Scope.close(scope, Exit.void);

        expect(disk.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
        expect(disk.projection.turnItems[0]?.runId).toBe(newRunId);
        expect(disk.projection.turnItems[0]?.status).toBe("running");
        expect(disk.projection.visibleTurnItems[0]?.item.runId).toBe(newRunId);
        expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("running");
      }),
  );

  it.effect(
    "recalculates the foreign repair floor inside updateThread retries so an in-flight autosave cannot reverse Tab B's rollback or deletion",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("inflight-autosave-foreign-floor-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", at);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", at);

        for (const tabBOutcome of ["rollback", "deleted"] as const) {
          let disk: Option.Option<OrchestrationV2ThreadDetailSnapshot> = Option.some({
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeStopCommandProjection([runningCmd]),
            historyCursor: "cursor-7",
            hasMoreHistory: true,
          });
          const firstSavePaused = yield* Deferred.make<void>();
          const releaseFirstSave = yield* Deferred.make<void>();
          let pausedOnce = false;

          const scopeA = yield* Scope.make();
          const harnessA = yield* makeHarness({
            loadCached: Effect.sync(() => disk),
            historyHttpClient: emptyHistoryClient(CACHED_SNAPSHOT_SEQUENCE),
            getTurnItem: () => Effect.succeed({ item: completedCmd }),
            updateThread: (_env, _threadId, update) =>
              Effect.gen(function* () {
                const firstAttempt = update(disk);
                if (!pausedOnce && Option.isSome(firstAttempt)) {
                  pausedOnce = true;
                  // Simulate CAS mismatch / retry pausing after the first attempt before committing.
                  yield* Deferred.succeed(firstSavePaused, undefined);
                  yield* Deferred.await(releaseFirstSave);
                  const retryAttempt = update(disk);
                  if (Option.isSome(retryAttempt)) disk = retryAttempt;
                  return retryAttempt;
                }
                if (Option.isSome(firstAttempt)) disk = firstAttempt;
                return firstAttempt;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scopeA));

          yield* awaitThreadState(harnessA.observed, (value) => value.status === "live");

          // Trigger an autosave at sequence 7 that pauses before its CAS retry.
          yield* Queue.offer(harnessA.inputs, {
            kind: "snapshot",
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: {
              ...makeStopCommandProjection([runningCmd]),
              thread: { ...BASE_PROJECTION.thread, title: "Autosave 7" },
            },
            historyCursor: "cursor-7",
            hasMoreHistory: true,
          });
          yield* awaitThreadState(
            harnessA.observed,
            (value) => Option.isSome(value.data) && value.data.value.thread.title === "Autosave 7",
          );
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(firstSavePaused);

          // While autosave at 7 is paused, Tab A expands history and Tab B advances shared disk to 10.
          expect(yield* harnessA.loadEarlier()).toEqual({ _tag: "loaded" });
          disk = Option.some({
            snapshotSequence: 10,
            projection: {
              ...makeStopCommandProjection([runningCmd]),
              thread: { ...BASE_PROJECTION.thread, title: "Tab B at 10" },
            },
          });

          // Tab A clicks Stop, advancing foreignRepairFloor to sequence 10.
          yield* harnessA.reconcilePendingWork;

          // Tab B now rolls back to sequence 6 or deletes disk before the paused autosave retries.
          disk =
            tabBOutcome === "rollback"
              ? Option.some({
                  snapshotSequence: 6,
                  projection: {
                    ...makeStopCommandProjection([runningCmd]),
                    thread: { ...BASE_PROJECTION.thread, title: "Tab B reset 6" },
                  },
                })
              : Option.none();

          yield* Deferred.succeed(releaseFirstSave, undefined);
          yield* Scope.close(scopeA, Exit.void);

          if (tabBOutcome === "rollback") {
            const final = Option.getOrThrow(disk);
            expect(final.snapshotSequence).toBe(6);
            expect(final.projection.thread.title).toBe("Tab B reset 6");
            expect(final.projection.turnItems[0]?.status).toBe("running");
          } else {
            expect(Option.isNone(disk)).toBe(true);
          }
        }
      }),
  );

  it.effect(
    "preserves a completed reopening in buffered replay when a backward clock correction makes its startedAt earlier",
    () =>
      Effect.gen(function* () {
        const oldStartedAt = DateTime.makeUnsafe("2026-06-20T12:05:00.000Z");
        const clockCorrectedStartedAt = DateTime.makeUnsafe("2026-06-20T12:00:00.000Z");
        const cmdId = TurnItemId.make("clock-corrected-replay-completed-cmd");
        const oldRunId = RunId.make("run-replay-old");
        const newRunId = RunId.make("run-replay-new");
        const oldRunning: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "running", oldStartedAt),
          runId: oldRunId,
          providerTurnId: null,
        };
        const oldCompleted: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "completed", oldStartedAt),
          runId: oldRunId,
          providerTurnId: null,
        };
        const newRunning: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "running", clockCorrectedStartedAt),
          runId: newRunId,
          providerTurnId: null,
        };
        const newCompleted: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> = {
          ...makeStopCommand(cmdId, 1, "completed", clockCorrectedStartedAt),
          runId: newRunId,
          providerTurnId: null,
        };

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([oldRunning]),
        };
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          completionMarker: true,
          getTurnItem: () => Effect.succeed({ item: oldCompleted }),
          updateThread: (_env, _threadId, update) =>
            Effect.sync(() => {
              const next = update(Option.some(disk));
              if (Option.isSome(next)) disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        // Buffer a new run starting and completing at sequences 8-9 with an earlier startedAt.
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
          event: {
            id: EventId.make("replay-new-run-running"),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt: clockCorrectedStartedAt,
            payload: newRunning,
          },
        });
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
          event: {
            id: EventId.make("replay-new-run-completed"),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt: clockCorrectedStartedAt,
            payload: newCompleted,
          },
        });
        yield* awaitThreadState(harness.observed, (value) => value.status === "synchronizing");

        // Stop settles oldRunId before synchronized flushes the buffered replay.
        yield* harness.reconcilePendingWork;
        yield* TestClock.adjust("1 second");
        expect(disk.projection.turnItems[0]?.runId).toBe(oldRunId);
        expect(disk.projection.turnItems[0]?.status).toBe("completed");

        yield* Queue.offer(harness.inputs, synchronized());
        yield* awaitThreadState(
          harness.observed,
          (value) => value.status === "live" && value.sequence === CACHED_SNAPSHOT_SEQUENCE + 2,
        );

        const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
        expect(live.turnItems[0]?.runId).toBe(newRunId);
        expect(live.turnItems[0]?.status).toBe("completed");
        expect(live.visibleTurnItems[0]?.item.runId).toBe(newRunId);
        expect(live.visibleTurnItems[0]?.item.status).toBe("completed");

        yield* Scope.close(scope, Exit.void);

        expect(disk.snapshotSequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 2);
        expect(disk.projection.turnItems[0]?.runId).toBe(newRunId);
        expect(disk.projection.turnItems[0]?.status).toBe("completed");
        expect(disk.projection.visibleTurnItems[0]?.item.runId).toBe(newRunId);
        expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
      }),
  );

  it.effect(
    "does not retain obsolete snapshots in invalidatedDisks after definite persistence failures",
    () =>
      Effect.gen(function* () {
        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: BASE_PROJECTION,
        };
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        let failWrites = true;
        let failedWriteAttempts = 0;
        const scope = yield* Scope.make();
        const harness = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          resumeCache,
          updateThread: (_env, _threadId, update) =>
            Effect.gen(function* () {
              const next = update(Option.some(disk));
              if (Option.isNone(next)) return Option.none();
              if (failWrites) {
                failedWriteAttempts += 1;
                return yield* new Persistence.ConnectionPersistenceError({
                  operation: "save-thread",
                  message: "QuotaExceededError",
                });
              }
              disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        // Trigger 10 definite quota failures on distinct snapshots (exceeding the 10s persistence interval each time).
        for (let i = 1; i <= 10; i += 1) {
          yield* Queue.offer(
            harness.inputs,
            titleUpdated(`Quota fail ${i}`, CACHED_SNAPSHOT_SEQUENCE + i),
          );
          yield* awaitThreadState(
            harness.observed,
            (value) => value.sequence === CACHED_SNAPSHOT_SEQUENCE + i,
          );
          yield* TestClock.adjust("11 seconds");
        }
        expect(failedWriteAttempts).toBe(10);

        // An authoritative replacement must only invalidate lastKnownDisk (seq 7), not the 10 failed writes.
        yield* Queue.offer(harness.inputs, {
          kind: "snapshot",
          snapshotSequence: 6,
          projection: {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Reset 6" },
          },
        });
        yield* awaitThreadState(harness.observed, (value) => value.sequence === 6);

        expect(
          resumeCache.snapshot?.invalidatedDisks?.map((snap) => snap.snapshotSequence),
        ).toEqual([CACHED_SNAPSHOT_SEQUENCE]);

        failWrites = false;
        yield* Scope.close(scope, Exit.void);
        expect(disk.snapshotSequence).toBe(6);
      }),
  );

  it.effect(
    "records the foreign floor during ordinary Stop saves so close and CAS retries cannot reverse Tab B's rollback or deletion",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdId = TurnItemId.make("ordinary-stop-foreign-floor-cmd");
        const runningCmd = makeStopCommand(cmdId, 1, "running", at);
        const completedCmd = makeStopCommand(cmdId, 1, "completed", at);

        for (const mode of ["close", "cas-retry"] as const) {
          for (const tabBOutcome of ["rollback", "deleted"] as const) {
            let disk: Option.Option<OrchestrationV2ThreadDetailSnapshot> = Option.some({
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: makeStopCommandProjection([runningCmd]),
            });
            const casPaused = yield* Deferred.make<void>();
            const releaseCas = yield* Deferred.make<void>();
            let pausedOnce = false;

            const scopeA = yield* Scope.make();
            const harnessA = yield* makeHarness({
              loadCached: Effect.sync(() => disk),
              getTurnItem: () => Effect.succeed({ item: completedCmd }),
              updateThread: (_env, _threadId, update) =>
                Effect.gen(function* () {
                  const first = update(disk);
                  if (mode === "cas-retry" && !pausedOnce && Option.isSome(first)) {
                    pausedOnce = true;
                    yield* Deferred.succeed(casPaused, undefined);
                    yield* Deferred.await(releaseCas);
                    const retry = update(disk);
                    if (Option.isSome(retry)) disk = retry;
                    return retry;
                  }
                  if (Option.isSome(first)) disk = first;
                  return first;
                }),
            }).pipe(Effect.provideService(Scope.Scope, scopeA));

            yield* awaitThreadState(harnessA.observed, (value) => value.status === "live");

            // Tab B advances shared disk to sequence 10 (running).
            disk = Option.some({
              snapshotSequence: 10,
              projection: {
                ...makeStopCommandProjection([runningCmd]),
                thread: { ...BASE_PROJECTION.thread, title: "Tab B at 10" },
              },
            });

            // Tab A (collapsed history, no active run) runs Stop at sequence 7.
            yield* harnessA.reconcilePendingWork;
            yield* TestClock.adjust("1 second");

            if (mode === "cas-retry") {
              yield* Deferred.await(casPaused);
            } else {
              expect(Option.getOrThrow(disk).snapshotSequence).toBe(10);
              expect(Option.getOrThrow(disk).projection.turnItems[0]?.status).toBe("completed");
            }

            // Tab B rolls back disk to sequence 6 (running) or deletes the cache entry.
            disk =
              tabBOutcome === "rollback"
                ? Option.some({
                    snapshotSequence: 6,
                    projection: {
                      ...makeStopCommandProjection([runningCmd]),
                      thread: { ...BASE_PROJECTION.thread, title: "Tab B reset 6" },
                    },
                  })
                : Option.none();

            if (mode === "cas-retry") {
              yield* Deferred.succeed(releaseCas, undefined);
            }

            yield* Scope.close(scopeA, Exit.void);

            if (tabBOutcome === "rollback") {
              const final = Option.getOrThrow(disk);
              expect(final.snapshotSequence).toBe(6);
              expect(final.projection.thread.title).toBe("Tab B reset 6");
              expect(final.projection.turnItems[0]?.status).toBe("running");
            } else {
              expect(Option.isNone(disk)).toBe(true);
            }
          }
        }
      }),
  );

  it.effect(
    "does not treat held idle delegated tasks as terminal across replay, snapshot replacement, or live updates, even after a backward clock correction",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T12:05:00.000Z");
        const subagentId = NodeId.make("delegated-task-idle-resume");
        const itemId = TurnItemId.make("delegated-task-idle-resume-item");
        const runId = RunId.make("run-delegated-idle");
        const makeSubagentRecord = (
          status: "idle" | "running",
          updatedAt: DateTime.Utc,
        ): OrchestrationV2Subagent => ({
          id: subagentId,
          threadId: THREAD_ID,
          runId,
          parentNodeId: NodeId.make("parent-idle-resume"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId: ThreadId.make("thread:child-idle-resume"),
          nativeTaskRef: null,
          title: "Held task",
          prompt: "Wait for release",
          model: null,
          status,
          result: null,
          startedAt: at,
          completedAt: null,
          updatedAt,
        });
        const makeSubagentItem = (
          status: "idle" | "running",
          updatedAt: DateTime.Utc,
        ): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
          id: itemId,
          threadId: THREAD_ID,
          runId,
          nodeId: subagentId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "subagent",
          status,
          startedAt: at,
          completedAt: null,
          updatedAt,
          subagentId,
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make("thread:child-idle-resume"),
          title: "Held task",
          prompt: "Wait for release",
          result: null,
        });
        const makeIdleProjection = (
          status: "idle" | "running",
          updatedAt: DateTime.Utc,
        ): OrchestrationV2ThreadProjection => {
          const item = makeSubagentItem(status, updatedAt);
          return {
            ...BASE_PROJECTION,
            subagents: [makeSubagentRecord(status, updatedAt)],
            turnItems: [item],
            visibleTurnItems: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: THREAD_ID,
                sourceItemId: item.id,
                item,
              },
            ],
            updatedAt,
          };
        };

        for (const resumedAt of [
          DateTime.makeUnsafe("2026-06-20T12:05:10.000Z"),
          DateTime.makeUnsafe("2026-06-20T12:00:00.000Z"),
        ]) {
          for (const path of ["replay", "snapshot", "live"] as const) {
            let disk: OrchestrationV2ThreadDetailSnapshot = {
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: makeIdleProjection("idle", at),
            };
            const scope = yield* Scope.make();
            const harness = yield* makeHarness({
              loadCached: Effect.sync(() => Option.some(disk)),
              completionMarker: path === "replay",
              updateThread: (_env, _threadId, update) =>
                Effect.sync(() => {
                  const next = update(Option.some(disk));
                  if (Option.isSome(next)) disk = next.value;
                  return next;
                }),
            }).pipe(Effect.provideService(Scope.Scope, scope));

            if (path !== "replay") {
              yield* awaitThreadState(harness.observed, (value) => value.status === "live");
            }

            if (path === "snapshot") {
              yield* Queue.offer(harness.inputs, {
                kind: "snapshot",
                snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 1,
                projection: makeIdleProjection("running", resumedAt),
              });
            } else {
              yield* Queue.offer(harness.inputs, {
                kind: "event",
                sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
                event: {
                  id: EventId.make(`resume-idle-sub-${path}-${DateTime.toEpochMillis(resumedAt)}`),
                  type: "subagent.updated",
                  threadId: THREAD_ID,
                  occurredAt: resumedAt,
                  payload: makeSubagentRecord("running", resumedAt),
                },
              });
              yield* Queue.offer(harness.inputs, {
                kind: "event",
                sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
                event: {
                  id: EventId.make(`resume-idle-item-${path}-${DateTime.toEpochMillis(resumedAt)}`),
                  type: "turn-item.updated",
                  threadId: THREAD_ID,
                  occurredAt: resumedAt,
                  payload: makeSubagentItem("running", resumedAt),
                },
              });
              if (path === "replay") {
                yield* Queue.offer(harness.inputs, synchronized());
              }
            }

            const expectedSeq =
              path === "snapshot" ? CACHED_SNAPSHOT_SEQUENCE + 1 : CACHED_SNAPSHOT_SEQUENCE + 2;
            yield* awaitThreadState(
              harness.observed,
              (value) => value.status === "live" && value.sequence === expectedSeq,
            );

            const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
            expect(live.subagents[0]?.status).toBe("running");
            expect(live.turnItems[0]?.status).toBe("running");
            expect(live.visibleTurnItems[0]?.item.status).toBe("running");

            yield* Scope.close(scope, Exit.void);

            expect(disk.snapshotSequence).toBe(expectedSeq);
            expect(disk.projection.subagents[0]?.status).toBe("running");
            expect(disk.projection.turnItems[0]?.status).toBe("running");
            expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("running");
          }
        }
      }),
  );

  it.effect(
    "preserves non-Stop terminal items when closing interrupts an autosave that observed a newer foreign cursor",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdAId = TurnItemId.make("close-mid-autosave-cmd-a");
        const cmdBId = TurnItemId.make("close-mid-autosave-cmd-b");
        const cmdARunning = makeStopCommand(cmdAId, 1, "running", at);
        const cmdACompleted = makeStopCommand(cmdAId, 1, "completed", at);
        const cmdBRunning = makeStopCommand(cmdBId, 2, "running", at);
        const cmdBCompleted = makeStopCommand(cmdBId, 2, "completed", at);

        let disk: OrchestrationV2ThreadDetailSnapshot = {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: makeStopCommandProjection([cmdARunning, cmdBRunning]),
        };
        const writePaused = yield* Deferred.make<void>();
        let pausedOnce = false;

        const scopeA = yield* Scope.make();
        const harnessA = yield* makeHarness({
          loadCached: Effect.sync(() => Option.some(disk)),
          getTurnItem: ({ itemId }) =>
            Effect.succeed({ item: itemId === cmdAId ? cmdACompleted : null }),
          updateThread: (_env, _threadId, update) =>
            Effect.gen(function* () {
              const next = update(Option.some(disk));
              if (Option.isNone(next)) return Option.none();
              if (!pausedOnce) {
                pausedOnce = true;
                yield* Deferred.succeed(writePaused, undefined);
                // Stay suspended until Scope.close interrupts this autosave before commit.
                return yield* Effect.never;
              }
              disk = next.value;
              return next;
            }),
        }).pipe(Effect.provideService(Scope.Scope, scopeA));

        yield* awaitThreadState(harnessA.observed, (value) => value.status === "live");

        // Tab B advances shared disk to sequence 10 with both commands still running.
        disk = {
          snapshotSequence: 10,
          projection: {
            ...makeStopCommandProjection([cmdARunning, cmdBRunning]),
            thread: { ...BASE_PROJECTION.thread, title: "Tab B at 10" },
          },
        };

        // Command B completes via an ordinary event at seq 8, and Command A settles via Stop.
        yield* Queue.offer(harnessA.inputs, {
          kind: "event",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
          event: {
            id: EventId.make("cmd-b-completed-event"),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt: at,
            payload: cmdBCompleted,
          },
        });
        yield* awaitThreadState(
          harnessA.observed,
          (value) => value.sequence === CACHED_SNAPSHOT_SEQUENCE + 1,
        );
        yield* harnessA.reconcilePendingWork;

        // Autosave starts, observes Tab B's sequence 10 (recording foreignRepairFloor=10), and pauses before committing.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(writePaused);

        // Closing Tab A interrupts the paused autosave; the finalizer must preserve BOTH completed commands on disk.
        yield* Scope.close(scopeA, Exit.void);

        expect(disk.snapshotSequence).toBe(10);
        expect(disk.projection.turnItems.map((item) => item.status)).toEqual([
          "completed",
          "completed",
        ]);
        expect(disk.projection.visibleTurnItems.map((row) => row.item.status)).toEqual([
          "completed",
          "completed",
        ]);
      }),
  );

  it.effect(
    "preserves ordinary terminal events on close during an active run with a foreign Stop repair",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const cmdAId = TurnItemId.make("active-run-close-cmd-a");
        const cmdBId = TurnItemId.make("active-run-close-cmd-b");
        const cmdARunning = makeStopCommand(cmdAId, 1, "running", at);
        const cmdACompleted = makeStopCommand(cmdAId, 1, "completed", at);
        const cmdBRunning = makeStopCommand(cmdBId, 2, "running", at);
        const cmdBCompleted = makeStopCommand(cmdBId, 2, "completed", at);
        const activeRun: OrchestrationV2ThreadProjection["runs"][number] = {
          id: RunId.make("run-active-close-foreign-repair"),
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
          modelSelection: BASE_PROJECTION.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-active-close-foreign-repair"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: at,
          startedAt: at,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };

        for (const repairMode of ["queued", "finished", "interrupted"] as const) {
          let disk: OrchestrationV2ThreadDetailSnapshot = {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: {
              ...makeStopCommandProjection([cmdARunning, cmdBRunning]),
              runs: [activeRun],
            },
          };
          const writePaused = yield* Deferred.make<void>();
          const firstWriteFinished = yield* Deferred.make<void>();
          let firstWriteSeen = false;

          const scopeA = yield* Scope.make();
          const harnessA = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            getTurnItem: ({ itemId }) =>
              Effect.succeed({ item: itemId === cmdAId ? cmdACompleted : null }),
            updateThread: (_env, _threadId, update) =>
              Effect.gen(function* () {
                const next = update(Option.some(disk));
                if (Option.isNone(next)) return Option.none();
                if (!firstWriteSeen) {
                  firstWriteSeen = true;
                  if (repairMode === "interrupted") {
                    yield* Deferred.succeed(writePaused, undefined);
                    return yield* Effect.never;
                  }
                  disk = next.value;
                  yield* Deferred.succeed(firstWriteFinished, undefined);
                  return next;
                }
                disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scopeA));

          yield* awaitThreadState(harnessA.observed, (value) => value.status === "live");

          // Tab B advances shared disk to sequence 10 with both commands still running.
          disk = {
            snapshotSequence: 10,
            projection: {
              ...makeStopCommandProjection([cmdARunning, cmdBRunning]),
              thread: { ...BASE_PROJECTION.thread, title: "Tab B at 10" },
            },
          };

          // Command B completes via an ordinary event while the run stays active, then Stop settles Command A.
          yield* Queue.offer(harnessA.inputs, {
            kind: "event",
            sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
            event: {
              id: EventId.make(`active-run-cmd-b-completed-${repairMode}`),
              type: "turn-item.updated",
              threadId: THREAD_ID,
              occurredAt: at,
              payload: cmdBCompleted,
            },
          });
          yield* awaitThreadState(
            harnessA.observed,
            (value) => value.sequence === CACHED_SNAPSHOT_SEQUENCE + 1,
          );
          yield* harnessA.reconcilePendingWork;

          if (repairMode !== "queued") {
            yield* TestClock.adjust("1 second");
            if (repairMode === "interrupted") {
              yield* Deferred.await(writePaused);
            } else {
              yield* Deferred.await(firstWriteFinished);
            }
          }

          yield* Scope.close(scopeA, Exit.void);

          expect(disk.snapshotSequence).toBe(10);
          expect(disk.projection.turnItems.map((item) => item.status)).toEqual([
            "completed",
            "completed",
          ]);
          expect(disk.projection.visibleTurnItems.map((row) => row.item.status)).toEqual([
            "completed",
            "completed",
          ]);
        }
      }),
  );

  it.effect(
    "preserves a reopened native subagent under the same runId and providerTurnId when a backward clock correction makes startedAt earlier",
    () =>
      Effect.gen(function* () {
        const oldStartedAt = DateTime.makeUnsafe("2026-06-20T12:05:00.000Z");
        const clockCorrectedStartedAt = DateTime.makeUnsafe("2026-06-20T12:00:00.000Z");
        const subagentId = NodeId.make("native-child-clock-reopen");
        const itemId = TurnItemId.make("native-child-clock-reopen-item");
        const runId = RunId.make("run-native-parent");
        const providerTurnId = ProviderTurnId.make("provider-turn-native-parent");

        const makeSubagentRecord = (
          status: "completed" | "running",
          startedAt: DateTime.Utc,
        ): OrchestrationV2Subagent => ({
          id: subagentId,
          threadId: THREAD_ID,
          runId,
          parentNodeId: NodeId.make("parent-native-reopen"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId: ThreadId.make("thread:native-child-clock-reopen"),
          nativeTaskRef: null,
          title: "Native child",
          prompt: "Run check",
          model: null,
          status,
          result: status === "completed" ? "done" : null,
          startedAt,
          completedAt: status === "completed" ? startedAt : null,
          updatedAt: startedAt,
        });
        const makeSubagentItem = (
          status: "completed" | "running",
          startedAt: DateTime.Utc,
        ): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
          id: itemId,
          threadId: THREAD_ID,
          runId,
          nodeId: subagentId,
          providerThreadId: null,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "subagent",
          status,
          startedAt,
          completedAt: status === "completed" ? startedAt : null,
          updatedAt: startedAt,
          subagentId,
          origin: "provider_native",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make("thread:native-child-clock-reopen"),
          title: "Native child",
          prompt: "Run check",
          result: status === "completed" ? "done" : null,
        });
        const makeNativeProjection = (
          status: "completed" | "running",
          startedAt: DateTime.Utc,
        ): OrchestrationV2ThreadProjection => {
          const item = makeSubagentItem(status, startedAt);
          return {
            ...BASE_PROJECTION,
            subagents: [makeSubagentRecord(status, startedAt)],
            turnItems: [item],
            visibleTurnItems: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: THREAD_ID,
                sourceItemId: item.id,
                item,
              },
            ],
            updatedAt: startedAt,
          };
        };

        for (const path of ["replay", "snapshot", "live"] as const) {
          let disk: OrchestrationV2ThreadDetailSnapshot = {
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            projection: makeNativeProjection("completed", oldStartedAt),
          };
          const scope = yield* Scope.make();
          const harness = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: path === "replay",
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope));

          if (path !== "replay") {
            yield* awaitThreadState(harness.observed, (value) => value.status === "live");
          }

          if (path === "snapshot") {
            yield* Queue.offer(harness.inputs, {
              kind: "snapshot",
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 1,
              projection: makeNativeProjection("running", clockCorrectedStartedAt),
            });
          } else {
            yield* Queue.offer(harness.inputs, {
              kind: "event",
              sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
              event: {
                id: EventId.make(`native-clock-reopen-sub-${path}`),
                type: "subagent.updated",
                threadId: THREAD_ID,
                occurredAt: clockCorrectedStartedAt,
                payload: makeSubagentRecord("running", clockCorrectedStartedAt),
              },
            });
            yield* Queue.offer(harness.inputs, {
              kind: "event",
              sequence: CACHED_SNAPSHOT_SEQUENCE + 2,
              event: {
                id: EventId.make(`native-clock-reopen-item-${path}`),
                type: "turn-item.updated",
                threadId: THREAD_ID,
                occurredAt: clockCorrectedStartedAt,
                payload: makeSubagentItem("running", clockCorrectedStartedAt),
              },
            });
            if (path === "replay") {
              yield* Queue.offer(harness.inputs, synchronized());
            }
          }

          const expectedSeq =
            path === "snapshot" ? CACHED_SNAPSHOT_SEQUENCE + 1 : CACHED_SNAPSHOT_SEQUENCE + 2;
          yield* awaitThreadState(
            harness.observed,
            (value) => value.status === "live" && value.sequence === expectedSeq,
          );

          const live = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
          expect(live.subagents[0]?.status).toBe("running");
          expect(live.turnItems[0]?.status).toBe("running");
          expect(live.visibleTurnItems[0]?.item.status).toBe("running");

          yield* Scope.close(scope, Exit.void);

          expect(disk.snapshotSequence).toBe(expectedSeq);
          expect(disk.projection.subagents[0]?.status).toBe("running");
          expect(disk.projection.turnItems[0]?.status).toBe("running");
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("running");
        }
      }),
  );

  it.effect(
    "preserves the foreign repair floor across a buffered replacement snapshot after disk rollback or deletion",
    () =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-06-20T12:05:00.000Z");
        const cmdId = TurnItemId.make("buffered-floor-cmd");
        const cmdRunning = makeStopCommand(cmdId, 1, "running", at);
        const cmdCompleted = makeStopCommand(cmdId, 1, "completed", at);
        const activeRun: OrchestrationV2ThreadProjection["runs"][number] = {
          id: RunId.make("run-buffered-floor"),
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
          modelSelection: BASE_PROJECTION.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-buffered-floor"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: at,
          startedAt: at,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        const makeSnap = (seq: number): OrchestrationV2ThreadDetailSnapshot => ({
          snapshotSequence: seq,
          projection: {
            ...makeStopCommandProjection([cmdRunning]),
            runs: [activeRun],
          },
        });

        for (const createdAtVariant of ["same", "earlier"] as const) {
          for (const target of ["rollback", "deleted"] as const) {
            const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
              owner: undefined,
              snapshot: undefined,
            };
            let disk: OrchestrationV2ThreadDetailSnapshot | undefined = makeSnap(7);
            const sent = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const bufferedSnap =
              createdAtVariant === "earlier"
                ? {
                    ...makeSnap(8),
                    projection: {
                      ...makeSnap(8).projection,
                      thread: {
                        ...makeSnap(8).projection.thread,
                        createdAt: DateTime.makeUnsafe("2026-06-19T00:00:00.000Z"),
                      },
                    },
                  }
                : makeSnap(8);
            const scope = yield* Scope.make();
            const harness = yield* makeHarness({
              resumeCache,
              loadCached: Effect.sync(() => Option.fromNullishOr(disk)),
              completionMarker: true,
              getTurnItem: () => Effect.succeed({ item: cmdCompleted }),
              streamFor: () =>
                Stream.concat(
                  Stream.fromIterable<OrchestrationV2ThreadStreamItem>([
                    {
                      kind: "snapshot",
                      ...bufferedSnap,
                    },
                  ]),
                  Stream.concat(
                    Stream.fromEffect(
                      Deferred.succeed(sent, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.as(synchronized()),
                      ),
                    ),
                    Stream.never,
                  ),
                ),
              updateThread: (_env, _threadId, update) =>
                Effect.sync(() => {
                  const next = update(Option.fromNullishOr(disk));
                  if (Option.isSome(next)) disk = next.value;
                  return next;
                }),
            }).pipe(Effect.provideService(Scope.Scope, scope));

            yield* Deferred.await(sent);
            disk = makeSnap(10);
            yield* harness.reconcilePendingWork;
            expect(resumeCache.snapshot?.foreignRepairFloor?.snapshotSequence).toBe(10);

            const prior = (disk = target === "rollback" ? makeSnap(6) : undefined);
            yield* Deferred.succeed(release, undefined);
            yield* awaitThreadState(
              harness.observed,
              (value) => value.status === "live" && value.sequence === 8,
            );
            yield* Scope.close(scope, Exit.void);

            expect(disk?.snapshotSequence).toBe(prior?.snapshotSequence);
          }
        }
      }),
  );

  it.effect(
    "retains Stop settlements for reopened executions awaiting replay or replacement snapshot and ignores obsolete foreign repairs",
    () =>
      Effect.gen(function* () {
        const oldStartedAt = DateTime.makeUnsafe("2026-06-20T12:05:00.000Z");
        const newStartedAt = DateTime.makeUnsafe("2026-06-20T12:00:00.000Z");
        const subagentId = NodeId.make("native-child-round22");
        const itemId = TurnItemId.make("native-child-round22-item");
        const runId = RunId.make("run-native-round22");
        const providerTurnId = ProviderTurnId.make("provider-turn-native-round22");
        const activeRun: OrchestrationV2ThreadProjection["runs"][number] = {
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
          modelSelection: BASE_PROJECTION.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-native-round22"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: oldStartedAt,
          startedAt: oldStartedAt,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        const makeSub = (
          status: "running" | "completed",
          startedAt: DateTime.Utc,
        ): OrchestrationV2Subagent => ({
          id: subagentId,
          threadId: THREAD_ID,
          runId,
          parentNodeId: NodeId.make("parent-native-round22"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId: ThreadId.make("thread:native-child-round22"),
          nativeTaskRef: null,
          title: "Native child",
          prompt: "Run check",
          model: null,
          status,
          result: status === "completed" ? "done" : null,
          startedAt,
          completedAt: status === "completed" ? startedAt : null,
          updatedAt: startedAt,
        });
        const makeItem = (
          status: "running" | "completed",
          startedAt: DateTime.Utc,
        ): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
          id: itemId,
          threadId: THREAD_ID,
          runId,
          nodeId: subagentId,
          providerThreadId: null,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "subagent",
          status,
          startedAt,
          completedAt: status === "completed" ? startedAt : null,
          updatedAt: startedAt,
          subagentId,
          origin: "provider_native",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make("thread:native-child-round22"),
          title: "Native child",
          prompt: "Run check",
          result: status === "completed" ? "done" : null,
        });
        const makeSnap = (
          seq: number,
          status: "running" | "completed",
          startedAt: DateTime.Utc,
        ): OrchestrationV2ThreadDetailSnapshot => {
          const item = makeItem(status, startedAt);
          return {
            snapshotSequence: seq,
            projection: {
              ...BASE_PROJECTION,
              runs: [activeRun],
              subagents: [makeSub(status, startedAt)],
              turnItems: [item],
              visibleTurnItems: [
                {
                  position: 0,
                  visibility: "local",
                  sourceThreadId: THREAD_ID,
                  sourceItemId: item.id,
                  item,
                },
              ],
              updatedAt: startedAt,
            },
          };
        };

        // 1. Stop returns execution B completed while execution B is still buffered before synchronized.
        for (const kind of ["replay", "snapshot"] as const) {
          let disk = makeSnap(7, "running", oldStartedAt);
          const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
            owner: undefined,
            snapshot: undefined,
          };
          if (kind === "replay") {
            const initScope = yield* Scope.make();
            const first = yield* makeHarness({
              resumeCache,
              loadCached: Effect.sync(() => Option.some(disk)),
              completionMarker: true,
              updateThread: (_env, _threadId, update) =>
                Effect.sync(() => {
                  const next = update(Option.some(disk));
                  if (Option.isSome(next)) disk = next.value;
                  return next;
                }),
            }).pipe(Effect.provideService(Scope.Scope, initScope));
            yield* Queue.offerAll(first.inputs, [{ kind: "snapshot", ...disk }, synchronized()]);
            yield* awaitThreadState(first.observed, (value) => value.status === "live");
            yield* Scope.close(initScope, Exit.void);
          }

          const sent = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const scope = yield* Scope.make();
          const harness = yield* makeHarness({
            resumeCache,
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            getTurnItem: () => Effect.succeed({ item: makeItem("completed", newStartedAt) }),
            streamFor: () =>
              Stream.concat(
                Stream.fromIterable<OrchestrationV2ThreadStreamItem>(
                  kind === "snapshot"
                    ? [{ kind: "snapshot", ...makeSnap(9, "running", newStartedAt) }]
                    : [
                        {
                          kind: "event",
                          sequence: 8,
                          event: {
                            id: EventId.make(`round22-sub-${kind}`),
                            type: "subagent.updated",
                            threadId: THREAD_ID,
                            occurredAt: newStartedAt,
                            payload: makeSub("running", newStartedAt),
                          },
                        },
                        {
                          kind: "event",
                          sequence: 9,
                          event: {
                            id: EventId.make(`round22-item-${kind}`),
                            type: "turn-item.updated",
                            threadId: THREAD_ID,
                            occurredAt: newStartedAt,
                            payload: makeItem("running", newStartedAt),
                          },
                        },
                      ],
                ),
                Stream.concat(
                  Stream.fromEffect(
                    Deferred.succeed(sent, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.as(synchronized()),
                    ),
                  ),
                  Stream.never,
                ),
              ),
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope));

          yield* Deferred.await(sent);
          yield* harness.reconcilePendingWork;
          yield* Deferred.succeed(release, undefined);
          const synced = yield* awaitThreadState(
            harness.observed,
            (value) => value.status === "live" && value.sequence === 9,
          );
          yield* Scope.close(scope, Exit.void);

          const live = Option.getOrThrow(synced.data);
          expect(live.turnItems[0]?.status).toBe("completed");
          expect(live.visibleTurnItems[0]?.item.status).toBe("completed");
          expect(disk.projection.turnItems[0]?.status).toBe("completed");
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        }

        // 2. Obsolete Stop settlement for execution A must not mask execution B's ordinary completion.
        for (const repairMode of ["queued", "finished"] as const) {
          let disk = makeSnap(7, "running", oldStartedAt);
          const scope = yield* Scope.make();
          const harness = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            getTurnItem: () => Effect.succeed({ item: makeItem("completed", oldStartedAt) }),
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope));

          yield* Queue.offerAll(harness.inputs, [{ kind: "snapshot", ...disk }, synchronized()]);
          yield* awaitThreadState(harness.observed, (value) => value.status === "live");
          disk = makeSnap(8, "running", oldStartedAt);
          yield* harness.reconcilePendingWork;
          if (repairMode === "finished") yield* TestClock.adjust("1 second");

          yield* Queue.offerAll(harness.inputs, [
            {
              kind: "event",
              sequence: 9,
              event: {
                id: EventId.make(`round22-reopen-sub-${repairMode}`),
                type: "subagent.updated",
                threadId: THREAD_ID,
                occurredAt: newStartedAt,
                payload: makeSub("running", newStartedAt),
              },
            },
            {
              kind: "event",
              sequence: 10,
              event: {
                id: EventId.make(`round22-reopen-item-${repairMode}`),
                type: "turn-item.updated",
                threadId: THREAD_ID,
                occurredAt: newStartedAt,
                payload: makeItem("running", newStartedAt),
              },
            },
            {
              kind: "event",
              sequence: 11,
              event: {
                id: EventId.make(`round22-done-sub-${repairMode}`),
                type: "subagent.updated",
                threadId: THREAD_ID,
                occurredAt: newStartedAt,
                payload: makeSub("completed", newStartedAt),
              },
            },
            {
              kind: "event",
              sequence: 12,
              event: {
                id: EventId.make(`round22-done-item-${repairMode}`),
                type: "turn-item.updated",
                threadId: THREAD_ID,
                occurredAt: newStartedAt,
                payload: makeItem("completed", newStartedAt),
              },
            },
          ]);
          yield* awaitThreadState(
            harness.observed,
            (value) => value.status === "live" && value.sequence === 12,
          );
          disk = makeSnap(13, "running", newStartedAt);
          yield* Scope.close(scope, Exit.void);

          expect(disk.snapshotSequence).toBe(13);
          expect(disk.projection.subagents[0]?.status).toBe("completed");
          expect(disk.projection.turnItems[0]?.status).toBe("completed");
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        }

        // 3. Same-sequence merge prefers the reopened execution over baseline's completion in both directions.
        for (const writerOrder of ["older on disk", "older local"] as const) {
          let disk = makeSnap(7, "running", oldStartedAt);
          const scope = yield* Scope.make();
          const harness = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope));
          yield* awaitSubscriptionCount(harness, 1);

          const oldCompleted = makeSnap(7, "completed", oldStartedAt);
          const reopenedRunning = makeSnap(7, "running", newStartedAt);
          const [serverSnap, concurrentDisk] =
            writerOrder === "older on disk"
              ? [reopenedRunning, oldCompleted]
              : [oldCompleted, reopenedRunning];
          yield* Queue.offerAll(harness.inputs, [
            { kind: "snapshot", ...serverSnap },
            synchronized(),
          ]);
          yield* awaitThreadState(harness.observed, (value) => value.status === "live");
          disk = concurrentDisk;
          yield* Scope.close(scope, Exit.void);

          expect(disk.projection.subagents[0]?.status).toBe("running");
          expect(disk.projection.turnItems[0]?.status).toBe("running");
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("running");
        }

        // 4. Closing and remounting before synchronization retains ahead Stop settlements across replay and replacement snapshots.
        for (const kind of ["replay", "snapshot"] as const) {
          const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
            owner: undefined,
            snapshot: undefined,
          };
          let disk = makeSnap(7, "running", oldStartedAt);
          const initScope = yield* Scope.make();
          const initHarness = yield* makeHarness({
            resumeCache,
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, initScope));
          yield* Queue.offerAll(initHarness.inputs, [
            { kind: "snapshot", ...disk },
            synchronized(),
          ]);
          yield* awaitThreadState(initHarness.observed, (value) => value.status === "live");
          yield* Scope.close(initScope, Exit.void);

          const bufferedItems: Array<OrchestrationV2ThreadStreamItem> =
            kind === "snapshot"
              ? [{ kind: "snapshot", ...makeSnap(9, "running", newStartedAt) }]
              : [
                  {
                    kind: "event",
                    sequence: 8,
                    event: {
                      id: EventId.make(`round23-remount-sub-${kind}`),
                      type: "subagent.updated",
                      threadId: THREAD_ID,
                      occurredAt: newStartedAt,
                      payload: makeSub("running", newStartedAt),
                    },
                  },
                  {
                    kind: "event",
                    sequence: 9,
                    event: {
                      id: EventId.make(`round23-remount-item-${kind}`),
                      type: "turn-item.updated",
                      threadId: THREAD_ID,
                      occurredAt: newStartedAt,
                      payload: makeItem("running", newStartedAt),
                    },
                  },
                ];
          const sent = yield* Deferred.make<void>();
          const scope1 = yield* Scope.make();
          const h1 = yield* makeHarness({
            resumeCache,
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            getTurnItem: () => Effect.succeed({ item: makeItem("completed", newStartedAt) }),
            streamFor: () =>
              Stream.concat(
                Stream.fromIterable(bufferedItems),
                Stream.fromEffect(
                  Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never)),
                ),
              ),
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope1));
          yield* Deferred.await(sent);
          yield* h1.reconcilePendingWork;
          yield* Scope.close(scope1, Exit.void);

          const scope2 = yield* Scope.make();
          const h2 = yield* makeHarness({
            resumeCache,
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope2));
          yield* awaitSubscriptionCount(h2, 1);
          yield* Queue.offerAll(h2.inputs, [...bufferedItems, synchronized()]);
          const synced = yield* awaitThreadState(
            h2.observed,
            (value) => value.status === "live" && value.sequence === 9,
          );
          yield* Scope.close(scope2, Exit.void);

          const live = Option.getOrThrow(synced.data);
          expect(live.turnItems[0]?.status).toBe("completed");
          expect(live.visibleTurnItems[0]?.item.status).toBe("completed");
          expect(disk.projection.turnItems[0]?.status).toBe("completed");
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        }

        // 5. An obsolete Stop settlement for execution A does not mask execution B's replay completion across a later replacement snapshot.
        for (const variant of ["queued", "saved"] as const) {
          let disk = makeSnap(7, "running", oldStartedAt);
          const sent = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const scope = yield* Scope.make();
          const harness = yield* makeHarness({
            loadCached: Effect.sync(() => Option.some(disk)),
            completionMarker: true,
            getTurnItem: () => Effect.succeed({ item: makeItem("completed", oldStartedAt) }),
            streamFor: (sub) =>
              sub === 1
                ? Stream.concat(
                    Stream.fromIterable<OrchestrationV2ThreadStreamItem>([
                      {
                        kind: "event",
                        sequence: 8,
                        event: {
                          id: EventId.make(`round23-b-run-sub-${variant}`),
                          type: "subagent.updated",
                          threadId: THREAD_ID,
                          occurredAt: newStartedAt,
                          payload: makeSub("running", newStartedAt),
                        },
                      },
                      {
                        kind: "event",
                        sequence: 9,
                        event: {
                          id: EventId.make(`round23-b-run-item-${variant}`),
                          type: "turn-item.updated",
                          threadId: THREAD_ID,
                          occurredAt: newStartedAt,
                          payload: makeItem("running", newStartedAt),
                        },
                      },
                      {
                        kind: "event",
                        sequence: 10,
                        event: {
                          id: EventId.make(`round23-b-done-sub-${variant}`),
                          type: "subagent.updated",
                          threadId: THREAD_ID,
                          occurredAt: newStartedAt,
                          payload: makeSub("completed", newStartedAt),
                        },
                      },
                      {
                        kind: "event",
                        sequence: 11,
                        event: {
                          id: EventId.make(`round23-b-done-item-${variant}`),
                          type: "turn-item.updated",
                          threadId: THREAD_ID,
                          occurredAt: newStartedAt,
                          payload: makeItem("completed", newStartedAt),
                        },
                      },
                    ]),
                    Stream.concat(
                      Stream.fromEffect(
                        Deferred.succeed(sent, undefined).pipe(
                          Effect.andThen(Deferred.await(release)),
                          Effect.as(synchronized()),
                        ),
                      ),
                      Stream.never,
                    ),
                  )
                : undefined,
            updateThread: (_env, _threadId, update) =>
              Effect.sync(() => {
                const next = update(Option.some(disk));
                if (Option.isSome(next)) disk = next.value;
                return next;
              }),
          }).pipe(Effect.provideService(Scope.Scope, scope));

          yield* Deferred.await(sent);
          yield* harness.reconcilePendingWork;
          if (variant === "saved") {
            yield* TestClock.adjust("1 second");
            expect(disk.projection.turnItems[0]?.status).toBe("completed");
          }
          yield* Deferred.succeed(release, undefined);
          yield* awaitThreadState(
            harness.observed,
            (value) => value.status === "live" && value.sequence === 11,
          );
          yield* harness.replaceSession;
          yield* awaitSubscriptionCount(harness, 2);
          yield* Queue.offerAll(harness.inputs, [
            { kind: "snapshot", ...makeSnap(12, "running", newStartedAt) },
            synchronized(),
          ]);
          const replaced = yield* awaitThreadState(
            harness.observed,
            (value) => value.status === "live" && value.sequence === 12,
          );
          yield* Scope.close(scope, Exit.void);

          const live = Option.getOrThrow(replaced.data);
          expect(live.turnItems[0]?.status).toBe("completed");
          expect(live.visibleTurnItems[0]?.item.status).toBe("completed");
          expect(disk.projection.turnItems[0]?.status).toBe("completed");
          expect(disk.projection.visibleTurnItems[0]?.item.status).toBe("completed");
        }
      }),
  );
});
