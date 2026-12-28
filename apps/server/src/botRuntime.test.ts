import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import type * as BotChannel from "./bots/BotChannel.ts";
import * as BotWriteWindows from "./bots/BotWriteWindows.ts";
import * as BotRuntime from "./botRuntime.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ScheduledTaskService from "./scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as TeamRelayBots from "./teamRelay/TeamRelayBots.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";

const threadId = ThreadId.make("thread:bot:launch/root-1");
const runId = RunId.make("run-1");

it.live("a finished bot turn reaches the Team Relay channel through the server's wiring", () =>
  Effect.gen(function* () {
    // Every subscriber sees every event, as from the orchestrator; replay covers late subscribers.
    const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>({ replay: 16 });
    const replies = yield* Queue.unbounded<Parameters<BotChannel.BotChannel["reply"]>[0]>();
    // The relay connection is the leaf: the channel the adapter registers is what's under test.
    const relayBots = Layer.mock(TeamRelayBots.TeamRelayBots)({
      channel: {
        id: "team-relay",
        reply: (input) => Queue.offer(replies, input).pipe(Effect.asVoid),
        askApproval: () => Effect.void,
        linkToThread: () => "/team-relay",
      },
      start: () => Effect.void,
    });
    // As in server.ts: the registration gets BotService and BotChannels from the bot runtime.
    const layer = BotRuntime.layerTeamRelayBotChannel.pipe(
      Layer.provide(relayBots),
      Layer.provideMerge(BotRuntime.layerBots),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromPubSub(events),
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({}),
          Layer.mock(TextGeneration.TextGeneration)({}),
          ModelManifest.layerTest,
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-bots")),
          }),
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: () => Effect.succeedNone,
          }),
          McpProviderSessions.layer,
          BotWriteWindows.layer,
          ServerSettings.layerTest({ botsEnabled: true }),
          NodeCrypto.layer,
          NodeCrypto.layerDigest,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* sql`
        INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
          runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
          created_at, updated_at)
        VALUES ('bot:helper', 'Helper', 'team', 'owner', '', 1,
          '{"instanceId":"claudeAgent","model":"claude-haiku-4-5"}', 'approval-required',
          'project-1', '{"type":"root"}', '{"mcpServers":[],"allow":[],"deny":[]}',
          '{"mentions":true,"directMessages":true,"routines":false}', 1,
          '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json,
          created_at)
        VALUES ('bot:helper', 'team-relay', 'launch/root-1', ${threadId},
          '{"channel":"team-relay","id":"p-bob","displayName":"Bob"}', '2026-12-09T00:00:00.000Z')
      `;
      const at = DateTime.makeUnsafe("2026-12-09T00:00:01.000Z");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
      };
      yield* projections.apply({
        id: "event:thread" as never,
        type: "thread.created",
        threadId,
        occurredAt: at,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-1"),
          title: "Helper",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projections.apply({
        id: "event:answer" as never,
        type: "message.updated",
        threadId,
        occurredAt: at,
        payload: {
          id: MessageId.make("message:answer"),
          threadId,
          runId,
          nodeId: null,
          role: "assistant",
          text: "Shipped.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: at,
          updatedAt: at,
        },
      } as never);
      yield* projections.apply({
        id: "event:run" as never,
        type: "run.created",
        threadId,
        occurredAt: at,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:question"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      } as never);
      yield* PubSub.publish(events, {
        type: "run.updated",
        threadId,
        payload: { id: runId, threadId, status: "completed" },
      } as never);
      const reply = yield* Queue.take(replies).pipe(Effect.timeout("5 seconds"), Effect.orDie);
      assert.deepStrictEqual(
        { conversationKey: reply.conversationKey, text: reply.text },
        { conversationKey: "launch/root-1", text: "Shipped." },
      );
    }).pipe(Effect.provide(layer));
  }),
);
