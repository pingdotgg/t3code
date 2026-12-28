import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for answers"),
} as ProviderAdapter.ProviderAdapter["Service"];

const botThreadId = ThreadId.make("thread:bot-answer");
const plainThreadId = ThreadId.make("thread:plain-answer");
const sessionId = ProviderSessionId.make("session:bot-answer");
const requestIdFor = (threadId: ThreadId) => RuntimeRequestId.make(`request:${threadId}`);

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-answers" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const threadWithPendingRequest = Effect.fn("test.threadWithPendingRequest")(function* (
  threadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:bot-answer"),
    title: "Bot",
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "server",
  });
  yield* projections.apply({
    id: EventId.make(`session:${threadId}`),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: sessionId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`request:${threadId}`),
    type: "runtime-request.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: requestIdFor(threadId),
      nodeId: NodeId.make(`node:${threadId}`),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: sessionId },
      createdAt: now,
      resolvedAt: null,
    },
  });
});

it.effect("refuses an answer to a bot's request that the bot did not grant", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    yield* threadWithPendingRequest(botThreadId);
    yield* threadWithPendingRequest(plainThreadId);
    yield* sql`
      INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
      VALUES ('bot-1', 'team-relay', 'root-1', ${botThreadId},
        '{"channel":"team-relay","id":"p1","displayName":"Pat"}', '2026-12-09T00:00:00.000Z')
    `;

    const commandId = CommandId.make("respond:bot-answer");
    const refused = yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId: botThreadId,
        requestId: requestIdFor(botThreadId),
        decision: "accept",
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(refused));
    assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
    const bot = yield* projections.getThreadProjection(botThreadId);
    assert.equal(bot.runtimeRequests[0]?.status, "pending");

    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("respond:plain-answer"),
      threadId: plainThreadId,
      requestId: requestIdFor(plainThreadId),
      decision: "accept",
    });
    const plain = yield* projections.getThreadProjection(plainThreadId);
    assert.equal(plain.runtimeRequests[0]?.status, "resolved");
  }).pipe(Effect.provide(layerTest)),
);
