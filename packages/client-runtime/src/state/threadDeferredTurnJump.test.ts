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
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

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
});
