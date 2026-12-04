import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CHAT_THREAD_TAG,
  ChatAttachmentId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  isChatThread,
  type GuestStreamEvent,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../../config.ts";
import * as GuestShareService from "../../guest/GuestShareService.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import { readForkHistoryItems } from "../../orchestration-v2/ContextHandoffService.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { LIVE_STREAM_MAX_ITEMS } from "../../orchestration-v2/LiveStreamBudget.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_PAGE_POLICY,
} from "../../orchestration-v2/threadHistoryPaging.ts";
import {
  buildBoundedThreadStreamSnapshot,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
} from "../../orchestration-v2/ThreadStream.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { subscribeOrchestrationV2Thread } from "../../ws.ts";
import { syncChatMessageSearchTriggers } from "../sqliteStartup.ts";
import { isChatVisibleStoredEvent } from "./ChatFilter.ts";
import * as ChatHistory from "./ChatHistory.ts";
import * as ChatStream from "./ChatStream.ts";
import { projectLaunchedThreadResultForWire } from "./ChatStream.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for Chat server filtering tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0, seconds));

const makeLayer = (name: string) => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const orchestrationLayer = Layer.mergeAll(
    databaseLayer,
    OrchestrationEventStore.layer.pipe(Layer.provide(databaseLayer)),
    ProjectionStore.layer.pipe(Layer.provide(databaseLayer), Layer.provide(NodeCrypto.layerDigest)),
    ProjectStore.layer.pipe(Layer.provide(databaseLayer)),
    ThreadSearch.layer.pipe(Layer.provide(databaseLayer)),
    EffectOutbox.layer.pipe(Layer.provide(databaseLayer)),
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer, runEffectWorker: false },
    ),
  );
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: `t3-chat-filter-${name}-` });
  const guestLayer = GuestShareService.layer.pipe(
    Layer.provideMerge(CommandOutputHub.layer.pipe(Layer.provideMerge(orchestrationLayer))),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provideMerge(ServerSettings.layerTest({ guestSharingEnabled: true })),
    Layer.provide(
      Layer.mock(CloudManagedEndpointRuntime)({
        inspectConnector: Effect.succeed({
          pid: 1,
          readyConnections: 1,
          hostname: "chat.t3.test",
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
    Layer.provideMerge(configLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return guestLayer;
};

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`proj:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const createThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  chat: boolean,
  title = chat ? "Chat Thread" : "Classic Thread",
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`cmd:create:${threadId}`),
      threadId,
      projectId,
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(chat ? { chat: true } : {}),
      createdBy: "user",
      creationSource: "web",
    }),
  );

const seedRun = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly userMessageId: MessageId;
  readonly status?: "completed" | "running" | "queued";
  readonly text?: string;
  readonly createdBy?: "user" | "agent";
  readonly senderThreadId?: ThreadId;
  readonly idleCompaction?: "beforeCacheExpires";
  readonly turnItemOrdinalBase?: number;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const occurredAt = at(input.ordinal * 10);
    const nodeId = NodeId.make(`node:${input.runId}`);
    const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
    const providerThreadId = ProviderThreadId.make(`pthread:${input.threadId}`);
    const providerTurnId = ProviderTurnId.make(`pturn:${input.runId}`);
    const status = input.status ?? "completed";
    const createdBy = input.createdBy ?? "user";
    const text = input.text ?? `User prompt ${input.ordinal}`;
    const baseOrdinal = input.turnItemOrdinalBase ?? input.ordinal * 1_000;

    const message: OrchestrationV2ConversationMessage = {
      createdBy,
      creationSource: createdBy === "user" ? "web" : "server",
      ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
      ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
      id: input.userMessageId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    };

    const events: Array<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make(`ev:run:${input.runId}`),
        threadId: input.threadId,
        runId: input.runId,
        nodeId,
        providerInstanceId: instanceId,
        occurredAt,
        type: "run.created",
        payload: {
          id: input.runId,
          threadId: input.threadId,
          ordinal: input.ordinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: input.userMessageId,
          rootNodeId: nodeId,
          activeAttemptId: status === "queued" ? null : attemptId,
          status,
          requestedAt: occurredAt,
          startedAt: status === "queued" ? null : occurredAt,
          completedAt: status === "completed" ? occurredAt : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make(`ev:attempt:${input.runId}`),
        threadId: input.threadId,
        runId: input.runId,
        nodeId,
        providerInstanceId: instanceId,
        occurredAt,
        type: "run-attempt.created",
        payload: {
          id: attemptId,
          runId: input.runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId: status === "queued" ? null : providerTurnId,
          reason: "initial",
          status:
            status === "completed" ? "completed" : status === "queued" ? "pending" : "running",
          startedAt: status === "queued" ? null : occurredAt,
          completedAt: status === "completed" ? occurredAt : null,
        },
      },
      {
        id: EventId.make(`ev:umsg:${input.runId}`),
        threadId: input.threadId,
        runId: input.runId,
        nodeId,
        providerInstanceId: instanceId,
        occurredAt,
        type: "message.updated",
        payload: message,
      },
      {
        id: EventId.make(`ev:uti:${input.runId}`),
        threadId: input.threadId,
        runId: input.runId,
        nodeId,
        providerInstanceId: instanceId,
        occurredAt,
        type: "turn-item.updated",
        payload: {
          createdBy,
          creationSource: createdBy === "user" ? "web" : "server",
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
          id: TurnItemId.make(`turn-item:${input.userMessageId}`),
          threadId: input.threadId,
          runId: input.runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: baseOrdinal,
          status: status === "queued" ? "pending" : "completed",
          title: null,
          startedAt: occurredAt,
          completedAt: status === "queued" ? null : occurredAt,
          updatedAt: occurredAt,
          type: "user_message",
          messageId: input.userMessageId,
          inputIntent: status === "queued" ? "queued_turn" : "turn_start",
          text,
          attachments: [],
        },
      },
    ];
    return yield* sink.write({ events });
  });

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const makeMessage = (
  threadId: ThreadId,
  runId: RunId,
  extra: Partial<OrchestrationV2ConversationMessage> & {
    readonly id: MessageId;
    readonly role: OrchestrationV2ConversationMessage["role"];
    readonly text: string;
  },
): OrchestrationV2ConversationMessage => ({
  createdBy: extra.role === "user" ? "user" : "agent",
  creationSource: extra.role === "user" ? "web" : "provider",
  threadId,
  runId,
  nodeId: NodeId.make(`node:${runId}`),
  streaming: false,
  attachments: [],
  createdAt: at(1),
  updatedAt: at(1),
  ...extra,
});

const makeTurnItem = (
  threadId: ThreadId,
  runId: RunId,
  ordinal: number,
  extra: DistributiveOmit<
    OrchestrationV2TurnItem,
    | "threadId"
    | "runId"
    | "nodeId"
    | "providerThreadId"
    | "providerTurnId"
    | "nativeItemRef"
    | "parentItemId"
    | "ordinal"
    | "title"
    | "startedAt"
    | "completedAt"
    | "updatedAt"
  >,
): OrchestrationV2TurnItem =>
  ({
    threadId,
    runId,
    nodeId: NodeId.make(`node:${runId}`),
    providerThreadId: ProviderThreadId.make(`pthread:${threadId}`),
    providerTurnId: ProviderTurnId.make(`pturn:${runId}`),
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    startedAt: at(ordinal),
    completedAt: at(ordinal),
    updatedAt: at(ordinal),
    ...extra,
  }) as unknown as OrchestrationV2TurnItem;

const threadManagementStubFromOrchestrator = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
): ThreadManagementService.ThreadManagementService["Service"] =>
  ({
    ensureLegacyTranscript: () => Effect.void,
    getThreadShell: orchestrator.getThreadShell,
    getThreadSnapshot: orchestrator.getThreadSnapshot,
    getThreadSnapshotWindow: orchestrator.getThreadSnapshotWindow,
    streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
  }) as unknown as ThreadManagementService.ThreadManagementService["Service"];

describe("T3-4 Chat server-side filtering", () => {
  it.effect(
    "Path (a): filters bounded and unbounded snapshots, fixes active-run message union, redacts HTML/MCP cards, and preserves rewind/plan/runtimeRequest metadata",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:snap");
        const chatId = ThreadId.make("thread:snap-chat");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);
        assert.isTrue(isChatThread(yield* projections.getThread(chatId)));

        const run1 = RunId.make("run:snap:1");
        const run2 = RunId.make("run:snap:2");
        const run3 = RunId.make("run:snap:3");
        const runWake = RunId.make("run:snap:wake");
        yield* seedRun({
          threadId: chatId,
          runId: run1,
          ordinal: 1,
          userMessageId: MessageId.make("msg:user:1"),
          status: "completed",
          text: "Hello Chat",
          turnItemOrdinalBase: 10,
        });
        yield* seedRun({
          threadId: chatId,
          runId: runWake,
          ordinal: 2,
          userMessageId: MessageId.make("msg:wake:internal"),
          status: "completed",
          text: "SECRET_INTERNAL_AGENT_WAKE",
          createdBy: "agent",
          turnItemOrdinalBase: 20,
        });
        yield* seedRun({
          threadId: chatId,
          runId: run2,
          ordinal: 3,
          userMessageId: MessageId.make("msg:user:2"),
          status: "running",
          text: "Active turn prompt",
          turnItemOrdinalBase: 30,
        });
        yield* seedRun({
          threadId: chatId,
          runId: run3,
          ordinal: 4,
          userMessageId: MessageId.make("msg:user:queued"),
          status: "queued",
          text: "Queued user message",
          turnItemOrdinalBase: 40,
        });

        const occurredAt = at(50);
        const rawAssistantMsg = (
          id: string,
          rId: RunId,
          text: string,
        ): OrchestrationV2DomainEvent => ({
          id: EventId.make(`ev:msg:${id}`),
          threadId: chatId,
          runId: rId,
          nodeId: NodeId.make(`node:${rId}`),
          providerInstanceId: instanceId,
          occurredAt,
          type: "message.updated",
          payload: {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make(id),
            threadId: chatId,
            runId: rId,
            nodeId: NodeId.make(`node:${rId}`),
            role: "assistant",
            text,
            attachments: [],
            streaming: false,
            createdAt: occurredAt,
            updatedAt: occurredAt,
          },
        });
        const chatReplyEvents = (key: string, rId: RunId, ord: number, text: string) => [
          {
            id: EventId.make(`ev:cr-msg:${key}`),
            threadId: chatId,
            runId: rId,
            nodeId: NodeId.make(`node:${rId}`),
            providerInstanceId: instanceId,
            occurredAt,
            type: "message.updated" as const,
            payload: {
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
              id: MessageId.make(`chat-reply:${key}`),
              threadId: chatId,
              runId: rId,
              nodeId: NodeId.make(`node:${rId}`),
              role: "assistant" as const,
              text,
              attachments: [],
              streaming: false,
              createdAt: occurredAt,
              updatedAt: occurredAt,
            },
          },
          {
            id: EventId.make(`ev:cr-ti:${key}`),
            threadId: chatId,
            runId: rId,
            nodeId: NodeId.make(`node:${rId}`),
            providerInstanceId: instanceId,
            occurredAt,
            type: "turn-item.updated" as const,
            payload: makeTurnItem(chatId, rId, ord, {
              id: TurnItemId.make(`turn-item:chat-reply:${key}`),
              status: "completed",
              type: "assistant_message",
              messageId: MessageId.make(`chat-reply:${key}`),
              text,
              streaming: false,
            }),
          },
        ];

        const pendingApprovalReqId = RuntimeRequestId.make("req:approval:pending");
        const scopeId = CheckpointScopeId.make("scope:snap:1");
        const checkpointId = CheckpointId.make("cp:snap:1");
        const planId = PlanId.make("plan:snap:1");
        const handoffId = ContextHandoffId.make("ho:snap:1");

        yield* sink.write({
          events: [
            rawAssistantMsg("msg:raw:run1", run1, "SECRET_RAW_ASSISTANT_RUN1"),
            rawAssistantMsg("msg:raw:run2-active", run2, "SECRET_RAW_ASSISTANT_ACTIVE_RUN2"),
            {
              id: EventId.make("ev:ti:raw-asst-1"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 11, {
                id: TurnItemId.make("ti:raw-asst-1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("msg:raw:run1"),
                text: "SECRET_RAW_ASSISTANT_RUN1",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:ti:reason"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 12, {
                id: TurnItemId.make("ti:reason"),
                status: "completed",
                type: "reasoning",
                text: "SECRET_REASONING_TEXT",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:ti:cmd"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 13, {
                id: TurnItemId.make("ti:cmd"),
                status: "completed",
                type: "command_execution",
                input: "cat /etc/secret",
                output: "SECRET_COMMAND_OUTPUT",
              }),
            },
            {
              id: EventId.make("ev:ti:plan-item"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 14, {
                id: TurnItemId.make("ti:plan-item"),
                status: "completed",
                type: "proposed_plan",
                planId,
                markdown: "PLAN_ITEM_MARKDOWN",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:ti:generic-tool"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 15, {
                id: TurnItemId.make("ti:generic-tool"),
                status: "completed",
                type: "dynamic_tool",
                toolName: "mcp__t3-code__chat_reply",
                input: { text: "SECRET_GENERIC_TOOL_INPUT" },
                output: { ok: true, id: "chat-reply:1" },
              }),
            },
            {
              id: EventId.make("ev:ti:html"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 16, {
                id: TurnItemId.make("ti:html"),
                status: "completed",
                type: "dynamic_tool",
                toolName: "html_render",
                viewedImagePath: "/secret/viewed.png",
                input: { rawHtml: "SECRET_HTML_INPUT" },
                output: {
                  htmlRender: { attachmentId: "att:html:snap", title: "My Chart", height: 300 },
                  secretLeak: "SECRET_HTML_EXTRA_OUTPUT",
                },
              }),
            },
            {
              id: EventId.make("ev:ti:mcp-app"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 17, {
                id: TurnItemId.make("ti:mcp-app"),
                status: "completed",
                type: "dynamic_tool",
                toolName: "linear.issue_card",
                input: { token: "SECRET_MCP_INPUT" },
                output: {
                  [MCP_APP_OUTPUT_KEY]: {
                    attachmentId: "att:mcp:linear",
                    server: "linear",
                    tool: "issue_card",
                    resourceUri: "ui://linear/issue",
                  },
                  secretLeak: "SECRET_MCP_EXTRA_OUTPUT",
                },
              }),
            },
            ...chatReplyEvents("1", run1, 18, "Public reply 1"),
            ...chatReplyEvents("2", run2, 31, "Public reply 2"),
            {
              id: EventId.make("ev:rr:pending"),
              threadId: chatId,
              runId: run2,
              nodeId: NodeId.make(`node:${run2}`),
              occurredAt,
              type: "runtime-request.updated",
              payload: {
                id: pendingApprovalReqId,
                nodeId: NodeId.make(`node:${run2}`),
                providerTurnId: ProviderTurnId.make(`pturn:${run2}`),
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("session:snap:1"),
                },
                createdAt: occurredAt,
                resolvedAt: null,
              },
            },
            {
              id: EventId.make("ev:ti:approval-pending"),
              threadId: chatId,
              runId: run2,
              nodeId: NodeId.make(`node:${run2}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run2, 32, {
                id: TurnItemId.make("ti:approval-pending"),
                status: "pending",
                type: "approval_request",
                requestId: pendingApprovalReqId,
                requestKind: "command",
                prompt: "Allow build?",
              }),
            },
            {
              id: EventId.make("ev:ti:approval-done"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 19, {
                id: TurnItemId.make("ti:approval-done"),
                status: "completed",
                type: "approval_request",
                requestId: RuntimeRequestId.make("req:approval:done"),
                requestKind: "command",
                prompt: "SECRET_OLD_RESOLVED_APPROVAL",
              }),
            },
            {
              id: EventId.make("ev:ti:secret-waiting"),
              threadId: chatId,
              runId: run2,
              nodeId: NodeId.make(`node:${run2}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run2, 33, {
                id: TurnItemId.make("ti:secret-waiting"),
                status: "waiting",
                type: "secret_request",
                label: "Token",
                reason: "Needed for deploy",
                delivery: "file",
                secretStatus: "pending",
              }),
            },
            {
              id: EventId.make("ev:ti:secret-done"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 19, {
                id: TurnItemId.make("ti:secret-done"),
                status: "completed",
                type: "secret_request",
                label: "SECRET_DONE_CARD",
                reason: "Already supplied",
                delivery: "file",
                secretStatus: "saved",
              }),
            },
            {
              id: EventId.make("ev:cp-scope"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "checkpoint-scope.created",
              payload: {
                id: scopeId,
                threadId: chatId,
                runId: run1,
                nodeId: NodeId.make(`node:${run1}`),
                parentScopeId: null,
                providerThreadId: null,
                kind: "manual",
                ordinalWithinParent: 0,
                advancesAppRunCount: true,
                cwd: "/work/project:snap",
                label: "Repo",
                createdAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:cp"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "checkpoint.captured",
              payload: {
                id: checkpointId,
                threadId: chatId,
                scopeId,
                runId: run1,
                nodeId: NodeId.make(`node:${run1}`),
                parentCheckpointId: null,
                ordinalWithinScope: 1,
                appRunOrdinal: 1,
                ref: CheckpointRef.make("git:sha1"),
                status: "ready",
                files: [],
                capturedAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:plan-artifact"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "plan.updated",
              payload: {
                id: planId,
                threadId: chatId,
                runId: run1,
                nodeId: NodeId.make(`node:${run1}`),
                kind: "proposed_plan",
                status: "active",
                markdown: "# Preserved Plan Mode Artifact",
              },
            },
            {
              id: EventId.make("ev:handoff-record"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "context-handoff.updated",
              payload: {
                id: handoffId,
                transferId: null,
                threadId: chatId,
                targetRunId: run1,
                fromProviderThreadIds: [],
                toProviderThreadId: ProviderThreadId.make(`pthread:${chatId}`),
                coveredRunOrdinals: { from: 1, to: 1 },
                strategy: "full_thread_summary",
                status: "ready",
                summaryMessageId: null,
                summaryText: "preserved-handoff",
                createdByProviderInstanceId: instanceId,
                createdAt: occurredAt,
                updatedAt: occurredAt,
              },
            },
          ],
        });

        const windowSnap = yield* projections.getThreadSnapshotWindow(chatId, { rowLimit: 77 });
        const boundedItem = buildBoundedThreadStreamSnapshot({
          ...windowSnap,
          window: ChatHistory.chatWindow(windowSnap),
        });
        const fullSnap = yield* projections.getThreadSnapshot(chatId);

        for (const [label, proj] of [
          ["bounded", boundedItem.projection],
          ["unbounded", fullSnap.projection],
        ] as const) {
          const itemIds = proj.visibleTurnItems.map((r) => r.sourceItemId);
          assert.deepEqual(
            itemIds,
            [
              TurnItemId.make("turn-item:msg:user:1"),
              TurnItemId.make("ti:html"),
              TurnItemId.make("ti:mcp-app"),
              TurnItemId.make("turn-item:chat-reply:1"),
              TurnItemId.make("turn-item:msg:user:2"),
              TurnItemId.make("turn-item:chat-reply:2"),
              TurnItemId.make("ti:approval-pending"),
              TurnItemId.make("ti:secret-waiting"),
            ],
            `${label} visibleTurnItems mismatch`,
          );

          const msgIds = proj.messages.map((m) => m.id);
          assert.include(msgIds, MessageId.make("msg:user:1"), label);
          assert.include(msgIds, MessageId.make("chat-reply:1"), label);
          assert.include(msgIds, MessageId.make("msg:user:2"), label);
          assert.include(msgIds, MessageId.make("chat-reply:2"), label);
          assert.include(msgIds, MessageId.make("msg:user:queued"), label);
          assert.notInclude(msgIds, MessageId.make("msg:raw:run1"), label);
          assert.notInclude(msgIds, MessageId.make("msg:raw:run2-active"), label);
          assert.notInclude(msgIds, MessageId.make("msg:wake:internal"), label);

          const itemsAndMsgsJson = JSON.stringify({
            messages: proj.messages,
            turnItems: proj.turnItems,
            visibleTurnItems: proj.visibleTurnItems,
          });
          for (const sentinel of [
            "SECRET_RAW_ASSISTANT_RUN1",
            "SECRET_RAW_ASSISTANT_ACTIVE_RUN2",
            "SECRET_REASONING_TEXT",
            "SECRET_COMMAND_OUTPUT",
            "SECRET_GENERIC_TOOL_INPUT",
            "SECRET_HTML_INPUT",
            "SECRET_HTML_EXTRA_OUTPUT",
            "/secret/viewed.png",
            "SECRET_MCP_INPUT",
            "SECRET_MCP_EXTRA_OUTPUT",
            "SECRET_INTERNAL_AGENT_WAKE",
            "SECRET_OLD_RESOLVED_APPROVAL",
            "SECRET_DONE_CARD",
          ]) {
            assert.notInclude(itemsAndMsgsJson, sentinel, `${label} leaked ${sentinel}`);
          }
          assert.include(itemsAndMsgsJson, "att:html:snap", label);
          assert.include(itemsAndMsgsJson, "ui://linear/issue", label);

          assert.equal(proj.checkpoints.length, 1, `${label} checkpoints`);
          assert.equal(proj.checkpointScopes.length, 1, `${label} checkpointScopes`);
          assert.equal(proj.plans.length, 1, `${label} plans`);
          assert.equal(proj.runtimeRequests.length, 1, `${label} runtimeRequests`);
          assert.equal(proj.contextHandoffs.length, 1, `${label} contextHandoffs`);
          assert.isAtLeast(proj.runs.length, 2, `${label} runs`);
        }

        const shell = yield* projections.getThreadShell(chatId);
        assert.isNotNull(shell);
        assert.isTrue(isChatThread(shell));

        const internal = yield* projections.getThreadProjection(chatId);
        assert.isTrue(
          internal.turnItems.some((item) => item.type === "command_execution"),
          "internal getThreadProjection must keep command_execution",
        );
        assert.isTrue(
          internal.messages.some((m) => m.id === MessageId.make("msg:raw:run2-active")),
          "internal getThreadProjection must keep raw assistant message",
        );
      }).pipe(Effect.provide(makeLayer("path-a"))),
  );

  it.effect(
    "Path (b): pages Chat history in SQL before LIMIT (PAGE_SIZE=40) across fork ancestors and stops cleanly with no phantom cursor",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:paging");
        const parentId = ThreadId.make("thread:paging-parent");
        const childId = ThreadId.make("thread:paging-child");
        yield* createProject(projectId);
        yield* createThread(parentId, projectId, true, "Parent Chat");

        const parentRun = RunId.make("run:parent:1");
        yield* seedRun({
          threadId: parentId,
          runId: parentRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:parent:u1"),
          status: "completed",
          text: "Parent user 1",
          turnItemOrdinalBase: 1_000,
        });
        const parentEvents: Array<OrchestrationV2DomainEvent> = [];
        for (let i = 0; i < 50; i++) {
          parentEvents.push({
            id: EventId.make(`ev:p:old-cmd:${i}`),
            threadId: parentId,
            runId: parentRun,
            nodeId: NodeId.make(`node:${parentRun}`),
            occurredAt: at(1),
            type: "turn-item.updated",
            payload: makeTurnItem(parentId, parentRun, 100 + i, {
              id: TurnItemId.make(`ti:p:old-cmd:${i}`),
              status: "completed",
              type: "command_execution",
              input: `echo hidden-old-${i}`,
              output: "HIDDEN_OLD",
            }),
          });
        }
        for (let i = 1; i <= 10; i++) {
          const base = 1_000 + i * 20;
          for (let h = 1; h <= 5; h++) {
            parentEvents.push({
              id: EventId.make(`ev:p:cmd:${i}:${h}`),
              threadId: parentId,
              runId: parentRun,
              nodeId: NodeId.make(`node:${parentRun}`),
              occurredAt: at(i),
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, parentRun, base + h, {
                id: TurnItemId.make(`ti:p:cmd:${i}:${h}`),
                status: "completed",
                type: "command_execution",
                input: `ls ${i}-${h}`,
              }),
            });
          }
          parentEvents.push({
            id: EventId.make(`ev:p:reply:${i}`),
            threadId: parentId,
            runId: parentRun,
            nodeId: NodeId.make(`node:${parentRun}`),
            occurredAt: at(i + 1),
            type: "turn-item.updated",
            payload: makeTurnItem(parentId, parentRun, base + 10, {
              id: TurnItemId.make(`turn-item:chat-reply:p-${i}`),
              status: "completed",
              type: "assistant_message",
              messageId: MessageId.make(`chat-reply:p-${i}`),
              text: `Parent reply ${i}`,
              streaming: false,
            }),
          });
        }
        yield* sink.write({ events: parentEvents });

        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd:fork:paging"),
          sourceThreadId: parentId,
          targetThreadId: childId,
          sourcePoint: { type: "run", runId: parentRun },
          createdBy: "user",
          creationSource: "web",
        });
        assert.isTrue(isChatThread(yield* projections.getThread(childId)));

        const childRun = RunId.make("run:child:1");
        yield* seedRun({
          threadId: childId,
          runId: childRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:child:u1"),
          status: "completed",
          text: "Child user 1",
          turnItemOrdinalBase: 1_000,
        });
        const childEvents: Array<OrchestrationV2DomainEvent> = [];
        for (let i = 1; i <= 45; i++) {
          const base = 1_000 + i * 10;
          for (let h = 1; h <= 4; h++) {
            childEvents.push({
              id: EventId.make(`ev:c:cmd:${i}:${h}`),
              threadId: childId,
              runId: childRun,
              nodeId: NodeId.make(`node:${childRun}`),
              occurredAt: at(100 + i),
              type: "turn-item.updated",
              payload: makeTurnItem(childId, childRun, base + h, {
                id: TurnItemId.make(`ti:c:cmd:${i}:${h}`),
                status: "completed",
                type: "reasoning",
                text: `PRIVATE_REASON_${i}_${h}`,
                streaming: false,
              }),
            });
          }
          childEvents.push({
            id: EventId.make(`ev:c:reply:${i}`),
            threadId: childId,
            runId: childRun,
            nodeId: NodeId.make(`node:${childRun}`),
            occurredAt: at(100 + i),
            type: "turn-item.updated",
            payload: makeTurnItem(childId, childRun, base + 9, {
              id: TurnItemId.make(`turn-item:chat-reply:c-${i}`),
              status: "completed",
              type: "assistant_message",
              messageId: MessageId.make(`chat-reply:c-${i}`),
              text: `Child reply ${i}`,
              streaming: false,
            }),
          });
        }
        yield* sink.write({ events: childEvents });

        const snap = yield* projections.getThreadSnapshotWindow(childId, { rowLimit: 77 });
        const bounded = buildBoundedThreadStreamSnapshot({
          ...snap,
          window: ChatHistory.chatWindow(snap),
        });
        assert.equal(
          bounded.projection.visibleTurnItems.length,
          ChatHistory.CHAT_HISTORY_PAGE_SIZE,
        );
        assert.isTrue(bounded.hasMoreHistory);
        assert.isNotNull(bounded.historyCursor);

        const collected = [...bounded.projection.visibleTurnItems];
        let cursor: string | null = bounded.historyCursor ?? null;
        let pages = 0;
        while (cursor !== null) {
          pages += 1;
          const page = yield* projections.getThreadHistoryPage(childId, cursor);
          assert.isUndefined(page.subagents);
          collected.unshift(...page.items);
          cursor = page.nextCursor;
          if (!page.hasMoreHistory) assert.isNull(cursor);
        }

        assert.equal(pages, 1);
        assert.equal(collected.length, 58);
        assert.isTrue(
          collected.every(
            (r) => r.item.type !== "command_execution" && r.item.type !== "reasoning",
          ),
        );
        const uniqueKeys = new Set(collected.map((r) => `${r.sourceThreadId}:${r.sourceItemId}`));
        assert.equal(uniqueKeys.size, 58);
        assert.equal(collected[0]?.sourceItemId, TurnItemId.make("turn-item:msg:parent:u1"));
        assert.equal(collected[0]?.visibility, "inherited");
        assert.equal(collected[11]?.item.type, "fork");
        assert.equal(collected[11]?.visibility, "synthetic");
        assert.equal(collected[12]?.sourceItemId, TurnItemId.make("turn-item:msg:child:u1"));
        assert.equal(collected[12]?.visibility, "local");
        assert.equal(collected[57]?.sourceItemId, TurnItemId.make("turn-item:chat-reply:c-45"));

        const jumpPage = yield* projections.getThreadHistoryPage(
          childId,
          bounded.historyCursor!,
          "chat-reply:p-2",
        );
        assert.isTrue(
          jumpPage.items.some(
            (r) => r.sourceItemId === TurnItemId.make("turn-item:chat-reply:p-2"),
          ),
        );
      }).pipe(Effect.provide(makeLayer("path-b"))),
  );

  it.effect(
    "Path (c) & (d): EventSink predicate drops hidden bursts before LiveStreamBudget, WS live & replay redact without mutating cache and preserve metadata",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:live");
        const chatId = ThreadId.make("thread:live-chat");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);

        const run1 = RunId.make("run:live:1");
        yield* seedRun({
          threadId: chatId,
          runId: run1,
          ordinal: 1,
          userMessageId: MessageId.make("msg:live:u1"),
          status: "running",
          turnItemOrdinalBase: 10,
        });
        const baselineSeq = yield* sink.latestSequence({ threadId: chatId });

        const chatStream = sink.stream({
          threadId: chatId,
          afterSequence: baselineSeq,
          bounded: true,
          predicate: isChatVisibleStoredEvent,
        });
        const classicStream = sink.stream({
          threadId: chatId,
          afterSequence: baselineSeq,
          bounded: true,
        });

        const chatPull = yield* Stream.toPull(chatStream);
        const classicPull = yield* Stream.toPull(classicStream);
        const chatPrimeFiber = yield* Effect.forkChild(chatPull);
        const classicPrimeFiber = yield* Effect.forkChild(classicPull);
        yield* Effect.yieldNow;
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:live:prime"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt: at(90),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 90, {
                id: TurnItemId.make("turn-item:chat-reply:prime"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:prime"),
                text: "Priming live stream",
                streaming: false,
              }),
            },
          ],
        });
        yield* Fiber.join(chatPrimeFiber);
        yield* Fiber.join(classicPrimeFiber);

        const totalHidden = LIVE_STREAM_MAX_ITEMS + 50;
        for (let start = 0; start < totalHidden; start += 50) {
          const batch: Array<OrchestrationV2DomainEvent> = [];
          for (let i = start; i < Math.min(start + 50, totalHidden); i++) {
            batch.push({
              id: EventId.make(`ev:burst:${i}`),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt: at(100),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 100 + i, {
                id: TurnItemId.make(`ti:burst:${i}`),
                status: "completed",
                type: "command_execution",
                input: `echo burst-${i}`,
                output: "BURST_SECRET",
              }),
            });
          }
          yield* sink.write({ events: batch });
        }

        const afterBurstSeq = yield* sink.latestSequence({ threadId: chatId });
        const approvalReqId = RuntimeRequestId.make("req:live:1");
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:live:reply"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt: at(200),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 2_000, {
                id: TurnItemId.make("turn-item:chat-reply:live-1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:live-1"),
                text: "Live published reply",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:live:html"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt: at(201),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 2_001, {
                id: TurnItemId.make("ti:live:html"),
                status: "completed",
                type: "dynamic_tool",
                toolName: "html_render",
                viewedImagePath: "/secret/live.png",
                input: { secret: "LIVE_HTML_INPUT_SECRET" },
                output: {
                  htmlRender: { attachmentId: "att:live:html", title: "Live Card", height: 220 },
                  extra: "LIVE_HTML_OUTPUT_SECRET",
                },
              }),
            },
            {
              id: EventId.make("ev:live:approval-done"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt: at(202),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 2_002, {
                id: TurnItemId.make("ti:live:approval"),
                status: "completed",
                type: "approval_request",
                requestId: approvalReqId,
                requestKind: "command",
                prompt: "Resolved live",
              }),
            },
            {
              id: EventId.make("ev:live:plan"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt: at(203),
              type: "plan.updated",
              payload: {
                id: PlanId.make("plan:live"),
                threadId: chatId,
                runId: run1,
                nodeId: NodeId.make(`node:${run1}`),
                kind: "proposed_plan",
                status: "active",
                markdown: "# Live plan event preserved",
              },
            },
          ],
        });

        const classicExit = yield* Effect.exit(
          Effect.gen(function* () {
            while (true) {
              yield* classicPull;
            }
          }),
        );
        if (!Exit.isFailure(classicExit)) {
          assert.fail("expected classic subscriber to fail with LiveStreamBufferError");
        }
        const classicErr = Cause.squash(classicExit.cause) as {
          readonly _tag?: string;
          readonly cause?: { readonly _tag?: string };
        };
        assert.equal(classicErr._tag, "EventSinkStreamError");
        assert.equal(classicErr.cause?._tag, "LiveStreamBufferError");

        const chatReceived: Array<OrchestrationV2DomainEvent> = [];
        while (chatReceived.length < 4) {
          const chunk = yield* chatPull;
          for (const stored of chunk) {
            chatReceived.push(stored.event);
          }
        }
        assert.equal(chatReceived.length, 4);
        assert.deepEqual(
          chatReceived.map((e) => e.id),
          [
            EventId.make("ev:live:reply"),
            EventId.make("ev:live:html"),
            EventId.make("ev:live:approval-done"),
            EventId.make("ev:live:plan"),
          ],
        );

        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:replay:hidden-raw"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt: at(204),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 2_003, {
                id: TurnItemId.make("ti:replay:hidden-raw"),
                status: "completed",
                type: "reasoning",
                text: "REPLAY_SECRET_REASONING",
                streaming: false,
              }),
            },
          ],
        });

        const tmStub = threadManagementStubFromOrchestrator(orchestrator);
        const replayStream = yield* subscribeOrchestrationV2Thread({
          threadId: chatId,
          afterSequence: afterBurstSeq,
          requestCompletionMarker: true,
        }).pipe(Effect.provideService(ThreadManagementService.ThreadManagementService, tmStub));
        const replayItems = yield* replayStream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
          Effect.map((c) => Array.from(c)),
        );
        const syncItem = replayItems.at(-1);
        assert.deepEqual(syncItem, { kind: "synchronized" });
        const replayedJson = JSON.stringify(replayItems);
        assert.notInclude(replayedJson, "REPLAY_SECRET_REASONING");
        assert.notInclude(replayedJson, "LIVE_HTML_INPUT_SECRET");
        assert.notInclude(replayedJson, "LIVE_HTML_OUTPUT_SECRET");
        assert.notInclude(replayedJson, "/secret/live.png");
        assert.include(replayedJson, "Live published reply");
        assert.include(replayedJson, "att:live:html");
        assert.include(replayedJson, "Live plan event preserved");
        assert.include(replayedJson, "Resolved live");

        assert.isAbove(afterBurstSeq - baselineSeq, THREAD_RESUME_MAX_REPLAY_EVENTS);
        const fallbackStream = yield* subscribeOrchestrationV2Thread({
          threadId: chatId,
          afterSequence: baselineSeq,
          acceptBoundedSnapshot: true,
          requestCompletionMarker: true,
        }).pipe(Effect.provideService(ThreadManagementService.ThreadManagementService, tmStub));
        const fallbackItems = yield* fallbackStream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
          Effect.map((c) => Array.from(c)),
        );
        assert.equal(fallbackItems[0]?.kind, "snapshot");
        const fallbackJson = JSON.stringify(fallbackItems[0]);
        assert.notInclude(fallbackJson, "BURST_SECRET");
        assert.notInclude(fallbackJson, "LIVE_HTML_INPUT_SECRET");
        assert.include(fallbackJson, "Live published reply");
      }).pipe(Effect.scoped, Effect.provide(makeLayer("path-cd"))),
  );

  it.effect(
    "FTS5 Global Search, forked Chat FTS5 indexing, startup trigger sync, In-Thread Find, t3_thread_read(view=messages vs activity/itemId), Guest Share, and ContextHandoffService preservation",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const guest = yield* GuestShareService.GuestShareService;
        const sink = yield* EventSink.EventSinkV2;

        const projectId = ProjectId.make("project:all-surfaces");
        const parentId = ThreadId.make("thread:all-parent");
        const forkId = ThreadId.make("thread:all-fork");
        yield* createProject(projectId);
        yield* createThread(parentId, projectId, true, "All Surfaces Parent");

        const pRun = RunId.make("run:all:p1");
        yield* seedRun({
          threadId: parentId,
          runId: pRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:all:p-user"),
          status: "completed",
          text: "Parent public question ALPHA_VISIBLE",
          turnItemOrdinalBase: 10,
        });

        const attachmentId = ChatAttachmentId.make(
          "thread-all-parent-00000000-0000-0000-0000-000000000001-png",
        );
        const occurredAt = at(30);
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:all:p-raw-msg"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt,
              type: "message.updated",
              payload: {
                createdBy: "agent",
                creationSource: "provider",
                id: MessageId.make("msg:all:p-raw"),
                threadId: parentId,
                runId: pRun,
                nodeId: NodeId.make(`node:${pRun}`),
                role: "assistant",
                text: "PARENT_RAW_SECRET_NEEDLE SHARED_QUERY_TOKEN",
                attachments: [],
                streaming: false,
                createdAt: occurredAt,
                updatedAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:all:p-raw-ti"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 11, {
                id: TurnItemId.make("ti:all:p-raw"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("msg:all:p-raw"),
                text: "PARENT_RAW_SECRET_NEEDLE SHARED_QUERY_TOKEN",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:all:p-cmd"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 12, {
                id: TurnItemId.make("ti:all:p-cmd"),
                status: "completed",
                type: "command_execution",
                input: "echo PRIVATE_HANDOFF_CMD",
                output: "PRIVATE_CMD_OUT",
              }),
            },
            {
              id: EventId.make("ev:all:p-plan"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 13, {
                id: TurnItemId.make("ti:all:p-plan"),
                status: "completed",
                type: "proposed_plan",
                planId: PlanId.make("plan:all:p"),
                markdown: "PRIVATE_PLAN_FIND_NEEDLE",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:all:p-reply-msg"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt,
              type: "message.updated",
              payload: {
                createdBy: "agent",
                creationSource: "mcp",
                id: MessageId.make("chat-reply:p-1"),
                threadId: parentId,
                runId: pRun,
                nodeId: NodeId.make(`node:${pRun}`),
                role: "assistant",
                text: "Parent published answer SHARED_QUERY_TOKEN",
                attachments: [
                  {
                    type: "image",
                    id: attachmentId,
                    name: "plot.png",
                    mimeType: "image/png",
                    sizeBytes: 64,
                  },
                ],
                streaming: false,
                createdAt: occurredAt,
                updatedAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:all:p-reply-ti"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 14, {
                id: TurnItemId.make("turn-item:chat-reply:p-1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:p-1"),
                text: "Parent published answer SHARED_QUERY_TOKEN",
                attachments: [
                  {
                    type: "image",
                    id: attachmentId,
                    name: "plot.png",
                    mimeType: "image/png",
                    sizeBytes: 64,
                  },
                ],
                streaming: false,
              }),
            },
          ],
        });

        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd:all:fork"),
          sourceThreadId: parentId,
          targetThreadId: forkId,
          sourcePoint: { type: "run", runId: pRun },
          createdBy: "user",
          creationSource: "web",
        });

        const fRun = RunId.make("run:all:f1");
        yield* seedRun({
          threadId: forkId,
          runId: fRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:all:f-user"),
          status: "completed",
          text: "Fork user message BETA_VISIBLE",
          turnItemOrdinalBase: 10,
        });
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:all:f-raw-msg"),
              threadId: forkId,
              runId: fRun,
              nodeId: NodeId.make(`node:${fRun}`),
              occurredAt: at(40),
              type: "message.updated",
              payload: {
                createdBy: "agent",
                creationSource: "provider",
                id: MessageId.make("msg:all:f-raw"),
                threadId: forkId,
                runId: fRun,
                nodeId: NodeId.make(`node:${fRun}`),
                role: "assistant",
                text: "FORK_RAW_SECRET_NEEDLE",
                attachments: [],
                streaming: false,
                createdAt: at(40),
                updatedAt: at(40),
              },
            },
            {
              id: EventId.make("ev:all:f-raw-ti"),
              threadId: forkId,
              runId: fRun,
              nodeId: NodeId.make(`node:${fRun}`),
              occurredAt: at(40),
              type: "turn-item.updated",
              payload: makeTurnItem(forkId, fRun, 11, {
                id: TurnItemId.make("ti:all:f-raw"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("msg:all:f-raw"),
                text: "FORK_RAW_SECRET_NEEDLE",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:all:f-reply-msg"),
              threadId: forkId,
              runId: fRun,
              nodeId: NodeId.make(`node:${fRun}`),
              occurredAt: at(41),
              type: "message.updated",
              payload: {
                createdBy: "agent",
                creationSource: "mcp",
                id: MessageId.make("chat-reply:f-1"),
                threadId: forkId,
                runId: fRun,
                nodeId: NodeId.make(`node:${fRun}`),
                role: "assistant",
                text: "Fork published reply GAMMA_VISIBLE",
                attachments: [],
                streaming: false,
                createdAt: at(41),
                updatedAt: at(41),
              },
            },
            {
              id: EventId.make("ev:all:f-reply-ti"),
              threadId: forkId,
              runId: fRun,
              nodeId: NodeId.make(`node:${fRun}`),
              occurredAt: at(41),
              type: "turn-item.updated",
              payload: makeTurnItem(forkId, fRun, 12, {
                id: TurnItemId.make("turn-item:chat-reply:f-1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:f-1"),
                text: "Fork published reply GAMMA_VISIBLE",
                streaming: false,
              }),
            },
          ],
        });

        const ftsPrivateParent = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH '"PARENT_RAW_SECRET_NEEDLE"'
        `;
        const ftsPrivateFork = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH '"FORK_RAW_SECRET_NEEDLE"'
        `;
        assert.equal(ftsPrivateParent.length, 0);
        assert.equal(ftsPrivateFork.length, 0);

        const searchPrivate = yield* search.search({ query: "FORK_RAW_SECRET_NEEDLE" });
        assert.equal(searchPrivate.matches.length, 0);
        const searchShared = yield* search.search({ query: "SHARED_QUERY_TOKEN" });
        assert.equal(searchShared.matches.length, 1);
        assert.equal(searchShared.matches[0]?.threadId, parentId);
        assert.notInclude(searchShared.matches[0]?.snippet ?? "", "PARENT_RAW_SECRET_NEEDLE");
        const searchForkPublic = yield* search.search({ query: "GAMMA_VISIBLE" });
        assert.equal(searchForkPublic.matches.length, 1);
        assert.equal(searchForkPublic.matches[0]?.threadId, forkId);

        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:all:f-pub-msg-edit"),
              threadId: forkId,
              runId: fRun,
              nodeId: NodeId.make(`node:${fRun}`),
              providerInstanceId: instanceId,
              occurredAt: at(25),
              type: "message.updated",
              payload: {
                createdBy: "agent",
                creationSource: "provider",
                id: MessageId.make("chat-reply:f-1"),
                threadId: forkId,
                runId: fRun,
                nodeId: NodeId.make(`node:${fRun}`),
                role: "assistant",
                text: "Fork published reply GAMMA_EDITED_VISIBLE",
                attachments: [],
                streaming: false,
                createdAt: at(21),
                updatedAt: at(25),
              },
            },
          ],
        });
        assert.equal((yield* search.search({ query: "GAMMA_VISIBLE" })).matches.length, 0);
        const searchForkEdited = yield* search.search({ query: "GAMMA_EDITED_VISIBLE" });
        assert.equal(searchForkEdited.matches.length, 1);
        assert.equal(searchForkEdited.matches[0]?.threadId, forkId);

        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`
          CREATE TRIGGER orchestration_v2_message_search_insert
          AFTER INSERT ON orchestration_v2_projection_messages
          WHEN new.streaming = 0
          BEGIN
            INSERT INTO orchestration_v2_message_search (rowid, text) VALUES (new.rowid, '');
          END
        `;
        yield* syncChatMessageSearchTriggers(sql);
        const [upgradedTrigger] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.include(upgradedTrigger?.sql ?? "", CHAT_THREAD_TAG);

        assert.equal(
          (yield* projections.searchThread({ threadId: forkId, query: "PARENT_RAW_SECRET_NEEDLE" }))
            .totalMatches,
          0,
        );
        assert.equal(
          (yield* projections.searchThread({ threadId: forkId, query: "FORK_RAW_SECRET_NEEDLE" }))
            .totalMatches,
          0,
        );
        assert.equal(
          (yield* projections.searchThread({ threadId: forkId, query: "PRIVATE_PLAN_FIND_NEEDLE" }))
            .totalMatches,
          0,
        );
        assert.equal(
          (yield* projections.searchThread({ threadId: forkId, query: "ALPHA_VISIBLE" }))
            .totalMatches,
          1,
        );
        assert.equal(
          (yield* projections.searchThread({ threadId: forkId, query: "GAMMA_VISIBLE" }))
            .totalMatches,
          1,
        );

        const activityView = yield* projections.getTimelinePage(forkId, {
          view: "activity",
          limit: 50,
        });
        assert.isTrue(
          activityView.items.some((r) => r.sourceItemId === TurnItemId.make("ti:all:p-cmd")),
        );
        assert.isTrue(
          activityView.items.some((r) => r.sourceItemId === TurnItemId.make("ti:all:f-raw")),
        );
        const activityPositionById = new Map(
          activityView.items.map((row) => [row.sourceItemId, row.position] as const),
        );

        const messagesView = yield* projections.getTimelinePage(forkId, {
          view: "messages",
          limit: 10,
        });
        const expectedMessageIds = [
          TurnItemId.make("turn-item:msg:all:p-user"),
          TurnItemId.make("turn-item:chat-reply:p-1"),
          TurnItemId.make("turn-item:msg:all:f-user"),
          TurnItemId.make("turn-item:chat-reply:f-1"),
        ];
        assert.deepEqual(
          messagesView.items.map((r) => r.sourceItemId),
          expectedMessageIds,
        );
        assert.equal(messagesView.totalItems, activityView.totalItems);
        assert.deepEqual(
          messagesView.items.map((r) => r.position),
          expectedMessageIds.map((id) => activityPositionById.get(id)),
        );

        const latest2 = yield* projections.getTimelinePage(forkId, {
          view: "messages",
          beforePosition: Number.POSITIVE_INFINITY,
          limit: 2,
        });
        assert.deepEqual(
          latest2.items.map((r) => r.position),
          expectedMessageIds.slice(2).map((id) => activityPositionById.get(id)),
        );
        assert.isTrue(latest2.hasEarlier);
        assert.isFalse(latest2.hasMore);
        const earlier2 = yield* projections.getTimelinePage(forkId, {
          view: "messages",
          beforePosition: latest2.items[0]!.position,
          limit: 2,
        });
        assert.deepEqual(
          earlier2.items.map((r) => r.position),
          expectedMessageIds.slice(0, 2).map((id) => activityPositionById.get(id)),
        );
        assert.isFalse(earlier2.hasEarlier);
        assert.isTrue(earlier2.hasMore);

        const attachmentOwner = yield* projections.getTimelinePage(forkId, {
          attachmentId,
          limit: 1,
        });
        assert.equal(attachmentOwner.items.length, 1);
        assert.equal(
          attachmentOwner.items[0]?.sourceItemId,
          TurnItemId.make("turn-item:chat-reply:p-1"),
        );

        const singleRaw = yield* projections.getTimelinePage(forkId, {
          itemId: TurnItemId.make("ti:all:f-raw"),
          limit: 1,
        });
        assert.equal(singleRaw.items.length, 1);
        assert.equal(singleRaw.items[0]?.sourceItemId, TurnItemId.make("ti:all:f-raw"));

        const parentRecords = yield* projections.getThreadRecords(parentId, ["runs", "attempts"]);
        const forkThread = yield* projections.getThread(forkId);
        const handoffItems = yield* readForkHistoryItems(
          projections,
          parentRecords,
          parentRecords.runs[0]!,
          forkThread,
        );
        assert.isTrue(handoffItems.some((item) => item.id === TurnItemId.make("ti:all:p-cmd")));
        assert.isTrue(handoffItems.some((item) => item.id === TurnItemId.make("ti:all:p-raw")));

        const { url: shareUrl } = yield* guest.create({ threadId: parentId });
        const credential = shareUrl.slice(shareUrl.indexOf("#") + 1);
        const { token: guestSession } = yield* guest.redeem({ credential, name: "Sam" });

        const hiddenItemErr = yield* Effect.flip(guest.item(guestSession, "ti:all:p-raw"));
        assert.equal(hiddenItemErr.reason, "unavailable");
        const cmdOutErr = yield* Effect.flip(guest.commandOutput(guestSession, "ti:all:p-cmd"));
        assert.equal(cmdOutErr.reason, "unavailable");

        const guestStream = yield* guest.stream(guestSession);
        const guestEvents: Array<GuestStreamEvent> = [];
        const guestOpened = yield* Deferred.make<void>();
        const guestFiber = yield* guestStream.pipe(
          Stream.tap((ev) =>
            Effect.gen(function* () {
              guestEvents.push(ev);
              if (guestEvents.length >= 2) {
                yield* Deferred.succeed(guestOpened, undefined);
              }
            }),
          ),
          Stream.runDrain,
          Effect.forkChild,
        );
        yield* Deferred.await(guestOpened);
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:guest:hidden"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt: at(50),
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 50, {
                id: TurnItemId.make("ti:guest:hidden"),
                status: "completed",
                type: "reasoning",
                text: "GUEST_LIVE_SECRET",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:guest:visible"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt: at(51),
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 51, {
                id: TurnItemId.make("turn-item:chat-reply:guest-live"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:guest-live"),
                text: "Guest visible live reply",
                streaming: false,
              }),
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "thread.guest-share.close",
          commandId: CommandId.make("cmd:all:close-share"),
          threadId: parentId,
        });
        yield* Fiber.join(guestFiber);

        const guestJson = JSON.stringify(guestEvents);
        assert.notInclude(guestJson, "PARENT_RAW_SECRET_NEEDLE");
        assert.notInclude(guestJson, "PRIVATE_CMD_OUT");
        assert.notInclude(guestJson, "GUEST_LIVE_SECRET");
        assert.include(guestJson, "Parent published answer SHARED_QUERY_TOKEN");
        assert.include(guestJson, "Guest visible live reply");
        assert.equal(guestEvents.at(-1)?.type, "ended");
      }).pipe(Effect.scoped, Effect.provide(makeLayer("all-surfaces"))),
  );

  it.effect(
    "Regression #1: bounded Chat snapshots preserve completed plans, checkpoints, checkpointScopes, and subagent checkpoints while omitting proposed_plan/checkpoint turn items",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:reg1");
        const chatId = ThreadId.make("thread:reg1-chat");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);

        const run1 = RunId.make("run:reg1:1");
        const runWake = RunId.make("run:reg1:wake");
        const subagentNode = NodeId.make("node:reg1:subagent");
        const plan1 = PlanId.make("plan:reg1:completed");
        const scope1 = CheckpointScopeId.make("scope:reg1:1");
        const scope2 = CheckpointScopeId.make("scope:reg1:2");
        const scopeSub = CheckpointScopeId.make("scope:reg1:sub");
        const cp1 = CheckpointId.make("cp:reg1:1");
        const cp2 = CheckpointId.make("cp:reg1:2");
        const cpSub = CheckpointId.make("cp:reg1:sub");

        // Seed >40 older replies first so bounded snapshot has a real local cut (`hasMoreHistory = true`).
        const olderRun = RunId.make("run:reg1:older");
        yield* seedRun({
          threadId: chatId,
          runId: olderRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg1:older-user"),
          status: "completed",
          text: "Older turn",
          turnItemOrdinalBase: 1,
        });
        yield* sink.write({
          events: Array.from({ length: 45 }, (_, idx) => {
            const ord = 2 + idx;
            const msgId = MessageId.make(`chat-reply:reg1:old-${idx}`);
            return {
              id: EventId.make(`ev:reg1:old:${idx}`),
              threadId: chatId,
              runId: olderRun,
              nodeId: NodeId.make(`node:${olderRun}`),
              occurredAt: at(ord),
              type: "turn-item.updated" as const,
              payload: makeTurnItem(chatId, olderRun, ord, {
                id: TurnItemId.make(`turn-item:${msgId}`),
                status: "completed",
                type: "assistant_message",
                messageId: msgId,
                text: `Older reply ${idx}`,
                streaming: false,
              }),
            };
          }),
        });

        // Recent visible turn with a completed proposed_plan and checkpoint.
        yield* seedRun({
          threadId: chatId,
          runId: run1,
          ordinal: 2,
          userMessageId: MessageId.make("msg:reg1:user1"),
          status: "completed",
          text: "Build plan",
          turnItemOrdinalBase: 100,
        });
        // Recent hidden internal wake run with NO visible Chat turn items, holding cp2 -> scope2 and subagent checkpoint.
        yield* seedRun({
          threadId: chatId,
          runId: runWake,
          ordinal: 3,
          userMessageId: MessageId.make("msg:reg1:wake"),
          status: "completed",
          text: "HIDDEN_WAKE_PROMPT",
          createdBy: "agent",
          turnItemOrdinalBase: 110,
        });

        const occurredAt = at(120);
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg1:plan1"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "plan.updated",
              payload: {
                id: plan1,
                threadId: chatId,
                runId: run1,
                nodeId: NodeId.make(`node:${run1}`),
                kind: "proposed_plan",
                status: "completed",
                markdown: "# Completed Proposed Plan",
              },
            },
            {
              id: EventId.make("ev:reg1:ti:plan1"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 101, {
                id: TurnItemId.make("ti:reg1:plan1"),
                status: "completed",
                type: "proposed_plan",
                planId: plan1,
                markdown: "# Completed Proposed Plan",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:reg1:scope1"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "checkpoint-scope.created",
              payload: {
                id: scope1,
                threadId: chatId,
                runId: run1,
                nodeId: NodeId.make(`node:${run1}`),
                parentScopeId: null,
                providerThreadId: null,
                kind: "root_run",
                cwd: "/work/project:reg1",
                label: "Run 1",
                ordinalWithinParent: 0,
                advancesAppRunCount: true,
                createdAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:reg1:cp1"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "checkpoint.captured",
              payload: {
                id: cp1,
                threadId: chatId,
                scopeId: scope1,
                runId: run1,
                nodeId: NodeId.make(`node:${run1}`),
                parentCheckpointId: null,
                ordinalWithinScope: 1,
                appRunOrdinal: 1,
                ref: CheckpointRef.make("git:reg1-cp1"),
                status: "ready",
                files: [],
                capturedAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:reg1:ti:cp1"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 102, {
                id: TurnItemId.make("ti:reg1:cp1"),
                status: "completed",
                type: "checkpoint",
                checkpointId: cp1,
                scopeId: scope1,
                files: [],
              }),
            },
            {
              id: EventId.make("ev:reg1:reply1"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 103, {
                id: TurnItemId.make("turn-item:chat-reply:reg1:1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:reg1:1"),
                text: "Plan completed",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:reg1:subagent"),
              threadId: chatId,
              runId: runWake,
              nodeId: subagentNode,
              occurredAt,
              type: "subagent.updated",
              payload: {
                id: subagentNode,
                threadId: chatId,
                runId: runWake,
                parentNodeId: NodeId.make(`node:${runWake}`),
                origin: "provider_native",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                title: "Subagent worker",
                prompt: "Do work",
                model: null,
                status: "completed",
                result: "done",
                startedAt: occurredAt,
                completedAt: occurredAt,
                updatedAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:reg1:scopeSub"),
              threadId: chatId,
              runId: runWake,
              nodeId: subagentNode,
              occurredAt,
              type: "checkpoint-scope.created",
              payload: {
                id: scopeSub,
                threadId: chatId,
                runId: runWake,
                nodeId: subagentNode,
                parentScopeId: scope2,
                providerThreadId: null,
                kind: "subagent",
                cwd: "/work/project:reg1",
                label: "Subagent",
                ordinalWithinParent: 1,
                advancesAppRunCount: false,
                createdAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:reg1:cpSub"),
              threadId: chatId,
              runId: runWake,
              nodeId: subagentNode,
              occurredAt,
              type: "checkpoint.captured",
              payload: {
                id: cpSub,
                threadId: chatId,
                scopeId: scopeSub,
                runId: runWake,
                nodeId: subagentNode,
                parentCheckpointId: cp1,
                ordinalWithinScope: 1,
                appRunOrdinal: null,
                ref: CheckpointRef.make("git:reg1-cpsub"),
                status: "ready",
                files: [],
                capturedAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:reg1:scope2"),
              threadId: chatId,
              runId: runWake,
              nodeId: NodeId.make(`node:${runWake}`),
              occurredAt,
              type: "checkpoint-scope.created",
              payload: {
                id: scope2,
                threadId: chatId,
                runId: runWake,
                nodeId: NodeId.make(`node:${runWake}`),
                parentScopeId: null,
                providerThreadId: null,
                kind: "root_run",
                cwd: "/work/project:reg1",
                label: "Run Wake",
                ordinalWithinParent: 2,
                advancesAppRunCount: true,
                createdAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:reg1:cp2"),
              threadId: chatId,
              runId: runWake,
              nodeId: NodeId.make(`node:${runWake}`),
              occurredAt,
              type: "checkpoint.captured",
              payload: {
                id: cp2,
                threadId: chatId,
                scopeId: scope2,
                runId: runWake,
                nodeId: NodeId.make(`node:${runWake}`),
                parentCheckpointId: cp1,
                ordinalWithinScope: 1,
                appRunOrdinal: 2,
                ref: CheckpointRef.make("git:reg1-cp2"),
                status: "ready",
                files: [],
                capturedAt: occurredAt,
              },
            },
            {
              id: EventId.make("ev:reg1:ti:cp2"),
              threadId: chatId,
              runId: runWake,
              nodeId: NodeId.make(`node:${runWake}`),
              occurredAt,
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, runWake, 111, {
                id: TurnItemId.make("ti:reg1:cp2"),
                status: "completed",
                type: "checkpoint",
                checkpointId: cp2,
                scopeId: scope2,
                files: [],
              }),
            },
          ],
        });

        const windowSnap = yield* projections.getThreadSnapshotWindow(chatId, { rowLimit: 77 });
        const bounded = buildBoundedThreadStreamSnapshot({
          ...windowSnap,
          window: ChatHistory.chatWindow(windowSnap),
        });
        assert.isTrue(bounded.hasMoreHistory);

        const keptPlan = bounded.projection.plans.find((p) => p.id === plan1);
        assert.isDefined(keptPlan, "completed proposed_plan must survive bounded Chat snapshot");
        assert.equal(keptPlan?.status, "completed");
        if (keptPlan?.kind === "proposed_plan") {
          assert.equal(keptPlan.markdown, "# Completed Proposed Plan");
        }

        const keptCpIds = bounded.projection.checkpoints.map((c) => c.id);
        assert.include(keptCpIds, cp1);
        assert.include(keptCpIds, cp2);
        assert.include(keptCpIds, cpSub);

        const keptScopeIds = new Set(bounded.projection.checkpointScopes.map((s) => s.id));
        for (const cp of bounded.projection.checkpoints) {
          assert.isTrue(
            keptScopeIds.has(cp.scopeId),
            `kept checkpoint ${cp.id} is missing checkpointScope ${cp.scopeId}`,
          );
        }
        assert.isTrue(keptScopeIds.has(scope1));
        assert.isTrue(keptScopeIds.has(scope2));
        assert.isTrue(keptScopeIds.has(scopeSub));

        assert.isFalse(
          bounded.projection.turnItems.some(
            (item) => item.type === "proposed_plan" || item.type === "checkpoint",
          ),
          "bounded Chat turnItems must still omit proposed_plan and checkpoint items",
        );
        assert.isFalse(
          bounded.projection.visibleTurnItems.some(
            (row) => row.item.type === "proposed_plan" || row.item.type === "checkpoint",
          ),
          "bounded Chat visibleTurnItems must still omit proposed_plan and checkpoint items",
        );
        assert.notInclude(
          JSON.stringify(bounded.projection.visibleTurnItems),
          "HIDDEN_WAKE_PROMPT",
        );
      }).pipe(Effect.provide(makeLayer("reg1-bounded-meta"))),
  );

  it.effect(
    "Regression #2: Chat detached jump paging returns detached:true bounded around an older target past >2,000 replies",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:reg2");
        const chatId = ThreadId.make("thread:reg2-detached");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);

        const runId = RunId.make("run:reg2:1");
        yield* seedRun({
          threadId: chatId,
          runId,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg2:first"),
          status: "completed",
          text: "First prompt needle",
          turnItemOrdinalBase: 0,
        });

        const replyCount = 2_150;
        const events: Array<OrchestrationV2DomainEvent> = [];
        for (let i = 1; i <= replyCount; i += 1) {
          const msgId = MessageId.make(`chat-reply:reg2:${i}`);
          events.push({
            id: EventId.make(`ev:reg2:r:${i}`),
            threadId: chatId,
            runId,
            nodeId: NodeId.make(`node:${runId}`),
            occurredAt: at(i),
            type: "turn-item.updated",
            payload: makeTurnItem(chatId, runId, i, {
              id: TurnItemId.make(`turn-item:${msgId}`),
              status: "completed",
              type: "assistant_message",
              messageId: msgId,
              text: `Reply ${i}`,
              streaming: false,
            }),
          });
        }
        yield* sink.write({ events });

        const snap = yield* projections.getThreadSnapshotWindow(chatId, { rowLimit: 77 });
        const bounded = buildBoundedThreadStreamSnapshot({
          ...snap,
          window: ChatHistory.chatWindow(snap),
        });
        assert.isTrue(bounded.hasMoreHistory);
        assert.isNotNull(bounded.historyCursor);

        const firstJump = yield* projections.getThreadHistoryPage(
          chatId,
          bounded.historyCursor!,
          "msg:reg2:first",
          false,
          "detached",
        );
        assert.isTrue(firstJump.detached, "jump past >2,000 replies must be detached");
        assert.isTrue(
          firstJump.items.some(
            (row) => row.sourceItemId === TurnItemId.make("turn-item:msg:reg2:first"),
          ),
          "detached page must contain target",
        );
        assert.isAtMost(firstJump.items.length, ChatHistory.CHAT_HISTORY_PAGE_SIZE);
        assert.isFalse(firstJump.hasMoreHistory);

        const midJump = yield* projections.getThreadHistoryPage(
          chatId,
          bounded.historyCursor!,
          "chat-reply:reg2:500",
          false,
          "detached",
        );
        assert.isTrue(midJump.detached);
        assert.isTrue(
          midJump.items.some(
            (row) => row.sourceItemId === TurnItemId.make("turn-item:chat-reply:reg2:500"),
          ),
        );
        assert.isAtMost(midJump.items.length, ChatHistory.CHAT_HISTORY_PAGE_SIZE);
        assert.isTrue(midJump.hasMoreHistory);
        assert.isNotNull(midJump.nextCursor);

        const olderFromDetached = yield* projections.getThreadHistoryPage(
          chatId,
          midJump.nextCursor!,
        );
        assert.isUndefined(olderFromDetached.detached);
        assert.equal(
          olderFromDetached.items.at(-1)?.item.ordinal,
          midJump.items[0]!.item.ordinal - 1,
        );
      }).pipe(Effect.provide(makeLayer("reg2-detached"))),
  );

  it.effect(
    "Regression #3: t3_thread_read(view=messages) preserves unified timeline totalItems and positions matching view=activity",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:reg3");
        const chatId = ThreadId.make("thread:reg3-positions");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);

        const runId = RunId.make("run:reg3:1");
        yield* seedRun({
          threadId: chatId,
          runId,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg3:u1"),
          status: "completed",
          text: "Question",
          turnItemOrdinalBase: 0,
        });
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg3:cmd"),
              threadId: chatId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(1),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, runId, 1, {
                id: TurnItemId.make("ti:reg3:cmd"),
                status: "completed",
                type: "command_execution",
                input: "ls",
                output: "out",
                exitCode: 0,
              }),
            },
            {
              id: EventId.make("ev:reg3:raw"),
              threadId: chatId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(2),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, runId, 2, {
                id: TurnItemId.make("ti:reg3:raw"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("msg:reg3:raw"),
                text: "unpublished scratchpad",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:reg3:reply"),
              threadId: chatId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(3),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, runId, 3, {
                id: TurnItemId.make("turn-item:chat-reply:reg3:1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:reg3:1"),
                text: "Published reply",
                streaming: false,
              }),
            },
          ],
        });

        const messages = yield* projections.getTimelinePage(chatId, {
          view: "messages",
          limit: 10,
        });
        const activity = yield* projections.getTimelinePage(chatId, {
          view: "activity",
          limit: 10,
        });

        assert.equal(messages.totalItems, 4);
        assert.equal(messages.totalItems, activity.totalItems);
        assert.deepEqual(
          messages.items.map((r) => r.sourceItemId),
          [
            TurnItemId.make("turn-item:msg:reg3:u1"),
            TurnItemId.make("turn-item:chat-reply:reg3:1"),
          ],
        );
        const msgReply = messages.items[1]!;
        const actReply = activity.items.find(
          (r) => r.sourceItemId === TurnItemId.make("turn-item:chat-reply:reg3:1"),
        )!;
        assert.equal(msgReply.position, 3);
        assert.equal(msgReply.position, actReply.position);

        // Jumping from messages position into activity lands on the exact same reply item.
        const jumpToActivity = yield* projections.getTimelinePage(chatId, {
          view: "activity",
          afterPosition: msgReply.position - 1,
          limit: 1,
        });
        assert.equal(jumpToActivity.items[0]?.sourceItemId, msgReply.sourceItemId);
        assert.equal(jumpToActivity.items[0]?.position, msgReply.position);
      }).pipe(Effect.provide(makeLayer("reg3-positions"))),
  );

  it.effect(
    "Regression #4: ws launchThread wire projection filters and redacts resumed t3:chat projections while leaving Classic intact",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:reg4");
        const chatId = ThreadId.make("thread:reg4-chat");
        const classicId = ThreadId.make("thread:reg4-classic");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);
        yield* createThread(classicId, projectId, false);

        for (const [tid, suffix] of [
          [chatId, "chat"],
          [classicId, "classic"],
        ] as const) {
          const runId = RunId.make(`run:reg4:${suffix}`);
          yield* seedRun({
            threadId: tid,
            runId,
            ordinal: 1,
            userMessageId: MessageId.make(`msg:reg4:${suffix}:user`),
            status: "completed",
            text: "Launch prompt",
            turnItemOrdinalBase: 0,
          });
          yield* sink.write({
            events: [
              {
                id: EventId.make(`ev:reg4:${suffix}:cmd`),
                threadId: tid,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                occurredAt: at(1),
                type: "turn-item.updated",
                payload: makeTurnItem(tid, runId, 1, {
                  id: TurnItemId.make(`ti:reg4:${suffix}:cmd`),
                  status: "completed",
                  type: "command_execution",
                  input: "cat /etc/secret",
                  output: "LAUNCH_SECRET_CMD",
                  exitCode: 0,
                }),
              },
              {
                id: EventId.make(`ev:reg4:${suffix}:raw-msg`),
                threadId: tid,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                occurredAt: at(2),
                type: "message.updated",
                payload: makeMessage(tid, runId, {
                  id: MessageId.make(`msg:reg4:${suffix}:raw`),
                  role: "assistant",
                  text: "LAUNCH_SECRET_RAW",
                }),
              },
              {
                id: EventId.make(`ev:reg4:${suffix}:raw-ti`),
                threadId: tid,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                occurredAt: at(2),
                type: "turn-item.updated",
                payload: makeTurnItem(tid, runId, 2, {
                  id: TurnItemId.make(`ti:reg4:${suffix}:raw`),
                  status: "completed",
                  type: "assistant_message",
                  messageId: MessageId.make(`msg:reg4:${suffix}:raw`),
                  text: "LAUNCH_SECRET_RAW",
                  streaming: false,
                }),
              },
              {
                id: EventId.make(`ev:reg4:${suffix}:html`),
                threadId: tid,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                occurredAt: at(3),
                type: "turn-item.updated",
                payload: makeTurnItem(tid, runId, 3, {
                  id: TurnItemId.make(`ti:reg4:${suffix}:html`),
                  status: "completed",
                  type: "dynamic_tool",
                  toolName: "html_render",
                  input: { secret: "LAUNCH_SECRET_HTML_INPUT" },
                  viewedImagePath: "/secret/launch.png",
                  output: {
                    htmlRender: {
                      attachmentId: "att:reg4:html",
                      title: "Launch Chart",
                      height: 300,
                    },
                    debugSecret: "LAUNCH_SECRET_HTML_EXTRA",
                  },
                }),
              },
              {
                id: EventId.make(`ev:reg4:${suffix}:reply-msg`),
                threadId: tid,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                occurredAt: at(4),
                type: "message.updated",
                payload: makeMessage(tid, runId, {
                  id: MessageId.make(`chat-reply:reg4:${suffix}`),
                  role: "assistant",
                  text: "Visible launch reply",
                }),
              },
              {
                id: EventId.make(`ev:reg4:${suffix}:reply-ti`),
                threadId: tid,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                occurredAt: at(4),
                type: "turn-item.updated",
                payload: makeTurnItem(tid, runId, 4, {
                  id: TurnItemId.make(`turn-item:chat-reply:reg4:${suffix}`),
                  status: "completed",
                  type: "assistant_message",
                  messageId: MessageId.make(`chat-reply:reg4:${suffix}`),
                  text: "Visible launch reply",
                  streaming: false,
                }),
              },
            ],
          });
        }

        const chatResumed = projectLaunchedThreadResultForWire({
          threadId: chatId,
          resumed: true,
          projection: yield* projections.getThreadProjection(chatId),
        });
        assert.isTrue(chatResumed.resumed);
        const chatWireJson = JSON.stringify(chatResumed.projection);
        assert.notInclude(chatWireJson, "LAUNCH_SECRET_CMD");
        assert.notInclude(chatWireJson, "LAUNCH_SECRET_RAW");
        assert.notInclude(chatWireJson, "LAUNCH_SECRET_HTML_INPUT");
        assert.notInclude(chatWireJson, "LAUNCH_SECRET_HTML_EXTRA");
        assert.notInclude(chatWireJson, "/secret/launch.png");
        assert.include(chatWireJson, "att:reg4:html");
        assert.include(chatWireJson, "Visible launch reply");
        assert.isFalse(
          chatResumed.projection.turnItems.some((item) => item.type === "command_execution"),
        );

        const classicResumed = projectLaunchedThreadResultForWire({
          threadId: classicId,
          resumed: true,
          projection: yield* projections.getThreadProjection(classicId),
        });
        assert.isTrue(
          classicResumed.projection.turnItems.some((item) => item.type === "command_execution"),
        );
        assert.isTrue(
          classicResumed.projection.messages.some(
            (m) => m.id === MessageId.make("msg:reg4:classic:raw"),
          ),
        );
      }).pipe(Effect.provide(makeLayer("reg4-launch"))),
  );

  it.effect(
    "Regression #5 & #6: GuestShareService blocks hidden internal message attachments, serves inherited chat_reply attachments on forked Chat threads, and strips handoff.summary",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const guest = yield* GuestShareService.GuestShareService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;

        const projectId = ProjectId.make("project:reg56");
        const parentId = ThreadId.make("thread:reg56-parent");
        const forkId = ThreadId.make("thread:reg56-fork");
        yield* createProject(projectId);
        yield* createThread(parentId, projectId, true);

        const writeAttachment = (id: string, name: string, content: string) =>
          Effect.gen(function* () {
            const attachment = {
              type: "file" as const,
              id: ChatAttachmentId.make(id),
              name,
              mimeType: "text/plain",
              sizeBytes: Buffer.byteLength(content, "utf8"),
            };
            const filePath = resolveAttachmentPath({
              attachmentsDir: config.attachmentsDir,
              attachment,
            });
            assert.isNotNull(filePath);
            yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
            yield* fs.writeFileString(filePath!, content);
            return attachment;
          });

        const hiddenAtt = yield* writeAttachment(
          "att-reg56-hidden-internal",
          "secret.txt",
          "SECRET_ATTACHMENT_BYTES",
        );
        const replyAtt = yield* writeAttachment(
          "att-reg56-chat-reply",
          "report.txt",
          "PUBLIC_REPORT_BYTES",
        );

        const pRun = RunId.make("run:reg56:p1");
        yield* seedRun({
          threadId: parentId,
          runId: pRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg56:p-user"),
          status: "completed",
          text: "Show report",
          turnItemOrdinalBase: 1,
        });

        const hiddenMsgId = MessageId.make("msg:reg56:hidden-agent");
        const replyMsgId = MessageId.make("chat-reply:reg56:p1");
        const handoffItemId = TurnItemId.make("ti:reg56:handoff");
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg56:hidden-msg"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt: at(2),
              type: "message.updated",
              payload: makeMessage(parentId, pRun, {
                id: hiddenMsgId,
                role: "user",
                text: "Internal peer relay",
                createdBy: "agent",
                senderThreadId: ThreadId.make("thread:reg56-sender"),
                attachments: [hiddenAtt],
              }),
            },
            {
              id: EventId.make("ev:reg56:hidden-ti"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt: at(2),
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 2, {
                id: TurnItemId.make(`turn-item:${hiddenMsgId}`),
                status: "completed",
                type: "user_message",
                messageId: hiddenMsgId,
                text: "Internal peer relay",
                attachments: [hiddenAtt],
                createdBy: "agent",
                creationSource: "server",
                senderThreadId: ThreadId.make("thread:reg56-sender"),
                inputIntent: "turn_start",
              }),
            },
            {
              id: EventId.make("ev:reg56:reply-msg"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt: at(3),
              type: "message.updated",
              payload: makeMessage(parentId, pRun, {
                id: replyMsgId,
                role: "assistant",
                text: "Here is the report",
                attachments: [replyAtt],
              }),
            },
            {
              id: EventId.make("ev:reg56:reply-ti"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt: at(3),
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 3, {
                id: TurnItemId.make(`turn-item:${replyMsgId}`),
                status: "completed",
                type: "assistant_message",
                messageId: replyMsgId,
                text: "Here is the report",
                attachments: [replyAtt],
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:reg56:handoff-ti"),
              threadId: parentId,
              runId: pRun,
              nodeId: NodeId.make(`node:${pRun}`),
              occurredAt: at(4),
              type: "turn-item.updated",
              payload: makeTurnItem(parentId, pRun, 4, {
                id: handoffItemId,
                status: "completed",
                type: "handoff",
                contextHandoffId: ContextHandoffId.make("handoff:reg56:1"),
                fromProviderThreadIds: [],
                toProviderThreadId: ProviderThreadId.make(`pthread:${parentId}`),
                fromProviderInstanceIds: [],
                toProviderInstanceId: instanceId,
                strategy: "full_thread_summary",
                summary: "SECRET_HANDOFF_SUMMARY_LEAK",
              }),
            },
          ],
        });

        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd:reg56:fork"),
          sourceThreadId: parentId,
          targetThreadId: forkId,
          sourcePoint: { type: "run", runId: pRun },
          createdBy: "user",
          creationSource: "web",
        });

        const { url: parentShareUrl } = yield* guest.create({ threadId: parentId });
        const { token: parentSession } = yield* guest.redeem({
          credential: parentShareUrl.slice(parentShareUrl.indexOf("#") + 1),
          name: "GuestParent",
        });

        // 5a: hidden internal message attachment is rejected on t3:chat; visible chat_reply attachment succeeds.
        const hiddenErr = yield* Effect.flip(guest.attachment(parentSession, hiddenAtt.id));
        assert.equal(hiddenErr.reason, "unavailable");
        const visibleLoaded = yield* guest.attachment(parentSession, replyAtt.id);
        assert.equal(visibleLoaded.attachment.id, replyAtt.id);

        // 6: GuestShareService.item strips handoff.summary on t3:chat just like Classic.
        const handoffDetail = yield* guest.item(parentSession, handoffItemId);
        assert.isNotNull(handoffDetail.item);
        assert.equal(handoffDetail.item?.type, "handoff");
        if (handoffDetail.item?.type === "handoff") {
          assert.isUndefined(handoffDetail.item.summary);
        }
        assert.notInclude(JSON.stringify(handoffDetail), "SECRET_HANDOFF_SUMMARY_LEAK");

        // 5b: forked t3:chat thread serves inherited published chat_reply attachment and still blocks hidden one.
        const { url: forkShareUrl } = yield* guest.create({ threadId: forkId });
        const { token: forkSession } = yield* guest.redeem({
          credential: forkShareUrl.slice(forkShareUrl.indexOf("#") + 1),
          name: "GuestFork",
        });
        const inheritedLoaded = yield* guest.attachment(forkSession, replyAtt.id);
        assert.equal(inheritedLoaded.attachment.id, replyAtt.id);
        const inheritedHiddenErr = yield* Effect.flip(guest.attachment(forkSession, hiddenAtt.id));
        assert.equal(inheritedHiddenErr.reason, "unavailable");
      }).pipe(Effect.scoped, Effect.provide(makeLayer("reg56-guest"))),
  );

  it.effect(
    "Regression #7: ws afterSequence reconnect replay on deleted t3:chat thread remains filtered and redacted",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:reg7");
        const chatId = ThreadId.make("thread:reg7-deleted-chat");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);

        const runId = RunId.make("run:reg7:1");
        yield* seedRun({
          threadId: chatId,
          runId,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg7:u1"),
          status: "running",
          text: "Before delete",
          turnItemOrdinalBase: 1,
        });
        const seqBeforeDelete = yield* orchestrator.getThreadEventSequence(chatId);
        const threadRecord = yield* projections.getThread(chatId);
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg7:delete"),
              threadId: chatId,
              occurredAt: at(10),
              type: "thread.deleted",
              payload: { ...threadRecord, deletedAt: at(10), updatedAt: at(10) },
            },
          ],
        });
        const seqAtDelete = yield* orchestrator.getThreadEventSequence(chatId);
        assert.isNull(yield* projections.getThreadShell(chatId));

        // Append late turn-item events AFTER deletion (both hidden and visible/allowed).
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg7:late-cmd"),
              threadId: chatId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(11),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, runId, 2, {
                id: TurnItemId.make("ti:reg7:late-cmd"),
                status: "completed",
                type: "command_execution",
                input: "echo leak",
                output: "DELETED_REPLAY_SECRET_CMD",
                exitCode: 0,
              }),
            },
            {
              id: EventId.make("ev:reg7:late-raw"),
              threadId: chatId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(12),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, runId, 3, {
                id: TurnItemId.make("ti:reg7:late-raw"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("msg:reg7:late-raw"),
                text: "DELETED_REPLAY_SECRET_RAW",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:reg7:late-html"),
              threadId: chatId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(13),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, runId, 4, {
                id: TurnItemId.make("ti:reg7:late-html"),
                status: "completed",
                type: "dynamic_tool",
                toolName: "html_render",
                input: { secret: "DELETED_REPLAY_SECRET_INPUT" },
                output: {
                  htmlRender: {
                    attachmentId: "att:reg7:html",
                    title: "Late Chart",
                    height: 300,
                  },
                  debug: "DELETED_REPLAY_SECRET_OUTPUT",
                },
              }),
            },
            {
              id: EventId.make("ev:reg7:late-reply"),
              threadId: chatId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(14),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, runId, 5, {
                id: TurnItemId.make("turn-item:chat-reply:reg7:late"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:reg7:late"),
                text: "Late published reply",
                streaming: false,
              }),
            },
          ],
        });

        const stub = threadManagementStubFromOrchestrator(orchestrator);
        for (const afterSequence of [seqBeforeDelete, seqAtDelete]) {
          const stream = yield* subscribeOrchestrationV2Thread({
            threadId: chatId,
            afterSequence,
            requestCompletionMarker: true,
          }).pipe(Effect.provideService(ThreadManagementService.ThreadManagementService, stub));

          const received = yield* stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
            Effect.map((chunk) => Array.from(chunk)),
          );
          const json = JSON.stringify(received);
          assert.notInclude(json, "DELETED_REPLAY_SECRET_CMD");
          assert.notInclude(json, "DELETED_REPLAY_SECRET_RAW");
          assert.notInclude(json, "DELETED_REPLAY_SECRET_INPUT");
          assert.notInclude(json, "DELETED_REPLAY_SECRET_OUTPUT");
          assert.include(json, "att:reg7:html");
          assert.include(json, "Late published reply");
        }
      }).pipe(Effect.scoped, Effect.provide(makeLayer("reg7-deleted-replay"))),
  );

  it.effect(
    "Regression #8: syncChatMessageSearchTriggers purges pre-existing unpublished raw assistant FTS5 rows and getTranscriptByteFloor excludes hidden Chat items",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;

        const projectId = ProjectId.make("project:reg8");
        const chatId = ThreadId.make("thread:reg8-chat");
        const classicId = ThreadId.make("thread:reg8-classic");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);
        yield* createThread(classicId, projectId, false);

        // Simulate legacy FTS5 insert trigger without t3:chat guard so an unpublished raw assistant row gets indexed.
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`
          CREATE TRIGGER orchestration_v2_message_search_insert
          AFTER INSERT ON orchestration_v2_projection_messages
          WHEN new.streaming = 0 AND json_valid(new.payload_json)
          BEGIN
            INSERT INTO orchestration_v2_message_search (rowid, text)
            SELECT new.rowid, json_extract(new.payload_json, '$.text')
            WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
          END
        `;

        const chatRun = RunId.make("run:reg8:chat");
        const classicRun = RunId.make("run:reg8:classic");
        yield* seedRun({
          threadId: chatId,
          runId: chatRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg8:chat:u1"),
          status: "completed",
          text: "Small Chat prompt",
          turnItemOrdinalBase: 1,
        });
        yield* seedRun({
          threadId: classicId,
          runId: classicRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg8:classic:u1"),
          status: "completed",
          text: "Small Classic prompt",
          turnItemOrdinalBase: 1,
        });

        const bigOutput = "X".repeat(8_192);
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg8:chat-raw"),
              threadId: chatId,
              runId: chatRun,
              nodeId: NodeId.make(`node:${chatRun}`),
              occurredAt: at(2),
              type: "message.updated",
              payload: makeMessage(chatId, chatRun, {
                id: MessageId.make("msg:reg8:chat:raw"),
                role: "assistant",
                text: "LEGACY_FTS_RAW_LEAK_TOKEN",
              }),
            },
            {
              id: EventId.make("ev:reg8:chat-reply"),
              threadId: chatId,
              runId: chatRun,
              nodeId: NodeId.make(`node:${chatRun}`),
              occurredAt: at(3),
              type: "message.updated",
              payload: makeMessage(chatId, chatRun, {
                id: MessageId.make("chat-reply:reg8:1"),
                role: "assistant",
                text: "LEGACY_FTS_PUBLISHED_TOKEN",
              }),
            },
            {
              id: EventId.make("ev:reg8:classic-raw"),
              threadId: classicId,
              runId: classicRun,
              nodeId: NodeId.make(`node:${classicRun}`),
              occurredAt: at(4),
              type: "message.updated",
              payload: makeMessage(classicId, classicRun, {
                id: MessageId.make("msg:reg8:classic:raw"),
                role: "assistant",
                text: "LEGACY_FTS_CLASSIC_TOKEN",
              }),
            },
            {
              id: EventId.make("ev:reg8:chat-big-cmd"),
              threadId: chatId,
              runId: chatRun,
              nodeId: NodeId.make(`node:${chatRun}`),
              occurredAt: at(5),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, chatRun, 5, {
                id: TurnItemId.make("ti:reg8:chat:cmd"),
                status: "completed",
                type: "command_execution",
                input: "dump",
                output: bigOutput,
                exitCode: 0,
              }),
            },
            {
              id: EventId.make("ev:reg8:chat-big-tool"),
              threadId: chatId,
              runId: chatRun,
              nodeId: NodeId.make(`node:${chatRun}`),
              occurredAt: at(6),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, chatRun, 6, {
                id: TurnItemId.make("ti:reg8:chat:tool"),
                status: "completed",
                type: "dynamic_tool",
                toolName: "custom_dump",
                input: {},
                output: { text: bigOutput },
              }),
            },
            {
              id: EventId.make("ev:reg8:classic-big-cmd"),
              threadId: classicId,
              runId: classicRun,
              nodeId: NodeId.make(`node:${classicRun}`),
              occurredAt: at(7),
              type: "turn-item.updated",
              payload: makeTurnItem(classicId, classicRun, 7, {
                id: TurnItemId.make("ti:reg8:classic:cmd"),
                status: "completed",
                type: "command_execution",
                input: "dump",
                output: bigOutput,
                exitCode: 0,
              }),
            },
          ],
        });

        // Pre-sync: legacy trigger indexed the raw unpublished assistant row into FTS5.
        const preSyncRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH '"LEGACY_FTS_RAW_LEAK_TOKEN"'
        `;
        assert.equal(preSyncRows[0]?.count, 1);

        // 8a: syncChatMessageSearchTriggers upgrades triggers AND purges the stale unpublished raw row.
        yield* syncChatMessageSearchTriggers(sql);
        const postSyncRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH '"LEGACY_FTS_RAW_LEAK_TOKEN"'
        `;
        assert.equal(postSyncRows[0]?.count, 0);
        const leakedSearch = yield* search.searchThreads({ query: "LEGACY_FTS_RAW_LEAK_TOKEN" });
        assert.equal(leakedSearch.matches.length, 0);
        const publishedSearch = yield* search.searchThreads({
          query: "LEGACY_FTS_PUBLISHED_TOKEN",
        });
        assert.equal(publishedSearch.matches.length, 1);
        const classicSearch = yield* search.searchThreads({ query: "LEGACY_FTS_CLASSIC_TOKEN" });
        assert.equal(classicSearch.matches.length, 1);

        // 8b: getTranscriptByteFloor excludes hidden command/tool outputs on t3:chat threads.
        const chatFloor = yield* projections.getTranscriptByteFloor(chatId, 1_024);
        assert.equal(chatFloor, 0);
        const classicFloor = yield* projections.getTranscriptByteFloor(classicId, 1_024);
        assert.isAbove(classicFloor, 1_024);
      }).pipe(Effect.provide(makeLayer("reg8-fts-floor"))),
  );

  it.effect(
    "Regression #498: Classic WS reconnect replay makes 0 getThreadShell calls and Chat cold-start replay still filters without getThreadShell",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const projectId = ProjectId.make("project:reg498");
        const classicId = ThreadId.make("thread:reg498-classic");
        const chatId = ThreadId.make("thread:reg498-chat");
        yield* createProject(projectId);
        yield* createThread(classicId, projectId, false);
        yield* createThread(chatId, projectId, true);

        const classicRun = RunId.make("run:reg498:classic");
        const chatRun = RunId.make("run:reg498:chat");
        yield* seedRun({
          threadId: classicId,
          runId: classicRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg498:classic:u1"),
          turnItemOrdinalBase: 1,
        });
        yield* seedRun({
          threadId: chatId,
          runId: chatRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg498:chat:u1"),
          turnItemOrdinalBase: 1,
        });

        const classicAfterSeq = yield* events.latestAgentSequence(classicId);
        const chatAfterSeq = yield* events.latestAgentSequence(chatId);

        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg498:classic:cmd"),
              threadId: classicId,
              runId: classicRun,
              nodeId: NodeId.make(`node:${classicRun}`),
              occurredAt: at(20),
              type: "turn-item.updated",
              payload: makeTurnItem(classicId, classicRun, 2, {
                id: TurnItemId.make("ti:reg498:classic:cmd"),
                status: "completed",
                type: "command_execution",
                input: "echo classic-ok",
                output: "CLASSIC_REPLAY_VISIBLE",
                exitCode: 0,
              }),
            },
            {
              id: EventId.make("ev:reg498:chat:cmd"),
              threadId: chatId,
              runId: chatRun,
              nodeId: NodeId.make(`node:${chatRun}`),
              occurredAt: at(21),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, chatRun, 2, {
                id: TurnItemId.make("ti:reg498:chat:cmd"),
                status: "completed",
                type: "command_execution",
                input: "echo secret",
                output: "CHAT_REPLAY_HIDDEN_SECRET",
                exitCode: 0,
              }),
            },
            {
              id: EventId.make("ev:reg498:chat:reply"),
              threadId: chatId,
              runId: chatRun,
              nodeId: NodeId.make(`node:${chatRun}`),
              occurredAt: at(22),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, chatRun, 3, {
                id: TurnItemId.make("turn-item:chat-reply:reg498:1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:reg498:1"),
                text: "CHAT_REPLAY_PUBLISHED",
                streaming: false,
              }),
            },
          ],
        });

        let getThreadShellCalls = 0;
        const baseStub = threadManagementStubFromOrchestrator(orchestrator);
        const countingStub = {
          ...baseStub,
          getThreadShell: (id: ThreadId) => {
            getThreadShellCalls += 1;
            return baseStub.getThreadShell(id);
          },
        } as unknown as ThreadManagementService.ThreadManagementService["Service"];

        const classicStream = yield* subscribeOrchestrationV2Thread({
          threadId: classicId,
          afterSequence: classicAfterSeq,
          requestCompletionMarker: true,
        }).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, countingStub),
        );
        const classicItems = yield* classicStream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
          Effect.map((chunk) => Array.from(chunk)),
        );
        assert.equal(getThreadShellCalls, 0, "Classic reconnect must make 0 getThreadShell calls");
        assert.include(JSON.stringify(classicItems), "ti:reg498:classic:cmd");
        assert.include(JSON.stringify(classicItems), "echo classic-ok");

        const chatStream = yield* subscribeOrchestrationV2Thread({
          threadId: chatId,
          afterSequence: chatAfterSeq,
          requestCompletionMarker: true,
        }).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, countingStub),
        );
        const chatItems = yield* chatStream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
          Effect.map((chunk) => Array.from(chunk)),
        );
        assert.equal(getThreadShellCalls, 0, "Chat reconnect must also avoid getThreadShell");
        const chatJson = JSON.stringify(chatItems);
        assert.notInclude(chatJson, "CHAT_REPLAY_HIDDEN_SECRET");
        assert.include(chatJson, "CHAT_REPLAY_PUBLISHED");
      }).pipe(Effect.scoped, Effect.provide(makeLayer("reg498-ws-replay"))),
  );

  it.effect(
    "Regression #499: getTranscriptByteFloor sums visible Chat user_message and chat-reply payloads while ignoring hidden and rolled-back rows",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:reg499");
        const chatId = ThreadId.make("thread:reg499-chat");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);

        const run1 = RunId.make("run:reg499:1");
        yield* seedRun({
          threadId: chatId,
          runId: run1,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg499:u1"),
          text: "U".repeat(1_500),
          turnItemOrdinalBase: 1,
        });
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg499:reply"),
              threadId: chatId,
              runId: run1,
              nodeId: NodeId.make(`node:${run1}`),
              occurredAt: at(12),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, run1, 2, {
                id: TurnItemId.make("turn-item:chat-reply:reg499:1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:reg499:1"),
                text: "A".repeat(2_000),
                streaming: false,
              }),
            },
          ],
        });

        const floor = yield* projections.getTranscriptByteFloor(chatId, 1_024);
        assert.isAtLeast(floor, 3_500);
        // Fast path still returns 0 when visible payloads are below the limit.
        const underLimit = yield* projections.getTranscriptByteFloor(chatId, 100_000);
        assert.equal(underLimit, 0);
      }).pipe(Effect.provide(makeLayer("reg499-chat-floor"))),
  );

  it.effect(
    "Regression #501: buildBoundedThreadProjection enforces windowPolicy byte budget on Chat snapshots with large plans and returns a valid continuation cursor",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:reg501");
        const chatId = ThreadId.make("thread:reg501-chat");
        yield* createProject(projectId);
        yield* createThread(chatId, projectId, true);

        const planBody = "P".repeat(2_000);
        for (let i = 1; i <= 5; i += 1) {
          const runId = RunId.make(`run:reg501:${i}`);
          yield* seedRun({
            threadId: chatId,
            runId,
            ordinal: i,
            userMessageId: MessageId.make(`msg:reg501:u:${i}`),
            text: `Prompt ${i} ${"M".repeat(900)}`,
            turnItemOrdinalBase: i * 10,
          });
          yield* sink.write({
            events: [
              {
                id: EventId.make(`ev:reg501:reply:${i}`),
                threadId: chatId,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                occurredAt: at(i * 10 + 1),
                type: "turn-item.updated",
                payload: makeTurnItem(chatId, runId, i * 10 + 1, {
                  id: TurnItemId.make(`turn-item:chat-reply:reg501:${i}`),
                  status: "completed",
                  type: "assistant_message",
                  messageId: MessageId.make(`chat-reply:reg501:${i}`),
                  text: `Reply ${i} ${"R".repeat(900)}`,
                  streaming: false,
                }),
              },
              {
                id: EventId.make(`ev:reg501:plan:${i}`),
                threadId: chatId,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                occurredAt: at(i * 10 + 2),
                type: "plan.updated",
                payload: {
                  id: PlanId.make(`plan:reg501:${i}`),
                  threadId: chatId,
                  runId,
                  nodeId: NodeId.make(`node:${runId}`),
                  kind: "proposed_plan",
                  status: "completed",
                  markdown: planBody,
                },
              },
            ],
          });
        }

        const windowSnap = yield* projections.getThreadSnapshotWindow(chatId, { rowLimit: 50 });
        assert.equal(windowSnap.projection.visibleTurnItems.length, 10);
        const bounded = buildBoundedThreadProjection({
          projection: windowSnap.projection,
          snapshotSequence: windowSnap.snapshotSequence,
          window: ChatHistory.chatWindow(windowSnap),
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxEncodedBytes: 8_000 },
        });
        assert.isBelow(
          bounded.projection.visibleTurnItems.length,
          windowSnap.projection.visibleTurnItems.length,
          "tight maxEncodedBytes policy must trim older Chat timeline rows",
        );
        assert.isTrue(bounded.hasMoreHistory);
        assert.isNotNull(bounded.historyCursor);

        const olderPage = yield* projections.getThreadHistoryPage(chatId, bounded.historyCursor!);
        const combinedIds = [
          ...olderPage.items.map((row) => row.sourceItemId),
          ...bounded.projection.visibleTurnItems.map((row) => row.sourceItemId),
        ];
        assert.deepEqual(
          combinedIds,
          windowSnap.projection.visibleTurnItems.map((row) => row.sourceItemId),
        );
      }).pipe(Effect.provide(makeLayer("reg501-chat-budget"))),
  );

  it.effect(
    "Regression #509: Classic getTimelinePage attachmentId filter matches only user_message, while Chat still matches published chat-reply attachments",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:reg509");
        const classicId = ThreadId.make("thread:reg509-classic");
        const chatId = ThreadId.make("thread:reg509-chat");
        yield* createProject(projectId);
        yield* createThread(classicId, projectId, false);
        yield* createThread(chatId, projectId, true);

        const classicRun = RunId.make("run:reg509:classic");
        const chatRun = RunId.make("run:reg509:chat");
        yield* seedRun({
          threadId: classicId,
          runId: classicRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg509:classic:u1"),
          turnItemOrdinalBase: 1,
        });
        yield* seedRun({
          threadId: chatId,
          runId: chatRun,
          ordinal: 1,
          userMessageId: MessageId.make("msg:reg509:chat:u1"),
          turnItemOrdinalBase: 1,
        });

        const classicAttId = "att-reg509-classic-assistant";
        const chatAttId = "att-reg509-chat-reply";
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg509:classic:asst"),
              threadId: classicId,
              runId: classicRun,
              nodeId: NodeId.make(`node:${classicRun}`),
              occurredAt: at(20),
              type: "turn-item.updated",
              payload: makeTurnItem(classicId, classicRun, 2, {
                id: TurnItemId.make("ti:reg509:classic:asst"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("msg:reg509:classic:asst"),
                text: "Classic reply with attachment",
                streaming: false,
                attachments: [
                  {
                    type: "image",
                    id: classicAttId,
                    name: "classic.png",
                    mimeType: "image/png",
                    sizeBytes: 12,
                  },
                ],
              }),
            },
            {
              id: EventId.make("ev:reg509:chat:reply"),
              threadId: chatId,
              runId: chatRun,
              nodeId: NodeId.make(`node:${chatRun}`),
              occurredAt: at(21),
              type: "turn-item.updated",
              payload: makeTurnItem(chatId, chatRun, 2, {
                id: TurnItemId.make("turn-item:chat-reply:reg509:1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:reg509:1"),
                text: "Published Chat reply with attachment",
                streaming: false,
                attachments: [
                  {
                    type: "image",
                    id: chatAttId,
                    name: "chat.png",
                    mimeType: "image/png",
                    sizeBytes: 12,
                  },
                ],
              }),
            },
          ],
        });

        const classicPage = yield* projections.getTimelinePage(classicId, {
          attachmentId: classicAttId,
          limit: 1,
        });
        assert.equal(classicPage.items.length, 0);

        const chatPage = yield* projections.getTimelinePage(chatId, {
          attachmentId: chatAttId,
          limit: 1,
        });
        assert.equal(chatPage.items.length, 1);
        assert.equal(
          chatPage.items[0]?.sourceItemId,
          TurnItemId.make("turn-item:chat-reply:reg509:1"),
        );

        // 1.3: Unified Chat attachment lookup also matches chat-reply:* under view="activity" and explicit itemId.
        const chatActivityAtt = yield* projections.getTimelinePage(chatId, {
          view: "activity",
          attachmentId: chatAttId,
          limit: 10,
        });
        assert.equal(chatActivityAtt.items.length, 1);
        assert.equal(
          chatActivityAtt.items[0]?.sourceItemId,
          TurnItemId.make("turn-item:chat-reply:reg509:1"),
        );
        const chatItemAtt = yield* projections.getTimelinePage(chatId, {
          itemId: TurnItemId.make("turn-item:chat-reply:reg509:1"),
          attachmentId: chatAttId,
          limit: 1,
        });
        assert.equal(chatItemAtt.items.length, 1);

        // Deleted Chat thread fails with NotFound regardless of view/itemId; deleted Classic preserves upstream behavior.
        const chatThread = yield* projections.getThread(chatId);
        const classicThread = yield* projections.getThread(classicId);
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:reg509:del-chat"),
              threadId: chatId,
              occurredAt: at(99),
              type: "thread.deleted",
              payload: { ...chatThread, deletedAt: at(99), updatedAt: at(99) },
            },
            {
              id: EventId.make("ev:reg509:del-classic"),
              threadId: classicId,
              occurredAt: at(99),
              type: "thread.deleted",
              payload: { ...classicThread, deletedAt: at(99), updatedAt: at(99) },
            },
          ],
        });
        for (const opts of [
          { view: "messages" as const, limit: 10 },
          { view: "activity" as const, limit: 10 },
          { itemId: TurnItemId.make("turn-item:chat-reply:reg509:1"), limit: 1 },
        ]) {
          const exit = yield* Effect.exit(projections.getTimelinePage(chatId, opts));
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            assert.isTrue(isProjectionStoreThreadNotFoundError(Cause.squash(exit.cause)));
          }
        }
        const deletedClassicPage = yield* projections.getTimelinePage(classicId, {
          view: "messages",
          limit: 10,
        });
        assert.isAtLeast(deletedClassicPage.totalItems, 1);
      }).pipe(Effect.provide(makeLayer("reg509-timeline-att"))),
  );

  it.effect(
    "#575 / I2: ChatStream.forThreadReplay fails closed on SQL error and latches pre-creation streams on thread.created",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:stream-575");
        yield* createProject(projectId);

        // 1) SQL error during forThreadReplay must fail closed (never default to Classic).
        const failingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const rawText = Array.isArray(argArray[0])
              ? (argArray[0] as ReadonlyArray<string>).join("?")
              : "";
            if (rawText.includes("orchestration_v2_projection_threads")) {
              return Effect.fail(
                new SqlError.SqlError({
                  reason: new SqlError.UnknownError({
                    cause: "simulated sql outage",
                    operation: "execute",
                    message: "simulated sql outage",
                  }),
                }),
              );
            }
            return Reflect.apply(target, thisArg, argArray);
          },
        });
        const sqlErrExit = yield* Effect.exit(
          ChatStream.forThreadReplay({}, ThreadId.make("thread:sql-outage")).pipe(
            Effect.provideService(SqlClient.SqlClient, failingSql),
          ),
        );
        assert.isTrue(Exit.isFailure(sqlErrExit));

        // 2) Pre-creation subscription (afterSequence: 0 before thread.created) latches on thread.created.
        const preChatId = ThreadId.make("thread:precreate-chat");
        const scope = {};
        const pendingChatMode = yield* ChatStream.forThreadReplay(scope, preChatId);
        assert.deepEqual(pendingChatMode.streamOptions, {});

        const preRun = RunId.make("run:precreate:1");
        const preEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          // Arriving before thread.created -> must be dropped while pending.
          {
            id: EventId.make("ev:pre:before-create"),
            threadId: preChatId,
            runId: preRun,
            nodeId: NodeId.make(`node:${preRun}`),
            occurredAt: at(1),
            type: "turn-item.updated",
            payload: makeTurnItem(preChatId, preRun, 1, {
              id: TurnItemId.make("ti:pre:leaked-before-create"),
              status: "completed",
              type: "command_execution",
              input: "echo leak",
              output: "LEAK_BEFORE_CREATE",
              exitCode: 0,
            }),
          },
          // thread.created latches Chat mode and caches it in scope.
          {
            id: EventId.make("ev:pre:create"),
            threadId: preChatId,
            occurredAt: at(2),
            type: "thread.created",
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: preChatId,
              projectId,
              title: "Pre-created Chat",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              tags: [CHAT_THREAD_TAG],
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: preChatId,
              },
              forkedFrom: null,
              createdAt: at(2),
              updatedAt: at(2),
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
          // Hidden event after latch -> dropped.
          {
            id: EventId.make("ev:pre:after-hidden"),
            threadId: preChatId,
            runId: preRun,
            nodeId: NodeId.make(`node:${preRun}`),
            occurredAt: at(3),
            type: "turn-item.updated",
            payload: makeTurnItem(preChatId, preRun, 2, {
              id: TurnItemId.make("ti:pre:hidden-cmd"),
              status: "completed",
              type: "command_execution",
              input: "echo secret",
              output: "LEAK_AFTER_CREATE",
              exitCode: 0,
            }),
          },
          // Visible htmlRender card after latch -> redacted.
          {
            id: EventId.make("ev:pre:after-html"),
            threadId: preChatId,
            runId: preRun,
            nodeId: NodeId.make(`node:${preRun}`),
            occurredAt: at(4),
            type: "turn-item.updated",
            payload: makeTurnItem(preChatId, preRun, 3, {
              id: TurnItemId.make("ti:pre:html"),
              status: "completed",
              type: "dynamic_tool",
              toolName: "html_render",
              input: { secret: "PRE_INPUT_SECRET" },
              output: {
                htmlRender: { attachmentId: "att:pre:html", title: "Chart", height: 200 },
                extra: "PRE_OUTPUT_SECRET",
              },
            }),
          },
        ];

        const preStreamItems = yield* Stream.fromIterable(
          preEvents.map((event, i) => ({ kind: "event" as const, sequence: i + 1, event })),
        ).pipe(
          pendingChatMode.redactStream,
          Stream.runCollect,
          Effect.map((c) => Array.from(c)),
        );
        const preJson = JSON.stringify(preStreamItems);
        assert.notInclude(preJson, "LEAK_BEFORE_CREATE");
        assert.notInclude(preJson, "LEAK_AFTER_CREATE");
        assert.notInclude(preJson, "PRE_INPUT_SECRET");
        assert.notInclude(preJson, "PRE_OUTPUT_SECRET");
        assert.include(preJson, "thread.created");
        assert.include(preJson, "att:pre:html");

        // Scope cache must now serve static CHAT_STREAM_MODE without hitting SQL.
        const cachedMode = yield* ChatStream.forThreadReplay(scope, preChatId).pipe(
          Effect.provideService(SqlClient.SqlClient, failingSql),
        );
        assert.isDefined(cachedMode.streamOptions.predicate);

        // 3) Live subscribeOrchestrationV2Thread with afterSequence: 0 before thread creation latches end-to-end.
        const liveChatId = ThreadId.make("thread:precreate-live-e2e");
        const stub = threadManagementStubFromOrchestrator(orchestrator);
        const liveStream = yield* subscribeOrchestrationV2Thread({
          threadId: liveChatId,
          afterSequence: 0,
        }).pipe(Effect.provideService(ThreadManagementService.ThreadManagementService, stub));

        const collectedFiber = yield* liveStream.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.map((c) => Array.from(c)),
          Effect.forkChild,
        );
        yield* createThread(liveChatId, projectId, true, "Live Precreated Chat");
        const liveRun = RunId.make("run:precreate-live:1");
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:livepre:hidden"),
              threadId: liveChatId,
              runId: liveRun,
              nodeId: NodeId.make(`node:${liveRun}`),
              occurredAt: at(10),
              type: "turn-item.updated",
              payload: makeTurnItem(liveChatId, liveRun, 1, {
                id: TurnItemId.make("ti:livepre:hidden"),
                status: "completed",
                type: "reasoning",
                text: "LIVE_PRECREATE_HIDDEN_SECRET",
                streaming: false,
              }),
            },
            {
              id: EventId.make("ev:livepre:reply"),
              threadId: liveChatId,
              runId: liveRun,
              nodeId: NodeId.make(`node:${liveRun}`),
              occurredAt: at(11),
              type: "turn-item.updated",
              payload: makeTurnItem(liveChatId, liveRun, 2, {
                id: TurnItemId.make("turn-item:chat-reply:livepre:1"),
                status: "completed",
                type: "assistant_message",
                messageId: MessageId.make("chat-reply:livepre:1"),
                text: "LIVE_PRECREATE_PUBLISHED",
                streaming: false,
              }),
            },
          ],
        });
        const liveCollected = yield* Fiber.join(collectedFiber);
        const liveJson = JSON.stringify(liveCollected);
        assert.notInclude(liveJson, "LIVE_PRECREATE_HIDDEN_SECRET");
        assert.include(liveJson, "thread.created");
        assert.include(liveJson, "LIVE_PRECREATE_PUBLISHED");
      }).pipe(Effect.scoped, Effect.provide(makeLayer("stream-575"))),
  );
});
