import {
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

const TEST_PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const TEST_MODEL_SELECTION = {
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
