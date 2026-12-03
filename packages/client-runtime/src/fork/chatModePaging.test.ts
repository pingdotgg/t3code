import { expect, it } from "@effect/vitest";
import {
  CHAT_THREAD_TAG,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import * as ThreadHistoryController from "../state/threadHistoryController.ts";
import * as ThreadSnapshotLoader from "../state/threadSnapshotHttp.ts";
import { makeEnvironmentThreadState } from "../state/threads.ts";

const ENV_ID = EnvironmentId.make("env:chat-paging");
const THREAD_ID = ThreadId.make("thread:chat-paging");
const PROJECT_ID = ProjectId.make("project:chat-paging");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const NOW = DateTime.makeUnsafe("2026-12-03T00:00:00.000Z");

const encodeHistoryPage = Schema.encodeSync(
  Schema.fromJsonString(OrchestrationV2ThreadHistoryPage),
);

const replyItem = (n: number): OrchestrationV2TurnItem => ({
  id: TurnItemId.make(`turn-item:chat-reply:${n}`),
  threadId: THREAD_ID,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: n,
  status: "completed",
  title: null,
  startedAt: NOW,
  completedAt: NOW,
  updatedAt: NOW,
  type: "assistant_message",
  messageId: MessageId.make(`chat-reply:${n}`),
  text: `Published reply #${n}`,
  streaming: false,
});

const chatProjection: OrchestrationV2ThreadProjection = {
  thread: {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Chat Paging Thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    tags: [CHAT_THREAD_TAG],
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    forkedFrom: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [replyItem(3)],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [
    {
      position: 0,
      visibility: "local",
      sourceThreadId: THREAD_ID,
      sourceItemId: TurnItemId.make("turn-item:chat-reply:3"),
      item: replyItem(3),
    },
  ],
  updatedAt: NOW,
};

it.effect(
  "stops Chat history paging after one page without user-turn starts and preserves IndexedDB snapshot caching",
  () =>
    Effect.gen(function* () {
      const savedThreads = yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>>([]);
      const historyRequests = yield* Ref.make<ReadonlyArray<string>>([]);
      const controller = yield* ThreadHistoryController.ThreadHistoryController;

      const target = new PrimaryConnectionTarget({
        environmentId: ENV_ID,
        label: "Chat Test Env",
        httpBaseUrl: "https://chat-paging.example.test",
        wsBaseUrl: "wss://chat-paging.example.test",
      });
      const prepared: PreparedConnection = {
        environmentId: target.environmentId,
        label: target.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: target.wsBaseUrl,
        httpAuthorization: null,
        target,
      };
      const page1: OrchestrationV2ThreadHistoryPage = {
        snapshotSequence: 10,
        items: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: THREAD_ID,
            sourceItemId: TurnItemId.make("turn-item:chat-reply:2"),
            item: replyItem(2),
          },
        ],
        nextCursor: "cursor-page-2",
        hasMoreHistory: true,
      };
      const page2: OrchestrationV2ThreadHistoryPage = {
        snapshotSequence: 10,
        items: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: THREAD_ID,
            sourceItemId: TurnItemId.make("turn-item:chat-reply:1"),
            item: replyItem(1),
          },
        ],
        nextCursor: null,
        hasMoreHistory: false,
      };

      const httpClient = HttpClient.make((request, url) =>
        Effect.gen(function* () {
          const cursor = url.searchParams.get("cursor") ?? "";
          yield* Ref.update(historyRequests, (list) => [...list, cursor]);
          const body = encodeHistoryPage(cursor === "cursor-page-1" ? page1 : page2);
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );

      const streamQueue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
          Stream.concat(
            Stream.fromIterable<OrchestrationV2ThreadStreamItem>([
              {
                kind: "snapshot",
                snapshotSequence: 10,
                projection: chatProjection,
                historyCursor: "cursor-page-1",
                hasMoreHistory: true,
                latestLocalTurnOrdinal: 3,
              },
              { kind: "synchronized" },
            ]),
            Stream.fromQueue(streamQueue),
          ),
      } as unknown as WsRpcProtocolClient;
      const session: RpcSession.RpcSession = {
        client,
        initialConfig: Effect.succeed({ threadSnapshotPagination: true } as never),
        subscribeServerConfig: () => Stream.empty,
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.some(prepared)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
        load: () => Effect.succeed({ _tag: "unavailable" }),
      });
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: (_envId, snapshot) => Ref.update(savedThreads, (list) => [...list, snapshot]),
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const wakeups = ConnectionWakeups.ConnectionWakeups.of({
        changes: Stream.empty,
      });

      const layer = Layer.mergeAll(
        Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
        Layer.succeed(Persistence.EnvironmentCacheStore, cache),
        Layer.succeed(ConnectionWakeups.ConnectionWakeups, wakeups),
        Layer.succeed(ThreadHistoryController.ThreadHistoryController, controller),
        Layer.succeed(HttpClient.HttpClient, httpClient),
      );

      const stateRef = yield* makeEnvironmentThreadState(THREAD_ID).pipe(Effect.provide(layer));
      const watcher = yield* SubscriptionRef.changes(stateRef).pipe(
        Stream.takeUntil(
          (state) => Option.isSome(state.data) && state.history.historyCursor === "cursor-page-1",
        ),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Fiber.join(watcher);

      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const persistedBefore = yield* Ref.get(savedThreads);
      expect(persistedBefore.length).toBeGreaterThan(0);
      expect(persistedBefore.at(-1)?.projection.thread.tags).toEqual([CHAT_THREAD_TAG]);

      const firstResult = yield* controller.loadEarlier(ENV_ID, THREAD_ID);
      expect(firstResult).toEqual({ _tag: "loaded" });
      expect(yield* Ref.get(historyRequests)).toEqual(["cursor-page-1"]);

      const stateAfterPage1 = yield* SubscriptionRef.get(stateRef);
      expect(stateAfterPage1.history.historyCursor).toBe("cursor-page-2");
      expect(stateAfterPage1.history.hasMoreHistory).toBe(true);
      expect(
        Option.getOrThrow(stateAfterPage1.data).visibleTurnItems.map((row) => row.sourceItemId),
      ).toEqual([
        TurnItemId.make("turn-item:chat-reply:2"),
        TurnItemId.make("turn-item:chat-reply:3"),
      ]);

      const secondResult = yield* controller.loadEarlier(ENV_ID, THREAD_ID);
      expect(secondResult).toEqual({ _tag: "loaded" });
      expect(yield* Ref.get(historyRequests)).toEqual(["cursor-page-1", "cursor-page-2"]);

      const stateAfterPage2 = yield* SubscriptionRef.get(stateRef);
      expect(stateAfterPage2.history.historyCursor).toBeNull();
      expect(stateAfterPage2.history.hasMoreHistory).toBe(false);
      expect(
        Option.getOrThrow(stateAfterPage2.data).visibleTurnItems.map((row) => row.sourceItemId),
      ).toEqual([
        TurnItemId.make("turn-item:chat-reply:1"),
        TurnItemId.make("turn-item:chat-reply:2"),
        TurnItemId.make("turn-item:chat-reply:3"),
      ]);
    }).pipe(Effect.scoped, Effect.provide(ThreadHistoryController.layer)),
);
