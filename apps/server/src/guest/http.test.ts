import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  GuestShareId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  GUEST_HISTORY_ROUTE,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  guestSessionCookieName,
  GUEST_ACTION_ROUTE,
  type GuestSubmitRequest,
} from "@t3tools/contracts/guestShare";
import { GuestStreamEvent, type GuestActionRequest } from "@t3tools/contracts/guestStream";
import {
  OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as RelayClient from "@t3tools/shared/relayClient";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "../cloud/RelayClientLedger.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as GuestShareService from "./GuestShareService.ts";
import * as GuestHttp from "./http.ts";

const decodeGuestStreamEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)),
);
const decodeHistoryPage = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);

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
    CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "guest-http" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  const layerSettings = ServerSettings.layerTest({ guestSharingEnabled: true });
  const layerThreadManagement = ThreadManagementService.layer.pipe(
    Layer.provide(layerOrchestration),
    Layer.provide(layerSettings),
    Layer.provide(layerConfig),
  );
  const layerSkillSources = Layer.succeed(
    GuestShareService.GuestSkillSources,
    GuestShareService.GuestSkillSources.of({
      workspaceRoot: () => Effect.undefined,
      workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
      provisionedSkills: Effect.succeed({}),
    }),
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
          tunnelChanged: Effect.succeed(false),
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
  return GuestShareService.layerWithSkillSources.pipe(
    Layer.provide(layerThreadManagement),
    Layer.provideMerge(CommandOutputHub.layer.pipe(Layer.provideMerge(layerOrchestration))),
    Layer.provide(ProviderRegistry.layerEmpty),
    Layer.provide(layerSkillSources),
    Layer.provideMerge(layerSettings),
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
      const threadId = ThreadId.make("thread:guest-compact");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const realGuestShares = yield* GuestShareService.GuestShareService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:guest-compact"),
        threadId,
        projectId: ProjectId.make("project:guest-compact"),
        title: "Compact guest wire check",
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("message:guest-compact"),
        threadId,
        messageId: MessageId.make("msg:guest-seed"),
        text: "Seed run",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const runId = (yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 10 }))
        .projection.runs[0]!.id;
      const now = yield* DateTime.now;
      const olderItemId = TurnItemId.make("item:guest-old");
      const latestItemId = TurnItemId.make("item:guest-latest");
      const turnItem = (id: TurnItemId, ordinal: number, payload: object) => ({
        id: EventId.make(`event:${id}`),
        type: "turn-item.updated" as const,
        threadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          id,
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          title: null,
          status: "completed" as const,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          messageId: MessageId.make(id),
          ...payload,
        } as OrchestrationV2TurnItem,
      });
      yield* eventSink.write({
        events: [
          turnItem(olderItemId, 1, {
            type: "assistant_message",
            text: "Older guest history check",
            streaming: false,
          }),
          ...Array.from({ length: 24 }, (_, index) =>
            turnItem(TurnItemId.make(`item:guest-ask-${index}`), index + 2, {
              type: "user_message",
              text: `Ask ${index}`,
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              attachments: [],
            }),
          ),
          turnItem(latestItemId, 26, {
            type: "assistant_message",
            text: "Compact guest wire check",
            streaming: false,
          }),
        ],
      });

      const { url } = yield* realGuestShares.create({ threadId });
      const credential = url.slice(url.indexOf("#") + 1);
      const { token, shareId } = yield* realGuestShares.redeem({ credential, name: "Sam" });

      const seenStreamOptions: Array<
        Parameters<GuestShareService.GuestShareService["Service"]["stream"]>[1]
      > = [];
      const layerApp = GuestHttp.layer.pipe(
        Layer.provideMerge(
          Layer.succeed(
            GuestShareService.GuestShareService,
            GuestShareService.GuestShareService.of({
              ...realGuestShares,
              stream: (session, options) => {
                seenStreamOptions.push(options);
                return realGuestShares.stream(session, options);
              },
            }),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
        ),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const cookie = `${guestSessionCookieName(shareId)}=${token}`;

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
      const defaultRawEventJson = yield* Effect.promise(() =>
        readFirstThreadSseEventJson(defaultStreamResponse),
      );
      const defaultRawEvent = decodeRawGuestSnapshotEvent(defaultRawEventJson);
      assert.isUndefined(defaultRawEvent.item.ids);
      const defaultDecodedEvent = decodeGuestStreamEvent(defaultRawEventJson);
      if (defaultDecodedEvent.type !== "thread" || defaultDecodedEvent.item.kind !== "snapshot") {
        return assert.fail("Expected a thread snapshot event.");
      }
      assert.isUndefined(defaultDecodedEvent.item.turnItemsOmitLocalVisible);
      assert.isAbove(defaultDecodedEvent.item.projection.turnItems.length, 0);
      const historyCursor = defaultDecodedEvent.item.historyCursor ?? null;
      assert.isNotNull(historyCursor);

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
      const rawEventJson = yield* Effect.promise(() => readFirstThreadSseEventJson(streamResponse));
      const rawEvent = JSON.parse(rawEventJson) as {
        readonly item: { readonly ids?: ReadonlyArray<string> };
      };
      assert.isArray(rawEvent.item.ids);
      const decodedEvent = decodeGuestStreamEvent(rawEventJson);
      if (decodedEvent.type !== "thread" || decodedEvent.item.kind !== "snapshot") {
        return assert.fail("Expected a thread snapshot event.");
      }
      assert.strictEqual(decodedEvent.item.turnItemsOmitLocalVisible, true);
      assert.strictEqual(decodedEvent.item.projection.turnItems.length, 0);
      assert.isTrue(
        decodedEvent.item.projection.visibleTurnItems.some((row) => row.item.id === latestItemId),
      );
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
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=${encodeURIComponent(historyCursor!)}`,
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
      assert.isTrue(decodedHistory.items.some((row) => row.item.id === olderItemId));
    }),
  ).pipe(Effect.provide(makeLayerGuest())),
);

it.live(
  "renews the guest cookie and decodes large messages and actions only for the named share",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const realGuestShares = yield* GuestShareService.GuestShareService;
        const shareId = GuestShareId.make("guest-wire");
        const token = "guest-session";
        const cookie = `${guestSessionCookieName(shareId)}=${token}`;
        const legacyExpiry = DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 90 }));
        const messages: GuestSubmitRequest[] = [];
        const actions: GuestActionRequest[] = [];
        const layer = GuestHttp.layer.pipe(
          Layer.provideMerge(
            Layer.succeed(
              GuestShareService.GuestShareService,
              GuestShareService.GuestShareService.of({
                ...realGuestShares,
                redeem: ({ credential }) =>
                  Effect.succeed({
                    shareId,
                    token,
                    permission: "full" as const,
                    expiresAt: credential === "legacy" ? legacyExpiry : null,
                  }),
                check: (session) =>
                  session === token
                    ? Effect.succeed({ permission: "full" as const, expiresAt: null })
                    : session === "trusted-session"
                      ? Effect.succeed({ permission: "trusted" as const, expiresAt: null })
                      : Effect.fail(
                          new GuestShareService.GuestShareAccessError({ reason: "invalid" }),
                        ),
                submit: (_, fields) =>
                  fields.text.length > 120_000
                    ? Effect.fail(
                        new GuestShareService.GuestShareAccessError({ reason: "too_long" }),
                      )
                    : Effect.sync(() => {
                        messages.push(fields);
                      }),
                act: (_, fields) =>
                  fields.type === "queue.hold"
                    ? Effect.fail(
                        new GuestShareService.GuestShareAccessError({ reason: "forbidden" }),
                      )
                    : Effect.sync(() => {
                        actions.push(fields);
                      }),
              }),
            ),
          ),
          Layer.provideMerge(
            Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(layer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const send = (path: string, body?: FormData | object, authenticated = true) =>
          Effect.promise(() =>
            handler(
              new Request(`http://localhost${path}?share=${shareId}`, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                  ...(authenticated ? { cookie } : {}),
                  ...(body instanceof FormData ? {} : { "content-type": "application/json" }),
                },
                ...(body === undefined
                  ? {}
                  : { body: body instanceof FormData ? body : JSON.stringify(body) }),
              }),
            ),
          );
        const redeem = `${GUEST_ROUTE_PREFIX}/redeem`;
        for (const response of [
          yield* send(redeem, { credential: "invite", name: "Sam" }, false),
          yield* send(`${GUEST_ROUTE_PREFIX}/session`),
        ]) {
          assert.equal(response.status, 204);
          const header = response.headers.get("set-cookie") ?? "";
          for (const part of [
            cookie,
            "max-age=34560000",
            "path=/api/guest",
            "httponly",
            "secure",
            "samesite=strict",
          ]) {
            assert.include(header.toLowerCase(), part);
          }
        }
        const legacy = yield* send(redeem, { credential: "legacy", name: "Sam" }, false);
        assert.match(legacy.headers.get("set-cookie")?.toLowerCase() ?? "", /max-age=(?:89|90);/);
        const text = "x".repeat(80_000);
        const expectTooLarge = Effect.fn(function* (response: Response) {
          assert.equal(response.status, 400);
          assert.propertyVal(yield* Effect.promise(() => response.json()), "reason", "too_large");
        });
        yield* expectTooLarge(yield* send(redeem, { credential: text, name: "Sam" }, false));
        yield* expectTooLarge(
          yield* Effect.promise(() =>
            handler(
              new Request("http://localhost" + redeem, {
                method: "POST",
                headers: { "content-length": String(64 * 1024 + 1) },
              }),
            ),
          ),
        );
        const path = `${GUEST_ROUTE_PREFIX}/messages`;
        assert.equal((yield* send(path, { shareId, text })).status, 204);
        assert.equal((yield* send(path, { shareId: "other", text })).status, 400);
        assert.equal((yield* send(path, {}, false)).status, 403);
        const oversized = "x".repeat(1024 * 1024);
        yield* expectTooLarge(yield* send(path, { shareId, text: oversized }));
        yield* expectTooLarge(
          yield* send(GUEST_ACTION_ROUTE, {
            shareId,
            type: "queued_run.edit",
            runId: "run",
            text: oversized,
          }),
        );
        const nonFullAction = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${GUEST_ACTION_ROUTE}?share=${shareId}`, {
              method: "POST",
              headers: {
                cookie: `${guestSessionCookieName(shareId)}=trusted-session`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                shareId,
                type: "queued_run.edit",
                runId: "run",
                text: oversized,
              }),
            }),
          ),
        );
        assert.equal(nonFullAction.status, 403);
        assert.propertyVal(
          yield* Effect.promise(() => nonFullAction.json()),
          "reason",
          "forbidden",
        );
        const data = new FormData();
        data.set("shareId", shareId);
        data.set("text", text);
        data.set("dispatchMode", "queue_after_active");
        data.set("explicitQueue", "true");
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
        data.set("modelSelection", JSON.stringify(modelSelection));
        assert.equal((yield* send(path, data)).status, 204);
        assert.deepEqual(
          messages.map((message) => message.text),
          [text, text],
        );
        assert.deepInclude(messages[1], {
          dispatchMode: "queue_after_active",
          explicitQueue: true,
          modelSelection,
        });
        data.set("modelSelection", "{");
        assert.equal((yield* send(path, data)).status, 400);
        const large = yield* send(path, { shareId, text: text + text });
        assert.equal(large.status, 400);
        assert.propertyVal(yield* Effect.promise(() => large.json()), "reason", "too_long");
        const edit: GuestActionRequest = {
          shareId,
          type: "queued_run.edit",
          runId: RunId.make("run"),
          text,
        };
        assert.equal((yield* send(GUEST_ACTION_ROUTE, edit)).status, 204);
        assert.equal((yield* send(GUEST_ACTION_ROUTE, { ...edit, shareId: "other" })).status, 400);
        assert.equal(
          (yield* send(GUEST_ACTION_ROUTE, { shareId, type: "queue.hold" })).status,
          403,
        );
        assert.equal((yield* send(GUEST_ACTION_ROUTE, {}, false)).status, 403);
        assert.deepEqual(actions, [edit]);
      }),
    ).pipe(Effect.provide(makeLayerGuest())),
);
