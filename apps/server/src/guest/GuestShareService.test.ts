import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import type { GuestSharePermission } from "@t3tools/contracts/guestShare";
import type { GuestStreamEvent } from "@t3tools/contracts/guestStream";
import type {
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
  GuestAction,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  createAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { docxFixture, docxParagraph } from "../../testkit/docxFixture.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as GuestShareService from "./GuestShareService.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for guest shares"),
} satisfies ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestration = Layer.mergeAll(
  layerDatabase,
  CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "guest-share-service" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const layerConnect = (getHostname: Effect.Effect<string | null>) =>
  Layer.succeed(
    CloudManagedEndpointRuntime,
    CloudManagedEndpointRuntime.of({
      applyConfig: () => Effect.succeed({ status: "disabled" }),
      inspectConnector: Effect.map(getHostname, (value) => ({
        pid: 1,
        readyConnections: 1,
        hostname: value,
        origin: null,
        protocol: "http2",
        connectedOrConfiguredAt: Effect.succeed(0),
        tunnelChanged: Effect.succeed(false),
      })),
      readinessChanged: Stream.empty,
      recoveryRequests: Stream.empty,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.empty,
      tunnelWanted: Stream.empty,
      withLinkStateLock: (effect) => effect,
    }),
  );
const provider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready" as const,
  auth: { status: "authenticated" as const, email: "private@example.com" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  runtimePaths: { homePath: "/private", shadowHomePath: null },
  slashCommands: [],
  skills: [],
  models: [{ slug: "gpt-5.1-codex", name: "Codex", capabilities: null, isCustom: false }],
};
const disabled = ProviderInstanceId.make("disabled");
const uninstalled = ProviderInstanceId.make("uninstalled");
const layerProviders = Layer.effect(
  ProviderRegistry.ProviderRegistry,
  Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
    ProviderRegistry.ProviderRegistry.of({
      ...base,
      getProviders: Effect.succeed([
        provider,
        { ...provider, instanceId: disabled, enabled: false },
        { ...provider, instanceId: uninstalled, installed: false },
      ]),
      refreshWorkspaceSnapshot: ({ cwd, instanceId: selected }) => {
        assert.equal(cwd, "/work/project");
        assert.equal(selected, instanceId);
        return Effect.succeed([
          {
            instanceId,
            driver: adapter.driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-10-01T00:00:00.000Z",
            version: "1.0",
            models: [],
            slashCommands: [],
            skills: [{ name: "machine-only", enabled: true }],
            workspaceSnapshots: [
              {
                cwd,
                checkedAt: "2026-10-01T00:00:00.000Z",
                slashCommands: [],
                skills: [
                  {
                    name: "poteto-mode",
                    enabled: true,
                    displayName: "Poteto",
                    path: "/private/SKILL.md",
                    description: "Private details",
                  },
                  { name: "POTETO-mode", enabled: true },
                  { name: "disabled", enabled: false },
                  { name: "hidden", enabled: true, userInvocable: false },
                  { name: "blocked", enabled: true },
                ],
              },
            ],
          },
        ]);
      },
    }),
  ),
).pipe(Layer.provide(ProviderRegistry.layerEmpty));
const layerSkillSources = Layer.succeed(
  GuestShareService.GuestSkillSources,
  GuestShareService.GuestSkillSources.of({
    workspaceRoot: () => Effect.undefined,
    workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
    provisionedSkills: Effect.succeed({ codex: [{ name: "provisioned", enabled: true }] }),
  }),
);
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-guest-share-" });
// The real cleanup also closes terminals, previews and devices; these tests only need the files gone.
const layerCleanup = Layer.effect(
  ResourceCleanupService.ResourceCleanupService,
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    return {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: () => Effect.void,
      cleanupPreviews: () => Effect.void,
      cleanupDevices: () => Effect.void,
      cleanupAttachments: (attachmentIds) =>
        Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
            return path === null ? Effect.void : fileSystem.remove(path).pipe(Effect.orDie);
          },
          { discard: true },
        ),
    };
  }),
).pipe(
  Layer.provide(layerConfig),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerAnalytics = Layer.succeed(
  AnalyticsService.AnalyticsService,
  makeTestAnalytics(() => Effect.succeed(true)),
);
const makeLayerTest = (
  getHostname: Effect.Effect<string | null> = Effect.succeed("env.t3.test"),
  localAgentRuns = true,
) => {
  const configLayer = localAgentRuns
    ? layerConfig
    : Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, localAgentRuns: false })),
      ).pipe(Layer.provide(layerConfig));
  const settingsLayer = ServerSettings.layerTest({
    guestSharingEnabled: true,
    disabledSkills: ["BLOCKED"],
  });
  const orchestrationLayer = layerOrchestration.pipe(Layer.provide(layerCleanup));
  const threadManagementLayer = ThreadManagementService.layer.pipe(
    Layer.provide(orchestrationLayer),
    Layer.provide(settingsLayer),
    Layer.provide(configLayer),
  );
  return GuestShareService.layerWithSkillSources.pipe(
    Layer.provide(threadManagementLayer),
    Layer.provideMerge(CommandOutputHub.layer.pipe(Layer.provideMerge(orchestrationLayer))),
    Layer.provide(layerProviders),
    Layer.provide(layerSkillSources),
    Layer.provideMerge(settingsLayer),
    Layer.provide(layerConnect(getHostname)),
    Layer.provide(layerAnalytics),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};
const layerTest = makeLayerTest();

const threadId = ThreadId.make("thread:guest-share-service");

const shareThreadFor = Effect.fn(function* (
  threadId: ThreadId,
  permission?: GuestSharePermission,
  worktreePath: string | null = null,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:guest-share-service"),
    title: "Review me",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    createdBy: "user",
    creationSource: "web",
  });
  const guestShares = yield* GuestShareService.GuestShareService;
  const { url, share } = yield* guestShares.create({ threadId, permission });
  assert.isNull(share.expiresAt);
  assert.isTrue(url.startsWith("https://env.t3.test/guest#"));
  const credential = url.slice(url.indexOf("#") + 1);
  return { orchestrator, guestShares, credential, share };
});
const shareThread = shareThreadFor(threadId);

it.effect("spends an invite once and ends the guest stream when the owner stops sharing", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const again = yield* Effect.exit(guestShares.redeem({ credential, name: "Eve" }));
    assert.isTrue(Exit.isFailure(again));
    yield* TestClock.adjust("31 days");
    assert.deepEqual(yield* guestShares.check(session), {
      permission: "approval",
      expiresAt: null,
    });
    // An invite token is not a session token.
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.stream(credential))));

    const events = yield* guestShares.stream(session);
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-guest-share"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.deepEqual(
      received.map((event) => (event.type === "thread" ? event.item.kind : event.type)),
      ["view", "snapshot", "ended"],
    );
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.stream(session))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.check(session))));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("streams the owner's thread events after the share and a snapshot", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const events = yield* guestShares.stream(session);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-message"),
      threadId,
      messageId: MessageId.make("message:owner"),
      text: "Fix the login bug",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-after-message"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.equal(received.at(-1)?.type, "ended");
    const turnItems = received.flatMap((event) =>
      event.type === "thread" &&
      event.item.kind === "event" &&
      event.item.event.type === "turn-item.updated"
        ? [event.item.event.payload]
        : [],
    );
    assert.deepEqual(
      turnItems.flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
      ["Fix the login bug"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("starts a stream with the runs and items already in the thread", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-message-before"),
      threadId,
      messageId: MessageId.make("message:before"),
      text: "Fix the login bug",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const [view, snapshot] = Array.from(
      yield* Stream.runCollect(Stream.take(yield* guestShares.stream(session), 2)),
    );
    assert.equal(view?.type, "view");
    if (snapshot?.type !== "thread" || snapshot.item.kind !== "snapshot") {
      return assert.fail("Expected the thread snapshot second.");
    }
    assert.equal(snapshot.item.projection.runs.length, 1);
    assert.include(
      snapshot.item.projection.visibleTurnItems.map((row) => row.item.type),
      "user_message",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("redeems only a short invite whose signature and share id are both current", () =>
  Effect.gen(function* () {
    const { guestShares, credential: replaced } = yield* shareThread;
    const { url } = yield* guestShares.create({ threadId });
    const credential = url.slice(url.indexOf("#") + 1);
    assert.match(credential, /^[\w-]{22}\.[\w-]{22}$/);

    const [shareId, signature] = credential.split(".");
    const tampered = `${shareId}.${signature!.startsWith("A") ? "B" : "A"}${signature!.slice(1)}`;
    for (const rejected of [tampered, replaced]) {
      const error = yield* Effect.flip(guestShares.redeem({ credential: rejected, name: "Eve" }));
      assert.equal(error.reason, "invalid");
    }
    assert.isTrue(
      Exit.isSuccess(yield* Effect.exit(guestShares.redeem({ credential, name: "Sam" }))),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("closes an open guest stream when T3 Connect stops serving the link's host", () =>
  Effect.gen(function* () {
    const hostname = yield* Ref.make<string | null>("env.t3.test");
    yield* Effect.gen(function* () {
      const { guestShares, credential } = yield* shareThread;
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
      const collecting = yield* Stream.runCollect(yield* guestShares.stream(session)).pipe(
        Effect.forkChild,
      );
      yield* Ref.set(hostname, null);
      yield* TestClock.adjust("30 seconds");
      // No `ended`: the browser reconnects, and the host check refuses it while Connect is gone.
      const received = Array.from(yield* Fiber.join(collecting));
      assert.deepEqual(
        received.map((event) => (event.type === "thread" ? event.item.kind : event.type)),
        ["view", "snapshot"],
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.stream(session))));
      yield* Ref.set(hostname, "env.t3.test");
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(guestShares.stream(session))));
    }).pipe(Effect.provide(makeLayerTest(Ref.get(hostname))));
  }),
);

it.effect("coalesces concurrent connector checks and keeps retried waiters interruptible", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const gate = yield* Ref.make<Deferred.Deferred<string | null> | null>(null);
    const probe = Effect.gen(function* () {
      yield* Ref.update(calls, (n) => n + 1);
      const currentGate = yield* Ref.get(gate);
      return currentGate === null ? "env.t3.test" : yield* Deferred.await(currentGate);
    });
    yield* Effect.gen(function* () {
      const { guestShares, credential } = yield* shareThread;
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });

      // 1) Concurrent checks share a single in-flight probe.
      const firstGate = yield* Deferred.make<string | null>();
      yield* Ref.set(gate, firstGate);
      yield* Ref.set(calls, 0);
      const batch = yield* Effect.forkChild(
        Effect.all(
          [guestShares.check(session), guestShares.check(session), guestShares.check(session)],
          { concurrency: "unbounded" },
        ),
      );
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(calls), 1);
      yield* Deferred.succeed(firstGate, "env.t3.test");
      yield* Fiber.join(batch);
      assert.equal(yield* Ref.get(calls), 1);

      // 2) If the leading check is interrupted, the waiter retries and stays interruptible.
      const leaderGate = yield* Deferred.make<string | null>();
      yield* Ref.set(gate, leaderGate);
      yield* Ref.set(calls, 0);
      const leader = yield* Effect.forkChild(guestShares.check(session));
      yield* Effect.yieldNow;
      const waiter = yield* Effect.forkChild(guestShares.check(session));
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(calls), 1);
      const retryGate = yield* Deferred.make<string | null>();
      yield* Ref.set(gate, retryGate);
      yield* Fiber.interrupt(leader);
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(calls), 2);
      yield* Fiber.interrupt(waiter);
      const exit = yield* Fiber.await(waiter);
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.provide(makeLayerTest(probe)));
  }),
);

it.effect(
  "encodes live streaming updates as fused text-delta frames when textDeltas is enabled",
  () =>
    Effect.gen(function* () {
      const { orchestrator, guestShares, credential } = yield* shareThread;
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
      const eventSink = yield* EventSink.EventSinkV2;
      const runId = yield* ownerRun;
      const now = yield* DateTime.now;
      const messageId = MessageId.make("msg:delta");
      const itemId = TurnItemId.make("item:delta");

      const collecting = yield* Stream.runCollect(
        yield* guestShares.stream(session, {
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
          textDeltas: true,
          compactItemBodies: true,
          pruneOffWindowMessages: true,
        }),
      ).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      const writeChunk = (index: number, text: string, streaming: boolean) =>
        eventSink.write({
          events: [
            {
              id: EventId.make(`evt:delta-msg-${index}`),
              type: "message.updated",
              threadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: messageId,
                threadId,
                runId,
                nodeId: null,
                role: "assistant",
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                streaming,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`evt:delta-item-${index}`),
              type: "turn-item.updated",
              threadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 10,
                type: "assistant_message",
                messageId,
                text,
                streaming,
                status: streaming ? "running" : "completed",
                title: null,
                startedAt: now,
                completedAt: streaming ? null : now,
                updatedAt: now,
              },
            },
          ],
        });

      yield* writeChunk(1, "Hello ", true);
      yield* TestClock.adjust("60 millis");
      yield* writeChunk(2, "Hello world!", false);
      yield* TestClock.adjust("60 millis");
      yield* orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("close:delta"),
        threadId,
      });

      const received = Array.from(yield* Fiber.join(collecting));
      const deltas = received.flatMap((event) =>
        event.type === "thread" && event.item.kind === "text-delta" ? [event.item] : [],
      );
      assert.equal(deltas.length, 1);
      const delta = deltas[0]!;
      if (delta.target !== "message") {
        return assert.fail(`Expected a message text-delta, got ${delta.target}`);
      }
      assert.equal(delta.offset, 6);
      assert.equal(delta.chunk, "world!");
      assert.equal(delta.done, true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses new links and every guest request while the beta is off", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const collecting = yield* Stream.runCollect(yield* guestShares.stream(session)).pipe(
      Effect.forkChild,
    );
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ guestSharingEnabled: false });
    // An open stream closes at the next access check.
    yield* TestClock.adjust("30 seconds");
    yield* Fiber.join(collecting);
    assert.equal((yield* Effect.flip(guestShares.create({ threadId }))).reason, "disabled");
    assert.equal((yield* Effect.flip(guestShares.check(session))).reason, "inactive");
    // Turning it back on lets the same guest back in.
    yield* settings.updateSettings({ guestSharingEnabled: true });
    assert.isTrue(Exit.isSuccess(yield* Effect.exit(guestShares.check(session))));
  }).pipe(Effect.provide(layerTest)),
);

const legacyShare = Effect.gen(function* () {
  const shared = yield* shareThread;
  const { id: shareId, host } = shared.share;
  yield* shared.orchestrator.dispatch({
    type: "thread.guest-share.open",
    commandId: CommandId.make("legacy-expiry"),
    threadId,
    shareId,
    host,
    expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 20 })),
  });
  return shared;
});

it.effect("ends an open guest stream at a legacy link's expiry", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* legacyShare;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const collecting = yield* Stream.runCollect(yield* guestShares.stream(session)).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust("20 seconds");
    const received = Array.from(yield* Fiber.join(collecting));
    assert.equal(received.at(-1)?.type, "ended");
    assert.equal((yield* Effect.flip(guestShares.check(session))).reason, "inactive");
  }).pipe(Effect.provide(layerTest)),
);

const ownerRun = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("owner-message-for-command"),
    threadId,
    messageId: MessageId.make("message:command"),
    text: "Build it",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });
  const { runs } = (yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 10 }))
    .projection;
  return runs[0]!.id;
});

const writeItem = (
  id: string,
  fields:
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
        "type" | "status" | "input" | "output" | "savedOutputPath"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
        "type" | "status" | "fileName" | "diffStr" | "oldStr" | "newStr"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
        "type" | "status" | "toolName" | "input" | "output"
      >,
) =>
  Effect.gen(function* () {
    const runId = yield* ownerRun;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:${id}`),
          type: "turn-item.updated",
          threadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            startedAt: now,
            completedAt: fields.status === "running" ? null : now,
            updatedAt: now,
            ...fields,
          },
        },
      ],
    });
    return TurnItemId.make(id);
  });

it.effect("gives the guest a command's detail and output, but no file diffs", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const command = yield* writeItem("item:command", {
      type: "command_execution",
      status: "completed",
      input: "ls /work/src",
      output: "/work/src/auth.ts\n",
      savedOutputPath: "/home/private/tool-results/log.txt",
    });

    const detail = (yield* guestShares.item(session, command)).item;
    assert.deepInclude(detail, {
      input: "ls /work/src",
      output: "/work/src/auth.ts\n",
      savedOutputPath: null,
    });
    const edit = yield* writeItem("item:edit", {
      type: "file_change",
      status: "completed",
      fileName: "src/auth.ts",
      diffStr: "-const token = 1;\n+const token = 2;\n",
    });
    const write = yield* writeItem("item:write", {
      type: "file_change",
      status: "completed",
      fileName: "src/config.ts",
      oldStr: "",
      newStr: "export const key = 1;\n",
    });
    for (const [id, fileName] of [
      [edit, "src/auth.ts"],
      [write, "src/config.ts"],
    ] as const) {
      const change = (yield* guestShares.item(session, id)).item;
      assert.deepInclude(change, { type: "file_change", fileName });
      assert.doesNotHaveAnyKeys(change, ["diffStr", "oldStr", "newStr"]);
    }
    const frames = Array.from(
      yield* Stream.runCollect(yield* guestShares.commandOutput(session, command)),
    );
    assert.deepEqual(frames, [
      {
        kind: "replace",
        text: "/work/src/auth.ts\n",
        savedOutputPath: null,
        truncated: false,
        running: false,
      },
    ]);
    // Only with a session, and only for an item of this thread.
    const refused: ReadonlyArray<Effect.Effect<unknown, GuestShareService.GuestShareAccessError>> =
      [
        guestShares.item(credential, command),
        guestShares.commandOutput(credential, command),
        guestShares.item(session, "item:elsewhere"),
      ];
    for (const request of refused) {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(request)));
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["view", "approval", "trusted", "full"] as const)(
  "shows file diffs according to %s permission in snapshots, live updates and details",
  (permission) =>
    Effect.gen(function* () {
      const { orchestrator, guestShares, credential } = yield* shareThreadFor(threadId, permission);
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
      const diffStr = "-const token = 1;\n+const token = 2;\n";
      const fileText = { oldStr: "const token = 1;", newStr: "const token = 2;" };
      const write = yield* writeItem("item:write", {
        type: "file_change",
        status: "completed",
        fileName: "src/auth.ts",
        ...fileText,
      });
      const written = (yield* guestShares.item(session, write)).item;
      if (permission === "full") assert.deepInclude(written, fileText);
      else assert.doesNotHaveAnyKeys(written, ["diffStr", "oldStr", "newStr"]);
      const failedEdit = (id: string) =>
        writeItem(id, {
          type: "file_change",
          status: "failed",
          fileName: "src/auth.ts",
          diffStr,
        });
      const before = yield* failedEdit("item:failed-before");

      const events = yield* guestShares.stream(session);
      const during = yield* failedEdit("item:failed-during");
      const detail = (yield* guestShares.item(session, before)).item;
      yield* orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("close-after-failed-edit"),
        threadId,
      });
      const received = Array.from(yield* Stream.runCollect(events));
      const view = received[0];
      if (view?.type !== "view") return assert.fail("Expected the share view first");
      assert.equal(view.view.permission, permission);
      if (permission === "full") {
        assert.deepEqual(view.view.providers, [
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            models: [{ slug: "gpt-5.1-codex", name: "Codex", capabilities: null }],
          },
        ]);
        assert.isNull(view.view.maxRuntimeMode);
      } else {
        assert.doesNotHaveAnyKeys(view.view, ["providers", "maxRuntimeMode"]);
      }
      const changes = received.flatMap((event) => {
        if (event.type !== "thread") return [];
        if (event.item.kind === "snapshot") {
          return [
            ...event.item.projection.turnItems,
            ...event.item.projection.visibleTurnItems.map((row) => row.item),
          ];
        }
        return event.item.kind === "event" && event.item.event.type === "turn-item.updated"
          ? [event.item.event.payload]
          : [];
      });
      const failed = changes.filter(
        (item) => item.type === "file_change" && item.status === "failed",
      );
      assert.includeMembers(
        failed.map((item) => item.id),
        [before, during],
      );
      for (const change of [...failed, detail]) {
        assert.deepInclude(change, { status: "failed", fileName: "src/auth.ts" });
        if (permission === "full") assert.propertyVal(change, "diffStr", diffStr);
        else assert.doesNotHaveAnyKeys(change, ["diffStr", "oldStr", "newStr"]);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["view", "approval", "trusted", "full"] as const)(
  "pages older guest turns with %s permission",
  (permission) =>
    Effect.gen(function* () {
      const { guestShares, credential } = yield* shareThreadFor(threadId, permission);
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
      const runId = yield* ownerRun;
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const shot = `${directory}/old.png`;
      yield* fileSystem.writeFile(shot, PNG);
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const base = { threadId, runId, nodeId: null, providerThreadId: null, providerTurnId: null };
      const turnItem = (id: string, ordinal: number, payload: object) => ({
        id: EventId.make(`event:${id}`),
        type: "turn-item.updated" as const,
        threadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          ...base,
          id: TurnItemId.make(id),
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
          turnItem("item:old-edit", 1, {
            type: "file_change",
            status: "failed",
            fileName: "src/auth.ts",
            diffStr: "-const token = 1;\n+const token = 2;\n",
          }),
          turnItem("item:old-image", 2, {
            type: "assistant_message",
            text: `![Old](${shot})`,
            streaming: false,
          }),
          ...Array.from({ length: 30 }, (_, index) =>
            turnItem(`item:ask-${index}`, index + 3, {
              type: "user_message",
              text: `Ask ${index}`,
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              attachments: [],
            }),
          ),
        ],
      });

      const [, opening] = Array.from(
        yield* Stream.runCollect(Stream.take(yield* guestShares.stream(session), 2)),
      );
      if (opening?.type !== "thread" || opening.item.kind !== "snapshot") {
        return assert.fail("Expected the thread snapshot second.");
      }
      const ids = (rows: ReadonlyArray<{ readonly sourceItemId: string }>) =>
        rows.map((row) => row.sourceItemId);
      assert.notInclude(ids(opening.item.projection.visibleTurnItems), "item:old-image");
      let cursor = opening.item.historyCursor ?? null;
      assert.isNotNull(cursor);
      // The page has not shown the old reply yet, so its image does not load.
      assert.equal((yield* Effect.flip(guestShares.media(session, shot))).reason, "unavailable");
      // Only a session pages.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.history(credential, cursor!))));

      const older: Array<string> = [];
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* guestShares.history(session, cursor);
        older.push(...ids(page.items));
        for (const { item } of page.items) {
          if (item.id !== "item:old-edit") continue;
          if (permission === "full")
            assert.propertyVal(item, "diffStr", "-const token = 1;\n+const token = 2;\n");
          else assert.notProperty(item, "diffStr");
        }
        cursor = page.hasMoreHistory ? page.nextCursor : null;
      }
      assert.includeMembers(older, ["item:old-image", "item:old-edit"]);
      assert.deepStrictEqual(yield* guestShares.media(session, shot), {
        path: shot,
        mimeType: "image/png",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each(["thread.guest-share.close", "thread.archive"] as const)(
  "ends a running command's output on %s",
  (type) =>
    Effect.gen(function* () {
      const { orchestrator, guestShares, credential } = yield* shareThread;
      const commandOutputs = yield* CommandOutputHub.CommandOutputHub;
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
      const command = yield* writeItem("item:running", {
        type: "command_execution",
        status: "running",
        input: "ls /work/src",
        output: "before-close\n",
      });
      const opened = yield* Deferred.make<void>();
      const collecting = yield* (yield* guestShares.commandOutput(session, command)).pipe(
        Stream.tap(() => Deferred.succeed(opened, undefined)),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(opened);
      // Let the periodic revocation fiber finish its initial open-share check and enter its 30s wait.
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type,
        commandId: CommandId.make(`${type}-during-command`),
        threadId,
      });
      yield* commandOutputs.append({ threadId, itemId: command, chunk: "SECRET_AFTER_CLOSE\n" });
      yield* TestClock.adjust("1 second");
      const endedBeforeRecheck = collecting.pollUnsafe() !== undefined;
      // Advance past the fallback poll so an unpatched server finishes cleanly and fails on the leak assertion.
      yield* TestClock.adjust("30 seconds");
      const frames = Array.from(yield* Fiber.join(collecting));
      assert.isFalse(frames.some((frame) => frame.text.includes("SECRET_AFTER_CLOSE")));
      assert.isTrue(endedBeforeRecheck);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(guestShares.commandOutput(session, command))),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("ends a running command's output when the link expires, before the next recheck", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* legacyShare;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const command = yield* writeItem("item:running", {
      type: "command_execution",
      status: "running",
      input: "ls /work/src",
      output: "before-expiry\n",
    });
    const opened = yield* Deferred.make<void>();
    const collecting = yield* (yield* guestShares.commandOutput(session, command)).pipe(
      Stream.tap(() => Deferred.succeed(opened, undefined)),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(opened);
    yield* TestClock.adjust(19_999);
    assert.isUndefined(collecting.pollUnsafe());
    yield* TestClock.adjust(2);
    assert.isDefined(collecting.pollUnsafe());
  }).pipe(Effect.provide(layerTest)),
);

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13);
const MIB = 1024 * 1024;

/** Files as the multipart parser leaves them: on disk, with the browser's name and type. */
const uploadsOf = Effect.fn(function* (
  files: ReadonlyArray<{
    readonly name: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
  }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped();
  return yield* Effect.forEach(files, (file, index) => {
    const path = `${directory}/${index}`;
    return fileSystem
      .writeFile(path, file.bytes)
      .pipe(Effect.as({ name: file.name, contentType: file.contentType, path }));
  });
});
const png = (name: string, sizeBytes = PNG.length) => {
  const bytes = new Uint8Array(sizeBytes);
  bytes.set(PNG);
  return { name, contentType: "image/png", bytes };
};

/** Every stored attachment file. */
const storedFiles = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readDirectory(attachmentsDir).pipe(Effect.orElseSucceed(() => []));
});

const joinedGuest = Effect.gen(function* () {
  const shared = yield* shareThread;
  const { token: session, shareId } = yield* shared.guestShares.redeem({
    credential: shared.credential,
    name: "Sam",
  });
  return { ...shared, session, shareId };
});

const waitingMessages = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
  return thread.guestShare?.messages ?? [];
});

it.effect.each(["approval", "trusted"] as const)(
  "checks %s messages against the provider limit including the attribution",
  (permission) =>
    Effect.gen(function* () {
      const { guestShares, credential } = yield* shareThreadFor(threadId, permission);
      const { token: session, shareId } = yield* guestShares.redeem({ credential, name: "Sam" });
      const prefix =
        permission === "trusted"
          ? "Message from guest Sam:\n\n"
          : "Message from guest Sam, sent by the owner:\n\n";
      const text = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS - prefix.length);
      yield* guestShares.submit(session, { shareId, text }, []);
      assert.equal((yield* waitingMessages)[0]?.text, text);
      const tooLong = yield* Effect.flip(
        guestShares.submit(
          session,
          {
            shareId,
            text: text + "x",
          },
          [],
        ),
      );
      assert.equal(tooLong.reason, "too_long");
      for (const option of [
        { dispatchMode: "start_immediately" },
        { explicitQueue: true },
        { deliveryIntent: "auto" },
        { modelSelection: { instanceId, model: "other" } },
      ] as const) {
        const refused = yield* Effect.flip(
          guestShares.submit(session, { shareId, text: "hi", ...option }, []),
        );
        assert.equal(refused.reason, "forbidden");
      }
      assert.equal(
        (yield* Effect.flip(guestShares.act(session, { shareId, type: "queue.hold" }))).reason,
        "forbidden",
      );
      assert.lengthOf(yield* waitingMessages, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("lets a full guest send and manage attributed turns until the link closes", () =>
  Effect.gen(function* () {
    const { guestShares, credential, orchestrator } = yield* shareThreadFor(threadId, "full");
    const { token, shareId } = yield* guestShares.redeem({ credential, name: "Sam" });
    const act = (action: GuestAction) => guestShares.act(token, { shareId, ...action });
    for (const instanceId of [disabled, uninstalled]) {
      const unavailable = { instanceId, model: "other" };
      assert.equal(
        (yield* Effect.flip(
          guestShares.submit(token, { shareId, text: "Hi", modelSelection: unavailable }, []),
        )).reason,
        "unavailable",
      );
      assert.equal(
        (yield* Effect.flip(
          act({ type: "thread.model_selection.set", modelSelection: unavailable }),
        )).reason,
        "unavailable",
      );
    }
    const modelSelection = { instanceId, model: "other" };
    yield* act({ type: "thread.model_selection.set", modelSelection });
    yield* act({ type: "thread.runtime_mode.set", runtimeMode: "approval-required" });
    yield* act({ type: "thread.interaction_mode.set", interactionMode: "plan" });
    const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
    assert.deepInclude(thread, {
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const submit = (text: string) => guestShares.submit(token, { shareId, text }, []);
    assert.equal((yield* Effect.flip(submit("/LOGOUT"))).reason, "forbidden");
    assert.equal(
      (yield* Effect.flip(submit("x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1)))).reason,
      "too_long",
    );
    const first = "/review ".padEnd(PROVIDER_SEND_TURN_MAX_INPUT_CHARS, "x");
    yield* submit(first);
    for (const text of ["two", "three", "four"]) yield* submit(text);
    const records = orchestrator.getThreadRecords(threadId, ["runs", "messages", "turnItems"]);
    const { messages, runs } = yield* records;
    assert.deepEqual(yield* waitingMessages, []);
    assert.lengthOf(messages, 4);
    const sent = messages.find((message) => message.text === first);
    assert.deepInclude(sent?.context?.guest, { name: "Sam", text: first, shareId });
    assert.isDefined(sent?.context?.guest?.guestMessageId);
    const queued = runs.filter((run) => run.status === "queued");
    assert.lengthOf(queued, 3);
    const runId = queued[0]!.id;
    const edit = (text: string) => act({ type: "queued_run.edit", runId, text });
    assert.equal((yield* Effect.flip(edit("/logout"))).reason, "forbidden");
    assert.equal(
      (yield* Effect.flip(edit("x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1)))).reason,
      "too_long",
    );
    yield* edit("updated");
    const updated = yield* records;
    const edited = updated.messages.find((message) => message.id === queued[0]!.userMessageId);
    assert.equal(edited?.text, "updated");
    assert.deepInclude(edited?.context?.guest, { name: "Sam", text: "updated", shareId });
    const targetRunId = sent!.runId!;
    yield* act({
      type: "queued_run.steer",
      queuedRunId: queued[2]!.id,
      targetRunId,
    });
    assert.equal(
      (yield* records).runs.find((run) => run.id === queued[2]!.id)?.steerWhenReadyRunId,
      targetRunId,
    );
    yield* act({ type: "queue.hold" });
    assert.isTrue((yield* records).runs.find((run) => run.id === runId)?.queueHeld);
    yield* act({ type: "queue.resume" });
    assert.isNotTrue((yield* records).runs.find((run) => run.id === runId)?.queueHeld);
    const cancelled = queued[1]!.id;
    yield* act({ type: "queued_run.cancel", runId: cancelled });
    assert.equal((yield* records).runs.find((run) => run.id === cancelled)?.status, "cancelled");
    yield* act({
      type: "run.interrupt",
      runId: targetRunId,
      holdQueue: true,
    });
    assert.isTrue((yield* records).runs.find((run) => run.id === runId)?.queueHeld);
    yield* act({ type: "queued_run.start", runId });
    const started = yield* records;
    const row = started.turnItems.find(
      (item) => item.type === "user_message" && item.messageId === edited?.id,
    );
    assert.deepInclude(row, { text: "updated", context: edited?.context });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-full"),
      threadId,
    });
    assert.equal((yield* Effect.flip(submit("too late"))).reason, "inactive");
    assert.equal((yield* Effect.flip(edit("too late"))).reason, "inactive");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses too many files, too many bytes, and images that are not what they say", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinedGuest;
    const before = yield* storedFiles;
    const refused = [
      ["too_many_files", [1, 2, 3, 4, 5].map((index) => png(`${index}.png`))],
      ["too_large", [png("big.png", 10 * MIB + 1)]],
      ["unsupported_file", [{ name: "logo.svg", contentType: "image/svg+xml", bytes: PNG }]],
      [
        "unsupported_file",
        [{ name: "page.png", contentType: "image/png", bytes: new TextEncoder().encode("<html>") }],
      ],
      [
        "unsupported_file",
        [{ name: "empty.txt", contentType: "text/plain", bytes: new Uint8Array() }],
      ],
    ] as const;
    for (const [reason, files] of refused) {
      const error = yield* Effect.flip(
        guestShares.submit(session, { shareId, text: "Look" }, yield* uploadsOf(files)),
      );
      assert.equal(error.reason, reason);
    }
    // Nothing is kept from a refused message, and no message waits.
    assert.deepEqual(yield* storedFiles, before);
    assert.deepEqual(yield* waitingMessages, []);

    const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const notes = docxFixture(docxParagraph("Available"));
    yield* guestShares.submit(
      session,
      { shareId, text: "" },
      yield* uploadsOf([
        png("screen.png"),
        // A direction override would make this name read as a PDF.
        {
          name: "notes\u202Efdp.html",
          contentType: "text/html",
          bytes: new TextEncoder().encode("<b>"),
        },
        {
          name: "notes.docx",
          contentType: DOCX_MIME,
          bytes: notes,
        },
      ]),
    );
    const [message] = yield* waitingMessages;
    assert.deepEqual(
      message?.attachments?.map(({ type, name, mimeType, sizeBytes }) => ({
        type,
        name,
        mimeType,
        sizeBytes,
      })),
      [
        { type: "image", name: "screen.png", mimeType: "image/png", sizeBytes: PNG.length },
        { type: "file", name: "notes_fdp.html", mimeType: "text/html", sizeBytes: 3 },
        { type: "file", name: "notes.docx", mimeType: DOCX_MIME, sizeBytes: notes.length },
      ],
    );
    // Agents read a guest's documents through the same extracted text as the owner's uploads.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const document = resolveAttachmentPath({
      attachmentsDir,
      attachment: message!.attachments![2]!,
    });
    assert.isNotNull(document);
    const extracted = yield* DocumentText.resolveExtractedTextPath(document);
    assert.isDefined(extracted);
    assert.include(yield* (yield* FileSystem.FileSystem).readFileString(extracted), "Available");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("deletes a waiting message's files when the owner dismisses it or stops sharing", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, session, shareId } = yield* joinedGuest;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* guestShares.submit(
      session,
      { shareId, text: "First" },
      yield* uploadsOf([png("a.png")]),
    );
    yield* guestShares.submit(
      session,
      { shareId, text: "Second" },
      yield* uploadsOf([png("b.png")]),
    );
    const [first, second] = yield* waitingMessages;
    const fileOf = (message: typeof first) => message!.attachments![0]!.id;
    const stored = yield* storedFiles;
    assert.isTrue(stored.some((entry) => entry.startsWith(fileOf(first))));

    yield* orchestrator.dispatch({
      type: "thread.guest-message.dismiss",
      commandId: CommandId.make("dismiss-first"),
      threadId,
      guestMessageId: first!.id,
    });
    yield* worker.drain();
    const afterDismiss = yield* storedFiles;
    assert.isFalse(afterDismiss.some((entry) => entry.startsWith(fileOf(first))));
    assert.isTrue(afterDismiss.some((entry) => entry.startsWith(fileOf(second))));
    // A dismissed message's file is no longer the guest's to load.
    assert.isTrue(
      Exit.isFailure(yield* Effect.exit(guestShares.attachment(session, fileOf(first)))),
    );

    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-with-files"),
      threadId,
    });
    yield* worker.drain();
    assert.isFalse((yield* storedFiles).some((entry) => entry.startsWith(fileOf(second))));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "restricts viewing and sends trusted messages on the same thread without a pending request",
  () =>
    Effect.gen(function* () {
      const { orchestrator, guestShares, credential } = yield* shareThreadFor(
        threadId,
        "approval",
        "/work/project",
      );
      const approval = yield* guestShares.redeem({ credential, name: "Sam" });
      assert.equal((yield* Effect.flip(guestShares.skills(approval.token))).reason, "forbidden");
      const join = Effect.fn(function* (permission: "view" | "trusted" | "full") {
        const { url } = yield* guestShares.create({ threadId, permission });
        const guest = yield* guestShares.redeem({
          credential: new URL(url).hash.slice(1),
          name: "Sam",
        });
        const first = yield* (yield* guestShares.stream(guest.token)).pipe(Stream.runHead);
        assert.isTrue(
          first._tag === "Some" &&
            first.value.type === "view" &&
            first.value.view.permission === permission,
        );
        return guest;
      });
      const viewer = yield* join("view");
      yield* guestShares.check(viewer.token);
      assert.equal((yield* Effect.flip(guestShares.skills(viewer.token))).reason, "forbidden");
      assert.equal(
        (yield* Effect.flip(guestShares.check(viewer.token, "submit"))).reason,
        "view_only",
      );
      const send = (guest: typeof viewer) =>
        guestShares.submit(guest.token, { shareId: guest.shareId, text: "Hi" }, []);
      assert.equal((yield* Effect.flip(send(viewer))).reason, "view_only");
      assert.equal(
        (yield* Effect.flip(
          guestShares.act(viewer.token, { shareId: viewer.shareId, type: "queue.hold" }),
        )).reason,
        "forbidden",
      );
      const expectedSkills = [
        { name: "provisioned" },
        { name: "poteto-mode", displayName: "Poteto" },
      ];
      const full = yield* join("full");
      assert.deepEqual(yield* guestShares.skills(full.token), expectedSkills);
      const guest = yield* join("trusted");
      assert.deepEqual(yield* guestShares.skills(guest.token), expectedSkills);
      assert.equal((yield* Effect.flip(send(viewer))).reason, "inactive");
      yield* guestShares.submit(
        guest.token,
        { shareId: guest.shareId, text: "$poteto-mode review" },
        yield* uploadsOf([png("example.png")]),
      );
      const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      assert.lengthOf(runs, 1);
      const [message] = thread.guestShare!.messages;
      assert.equal(message!.status, "sent");
      const sent = (yield* orchestrator.getMessagesById(threadId, [runs[0]!.userMessageId])).get(
        runs[0]!.userMessageId,
      );
      assert.equal(sent?.text, "Message from guest Sam:\n\n$poteto-mode review");
      assert.equal(sent?.context?.guest?.shareId, guest.shareId);
      assert.equal(sent?.context?.guest?.guestMessageId, message!.id);
      assert.equal(sent?.attachments[0]?.name, "example.png");
      yield* send(guest);
      const second = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      assert.lengthOf(second.runs, 2);
      assert.isTrue(second.runs.some((run) => run.status === "queued"));
      yield* orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("stop-trusted"),
        threadId,
      });
      assert.equal((yield* Effect.flip(send(guest))).reason, "inactive");
      assert.equal((yield* Effect.flip(guestShares.skills(guest.token))).reason, "inactive");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("sends a guest's files as the guest's message and keeps them the guest's to load", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, session, shareId } = yield* joinedGuest;
    yield* guestShares.submit(
      session,
      { shareId, text: "See this" },
      yield* uploadsOf([png("a.png")]),
    );
    const [message] = yield* waitingMessages;
    const pending = message!.attachments!;
    // Served while it waits.
    const served = yield* guestShares.attachment(session, pending[0]!.id);
    assert.equal(served.attachment.mimeType, "image/png");

    // The day-old pending-upload sweep leaves a waiting guest's files alone.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    // Any pending upload counts as stale at the end of time.
    sweepStalePendingAttachments({ attachmentsDir, nowMs: Number.MAX_SAFE_INTEGER });
    const copied = pending[0]!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-files"),
      threadId,
      messageId: MessageId.make("message:guest-files"),
      guestMessageId: message!.id,
      text: "",
      attachments: [copied],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const items = (yield* orchestrator.getThreadSnapshotWindow(threadId, {
      rowLimit: 20,
    })).projection.visibleTurnItems.map((entry) => entry.item);
    const sent = items.find(
      (item) => item.type === "user_message" && item.context?.guest?.guestMessageId === message!.id,
    );
    assert.deepInclude(sent, { attachments: [copied] });
    if (sent?.type !== "user_message") return;
    assert.deepEqual(sent.context?.guest, {
      guestMessageId: message!.id,
      name: "Sam",
      text: "See this",
      shareId,
    });
    // The guest loads the thread's copy from their own row.
    const fromRow = yield* guestShares.attachment(session, copied.id);
    assert.equal(fromRow.attachment.id, copied.id);

    // Still theirs after their share's message list has trimmed it away.
    for (let index = 0; index < 21; index += 1) {
      yield* guestShares.submit(session, { shareId, text: `note ${index}` }, []);
      const [waiting] = (yield* waitingMessages).filter((next) => next.status === "pending");
      yield* orchestrator.dispatch({
        type: "thread.guest-message.dismiss",
        commandId: CommandId.make(`dismiss-note-${index}`),
        threadId,
        guestMessageId: waiting!.id,
      });
    }
    assert.isFalse((yield* waitingMessages).some((next) => next.id === message!.id));
    assert.equal((yield* guestShares.attachment(session, copied.id)).attachment.id, copied.id);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("serves the shared thread's files to its guest, never another thread's", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, session } = yield* joinedGuest;
    // Another thread's guest attaches a file.
    const other = yield* shareThreadFor(ThreadId.make("thread:other-share"));
    const otherGuest = yield* guestShares.redeem({ credential: other.credential, name: "Eve" });
    yield* guestShares.submit(
      otherGuest.token,
      { shareId: otherGuest.shareId, text: "Mine" },
      yield* uploadsOf([png("eve.png")]),
    );
    const { thread: otherThread } = yield* orchestrator.getThreadRecords(
      ThreadId.make("thread:other-share"),
      [],
    );
    const othersFile = otherThread.guestShare!.messages[0]!.attachments![0]!.id;
    assert.isTrue(
      Exit.isSuccess(yield* Effect.exit(guestShares.attachment(otherGuest.token, othersFile))),
    );

    // The owner sends a message with an image of their own.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const ownerImage = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "secret.png",
      mimeType: "image/png",
      sizeBytes: PNG.length,
    };
    yield* fileSystem.writeFile(
      resolveAttachmentPath({ attachmentsDir, attachment: ownerImage })!,
      PNG,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-image"),
      threadId,
      messageId: MessageId.make("message:owner-image"),
      text: "My screen",
      attachments: [ownerImage],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });

    // Finding a file must not decode the rest of the thread: this row fails if it is decoded.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-unrelated"),
      threadId,
      messageId: MessageId.make("message:owner-unrelated"),
      text: "Unrelated",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_messages
      SET payload_json = json_remove(payload_json, '$.role')
      WHERE message_id = 'message:owner-unrelated'
    `;

    // The guest sees the thread as the owner does, files included.
    assert.equal(
      (yield* guestShares.attachment(session, ownerImage.id)).attachment.id,
      ownerImage.id,
    );
    for (const id of [othersFile, "pending-missing"]) {
      const error = yield* Effect.flip(guestShares.attachment(session, id));
      assert.equal(error.reason, "unavailable");
    }
    // Nor with the other share's id on this page.
    assert.equal(
      (yield* Effect.flip(
        guestShares.submit(session, { shareId: otherGuest.shareId, text: "x" }, []),
      )).reason,
      "stale_page",
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("gives a fork's guest the files on messages the fork shows from its source", () =>
  Effect.gen(function* () {
    const { orchestrator } = yield* shareThread;
    const guestShares = yield* GuestShareService.GuestShareService;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const ownerImage = Effect.fn(function* (name: string) {
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make(createAttachmentId(threadId)!),
        name,
        mimeType: "image/png",
        sizeBytes: PNG.length,
      };
      yield* fileSystem.writeFile(
        resolveAttachmentPath({ attachmentsDir, attachment: image })!,
        PNG,
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`owner:${name}`),
        threadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [image],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      return image;
    });
    const inherited = yield* ownerImage("before.png");
    const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("event:run-done"),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    const forkId = ThreadId.make("thread:guest-share-fork");
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork"),
      sourceThreadId: threadId,
      targetThreadId: forkId,
      sourcePoint: { type: "run", runId: run.id },
      createdBy: "user",
      creationSource: "web",
    });
    const later = yield* ownerImage("after.png");
    const { url } = yield* guestShares.create({ threadId: forkId });
    const { token: session } = yield* guestShares.redeem({
      credential: url.slice(url.indexOf("#") + 1),
      name: "Sam",
    });

    assert.equal(
      (yield* guestShares.attachment(session, inherited.id)).attachment.id,
      inherited.id,
    );
    // The source's messages after the fork point are not part of the fork.
    assert.equal(
      (yield* Effect.flip(guestShares.attachment(session, later.id))).reason,
      "unavailable",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("serves an image on the host only when an agent reply the guest sees shows it", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares } = yield* shareThread;
    const runId = yield* ownerRun;
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const shot = `${directory}/my shot.png`;
    const fileUrl = `${directory}/file-url.png`;
    const page = `${directory}/page.png`;
    const fromUser = `${directory}/from-user.png`;
    const unnamed = `${directory}/unnamed.png`;
    const later = `${directory}/later.png`;
    for (const path of [shot, fileUrl, fromUser, unnamed, later]) {
      yield* fileSystem.writeFile(path, PNG);
    }
    yield* fileSystem.writeFileString(page, "<script>alert(1)</script>");
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0];
    const item = (
      id: string,
      ordinal: number,
      fields:
        | { readonly type: "assistant_message"; readonly text: string }
        | { readonly type: "user_message"; readonly text: string },
      target: { readonly threadId: ThreadId; readonly runId: RunId } = { threadId, runId },
    ) => ({
      id: EventId.make(`event:${id}`),
      type: "turn-item.updated" as const,
      threadId: target.threadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(id),
        threadId: target.threadId,
        runId: target.runId,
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
        ...(fields.type === "assistant_message"
          ? { ...fields, streaming: false }
          : {
              ...fields,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
            }),
      },
    });
    yield* eventSink.write({
      events: [
        item("item:agent-images", 1, {
          type: "assistant_message",
          text: `Done: ![Shot](<${shot}>) ![Other](file://${encodeURI(fileUrl)}) ![Page](${page})`,
        }),
        // A guest's sent message is a user message; it must not open files on the host.
        item("item:guest-image", 2, { type: "user_message", text: `![Mine](${fromUser})` }),
        {
          id: EventId.make("event:run-done"),
          type: "run.updated" as const,
          threadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run!, status: "completed" as const, completedAt: now },
        },
      ],
    });
    // The guest watches a fork, which shows these replies as inherited history.
    const forkId = ThreadId.make("thread:guest-share-fork");
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork"),
      sourceThreadId: threadId,
      targetThreadId: forkId,
      sourcePoint: { type: "run", runId },
      createdBy: "user",
      creationSource: "web",
    });
    const { url } = yield* guestShares.create({ threadId: forkId });
    const { token: session } = yield* guestShares.redeem({
      credential: url.slice(url.indexOf("#") + 1),
      name: "Sam",
    });

    // The guest's page opens, and its stream sends the replies the fork inherits.
    const sent = yield* Queue.unbounded<GuestStreamEvent>();
    yield* Stream.runForEach(yield* guestShares.stream(session), (event) =>
      Queue.offer(sent, event),
    ).pipe(Effect.forkScoped);
    const sentItem = Effect.fn(function* (id: string) {
      for (;;) {
        const event = yield* Queue.take(sent);
        if (
          event.type === "thread" &&
          event.item.kind === "event" &&
          event.item.event.type === "turn-item.updated" &&
          event.item.event.payload.id === id
        ) {
          return;
        }
      }
    });

    // The agent shows another screenshot live, then enough rows to push the first reply out of
    // the window, before the page asks for any image.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("fork-message"),
      threadId: forkId,
      messageId: MessageId.make("message:fork"),
      text: "One more",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const forkRun = (yield* orchestrator.getThreadRecords(forkId, ["runs"])).runs.at(-1)!;
    const inFork = { threadId: forkId, runId: forkRun.id };
    yield* eventSink.write({
      events: [
        item(
          "item:later-image",
          1,
          { type: "assistant_message", text: `![Later](${later})` },
          inFork,
        ),
        ...Array.from({ length: 600 }, (_, index) =>
          item(
            `item:filler-${index}`,
            index + 2,
            { type: "assistant_message", text: "Working." },
            inFork,
          ),
        ),
      ],
    });
    yield* sentItem("item:later-image");

    // The page still shows every reply it was sent, so each image loads.
    for (const path of [shot, fileUrl, later]) {
      assert.deepStrictEqual(yield* guestShares.media(session, path), {
        path,
        mimeType: "image/png",
      });
    }
    for (const path of [page, fromUser, unnamed, `${directory}/missing.png`]) {
      assert.equal((yield* Effect.flip(guestShares.media(session, path))).reason, "unavailable");
    }

    // A reply edited to drop its image stops allowing it.
    yield* eventSink.write({
      events: [
        {
          ...item("item:later-image", 1, { type: "assistant_message", text: "Gone." }, inFork),
          id: EventId.make("event:later-image-edited"),
        },
      ],
    });
    yield* sentItem("item:later-image");
    assert.equal((yield* Effect.flip(guestShares.media(session, later))).reason, "unavailable");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "still serves host images from completed assistant replies when opening a compact deduped stream",
  () =>
    Effect.gen(function* () {
      const { guestShares, session } = yield* joinedGuest;
      const runId = yield* ownerRun;
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const olderShot = `${directory}/older.png`;
      const shot = `${directory}/deduped.png`;
      yield* fileSystem.writeFile(olderShot, PNG);
      yield* fileSystem.writeFile(shot, PNG);

      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const replyId = MessageId.make("message:deduped-image");
      const replyText = `Here it is: ![Deduped](${shot})`;
      const base = {
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:older-image"),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make("item:older-image"),
              ordinal: 1,
              type: "assistant_message" as const,
              messageId: MessageId.make("message:older-image"),
              text: `![Older](${olderShot})`,
              streaming: false,
            },
          },
          ...Array.from({ length: 12 }, (_, index) => ({
            id: EventId.make(`event:dedupe-turn-${index}`),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make(`item:dedupe-turn-${index}`),
              ordinal: index + 2,
              type: "user_message" as const,
              messageId: MessageId.make(`message:dedupe-turn-${index}`),
              text: `Turn ${index}`,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
            },
          })),
          {
            id: EventId.make("event:deduped-image-message"),
            type: "message.updated" as const,
            threadId,
            runId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: replyId,
              threadId,
              runId,
              nodeId: null,
              role: "assistant" as const,
              text: replyText,
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
              createdBy: "agent" as const,
              creationSource: "provider" as const,
            },
          },
          {
            id: EventId.make("event:deduped-image-item"),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make("item:deduped-image"),
              ordinal: 14,
              type: "assistant_message" as const,
              messageId: replyId,
              text: replyText,
              streaming: false,
            },
          },
        ],
      });

      const [, opening] = Array.from(
        yield* Stream.runCollect(
          Stream.take(
            yield* guestShares.stream(session, {
              compactTurnItems: true,
              dedupeBodies: true,
              compactIds: true,
            }),
            2,
          ),
        ),
      );
      if (opening?.type !== "thread" || opening.item.kind !== "snapshot") {
        return assert.fail("Expected the thread snapshot second.");
      }
      assert.strictEqual(opening.item.turnItemsOmitLocalVisible, true);
      assert.strictEqual(opening.item.idTable, true);
      assert.strictEqual(opening.item.projection.turnItems.length, 0);
      assert.notInclude(
        opening.item.projection.visibleTurnItems.map((row) => row.sourceItemId),
        TurnItemId.make("item:older-image"),
      );
      const replyRow = opening.item.projection.visibleTurnItems.find(
        (row) => row.sourceItemId === "item:deduped-image",
      );
      if (replyRow?.item.type !== "assistant_message") {
        return assert.fail("Expected the completed assistant reply in the opening snapshot.");
      }
      assert.strictEqual(replyRow.item.text, "");
      assert.strictEqual(replyRow.item.textOmitted, true);

      assert.deepStrictEqual(yield* guestShares.media(session, shot), {
        path: shot,
        mimeType: "image/png",
      });
      assert.equal(
        (yield* Effect.flip(guestShares.media(session, olderShot))).reason,
        "unavailable",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("refuses local guest runs and runtime-request answers on a cloud-only host", () =>
  Effect.gen(function* () {
    const full = yield* shareThreadFor(ThreadId.make("thread:cloud-full"), "full");
    const fullSession = yield* full.guestShares.redeem({
      credential: full.credential,
      name: "Sam",
    });
    assert.equal(
      (yield* Effect.flip(
        full.guestShares.submit(fullSession.token, { shareId: full.share.id, text: "Run" }, []),
      )).reason,
      "rejected",
    );
    assert.equal(
      (yield* Effect.flip(
        full.guestShares.act(fullSession.token, {
          shareId: full.share.id,
          type: "approval.respond",
          requestId: RuntimeRequestId.make("req-1"),
          decision: "accept",
        }),
      )).reason,
      "rejected",
    );
    const trusted = yield* shareThreadFor(ThreadId.make("thread:cloud-trusted"), "trusted");
    const trustedSession = yield* trusted.guestShares.redeem({
      credential: trusted.credential,
      name: "Sam",
    });
    assert.equal(
      (yield* Effect.flip(
        trusted.guestShares.submit(
          trustedSession.token,
          { shareId: trusted.share.id, text: "Run" },
          [],
        ),
      )).reason,
      "rejected",
    );
    const approval = yield* shareThreadFor(ThreadId.make("thread:cloud-approval"), "approval");
    const approvalSession = yield* approval.guestShares.redeem({
      credential: approval.credential,
      name: "Sam",
    });
    yield* approval.guestShares.submit(
      approvalSession.token,
      { shareId: approval.share.id, text: "Please review" },
      [],
    );
  }).pipe(Effect.scoped, Effect.provide(makeLayerTest(undefined, false))),
);

it.effect("refuses direct and trusted guest sends when the project disables the provider", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [ProjectId.make("project:guest-share-service")]: {
          providerInstances: { [instanceId]: { enabled: false } },
        },
      },
    });
    const full = yield* shareThreadFor(ThreadId.make("thread:disabled-full"), "full");
    const fullSession = yield* full.guestShares.redeem({
      credential: full.credential,
      name: "Sam",
    });
    assert.equal(
      (yield* Effect.flip(
        full.guestShares.submit(fullSession.token, { shareId: full.share.id, text: "Run" }, []),
      )).reason,
      "unavailable",
    );
    const trusted = yield* shareThreadFor(ThreadId.make("thread:disabled-trusted"), "trusted");
    const trustedSession = yield* trusted.guestShares.redeem({
      credential: trusted.credential,
      name: "Sam",
    });
    assert.equal(
      (yield* Effect.flip(
        trusted.guestShares.submit(
          trustedSession.token,
          { shareId: trusted.share.id, text: "Run" },
          [],
        ),
      )).reason,
      "unavailable",
    );
    const approval = yield* shareThreadFor(ThreadId.make("thread:disabled-approval"), "approval");
    const approvalSession = yield* approval.guestShares.redeem({
      credential: approval.credential,
      name: "Sam",
    });
    yield* approval.guestShares.submit(
      approvalSession.token,
      { shareId: approval.share.id, text: "Still allowed" },
      [],
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
