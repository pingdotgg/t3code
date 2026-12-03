import {
  isChatReplyTurnItemId,
  isChatThread,
  type ChatAttachment,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2StoredEvent,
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

export function liveStreamOptions(thread: ThreadTagSource): {
  readonly predicate?: (stored: OrchestrationV2StoredEvent) => boolean;
} {
  return isChatThread(thread) ? { predicate: isChatVisibleStoredEvent } : {};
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
  return isChatThread(thread) ? messages.filter(isChatVisibleMessage) : messages;
}

export function attachmentsFromTimelineItem(
  thread: ThreadTagSource,
  item: OrchestrationV2TurnItem,
): ReadonlyArray<ChatAttachment> {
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
