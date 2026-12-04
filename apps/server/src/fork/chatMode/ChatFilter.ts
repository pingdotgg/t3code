import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_THREAD_TAG,
  SILENT_TRIGGER_MESSAGE_ID_PREFIX,
  WHILE_IDLE_COMPACTION_ID_PREFIX,
  idleCompactionOf,
  isChatReplyMessageId,
  isChatReplyTurnItemId,
  isChatThread,
  isSilentTriggerMessageId,
  type ChatAttachment,
  type OrchestrationV2Actor,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2CreationSource,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import type * as SqlClient from "effect/sql/SqlClient";

interface ChatUserRecordFields {
  readonly id: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly idleCompaction?: OrchestrationV2IdleCompaction | undefined;
  readonly senderThreadId?: ThreadId | undefined;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly delegatedCompletion?: unknown;
  readonly notification?: unknown;
}

function isHiddenInternalUserRecord(record: ChatUserRecordFields): boolean {
  if (isSilentTriggerMessageId(record.id)) return true;
  if (record.idleCompaction != null) return true;
  if (
    idleCompactionOf({
      id: record.id,
      role: "user",
      text: record.text,
      attachments: record.attachments ?? [],
      createdBy: record.createdBy ?? "user",
      creationSource: record.creationSource ?? "web",
    }) !== undefined
  ) {
    return true;
  }
  if (record.senderThreadId != null) return true;
  if (record.delegatedCompletion != null) return true;
  if (record.notification != null) return true;
  if (record.createdBy === "system") return true;
  if (record.createdBy === "agent" && record.scheduledTaskId == null) return true;
  return false;
}

export function isChatVisibleMessage(message: OrchestrationV2ConversationMessage): boolean {
  if (message.role === "user") {
    return !isHiddenInternalUserRecord(message);
  }
  if (message.role === "assistant") {
    return isChatReplyMessageId(message.id);
  }
  return false;
}

export function isChatVisibleTurnItem(
  item: OrchestrationV2TurnItem,
  options?: { readonly forLive?: boolean },
): boolean {
  const forLive = options?.forLive === true;
  switch (item.type) {
    case "user_message":
      return !isHiddenInternalUserRecord({
        id: item.messageId,
        text: item.text,
        attachments: item.attachments,
        createdBy: item.createdBy,
        creationSource: item.creationSource,
        idleCompaction: item.idleCompaction,
        senderThreadId: item.senderThreadId,
        scheduledTaskId: item.scheduledTaskId,
      });
    case "assistant_message":
      return isChatReplyTurnItemId(item.id) && isChatReplyMessageId(item.messageId);
    case "dynamic_tool":
      return (
        item.status === "completed" &&
        (htmlRenderFromToolItem(item) !== undefined || mcpAppFromToolItem(item) !== undefined)
      );
    case "approval_request":
      return forLive || item.status === "pending";
    case "user_input_request":
      return forLive || item.status === "pending" || item.status === "completed";
    case "secret_request":
    case "link_request":
      return forLive || item.status === "waiting";
    case "compaction":
    case "fork":
    case "handoff":
    case "error":
    case "run_interrupt_request":
      return true;
    default:
      return false;
  }
}

export function redactChatTurnItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "dynamic_tool") return item;
  const htmlRender = htmlRenderFromToolItem(item);
  const mcpApp = mcpAppFromToolItem(item);
  const { viewedImagePath: _viewedImagePath, output: _rawOutput, ...rest } = item;
  const output =
    htmlRender === undefined && mcpApp === undefined
      ? undefined
      : {
          ...(htmlRender === undefined ? {} : { htmlRender }),
          ...(mcpApp === undefined ? {} : { [MCP_APP_OUTPUT_KEY]: mcpApp }),
        };
  return {
    ...rest,
    input: {},
    ...(output === undefined ? {} : { output }),
    outputOmitted: true,
  };
}

/**
 * Filter ONLY messages, turnItems, and visibleTurnItems on a `t3:chat` projection,
 * preserving shared object identity between `turnItems` and `visibleTurnItems` and keeping
 * all run, checkpoint, plan, provider, runtime-request, and handoff metadata intact.
 */
export function filterChatThreadProjection(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  if (!isChatThread(projection.thread)) return projection;
  const redactedBySource = new Map<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  const redactOnce = (item: OrchestrationV2TurnItem): OrchestrationV2TurnItem => {
    const cached = redactedBySource.get(item);
    if (cached !== undefined) return cached;
    const redacted = redactChatTurnItem(item);
    redactedBySource.set(item, redacted);
    return redacted;
  };
  const turnItems = projection.turnItems
    .filter((item) => isChatVisibleTurnItem(item, { forLive: false }))
    .map(redactOnce);
  const visibleTurnItems = projection.visibleTurnItems
    .filter((row) => isChatVisibleTurnItem(row.item, { forLive: false }))
    .map((row, position) => {
      const item = redactOnce(row.item);
      return row.position === position && item === row.item ? row : { ...row, position, item };
    });
  return {
    ...projection,
    messages: projection.messages.filter(isChatVisibleMessage),
    turnItems,
    visibleTurnItems,
  };
}

export function isChatVisibleDomainEvent(event: OrchestrationV2DomainEvent): boolean {
  if (event.type === "turn-item.updated") {
    return isChatVisibleTurnItem(event.payload, { forLive: true });
  }
  if (event.type === "message.updated") {
    return isChatVisibleMessage(event.payload);
  }
  return true;
}

export function isChatVisibleStoredEvent(stored: OrchestrationV2StoredEvent): boolean {
  return isChatVisibleDomainEvent(stored.event);
}

export function redactChatDomainEvent(
  event: OrchestrationV2DomainEvent,
): OrchestrationV2DomainEvent {
  if (event.type !== "turn-item.updated") return event;
  const payload = redactChatTurnItem(event.payload);
  return payload === event.payload ? event : { ...event, payload };
}

export function redactChatThreadStreamItem<Item extends OrchestrationV2ThreadStreamItem>(
  item: Item,
): Item {
  if (item.kind !== "event") return item;
  const event = redactChatDomainEvent(item.event);
  return event === item.event ? item : ({ ...item, event } as Item);
}

/**
 * SQLite condition for FTS5 triggers, rebuilds, and search scans: excludes unpublished raw
 * assistant messages and hidden internal user messages on `t3:chat` threads.
 */
export const chatIndexedMessageGuardSql = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(`
  ${row}.message_id NOT LIKE '${SILENT_TRIGGER_MESSAGE_ID_PREFIX}%'
  AND NOT (
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_threads AS chat_threads
      WHERE chat_threads.thread_id = ${row}.thread_id
        AND json_valid(chat_threads.payload_json)
        AND json_type(chat_threads.payload_json, '$.tags') = 'array'
        AND EXISTS (
          SELECT 1 FROM json_each(chat_threads.payload_json, '$.tags') AS chat_tag
          WHERE chat_tag.value = '${CHAT_THREAD_TAG}'
        )
    )
    AND (
      (${row}.role = 'assistant' AND ${row}.message_id NOT LIKE '${CHAT_REPLY_MESSAGE_ID_PREFIX}%')
      OR (
        ${row}.role = 'user'
        AND (
          json_extract(${row}.payload_json, '$.idleCompaction') IS NOT NULL
          OR json_extract(${row}.payload_json, '$.senderThreadId') IS NOT NULL
          OR ${row}.message_id LIKE '${WHILE_IDLE_COMPACTION_ID_PREFIX}%'
        )
      )
    )
  )
`);
