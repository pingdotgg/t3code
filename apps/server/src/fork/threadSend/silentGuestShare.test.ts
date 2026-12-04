import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  silentTriggerMessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../../config.ts";
import * as GuestShareService from "../../guest/GuestShareService.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "../../orchestration-v2/ResourceCleanupService.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestration = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "silent-guest-share" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-silent-guest-" });
const layerTest = GuestShareService.layer.pipe(
  Layer.provideMerge(
    CommandOutputHub.layer.pipe(
      Layer.provideMerge(
        layerOrchestration.pipe(
          Layer.provide(
            Layer.mock(ResourceCleanupService.ResourceCleanupService)({
              cleanupScheduledTasks: () => Effect.void,
              cleanupTerminals: () => Effect.void,
              cleanupPreviews: () => Effect.void,
              cleanupDevices: () => Effect.void,
              cleanupAttachments: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  ),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ),
  Layer.provideMerge(ServerSettings.layerTest({ guestSharingEnabled: true })),
  Layer.provide(
    Layer.mock(CloudManagedEndpointRuntime)({
      inspectConnector: Effect.succeed({
        pid: 1,
        readyConnections: 1,
        hostname: "env.t3.test",
        origin: null,
        protocol: "http2",
      }),
    }),
  ),
  Layer.provide(
    Layer.mock(AnalyticsService.AnalyticsService)({
      record: () => Effect.succeed(true),
      flush: Effect.void,
      recordOwners: () => Effect.void,
    }),
  ),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(DocumentText.layer),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const createSharedClassicThread = (suffix: string) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(`thread:classic-guest:${suffix}`);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${suffix}`),
      threadId,
      projectId: ProjectId.make(`project:classic-guest:${suffix}`),
      title: "Classic shared thread",
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const guestShares = yield* GuestShareService.GuestShareService;
    const { url } = yield* guestShares.create({ threadId });
    const credential = url.slice(url.indexOf("#") + 1);
    const { token: session } = yield* guestShares.redeem({ credential, name: "Guest" });
    return { threadId, orchestrator, guestShares, session };
  });

it.effect(
  "Classic Guest Share hides silent triggers from opening snapshot and live SSE events",
  () =>
    Effect.gen(function* () {
      const { threadId, orchestrator, guestShares, session } =
        yield* createSharedClassicThread("stream");
      const preSilentId = silentTriggerMessageId(MessageId.make("pre-silent-1"));
      const liveSilentId = silentTriggerMessageId(MessageId.make("live-silent-2"));

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:pre-silent"),
        threadId,
        messageId: preSilentId,
        text: "SECRET_PRE_SILENT_TRIGGER",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "agent",
        creationSource: "mcp",
      });

      const events = yield* guestShares.stream(session);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:live-silent"),
        threadId,
        messageId: liveSilentId,
        text: "SECRET_LIVE_SILENT_TRIGGER",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("cmd:close-stream"),
        threadId,
      });

      const received = Array.from(yield* Stream.runCollect(events));
      const snapshot = received.find((ev) => ev.type === "thread" && ev.item.kind === "snapshot");
      assert.isDefined(snapshot);
      if (snapshot?.type === "thread" && snapshot.item.kind === "snapshot") {
        const snapshotJson = JSON.stringify(snapshot.item);
        assert.isFalse(snapshotJson.includes("SECRET_PRE_SILENT_TRIGGER"));
        assert.isFalse(snapshotJson.includes("SECRET_LIVE_SILENT_TRIGGER"));
      }

      const liveLeaks = received.filter(
        (ev) =>
          ev.type === "thread" &&
          ev.item.kind === "event" &&
          JSON.stringify(ev.item.event).includes("SECRET_LIVE_SILENT_TRIGGER"),
      );
      assert.deepStrictEqual(liveLeaks, []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Classic Guest Share hides silent triggers from history pagination", () =>
  Effect.gen(function* () {
    const { threadId, guestShares, session } = yield* createSharedClassicThread("history");
    const sink = yield* EventSink.EventSinkV2;
    const silentId = silentTriggerMessageId(MessageId.make("old-silent"));
    const now = yield* DateTime.now;
    const baseMs = DateTime.toEpochMillis(now);
    const events: Array<Parameters<typeof sink.write>[0]["events"][number]> = [];

    const silentRunId = RunId.make("run:old-silent");
    events.push(
      {
        id: EventId.make("ev:run:old-silent"),
        type: "run.updated",
        threadId,
        runId: silentRunId,
        providerInstanceId: instanceId,
        occurredAt: DateTime.makeUnsafe(baseMs - 100_000),
        payload: {
          id: silentRunId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5.4" },
          providerThreadId: null as never,
          userMessageId: silentId,
          rootNodeId: NodeId.make("node:old-silent"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: DateTime.makeUnsafe(baseMs - 100_000),
          startedAt: DateTime.makeUnsafe(baseMs - 100_000),
          completedAt: DateTime.makeUnsafe(baseMs - 99_500),
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make("ev:msg:old-silent"),
        type: "message.updated",
        threadId,
        runId: silentRunId,
        providerInstanceId: instanceId,
        occurredAt: DateTime.makeUnsafe(baseMs - 100_000),
        payload: {
          id: silentId,
          threadId,
          runId: silentRunId,
          nodeId: NodeId.make("node:old-silent"),
          role: "user",
          text: "SECRET_HISTORY_SILENT_TRIGGER",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: DateTime.makeUnsafe(baseMs - 100_000),
          updatedAt: DateTime.makeUnsafe(baseMs - 100_000),
        },
      },
      {
        id: EventId.make("ev:item:old-silent"),
        type: "turn-item.updated",
        threadId,
        runId: silentRunId,
        providerInstanceId: instanceId,
        occurredAt: DateTime.makeUnsafe(baseMs - 100_000),
        payload: {
          id: TurnItemId.make("item:old-silent"),
          threadId,
          runId: silentRunId,
          nodeId: NodeId.make("node:old-silent"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "user_message",
          status: "completed",
          title: null,
          startedAt: DateTime.makeUnsafe(baseMs - 100_000),
          completedAt: DateTime.makeUnsafe(baseMs - 100_000),
          updatedAt: DateTime.makeUnsafe(baseMs - 100_000),
          messageId: silentId,
          text: "SECRET_HISTORY_SILENT_TRIGGER",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          inputIntent: "turn_start",
        },
      },
    );

    for (let i = 2; i <= 60; i += 1) {
      const t = DateTime.makeUnsafe(baseMs - (100 - i) * 1000);
      const rId = RunId.make(`run:filler:${i}`);
      const mId = MessageId.make(`msg:filler:${i}`);
      events.push(
        {
          id: EventId.make(`ev:run:filler:${i}`),
          type: "run.updated",
          threadId,
          runId: rId,
          providerInstanceId: instanceId,
          occurredAt: t,
          payload: {
            id: rId,
            threadId,
            ordinal: i,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5.4" },
            providerThreadId: null as never,
            userMessageId: mId,
            rootNodeId: NodeId.make(`node:filler:${i}`),
            activeAttemptId: null,
            status: "completed",
            requestedAt: t,
            startedAt: t,
            completedAt: t,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`ev:item:filler:${i}`),
          type: "turn-item.updated",
          threadId,
          runId: rId,
          providerInstanceId: instanceId,
          occurredAt: t,
          payload: {
            id: TurnItemId.make(`item:filler:${i}`),
            threadId,
            runId: rId,
            nodeId: NodeId.make(`node:filler:${i}`),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: i,
            type: "user_message",
            status: "completed",
            title: null,
            startedAt: t,
            completedAt: t,
            updatedAt: t,
            messageId: mId,
            text: `Normal message ${i}`,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
          },
        },
      );
    }
    yield* sink.write({ events });

    const [, opening] = Array.from(
      yield* Stream.runCollect(Stream.take(yield* guestShares.stream(session), 2)),
    );
    if (opening?.type !== "thread" || opening.item.kind !== "snapshot") {
      return assert.fail("Expected snapshot");
    }
    let cursor = opening.item.historyCursor ?? null;
    assert.isNotNull(cursor);

    const leakedInHistory: Array<string> = [];
    let normalCount = 0;
    while (cursor !== null) {
      const page: OrchestrationV2ThreadHistoryPage = yield* guestShares.history(session, cursor);
      for (const { item } of page.items) {
        if (item.type === "user_message" && item.messageId === silentId) {
          leakedInHistory.push(item.text);
        } else if (item.type === "user_message") {
          normalCount += 1;
        }
      }
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }
    assert.deepStrictEqual(leakedInHistory, []);
    assert.isAbove(normalCount, 0);
  }).pipe(Effect.provide(layerTest)),
);
