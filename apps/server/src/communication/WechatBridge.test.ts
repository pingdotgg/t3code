import * as Deferred from "effect/Deferred";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  WechatError,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Events from "../orchestration-v2/EventSink.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Bridge from "./WechatBridge.ts";
import * as Client from "./WechatClient.ts";
import * as Store from "./WechatStore.ts";

const layerTest = Store.layer.pipe(
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(NodeCrypto.layer),
);

const connection = {
  generation: "test",
  botId: "bot",
  userId: "user",
  baseUrl: "https://ilinkai.weixin.qq.com",
  threadId: ThreadId.make("thread"),
  projectId: ProjectId.make("project"),
  enabled: true,
  activated: true,
  pushEnabled: true,
  pushAllThreads: false,
  cursor: "",
  sequence: 0,
  enabledAt: 0,
} satisfies Store.Connection;
const records = {
  thread: {
    id: connection.threadId,
    projectId: connection.projectId,
    title: "Test thread",
    archivedAt: null,
    deletedAt: null,
    lineage: { relationshipToParent: "root" },
  },
  runs: [],
  messages: [{ runId: "run", role: "assistant", text: "Final result" }],
} as unknown as OrchestrationV2ThreadProjection;

const completedEvent = (now: DateTime.Utc) =>
  ({
    sequence: 2,
    commandId: null,
    event: {
      id: EventId.make("terminal"),
      type: "run.updated",
      threadId: ThreadId.make("thread"),
      occurredAt: now,
      payload: {
        id: RunId.make("run"),
        threadId: ThreadId.make("thread"),
        ordinal: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        providerThreadId: null,
        userMessageId: MessageId.make("message"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: null,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
  }) satisfies OrchestrationV2StoredEvent;

const requestEvent = (now: DateTime.Utc, kind: "command" | "user_input" = "command") =>
  ({
    sequence: 1,
    commandId: null,
    event: {
      id: EventId.make("request-event"),
      type: "runtime-request.updated",
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request"),
        nodeId: NodeId.make("request-node"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    },
  }) satisfies OrchestrationV2StoredEvent;

const setup = Effect.fn("WechatBridgeTest.setup")(function* (options?: {
  failSend?: boolean;
  failSendReason?: WechatError["reason"];
  inbound?: boolean;
  binding?: boolean;
  nested?: boolean;
  pendingLogin?: boolean;
  updates?: (poll: number) => ReturnType<Client.WechatClient["Service"]["updates"]>;
}) {
  const loginStarted = yield* Queue.unbounded<void>();
  const loginGate = yield* Deferred.make<never, WechatError>();
  const sent = yield* Queue.unbounded<string>();
  const dispatched = yield* Queue.unbounded<{
    commandId: CommandId;
    messageId: MessageId;
    text: string;
  }>();
  const eventQueue = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  const requests = yield* Ref.make<OrchestrationV2ThreadProjection["runtimeRequests"]>([]);
  const received = yield* Queue.unbounded<number>();
  const bytes = new Map<string, Uint8Array>();
  let secretReads = 0;
  const secretLayer = Layer.mock(Secrets.ServerSecretStore)({
    get: (key) =>
      Effect.sync(() => {
        secretReads += 1;
        return Option.fromUndefinedOr(bytes.get(key));
      }),
    set: (key, value) =>
      Effect.sync(() => {
        bytes.set(key, value);
      }),
    remove: (key) =>
      Effect.sync(() => {
        bytes.delete(key);
      }),
  });
  let polls = 0;
  const clientLayer = Layer.succeed(Client.WechatClient, {
    begin: Effect.succeed({ qrcode: "qr", qrcode_img_content: "https://liteapp.weixin.qq.com/qr" }),
    login: () =>
      options?.pendingLogin
        ? Queue.offer(loginStarted, undefined).pipe(Effect.andThen(Deferred.await(loginGate)))
        : Effect.succeed({
            status: "confirmed",
            bot_token: "token",
            ilink_bot_id: "bot",
            ilink_user_id: "user",
          }),
    updates: () =>
      Effect.gen(function* () {
        const poll = ++polls;
        yield* Queue.offer(received, poll);
        if (options?.updates) return yield* options.updates(poll);
        if (!options?.inbound || polls > 1) return yield* Effect.never;
        return {
          messages: [
            {
              message_id: 1,
              from_user_id: "stranger",
              create_time_ms: 1,
              message_type: 1,
              item_list: [{ type: 1, text_item: { text: "unauthorized" } }],
            },
            {
              message_id: 2,
              from_user_id: "user",
              create_time_ms: 1,
              message_type: 1,
              context_token: "new-context",
              item_list: [
                { type: 1, text_item: { text: options?.binding ? "/bind VERIFY" : "authorized" } },
              ],
            },
          ],
          cursor: "after",
        };
      }),
    send: (_account, input) =>
      Queue.offer(sent, input.text).pipe(
        Effect.andThen(
          options?.failSend
            ? Effect.fail(new WechatError({ reason: options.failSendReason ?? "network" }))
            : Effect.void,
        ),
      ),
  });
  const threadLayer = Layer.mock(Threads.ThreadManagementService)({
    getProjectThreadRecords: () =>
      Effect.succeed(
        options?.nested
          ? {
              ...records,
              thread: {
                ...records.thread,
                lineage: { ...records.thread.lineage, relationshipToParent: "subagent" as const },
              },
            }
          : records,
      ),
    getThreadRecords: () =>
      Ref.get(requests).pipe(
        Effect.map((runtimeRequests) => ({
          ...(options?.nested
            ? {
                ...records,
                thread: {
                  ...records.thread,
                  lineage: { ...records.thread.lineage, relationshipToParent: "subagent" as const },
                },
              }
            : records),
          runtimeRequests,
        })),
      ),
    listProjectThreads: () =>
      Effect.succeed([
        {
          id: connection.threadId,
          projectId: connection.projectId,
          title: "Test thread",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: connection.threadId,
          },
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          updatedAt: DateTime.makeUnsafe(0),
        },
      ]),
    sendToThread: (input) => Queue.offer(dispatched, input).pipe(Effect.as({} as never)),
  });
  const eventLayer = Layer.mock(Events.EventSinkV2)({
    latestSequence: () => Effect.succeed(0),
    stream: (input) =>
      Stream.fromQueue(eventQueue).pipe(
        Stream.filter(
          (stored) =>
            input?.eventType === undefined ||
            (typeof input.eventType === "string"
              ? stored.event.type === input.eventType
              : input.eventType.includes(stored.event.type)),
        ),
      ),
  });
  const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    streamChanges: Stream.empty,
  });
  const deps = Layer.mergeAll(secretLayer, settingsLayer, clientLayer, threadLayer, eventLayer);
  const store = yield* Store.WechatStore;
  yield* store.save(connection);
  bytes.set(
    "wechat-test",
    new TextEncoder().encode('{"token":"token","contextToken":"previous-context"}'),
  );
  return {
    sent,
    loginStarted,
    loginGate,
    dispatched,
    received,
    bytes,
    eventQueue,
    requests,
    store,
    secretReads: () => secretReads,
    layer: Bridge.layer.pipe(Layer.provide(deps)),
  };
});

it.effect("rejects other senders and dispatches a durable message once across replay", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ inbound: true });
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.start;
      const input = yield* Queue.take(fixture.dispatched);
      assert.equal(input.text, "authorized");
      assert.equal(input.commandId, "wechat:test:2");
      const snapshot = yield* bridge.subscribe.pipe(Stream.runHead);
      assert.isTrue(Option.isSome(snapshot));
      assert.deepEqual(Option.getOrUndefined(snapshot)?.targets, [
        {
          threadId: connection.threadId,
          projectId: connection.projectId,
          title: "Test thread",
        },
      ]);
      assert.isTrue(
        new TextDecoder().decode(fixture.bytes.get("wechat-test")).includes("new-context"),
      );
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(fixture.sent);
      yield* fixture.store.receive("test", [{ id: "2", text: "authorized" }], "after");
      assert.equal((yield* fixture.store.inbox("test")).length, 0);
      assert.equal(yield* Queue.size(fixture.dispatched), 0);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["user", ""])(
  "does not dispatch persisted messages without credentials (%s)",
  (userId) =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* fixture.store.save({ ...connection, userId });
      yield* fixture.store.receive("test", [{ id: "pending", text: "run task" }], "after");
      fixture.bytes.clear();
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        yield* bridge.subscribe.pipe(
          Stream.filter((state) => state.status === "reconnect_required"),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal(yield* Queue.size(fixture.dispatched), 0);
        assert.equal((yield* fixture.store.inbox("test")).length, 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("does not execute the first activation message after an interrupted acceptance", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    yield* fixture.store.save({ ...connection, activationMessageId: "test:first" });
    yield* fixture.store.receive("test", [{ id: "first", text: "hello" }], "after");
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.start;
      const text = yield* Queue.take(fixture.sent);
      assert.include(text, "微信已连接");
      assert.equal(yield* Queue.size(fixture.dispatched), 0);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "marks ambiguous proactive delivery unknown without rerunning or automatically resending",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ failSend: true });
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.send("Proactive result");
        yield* bridge.start;
        assert.equal(yield* Queue.take(fixture.sent), "Proactive result");
        yield* TestClock.adjust("2 seconds");
        assert.equal((yield* fixture.store.deliveries("test"))[0]?.status, "unknown");
        assert.equal(yield* Queue.size(fixture.sent), 0);
        assert.equal(yield* Queue.size(fixture.dispatched), 0);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "can resume polling after pause and removes credentials and queued pushes when unlinked",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        assert.equal(yield* Queue.take(fixture.received), 1);
        yield* bridge.mutate({ type: "enabled", enabled: false });
        yield* bridge.mutate({ type: "enabled", enabled: true });
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.take(fixture.received), 2);
        yield* bridge.send("later");
        yield* bridge.mutate({ type: "unlink" });
        assert.isNull(yield* fixture.store.connection);
        assert.equal(fixture.bytes.size, 0);
        assert.equal((yield* fixture.store.deliveries("test")).length, 0);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "pushes one terminal result after checkpoint waiting and does not redeliver replayed events",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* TestClock.adjust("25 hours");
        yield* bridge.start;
        yield* Queue.take(fixture.received);
        const terminal = completedEvent(yield* DateTime.now);
        yield* Queue.offer(fixture.eventQueue, {
          ...terminal,
          sequence: 1,
          event: {
            ...terminal.event,
            type: "run.updated",
            payload: { ...terminal.event.payload, id: RunId.make("run"), status: "waiting" },
          },
        });
        yield* Queue.offer(fixture.eventQueue, terminal);
        yield* bridge.subscribe.pipe(
          Stream.filter((state) =>
            state.deliveries.some((row) => row.preview.includes("任务完成")),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal((yield* fixture.store.deliveries("test")).length, 1);
        yield* TestClock.adjust("2 seconds");
        const text = yield* Queue.take(fixture.sent);
        assert.include(text, "任务完成");
        assert.include(text, "Final result");
        assert.equal((yield* fixture.store.connection)?.sequence, 2);
        yield* Queue.offer(fixture.eventQueue, terminal);
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.size(fixture.sent), 0);
        assert.equal(yield* Queue.size(fixture.dispatched), 0);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["command", "user_input"] as const)(
  "pushes a pending %s request once while ignoring internal and resolved requests",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        yield* Queue.take(fixture.received);
        const request = requestEvent(yield* DateTime.now, kind);
        yield* Ref.set(fixture.requests, [request.event.payload]);
        for (const [index, internalKind] of (
          ["dynamic_tool_call", "auth_refresh"] as const
        ).entries()) {
          yield* Queue.offer(fixture.eventQueue, {
            ...request,
            sequence: index + 1,
            event: {
              ...request.event,
              payload: {
                ...request.event.payload,
                id: RuntimeRequestId.make(internalKind),
                kind: internalKind,
              },
            },
          });
        }
        yield* Queue.offer(fixture.eventQueue, {
          ...request,
          sequence: 3,
          event: {
            ...request.event,
            payload: {
              ...request.event.payload,
              id: RuntimeRequestId.make("resolved"),
              status: "resolved",
            },
          },
        });
        yield* Queue.offer(fixture.eventQueue, { ...request, sequence: 4 });
        yield* bridge.subscribe.pipe(
          Stream.filter((state) => state.deliveries.length > 0),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal((yield* fixture.store.deliveries("test")).length, 1);
        yield* Queue.offer(fixture.eventQueue, { ...request, sequence: 5 });
        yield* TestClock.adjust("2 seconds");
        const text = yield* Queue.take(fixture.sent);
        assert.include(text, "任务等待确认");
        assert.include(text, "Final result");
        assert.equal((yield* fixture.store.connection)?.sequence, 5);
        assert.equal((yield* fixture.store.deliveries("test")).length, 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["replay", "queued"] as const)(
  "discards resolved request notifications during %s processing",
  (mode) =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const request = requestEvent(yield* DateTime.now);
      const resolved = {
        ...request,
        sequence: 2,
        event: {
          ...request.event,
          payload: {
            ...request.event.payload,
            status: "resolved",
            resolvedAt: yield* DateTime.now,
          },
        },
      } satisfies OrchestrationV2StoredEvent;
      yield* Ref.set(fixture.requests, [
        mode === "replay" ? resolved.event.payload : request.event.payload,
      ]);
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        yield* Queue.take(fixture.received);
        yield* Queue.offer(fixture.eventQueue, request);
        if (mode === "queued") {
          yield* bridge.subscribe.pipe(
            Stream.filter((state) => state.deliveries.length > 0),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* Ref.set(fixture.requests, [resolved.event.payload]);
        }
        yield* Queue.offer(fixture.eventQueue, resolved);
        yield* Queue.offer(fixture.eventQueue, {
          ...completedEvent(yield* DateTime.now),
          sequence: 3,
        });
        yield* bridge.subscribe.pipe(
          Stream.filter((state) =>
            state.deliveries.some((row) => row.preview.includes("任务完成")),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal((yield* fixture.store.deliveries("test")).length, 1);
        yield* TestClock.adjust("2 seconds");
        assert.include(yield* Queue.take(fixture.sent), "任务完成");
        assert.equal(yield* Queue.size(fixture.sent), 0);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("rechecks persisted request notifications before sending after restart", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    const request = requestEvent(yield* DateTime.now);
    yield* Ref.set(fixture.requests, [request.event.payload]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        yield* Queue.take(fixture.received);
        yield* Queue.offer(fixture.eventQueue, request);
        yield* bridge.subscribe.pipe(
          Stream.filter((state) => state.deliveries.length > 0),
          Stream.take(1),
          Stream.runDrain,
        );
      }).pipe(Effect.provide(fixture.layer)),
    );
    yield* Ref.set(fixture.requests, [{ ...request.event.payload, status: "resolved" }]);
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.send("Completion marker");
      yield* bridge.start;
      yield* TestClock.adjust("2 seconds");
      assert.equal(yield* Queue.take(fixture.sent), "Completion marker");
      assert.equal(yield* Queue.size(fixture.sent), 0);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("requires the one-time binding code when QR login has no scanner identity", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ inbound: true, binding: true });
    yield* fixture.store.save({ ...connection, userId: "", activated: false });
    fixture.bytes.set(
      "wechat-test",
      new TextEncoder().encode('{"token":"token","bindingCode":"VERIFY"}'),
    );
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.start;
      yield* TestClock.adjust("2 seconds");
      assert.include(yield* Queue.take(fixture.sent), "微信已连接");
      assert.equal((yield* fixture.store.connection)?.userId, "user");
      assert.equal(yield* Queue.size(fixture.dispatched), 0);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("ignores empty sender identities while waiting for the binding code", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({
      updates: () =>
        Effect.succeed({
          messages: [
            {
              message_id: 1,
              from_user_id: "",
              create_time_ms: 1,
              message_type: 1,
              item_list: [{ type: 1, text_item: { text: "injected" } }],
            },
            {
              message_id: 2,
              from_user_id: "",
              create_time_ms: 1,
              message_type: 1,
              item_list: [{ type: 1, text_item: { text: "/bind VERIFY" } }],
            },
          ],
          cursor: "after",
        }),
    });
    yield* fixture.store.save({ ...connection, userId: "", activated: false });
    fixture.bytes.set(
      "wechat-test",
      new TextEncoder().encode('{"token":"token","bindingCode":"VERIFY"}'),
    );
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.start;
      yield* Queue.take(fixture.received);
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* fixture.store.connection)?.userId, "");
      assert.equal((yield* fixture.store.connection)?.cursor, "after");
      assert.equal(yield* Queue.size(fixture.dispatched), 0);
      assert.equal((yield* fixture.store.inbox("test")).length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("does not forward private subagent results when project-wide push is enabled", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ nested: true });
    yield* fixture.store.save({ ...connection, pushAllThreads: true });
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.start;
      yield* Queue.take(fixture.received);
      yield* Queue.offer(fixture.eventQueue, {
        sequence: 1,
        event: {
          type: "run.updated",
          threadId: connection.threadId,
          payload: { id: "run", status: "completed" },
        },
      } as OrchestrationV2StoredEvent);
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* fixture.store.connection)?.sequence, 1);
      assert.equal(yield* Queue.size(fixture.sent), 0);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("takes over after a previous server lease expires instead of stopping its workers", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    assert.isTrue(yield* fixture.store.lease("previous-server", 0));
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.start;
      yield* TestClock.adjust("121 seconds");
      assert.equal(yield* Queue.take(fixture.received), 1);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("skips messages queued before resuming without granting their reply context", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ inbound: true });
    yield* fixture.store.save({ ...connection, enabledAt: 1000 });
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.start;
      yield* Queue.take(fixture.received);
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* fixture.store.connection)?.cursor, "after");
      assert.equal(yield* Queue.size(fixture.dispatched), 0);
      assert.isFalse(
        new TextDecoder().decode(fixture.bytes.get("wechat-test")).includes("new-context"),
      );
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("ignores an obsolete QR poll failure after pairing is cancelled", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ pendingLogin: true });
    yield* fixture.store.clear;
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.mutate({ type: "connect" });
      yield* bridge.start;
      yield* Queue.take(fixture.loginStarted);
      yield* bridge.mutate({ type: "cancel" });
      yield* Deferred.fail(fixture.loginGate, new WechatError({ reason: "network" }));
      yield* TestClock.adjust("2 seconds");
      const [snapshot] = yield* bridge.subscribe.pipe(Stream.take(1), Stream.runCollect);
      assert.equal(snapshot?.status, "unpaired");
      assert.isNull(snapshot?.error);
      assert.isNull(snapshot?.qrCode);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("parks idle polling fibers until woken by pairing or enabling", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ pendingLogin: true });
    yield* fixture.store.clear;
    let connectionReads = 0;
    const countedStore = Layer.succeed(
      Store.WechatStore,
      Store.WechatStore.of({
        ...fixture.store,
        connection: Effect.sync(() => {
          connectionReads += 1;
        }).pipe(Effect.andThen(fixture.store.connection)),
      }),
    );
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      yield* bridge.start;
      yield* Effect.yieldNow;
      const readsAfterStart = connectionReads;
      yield* TestClock.adjust("2 minutes");
      // Parked fibers must not poll store.connection every 2 seconds while unpaired.
      assert.equal(connectionReads, readsAfterStart);
      yield* bridge.mutate({ type: "connect" });
      yield* Queue.take(fixture.loginStarted);
    }).pipe(Effect.provide(Layer.merge(fixture.layer, countedStore)));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("pins Bot thread first in targets with effectiveBotName when botEnabled is true", () =>
  Effect.gen(function* () {
    const botThreadId = ThreadId.make("bot:wechat-1");
    const botProjectId = ProjectId.make("project:scratch");
    const secretLayer = Layer.mock(Secrets.ServerSecretStore)({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      remove: () => Effect.void,
    });
    const clientLayer = Layer.mock(Client.WechatClient)({});
    const threadLayer = Layer.mock(Threads.ThreadManagementService)({
      listProjectThreads: () =>
        Effect.succeed([
          {
            id: connection.threadId,
            projectId: connection.projectId,
            title: "Regular thread",
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: connection.threadId,
            },
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            updatedAt: DateTime.makeUnsafe(100),
          },
          {
            id: botThreadId,
            projectId: botProjectId,
            title: "Old Bot Title",
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: botThreadId,
            },
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            updatedAt: DateTime.makeUnsafe(50),
          },
        ]),
    });
    const eventLayer = Layer.mock(Events.EventSinkV2)({
      latestSequence: () => Effect.succeed(0),
      stream: () => Stream.empty,
    });
    const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botName: "哈基米",
      }),
      streamChanges: Stream.empty,
    });
    const layer = Bridge.layer.pipe(
      Layer.provide(
        Layer.mergeAll(secretLayer, settingsLayer, clientLayer, threadLayer, eventLayer),
      ),
    );
    yield* Effect.gen(function* () {
      const bridge = yield* Bridge.WechatBridge;
      const [snapshot] = yield* bridge.subscribe.pipe(Stream.take(1), Stream.runCollect);
      assert.deepEqual(snapshot?.targets, [
        { threadId: botThreadId, projectId: botProjectId, title: "哈基米" },
        { threadId: connection.threadId, projectId: connection.projectId, title: "Regular thread" },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "routes inbound messages and Bot completion pushes to the default Bot when no thread is selected",
  () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("bot:1");
      const botProjectId = ProjectId.make("project:scratch");
      const sent = yield* Queue.unbounded<string>();
      const dispatched = yield* Queue.unbounded<{
        commandId: CommandId;
        messageId: MessageId;
        text: string;
      }>();
      const eventQueue = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const received = yield* Queue.unbounded<number>();
      const bytes = new Map<string, Uint8Array>();
      const secretLayer = Layer.mock(Secrets.ServerSecretStore)({
        get: (key) => Effect.succeed(Option.fromUndefinedOr(bytes.get(key))),
        set: (key, value) =>
          Effect.sync(() => {
            bytes.set(key, value);
          }),
        remove: (key) =>
          Effect.sync(() => {
            bytes.delete(key);
          }),
      });
      let polls = 0;
      const clientLayer = Layer.succeed(Client.WechatClient, {
        begin: Effect.succeed({
          qrcode: "qr",
          qrcode_img_content: "https://liteapp.weixin.qq.com/qr",
        }),
        login: () =>
          Effect.succeed({
            status: "confirmed",
            bot_token: "token",
            ilink_bot_id: "bot",
            ilink_user_id: "user",
          }),
        updates: () =>
          Effect.gen(function* () {
            yield* Queue.offer(received, ++polls);
            if (polls > 1) return yield* Effect.never;
            return {
              messages: [
                {
                  message_id: 3,
                  from_user_id: "user",
                  create_time_ms: 1,
                  message_type: 1,
                  item_list: [{ type: 1, text_item: { text: "do it" } }],
                },
              ],
              cursor: "after",
            };
          }),
        send: (_account, input) => Queue.offer(sent, input.text).pipe(Effect.asVoid),
      });
      const botShell = {
        id: botThreadId,
        projectId: botProjectId,
        title: "哈基米",
        archivedAt: null,
        deletedAt: null,
        lineage: { relationshipToParent: "root" },
      };
      const botRecords = {
        thread: botShell,
        runs: [],
        messages: [{ runId: "run", role: "assistant", text: "Bot reply" }],
      } as unknown as OrchestrationV2ThreadProjection;
      const regularRecords = {
        ...records,
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const threadLayer = Layer.mock(Threads.ThreadManagementService)({
        getProjectThreadRecords: (input) =>
          Effect.succeed(input.threadId === botThreadId ? botRecords : regularRecords),
        getThreadRecords: (threadId) =>
          Effect.succeed(threadId === botThreadId ? botRecords : regularRecords),
        getThreadShell: (id) => Effect.succeed(id === botThreadId ? (botShell as never) : null),
        listProjectThreads: () =>
          Effect.succeed([
            {
              id: connection.threadId,
              projectId: connection.projectId,
              title: "Regular thread",
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: connection.threadId,
              },
              settledOverride: null,
              settledAt: null,
              snoozedUntil: null,
              updatedAt: DateTime.makeUnsafe(100),
            },
          ]),
        sendToThread: (input) => Queue.offer(dispatched, input).pipe(Effect.as({} as never)),
      });
      const eventLayer = Layer.mock(Events.EventSinkV2)({
        latestSequence: () => Effect.succeed(0),
        stream: (input) =>
          Stream.fromQueue(eventQueue).pipe(
            Stream.filter(
              (stored) =>
                input?.eventType === undefined ||
                (typeof input.eventType === "string"
                  ? stored.event.type === input.eventType
                  : input.eventType.includes(stored.event.type)),
            ),
          ),
      });
      const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "哈基米",
        }),
        streamChanges: Stream.empty,
      });
      const layer = Bridge.layer.pipe(
        Layer.provide(
          Layer.mergeAll(secretLayer, settingsLayer, clientLayer, threadLayer, eventLayer),
        ),
      );
      const store = yield* Store.WechatStore;
      yield* store.save({ ...connection, threadId: null, projectId: null });
      bytes.set("wechat-test", new TextEncoder().encode('{"token":"token"}'));

      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        const input = yield* Queue.take(dispatched);
        assert.equal(input.text, "do it");
        assert.equal(input.commandId, "wechat:test:3");
        // The inbound acknowledgement is delivered first; the completion push follows it.
        yield* TestClock.adjust("2 seconds");
        assert.include(yield* Queue.take(sent), "已接收");

        const [snapshot] = yield* bridge.subscribe.pipe(Stream.take(1), Stream.runCollect);
        assert.deepEqual(snapshot?.targets[0], {
          threadId: botThreadId,
          projectId: botProjectId,
          title: "哈基米",
        });

        const now = yield* DateTime.now;
        yield* Queue.offer(eventQueue, {
          sequence: 2,
          commandId: null,
          event: {
            id: EventId.make("bot-terminal"),
            type: "run.updated",
            threadId: botThreadId,
            occurredAt: now,
            payload: {
              id: RunId.make("run"),
              threadId: botThreadId,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
              providerThreadId: null,
              userMessageId: MessageId.make("message"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: null,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        } satisfies OrchestrationV2StoredEvent);
        yield* bridge.subscribe.pipe(
          Stream.filter((state) =>
            state.deliveries.some((row) => row.preview.includes("任务完成")),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* TestClock.adjust("2 seconds");
        const pushed = yield* Queue.take(sent);
        assert.include(pushed, "任务完成");
        assert.include(pushed, "Bot reply");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "backs off idle cycles without double-reading secrets, wakes immediately on enqueue, and renews lease at 30s",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const leaseExpiresAt = () =>
        sql<{ expires_at: number }>`SELECT expires_at FROM wechat_lease WHERE id = 1`.pipe(
          Effect.map((rows) => rows[0]?.expires_at ?? null),
        );
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        yield* Queue.take(fixture.received);
        yield* TestClock.adjust("10 seconds");
        // Initial receive (1) + initial cycle (1): no second read in sendPending and no 2s idle spins.
        assert.equal(fixture.secretReads(), 2);
        assert.equal(yield* leaseExpiresAt(), 120_000);

        yield* bridge.send("Immediate wake");
        assert.equal(yield* Queue.take(fixture.sent), "Immediate wake");
        yield* bridge.subscribe.pipe(
          Stream.filter((state) =>
            state.deliveries.some(
              (row) => row.preview.includes("Immediate wake") && row.status === "sent",
            ),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal(fixture.secretReads(), 3);
        assert.equal(yield* leaseExpiresAt(), 130_000);

        yield* TestClock.adjust("30 seconds");
        assert.equal(fixture.secretReads(), 4);
        assert.equal(yield* leaseExpiresAt(), 160_000);

        yield* Queue.offer(fixture.eventQueue, completedEvent(yield* DateTime.now));
        assert.include(yield* Queue.take(fixture.sent), "任务完成");
        yield* bridge.subscribe.pipe(
          Stream.filter((state) =>
            state.deliveries.some(
              (row) => row.preview.includes("任务完成") && row.status === "sent",
            ),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal(fixture.secretReads(), 5);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "stops retrying on expired context_token, keeps the alert across empty polls, and resumes on inbound renewal",
  () =>
    Effect.gen(function* () {
      const sentCalls = yield* Queue.unbounded<{ text: string; contextToken?: string }>();
      const updateQueue = yield* Queue.unbounded<{
        messages: ReadonlyArray<{
          message_id: number;
          from_user_id: string;
          create_time_ms: number;
          message_type: number;
          context_token?: string;
          item_list: ReadonlyArray<{ type: number; text_item: { text: string } }>;
        }>;
        cursor: string;
      }>();
      const bytes = new Map<string, Uint8Array>();
      bytes.set(
        "wechat-test",
        new TextEncoder().encode('{"token":"token","contextToken":"stale-context"}'),
      );
      const store = yield* Store.WechatStore;
      yield* store.save(connection);
      const layer = Bridge.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Secrets.ServerSecretStore)({
              get: (key) => Effect.sync(() => Option.fromUndefinedOr(bytes.get(key))),
              set: (key, value) => Effect.sync(() => void bytes.set(key, value)),
              remove: (key) => Effect.sync(() => void bytes.delete(key)),
            }),
            ServerSettings.layerTest(),
            Layer.succeed(Client.WechatClient, {
              begin: Effect.die("unused"),
              login: () => Effect.die("unused"),
              updates: () => Queue.take(updateQueue),
              send: (_account, input) =>
                Queue.offer(sentCalls, {
                  text: input.text,
                  ...(input.contextToken ? { contextToken: input.contextToken } : {}),
                }).pipe(
                  Effect.andThen(
                    input.contextToken === "fresh-context"
                      ? Effect.void
                      : Effect.fail(new WechatError({ reason: "context_expired" })),
                  ),
                ),
            }),
            Layer.mock(Threads.ThreadManagementService)({
              getProjectThreadRecords: () => Effect.succeed(records),
              getThreadRecords: () => Effect.succeed({ ...records, runtimeRequests: [] }),
              listProjectThreads: () => Effect.succeed([]),
              sendToThread: () => Effect.succeed({} as never),
            }),
            Layer.mock(Events.EventSinkV2)({
              latestSequence: () => Effect.succeed(0),
              stream: () => Stream.empty,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        yield* bridge.send("First push");
        const first = yield* Queue.take(sentCalls);
        assert.equal(first.text, "First push");
        assert.equal(first.contextToken, "stale-context");

        yield* bridge.subscribe.pipe(
          Stream.filter(
            (state) =>
              state.error === "context_expired" &&
              state.deliveries.some((d) => d.preview === "First push" && d.status === "failed"),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        // No 30s retries after context_expired.
        yield* TestClock.adjust("90 seconds");
        assert.equal(yield* Queue.size(sentCalls), 0);

        // An empty long-poll tick must not erase the context_expired alert.
        yield* Queue.offer(updateQueue, { messages: [], cursor: "c1" });
        yield* TestClock.adjust("3 seconds");
        const afterEmptyPoll = yield* bridge.subscribe.pipe(Stream.runHead);
        assert.equal(Option.getOrUndefined(afterEmptyPoll)?.error, "context_expired");

        // Subsequent automatic pushes fail locally without hitting WeChat again.
        yield* bridge.send("Second push");
        yield* bridge.subscribe.pipe(
          Stream.filter((state) =>
            state.deliveries.some((d) => d.preview === "Second push" && d.status === "failed"),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal(yield* Queue.size(sentCalls), 0);

        // An inbound user message with a fresh context_token clears the error and resumes delivery.
        yield* Queue.offer(updateQueue, {
          messages: [
            {
              message_id: 99,
              from_user_id: "user",
              create_time_ms: 100,
              message_type: 1,
              context_token: "fresh-context",
              item_list: [{ type: 1, text_item: { text: "/status" } }],
            },
          ],
          cursor: "c2",
        });
        const resumed = yield* Queue.take(sentCalls);
        assert.equal(resumed.contextToken, "fresh-context");
        assert.include(resumed.text, "Test thread");
        yield* bridge.subscribe.pipe(
          Stream.filter(
            (state) =>
              state.error === null &&
              state.deliveries.some(
                (d) => d.preview.includes("Test thread") && d.status === "sent",
              ),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "skips store.receive write transactions on empty polls with unchanged cursor and runs them on cursor or message updates",
  () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const receiveSpans = () => spans.filter((span) => span.name === "WechatStore.receive");
      const spanCountsAtPollStart: Array<number> = [];
      const fixture = yield* setup({
        updates: (poll) => {
          spanCountsAtPollStart.push(receiveSpans().length);
          switch (poll) {
            case 1:
              return Effect.succeed({ messages: [], cursor: "" });
            case 2:
              return Effect.succeed({ messages: [], cursor: "next" });
            case 3:
              return Effect.succeed({
                messages: [
                  {
                    message_id: 10,
                    from_user_id: "user",
                    create_time_ms: 1,
                    message_type: 1,
                    item_list: [{ type: 1, text_item: { text: "hello" } }],
                  },
                ],
                cursor: "next",
              });
            case 4:
              return Effect.succeed({
                messages: [
                  {
                    message_id: 11,
                    from_user_id: "stranger",
                    create_time_ms: 1,
                    message_type: 1,
                    item_list: [{ type: 1, text_item: { text: "ignored" } }],
                  },
                ],
                cursor: "next",
              });
            default:
              return Effect.never;
          }
        },
      });
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        assert.equal(yield* Queue.take(fixture.received), 1);

        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.take(fixture.received), 2);
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.take(fixture.received), 3);
        assert.equal((yield* fixture.store.connection)?.cursor, "next");

        const input = yield* Queue.take(fixture.dispatched);
        assert.equal(input.text, "hello");
        yield* bridge.subscribe.pipe(
          Stream.filter((state) => state.deliveries.some((row) => row.preview.includes("已接收"))),
          Stream.take(1),
          Stream.runDrain,
        );

        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.take(fixture.received), 4);
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.take(fixture.received), 5);
        assert.deepEqual(spanCountsAtPollStart, [0, 0, 1, 2, 2]);
      }).pipe(Effect.provide(fixture.layer), Effect.withTracer(tracer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "records contextTokenUpdatedAt on inbound refresh and annotates sanitized delivery failure diagnostics",
  () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const fixture = yield* setup({
        failSend: true,
        failSendReason: "protocol",
        updates: (poll) =>
          poll === 1
            ? Effect.succeed({
                messages: [
                  {
                    message_id: 20,
                    from_user_id: "user",
                    create_time_ms: 1,
                    message_type: 1,
                    context_token: "fresh-context-secret-12345",
                    item_list: [{ type: 1, text_item: { text: "ping" } }],
                  },
                ],
                cursor: "after-refresh",
              })
            : Effect.never,
      });
      yield* Effect.gen(function* () {
        const bridge = yield* Bridge.WechatBridge;
        yield* bridge.start;
        assert.equal(yield* Queue.take(fixture.received), 1);
        yield* Queue.take(fixture.dispatched);
        yield* Queue.take(fixture.sent);

        const saved = JSON.parse(new TextDecoder().decode(fixture.bytes.get("wechat-test"))) as {
          contextToken?: string;
          contextTokenUpdatedAt?: number;
        };
        assert.equal(saved.contextToken, "fresh-context-secret-12345");
        assert.isNumber(saved.contextTokenUpdatedAt);

        yield* TestClock.adjust("90 seconds");
        const pushText = "secret proactive push payload";
        yield* bridge.send(pushText);
        // Drain the retried reply deliveries triggered during the 90s clock advance.
        let sentText = yield* Queue.take(fixture.sent);
        while (sentText !== pushText) {
          sentText = yield* Queue.take(fixture.sent);
        }
        assert.equal(sentText, pushText);

        yield* bridge.subscribe.pipe(
          Stream.filter((state) => state.deliveries.some((row) => row.preview === pushText)),
          Stream.take(1),
          Stream.runDrain,
        );
        const failureSpans = spans.filter((span) => span.name === "WechatBridge.deliveryFailed");
        const pushFailure = failureSpans.find(
          (span) => span.attributes.get("wechat.delivery_kind") === "push",
        );
        assert.isDefined(pushFailure);
        assert.equal(pushFailure?.attributes.get("wechat.reason"), "protocol");
        assert.equal(pushFailure?.attributes.get("wechat.delivery_attempt"), 1);
        assert.equal(pushFailure?.attributes.get("wechat.delivery_next_status"), "pending");
        assert.equal(pushFailure?.attributes.get("wechat.has_context_token"), true);
        assert.equal(pushFailure?.attributes.get("wechat.text_length"), pushText.length);
        assert.isAtLeast(
          Number(pushFailure?.attributes.get("wechat.context_token_age_ms")),
          90_000,
        );
        for (const span of failureSpans) {
          for (const value of span.attributes.values()) {
            assert.notInclude(String(value), pushText);
            assert.notInclude(String(value), "fresh-context-secret-12345");
          }
        }
      }).pipe(Effect.provide(fixture.layer), Effect.withTracer(tracer));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);
