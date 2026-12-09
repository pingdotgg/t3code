import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, EventId, MessageId, ProjectId, ThreadId, TurnItemId } from "@t2code/contracts/baseSchemas";
import { GUEST_HISTORY_ROUTE, GUEST_ROUTE_PREFIX, GUEST_SHARE_PARAM, guestSessionCookieName } from "@t2code/contracts/guestShare";
import { GuestStreamEvent } from "@t2code/contracts/guestStream";
import { OrchestrationV2ThreadHistoryPage, type OrchestrationV2TurnItem } from "@t2code/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { GuestShareId, OrchestrationV2TurnItem } from "@t2code/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Stream from "effect/Stream";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { buildBoundedThreadStreamSnapshot } from "../orchestration-v2/ThreadStream.ts";
import { GuestShareService } from "./GuestShareService.ts";
import * as GuestHttp from "./http.ts";

const decodeGuestStreamEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)),
);
const decodeHistoryPage = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const decodeTurnItem = Schema.decodeUnknownEffect(OrchestrationV2TurnItem);

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for guest HTTP wire tests"),
} satisfies ProviderAdapter.ProviderAdapter["Service"];

const makeLayerGuest = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-guest-http-" });
  const layerPolicy = ManagedPolicy.layerTest({
    schemaVersion: 1,
    organization: "Test",
    limits: { telemetry: false },
  });
  const layerOrchestration = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "guest-http" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  const layerRelayClient = Layer.unwrap(
    Effect.map(ServerConfig.ServerConfig, (config) =>
      RelayClient.layerCloudflared({ baseDir: config.baseDir }),
    ),
  );
  const layerConnect = Layer.effect(
    ManagedEndpointRuntime.CloudManagedEndpointRuntime,
    Effect.map(ManagedEndpointRuntime.CloudManagedEndpointRuntime, (real) =>
      ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
        ...real,
        inspectConnector: Effect.succeed({
          pid: 1,
          readyConnections: 1,
          hostname: "env.t3.test",
          origin: null,
          protocol: "http2",
          connectedOrConfiguredAt: Effect.succeed(0),
        }),
      }),
    ),
  ).pipe(
    Layer.provide(ManagedEndpointRuntime.layer),
    Layer.provide(layerRelayClient),
    Layer.provide(RelayClientLedger.layerTest),
    Layer.provide(layerPolicy),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerAnalytics = AnalyticsService.layer.pipe(
    Layer.provide(layerPolicy),
    Layer.provide(FetchHttpClient.layer),
  );
  return GuestShareService.layer.pipe(
    Layer.provideMerge(CommandOutputHub.layer.pipe(Layer.provideMerge(layerOrchestration))),
    Layer.provide(ProviderRegistry.layerEmpty),
    Layer.provideMerge(ServerSettings.layerTest({ guestSharingEnabled: true })),
    Layer.provide(layerConnect),
    Layer.provide(layerAnalytics),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const decodeGuestSseDiscriminator = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.optional(Schema.String),
    }),
  ),
);
const decodeRawGuestSnapshotEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      item: Schema.Struct({
        ids: Schema.optional(Schema.Array(Schema.String)),
      }),
    }),
  ),
);

async function readFirstThreadSseEventJson(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  assert.isDefined(reader);
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader!.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const json = line.slice("data: ".length);
        const parsed = decodeGuestSseDiscriminator(json);
        if (parsed.type === "thread") return json;
      }
      if (done) break;
    }
  } finally {
    await reader!.cancel();
  }
  return assert.fail("Expected a thread SSE event.");
}

it.live("negotiates compact guest SSE snapshots and history pages on the wire", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const shareId = GuestShareId.make("share-compact");
      const threadId = ThreadId.make("thread:guest-compact");
      const now = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
      const base = idleThreadProjection(liveThreadShell(threadId, { activeRunId: null }));
      const turnItem = yield* decodeTurnItem({
        id: "item:guest-1",
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "assistant_message",
        status: "completed",
        title: null,
        messageId: "msg:guest-1",
        text: "Compact guest wire check",
        streaming: false,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const projection = {
        ...base,
        turnItems: [turnItem],
        visibleTurnItems: [
          {
            sourceThreadId: threadId,
            sourceItemId: turnItem.id,
            visibility: "local" as const,
            position: 0,
            item: turnItem,
          },
        ],
      };
      const seenStreamOptions: Array<Parameters<GuestShareService["Service"]["stream"]>[1]> = [];
      const layerApp = GuestHttp.layer.pipe(
        Layer.provideMerge(
          Layer.mock(GuestShareService)({
            stream: (_session, options) => {
              seenStreamOptions.push(options);
              return Effect.succeed(
                Stream.succeed<GuestStreamEvent>({
                  type: "thread",
                  item: buildBoundedThreadStreamSnapshot({
                    snapshotSequence: 4,
                    projection,
                    ...(options?.compactTurnItems === true ? { compactTurnItems: true } : {}),
                    ...(options?.dedupeBodies === true ? { dedupeBodies: true } : {}),
                    ...(options?.compactIds === true ? { compactIds: true } : {}),
                  }),
                }),
              );
            },
            history: () =>
              Effect.succeed({
                snapshotSequence: 4,
                items: projection.visibleTurnItems,
                nextCursor: null,
                hasMoreHistory: false,
              }),
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
        ),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const cookie = `${guestSessionCookieName(shareId)}=session-token`;

      // Default requests without opt-in flags stay uncompacted for older guest pages.
      const defaultStreamResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_ROUTE_PREFIX}/stream?${GUEST_SHARE_PARAM}=${shareId}`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(defaultStreamResponse.status, 200);
      assert.strictEqual(
        defaultStreamResponse.headers.get("cache-control"),
        "no-store, no-transform",
      );
      const defaultSseText = yield* Effect.promise(() => defaultStreamResponse.text());
      const defaultDataLine = defaultSseText.split("\n").find((line) => line.startsWith("data: "));
      assert.isDefined(defaultDataLine);
      const defaultRawEvent = JSON.parse(defaultDataLine!.slice("data: ".length)) as {
        readonly item: { readonly ids?: ReadonlyArray<string> };
      };
      assert.isUndefined(defaultRawEvent.item.ids);
      const defaultDecodedEvent = decodeGuestStreamEvent(defaultDataLine!.slice("data: ".length));
      assert.strictEqual(defaultDecodedEvent.type, "thread");
      if (defaultDecodedEvent.type === "thread" && defaultDecodedEvent.item.kind === "snapshot") {
        assert.isUndefined(defaultDecodedEvent.item.turnItemsOmitLocalVisible);
        assert.strictEqual(defaultDecodedEvent.item.projection.turnItems.length, 1);
      }

      const streamResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_ROUTE_PREFIX}/stream?${GUEST_SHARE_PARAM}=${shareId}&compactTurnItems=1&dedupeBodies=1&compactIds=1&textDeltas=1&compactItemBodies=1&pruneOffWindowMessages=1`,
            {
              headers: { cookie },
            },
          ),
        ),
      );
      assert.strictEqual(streamResponse.status, 200);
      assert.strictEqual(streamResponse.headers.get("cache-control"), "no-store, no-transform");
      const sseText = yield* Effect.promise(() => streamResponse.text());
      const dataLine = sseText.split("\n").find((line) => line.startsWith("data: "));
      assert.isDefined(dataLine);
      const rawEventJson = dataLine!.slice("data: ".length);
      const rawEvent = JSON.parse(rawEventJson) as {
        readonly item: { readonly ids?: ReadonlyArray<string> };
      };
      assert.isArray(rawEvent.item.ids);
      const decodedEvent = decodeGuestStreamEvent(rawEventJson);
      assert.strictEqual(decodedEvent.type, "thread");
      if (decodedEvent.type === "thread" && decodedEvent.item.kind === "snapshot") {
        assert.strictEqual(decodedEvent.item.turnItemsOmitLocalVisible, true);
        assert.strictEqual(decodedEvent.item.projection.turnItems.length, 0);
        assert.strictEqual(decodedEvent.item.projection.visibleTurnItems[0]?.item.id, turnItem.id);
      }
      assert.deepStrictEqual(seenStreamOptions, [
        {
          compactTurnItems: false,
          dedupeBodies: false,
          compactIds: false,
          textDeltas: false,
          compactItemBodies: false,
          pruneOffWindowMessages: false,
        },
        {
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
          textDeltas: true,
          compactItemBodies: true,
          pruneOffWindowMessages: true,
        },
      ]);

      const defaultHistoryResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=c1`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(defaultHistoryResponse.status, 200);
      const defaultRawHistory = (yield* Effect.promise(() => defaultHistoryResponse.json())) as {
        readonly ids?: ReadonlyArray<string>;
      };
      assert.isUndefined(defaultRawHistory.ids);

      const historyResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=${encodeURIComponent(historyCursor!)}&compactIds=1&compactItemBodies=1`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(historyResponse.status, 200);
      const rawHistory = (yield* Effect.promise(() => historyResponse.json())) as {
        readonly ids?: ReadonlyArray<string>;
      };
      assert.isArray(rawHistory.ids);
      const decodedHistory = decodeHistoryPage(rawHistory);
      assert.strictEqual(decodedHistory.items[0]?.item.id, turnItem.id);
    }),
  ),
);
