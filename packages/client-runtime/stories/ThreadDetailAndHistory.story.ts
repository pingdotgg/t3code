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
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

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
const THREAD: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, title: "Cached thread" },
};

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

function makeCommandItem(
  id: string,
  runId: RunId,
  ordinal: number,
  deferredWork?: OrchestrationV2TurnItem["deferredWork"],
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: THREAD_ID,
    runId,
    nodeId: NodeId.make(`node:${runId}`),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: id,
    input: `echo ${id}`,
    exitCode: 0,
    startedAt: v2Now,
    completedAt: v2Now,
    updatedAt: v2Now,
    type: "command_execution",
    ...(deferredWork === undefined ? {} : { deferredWork }),
  };
}

function makeAssistantItem(
  id: string,
  messageId: string,
  runId: RunId,
  ordinal: number,
  text: string,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: THREAD_ID,
    runId,
    nodeId: NodeId.make(`node:${runId}`),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: v2Now,
    completedAt: v2Now,
    updatedAt: v2Now,
    type: "assistant_message",
    messageId: MessageId.make(messageId),
    text,
    streaming: false,
  };
}

function makeMessage(
  messageId: string,
  runId: RunId,
  text: string,
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(messageId),
    threadId: THREAD_ID,
    runId,
    nodeId: NodeId.make(`node:${runId}`),
    role: "assistant",
    text,
    attachments: [],
    streaming: false,
    createdAt: DateTime.makeUnsafe("2026-06-20T00:00:05.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:05.000Z"),
    createdBy: "agent",
    creationSource: "provider",
  };
}

function projectRows(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): Array<OrchestrationV2ProjectedTurnItem> {
  return items.map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: THREAD_ID,
    sourceItemId: item.id,
    item,
  }));
}

function observeAtomState(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<EnvironmentThreadState>,
  predicate: (state: EnvironmentThreadState) => boolean,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const observeRefState = Effect.fn("observeRefState")(function* (
  ref: SubscriptionRef.SubscriptionRef<EnvironmentThreadState>,
  predicate: (state: EnvironmentThreadState) => boolean,
) {
  const current = yield* SubscriptionRef.get(ref);
  if (predicate(current)) return current;
  return yield* SubscriptionRef.changes(ref).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
});

function currentAtomThread(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<EnvironmentThreadState>,
) {
  return Option.getOrThrow(registry.get(atom).data);
}

function boundedRequestCount(host: FakeHost): number {
  return host.httpRequests.filter((request) => request.pathname.endsWith("/bounded")).length;
}

const flushMicrotasks = Effect.gen(function* () {
  for (let i = 0; i < 6; i += 1) {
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

const installThreadStreamHandler = (
  host: FakeHost,
  options?: {
    readonly initialItems?: (
      input: OrchestrationV2SubscribeThreadInput,
      attemptNumber: number,
    ) => ReadonlyArray<OrchestrationV2ThreadStreamItem>;
  },
) => {
  const subscriptions = Effect.runSync(Queue.unbounded<ThreadSubscriptionHandle>());
  let opened = 0;
  let active = 0;

  host.setRpcHandler(
    ORCHESTRATION_V2_WS_METHODS.subscribeThread,
    ({ socket, request, interrupted }) =>
      Effect.gen(function* () {
        const input = decodeSubscribeThreadInput(request.payload);
        const events = yield* Queue.unbounded<ReadonlyArray<OrchestrationV2ThreadStreamItem>>();
        const closed = yield* Deferred.make<void>();
        opened += 1;
        const attemptNumber = opened;
        active += 1;

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Queue.offer(subscriptions, { input, events, interrupted, closed });
            const initial = options?.initialItems?.(input, attemptNumber) ?? [];
            if (initial.length > 0 && socket.readyState === FakeWebSocket.OPEN) {
              socket.sendChunk(request.id, encodeStreamItems(initial));
            }
            for (;;) {
              const batch = yield* Queue.take(events);
              if (socket.readyState !== FakeWebSocket.OPEN) return;
              if (batch.length > 0) {
                socket.sendChunk(request.id, encodeStreamItems(batch));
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
    counts: () => ({ opened, active }),
  };
};

interface PendingHistoryLoad {
  readonly cursor: string | null;
  readonly requestIndex: number;
  readonly response: Deferred.Deferred<OrchestrationV2ThreadHistoryPage>;
  readonly closed: Deferred.Deferred<void>;
}

const installDeferredHistoryHandler = (host: FakeHost) => {
  const loads = Effect.runSync(Queue.unbounded<PendingHistoryLoad>());

  host.setHttpPatternHandler(
    "thread-history",
    (pathname) => pathname.endsWith("/history"),
    ({ url }) =>
      Effect.gen(function* () {
        const response = yield* Deferred.make<OrchestrationV2ThreadHistoryPage>();
        const closed = yield* Deferred.make<void>();
        const requestIndex = host.httpRequests.length - 1;
        yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
        yield* Queue.offer(loads, {
          cursor: url.searchParams.get("cursor"),
          requestIndex,
          response,
          closed,
        });
        const page = yield* Deferred.await(response);
        return Response.json(encodeHistoryPage(page));
      }).pipe(Effect.scoped),
  );

  return loads;
};

describe("Spec: Thread Detail State, History Paging, and Deferred Turn Resolution", () => {
  it.effect(
    "keeps warm data and resumes a completed cursor without loading another snapshot",
    () => {
      const hostRef = Story.Host.define("env-thread-warm-retention", {
        label: "Warm Retention Host",
        httpBaseUrl: "https://thread-warm.example.test",
        serverConfig: {
          threadResumeCompletionMarker: true,
          threadSnapshotPagination: true,
        },
      });

      const story = Story.make({
        name: "thread-warm-retention",
        hosts: [hostRef],
        atomRegistryOptions: { defaultIdleTTL: 60_000, timeoutResolution: 1 },
      });

      let streamHarness!: ReturnType<typeof installThreadStreamHandler>;

      return story(
        Story.Host.configure(hostRef, "install bounded socket snapshot stream", (h) => {
          streamHarness = installThreadStreamHandler(h, {
            initialItems: (input) =>
              input.afterSequence === undefined
                ? [{ kind: "snapshot", snapshotSequence: 7, projection: THREAD }]
                : [],
          });
        }),
        Story.Client.registerBearer(hostRef, { bearerToken: "thread-warm-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do("mount, advance to seq 8, unmount, and warm remount from cursor 8", (state) =>
          Effect.gen(function* () {
            const h = state.host(hostRef);
            const atomRuntime = Atom.runtime(state.runtimeLayer());
            const raw = createEnvironmentThreadStateAtoms(atomRuntime);
            const details = createEnvironmentThreadDetailAtoms(raw.stateAtom);
            const ref = { environmentId: hostRef.environmentId, threadId: THREAD_ID };
            const stateAtom = details.stateAtom(ref);

            const unmount = state.atomRegistry.mount(stateAtom);
            const first = yield* Queue.take(streamHarness.subscriptions);
            expect(first.input.afterSequence).toBeUndefined();

            yield* Queue.offer(first.events, [
              {
                kind: "event",
                sequence: 8,
                event: {
                  id: EventId.make("metadata-1"),
                  type: "thread.metadata-updated",
                  threadId: THREAD_ID,
                  occurredAt: THREAD.thread.updatedAt,
                  payload: { ...THREAD.thread, title: "Retained title" },
                },
              },
              { kind: "synchronized" },
            ]);
            yield* observeAtomState(
              state.atomRegistry,
              stateAtom,
              (next) => next.status === "live",
            );
            const before = currentAtomThread(state.atomRegistry, stateAtom);
            expect(before.thread.title).toBe("Retained title");

            unmount();
            yield* Deferred.await(first.interrupted);
            yield* Deferred.await(first.closed);

            const remount = state.atomRegistry.mount(stateAtom);
            expect(currentAtomThread(state.atomRegistry, stateAtom)).toBe(before);
            const next = yield* Queue.take(streamHarness.subscriptions);
            expect(next.input.afterSequence).toBe(8);
            expect(boundedRequestCount(h)).toBe(0);
            expect(state.storage.counters.threadLoads).toBe(1);
            expect(streamHarness.counts()).toEqual({ opened: 2, active: 1 });

            remount();
            yield* Deferred.await(next.interrupted);
            yield* Deferred.await(next.closed);
            expect(streamHarness.counts()).toEqual({ opened: 2, active: 0 });
          }),
        ),
      );
    },
  );

  it.effect("cancels older-page work on unmount and permits it again on a warm return", () => {
    const hostRef = Story.Host.define("env-thread-cancel-history", {
      label: "Cancel History Host",
      httpBaseUrl: "https://thread-cancel.example.test",
      serverConfig: {
        threadResumeCompletionMarker: true,
        threadSnapshotPagination: true,
      },
    });

    const story = Story.make({
      name: "thread-cancel-older-history",
      hosts: [hostRef],
      atomRegistryOptions: { defaultIdleTTL: 60_000, timeoutResolution: 1 },
    });

    let streamHarness!: ReturnType<typeof installThreadStreamHandler>;
    let olderLoads!: Queue.Queue<PendingHistoryLoad>;

    return story(
      Story.Host.configure(
        hostRef,
        "install snapshot stream and deferred history endpoint",
        (h) => {
          streamHarness = installThreadStreamHandler(h, {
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
          });
          olderLoads = installDeferredHistoryHandler(h);
        },
      ),
      Story.Client.registerBearer(hostRef, { bearerToken: "thread-cancel-token" }),
      Story.Client.awaitConnected(hostRef),
      Story.do("abort in-flight history fetch on unmount and retry cleanly on remount", (state) =>
        Effect.gen(function* () {
          const h = state.host(hostRef);
          const controller = Context.get(
            state.runtimeContext(),
            ThreadHistoryController.ThreadHistoryController,
          );
          const atomRuntime = Atom.runtime(state.runtimeLayer());
          const raw = createEnvironmentThreadStateAtoms(atomRuntime);
          const details = createEnvironmentThreadDetailAtoms(raw.stateAtom);
          const ref = { environmentId: hostRef.environmentId, threadId: THREAD_ID };
          const stateAtom = details.stateAtom(ref);

          const unmount = state.atomRegistry.mount(stateAtom);
          const first = yield* Queue.take(streamHarness.subscriptions);
          yield* Queue.offer(first.events, [{ kind: "synchronized" }]);
          yield* observeAtomState(state.atomRegistry, stateAtom, (next) => next.status === "live");

          const loading = yield* controller
            .loadEarlier(hostRef.environmentId, THREAD_ID)
            .pipe(Effect.forkScoped);
          const older = yield* Queue.take(olderLoads);
          yield* observeAtomState(state.atomRegistry, stateAtom, (next) => next.history.loading);
          expect(state.atomRegistry.get(stateAtom).history.loading).toBe(true);

          unmount();
          yield* Deferred.await(first.interrupted);
          yield* Deferred.await(first.closed);
          yield* Deferred.await(older.closed);
          yield* Fiber.await(loading);
          expect(h.httpRequests[older.requestIndex]?.aborted).toBe(true);

          const remount = state.atomRegistry.mount(stateAtom);
          const next = yield* Queue.take(streamHarness.subscriptions);
          expect(state.atomRegistry.get(stateAtom).history.loading).toBe(false);

          const retrying = yield* controller
            .loadEarlier(hostRef.environmentId, THREAD_ID)
            .pipe(Effect.forkScoped);
          const retried = yield* Queue.take(olderLoads);
          expect(retried.cursor).toBe("older-1");
          expect(boundedRequestCount(h)).toBe(0);

          remount();
          yield* Deferred.await(next.interrupted);
          yield* Deferred.await(next.closed);
          yield* Deferred.await(retried.closed);
          yield* Fiber.await(retrying);
          expect(h.httpRequests[retried.requestIndex]?.aborted).toBe(true);
        }),
      ),
    );
  });

  it.effect("opens from the bounded socket snapshot without HTTP and merges older history", () => {
    const hostRef = Story.Host.define("env-thread-socket-snapshot", {
      label: "Socket Snapshot Host",
      httpBaseUrl: "https://thread-socket-snap.example.test",
      serverConfig: {
        threadResumeCompletionMarker: true,
        threadSnapshotPagination: true,
      },
    });

    const story = Story.make({
      name: "thread-bounded-socket-snapshot",
      hosts: [hostRef],
      atomRegistryOptions: { defaultIdleTTL: 60_000, timeoutResolution: 1 },
    });

    let streamHarness!: ReturnType<typeof installThreadStreamHandler>;
    let olderLoads!: Queue.Queue<PendingHistoryLoad>;

    return story(
      Story.Host.configure(hostRef, "install manual socket stream and history endpoint", (h) => {
        streamHarness = installThreadStreamHandler(h);
        olderLoads = installDeferredHistoryHandler(h);
      }),
      Story.Client.registerBearer(hostRef, { bearerToken: "thread-socket-token" }),
      Story.Client.awaitConnected(hostRef),
      Story.do("open live from socket snapshot and merge older history page", (state) =>
        Effect.gen(function* () {
          const h = state.host(hostRef);
          const controller = Context.get(
            state.runtimeContext(),
            ThreadHistoryController.ThreadHistoryController,
          );
          const atomRuntime = Atom.runtime(state.runtimeLayer());
          const raw = createEnvironmentThreadStateAtoms(atomRuntime);
          const details = createEnvironmentThreadDetailAtoms(raw.stateAtom);
          const ref = { environmentId: hostRef.environmentId, threadId: THREAD_ID };
          const stateAtom = details.stateAtom(ref);

          const unmount = state.atomRegistry.mount(stateAtom);
          const subscription = yield* Queue.take(streamHarness.subscriptions);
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
          yield* observeAtomState(
            state.atomRegistry,
            stateAtom,
            (next) => next.status === "live" && next.history.historyCursor === "socket-older-1",
          );

          const loading = yield* controller
            .loadEarlier(hostRef.environmentId, THREAD_ID)
            .pipe(Effect.forkScoped);
          const request = yield* Queue.take(olderLoads);
          expect(request.cursor).toBe("socket-older-1");

          const olderItem: OrchestrationV2TurnItem = {
            id: TurnItemId.make("socket-fallback-older-item"),
            type: "command_execution",
            threadId: THREAD_ID,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Earlier command",
            input: "pwd",
            output: "/workspace",
            exitCode: 0,
            startedAt: THREAD.thread.createdAt,
            completedAt: THREAD.thread.createdAt,
            updatedAt: THREAD.thread.createdAt,
          };
          yield* Deferred.succeed(request.response, {
            snapshotSequence: 12,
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
          });
          expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });

          const current = yield* observeAtomState(
            state.atomRegistry,
            stateAtom,
            (next) => next.history.expanded,
          );
          expect(
            Option.getOrThrow(current.data).visibleTurnItems.map((row) => row.sourceItemId),
          ).toEqual([olderItem.id]);
          expect(current.history).toMatchObject({
            historyCursor: null,
            hasMoreHistory: false,
            loading: false,
            error: null,
            expanded: true,
            latestLocalTurnOrdinal: 4,
          });
          expect(boundedRequestCount(h)).toBe(0);

          unmount();
          yield* Deferred.await(subscription.interrupted);
          yield* Deferred.await(subscription.closed);
        }),
      ),
    );
  });

  it.effect(
    "keeps snapshot boundaries and completion markers ordered inside a replay batch",
    () => {
      const hostRef = Story.Host.define("env-thread-replay-batch", {
        label: "Replay Batch Host",
        httpBaseUrl: "https://thread-batch.example.test",
        serverConfig: {
          threadResumeCompletionMarker: true,
          threadSnapshotPagination: true,
        },
      });

      const story = Story.make({
        name: "thread-replay-batch-ordering",
        hosts: [hostRef],
        atomRegistryOptions: { defaultIdleTTL: 60_000, timeoutResolution: 1 },
      });

      let streamHarness!: ReturnType<typeof installThreadStreamHandler>;

      return story(
        Story.Host.configure(hostRef, "install initial snapshot stream", (h) => {
          streamHarness = installThreadStreamHandler(h, {
            initialItems: (input) =>
              input.afterSequence === undefined
                ? [{ kind: "snapshot", snapshotSequence: 7, projection: THREAD }]
                : [],
          });
        }),
        Story.Client.registerBearer(hostRef, { bearerToken: "thread-batch-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do("deliver mixed replay batch in one WS chunk and verify remount cursor", (state) =>
          Effect.gen(function* () {
            const atomRuntime = Atom.runtime(state.runtimeLayer());
            const raw = createEnvironmentThreadStateAtoms(atomRuntime);
            const details = createEnvironmentThreadDetailAtoms(raw.stateAtom);
            const ref = { environmentId: hostRef.environmentId, threadId: THREAD_ID };
            const stateAtom = details.stateAtom(ref);

            const unmount = state.atomRegistry.mount(stateAtom);
            const first = yield* Queue.take(streamHarness.subscriptions);

            const titleEvent = (
              sequence: number,
              value: string,
            ): OrchestrationV2ThreadStreamItem => ({
              kind: "event",
              sequence,
              event: {
                id: EventId.make(`batch-title-${sequence}`),
                type: "thread.metadata-updated",
                threadId: THREAD_ID,
                occurredAt: THREAD.thread.updatedAt,
                payload: { ...THREAD.thread, title: value },
              },
            });

            yield* Queue.offer(first.events, [
              titleEvent(8, "Before snapshot"),
              {
                kind: "snapshot",
                snapshotSequence: 20,
                projection: THREAD,
                historyCursor: "older-batch",
                hasMoreHistory: true,
                latestLocalTurnOrdinal: 10,
              },
              titleEvent(21, "After snapshot"),
              titleEvent(19, "Stale replay"),
              { kind: "synchronized" },
            ]);

            const live = yield* observeAtomState(
              state.atomRegistry,
              stateAtom,
              (next) => next.status === "live",
            );
            expect(Option.getOrThrow(live.data).thread.title).toBe("After snapshot");
            expect(live.history.historyCursor).toBe("older-batch");
            expect(live.history.latestLocalTurnOrdinal).toBe(10);

            unmount();
            yield* Deferred.await(first.interrupted);
            yield* Deferred.await(first.closed);

            const remount = state.atomRegistry.mount(stateAtom);
            const next = yield* Queue.take(streamHarness.subscriptions);
            expect(next.input.afterSequence).toBe(21);

            remount();
            yield* Deferred.await(next.interrupted);
            yield* Deferred.await(next.closed);
          }),
        ),
      );
    },
  );

  it.effect(
    "expands matching loaded deferredTurn anchors when hasMoreHistory is false and restores deferred messages",
    () => {
      const hostRef = Story.Host.define("env-deferred-turn-targeted", {
        label: "Deferred Turn Targeted Host",
        httpBaseUrl: "https://deferred-targeted.example.test",
      });

      const run1 = RunId.make("run-1");
      const run2 = RunId.make("run-2");
      const anchor1 = makeCommandItem("item-r1-anchor", run1, 1, {
        cursor: "cursor-r1",
        itemCount: 160,
        lastOrdinal: 160,
        deferredTurn: true,
      });
      const final1 = makeAssistantItem("item-r1-final", "msg-r1-final", run1, 161, "Run 1 done.");
      const anchor2 = makeCommandItem("item-r2-anchor", run2, 200, {
        cursor: "cursor-r2",
        itemCount: 160,
        lastOrdinal: 360,
        deferredTurn: true,
      });
      const final2 = makeAssistantItem("item-r2-final", "msg-r2-final", run2, 361, "Run 2 done.");
      const mid1Item = makeAssistantItem(
        "item-r1-mid",
        "msg-r1-mid",
        run1,
        80,
        "Deferred mid-turn note in run 1.",
      );
      const mid1Message = makeMessage("msg-r1-mid", run1, "Deferred mid-turn note in run 1.");
      const mid2Item = makeAssistantItem(
        "item-r2-mid",
        "msg-r2-mid",
        run2,
        280,
        "Deferred mid-turn note in run 2.",
      );
      const mid2Message = makeMessage("msg-r2-mid", run2, "Deferred mid-turn note in run 2.");

      const initialProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        messages: [
          makeMessage("msg-r1-final", run1, "Run 1 done."),
          makeMessage("msg-r2-final", run2, "Run 2 done."),
        ],
        turnItems: [anchor1, final1, anchor2, final2],
        visibleTurnItems: projectRows([anchor1, final1, anchor2, final2]),
      };

      const requestedUrls: Array<URL> = [];
      const story = Story.make({
        name: "deferred-turn-targeted-and-untargeted",
        hosts: [hostRef],
      });

      return story(
        Story.Host.configure(
          hostRef,
          "install bounded, history, and subscribeThread endpoints",
          (h) => {
            h.setHttpPatternHandler(
              "bounded",
              (pathname) => pathname.endsWith("/bounded"),
              () =>
                Effect.succeed(
                  Response.json(
                    encodeBoundedSnapshot({
                      snapshotSequence: 10,
                      projection: initialProjection,
                      historyCursor: null,
                      hasMoreHistory: false,
                      latestLocalTurnOrdinal: 361,
                    }),
                  ),
                ),
            );
            h.setHttpPatternHandler(
              "history",
              (pathname) => pathname.endsWith("/history"),
              ({ url }) =>
                Effect.sync(() => {
                  requestedUrls.push(url);
                  const cursor = url.searchParams.get("cursor");
                  if (cursor === "cursor-r1") {
                    return Response.json(
                      encodeHistoryPage({
                        snapshotSequence: 10,
                        items: projectRows([makeCommandItem("item-r1-anchor", run1, 1), mid1Item]),
                        messages: [mid1Message],
                        deferredTurn: true,
                        nextCursor: null,
                        hasMoreHistory: false,
                      }),
                    );
                  }
                  if (cursor === "cursor-r2") {
                    return Response.json(
                      encodeHistoryPage({
                        snapshotSequence: 10,
                        items: projectRows([
                          makeCommandItem("item-r2-anchor", run2, 200),
                          mid2Item,
                        ]),
                        messages: [mid2Message],
                        deferredTurn: true,
                        nextCursor: null,
                        hasMoreHistory: false,
                      }),
                    );
                  }
                  return new Response("Not found", { status: 404 });
                }),
            );
            installThreadStreamHandler(h, {
              initialItems: () => [{ kind: "synchronized" }],
            });
          },
        ),
        Story.Client.registerBearer(hostRef, { bearerToken: "deferred-targeted-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do("jump with runId then untargeted jump and repeat noop", (state) =>
          Effect.scoped(
            Effect.gen(function* () {
              const controller = yield* ThreadHistoryController.ThreadHistoryController;
              const stateRef = yield* state
                .registry()
                .run(hostRef.environmentId, makeEnvironmentThreadState(THREAD_ID));

              yield* observeRefState(
                stateRef,
                (next) => next.status === "live" && Option.isSome(next.data),
              );

              const foundResult = yield* controller.loadEarlier(
                hostRef.environmentId,
                THREAD_ID,
                "msg-r1-mid",
                undefined,
                { detach: true, runId: run1 },
              );
              expect(foundResult).toEqual({ _tag: "loaded" });
              expect(requestedUrls).toHaveLength(1);
              expect(requestedUrls[0]?.searchParams.get("view")).toBe("work");
              expect(requestedUrls[0]?.searchParams.get("cursor")).toBe("cursor-r1");
              expect(requestedUrls[0]?.searchParams.get("throughEntryId")).toBe("item-r1-anchor");

              const afterRun1 = yield* SubscriptionRef.get(stateRef);
              expect(afterRun1.history.loading).toBe(false);
              expect(afterRun1.history.error).toBeNull();
              const projection1 = Option.getOrThrow(afterRun1.data);
              expect(projection1.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual([
                "item-r1-anchor",
                "item-r1-mid",
                "item-r1-final",
                "item-r2-anchor",
                "item-r2-final",
              ]);
              expect(projection1.messages.map((message) => String(message.id))).toEqual([
                "msg-r1-mid",
                "msg-r1-final",
                "msg-r2-final",
              ]);
              expect(projection1.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();
              expect(projection1.visibleTurnItems[3]?.item.deferredWork?.deferredTurn).toBe(true);

              const missingResult = yield* controller.loadEarlier(
                hostRef.environmentId,
                THREAD_ID,
                "msg-does-not-exist",
                undefined,
                { detach: true },
              );
              expect(missingResult).toEqual({ _tag: "noop" });
              expect(requestedUrls).toHaveLength(2);
              expect(requestedUrls[1]?.searchParams.get("cursor")).toBe("cursor-r2");

              const afterMiss = yield* SubscriptionRef.get(stateRef);
              expect(afterMiss.history.loading).toBe(false);
              expect(afterMiss.history.error).toBeNull();
              expect(
                Option.getOrThrow(afterMiss.data).visibleTurnItems.some(
                  (row) => row.item.deferredWork?.deferredTurn === true,
                ),
              ).toBe(false);

              const secondMiss = yield* controller.loadEarlier(
                hostRef.environmentId,
                THREAD_ID,
                "msg-does-not-exist",
                undefined,
                { detach: true },
              );
              expect(secondMiss).toEqual({ _tag: "noop" });
              expect(requestedUrls).toHaveLength(2);
            }).pipe(Effect.provide(state.runtimeContext())),
          ),
        ),
      );
    },
  );

  it.effect(
    "bounds untargeted jumps without runId, handles transient retry, and aborts cleanly on replacement snapshot",
    () => {
      const hostRef = Story.Host.define("env-deferred-turn-bounded", {
        label: "Deferred Turn Bounded Host",
        httpBaseUrl: "https://deferred-bounded.example.test",
      });

      const runs = [1, 2, 3, 4].map((index) => {
        const runId = RunId.make(`run-b-${index}`);
        const baseOrdinal = index * 200;
        const anchor = makeCommandItem(`item-b${index}-anchor`, runId, baseOrdinal, {
          cursor: `cursor-b${index}`,
          itemCount: 160,
          lastOrdinal: baseOrdinal + 159,
          deferredTurn: true,
        });
        const midItem = makeAssistantItem(
          `item-b${index}-mid`,
          `msg-b${index}-mid`,
          runId,
          baseOrdinal + 80,
          `Mid note ${index}`,
        );
        const midMessage = makeMessage(`msg-b${index}-mid`, runId, `Mid note ${index}`);
        const finalItem = makeAssistantItem(
          `item-b${index}-final`,
          `msg-b${index}-final`,
          runId,
          baseOrdinal + 160,
          `Final ${index}`,
        );
        const finalMessage = makeMessage(`msg-b${index}-final`, runId, `Final ${index}`);
        return { index, runId, anchor, midItem, midMessage, finalItem, finalMessage };
      });

      const initialProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        messages: runs.map((run) => run.finalMessage),
        turnItems: runs.flatMap((run) => [run.anchor, run.finalItem]),
        visibleTurnItems: projectRows(runs.flatMap((run) => [run.anchor, run.finalItem])),
      };
      const replacementProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        messages: [runs[3]!.finalMessage],
        turnItems: [runs[3]!.finalItem],
        visibleTurnItems: projectRows([runs[3]!.finalItem]),
      };

      const requestedCursors: Array<string> = [];
      let failRun2Once = true;
      const run1Started = Deferred.makeUnsafe<void>();
      const run1Released = Deferred.makeUnsafe<void>();
      let streamHarness!: ReturnType<typeof installThreadStreamHandler>;

      const story = Story.make({
        name: "deferred-turn-bounded-retry-replace",
        hosts: [hostRef],
      });

      return story(
        Story.Host.configure(hostRef, "install bounded, flaky history, and live WS stream", (h) => {
          h.setHttpPatternHandler(
            "bounded",
            (pathname) => pathname.endsWith("/bounded"),
            () =>
              Effect.succeed(
                Response.json(
                  encodeBoundedSnapshot({
                    snapshotSequence: 20,
                    projection: initialProjection,
                    historyCursor: null,
                    hasMoreHistory: false,
                    latestLocalTurnOrdinal: 960,
                  }),
                ),
              ),
          );
          h.setHttpPatternHandler(
            "history",
            (pathname) => pathname.endsWith("/history"),
            ({ url }) =>
              Effect.gen(function* () {
                const cursor = url.searchParams.get("cursor") ?? "";
                requestedCursors.push(cursor);
                const matched = runs.find((run) => `cursor-b${run.index}` === cursor);
                if (!matched) {
                  return new Response("Not found", { status: 404 });
                }
                if (matched.index === 2 && failRun2Once) {
                  failRun2Once = false;
                  return new Response("Unavailable", { status: 503 });
                }
                if (matched.index === 1) {
                  yield* Deferred.succeed(run1Started, undefined);
                  yield* Deferred.await(run1Released);
                }
                return Response.json(
                  encodeHistoryPage({
                    snapshotSequence: 20,
                    items: projectRows([
                      makeCommandItem(matched.anchor.id, matched.runId, matched.anchor.ordinal),
                      matched.midItem,
                    ]),
                    messages: [matched.midMessage],
                    deferredTurn: true,
                    nextCursor: null,
                    hasMoreHistory: false,
                  }),
                );
              }),
          );
          streamHarness = installThreadStreamHandler(h, {
            initialItems: () => [{ kind: "synchronized" }],
          });
        }),
        Story.Client.registerBearer(hostRef, { bearerToken: "deferred-bounded-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do("exercise bounded expansion, 503 retry, and replacement snapshot abort", (state) =>
          Effect.scoped(
            Effect.gen(function* () {
              const controller = yield* ThreadHistoryController.ThreadHistoryController;
              const stateRef = yield* state
                .registry()
                .run(hostRef.environmentId, makeEnvironmentThreadState(THREAD_ID));
              const subscription = yield* Queue.take(streamHarness.subscriptions);

              yield* observeRefState(
                stateRef,
                (next) => next.status === "live" && Option.isSome(next.data),
              );

              const step1 = yield* controller.loadEarlier(
                hostRef.environmentId,
                THREAD_ID,
                "msg-b2-mid",
                undefined,
                { detach: true },
              );
              expect(step1).toEqual({ _tag: "loaded" });
              expect(requestedCursors).toEqual(["cursor-b4", "cursor-b3"]);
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
                "msg-b2-mid",
                undefined,
                { detach: true },
              );
              expect(failed._tag).toBe("error");
              expect(requestedCursors).toEqual(["cursor-b4", "cursor-b3", "cursor-b2"]);

              const retried = yield* controller.loadEarlier(
                hostRef.environmentId,
                THREAD_ID,
                "msg-b2-mid",
                undefined,
                { detach: true },
              );
              expect(retried).toEqual({ _tag: "loaded" });
              expect(requestedCursors).toEqual([
                "cursor-b4",
                "cursor-b3",
                "cursor-b2",
                "cursor-b2",
              ]);
              const afterRetry = yield* SubscriptionRef.get(stateRef);
              expect(
                Option.getOrThrow(afterRetry.data).messages.some((m) => m.id === "msg-b2-mid"),
              ).toBe(true);
              expect(
                Option.getOrThrow(afterRetry.data).visibleTurnItems.some(
                  (row) =>
                    row.sourceItemId === "item-b1-anchor" &&
                    row.item.deferredWork?.deferredTurn === true,
                ),
              ).toBe(true);

              const inFlight = yield* controller
                .loadEarlier(hostRef.environmentId, THREAD_ID, "msg-b1-mid", undefined, {
                  detach: true,
                })
                .pipe(Effect.forkScoped);
              yield* Deferred.await(run1Started);

              yield* Queue.offer(subscription.events, [
                {
                  kind: "snapshot",
                  snapshotSequence: 25,
                  projection: replacementProjection,
                },
              ]);
              yield* observeRefState(
                stateRef,
                (next) => Option.isSome(next.data) && next.data.value.visibleTurnItems.length === 1,
              );

              yield* Deferred.succeed(run1Released, undefined);
              const replacedResult = yield* Fiber.join(inFlight);
              expect(replacedResult).toEqual({ _tag: "noop" });
              const afterReplace = yield* SubscriptionRef.get(stateRef);
              expect(afterReplace.history.loading).toBe(false);
              expect(afterReplace.history.error).toBeNull();
              expect(Option.getOrThrow(afterReplace.data).visibleTurnItems).toHaveLength(1);
            }).pipe(Effect.provide(state.runtimeContext())),
          ),
        ),
      );
    },
  );

  it.effect(
    "completes an in-flight deferredTurn jump cleanly when reconcilePendingWork settles active items mid-fetch",
    () => {
      const hostRef = Story.Host.define("env-deferred-turn-reconcile", {
        label: "Deferred Turn Reconcile Host",
        httpBaseUrl: "https://deferred-reconcile.example.test",
      });

      const run1 = RunId.make("run-reconcile-1");
      const anchor = makeCommandItem("item-rec-anchor", run1, 1, {
        cursor: "cursor-rec-1",
        itemCount: 160,
        lastOrdinal: 160,
        deferredTurn: true,
      });
      const finalItem = makeAssistantItem(
        "item-rec-final",
        "msg-rec-final",
        run1,
        161,
        "Run 1 done.",
      );
      const runningBackground: OrchestrationV2TurnItem = {
        ...makeCommandItem("item-bg-running", run1, 162),
        status: "running",
        completedAt: null,
      };
      const settledBackground = makeCommandItem("item-bg-running", run1, 162);
      const midItem = makeAssistantItem(
        "item-rec-mid",
        "msg-rec-mid",
        run1,
        80,
        "Deferred mid-turn note.",
      );
      const midMessage = makeMessage("msg-rec-mid", run1, "Deferred mid-turn note.");

      const initialProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        messages: [makeMessage("msg-rec-final", run1, "Run 1 done.")],
        turnItems: [anchor, finalItem, runningBackground],
        visibleTurnItems: projectRows([anchor, finalItem, runningBackground]),
      };

      const requestedCursors: Array<string | null> = [];
      const getTurnItemCalls: Array<TurnItemId> = [];
      const fetchStarted = Deferred.makeUnsafe<void>();
      const releaseFetch = Deferred.makeUnsafe<void>();

      const story = Story.make({
        name: "deferred-turn-concurrent-reconcile",
        hosts: [hostRef],
      });

      return story(
        Story.Host.configure(
          hostRef,
          "install bounded, gated history, and getTurnItem RPC",
          (h) => {
            h.setHttpPatternHandler(
              "bounded",
              (pathname) => pathname.endsWith("/bounded"),
              () =>
                Effect.succeed(
                  Response.json(
                    encodeBoundedSnapshot({
                      snapshotSequence: 30,
                      projection: initialProjection,
                      historyCursor: null,
                      hasMoreHistory: false,
                      latestLocalTurnOrdinal: 162,
                    }),
                  ),
                ),
            );
            h.setHttpPatternHandler(
              "history",
              (pathname) => pathname.endsWith("/history"),
              ({ url }) =>
                Effect.gen(function* () {
                  requestedCursors.push(url.searchParams.get("cursor"));
                  yield* Deferred.succeed(fetchStarted, undefined);
                  yield* Deferred.await(releaseFetch);
                  return Response.json(
                    encodeHistoryPage({
                      snapshotSequence: 30,
                      items: projectRows([makeCommandItem("item-rec-anchor", run1, 1), midItem]),
                      messages: [midMessage],
                      deferredTurn: true,
                      nextCursor: null,
                      hasMoreHistory: false,
                    }),
                  );
                }),
            );
            installThreadStreamHandler(h, {
              initialItems: () => [{ kind: "synchronized" }],
            });
            h.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.getTurnItem, ({ socket, request }) =>
              Effect.sync(() => {
                const input = decodeGetTurnItemInput(request.payload);
                getTurnItemCalls.push(input.itemId);
                socket.sendExitSuccess(
                  request.id,
                  encodeGetTurnItemResult({
                    item:
                      input.itemId === TurnItemId.make("item-bg-running")
                        ? settledBackground
                        : null,
                  }),
                );
              }),
            );
          },
        ),
        Story.Client.registerBearer(hostRef, { bearerToken: "deferred-reconcile-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do("reconcile pending work mid-jump and verify jump completes unblocked", (state) =>
          Effect.scoped(
            Effect.gen(function* () {
              const controller = yield* ThreadHistoryController.ThreadHistoryController;
              const stateRef = yield* state
                .registry()
                .run(hostRef.environmentId, makeEnvironmentThreadState(THREAD_ID));

              yield* observeRefState(
                stateRef,
                (next) => next.status === "live" && Option.isSome(next.data),
              );

              const jump = yield* controller
                .loadEarlier(hostRef.environmentId, THREAD_ID, "msg-rec-mid", undefined, {
                  detach: true,
                  runId: run1,
                })
                .pipe(Effect.forkScoped);
              yield* Deferred.await(fetchStarted);
              expect((yield* SubscriptionRef.get(stateRef)).history.loading).toBe(true);

              yield* controller.reconcilePendingWork(hostRef.environmentId, THREAD_ID);
              const midJump = yield* SubscriptionRef.get(stateRef);
              expect(midJump.history.loading).toBe(true);
              expect(
                Option.getOrThrow(midJump.data).turnItems.find(
                  (item) => item.id === TurnItemId.make("item-bg-running"),
                )?.status,
              ).toBe("completed");
              expect(getTurnItemCalls).toEqual([TurnItemId.make("item-bg-running")]);

              yield* Deferred.succeed(releaseFetch, undefined);
              expect(yield* Fiber.join(jump)).toEqual({ _tag: "loaded" });
              expect(requestedCursors).toEqual(["cursor-rec-1"]);

              const afterJump = yield* SubscriptionRef.get(stateRef);
              expect(afterJump.history.loading).toBe(false);
              expect(afterJump.history.error).toBeNull();
              const projection = Option.getOrThrow(afterJump.data);
              expect(projection.messages.some((message) => message.id === "msg-rec-mid")).toBe(
                true,
              );
              expect(
                projection.turnItems.find((item) => item.id === TurnItemId.make("item-bg-running"))
                  ?.status,
              ).toBe("completed");

              const followUp = yield* controller.loadEarlier(
                hostRef.environmentId,
                THREAD_ID,
                "msg-absent",
                undefined,
                { detach: true },
              );
              expect(followUp).toEqual({ _tag: "noop" });
            }).pipe(Effect.provide(state.runtimeContext())),
          ),
        ),
      );
    },
  );

  it.effect(
    "reloads the bounded snapshot without deferTurns when a downgraded server ignores deferred-turn work expansion",
    () => {
      const hostRef = Story.Host.define("env-deferred-turn-downgrade", {
        label: "Downgraded Server Host",
        httpBaseUrl: "https://deferred-downgrade.example.test",
      });

      const run1 = RunId.make("run-downgrade-1");
      const dtCursor = Buffer.from(
        JSON.stringify({
          v: 1,
          seq: 0,
          st: String(THREAD_ID),
          si: "item-dg-work-2",
          p: 3,
          inclusive: true,
          dt: true,
        }),
        "utf8",
      ).toString("base64url");
      const legacyCursor = Buffer.from(
        JSON.stringify({
          v: 1,
          seq: 0,
          st: String(THREAD_ID),
          si: "item-dg-work-2",
          p: 3,
          inclusive: true,
        }),
        "utf8",
      ).toString("base64url");

      const dtAnchor = makeCommandItem("item-dg-anchor", run1, 1, {
        cursor: dtCursor,
        itemCount: 3,
        lastOrdinal: 3,
        deferredTurn: true,
      });
      const legacyAnchor = makeCommandItem("item-dg-anchor", run1, 1, {
        cursor: legacyCursor,
        itemCount: 2,
        lastOrdinal: 3,
      });
      const midItem = makeAssistantItem(
        "item-dg-mid",
        "msg-dg-mid",
        run1,
        2,
        "Mid-turn reply omitted under deferTurns.",
      );
      const midMessage = makeMessage(
        "msg-dg-mid",
        run1,
        "Mid-turn reply omitted under deferTurns.",
      );
      const work2 = makeCommandItem("item-dg-work-2", run1, 3);
      const finalItem = makeAssistantItem("item-dg-final", "msg-dg-final", run1, 4, "Done.");
      const finalMessage = makeMessage("msg-dg-final", run1, "Done.");

      const initialProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        messages: [finalMessage],
        turnItems: [dtAnchor, finalItem],
        visibleTurnItems: projectRows([dtAnchor, finalItem]),
      };
      const reloadedProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        messages: [midMessage, finalMessage],
        turnItems: [legacyAnchor, midItem, finalItem],
        visibleTurnItems: projectRows([legacyAnchor, midItem, finalItem]),
      };

      const boundedUrls: Array<URL> = [];
      const historyUrls: Array<URL> = [];

      const story = Story.make({
        name: "deferred-turn-downgrade-reload",
        hosts: [hostRef],
      });

      return story(
        Story.Host.configure(hostRef, "install downgraded bounded and history endpoints", (h) => {
          h.setHttpPatternHandler(
            "bounded",
            (pathname) => pathname.endsWith("/bounded"),
            ({ url }) =>
              Effect.sync(() => {
                boundedUrls.push(url);
                const withoutDeferTurns = url.searchParams.get("deferTurns") !== "1";
                return Response.json(
                  encodeBoundedSnapshot({
                    snapshotSequence: 40,
                    projection: withoutDeferTurns ? reloadedProjection : initialProjection,
                    historyCursor: "older-cursor",
                    hasMoreHistory: true,
                    latestLocalTurnOrdinal: 4,
                  }),
                );
              }),
          );
          h.setHttpPatternHandler(
            "history",
            (pathname) => pathname.endsWith("/history"),
            ({ url }) =>
              Effect.sync(() => {
                historyUrls.push(url);
                const cursor = url.searchParams.get("cursor");
                if (cursor === dtCursor || cursor === legacyCursor) {
                  return Response.json(
                    encodeHistoryPage({
                      snapshotSequence: 40,
                      items: projectRows([makeCommandItem("item-dg-anchor", run1, 1), work2]),
                      nextCursor: null,
                      hasMoreHistory: false,
                    }),
                  );
                }
                return Response.json(
                  encodeHistoryPage({
                    snapshotSequence: 40,
                    items: [],
                    nextCursor: null,
                    hasMoreHistory: false,
                  }),
                );
              }),
          );
          installThreadStreamHandler(h, {
            initialItems: () => [{ kind: "synchronized" }],
          });
        }),
        Story.Client.registerBearer(hostRef, { bearerToken: "deferred-downgrade-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do(
          "reload without deferTurns, expand legacy fold, and stop requesting deferTurns",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const controller = yield* ThreadHistoryController.ThreadHistoryController;
                const stateRef = yield* state
                  .registry()
                  .run(hostRef.environmentId, makeEnvironmentThreadState(THREAD_ID));

                yield* observeRefState(
                  stateRef,
                  (next) => next.status === "live" && Option.isSome(next.data),
                );

                const expanded = yield* controller.loadEarlier(
                  hostRef.environmentId,
                  THREAD_ID,
                  undefined,
                  "item-dg-anchor",
                );
                expect(expanded).toEqual({ _tag: "loaded" });
                expect(boundedUrls.map((url) => url.searchParams.get("deferTurns"))).toEqual([
                  "1",
                  null,
                ]);
                expect(historyUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
                  dtCursor,
                  legacyCursor,
                ]);

                const afterExpand = Option.getOrThrow((yield* SubscriptionRef.get(stateRef)).data);
                expect(afterExpand.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual(
                  ["item-dg-anchor", "item-dg-mid", "item-dg-work-2", "item-dg-final"],
                );
                expect(afterExpand.messages.map((message) => String(message.id))).toEqual([
                  "msg-dg-mid",
                  "msg-dg-final",
                ]);
                expect(afterExpand.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();

                const older = yield* controller.loadEarlier(hostRef.environmentId, THREAD_ID);
                expect(older).toEqual({ _tag: "loaded" });
                expect(historyUrls.at(-1)?.searchParams.get("deferTurns")).toBeNull();
              }).pipe(Effect.provide(state.runtimeContext())),
            ),
        ),
      );
    },
  );

  it.effect(
    "pages back through the requested fold when the downgrade reload leaves it outside the legacy window",
    () => {
      const hostRef = Story.Host.define("env-deferred-turn-dg-window", {
        label: "Downgrade Window Host",
        httpBaseUrl: "https://deferred-dg-window.example.test",
      });

      const run1 = RunId.make("run-dg-window-1");
      const run2 = RunId.make("run-dg-window-2");
      const cursorOf = (fields: Record<string, unknown>) =>
        Buffer.from(
          JSON.stringify({ v: 1, seq: 0, st: String(THREAD_ID), inclusive: true, ...fields }),
          "utf8",
        ).toString("base64url");
      const dtCursor = cursorOf({ si: "item-dgw-work-2", p: 3, dt: true });
      const legacyCursor = cursorOf({ si: "item-dgw-work-2", p: 3 });
      const olderCursor = cursorOf({ si: "item-dgw-newer", p: 5 });

      const dtAnchor = makeCommandItem("item-dgw-anchor", run1, 1, {
        cursor: dtCursor,
        itemCount: 3,
        lastOrdinal: 3,
        deferredTurn: true,
      });
      const legacyAnchor = makeCommandItem("item-dgw-anchor", run1, 1, {
        cursor: legacyCursor,
        itemCount: 2,
        lastOrdinal: 3,
      });
      const midItem = makeAssistantItem("item-dgw-mid", "msg-dgw-mid", run1, 2, "Mid reply.");
      const work2 = makeCommandItem("item-dgw-work-2", run1, 3);
      const finalItem = makeAssistantItem("item-dgw-final", "msg-dgw-final", run1, 4, "Done.");
      const newerItem = makeCommandItem("item-dgw-newer", run2, 5);
      const newerReply = makeAssistantItem(
        "item-dgw-newer-reply",
        "msg-dgw-newer",
        run2,
        6,
        "Newer.",
      );

      const initialProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        turnItems: [dtAnchor, finalItem, newerItem, newerReply],
        visibleTurnItems: projectRows([dtAnchor, finalItem, newerItem, newerReply]),
      };
      const reloadedProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        turnItems: [newerItem, newerReply],
        visibleTurnItems: projectRows([newerItem, newerReply]),
      };

      const historyCursors: Array<string | null> = [];
      const pageResponse = (
        items: ReadonlyArray<OrchestrationV2TurnItem>,
        hasMoreHistory = false,
      ) =>
        Response.json(
          encodeHistoryPage({
            snapshotSequence: 40,
            items: projectRows(items),
            nextCursor: null,
            hasMoreHistory,
          }),
        );

      const story = Story.make({
        name: "deferred-turn-downgrade-outside-window",
        hosts: [hostRef],
      });

      return story(
        Story.Host.configure(
          hostRef,
          "install narrow legacy bounded window and history pages",
          (h) => {
            h.setHttpPatternHandler(
              "bounded",
              (pathname) => pathname.endsWith("/bounded"),
              ({ url }) =>
                Effect.sync(() => {
                  const withoutDeferTurns = url.searchParams.get("deferTurns") !== "1";
                  return Response.json(
                    encodeBoundedSnapshot({
                      snapshotSequence: 40,
                      projection: withoutDeferTurns ? reloadedProjection : initialProjection,
                      historyCursor: withoutDeferTurns ? olderCursor : null,
                      hasMoreHistory: withoutDeferTurns,
                      latestLocalTurnOrdinal: 6,
                    }),
                  );
                }),
            );
            h.setHttpPatternHandler(
              "history",
              (pathname) => pathname.endsWith("/history"),
              ({ url }) =>
                Effect.sync(() => {
                  const cursor = url.searchParams.get("cursor");
                  historyCursors.push(cursor);
                  if (cursor === dtCursor || cursor === legacyCursor) {
                    return pageResponse([makeCommandItem("item-dgw-anchor", run1, 1), work2]);
                  }
                  if (cursor === olderCursor) {
                    return pageResponse([legacyAnchor, midItem, finalItem]);
                  }
                  return pageResponse([]);
                }),
            );
            installThreadStreamHandler(h, {
              initialItems: () => [{ kind: "synchronized" }],
            });
          },
        ),
        Story.Client.registerBearer(hostRef, { bearerToken: "deferred-dg-window-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do(
          "page backward through olderCursor to reach fold and expand legacy cursor",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const controller = yield* ThreadHistoryController.ThreadHistoryController;
                const stateRef = yield* state
                  .registry()
                  .run(hostRef.environmentId, makeEnvironmentThreadState(THREAD_ID));

                yield* observeRefState(
                  stateRef,
                  (next) => next.status === "live" && Option.isSome(next.data),
                );

                const expanded = yield* controller.loadEarlier(
                  hostRef.environmentId,
                  THREAD_ID,
                  undefined,
                  "item-dgw-anchor",
                );
                expect(expanded).toEqual({ _tag: "loaded" });
                expect(historyCursors).toEqual([dtCursor, olderCursor, legacyCursor]);

                const afterExpand = Option.getOrThrow((yield* SubscriptionRef.get(stateRef)).data);
                expect(afterExpand.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual(
                  [
                    "item-dgw-anchor",
                    "item-dgw-mid",
                    "item-dgw-work-2",
                    "item-dgw-final",
                    "item-dgw-newer",
                    "item-dgw-newer-reply",
                  ],
                );
                expect(afterExpand.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();
              }).pipe(Effect.provide(state.runtimeContext())),
            ),
        ),
      );
    },
  );

  it.effect(
    "ignores a stale downgrade-reload 404 after a newer snapshot replaced the thread",
    () => {
      const hostRef = Story.Host.define("env-deferred-turn-stale-404", {
        label: "Stale 404 Host",
        httpBaseUrl: "https://deferred-stale-404.example.test",
      });

      const run1 = RunId.make("run-stale-404-1");
      const dtAnchor = makeCommandItem("item-s404-anchor", run1, 1, {
        cursor: "cursor-s404-dt",
        itemCount: 2,
        lastOrdinal: 2,
        deferredTurn: true,
      });
      const finalItem = makeAssistantItem("item-s404-final", "msg-s404-final", run1, 3, "Done.");
      const initialProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        messages: [makeMessage("msg-s404-final", run1, "Done.")],
        turnItems: [dtAnchor, finalItem],
        visibleTurnItems: projectRows([dtAnchor, finalItem]),
      };
      const restoredItem = makeAssistantItem(
        "item-s404-restored",
        "msg-s404-restored",
        run1,
        4,
        "Restored.",
      );
      const restoredProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        messages: [makeMessage("msg-s404-restored", run1, "Restored.")],
        turnItems: [restoredItem],
        visibleTurnItems: projectRows([restoredItem]),
      };

      const reloadStarted = Deferred.makeUnsafe<void>();
      const releaseReload = Deferred.makeUnsafe<void>();
      let streamHarness!: ReturnType<typeof installThreadStreamHandler>;

      const story = Story.make({
        name: "deferred-turn-stale-downgrade-404",
        hosts: [hostRef],
      });

      return story(
        Story.Host.configure(
          hostRef,
          "install gated 404 bounded reload and live WS stream",
          (h) => {
            h.setHttpPatternHandler(
              "bounded",
              (pathname) => pathname.endsWith("/bounded"),
              ({ url }) =>
                Effect.gen(function* () {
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
                  return Response.json(
                    encodeBoundedSnapshot({
                      snapshotSequence: 50,
                      projection: initialProjection,
                      historyCursor: null,
                      hasMoreHistory: false,
                      latestLocalTurnOrdinal: 3,
                    }),
                  );
                }),
            );
            h.setHttpPatternHandler(
              "history",
              (pathname) => pathname.endsWith("/history"),
              () =>
                Effect.succeed(
                  Response.json(
                    encodeHistoryPage({
                      snapshotSequence: 50,
                      items: projectRows([makeCommandItem("item-s404-anchor", run1, 1)]),
                      nextCursor: null,
                      hasMoreHistory: false,
                    }),
                  ),
                ),
            );
            streamHarness = installThreadStreamHandler(h, {
              initialItems: () => [{ kind: "synchronized" }],
            });
          },
        ),
        Story.Client.registerBearer(hostRef, { bearerToken: "deferred-stale-404-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do(
          "deliver newer WS snapshot during downgrade reload and ignore stale 404",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const controller = yield* ThreadHistoryController.ThreadHistoryController;
                const stateRef = yield* state
                  .registry()
                  .run(hostRef.environmentId, makeEnvironmentThreadState(THREAD_ID));
                const subscription = yield* Queue.take(streamHarness.subscriptions);

                yield* observeRefState(
                  stateRef,
                  (next) => next.status === "live" && Option.isSome(next.data),
                );

                const expand = yield* controller
                  .loadEarlier(hostRef.environmentId, THREAD_ID, undefined, "item-s404-anchor")
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(reloadStarted);

                yield* Queue.offer(subscription.events, [
                  {
                    kind: "snapshot",
                    snapshotSequence: 51,
                    projection: restoredProjection,
                  },
                ]);
                yield* observeRefState(stateRef, (next) =>
                  Option.exists(next.data, (thread) =>
                    thread.turnItems.some((item) => item.id === restoredItem.id),
                  ),
                );

                yield* Deferred.succeed(releaseReload, undefined);
                expect(yield* Fiber.join(expand)).toEqual({ _tag: "noop" });

                const after = yield* SubscriptionRef.get(stateRef);
                expect(after.status).not.toBe("deleted");
                expect(
                  Option.getOrThrow(after.data).turnItems.map((item) => String(item.id)),
                ).toEqual(["item-s404-restored"]);
                expect(state.storage.counters.threadRemoves).toBe(0);
              }).pipe(Effect.provide(state.runtimeContext())),
            ),
        ),
      );
    },
  );

  it.effect(
    "invalidates the prior stream attempt when downgrade recovery rewinds lastSequence so a queued live batch cannot skip updates",
    () => {
      const hostRef = Story.Host.define("env-deferred-turn-rewind", {
        label: "Downgrade Rewind Host",
        httpBaseUrl: "https://deferred-rewind.example.test",
      });

      const run1 = RunId.make("run-dg-rewind-1");
      const dtAnchor = makeCommandItem("item-dgr-anchor", run1, 1, {
        cursor: "cursor-dgr-dt",
        itemCount: 3,
        lastOrdinal: 3,
        deferredTurn: true,
      });
      const anchorExpanded = makeCommandItem("item-dgr-anchor", run1, 1);
      const midItem = makeAssistantItem(
        "item-dgr-mid",
        "msg-dgr-mid",
        run1,
        2,
        "Mid-turn reply restored without deferTurns.",
      );
      const midMessage = makeMessage(
        "msg-dgr-mid",
        run1,
        "Mid-turn reply restored without deferTurns.",
      );
      const finalItem = makeAssistantItem("item-dgr-final", "msg-dgr-final", run1, 4, "Done.");
      const finalMessage = makeMessage("msg-dgr-final", run1, "Done.");
      const bgRunning1: OrchestrationV2TurnItem = {
        ...makeCommandItem("item-dgr-bg-1", run1, 5),
        status: "running",
        completedAt: null,
      };
      const bgCompleted1: OrchestrationV2TurnItem = {
        ...bgRunning1,
        status: "completed",
        completedAt: v2Now,
      };
      const bgRunning2: OrchestrationV2TurnItem = {
        ...makeCommandItem("item-dgr-bg-2", run1, 6),
        status: "running",
        completedAt: null,
      };

      // An active run suppresses cache persistence so reconcilePendingWork calls loadThread under applyLock.
      const activeRuns: OrchestrationV2ThreadProjection["runs"] = [
        {
          id: RunId.make("run-dg-rewind-active"),
          threadId: THREAD_ID,
          ordinal: 99,
          providerInstanceId: v2Projection.thread.providerInstanceId,
          modelSelection: v2Projection.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-dgr-user-active"),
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

      const initialProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        runs: activeRuns,
        messages: [finalMessage],
        turnItems: [dtAnchor, finalItem, bgRunning1, bgRunning2],
        visibleTurnItems: projectRows([dtAnchor, finalItem, bgRunning1, bgRunning2]),
      };
      const reloadedProjection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        runs: activeRuns,
        messages: [midMessage, finalMessage],
        turnItems: [anchorExpanded, midItem, finalItem, bgRunning1, bgRunning2],
        visibleTurnItems: projectRows([anchorExpanded, midItem, finalItem, bgRunning1, bgRunning2]),
      };

      const liveItemEvent = (
        sequence: number,
        itemId: string,
        ordinal: number,
      ): OrchestrationV2ThreadStreamItem => ({
        kind: "event",
        sequence,
        event: {
          id: EventId.make(`event:dgr:${sequence}`),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          runId: run1,
          nodeId: NodeId.make(`node:${run1}`),
          occurredAt: v2Now,
          payload: makeCommandItem(itemId, run1, ordinal),
        },
      });
      const event11 = liveItemEvent(11, "item-dgr-live-11", 7);
      const event12 = liveItemEvent(12, "item-dgr-live-12", 8);
      const event13 = liveItemEvent(13, "item-dgr-live-13", 9);
      const event14 = liveItemEvent(14, "item-dgr-live-14", 10);
      const replayableEvents = [event11, event12, event13] as const;

      const lockHeld = Deferred.makeUnsafe<void>();
      const releaseLock = Deferred.makeUnsafe<void>();
      const reloadResolved = Deferred.makeUnsafe<void>();
      const event13Sent = Deferred.makeUnsafe<void>();
      const resubscribed = Deferred.makeUnsafe<void>();
      const liveItems1 = Effect.runSync(
        Queue.unbounded<ReadonlyArray<OrchestrationV2ThreadStreamItem>>(),
      );
      const liveItems2 = Effect.runSync(
        Queue.unbounded<ReadonlyArray<OrchestrationV2ThreadStreamItem>>(),
      );
      const subscribeInputs: Array<OrchestrationV2SubscribeThreadInput> = [];

      const story = Story.make({
        name: "deferred-turn-downgrade-rewind-invalidates-attempt",
        hosts: [hostRef],
        seedStorage: (storage) => {
          let loadThreadCalls = 0;
          storage.beforeLoadThread = () => {
            loadThreadCalls += 1;
            if (loadThreadCalls === 1) return Effect.void;
            return Deferred.succeed(lockHeld, undefined).pipe(
              Effect.andThen(Deferred.await(releaseLock)),
            );
          };
        },
      });

      return story(
        Story.Host.configure(
          hostRef,
          "install bounded, history, getTurnItem, and replayable subscribeThread",
          (h) => {
            h.setHttpPatternHandler(
              "bounded",
              (pathname) => pathname.endsWith("/bounded"),
              ({ url }) =>
                Effect.gen(function* () {
                  if (url.searchParams.get("deferTurns") !== "1") {
                    yield* Deferred.succeed(reloadResolved, undefined);
                    return Response.json(
                      encodeBoundedSnapshot({
                        snapshotSequence: 10,
                        projection: reloadedProjection,
                        historyCursor: null,
                        hasMoreHistory: false,
                        latestLocalTurnOrdinal: 6,
                      }),
                    );
                  }
                  return Response.json(
                    encodeBoundedSnapshot({
                      snapshotSequence: 10,
                      projection: initialProjection,
                      historyCursor: null,
                      hasMoreHistory: false,
                      latestLocalTurnOrdinal: 6,
                    }),
                  );
                }),
            );
            h.setHttpPatternHandler(
              "history",
              (pathname) => pathname.endsWith("/history"),
              () =>
                Effect.succeed(
                  Response.json(
                    encodeHistoryPage({
                      snapshotSequence: 10,
                      items: projectRows([anchorExpanded]),
                      nextCursor: null,
                      hasMoreHistory: false,
                    }),
                  ),
                ),
            );
            h.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.getTurnItem, ({ socket, request }) =>
              Effect.sync(() => {
                const input = decodeGetTurnItemInput(request.payload);
                socket.sendExitSuccess(
                  request.id,
                  encodeGetTurnItemResult({
                    item: input.itemId === bgRunning1.id ? bgCompleted1 : bgRunning2,
                  }),
                );
              }),
            );
            h.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.subscribeThread, ({ socket, request }) =>
              Effect.gen(function* () {
                const input = decodeSubscribeThreadInput(request.payload);
                subscribeInputs.push(input);
                if (subscribeInputs.length === 1) {
                  socket.sendChunk(request.id, [encodeStreamItem({ kind: "synchronized" })]);
                  for (;;) {
                    const batch = yield* Queue.take(liveItems1);
                    if (socket.readyState !== FakeWebSocket.OPEN) return;
                    socket.sendChunk(request.id, encodeStreamItems(batch));
                    if (batch.some((item) => item.kind === "event" && item.sequence === 13)) {
                      yield* Deferred.succeed(event13Sent, undefined);
                    }
                  }
                }

                const afterSequence = input.afterSequence ?? 0;
                const replayed = replayableEvents.filter(
                  (item) => item.kind === "event" && item.sequence > afterSequence,
                );
                socket.sendChunk(
                  request.id,
                  encodeStreamItems([...replayed, { kind: "synchronized" as const }]),
                );
                yield* Deferred.succeed(resubscribed, undefined);
                for (;;) {
                  const batch = yield* Queue.take(liveItems2);
                  if (socket.readyState !== FakeWebSocket.OPEN) return;
                  socket.sendChunk(request.id, encodeStreamItems(batch));
                }
              }),
            );
          },
        ),
        Story.Client.registerBearer(hostRef, { bearerToken: "deferred-rewind-token" }),
        Story.Client.awaitConnected(hostRef),
        Story.do(
          "race downgrade reload and queued live batch behind applyLock, then verify clean replay and live event 14",
          (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const controller = yield* ThreadHistoryController.ThreadHistoryController;
                const stateRef = yield* state
                  .registry()
                  .run(hostRef.environmentId, makeEnvironmentThreadState(THREAD_ID));

                yield* observeRefState(
                  stateRef,
                  (next) => next.status === "live" && next.sequence === 10,
                );

                yield* Queue.offer(liveItems1, [event11]);
                yield* Queue.offer(liveItems1, [event12]);
                yield* observeRefState(stateRef, (next) => next.sequence === 12);

                const reconcile = yield* controller
                  .reconcilePendingWork(hostRef.environmentId, THREAD_ID)
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(lockHeld);

                const expand = yield* controller
                  .loadEarlier(hostRef.environmentId, THREAD_ID, undefined, "item-dgr-anchor")
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(reloadResolved);
                yield* flushMicrotasks;

                yield* Queue.offer(liveItems1, [event13]);
                yield* Deferred.await(event13Sent);
                yield* flushMicrotasks;

                yield* Deferred.succeed(releaseLock, undefined);
                yield* Fiber.join(reconcile);
                expect(yield* Fiber.join(expand)).toEqual({ _tag: "loaded" });

                yield* Deferred.await(resubscribed);
                yield* observeRefState(
                  stateRef,
                  (next) => next.status === "live" && next.sequence >= 13,
                );

                expect(subscribeInputs).toHaveLength(2);
                expect(subscribeInputs[0]?.afterSequence).toBe(10);
                expect(subscribeInputs[0]?.acceptDeferredTurns).toBe(true);
                expect(subscribeInputs[1]?.afterSequence).toBe(10);
                expect(subscribeInputs[1]?.acceptDeferredTurns).toBeUndefined();

                const afterReplay = Option.getOrThrow((yield* SubscriptionRef.get(stateRef)).data);
                const replayedIds = new Set(
                  afterReplay.visibleTurnItems.map((row) => String(row.sourceItemId)),
                );
                expect(replayedIds.has("item-dgr-mid")).toBe(true);
                expect(replayedIds.has("item-dgr-live-11")).toBe(true);
                expect(replayedIds.has("item-dgr-live-12")).toBe(true);
                expect(replayedIds.has("item-dgr-live-13")).toBe(true);

                yield* Queue.offer(liveItems2, [event14]);
                yield* observeRefState(stateRef, (next) => next.sequence === 14);
                const afterLive = yield* SubscriptionRef.get(stateRef);
                expect(afterLive.status).toBe("live");
                expect(
                  Option.getOrThrow(afterLive.data).visibleTurnItems.some(
                    (row) => String(row.sourceItemId) === "item-dgr-live-14",
                  ),
                ).toBe(true);
              }).pipe(Effect.provide(state.runtimeContext())),
            ),
        ),
      );
    },
  );
});
