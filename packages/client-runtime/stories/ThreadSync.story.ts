import {
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { v2Now, v2Projection, v2ThreadId } from "../src/state/orchestrationV2TestFixtures.ts";
import { createEnvironmentThreadDetailAtoms } from "../src/state/threadDetail.ts";
import * as ThreadHistoryController from "../src/state/threadHistoryController.ts";
import {
  createEnvironmentThreadStateAtoms,
  makeEnvironmentThreadState,
  type EnvironmentThreadState,
} from "../src/state/threads.ts";
import { FakeWebSocket, type FakeHost } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const THREAD_ID = v2ThreadId;
const MESSAGE_AT = DateTime.makeUnsafe("2026-06-20T00:00:05.000Z");

const encodeBoundedSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const encodeHistoryPage = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
const encodeStreamItems = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) =>
  items.map((item) => encodeStreamItem(item));
const encodeGetTurnItemResult = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2GetTurnItemResult),
);
const decodeSubscribeThreadInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeThread.input),
);
const decodeGetTurnItemInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.getTurnItem.input),
);

// ── Shared fixture & host-controller helpers ──────────────────────────────────

function baseTurnItem(
  id: string,
  runId: RunId | null,
  ordinal: number,
  threadId: ThreadId,
  status: "completed" | "running" = "completed",
) {
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: runId === null ? null : NodeId.make(`node:${runId}`),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    startedAt: v2Now,
    completedAt: status === "running" ? null : v2Now,
    updatedAt: v2Now,
  };
}

function makeWorkItem(
  id: string,
  runId: RunId | null,
  ordinal: number,
  options?: {
    readonly threadId?: ThreadId;
    readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
    readonly status?: "completed" | "running";
    readonly title?: string;
    readonly input?: string;
    readonly output?: string;
  },
): OrchestrationV2TurnItem {
  return {
    ...baseTurnItem(id, runId, ordinal, options?.threadId ?? THREAD_ID, options?.status),
    type: "command_execution",
    title: options?.title ?? id,
    input: options?.input ?? `echo ${id}`,
    exitCode: 0,
    ...(options?.output !== undefined ? { output: options.output } : {}),
    ...(options?.deferredWork !== undefined ? { deferredWork: options.deferredWork } : {}),
  };
}

function makeTurnMessage(
  id: string,
  messageId: string,
  runId: RunId,
  ordinal: number,
  text: string,
  threadId: ThreadId = THREAD_ID,
): {
  readonly item: OrchestrationV2TurnItem;
  readonly message: OrchestrationV2ConversationMessage;
} {
  return {
    item: {
      ...baseTurnItem(id, runId, ordinal, threadId),
      type: "assistant_message",
      title: null,
      messageId: MessageId.make(messageId),
      text,
      streaming: false,
    },
    message: {
      id: MessageId.make(messageId),
      threadId,
      runId,
      nodeId: NodeId.make(`node:${runId}`),
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdAt: MESSAGE_AT,
      updatedAt: MESSAGE_AT,
      createdBy: "agent",
      creationSource: "provider",
    },
  };
}

function makeDeferredRun(
  prefix: string,
  baseOrdinal: number,
  options?: {
    readonly threadId?: ThreadId;
    readonly cursor?: string;
    readonly legacyCursor?: string;
    readonly itemCount?: number;
    readonly lastOrdinal?: number;
    readonly midOffset?: number;
    readonly finalOffset?: number;
  },
) {
  const threadId = options?.threadId ?? THREAD_ID;
  const runId = RunId.make(`run-${prefix}`);
  const cursor = options?.cursor ?? `cursor-${prefix}`;
  const itemCount = options?.itemCount ?? 160;
  const lastOrdinal = options?.lastOrdinal ?? baseOrdinal + itemCount - 1;
  const anchorId = `item-${prefix}-anchor`;

  return {
    runId,
    cursor,
    anchorId,
    anchor: makeWorkItem(anchorId, runId, baseOrdinal, {
      threadId,
      deferredWork: { cursor, itemCount, lastOrdinal, deferredTurn: true },
    }),
    legacyAnchor:
      options?.legacyCursor === undefined
        ? undefined
        : makeWorkItem(anchorId, runId, baseOrdinal, {
            threadId,
            deferredWork: {
              cursor: options.legacyCursor,
              itemCount: Math.max(1, itemCount - 1),
              lastOrdinal,
            },
          }),
    expandedAnchor: makeWorkItem(anchorId, runId, baseOrdinal, { threadId }),
    mid: makeTurnMessage(
      `item-${prefix}-mid`,
      `msg-${prefix}-mid`,
      runId,
      baseOrdinal + (options?.midOffset ?? 80),
      `Mid note ${prefix}`,
      threadId,
    ),
    final: makeTurnMessage(
      `item-${prefix}-final`,
      `msg-${prefix}-final`,
      runId,
      baseOrdinal + (options?.finalOffset ?? 160),
      `Final ${prefix}`,
      threadId,
    ),
  };
}

function projectRows(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  threadId: ThreadId = THREAD_ID,
): Array<OrchestrationV2ProjectedTurnItem> {
  return items.map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  }));
}

function makeDeferredProjection(options?: {
  readonly threadId?: ThreadId;
  readonly title?: string;
  readonly runs?: OrchestrationV2ThreadProjection["runs"];
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
}): OrchestrationV2ThreadProjection {
  const threadId = options?.threadId ?? THREAD_ID;
  const turnItems = [...(options?.turnItems ?? [])];
  return {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      id: threadId,
      title: options?.title ?? v2Projection.thread.title,
      lineage: { ...v2Projection.thread.lineage, rootThreadId: threadId },
    },
    ...(options?.runs !== undefined ? { runs: options.runs } : {}),
    messages: [...(options?.messages ?? [])],
    turnItems,
    visibleTurnItems: projectRows(turnItems, threadId),
  };
}

const THREAD = makeDeferredProjection({ title: "Cached thread" });

function makeBoundedResponse(
  snapshotSequence: number,
  projection: OrchestrationV2ThreadProjection,
  latestLocalTurnOrdinal: number,
  options?: { readonly historyCursor?: string | null; readonly hasMoreHistory?: boolean },
): Response {
  return Response.json(
    encodeBoundedSnapshot({
      snapshotSequence,
      projection,
      historyCursor: options?.historyCursor ?? null,
      hasMoreHistory: options?.hasMoreHistory ?? false,
      latestLocalTurnOrdinal,
    }),
  );
}

function makeHistoryPage(
  snapshotSequence: number,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly threadId?: ThreadId;
    readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly deferredTurn?: true;
    readonly nextCursor?: string | null;
    readonly hasMoreHistory?: boolean;
  },
): Response {
  return Response.json(
    encodeHistoryPage({
      snapshotSequence,
      items: projectRows(items, options?.threadId ?? THREAD_ID),
      ...(options?.messages !== undefined ? { messages: options.messages } : {}),
      ...(options?.deferredTurn !== undefined ? { deferredTurn: options.deferredTurn } : {}),
      nextCursor: options?.nextCursor ?? null,
      hasMoreHistory: options?.hasMoreHistory ?? false,
    }),
  );
}

const makeCursor = (threadId: ThreadId, fields: Record<string, unknown>) =>
  Buffer.from(
    JSON.stringify({ v: 1, seq: 0, st: String(threadId), inclusive: true, ...fields }),
    "utf8",
  ).toString("base64url");

const makeTitleEvent = (
  projection: OrchestrationV2ThreadProjection,
  sequence: number,
  title: string,
): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: {
    id: EventId.make(`title-${projection.thread.id}-${sequence}`),
    type: "thread.metadata-updated",
    threadId: projection.thread.id,
    occurredAt: projection.thread.updatedAt,
    payload: { ...projection.thread, title },
  },
});

const makeActiveRun = (id: string, threadId: ThreadId): OrchestrationV2ThreadProjection["runs"] => [
  {
    id: RunId.make(id),
    threadId,
    ordinal: 99,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`user-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "running",
    requestedAt: v2Now,
    startedAt: v2Now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  },
];

const historyController = (state: Story.ClientStoryState) =>
  Context.get(state.runtimeContext(), ThreadHistoryController.ThreadHistoryController);

const openWarmThreadDetailAtoms = Effect.fn("openWarmThreadDetailAtoms")(function* (
  state: Story.ClientStoryState,
) {
  const registry = yield* Story.atomRegistry({ defaultIdleTTL: 60_000, timeoutResolution: 1 });
  const raw = createEnvironmentThreadStateAtoms(Atom.runtime(state.runtimeLayer()));
  const details = createEnvironmentThreadDetailAtoms(raw.stateAtom);
  return { registry, details };
});

const openLiveThreadState = Effect.fn("openLiveThreadState")(function* (
  state: Story.ClientStoryState,
  hostRef: Story.HostRef,
  threadId: ThreadId,
) {
  const stateRef = yield* state
    .registry()
    .run(hostRef.environmentId, makeEnvironmentThreadState(threadId))
    .pipe(Effect.provide(state.runtimeContext()));
  yield* Story.awaitRef(stateRef, (next) => next.status === "live" && Option.isSome(next.data));
  return stateRef;
});

const currentAtomThread = (
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<EnvironmentThreadState>,
) => Option.getOrThrow(registry.get(atom).data);

const boundedRequestCount = (host: FakeHost): number =>
  host.httpRequests.filter((request) => request.pathname.endsWith("/bounded")).length;

const flushMicrotasks = Effect.gen(function* () {
  for (let count = 0; count < 6; count += 1) {
    yield* Effect.promise(() => Promise.resolve());
    yield* Effect.yieldNow;
  }
});

interface ThreadSubscriptionHandle {
  readonly input: OrchestrationV2SubscribeThreadInput;
  readonly events: Queue.Queue<ReadonlyArray<OrchestrationV2ThreadStreamItem>>;
  readonly interrupted: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
}

interface PendingHistoryLoad {
  readonly cursor: string | null;
  readonly requestIndex: number;
  readonly response: Deferred.Deferred<OrchestrationV2ThreadHistoryPage>;
  readonly closed: Deferred.Deferred<void>;
}

const awaitSubClosed = (subscription: ThreadSubscriptionHandle) =>
  Deferred.await(subscription.interrupted).pipe(
    Effect.andThen(Deferred.await(subscription.closed)),
  );

const installThreadHost = (
  host: FakeHost,
  options?: {
    readonly bounded?: (url: URL) => Effect.Effect<Response>;
    readonly history?: "deferred" | ((url: URL) => Effect.Effect<Response>);
    readonly initialItems?: (
      input: OrchestrationV2SubscribeThreadInput,
      attemptNumber: number,
    ) => ReadonlyArray<OrchestrationV2ThreadStreamItem>;
    readonly onBatchSent?: (
      batch: ReadonlyArray<OrchestrationV2ThreadStreamItem>,
      attemptNumber: number,
    ) => Effect.Effect<void>;
    readonly getTurnItem?: (itemId: TurnItemId) => OrchestrationV2TurnItem | null;
  },
) => {
  const subscriptions = Effect.runSync(Queue.unbounded<ThreadSubscriptionHandle>());
  const historyLoads = Effect.runSync(Queue.unbounded<PendingHistoryLoad>());
  const subscribeInputs: Array<OrchestrationV2SubscribeThreadInput> = [];
  const getTurnItemCalls: Array<TurnItemId> = [];
  let opened = 0;
  let active = 0;

  if (options?.bounded !== undefined) {
    const handleBounded = options.bounded;
    host.setHttpPatternHandler(
      "bounded",
      (pathname) => pathname.endsWith("/bounded"),
      ({ url }) => handleBounded(url),
    );
  }

  if (options?.history === "deferred") {
    host.setHttpPatternHandler(
      "history",
      (pathname) => pathname.endsWith("/history"),
      ({ url }) =>
        Effect.gen(function* () {
          const response = yield* Deferred.make<OrchestrationV2ThreadHistoryPage>();
          const closed = yield* Deferred.make<void>();
          const requestIndex = host.httpRequests.length - 1;
          yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
          yield* Queue.offer(historyLoads, {
            cursor: url.searchParams.get("cursor"),
            requestIndex,
            response,
            closed,
          });
          return Response.json(encodeHistoryPage(yield* Deferred.await(response)));
        }).pipe(Effect.scoped),
    );
  } else if (options?.history !== undefined) {
    const handleHistory = options.history;
    host.setHttpPatternHandler(
      "history",
      (pathname) => pathname.endsWith("/history"),
      ({ url }) => handleHistory(url),
    );
  }

  if (options?.getTurnItem !== undefined) {
    const resolveItem = options.getTurnItem;
    host.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.getTurnItem, ({ socket, request }) =>
      Effect.sync(() => {
        const input = decodeGetTurnItemInput(request.payload);
        getTurnItemCalls.push(input.itemId);
        socket.sendExitSuccess(
          request.id,
          encodeGetTurnItemResult({ item: resolveItem(input.itemId) }),
        );
      }),
    );
  }

  host.setRpcHandler(
    ORCHESTRATION_V2_WS_METHODS.subscribeThread,
    ({ socket, request, interrupted }) =>
      Effect.gen(function* () {
        const input = decodeSubscribeThreadInput(request.payload);
        const events = yield* Queue.unbounded<ReadonlyArray<OrchestrationV2ThreadStreamItem>>();
        const closed = yield* Deferred.make<void>();
        subscribeInputs.push(input);
        opened += 1;
        const attemptNumber = opened;
        active += 1;

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const initial = options?.initialItems?.(input, attemptNumber) ?? [];
            if (initial.length > 0 && socket.readyState === FakeWebSocket.OPEN) {
              socket.sendChunk(request.id, encodeStreamItems(initial));
            }
            yield* Queue.offer(subscriptions, { input, events, interrupted, closed });
            for (;;) {
              const batch = yield* Queue.take(events);
              if (socket.readyState !== FakeWebSocket.OPEN) return;
              if (batch.length > 0) {
                socket.sendChunk(request.id, encodeStreamItems(batch));
                if (options?.onBatchSent !== undefined) {
                  yield* options.onBatchSent(batch, attemptNumber);
                }
              }
            }
          }),
          Effect.sync(() => {
            active -= 1;
          }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
        );
      }),
  );

  return {
    subscriptions,
    historyLoads,
    subscribeInputs,
    getTurnItemCalls,
    counts: () => ({ opened, active }),
  };
};

// ── Stories ───────────────────────────────────────────────────────────────────

describe("Spec: Thread Detail State, History Paging, and Deferred Turn Resolution", () => {
  it.effect(
    "retains warm thread data across remounts and aborts in-flight history loads on unmount",
    () => {
      const hostRef = Story.Host.define("env-thread-warm-retention", {
        label: "Warm Retention Host",
        httpBaseUrl: "https://thread-warm.example.test",
        serverConfig: {
          threadResumeCompletionMarker: true,
          threadSnapshotPagination: true,
        },
      });

      const story = Story.make({ name: "thread-warm-retention-and-abort", hosts: [hostRef] });
      let threadHost!: ReturnType<typeof installThreadHost>;

      return story(
        Story.Host.configure(
          hostRef,
          "install bounded snapshot stream and deferred history",
          (host) => {
            threadHost = installThreadHost(host, {
              initialItems: (input) =>
                input.afterSequence === undefined
                  ? [
                      {
                        kind: "snapshot",
                        snapshotSequence: 7,
                        projection: THREAD,
                        historyCursor: "older-1",
                        hasMoreHistory: true,
                      },
                    ]
                  : [],
              history: "deferred",
            });
          },
        ),
        Story.Client.registerBearer(hostRef, { bearerToken: "thread-warm-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do(
          "advance to seq 8, retain warm data across remount, and abort/retry in-flight history",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(hostRef);
              const controller = historyController(state);
              const { registry, details } = yield* openWarmThreadDetailAtoms(state);
              const stateAtom = details.stateAtom({
                environmentId: hostRef.environmentId,
                threadId: THREAD_ID,
              });

              const unmountFirst = registry.mount(stateAtom);
              const firstSub = yield* Queue.take(threadHost.subscriptions);
              expect(firstSub.input.afterSequence).toBeUndefined();

              yield* Queue.offer(firstSub.events, [
                makeTitleEvent(THREAD, 8, "Retained title"),
                { kind: "synchronized" },
              ]);
              yield* Story.awaitAtom(registry, stateAtom, (next) => next.status === "live");
              const before = currentAtomThread(registry, stateAtom);
              expect(before.thread.title).toBe("Retained title");

              // Warm unmount + remount preserves object identity and resumes from cursor 8.
              unmountFirst();
              yield* awaitSubClosed(firstSub);

              const unmountSecond = registry.mount(stateAtom);
              expect(currentAtomThread(registry, stateAtom)).toBe(before);
              const secondSub = yield* Queue.take(threadHost.subscriptions);
              expect(secondSub.input.afterSequence).toBe(8);
              expect(boundedRequestCount(host)).toBe(0);
              expect(state.storage.counters.threadLoads).toBe(1);
              expect(threadHost.counts()).toEqual({ opened: 2, active: 1 });

              yield* Queue.offer(secondSub.events, [{ kind: "synchronized" }]);
              yield* Story.awaitAtom(registry, stateAtom, (next) => next.status === "live");

              // Start older-page load, unmount mid-flight -> HTTP request aborted cleanly.
              const loading = yield* controller
                .loadEarlier(hostRef.environmentId, THREAD_ID)
                .pipe(Effect.forkScoped);
              const olderLoad = yield* Queue.take(threadHost.historyLoads);
              yield* Story.awaitAtom(registry, stateAtom, (next) => next.history.loading);
              expect(registry.get(stateAtom).history.loading).toBe(true);

              unmountSecond();
              yield* awaitSubClosed(secondSub);
              yield* Deferred.await(olderLoad.closed);
              yield* Fiber.await(loading);
              expect(host.httpRequests[olderLoad.requestIndex]?.aborted).toBe(true);

              // Warm return clears loading state and permits retrying the same cursor without /bounded.
              const unmountThird = registry.mount(stateAtom);
              const thirdSub = yield* Queue.take(threadHost.subscriptions);
              expect(thirdSub.input.afterSequence).toBe(8);
              expect(registry.get(stateAtom).history.loading).toBe(false);

              const retrying = yield* controller
                .loadEarlier(hostRef.environmentId, THREAD_ID)
                .pipe(Effect.forkScoped);
              const retriedLoad = yield* Queue.take(threadHost.historyLoads);
              expect(retriedLoad.cursor).toBe("older-1");
              expect(boundedRequestCount(host)).toBe(0);

              unmountThird();
              yield* awaitSubClosed(thirdSub);
              yield* Deferred.await(retriedLoad.closed);
              yield* Fiber.await(retrying);
              expect(host.httpRequests[retriedLoad.requestIndex]?.aborted).toBe(true);
              expect(threadHost.counts()).toEqual({ opened: 3, active: 0 });
            }),
        ),
      );
    },
  );

  it.effect(
    "opens from bounded socket snapshots without HTTP and orders mixed replay batches",
    () => {
      const hostRef = Story.Host.define("env-thread-socket-snapshot", {
        label: "Socket Snapshot Host",
        httpBaseUrl: "https://thread-socket-snap.example.test",
        serverConfig: {
          threadResumeCompletionMarker: true,
          threadSnapshotPagination: true,
        },
      });
      const batchThreadId = ThreadId.make("thread-replay-batch");
      const batchThread = makeDeferredProjection({
        threadId: batchThreadId,
        title: "Cached thread",
      });

      const story = Story.make({ name: "thread-socket-snapshot-and-batch", hosts: [hostRef] });
      let threadHost!: ReturnType<typeof installThreadHost>;

      return story(
        Story.Host.configure(
          hostRef,
          "install manual socket stream and deferred history",
          (host) => {
            threadHost = installThreadHost(host, { history: "deferred" });
          },
        ),
        Story.Client.registerBearer(hostRef, { bearerToken: "thread-socket-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do(
          "open live from socket snapshot, merge older history, then verify mixed replay batch ordering",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(hostRef);
              const controller = historyController(state);
              const { registry, details } = yield* openWarmThreadDetailAtoms(state);

              // Bounded socket snapshot (0 /bounded requests) + older history page merge.
              const stateAtom = details.stateAtom({
                environmentId: hostRef.environmentId,
                threadId: THREAD_ID,
              });
              const unmount = registry.mount(stateAtom);
              const subscription = yield* Queue.take(threadHost.subscriptions);
              expect(subscription.input.afterSequence).toBeUndefined();

              yield* Queue.offer(subscription.events, [
                {
                  kind: "snapshot",
                  snapshotSequence: 12,
                  projection: THREAD,
                  historyCursor: "socket-older-1",
                  hasMoreHistory: true,
                  latestLocalTurnOrdinal: 4,
                },
                { kind: "synchronized" },
              ]);
              yield* Story.awaitAtom(
                registry,
                stateAtom,
                (next) => next.status === "live" && next.history.historyCursor === "socket-older-1",
              );

              const loading = yield* controller
                .loadEarlier(hostRef.environmentId, THREAD_ID)
                .pipe(Effect.forkScoped);
              const historyRequest = yield* Queue.take(threadHost.historyLoads);
              expect(historyRequest.cursor).toBe("socket-older-1");

              const olderItem = makeWorkItem("socket-fallback-older-item", null, 1, {
                title: "Earlier command",
                input: "pwd",
                output: "/workspace",
              });
              yield* Deferred.succeed(historyRequest.response, {
                snapshotSequence: 12,
                items: projectRows([olderItem]),
                nextCursor: null,
                hasMoreHistory: false,
              });
              expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });

              const expanded = yield* Story.awaitAtom(
                registry,
                stateAtom,
                (next) => next.history.expanded,
              );
              expect(
                Option.getOrThrow(expanded.data).visibleTurnItems.map((row) => row.sourceItemId),
              ).toEqual([olderItem.id]);
              expect(expanded.history).toMatchObject({
                historyCursor: null,
                hasMoreHistory: false,
                loading: false,
                error: null,
                expanded: true,
                latestLocalTurnOrdinal: 4,
              });
              expect(boundedRequestCount(host)).toBe(0);

              unmount();
              yield* awaitSubClosed(subscription);

              // Mixed replay batch [event(8), snapshot(20), event(21), stale(19), synchronized].
              threadHost = installThreadHost(host, {
                initialItems: (input) =>
                  input.afterSequence === undefined
                    ? [{ kind: "snapshot", snapshotSequence: 7, projection: batchThread }]
                    : [],
              });
              const batchAtom = details.stateAtom({
                environmentId: hostRef.environmentId,
                threadId: batchThreadId,
              });
              const unmountBatchFirst = registry.mount(batchAtom);
              const batchFirstSub = yield* Queue.take(threadHost.subscriptions);

              yield* Queue.offer(batchFirstSub.events, [
                makeTitleEvent(batchThread, 8, "Before snapshot"),
                {
                  kind: "snapshot",
                  snapshotSequence: 20,
                  projection: batchThread,
                  historyCursor: "older-batch",
                  hasMoreHistory: true,
                  latestLocalTurnOrdinal: 10,
                },
                makeTitleEvent(batchThread, 21, "After snapshot"),
                makeTitleEvent(batchThread, 19, "Stale replay"),
                { kind: "synchronized" },
              ]);

              const live = yield* Story.awaitAtom(
                registry,
                batchAtom,
                (next) => next.status === "live",
              );
              expect(Option.getOrThrow(live.data).thread.title).toBe("After snapshot");
              expect(live.history.historyCursor).toBe("older-batch");
              expect(live.history.latestLocalTurnOrdinal).toBe(10);

              unmountBatchFirst();
              yield* awaitSubClosed(batchFirstSub);

              const unmountBatchSecond = registry.mount(batchAtom);
              const batchSecondSub = yield* Queue.take(threadHost.subscriptions);
              expect(batchSecondSub.input.afterSequence).toBe(21);
              expect(boundedRequestCount(host)).toBe(0);

              unmountBatchSecond();
              yield* awaitSubClosed(batchSecondSub);
            }),
        ),
      );
    },
  );

  it.effect(
    "handles deferred-turn jumps: targeted vs untargeted expansion, 2-fold cap, 503 retry, concurrent reconcilePendingWork, and mid-jump replacement snapshot abort",
    () => {
      const hostRef = Story.Host.define("env-deferred-turn-jumps", {
        label: "Deferred Turn Jumps Host",
        httpBaseUrl: "https://deferred-jumps.example.test",
      });

      const runs = [1, 2, 3, 4, 5].map((index) => makeDeferredRun(`jump-${index}`, index * 200));
      const backgroundRunning = makeWorkItem("item-bg-running", runs[0]!.runId, 1200, {
        status: "running",
      });
      const backgroundCompleted = makeWorkItem("item-bg-running", runs[0]!.runId, 1200);
      const initialProjection = makeDeferredProjection({
        messages: runs.map((run) => run.final.message),
        turnItems: [...runs.flatMap((run) => [run.anchor, run.final.item]), backgroundRunning],
      });

      const replaceThreadId = ThreadId.make("thread-deferred-replace");
      const replaceRun = makeDeferredRun("replace", 200, { threadId: replaceThreadId });
      const replaceInitialProjection = makeDeferredProjection({
        threadId: replaceThreadId,
        messages: [replaceRun.final.message],
        turnItems: [replaceRun.anchor, replaceRun.final.item],
      });
      const replaceSnapshotProjection = makeDeferredProjection({
        threadId: replaceThreadId,
        messages: [replaceRun.final.message],
        turnItems: [replaceRun.final.item],
      });

      const requestedUrls: Array<URL> = [];
      let failRun3Once = true;
      const run1Started = Deferred.makeUnsafe<void>();
      const run1Released = Deferred.makeUnsafe<void>();
      const replaceStarted = Deferred.makeUnsafe<void>();
      const replaceReleased = Deferred.makeUnsafe<void>();
      let threadHost!: ReturnType<typeof installThreadHost>;

      const story = Story.make({ name: "deferred-turn-jumps", hosts: [hostRef] });

      return story(
        Story.Host.configure(
          hostRef,
          "install bounded, history, getTurnItem, and WS stream",
          (host) => {
            threadHost = installThreadHost(host, {
              bounded: (url) =>
                Effect.succeed(
                  url.pathname.includes(String(replaceThreadId))
                    ? makeBoundedResponse(20, replaceInitialProjection, 360)
                    : makeBoundedResponse(20, initialProjection, 1200),
                ),
              history: Effect.fn("deferredJumpsHistory")(function* (url: URL) {
                requestedUrls.push(url);
                const cursor = url.searchParams.get("cursor") ?? "";
                if (cursor === replaceRun.cursor) {
                  yield* Deferred.succeed(replaceStarted, undefined);
                  yield* Deferred.await(replaceReleased);
                  return makeHistoryPage(20, [replaceRun.expandedAnchor, replaceRun.mid.item], {
                    threadId: replaceThreadId,
                    messages: [replaceRun.mid.message],
                    deferredTurn: true,
                  });
                }
                const matchedIndex = runs.findIndex((run) => run.cursor === cursor);
                const matched = matchedIndex === -1 ? undefined : runs[matchedIndex];
                if (matched === undefined) return new Response("Not found", { status: 404 });
                if (matchedIndex === 0) {
                  yield* Deferred.succeed(run1Started, undefined);
                  yield* Deferred.await(run1Released);
                }
                if (matchedIndex === 2 && failRun3Once) {
                  failRun3Once = false;
                  return new Response("Unavailable", { status: 503 });
                }
                return makeHistoryPage(20, [matched.expandedAnchor, matched.mid.item], {
                  messages: [matched.mid.message],
                  deferredTurn: true,
                });
              }),
              initialItems: () => [{ kind: "synchronized" }],
              getTurnItem: (itemId) =>
                itemId === backgroundRunning.id ? backgroundCompleted : null,
            });
          },
        ),
        Story.Client.registerBearer(hostRef, { bearerToken: "deferred-jumps-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do(
          "targeted jump + concurrent reconcilePendingWork, 2-fold cap, 503 retry, and miss noop",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const controller = historyController(state);
                const stateRef = yield* openLiveThreadState(state, hostRef, THREAD_ID);
                yield* Queue.take(threadHost.subscriptions);

                // Targeted runId jump with concurrent reconcilePendingWork settling a running item mid-fetch.
                const jump1 = yield* controller
                  .loadEarlier(hostRef.environmentId, THREAD_ID, "msg-jump-1-mid", undefined, {
                    detach: true,
                    runId: runs[0]!.runId,
                  })
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(run1Started);
                expect((yield* SubscriptionRef.get(stateRef)).history.loading).toBe(true);

                yield* controller.reconcilePendingWork(hostRef.environmentId, THREAD_ID);
                const midJump = yield* SubscriptionRef.get(stateRef);
                expect(midJump.history.loading).toBe(true);
                expect(
                  Option.getOrThrow(midJump.data).turnItems.find(
                    (item) => item.id === backgroundRunning.id,
                  )?.status,
                ).toBe("completed");
                expect(threadHost.getTurnItemCalls).toEqual([backgroundRunning.id]);

                yield* Deferred.succeed(run1Released, undefined);
                expect(yield* Fiber.join(jump1)).toEqual({ _tag: "loaded" });
                expect(requestedUrls).toHaveLength(1);
                expect(requestedUrls[0]?.searchParams.get("view")).toBe("work");
                expect(requestedUrls[0]?.searchParams.get("cursor")).toBe("cursor-jump-1");
                expect(requestedUrls[0]?.searchParams.get("throughEntryId")).toBe(
                  "item-jump-1-anchor",
                );

                const afterRun1 = yield* SubscriptionRef.get(stateRef);
                expect(afterRun1.history.loading).toBe(false);
                expect(afterRun1.history.error).toBeNull();
                const afterRun1Projection = Option.getOrThrow(afterRun1.data);
                expect(
                  afterRun1Projection.visibleTurnItems
                    .slice(0, 3)
                    .map((row) => String(row.sourceItemId)),
                ).toEqual(["item-jump-1-anchor", "item-jump-1-mid", "item-jump-1-final"]);
                expect(
                  afterRun1Projection.messages.some((message) => message.id === "msg-jump-1-mid"),
                ).toBe(true);
                expect(afterRun1Projection.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();
                expect(
                  afterRun1Projection.turnItems.find((item) => item.id === backgroundRunning.id)
                    ?.status,
                ).toBe("completed");
                expect(
                  afterRun1Projection.visibleTurnItems.filter(
                    (row) => row.item.deferredWork?.deferredTurn === true,
                  ),
                ).toHaveLength(4);

                // Untargeted jump without runId caps at 2 folds (jump-5, jump-4), then 503 + retry on jump-3.
                const step1 = yield* controller.loadEarlier(
                  hostRef.environmentId,
                  THREAD_ID,
                  "msg-jump-3-mid",
                  undefined,
                  { detach: true },
                );
                expect(step1).toEqual({ _tag: "loaded" });
                expect(requestedUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
                  "cursor-jump-1",
                  "cursor-jump-5",
                  "cursor-jump-4",
                ]);
                const afterStep1 = yield* SubscriptionRef.get(stateRef);
                expect(afterStep1.history.loading).toBe(false);
                expect(
                  Option.getOrThrow(afterStep1.data).visibleTurnItems.filter(
                    (row) => row.item.deferredWork?.deferredTurn === true,
                  ),
                ).toHaveLength(2);

                const failed = yield* controller.loadEarlier(
                  hostRef.environmentId,
                  THREAD_ID,
                  "msg-jump-3-mid",
                  undefined,
                  { detach: true },
                );
                expect(failed._tag).toBe("error");

                const retried = yield* controller.loadEarlier(
                  hostRef.environmentId,
                  THREAD_ID,
                  "msg-jump-3-mid",
                  undefined,
                  { detach: true },
                );
                expect(retried).toEqual({ _tag: "loaded" });
                expect(requestedUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
                  "cursor-jump-1",
                  "cursor-jump-5",
                  "cursor-jump-4",
                  "cursor-jump-3",
                  "cursor-jump-3",
                ]);
                const afterRetry = Option.getOrThrow((yield* SubscriptionRef.get(stateRef)).data);
                expect(afterRetry.messages.some((message) => message.id === "msg-jump-3-mid")).toBe(
                  true,
                );
                expect(
                  afterRetry.visibleTurnItems.some(
                    (row) =>
                      row.sourceItemId === "item-jump-2-anchor" &&
                      row.item.deferredWork?.deferredTurn === true,
                  ),
                ).toBe(true);

                // Untargeted miss expands remaining jump-2 -> noop; repeat miss issues 0 extra fetches.
                expect(
                  yield* controller.loadEarlier(
                    hostRef.environmentId,
                    THREAD_ID,
                    "msg-does-not-exist",
                    undefined,
                    { detach: true },
                  ),
                ).toEqual({ _tag: "noop" });
                expect(requestedUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
                  "cursor-jump-1",
                  "cursor-jump-5",
                  "cursor-jump-4",
                  "cursor-jump-3",
                  "cursor-jump-3",
                  "cursor-jump-2",
                ]);
                const afterMiss = yield* SubscriptionRef.get(stateRef);
                expect(afterMiss.history.loading).toBe(false);
                expect(afterMiss.history.error).toBeNull();
                expect(
                  Option.getOrThrow(afterMiss.data).visibleTurnItems.some(
                    (row) => row.item.deferredWork?.deferredTurn === true,
                  ),
                ).toBe(false);

                expect(
                  yield* controller.loadEarlier(
                    hostRef.environmentId,
                    THREAD_ID,
                    "msg-does-not-exist",
                    undefined,
                    { detach: true },
                  ),
                ).toEqual({ _tag: "noop" });
                expect(requestedUrls).toHaveLength(6);
              }),
            ),
        ),
        Story.do(
          "abort an in-flight deferred jump cleanly when a replacement WS snapshot arrives",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const controller = historyController(state);
                const stateRef = yield* openLiveThreadState(state, hostRef, replaceThreadId);
                const subscription = yield* Queue.take(threadHost.subscriptions);

                const inFlight = yield* controller
                  .loadEarlier(
                    hostRef.environmentId,
                    replaceThreadId,
                    "msg-replace-mid",
                    undefined,
                    { detach: true },
                  )
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(replaceStarted);

                yield* Queue.offer(subscription.events, [
                  {
                    kind: "snapshot",
                    snapshotSequence: 25,
                    projection: replaceSnapshotProjection,
                  },
                ]);
                yield* Story.awaitRef(
                  stateRef,
                  (next) =>
                    Option.isSome(next.data) && next.data.value.visibleTurnItems.length === 1,
                );

                yield* Deferred.succeed(replaceReleased, undefined);
                expect(yield* Fiber.join(inFlight)).toEqual({ _tag: "noop" });
                const afterReplace = yield* SubscriptionRef.get(stateRef);
                expect(afterReplace.history.loading).toBe(false);
                expect(afterReplace.history.error).toBeNull();
                expect(Option.getOrThrow(afterReplace.data).visibleTurnItems).toHaveLength(1);
              }),
            ),
        ),
      );
    },
  );

  it.effect(
    "recovers from downgraded servers: reloads without deferTurns, pages off-window folds, ignores stale 404s, and resubscribes cleanly on sequence rewind",
    () => {
      const hostRef = Story.Host.define("env-downgraded-recovery", {
        label: "Downgraded Recovery Host",
        httpBaseUrl: "https://downgraded-recovery.example.test",
      });

      const story = Story.make({ name: "downgraded-server-recovery", hosts: [hostRef] });

      return story(
        Story.Client.registerBearer(hostRef, { bearerToken: "downgraded-recovery-token" }),
        Story.Client.awaitConnected(hostRef),

        // 1. Reload without deferTurns=1, page off-window olderCursor, expand legacy fold, and omit deferTurns afterwards.
        Story.do(
          "reload without deferTurns, page off-window olderCursor, expand legacy fold, and omit deferTurns afterwards",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const threadId = ThreadId.make("thread-downgrade-window");
                const deferredCursor = makeCursor(threadId, {
                  si: "item-window-work-2",
                  p: 3,
                  dt: true,
                });
                const legacyCursor = makeCursor(threadId, { si: "item-window-work-2", p: 3 });
                const olderCursor = makeCursor(threadId, { si: "item-window-newer", p: 5 });

                const run = makeDeferredRun("window", 1, {
                  threadId,
                  cursor: deferredCursor,
                  legacyCursor,
                  itemCount: 3,
                  lastOrdinal: 3,
                  midOffset: 1,
                  finalOffset: 3,
                });
                const work2 = makeWorkItem("item-window-work-2", run.runId, 3, { threadId });
                const newerRunId = RunId.make("run-window-newer");
                const newerItem = makeWorkItem("item-window-newer", newerRunId, 5, { threadId });
                const newerReply = makeTurnMessage(
                  "item-window-newer-reply",
                  "msg-window-newer",
                  newerRunId,
                  6,
                  "Newer.",
                  threadId,
                );

                const initialProjection = makeDeferredProjection({
                  threadId,
                  messages: [run.final.message, newerReply.message],
                  turnItems: [run.anchor, run.final.item, newerItem, newerReply.item],
                });
                const reloadedProjection = makeDeferredProjection({
                  threadId,
                  messages: [newerReply.message],
                  turnItems: [newerItem, newerReply.item],
                });

                const boundedUrls: Array<URL> = [];
                const historyUrls: Array<URL> = [];
                installThreadHost(state.host(hostRef), {
                  bounded: (url) =>
                    Effect.sync(() => {
                      boundedUrls.push(url);
                      const withoutDeferTurns = url.searchParams.get("deferTurns") !== "1";
                      return makeBoundedResponse(
                        40,
                        withoutDeferTurns ? reloadedProjection : initialProjection,
                        6,
                        {
                          historyCursor: withoutDeferTurns ? olderCursor : null,
                          hasMoreHistory: withoutDeferTurns,
                        },
                      );
                    }),
                  history: (url) =>
                    Effect.sync(() => {
                      historyUrls.push(url);
                      const cursor = url.searchParams.get("cursor");
                      if (cursor === deferredCursor || cursor === legacyCursor) {
                        return makeHistoryPage(40, [run.expandedAnchor, work2], { threadId });
                      }
                      if (cursor === olderCursor) {
                        return makeHistoryPage(
                          40,
                          [run.legacyAnchor!, run.mid.item, run.final.item],
                          {
                            threadId,
                            messages: [run.mid.message, run.final.message],
                            nextCursor: "earlier-cursor",
                            hasMoreHistory: true,
                          },
                        );
                      }
                      return makeHistoryPage(40, [], { threadId });
                    }),
                  initialItems: () => [{ kind: "synchronized" }],
                });

                const controller = historyController(state);
                const stateRef = yield* openLiveThreadState(state, hostRef, threadId);

                expect(
                  yield* controller.loadEarlier(
                    hostRef.environmentId,
                    threadId,
                    undefined,
                    run.anchorId,
                  ),
                ).toEqual({ _tag: "loaded" });
                expect(boundedUrls.map((url) => url.searchParams.get("deferTurns"))).toEqual([
                  "1",
                  null,
                ]);
                expect(historyUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
                  deferredCursor,
                  olderCursor,
                  legacyCursor,
                ]);

                const afterExpand = Option.getOrThrow((yield* SubscriptionRef.get(stateRef)).data);
                expect(afterExpand.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual(
                  [
                    "item-window-anchor",
                    "item-window-mid",
                    "item-window-work-2",
                    "item-window-final",
                    "item-window-newer",
                    "item-window-newer-reply",
                  ],
                );
                expect(afterExpand.messages.map((message) => String(message.id))).toEqual([
                  "msg-window-mid",
                  "msg-window-final",
                  "msg-window-newer",
                ]);
                expect(afterExpand.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();

                expect(yield* controller.loadEarlier(hostRef.environmentId, threadId)).toEqual({
                  _tag: "loaded",
                });
                expect(historyUrls.at(-1)?.searchParams.get("cursor")).toBe("earlier-cursor");
                expect(historyUrls.at(-1)?.searchParams.get("deferTurns")).toBeNull();
              }),
            ),
        ),

        // 2. Stale downgrade-reload 404 ignored after a newer WS snapshot replaced the thread.
        Story.do(
          "ignore stale downgrade-reload 404 after a newer WS snapshot replaces the thread",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const threadId = ThreadId.make("thread-downgrade-stale-404");
                const run = makeDeferredRun("stale404", 1, {
                  threadId,
                  itemCount: 2,
                  lastOrdinal: 2,
                  finalOffset: 2,
                });
                const restored = makeTurnMessage(
                  "item-stale404-restored",
                  "msg-stale404-restored",
                  run.runId,
                  4,
                  "Restored.",
                  threadId,
                );
                const initialProjection = makeDeferredProjection({
                  threadId,
                  messages: [run.final.message],
                  turnItems: [run.anchor, run.final.item],
                });
                const restoredProjection = makeDeferredProjection({
                  threadId,
                  messages: [restored.message],
                  turnItems: [restored.item],
                });

                const reloadStarted = Deferred.makeUnsafe<void>();
                const releaseReload = Deferred.makeUnsafe<void>();
                const threadHost = installThreadHost(state.host(hostRef), {
                  bounded: Effect.fn("stale404Bounded")(function* (url: URL) {
                    if (url.searchParams.get("deferTurns") !== "1") {
                      yield* Deferred.succeed(reloadStarted, undefined);
                      yield* Deferred.await(releaseReload);
                      return Response.json(
                        {
                          _tag: "EnvironmentResourceNotFoundError",
                          code: "not_found",
                          reason: "thread_not_found",
                          traceId: "trace-stale-downgrade-404",
                        },
                        { status: 404 },
                      );
                    }
                    return makeBoundedResponse(50, initialProjection, 3);
                  }),
                  history: () =>
                    Effect.succeed(makeHistoryPage(50, [run.expandedAnchor], { threadId })),
                  initialItems: () => [{ kind: "synchronized" }],
                });

                const controller = historyController(state);
                const stateRef = yield* openLiveThreadState(state, hostRef, threadId);
                const subscription = yield* Queue.take(threadHost.subscriptions);

                const expand = yield* controller
                  .loadEarlier(hostRef.environmentId, threadId, undefined, run.anchorId)
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(reloadStarted);

                yield* Queue.offer(subscription.events, [
                  { kind: "snapshot", snapshotSequence: 51, projection: restoredProjection },
                ]);
                yield* Story.awaitRef(stateRef, (next) =>
                  Option.exists(next.data, (thread) =>
                    thread.turnItems.some((item) => item.id === restored.item.id),
                  ),
                );

                yield* Deferred.succeed(releaseReload, undefined);
                expect(yield* Fiber.join(expand)).toEqual({ _tag: "noop" });

                const after = yield* SubscriptionRef.get(stateRef);
                expect(after.status).not.toBe("deleted");
                expect(
                  Option.getOrThrow(after.data).turnItems.map((item) => String(item.id)),
                ).toEqual(["item-stale404-restored"]);
                expect(state.storage.counters.threadRemoves).toBe(0);
              }),
            ),
        ),

        // 3. applyLock sequence rewind invalidates prior stream attempt & replays 11..13 + live 14.
        Story.do(
          "invalidate prior stream attempt on applyLock sequence rewind, replay 11..13, and receive live 14",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const threadId = ThreadId.make("thread-downgrade-rewind");
                const run = makeDeferredRun("rewind", 1, {
                  threadId,
                  itemCount: 3,
                  lastOrdinal: 3,
                  midOffset: 1,
                  finalOffset: 3,
                });
                const backgroundRunning1 = makeWorkItem("item-rewind-bg-1", run.runId, 5, {
                  threadId,
                  status: "running",
                });
                const backgroundCompleted1 = makeWorkItem("item-rewind-bg-1", run.runId, 5, {
                  threadId,
                });
                const backgroundRunning2 = makeWorkItem("item-rewind-bg-2", run.runId, 6, {
                  threadId,
                  status: "running",
                });
                // An active run suppresses cache persistence so reconcilePendingWork calls loadThread under applyLock.
                const activeRuns = makeActiveRun("run-rewind-active", threadId);

                const initialProjection = makeDeferredProjection({
                  threadId,
                  runs: activeRuns,
                  messages: [run.final.message],
                  turnItems: [run.anchor, run.final.item, backgroundRunning1, backgroundRunning2],
                });
                const reloadedProjection = makeDeferredProjection({
                  threadId,
                  runs: activeRuns,
                  messages: [run.mid.message, run.final.message],
                  turnItems: [
                    run.expandedAnchor,
                    run.mid.item,
                    run.final.item,
                    backgroundRunning1,
                    backgroundRunning2,
                  ],
                });

                const liveItemEvent = (
                  sequence: number,
                  itemId: string,
                  ordinal: number,
                ): OrchestrationV2ThreadStreamItem => ({
                  kind: "event",
                  sequence,
                  event: {
                    id: EventId.make(`event:rewind:${sequence}`),
                    type: "turn-item.updated",
                    threadId,
                    runId: run.runId,
                    nodeId: NodeId.make(`node:${run.runId}`),
                    occurredAt: v2Now,
                    payload: makeWorkItem(itemId, run.runId, ordinal, { threadId }),
                  },
                });
                const event11 = liveItemEvent(11, "item-rewind-live-11", 7);
                const event12 = liveItemEvent(12, "item-rewind-live-12", 8);
                const event13 = liveItemEvent(13, "item-rewind-live-13", 9);
                const event14 = liveItemEvent(14, "item-rewind-live-14", 10);
                const replayableEvents = [event11, event12, event13] as const;

                const lockHeld = Deferred.makeUnsafe<void>();
                const releaseLock = Deferred.makeUnsafe<void>();
                const reloadResolved = Deferred.makeUnsafe<void>();
                const event13Sent = Deferred.makeUnsafe<void>();

                let loadThreadCalls = 0;
                state.storage.beforeLoadThread = (_envId, loadedThreadId) => {
                  if (loadedThreadId !== threadId) return Effect.void;
                  loadThreadCalls += 1;
                  if (loadThreadCalls === 1) return Effect.void;
                  return Deferred.succeed(lockHeld, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseLock)),
                  );
                };
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    state.storage.beforeLoadThread = undefined;
                  }),
                );

                const threadHost = installThreadHost(state.host(hostRef), {
                  bounded: Effect.fn("rewindBounded")(function* (url: URL) {
                    if (url.searchParams.get("deferTurns") !== "1") {
                      yield* Deferred.succeed(reloadResolved, undefined);
                      return makeBoundedResponse(10, reloadedProjection, 6);
                    }
                    return makeBoundedResponse(10, initialProjection, 6);
                  }),
                  history: () =>
                    Effect.succeed(makeHistoryPage(10, [run.expandedAnchor], { threadId })),
                  getTurnItem: (itemId) =>
                    itemId === backgroundRunning1.id ? backgroundCompleted1 : backgroundRunning2,
                  initialItems: (input, attempt) => {
                    if (attempt === 1) return [{ kind: "synchronized" }];
                    const afterSequence = input.afterSequence ?? 0;
                    const replayed = replayableEvents.filter(
                      (item) => item.kind === "event" && item.sequence > afterSequence,
                    );
                    return [...replayed, { kind: "synchronized" as const }];
                  },
                  onBatchSent: (batch) =>
                    batch.some((item) => item.kind === "event" && item.sequence === 13)
                      ? Deferred.succeed(event13Sent, undefined).pipe(Effect.asVoid)
                      : Effect.void,
                });

                const controller = historyController(state);
                const stateRef = yield* openLiveThreadState(state, hostRef, threadId);
                const firstSub = yield* Queue.take(threadHost.subscriptions);
                yield* Story.awaitRef(stateRef, (next) => next.sequence === 10);

                yield* Queue.offer(firstSub.events, [event11]);
                yield* Queue.offer(firstSub.events, [event12]);
                yield* Story.awaitRef(stateRef, (next) => next.sequence === 12);

                const reconcile = yield* controller
                  .reconcilePendingWork(hostRef.environmentId, threadId)
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(lockHeld);

                const expand = yield* controller
                  .loadEarlier(hostRef.environmentId, threadId, undefined, run.anchorId)
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(reloadResolved);
                yield* flushMicrotasks;

                yield* Queue.offer(firstSub.events, [event13]);
                yield* Deferred.await(event13Sent);
                yield* flushMicrotasks;

                yield* Deferred.succeed(releaseLock, undefined);
                yield* Fiber.join(reconcile);
                expect(yield* Fiber.join(expand)).toEqual({ _tag: "loaded" });

                const secondSub = yield* Queue.take(threadHost.subscriptions);
                yield* Story.awaitRef(
                  stateRef,
                  (next) => next.status === "live" && next.sequence >= 13,
                );

                expect(threadHost.subscribeInputs).toHaveLength(2);
                expect(threadHost.subscribeInputs[0]?.afterSequence).toBe(10);
                expect(threadHost.subscribeInputs[0]?.acceptDeferredTurns).toBe(true);
                expect(threadHost.subscribeInputs[1]?.afterSequence).toBe(10);
                expect(threadHost.subscribeInputs[1]?.acceptDeferredTurns).toBeUndefined();

                const replayedIds = new Set(
                  Option.getOrThrow(
                    (yield* SubscriptionRef.get(stateRef)).data,
                  ).visibleTurnItems.map((row) => String(row.sourceItemId)),
                );
                expect(replayedIds.has("item-rewind-mid")).toBe(true);
                expect(replayedIds.has("item-rewind-live-11")).toBe(true);
                expect(replayedIds.has("item-rewind-live-12")).toBe(true);
                expect(replayedIds.has("item-rewind-live-13")).toBe(true);

                yield* Queue.offer(secondSub.events, [event14]);
                yield* Story.awaitRef(stateRef, (next) => next.sequence === 14);
                const afterLive = yield* SubscriptionRef.get(stateRef);
                expect(afterLive.status).toBe("live");
                expect(
                  Option.getOrThrow(afterLive.data).visibleTurnItems.some(
                    (row) => String(row.sourceItemId) === "item-rewind-live-14",
                  ),
                ).toBe(true);
              }),
            ),
        ),
      );
    },
  );
});
