import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CHAT_THREAD_TAG,
  CommandId,
  EventId,
  isChatThread,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import { buildBoundedThreadStreamSnapshot } from "../../orchestration-v2/ThreadStream.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import { filterChatThreadProjection } from "./ChatFilter.ts";
import * as ChatHistory from "./ChatHistory.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for subagent Chat tag tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const makeLayer = (name: string) => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimePolicyLayer = RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedNone,
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
        }),
        ServerSettings.layerTest(),
        Layer.mock(WorkspaceFolders.WorkspaceFolders)({
          forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
        }),
      ),
    ),
  );
  return Layer.mergeAll(
    databaseLayer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer)),
    EffectOutbox.layer.pipe(Layer.provide(databaseLayer)),
    runtimePolicyLayer,
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer, runEffectWorker: false },
    ),
  );
};

it.effect(
  "delegated subagent created under a t3:chat parent runs and projects in Classic mode while keeping non-Chat tags",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSinkV2;
      const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;

      const projectId = ProjectId.make("project:chat-subagent-creation");
      const parentId = ThreadId.make("thread:chat-parent");
      const chatOnlyParentId = ThreadId.make("thread:chat-only-parent");

      // 1. Chat parent with an extra non-Chat tag ("ops").
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd:create-chat-parent"),
        threadId: parentId,
        projectId,
        title: "Chat Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/repo/worktree",
        chat: true,
      });
      yield* orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make("cmd:tag-parent-ops"),
        threadId: parentId,
        tag: "ops",
        tagged: true,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd:send-parent-msg"),
        threadId: parentId,
        messageId: MessageId.make("msg:parent-user-1"),
        text: "Investigate the failure in a subagent",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs.at(-1)!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("cmd:delegate-from-chat"),
        parentThreadId: parentId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Inspect the server logs and summarize",
        title: "Inspect server logs",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });

      const parentProjection = yield* orchestrator.getThreadProjection(parentId);
      assert.isTrue(isChatThread(parentProjection.thread));
      assert.deepEqual(parentProjection.thread.tags, [CHAT_THREAD_TAG, "ops"]);

      const subagent = parentProjection.subagents[0]!;
      const childThreadId = subagent.childThreadId!;
      const childThread = yield* projections.getThread(childThreadId);

      // Child subagent strips t3:chat and retains non-Chat parent tag "ops".
      assert.isFalse(isChatThread(childThread));
      assert.deepEqual(childThread.tags, ["ops"]);

      // RuntimePolicy enables chatMode on the Chat parent, not on the Classic child subagent.
      const parentPolicy = yield* runtimePolicy.resolve({
        thread: parentProjection.thread,
        modelSelection,
      });
      assert.equal(parentPolicy.chatMode, true);

      const childPolicy = yield* runtimePolicy.resolve({
        thread: childThread,
        modelSelection,
      });
      assert.isUndefined(childPolicy.chatMode);

      // Append typical subagent execution items (reasoning, command, raw assistant reply).
      const childInitial = yield* orchestrator.getThreadProjection(childThreadId);
      const childRun = childInitial.runs[0]!;
      const childRootNodeId = childRun.rootNodeId ?? NodeId.make("node:child-root");
      const now = DateTime.makeUnsafe("2026-12-04T00:01:00.000Z");

      const assistantMessageId = MessageId.make("msg:child-assistant-1");
      const assistantMessage: OrchestrationV2ConversationMessage = {
        createdBy: "agent",
        creationSource: "provider",
        id: assistantMessageId,
        threadId: childThreadId,
        runId: childRun.id,
        nodeId: childRootNodeId,
        role: "assistant",
        text: "Found the root cause in subagentProjection.",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      };
      const reasoningItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:child-reasoning"),
        threadId: childThreadId,
        runId: childRun.id,
        nodeId: childRootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 100,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "reasoning",
        text: "Checking projection tags.",
        streaming: false,
      };
      const commandItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:child-command"),
        threadId: childThreadId,
        runId: childRun.id,
        nodeId: childRootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 101,
        status: "completed",
        title: "Run test suite",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "command_execution",
        input: "pnpm test",
        output: "ok",
        exitCode: 0,
      };
      const assistantItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:child-assistant"),
        threadId: childThreadId,
        runId: childRun.id,
        nodeId: childRootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 102,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "assistant_message",
        messageId: assistantMessageId,
        text: assistantMessage.text,
        streaming: false,
      };

      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:child-reasoning"),
            type: "turn-item.updated",
            threadId: childThreadId,
            runId: childRun.id,
            nodeId: childRootNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: reasoningItem,
          },
          {
            id: EventId.make("evt:child-command"),
            type: "turn-item.updated",
            threadId: childThreadId,
            runId: childRun.id,
            nodeId: childRootNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: commandItem,
          },
          {
            id: EventId.make("evt:child-assistant-msg"),
            type: "message.updated",
            threadId: childThreadId,
            runId: childRun.id,
            nodeId: childRootNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: assistantMessage,
          },
          {
            id: EventId.make("evt:child-assistant-item"),
            type: "turn-item.updated",
            threadId: childThreadId,
            runId: childRun.id,
            nodeId: childRootNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: assistantItem,
          },
        ],
      });

      // Server projection & bounded wire snapshot keep all subagent items visible.
      const fullChildProjection = yield* orchestrator.getThreadProjection(childThreadId);
      const filteredChildProjection = filterChatThreadProjection(fullChildProjection);
      assert.deepEqual(
        filteredChildProjection.visibleTurnItems.map((row) => row.item.type),
        ["user_message", "reasoning", "command_execution", "assistant_message"],
      );

      const snapshotWindow = yield* projections.getThreadSnapshotWindow(childThreadId, {
        rowLimit: 50,
      });
      const bounded = buildBoundedThreadStreamSnapshot({
        ...snapshotWindow,
        window: ChatHistory.chatWindow(snapshotWindow),
      });
      assert.isFalse(isChatThread(bounded.projection.thread));
      assert.deepEqual(
        bounded.projection.visibleTurnItems.map((row) => row.item.type),
        ["user_message", "reasoning", "command_execution", "assistant_message"],
      );
      assert.equal(bounded.projection.messages.length, 2);

      // 2. Chat parent with ONLY t3:chat -> child omits tags altogether.
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd:create-chat-only-parent"),
        threadId: chatOnlyParentId,
        projectId,
        title: "Chat Only Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/repo/worktree",
        chat: true,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd:send-chat-only-msg"),
        threadId: chatOnlyParentId,
        messageId: MessageId.make("msg:chat-only-user-1"),
        text: "Delegate without extra tags",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const chatOnlyRun = (yield* orchestrator.getThreadProjection(chatOnlyParentId)).runs.at(-1)!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("cmd:delegate-from-chat-only"),
        parentThreadId: chatOnlyParentId,
        parentRunId: chatOnlyRun.id,
        parentNodeId: chatOnlyRun.rootNodeId!,
        task: "Check status",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const chatOnlyChildId = (yield* orchestrator.getThreadProjection(chatOnlyParentId))
        .subagents[0]!.childThreadId!;
      const chatOnlyChild = yield* projections.getThread(chatOnlyChildId);
      assert.isFalse(isChatThread(chatOnlyChild));
      assert.isUndefined(chatOnlyChild.tags);
    }).pipe(Effect.provide(makeLayer("chat-subagent-creation"))),
);
