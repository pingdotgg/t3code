import {
  EnvironmentId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadHistoryPage,
  RunId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcHttp from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { makeEnvironmentThreadState } from "./threads.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("env-deferred-turn"),
  label: "Deferred Turn Env",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const CONNECTED_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

const encodeHistoryPageJson = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);

const cacheStoreStub = Persistence.EnvironmentCacheStore.of({
  loadShell: () => Effect.succeedNone,
  saveShell: () => Effect.void,
  loadThread: () => Effect.succeedNone,
  saveThread: () => Effect.void,
  removeThread: () => Effect.void,
  loadServerConfig: () => Effect.succeedNone,
  saveServerConfig: () => Effect.void,
  loadVcsRefs: () => Effect.succeedNone,
  saveVcsRefs: () => Effect.void,
  removeVcsRefs: () => Effect.void,
  clearVcsRefs: () => Effect.void,
  clear: () => Effect.void,
});

function makeCommandItem(
  id: string,
  runId: RunId,
  ordinal: number,
  deferredWork?: OrchestrationV2TurnItem["deferredWork"],
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: v2ThreadId,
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
    threadId: v2ThreadId,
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
    threadId: v2ThreadId,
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
    sourceThreadId: v2ThreadId,
    sourceItemId: item.id,
    item,
  }));
}

describe("EnvironmentThreadState.loadEarlier deferredTurn resolution", () => {
  it.effect(
    "expands matching loaded deferredTurn anchors when hasMoreHistory is false and restores deferred messages",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const run1 = RunId.make("run-1");
          const run2 = RunId.make("run-2");
          const anchor1 = makeCommandItem("item-r1-anchor", run1, 1, {
            cursor: "cursor-r1",
            itemCount: 160,
            lastOrdinal: 160,
            deferredTurn: true,
          });
          const final1 = makeAssistantItem(
            "item-r1-final",
            "msg-r1-final",
            run1,
            161,
            "Run 1 done.",
          );
          const anchor2 = makeCommandItem("item-r2-anchor", run2, 200, {
            cursor: "cursor-r2",
            itemCount: 160,
            lastOrdinal: 360,
            deferredTurn: true,
          });
          const final2 = makeAssistantItem(
            "item-r2-final",
            "msg-r2-final",
            run2,
            361,
            "Run 2 done.",
          );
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

          const requestedUrls: URL[] = [];
          const fetchFn = ((input: RequestInfo | URL) => {
            const url = new URL(String(input));
            requestedUrls.push(url);
            const cursor = url.searchParams.get("cursor");
            if (cursor === "cursor-r1") {
              return Promise.resolve(
                Response.json(
                  encodeHistoryPageJson({
                    snapshotSequence: 10,
                    items: projectRows([makeCommandItem("item-r1-anchor", run1, 1), mid1Item]),
                    messages: [mid1Message],
                    deferredTurn: true,
                    nextCursor: null,
                    hasMoreHistory: false,
                  }),
                ),
              );
            }
            if (cursor === "cursor-r2") {
              return Promise.resolve(
                Response.json(
                  encodeHistoryPageJson({
                    snapshotSequence: 10,
                    items: projectRows([makeCommandItem("item-r2-anchor", run2, 200), mid2Item]),
                    messages: [mid2Message],
                    deferredTurn: true,
                    nextCursor: null,
                    hasMoreHistory: false,
                  }),
                ),
              );
            }
            return Promise.resolve(new Response("Not found", { status: 404 }));
          }) satisfies typeof fetch;

          const rpcSession = {
            client: {
              [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
                Stream.concat(
                  Stream.make({
                    kind: "synchronized" as const,
                    sequence: 10,
                  }),
                  Stream.never,
                ),
            },
            initialConfig: Effect.succeed({}),
            ready: Effect.void,
            probe: Effect.void,
            inboundFrames: Effect.succeed(0),
            awaitingReply: Effect.succeed(false),
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;

          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make(CONNECTED_STATE),
            session: yield* SubscriptionRef.make(Option.some(rpcSession)),
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.some(PREPARED),
            ),
            connect: Effect.void,
            disconnect: Effect.void,
            setDiscoveredRoutes: () => Effect.void,
            retryNow: Effect.void,
          });

          const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
            load: () =>
              Effect.succeed({
                _tag: "present",
                snapshot: {
                  snapshotSequence: 10,
                  projection: initialProjection,
                },
                history: {
                  historyCursor: null,
                  hasMoreHistory: false,
                  latestLocalTurnOrdinal: 361,
                },
              }),
          });

          const layer = Layer.mergeAll(
            Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheStoreStub),
            Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
            ThreadHistoryController.layer,
            RpcHttp.layerRemoteHttpClient(fetchFn),
          );

          return yield* Effect.gen(function* () {
            const stateRef = yield* makeEnvironmentThreadState(v2ThreadId);
            const controller = yield* ThreadHistoryController.ThreadHistoryController;

            yield* Stream.runHead(
              Stream.filter(SubscriptionRef.changes(stateRef), (next) => Option.isSome(next.data)),
            );

            // Jumping with a known runId (Web Find) expands only that run's deferredTurn anchor.
            const foundResult = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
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

            // Jumping without a runId (Citations / Mobile Jump) for an absent message checks the
            // remaining deferredTurn anchor, clears loading, and returns noop without looping.
            const missingResult = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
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

            // A subsequent jump makes no further HTTP requests once all deferredTurn anchors expanded.
            const secondMiss = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
              "msg-does-not-exist",
              undefined,
              { detach: true },
            );
            expect(secondMiss).toEqual({ _tag: "noop" });
            expect(requestedUrls).toHaveLength(2);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect(
    "bounds untargeted jumps without runId, handles transient retry, and aborts cleanly on replacement snapshot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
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

          const streamQueue = yield* Queue.unbounded<unknown>();
          const requestedCursors: string[] = [];
          let failRun2Once = true;
          let markRun1Started!: () => void;
          const run1Started = new Promise<void>((resolve) => {
            markRun1Started = resolve;
          });
          let releaseRun1!: () => void;
          const run1Released = new Promise<void>((resolve) => {
            releaseRun1 = resolve;
          });

          const fetchFn = ((input: RequestInfo | URL) => {
            const url = new URL(String(input));
            const cursor = url.searchParams.get("cursor") ?? "";
            requestedCursors.push(cursor);
            const matched = runs.find((run) => `cursor-b${run.index}` === cursor);
            if (!matched) {
              return Promise.resolve(new Response("Not found", { status: 404 }));
            }
            if (matched.index === 2 && failRun2Once) {
              failRun2Once = false;
              return Promise.resolve(new Response("Unavailable", { status: 503 }));
            }
            const respond = () =>
              Response.json(
                encodeHistoryPageJson({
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
            if (matched.index === 1) {
              markRun1Started();
              return run1Released.then(() => respond());
            }
            return Promise.resolve(respond());
          }) satisfies typeof fetch;

          const rpcSession = {
            client: {
              [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
                Stream.concat(
                  Stream.make({ kind: "synchronized" as const, sequence: 20 }),
                  Stream.fromQueue(streamQueue),
                ),
            },
            initialConfig: Effect.succeed({}),
            ready: Effect.void,
            probe: Effect.void,
            inboundFrames: Effect.succeed(0),
            awaitingReply: Effect.succeed(false),
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;

          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make(CONNECTED_STATE),
            session: yield* SubscriptionRef.make(Option.some(rpcSession)),
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.some(PREPARED),
            ),
            connect: Effect.void,
            disconnect: Effect.void,
            setDiscoveredRoutes: () => Effect.void,
            retryNow: Effect.void,
          });

          const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
            load: () =>
              Effect.succeed({
                _tag: "present",
                snapshot: {
                  snapshotSequence: 20,
                  projection: initialProjection,
                },
                history: {
                  historyCursor: null,
                  hasMoreHistory: false,
                  latestLocalTurnOrdinal: 960,
                },
              }),
          });

          const layer = Layer.mergeAll(
            Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheStoreStub),
            Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
            ThreadHistoryController.layer,
            RpcHttp.layerRemoteHttpClient(fetchFn),
          );

          return yield* Effect.gen(function* () {
            const stateRef = yield* makeEnvironmentThreadState(v2ThreadId);
            const controller = yield* ThreadHistoryController.ThreadHistoryController;

            yield* Stream.runHead(
              Stream.filter(SubscriptionRef.changes(stateRef), (next) => Option.isSome(next.data)),
            );

            // 1. Untargeted jump without runId expands at most 2 folds per call (newest-first: run 4, run 3)
            // instead of blasting all 4 folds at once.
            const step1 = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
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

            // 2. Next call hits transient 503 on run 2, surfaces error cleanly, and retry finds msg-b2-mid
            // immediately without touching run 1.
            const failed = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
              "msg-b2-mid",
              undefined,
              { detach: true },
            );
            expect(failed._tag).toBe("error");
            expect(requestedCursors).toEqual(["cursor-b4", "cursor-b3", "cursor-b2"]);

            const retried = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
              "msg-b2-mid",
              undefined,
              { detach: true },
            );
            expect(retried).toEqual({ _tag: "loaded" });
            expect(requestedCursors).toEqual(["cursor-b4", "cursor-b3", "cursor-b2", "cursor-b2"]);
            const afterRetry = yield* SubscriptionRef.get(stateRef);
            expect(
              Option.getOrThrow(afterRetry.data).messages.some((m) => m.id === "msg-b2-mid"),
            ).toBe(true);
            // Run 1 stayed collapsed because target was found in run 2.
            expect(
              Option.getOrThrow(afterRetry.data).visibleTurnItems.some(
                (row) =>
                  row.sourceItemId === "item-b1-anchor" &&
                  row.item.deferredWork?.deferredTurn === true,
              ),
            ).toBe(true);

            // 3. Replacement snapshot (also with historyCursor=null) arriving mid-jump aborts cleanly.
            const inFlight = yield* controller
              .loadEarlier(TARGET.environmentId, v2ThreadId, "msg-b1-mid", undefined, {
                detach: true,
              })
              .pipe(Effect.forkScoped);
            yield* Effect.promise(() => run1Started);
            yield* Queue.offer(streamQueue, {
              kind: "snapshot",
              snapshotSequence: 25,
              projection: replacementProjection,
            });
            yield* Stream.runHead(
              Stream.filter(
                SubscriptionRef.changes(stateRef),
                (next) => Option.isSome(next.data) && next.data.value.visibleTurnItems.length === 1,
              ),
            );
            releaseRun1();
            const replacedResult = yield* Fiber.join(inFlight);
            expect(replacedResult).toEqual({ _tag: "noop" });
            const afterReplace = yield* SubscriptionRef.get(stateRef);
            expect(afterReplace.history.loading).toBe(false);
            expect(afterReplace.history.error).toBeNull();
            expect(Option.getOrThrow(afterReplace.data).visibleTurnItems).toHaveLength(1);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect(
    "completes an in-flight deferredTurn jump cleanly when reconcilePendingWork settles active items mid-fetch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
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

          const fetchStarted = yield* Deferred.make<void>();
          const releaseFetch = yield* Deferred.make<void>();
          const httpClient = HttpClient.make((request, url) => {
            expect(url.searchParams.get("cursor")).toBe("cursor-rec-1");
            return Deferred.succeed(fetchStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFetch)),
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    encodeHistoryPageJson({
                      snapshotSequence: 30,
                      items: projectRows([makeCommandItem("item-rec-anchor", run1, 1), midItem]),
                      messages: [midMessage],
                      deferredTurn: true,
                      nextCursor: null,
                      hasMoreHistory: false,
                    }),
                  ),
                ),
              ),
            );
          });

          const rpcSession = {
            client: {
              [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
                Stream.concat(
                  Stream.make({ kind: "synchronized" as const, sequence: 30 }),
                  Stream.never,
                ),
              [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: ({
                itemId,
              }: {
                readonly itemId: string;
              }) =>
                Effect.succeed({
                  item: itemId === "item-bg-running" ? settledBackground : null,
                }),
            },
            initialConfig: Effect.succeed({}),
            ready: Effect.void,
            probe: Effect.void,
            inboundFrames: Effect.succeed(0),
            awaitingReply: Effect.succeed(false),
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;

          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make(CONNECTED_STATE),
            session: yield* SubscriptionRef.make(Option.some(rpcSession)),
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.some(PREPARED),
            ),
            connect: Effect.void,
            disconnect: Effect.void,
            setDiscoveredRoutes: () => Effect.void,
            retryNow: Effect.void,
          });

          const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
            load: () =>
              Effect.succeed({
                _tag: "present",
                snapshot: {
                  snapshotSequence: 30,
                  projection: initialProjection,
                },
                history: {
                  historyCursor: null,
                  hasMoreHistory: false,
                  latestLocalTurnOrdinal: 162,
                },
              }),
          });

          const layer = Layer.mergeAll(
            Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheStoreStub),
            Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
            ThreadHistoryController.layer,
            Layer.succeed(HttpClient.HttpClient, httpClient),
          );

          return yield* Effect.gen(function* () {
            const stateRef = yield* makeEnvironmentThreadState(v2ThreadId);
            const controller = yield* ThreadHistoryController.ThreadHistoryController;

            yield* Stream.runHead(
              Stream.filter(SubscriptionRef.changes(stateRef), (next) => Option.isSome(next.data)),
            );

            const jump = yield* controller
              .loadEarlier(TARGET.environmentId, v2ThreadId, "msg-rec-mid", undefined, {
                detach: true,
                runId: run1,
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(fetchStarted);
            expect((yield* SubscriptionRef.get(stateRef)).history.loading).toBe(true);

            yield* controller.reconcilePendingWork(TARGET.environmentId, v2ThreadId);
            const midJump = yield* SubscriptionRef.get(stateRef);
            expect(midJump.history.loading).toBe(true);
            expect(
              Option.getOrThrow(midJump.data).turnItems.find(
                (item) => item.id === TurnItemId.make("item-bg-running"),
              )?.status,
            ).toBe("completed");

            yield* Deferred.succeed(releaseFetch, undefined);
            expect(yield* Fiber.join(jump)).toEqual({ _tag: "loaded" });

            const afterJump = yield* SubscriptionRef.get(stateRef);
            expect(afterJump.history.loading).toBe(false);
            expect(afterJump.history.error).toBeNull();
            const projection = Option.getOrThrow(afterJump.data);
            expect(projection.messages.some((message) => message.id === "msg-rec-mid")).toBe(true);
            expect(
              projection.turnItems.find((item) => item.id === TurnItemId.make("item-bg-running"))
                ?.status,
            ).toBe("completed");

            // Subsequent non-work jump is not wedged on busy.
            const followUp = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
              "msg-absent",
              undefined,
              { detach: true },
            );
            expect(followUp).toEqual({ _tag: "noop" });
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect(
    "reloads the bounded snapshot without deferTurns when a downgraded server ignores deferred-turn work expansion",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const run1 = RunId.make("run-downgrade-1");
          const dtCursor = Buffer.from(
            JSON.stringify({
              v: 1,
              seq: 0,
              st: String(v2ThreadId),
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
              st: String(v2ThreadId),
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

          const snapshotCalls: Array<ThreadSnapshotLoader.ThreadSnapshotLoadOptions | undefined> =
            [];
          const historyUrls: URL[] = [];
          const fetchFn = ((input: RequestInfo | URL) => {
            const url = new URL(String(input));
            historyUrls.push(url);
            const cursor = url.searchParams.get("cursor");
            if (cursor === dtCursor || cursor === legacyCursor) {
              // Older server ignores `dt`, omits `deferredTurn`, and returns only work items.
              return Promise.resolve(
                Response.json(
                  encodeHistoryPageJson({
                    snapshotSequence: 40,
                    items: projectRows([makeCommandItem("item-dg-anchor", run1, 1), work2]),
                    nextCursor: null,
                    hasMoreHistory: false,
                  }),
                ),
              );
            }
            return Promise.resolve(
              Response.json(
                encodeHistoryPageJson({
                  snapshotSequence: 40,
                  items: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            );
          }) satisfies typeof fetch;

          const rpcSession = {
            client: {
              [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
                Stream.concat(
                  Stream.make({ kind: "synchronized" as const, sequence: 40 }),
                  Stream.never,
                ),
            },
            initialConfig: Effect.succeed({}),
            ready: Effect.void,
            probe: Effect.void,
            inboundFrames: Effect.succeed(0),
            awaitingReply: Effect.succeed(false),
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;

          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make(CONNECTED_STATE),
            session: yield* SubscriptionRef.make(Option.some(rpcSession)),
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.some(PREPARED),
            ),
            connect: Effect.void,
            disconnect: Effect.void,
            setDiscoveredRoutes: () => Effect.void,
            retryNow: Effect.void,
          });

          const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
            load: (_prepared, _threadId, options) => {
              snapshotCalls.push(options);
              const withoutDeferTurns = options?.deferTurns === false;
              return Effect.succeed({
                _tag: "present",
                snapshot: {
                  snapshotSequence: 40,
                  projection: withoutDeferTurns ? reloadedProjection : initialProjection,
                },
                history: {
                  historyCursor: "older-cursor",
                  hasMoreHistory: true,
                  latestLocalTurnOrdinal: 4,
                },
              });
            },
          });

          const layer = Layer.mergeAll(
            Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheStoreStub),
            Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
            ThreadHistoryController.layer,
            RpcHttp.layerRemoteHttpClient(fetchFn),
          );

          return yield* Effect.gen(function* () {
            const stateRef = yield* makeEnvironmentThreadState(v2ThreadId);
            const controller = yield* ThreadHistoryController.ThreadHistoryController;

            yield* Stream.runHead(
              Stream.filter(SubscriptionRef.changes(stateRef), (next) => Option.isSome(next.data)),
            );

            const expanded = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
              undefined,
              "item-dg-anchor",
            );
            expect(expanded).toEqual({ _tag: "loaded" });
            expect(snapshotCalls).toEqual([undefined, { deferTurns: false }]);
            expect(historyUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
              dtCursor,
              legacyCursor,
            ]);

            const afterExpand = Option.getOrThrow((yield* SubscriptionRef.get(stateRef)).data);
            expect(afterExpand.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual([
              "item-dg-anchor",
              "item-dg-mid",
              "item-dg-work-2",
              "item-dg-final",
            ]);
            expect(afterExpand.messages.map((message) => String(message.id))).toEqual([
              "msg-dg-mid",
              "msg-dg-final",
            ]);
            expect(afterExpand.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();

            // Subsequent older history paging stops requesting `deferTurns=1`.
            const older = yield* controller.loadEarlier(TARGET.environmentId, v2ThreadId);
            expect(older).toEqual({ _tag: "loaded" });
            expect(historyUrls.at(-1)?.searchParams.get("deferTurns")).toBeNull();
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect(
    "pages back through the requested fold when the downgrade reload leaves it outside the legacy window",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const run1 = RunId.make("run-dg-window-1");
          const run2 = RunId.make("run-dg-window-2");
          const cursorOf = (fields: Record<string, unknown>) =>
            Buffer.from(
              JSON.stringify({ v: 1, seq: 0, st: String(v2ThreadId), inclusive: true, ...fields }),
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
          // The legacy snapshot holds more rows per turn, so its window no longer reaches run1.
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
            Promise.resolve(
              Response.json(
                encodeHistoryPageJson({
                  snapshotSequence: 40,
                  items: projectRows(items),
                  nextCursor: null,
                  hasMoreHistory,
                }),
              ),
            );
          const fetchFn = ((input: RequestInfo | URL) => {
            const cursor = new URL(String(input)).searchParams.get("cursor");
            historyCursors.push(cursor);
            if (cursor === dtCursor || cursor === legacyCursor) {
              // Older server ignores `dt` and returns only work items.
              return pageResponse([makeCommandItem("item-dgw-anchor", run1, 1), work2]);
            }
            if (cursor === olderCursor) return pageResponse([legacyAnchor, midItem, finalItem]);
            return pageResponse([]);
          }) satisfies typeof fetch;

          const rpcSession = {
            client: {
              [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
                Stream.concat(
                  Stream.make({ kind: "synchronized" as const, sequence: 40 }),
                  Stream.never,
                ),
            },
            initialConfig: Effect.succeed({}),
            ready: Effect.void,
            probe: Effect.void,
            inboundFrames: Effect.succeed(0),
            awaitingReply: Effect.succeed(false),
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make(CONNECTED_STATE),
            session: yield* SubscriptionRef.make(Option.some(rpcSession)),
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.some(PREPARED),
            ),
            connect: Effect.void,
            disconnect: Effect.void,
            setDiscoveredRoutes: () => Effect.void,
            retryNow: Effect.void,
          });
          const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
            load: (_prepared, _threadId, options) =>
              Effect.succeed({
                _tag: "present",
                snapshot: {
                  snapshotSequence: 40,
                  projection:
                    options?.deferTurns === false ? reloadedProjection : initialProjection,
                },
                history: {
                  historyCursor: options?.deferTurns === false ? olderCursor : null,
                  hasMoreHistory: options?.deferTurns === false,
                  latestLocalTurnOrdinal: 6,
                },
              }),
          });
          const layer = Layer.mergeAll(
            Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheStoreStub),
            Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
            ThreadHistoryController.layer,
            RpcHttp.layerRemoteHttpClient(fetchFn),
          );

          return yield* Effect.gen(function* () {
            const stateRef = yield* makeEnvironmentThreadState(v2ThreadId);
            const controller = yield* ThreadHistoryController.ThreadHistoryController;
            yield* Stream.runHead(
              Stream.filter(SubscriptionRef.changes(stateRef), (next) => Option.isSome(next.data)),
            );

            const expanded = yield* controller.loadEarlier(
              TARGET.environmentId,
              v2ThreadId,
              undefined,
              "item-dgw-anchor",
            );
            expect(expanded).toEqual({ _tag: "loaded" });
            expect(historyCursors).toEqual([dtCursor, olderCursor, legacyCursor]);
            const afterExpand = Option.getOrThrow((yield* SubscriptionRef.get(stateRef)).data);
            expect(afterExpand.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual([
              "item-dgw-anchor",
              "item-dgw-mid",
              "item-dgw-work-2",
              "item-dgw-final",
              "item-dgw-newer",
              "item-dgw-newer-reply",
            ]);
            expect(afterExpand.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect("ignores a stale downgrade-reload 404 after a newer snapshot replaced the thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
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

        // Older server ignores `dt` and omits `deferredTurn`, which starts the reload.
        const fetchFn = (() =>
          Promise.resolve(
            Response.json(
              encodeHistoryPageJson({
                snapshotSequence: 50,
                items: projectRows([makeCommandItem("item-s404-anchor", run1, 1)]),
                nextCursor: null,
                hasMoreHistory: false,
              }),
            ),
          )) satisfies typeof fetch;

        const liveItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const rpcSession = {
          client: {
            [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
              Stream.concat(
                Stream.make({ kind: "synchronized" as const, sequence: 50 }),
                Stream.fromQueue(liveItems),
              ),
          },
          initialConfig: Effect.succeed({}),
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          awaitingReply: Effect.succeed(false),
          closed: Effect.never,
        } as unknown as RpcSession.RpcSession;

        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_STATE),
          session: yield* SubscriptionRef.make(Option.some(rpcSession)),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some(PREPARED),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          setDiscoveredRoutes: () => Effect.void,
          retryNow: Effect.void,
        });

        const reloadStarted = yield* Deferred.make<void>();
        const releaseReload = yield* Deferred.make<void>();
        const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
          load: (_prepared, _threadId, options) =>
            options?.deferTurns === false
              ? Deferred.succeed(reloadStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseReload)),
                  Effect.as({ _tag: "missing" as const }),
                )
              : Effect.succeed({
                  _tag: "present" as const,
                  snapshot: { snapshotSequence: 50, projection: initialProjection },
                  history: {
                    historyCursor: null,
                    hasMoreHistory: false,
                    latestLocalTurnOrdinal: 3,
                  },
                }),
        });

        let removedThreads = 0;
        const cacheStore = Persistence.EnvironmentCacheStore.of({
          ...cacheStoreStub,
          removeThread: () =>
            Effect.sync(() => {
              removedThreads += 1;
            }),
        });

        const layer = Layer.mergeAll(
          Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Layer.succeed(Persistence.EnvironmentCacheStore, cacheStore),
          Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
          ThreadHistoryController.layer,
          RpcHttp.layerRemoteHttpClient(fetchFn),
        );

        return yield* Effect.gen(function* () {
          const stateRef = yield* makeEnvironmentThreadState(v2ThreadId);
          const controller = yield* ThreadHistoryController.ThreadHistoryController;

          yield* Stream.runHead(
            Stream.filter(SubscriptionRef.changes(stateRef), (next) => Option.isSome(next.data)),
          );

          const expand = yield* controller
            .loadEarlier(TARGET.environmentId, v2ThreadId, undefined, "item-s404-anchor")
            .pipe(Effect.forkScoped);
          yield* Deferred.await(reloadStarted);

          // A newer snapshot replaces the thread while the downgrade reload is in flight.
          yield* Queue.offer(liveItems, {
            kind: "snapshot",
            snapshotSequence: 51,
            projection: restoredProjection,
          });
          yield* Stream.runHead(
            Stream.filter(SubscriptionRef.changes(stateRef), (next) =>
              Option.exists(next.data, (thread) =>
                thread.turnItems.some((item) => item.id === restoredItem.id),
              ),
            ),
          );

          yield* Deferred.succeed(releaseReload, undefined);
          expect(yield* Fiber.join(expand)).toEqual({ _tag: "noop" });

          const after = yield* SubscriptionRef.get(stateRef);
          expect(after.status).not.toBe("deleted");
          expect(Option.getOrThrow(after.data).turnItems.map((item) => String(item.id))).toEqual([
            "item-s404-restored",
          ]);
          expect(removedThreads).toBe(0);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.effect(
    "invalidates the prior stream attempt when downgrade recovery rewinds lastSequence so a queued live batch cannot skip updates",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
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

          const activeRuns: OrchestrationV2ThreadProjection["runs"] = [
            ...v2Projection.runs,
            {
              ...v2Projection.runs[0]!,
              id: RunId.make("run-dg-rewind-active"),
              ordinal: 99,
              status: "running",
              completedAt: null,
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
            visibleTurnItems: projectRows([
              anchorExpanded,
              midItem,
              finalItem,
              bgRunning1,
              bgRunning2,
            ]),
          };

          const liveItemEvent = (
            sequence: number,
            itemId: string,
            ordinal: number,
          ): OrchestrationV2ThreadStreamItem => ({
            kind: "event",
            sequence,
            event: {
              id: `event:dgr:${sequence}` as never,
              type: "turn-item.updated",
              threadId: v2ThreadId,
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

          const fetchFn = (() =>
            Promise.resolve(
              Response.json(
                encodeHistoryPageJson({
                  snapshotSequence: 10,
                  items: projectRows([anchorExpanded]),
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            )) satisfies typeof fetch;

          const liveItems1 = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const liveItems2 = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const event13Pulled = yield* Deferred.make<void>();
          const resubscribed = yield* Deferred.make<void>();
          const subscribeInputs: Array<{
            readonly afterSequence?: number;
            readonly acceptDeferredTurns?: boolean;
          }> = [];

          const rpcSession = {
            client: {
              [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
                readonly afterSequence?: number;
                readonly acceptDeferredTurns?: boolean;
              }) => {
                subscribeInputs.push(input);
                if (subscribeInputs.length === 1) {
                  return Stream.concat(
                    Stream.make({ kind: "synchronized" as const }),
                    Stream.fromQueue(liveItems1).pipe(
                      Stream.tap((item) =>
                        item.kind === "event" && item.sequence === 13
                          ? Deferred.succeed(event13Pulled, undefined)
                          : Effect.void,
                      ),
                    ),
                  );
                }
                const afterSequence = input.afterSequence ?? 0;
                const replayed = replayableEvents.filter(
                  (item) => item.kind === "event" && item.sequence > afterSequence,
                );
                return Stream.fromEffect(Deferred.succeed(resubscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(
                    Stream.fromIterable([
                      ...replayed,
                      { kind: "synchronized" as const },
                    ] satisfies ReadonlyArray<OrchestrationV2ThreadStreamItem>),
                  ),
                  Stream.concat(Stream.fromQueue(liveItems2)),
                );
              },
              [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: ({
                itemId,
              }: {
                readonly itemId: TurnItemId;
              }) =>
                Effect.succeed({
                  item: itemId === bgRunning1.id ? bgCompleted1 : bgRunning2,
                }),
            },
            initialConfig: Effect.succeed({}),
            ready: Effect.void,
            probe: Effect.void,
            inboundFrames: Effect.succeed(0),
            awaitingReply: Effect.succeed(false),
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;

          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make(CONNECTED_STATE),
            session: yield* SubscriptionRef.make(Option.some(rpcSession)),
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.some(PREPARED),
            ),
            connect: Effect.void,
            disconnect: Effect.void,
            setDiscoveredRoutes: () => Effect.void,
            retryNow: Effect.void,
          });

          const lockHeld = yield* Deferred.make<void>();
          const releaseLock = yield* Deferred.make<void>();
          let loadThreadCalls = 0;
          const cacheStore = Persistence.EnvironmentCacheStore.of({
            ...cacheStoreStub,
            loadThread: () => {
              loadThreadCalls += 1;
              if (loadThreadCalls === 1) return Effect.succeedNone;
              return Deferred.succeed(lockHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLock)),
                Effect.as(Option.none()),
              );
            },
          });

          const reloadResolved = yield* Deferred.make<void>();
          const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
            load: (_prepared, _threadId, options) =>
              options?.deferTurns === false
                ? Deferred.succeed(reloadResolved, undefined).pipe(
                    Effect.as({
                      _tag: "present" as const,
                      snapshot: { snapshotSequence: 10, projection: reloadedProjection },
                      history: {
                        historyCursor: null,
                        hasMoreHistory: false,
                        latestLocalTurnOrdinal: 6,
                      },
                    }),
                  )
                : Effect.succeed({
                    _tag: "present" as const,
                    snapshot: { snapshotSequence: 10, projection: initialProjection },
                    history: {
                      historyCursor: null,
                      hasMoreHistory: false,
                      latestLocalTurnOrdinal: 6,
                    },
                  }),
          });

          const layer = Layer.mergeAll(
            Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheStore),
            Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
            ThreadHistoryController.layer,
            RpcHttp.layerRemoteHttpClient(fetchFn),
          );

          return yield* Effect.gen(function* () {
            const stateRef = yield* makeEnvironmentThreadState(v2ThreadId);
            const controller = yield* ThreadHistoryController.ThreadHistoryController;

            yield* Stream.runHead(
              Stream.filter(
                SubscriptionRef.changes(stateRef),
                (next) => next.status === "live" && next.sequence === 10,
              ),
            );

            // Advance the live projection from N = 10 to M = 12.
            yield* Queue.offer(liveItems1, event11);
            yield* Queue.offer(liveItems1, event12);
            yield* Stream.runHead(
              Stream.filter(SubscriptionRef.changes(stateRef), (next) => next.sequence === 12),
            );

            // Hold applyLock so downgrade recovery and a live batch from the prior attempt queue behind it.
            const reconcile = yield* controller
              .reconcilePendingWork(TARGET.environmentId, v2ThreadId)
              .pipe(Effect.forkScoped);
            yield* Deferred.await(lockHeld);

            const expand = yield* controller
              .loadEarlier(TARGET.environmentId, v2ThreadId, undefined, "item-dgr-anchor")
              .pipe(Effect.forkScoped);
            yield* Deferred.await(reloadResolved);

            yield* Queue.offer(liveItems1, event13);
            yield* Deferred.await(event13Pulled);

            yield* Deferred.succeed(releaseLock, undefined);
            yield* Fiber.join(reconcile);
            expect(yield* Fiber.join(expand)).toEqual({ _tag: "loaded" });

            yield* Deferred.await(resubscribed);
            yield* Stream.runHead(
              Stream.filter(
                SubscriptionRef.changes(stateRef),
                (next) => next.status === "live" && next.sequence >= 13,
              ),
            );

            expect(subscribeInputs).toHaveLength(2);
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

            // Subsequent live updates on the new attempt continue applying cleanly.
            yield* Queue.offer(liveItems2, event14);
            yield* Stream.runHead(
              Stream.filter(SubscriptionRef.changes(stateRef), (next) => next.sequence === 14),
            );
            const afterLive = yield* SubscriptionRef.get(stateRef);
            expect(afterLive.status).toBe("live");
            expect(
              Option.getOrThrow(afterLive.data).visibleTurnItems.some(
                (row) => String(row.sourceItemId) === "item-dgr-live-14",
              ),
            ).toBe(true);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );
});
