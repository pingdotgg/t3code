import {
  isChatReplyTurnItemId,
  isChatThread,
  isSilentTriggerMessageId,
  type ChatAttachment,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";

import {
  isChatVisibleMessage,
  isChatVisibleStoredEvent,
  isChatVisibleTurnItem,
  redactChatThreadStreamItem,
  redactChatTurnItem,
} from "./ChatFilter.ts";

export { chatWindow } from "./ChatHistory.ts";

type ThreadTagSource = Pick<OrchestrationV2AppThread, "tags">;

const isSilentTriggerUserItem = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "user_message" && isSilentTriggerMessageId(item.messageId);

const isSilentTriggerUserMessage = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" && isSilentTriggerMessageId(message.id);

const isClassicGuestVisibleStoredEvent = (stored: OrchestrationV2StoredEvent): boolean => {
  const { event } = stored;
  if (event.type === "message.updated") return !isSilentTriggerUserMessage(event.payload);
  if (event.type === "turn-item.updated") return !isSilentTriggerUserItem(event.payload);
  return true;
};

export function liveStreamOptions(thread: ThreadTagSource): {
  readonly predicate: (stored: OrchestrationV2StoredEvent) => boolean;
} {
  return {
    predicate: isChatThread(thread) ? isChatVisibleStoredEvent : isClassicGuestVisibleStoredEvent,
  };
}

export function filterOpeningSnapshot<
  Snapshot extends { readonly projection: OrchestrationV2ThreadProjection },
>(snapshot: Snapshot): Snapshot {
  const { projection } = snapshot;
  if (isChatThread(projection.thread)) return snapshot;
  const messages = projection.messages.filter((message) => !isSilentTriggerUserMessage(message));
  const turnItems = projection.turnItems.filter((item) => !isSilentTriggerUserItem(item));
  const visibleTurnItems = projection.visibleTurnItems
    .filter((row) => !isSilentTriggerUserItem(row.item))
    .map((row, position) => (row.position === position ? row : { ...row, position }));
  if (
    messages.length === projection.messages.length &&
    turnItems.length === projection.turnItems.length &&
    visibleTurnItems.length === projection.visibleTurnItems.length
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    projection: {
      ...projection,
      messages,
      turnItems,
      visibleTurnItems,
    },
  };
}

export function filterHistoryItems<Row extends { readonly item: OrchestrationV2TurnItem }>(
  items: ReadonlyArray<Row>,
): ReadonlyArray<Row> {
  return items.filter((row) => !isSilentTriggerUserItem(row.item));
}

export function redactLiveStream(
  thread: ThreadTagSource,
): <Item extends OrchestrationV2ThreadStreamItem, E, R>(
  stream: Stream.Stream<Item, E, R>,
) => Stream.Stream<Item, E, R> {
  return isChatThread(thread) ? Stream.map(redactChatThreadStreamItem) : (stream) => stream;
}

export function canRender(
  thread: ThreadTagSource,
  item: OrchestrationV2TurnItem,
): item is Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> {
  return item.type === "dynamic_tool" && (!isChatThread(thread) || item.status === "completed");
}

export function projectItem(
  thread: ThreadTagSource,
  item: OrchestrationV2TurnItem,
  helpers: {
    readonly withoutFileText: (item: OrchestrationV2TurnItem) => OrchestrationV2TurnItem;
    readonly projectTurnItemForDetail: (item: OrchestrationV2TurnItem) => OrchestrationV2TurnItem;
  },
): OrchestrationV2TurnItem | null {
  if (isSilentTriggerUserItem(item)) return null;
  if (isChatThread(thread)) {
    if (!isChatVisibleTurnItem(item, { forLive: false })) return null;
    const cleaned = helpers.withoutFileText(item);
    return cleaned.type === "dynamic_tool"
      ? redactChatTurnItem(cleaned)
      : helpers.projectTurnItemForDetail(cleaned);
  }
  return helpers.projectTurnItemForDetail(helpers.withoutFileText(item));
}

export function canStreamCommandOutput(
  thread: ThreadTagSource,
  item: OrchestrationV2TurnItem,
): item is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> {
  return !isChatThread(thread) && item.type === "command_execution";
}

export function visibleMessages(
  thread: ThreadTagSource,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): ReadonlyArray<OrchestrationV2ConversationMessage> {
  if (isChatThread(thread)) return messages.filter(isChatVisibleMessage);
  return messages.filter((message) => !isSilentTriggerUserMessage(message));
}

export function attachmentsFromTimelineItem(
  thread: ThreadTagSource,
  item: OrchestrationV2TurnItem,
): ReadonlyArray<ChatAttachment> {
  if (isSilentTriggerUserItem(item)) return [];
  const chatThread = isChatThread(thread);
  if (item.type === "user_message") {
    return !chatThread || isChatVisibleTurnItem(item, { forLive: false }) ? item.attachments : [];
  }
  if (
    chatThread &&
    item.type === "assistant_message" &&
    isChatReplyTurnItemId(item.id) &&
    isChatVisibleTurnItem(item, { forLive: false })
  ) {
    return item.attachments ?? [];
  }
  return [];
}
