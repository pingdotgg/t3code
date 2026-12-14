import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../src/orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectionReplay from "./ProjectionReplay.ts";

export const TEST_PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
export const TEST_PROVIDER_DRIVER = ProviderDriverKind.make("codex");
export const TEST_MODEL_SELECTION = {
  instanceId: TEST_PROVIDER_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;

export const noopEffectWorker = EffectWorker.OrchestrationEffectWorkerV2.of({
  awaitWork: Effect.void,
  runRecoveryOnce: Effect.succeed(false),
  runOnce: () => Effect.succeed(false),
  nextClaimableAt: () => Effect.succeedNone,
  drain: () => Effect.succeed(0),
});

export function makePersistenceLayers() {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerEventStore = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
  const layerProjectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(layerDatabase),
  );
  const layerStores = Layer.mergeAll(layerDatabase, layerEventStore, layerProjectionStore);
  const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
  const layerEffectOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const layerCommandReceiptStore = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerProjectionMaintenance = ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase));
  const layerProjectionReplay = ProjectionReplay.layer.pipe(Layer.provide(layerStores));

  const layerAll = Layer.mergeAll(
    layerStores,
    layerEventSink,
    layerEffectOutbox,
    layerCommandReceiptStore,
    IdAllocator.layer,
    layerProjectionMaintenance,
    layerProjectionReplay,
  ).pipe(Layer.provide(NodeCrypto.layerSecureRandom));

  return {
    layerDatabase,
    layerStores,
    layerEventSink,
    layerEffectOutbox,
    layerCommandReceiptStore,
    layerProjectionMaintenance,
    layerProjectionReplay,
    layerAll,
  };
}

export function makeThread(
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: `Thread ${threadId}`,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    modelSelection: TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

export function makeRun(
  threadId: ThreadId,
  runId: RunId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  const status = overrides.status ?? "completed";
  return {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    modelSelection: TEST_MODEL_SELECTION,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    queuePosition: null,
    requestedAt: now,
    startedAt: status === "starting" || status === "queued" ? null : now,
    completedAt: status === "completed" ? now : null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

export function makeProviderSession(
  id: ProviderSessionId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ProviderSession> = {},
): OrchestrationV2ProviderSession {
  return {
    id,
    driver: TEST_PROVIDER_DRIVER,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    status: "ready",
    cwd: process.cwd(),
    model: TEST_MODEL_SELECTION.model,
    capabilities: CodexProviderCapabilitiesV2,
    createdAt: now,
    updatedAt: now,
    lastError: null,
    ...overrides,
  };
}

export function makeProviderThread(
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread {
  return {
    id: providerThreadId,
    driver: TEST_PROVIDER_DRIVER,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeNode(
  threadId: ThreadId,
  nodeId: NodeId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ThreadProjection["nodes"][number]> = {},
): OrchestrationV2ThreadProjection["nodes"][number] {
  const status = overrides.status ?? "running";
  return {
    id: nodeId,
    threadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "assistant_message",
    status,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    ...overrides,
  };
}

export function makeMessage(
  threadId: ThreadId,
  messageId: MessageId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ThreadProjection["messages"][number]> = {},
): OrchestrationV2ThreadProjection["messages"][number] {
  const role = overrides.role ?? "assistant";
  return {
    id: messageId,
    threadId,
    runId: null,
    nodeId: null,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    role,
    text: `Message ${messageId}`,
    streaming: false,
    attachments: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeDynamicToolItem(
  threadId: ThreadId,
  itemId: TurnItemId,
  now: DateTime.Utc,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>> = {},
): Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> {
  const status = overrides.status ?? "completed";
  return {
    id: itemId,
    type: "dynamic_tool",
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status,
    title: null,
    toolName: "mcp__test_tool",
    input: {},
    output: { ok: true },
    startedAt: now,
    completedAt: status === "running" ? null : now,
    updatedAt: now,
    ...overrides,
  };
}

export function threadCreatedEvent(
  eventId: string,
  thread: OrchestrationV2AppThread,
  occurredAt: DateTime.Utc = thread.createdAt,
): Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> {
  return {
    id: EventId.make(eventId),
    type: "thread.created",
    threadId: thread.id,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    occurredAt,
    payload: thread,
  };
}

export function runEvent(
  eventId: string,
  type: "run.created" | "run.updated",
  run: OrchestrationV2Run,
  occurredAt: DateTime.Utc = run.requestedAt,
): Extract<OrchestrationV2DomainEvent, { readonly type: "run.created" | "run.updated" }> {
  return {
    id: EventId.make(eventId),
    type,
    threadId: run.threadId,
    runId: run.id,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt,
    payload: run,
  };
}

export function providerThreadUpdatedEvent(
  eventId: string,
  providerThread: OrchestrationV2ProviderThread,
  occurredAt: DateTime.Utc = providerThread.updatedAt,
  threadId?: ThreadId,
): Extract<OrchestrationV2DomainEvent, { readonly type: "provider-thread.updated" }> {
  const resolvedThreadId = threadId ?? providerThread.appThreadId;
  if (resolvedThreadId === null) {
    throw new Error(
      `providerThreadUpdatedEvent(${eventId}) requires threadId when appThreadId is null`,
    );
  }
  return {
    id: EventId.make(eventId),
    type: "provider-thread.updated",
    threadId: resolvedThreadId,
    driver: providerThread.driver,
    providerInstanceId: providerThread.providerInstanceId,
    occurredAt,
    payload: providerThread,
  };
}

export function nodeUpdatedEvent(
  eventId: string,
  node: OrchestrationV2ThreadProjection["nodes"][number],
  occurredAt: DateTime.Utc = node.startedAt ?? DateTime.makeUnsafe(0),
): Extract<OrchestrationV2DomainEvent, { readonly type: "node.updated" }> {
  return {
    id: EventId.make(eventId),
    type: "node.updated",
    threadId: node.threadId,
    ...(node.runId === null ? {} : { runId: node.runId }),
    nodeId: node.id,
    occurredAt,
    payload: node,
  };
}

export function messageUpdatedEvent(
  eventId: string,
  message: OrchestrationV2ThreadProjection["messages"][number],
  occurredAt: DateTime.Utc = message.updatedAt,
): Extract<OrchestrationV2DomainEvent, { readonly type: "message.updated" }> {
  return {
    id: EventId.make(eventId),
    type: "message.updated",
    threadId: message.threadId,
    ...(message.runId === null ? {} : { runId: message.runId }),
    ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
    occurredAt,
    payload: message,
  };
}

export function turnItemUpdatedEvent(
  eventId: string,
  item: OrchestrationV2TurnItem,
  occurredAt: DateTime.Utc = item.updatedAt,
): Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }> {
  return {
    id: EventId.make(eventId),
    type: "turn-item.updated",
    threadId: item.threadId,
    ...(item.runId === null ? {} : { runId: item.runId }),
    ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
    occurredAt,
    payload: item,
  };
}
