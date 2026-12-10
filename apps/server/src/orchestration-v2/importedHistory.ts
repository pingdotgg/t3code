import {
  EventId,
  MessageId,
  type ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** One message of a conversation that happened before its thread ran here. */
export interface ImportedHistoryMessage {
  readonly role: "user" | "assistant" | "reasoning";
  readonly text: string;
  readonly createdAt: string;
}

/**
 * The run-less events for one imported message. A thread marked `v1_import` hands these to its
 * first run as context. `prefix` names the importer, so two importers' ids never collide.
 */
export function importedMessageEvents(input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: ImportedHistoryMessage;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const ordinal = input.index + 1;
  const suffix = String(input.index).padStart(6, "0");
  const messageId = MessageId.make(`${input.threadId}:${suffix}`);
  const turnItemId = TurnItemId.make(`${input.prefix}:turn-item:${input.threadId}:${suffix}`);
  const at = DateTime.makeUnsafe(input.message.createdAt);
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(turnItemId),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: at,
    payload,
  });
  if (input.message.role === "reasoning") {
    return [
      turnItemEvent({ ...common, type: "reasoning", text: input.message.text, streaming: false }),
    ];
  }
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          attachments: [],
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          streaming: false,
        };
  return [
    {
      id: EventId.make(`${input.prefix}:message:${input.threadId}:${suffix}`),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt: at,
      payload: message,
    },
    turnItemEvent(turnItem),
  ];
}

/**
 * Kinds that read the same on another machine. The rest name records that stay where they were
 * made (plans, checkpoints, subagent tasks, requests, handoffs).
 */
const PORTABLE_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "reasoning",
  "notification",
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "error",
  "system_notice",
  "compaction",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;
const portableItemTypes: ReadonlySet<string> = new Set(PORTABLE_ITEM_TYPES);

export type PortableTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: (typeof PORTABLE_ITEM_TYPES)[number] }
>;

export const isPortableTurnItem = (item: OrchestrationV2TurnItem): item is PortableTurnItem =>
  portableItemTypes.has(item.type);

/**
 * The run-less events for a moved thread's own items, numbered from `firstIndex`. Each keeps its
 * kind and content under an id of this thread; a message item brings its message.
 */
export function importedItemEvents(input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly firstIndex: number;
  readonly items: ReadonlyArray<PortableTurnItem>;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const suffixOf = (index: number) => String(input.firstIndex + index).padStart(6, "0");
  const idOf = (index: number) =>
    TurnItemId.make(`${input.prefix}:turn-item:${input.threadId}:${suffixOf(index)}`);
  const ids = new Map(input.items.map((item, index) => [item.id, idOf(index)]));
  return input.items.flatMap((item, index) => {
    const suffix = suffixOf(index);
    const turnItemId = idOf(index);
    const at = item.startedAt ?? item.updatedAt;
    const common = {
      id: turnItemId,
      threadId: input.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: item.parentItemId === null ? null : (ids.get(item.parentItemId) ?? null),
      ordinal: input.firstIndex + index + 1,
    };
    const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
      id: EventId.make(turnItemId),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: item.updatedAt,
      payload,
    });
    if (item.type !== "user_message" && item.type !== "assistant_message") {
      return [turnItemEvent({ ...item, ...common })];
    }
    const messageId = MessageId.make(`${input.threadId}:${suffix}`);
    const message: OrchestrationV2ConversationMessage =
      item.type === "user_message"
        ? {
            createdBy: item.createdBy,
            creationSource: item.creationSource,
            ...(item.senderThreadId === undefined ? {} : { senderThreadId: item.senderThreadId }),
            ...(item.linkedSender === undefined ? {} : { linkedSender: item.linkedSender }),
            ...(item.context === undefined ? {} : { context: item.context }),
            id: messageId,
            threadId: input.threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: item.text,
            attachments: [],
            streaming: false,
            createdAt: at,
            updatedAt: item.updatedAt,
          }
        : {
            createdBy: "agent",
            creationSource: "server",
            id: messageId,
            threadId: input.threadId,
            runId: null,
            nodeId: null,
            role: "assistant",
            text: item.text,
            attachments: [],
            streaming: false,
            createdAt: at,
            updatedAt: item.updatedAt,
          };
    return [
      {
        id: EventId.make(`${input.prefix}:message:${input.threadId}:${suffix}`),
        type: "message.updated",
        threadId: input.threadId,
        occurredAt: item.updatedAt,
        payload: message,
      },
      turnItemEvent({ ...item, ...common, messageId }),
    ];
  });
}
