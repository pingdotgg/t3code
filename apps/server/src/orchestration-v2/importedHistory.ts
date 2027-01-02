import { EventId, MessageId, TurnItemId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpImportedSender } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";

/** One message of a conversation that happened before its thread ran here. */
export interface ImportedHistoryMessage {
  readonly role: "user" | "assistant" | "reasoning";
  readonly text: string;
  readonly createdAt: string;
  readonly context?: OrchestrationMessageContext | undefined;
  /** Set on a prompt the user did not type. */
  readonly sender?: OrchestratorMcpImportedSender | undefined;
  /** Files here that the text embeds. They go with the thread when it is deleted. */
  readonly embedded?: ReadonlyArray<ChatAttachment> | undefined;
}

/**
 * The context a message keeps in another environment. Its files do not move with it, and guest
 * attribution names a share only the environment that opened it can vouch for.
 */
export function importableContext(
  context: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext | undefined {
  const records = context?.records
    .filter(({ kind }) => kind !== "image" && kind !== "file")
    .map((record) => {
      if (
        record.kind !== "preview-annotation" ||
        !("screenshotContextId" in record) ||
        record.screenshotContextId === undefined
      ) {
        return record;
      }
      const { screenshotContextId: _removed, ...annotation } = record;
      return annotation;
    });
  return records?.length ? { version: 1, records } : undefined;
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
  const context =
    input.message.role === "user" ? importableContext(input.message.context) : undefined;
  const sender =
    input.message.role === "user"
      ? (input.message.sender ?? { createdBy: "user" as const, creationSource: "server" as const })
      : { createdBy: "agent" as const, creationSource: "server" as const };
  const message: OrchestrationV2ConversationMessage = {
    ...sender,
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    // Not on the turn item, where clients would show them a second time below the text.
    attachments: input.message.embedded ?? [],
    ...(context ? { context } : {}),
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          ...sender,
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          attachments: [],
          ...(context ? { context } : {}),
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
