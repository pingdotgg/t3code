import {
  EventId,
  MessageId,
  PlanId,
  TurnItemId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2FileOperation,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

/** One message of a conversation that happened before its thread ran here. */
export interface ImportedHistoryMessage {
  readonly role: "user" | "assistant" | "reasoning";
  readonly text: string;
  readonly createdAt: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
}

export type ImportedHistoryItemStatus = "completed" | "failed" | "interrupted";

/** Rich timeline entry imported from an external agent session (run-less, completed history). */
export type ImportedHistoryItem =
  | {
      readonly kind: "message";
      readonly message: ImportedHistoryMessage;
    }
  | {
      readonly kind: "command_execution";
      readonly input: string;
      readonly description?: string | undefined;
      readonly output?: string | undefined;
      readonly exitCode?: number | undefined;
      readonly status: ImportedHistoryItemStatus;
      readonly title?: string | null | undefined;
      readonly createdAt: string;
    }
  | {
      readonly kind: "file_change";
      readonly fileName: string;
      readonly operation?: typeof OrchestrationV2FileOperation.Type | undefined;
      readonly oldStr?: string | undefined;
      readonly newStr?: string | undefined;
      readonly status: ImportedHistoryItemStatus;
      readonly title?: string | null | undefined;
      readonly createdAt: string;
    }
  | {
      readonly kind: "file_search";
      readonly pattern?: string | undefined;
      readonly status: ImportedHistoryItemStatus;
      readonly title?: string | null | undefined;
      readonly createdAt: string;
    }
  | {
      readonly kind: "web_search";
      readonly patterns?: ReadonlyArray<string> | undefined;
      readonly status: ImportedHistoryItemStatus;
      readonly title?: string | null | undefined;
      readonly createdAt: string;
    }
  | {
      readonly kind: "dynamic_tool";
      readonly toolName: string | null;
      readonly input: unknown;
      readonly output?: unknown;
      readonly status: ImportedHistoryItemStatus;
      readonly title?: string | null | undefined;
      readonly createdAt: string;
    }
  | {
      readonly kind: "compaction";
      readonly driver: ProviderDriverKind | null;
      readonly summary?: string | undefined;
      readonly beforeTokenCount?: number | undefined;
      readonly afterTokenCount?: number | undefined;
      readonly createdAt: string;
    }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly code?: string | null | undefined;
      readonly createdAt: string;
    }
  | {
      readonly kind: "proposed_plan";
      readonly planSlug: string;
      readonly markdown: string;
      readonly title?: string | null | undefined;
      readonly createdAt: string;
    };

function makeCommonTurnItem(input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly index: number;
  readonly at: DateTime.Utc;
  readonly status?: ImportedHistoryItemStatus;
  readonly title?: string | null;
}) {
  const ordinal = input.index + 1;
  const suffix = String(input.index).padStart(6, "0");
  const turnItemId = TurnItemId.make(`${input.prefix}:turn-item:${input.threadId}:${suffix}`);
  return {
    suffix,
    turnItemId,
    common: {
      id: turnItemId,
      threadId: input.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: input.status ?? ("completed" as const),
      title: input.title ?? null,
      startedAt: input.at,
      completedAt: input.at,
      updatedAt: input.at,
    },
  };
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
  readonly ordinalIndex?: number;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const at = DateTime.makeUnsafe(input.message.createdAt);
  const messageSuffix = String(input.index).padStart(6, "0");
  const messageId = MessageId.make(`${input.threadId}:${messageSuffix}`);
  const { common } = makeCommonTurnItem({
    prefix: input.prefix,
    threadId: input.threadId,
    index: input.ordinalIndex ?? input.index,
    at,
  });
  const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(common.id),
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
  const attachments = input.message.attachments ? [...input.message.attachments] : [];
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    attachments,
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
          attachments,
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          ...(attachments.length > 0 ? { attachments } : {}),
          streaming: false,
        };
  return [
    {
      id: EventId.make(`${input.prefix}:message:${input.threadId}:${messageSuffix}`),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt: at,
      payload: message,
    },
    turnItemEvent(turnItem),
  ];
}

/**
 * Emits run-less orchestration-v2 events for a rich imported timeline (messages, reasoning,
 * typed tool calls/results, compactions, errors, and plan artifacts) with contiguous ordinals.
 */
export function importedHistoryEvents(input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly items: ReadonlyArray<ImportedHistoryItem>;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const events: Array<OrchestrationV2DomainEvent> = [];
  let messageIndex = 0;

  for (const [index, item] of input.items.entries()) {
    if (item.kind === "message") {
      if (item.message.role === "user" || item.message.role === "assistant") {
        events.push(
          ...importedMessageEvents({
            prefix: input.prefix,
            threadId: input.threadId,
            index: messageIndex,
            ordinalIndex: index,
            message: item.message,
          }),
        );
        messageIndex += 1;
      } else {
        events.push(
          ...importedMessageEvents({
            prefix: input.prefix,
            threadId: input.threadId,
            index,
            ordinalIndex: index,
            message: item.message,
          }),
        );
      }
      continue;
    }

    const at = DateTime.makeUnsafe(item.createdAt);
    const { common } = makeCommonTurnItem({
      prefix: input.prefix,
      threadId: input.threadId,
      index,
      at,
      status: "status" in item ? item.status : item.kind === "error" ? "failed" : "completed",
      title: "title" in item ? (item.title ?? null) : null,
    });
    const emit = (payload: OrchestrationV2TurnItem) => {
      events.push({
        id: EventId.make(common.id),
        type: "turn-item.updated",
        threadId: input.threadId,
        occurredAt: at,
        payload,
      });
    };

    switch (item.kind) {
      case "command_execution":
        emit({
          ...common,
          type: "command_execution",
          input: item.input,
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(item.output !== undefined ? { output: item.output } : {}),
          ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
        });
        break;
      case "file_change":
        emit({
          ...common,
          type: "file_change",
          fileName: item.fileName,
          ...(item.operation !== undefined ? { operation: item.operation } : {}),
          ...(item.oldStr !== undefined ? { oldStr: item.oldStr } : {}),
          ...(item.newStr !== undefined ? { newStr: item.newStr } : {}),
        });
        break;
      case "file_search":
        emit({
          ...common,
          type: "file_search",
          ...(item.pattern !== undefined ? { pattern: item.pattern } : {}),
        });
        break;
      case "web_search":
        emit({
          ...common,
          type: "web_search",
          ...(item.patterns !== undefined ? { patterns: [...item.patterns] } : {}),
        });
        break;
      case "dynamic_tool":
        emit({
          ...common,
          type: "dynamic_tool",
          toolName: item.toolName,
          input: item.input,
          ...(item.output !== undefined ? { output: item.output } : {}),
        });
        break;
      case "compaction":
        emit({
          ...common,
          type: "compaction",
          driver: item.driver,
          ...(item.summary !== undefined ? { summary: item.summary } : {}),
          ...(item.beforeTokenCount !== undefined
            ? { beforeTokenCount: item.beforeTokenCount }
            : {}),
          ...(item.afterTokenCount !== undefined ? { afterTokenCount: item.afterTokenCount } : {}),
        });
        break;
      case "error":
        emit({
          ...common,
          type: "error",
          failure: {
            class: "provider_error",
            message: item.message,
            code: item.code ?? null,
            retryable: null,
          },
        });
        break;
      case "proposed_plan":
        emit({
          ...common,
          type: "proposed_plan",
          planId: PlanId.make(`${input.prefix}:plan:${input.threadId}:${item.planSlug}`),
          markdown: item.markdown,
          streaming: false,
        });
        break;
    }
  }
  return events;
}
