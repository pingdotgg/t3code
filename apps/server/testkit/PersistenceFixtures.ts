import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";

import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";

export const TEST_PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
export const TEST_PROVIDER_DRIVER = ProviderDriverKind.make("codex");
export const TEST_MODEL_SELECTION = {
  instanceId: TEST_PROVIDER_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;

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
    capabilities: CodexProviderCapabilities,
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

// A fork's provider thread is absent, never null, so its base fields differ.
type BuiltTurnItem = Exclude<OrchestrationV2TurnItem, { readonly type: "fork" }>;
type TurnItemOf<Type> = Extract<BuiltTurnItem, { readonly type: Type }>;
type TurnItemBaseKey = Exclude<keyof OrchestrationV2TurnItem, "type">;
type TurnItemFields<Item> = Item extends BuiltTurnItem
  ? Omit<Item, TurnItemBaseKey> & Partial<Pick<Item, TurnItemBaseKey>>
  : never;

/** Every kind but `fork`. `fields` names the kind and sets what only that kind has. */
export function makeTurnItem<Type extends BuiltTurnItem["type"]>(
  threadId: ThreadId,
  itemId: TurnItemId,
  now: DateTime.Utc,
  fields: { readonly type: Type } & TurnItemFields<TurnItemOf<Type>>,
): TurnItemOf<Type>;
export function makeTurnItem(
  threadId: ThreadId,
  itemId: TurnItemId,
  now: DateTime.Utc,
  fields: TurnItemFields<BuiltTurnItem>,
): BuiltTurnItem {
  const status = fields.status ?? "completed";
  return {
    id: itemId,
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
    startedAt: now,
    completedAt: status === "running" ? null : now,
    updatedAt: now,
    ...fields,
  };
}

/** A message a person steered into `runId` that its agent has not read yet. */
export function makeUserSteer(
  threadId: ThreadId,
  runId: RunId,
  now: DateTime.Utc,
): TurnItemOf<"user_message"> {
  const messageId = MessageId.make(`message:steer:${runId}`);
  return makeTurnItem(threadId, IdAllocator.derive.userTurnItem({ messageId }), now, {
    type: "user_message",
    status: "pending",
    completedAt: null,
    runId,
    createdBy: "user",
    creationSource: "web",
    messageId,
    inputIntent: "steer",
    text: "Stop waiting.",
    attachments: [],
  });
}

export function makeDynamicToolItem(
  threadId: ThreadId,
  itemId: TurnItemId,
  now: DateTime.Utc,
  overrides: Partial<TurnItemOf<"dynamic_tool">> = {},
) {
  return makeTurnItem(threadId, itemId, now, {
    type: "dynamic_tool",
    toolName: "mcp__test_tool",
    input: {},
    output: { ok: true },
    ...overrides,
  });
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
    providerInstanceId: thread.providerInstanceId,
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
