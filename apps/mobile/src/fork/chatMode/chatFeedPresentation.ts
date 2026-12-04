import {
  CHAT_THREAD_TAG,
  isCompactionCommandMessage,
  type MessageId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import { msg } from "gt-react-native";

import type { ComposerSendPresentation } from "../../features/threads/composerSendPresentation";
import { m, type MessageResolver } from "../../i18n/messages";

interface ChatFilterableFeedEntry {
  readonly type: string;
  readonly message?: Parameters<typeof isCompactionCommandMessage>[0];
  readonly activities?: ReadonlyArray<{
    readonly projectedItem: Pick<OrchestrationV2ProjectedTurnItem, "item">;
  }>;
}

export const EMPTY_CHAT_MESSAGE_IDS: ReadonlySet<string> = new Set();

export interface ChatFeedDisplayInput {
  readonly toolCallVisibility: ToolCallVisibility;
  readonly revealedMessageId: MessageId | null;
  readonly chatPresentation?: boolean;
}

export function resolveChatFeedDisplay(display: ChatFeedDisplayInput): {
  readonly toolCallVisibility: ToolCallVisibility;
  readonly revealedMessageId: MessageId | null;
  readonly allowRunFolds: boolean;
} {
  if (display.chatPresentation === true) {
    return {
      toolCallVisibility: "showAll",
      revealedMessageId: display.revealedMessageId,
      allowRunFolds: false,
    };
  }
  return {
    toolCallVisibility: display.toolCallVisibility,
    revealedMessageId: display.revealedMessageId,
    allowRunFolds: true,
  };
}

export function chatFeedDisplay(
  toolCallVisibility: ToolCallVisibility | undefined,
  revealedMessageId: MessageId | null,
  chatPresentation: boolean | undefined,
): ChatFeedDisplayInput {
  return {
    toolCallVisibility: toolCallVisibility ?? "showAll",
    revealedMessageId,
    chatPresentation: chatPresentation === true,
  };
}

function isSuppressedChatActivityItem(
  projectedItem: Pick<OrchestrationV2ProjectedTurnItem, "item">,
): boolean {
  const { item } = projectedItem;
  return item.type === "compaction" || item.type === "run_interrupt_result";
}

export function filterChatFeedEntry<TEntry extends ChatFilterableFeedEntry>(
  entry: TEntry,
  chatPresentation: boolean | undefined,
): TEntry | null {
  if (chatPresentation !== true) return entry;
  if (entry.type === "message" && entry.message !== undefined) {
    return isCompactionCommandMessage(entry.message) ? null : entry;
  }
  if (entry.type === "activity-group" && entry.activities !== undefined) {
    const activities = entry.activities.filter(
      (activity) => !isSuppressedChatActivityItem(activity.projectedItem),
    );
    if (activities.length === 0) return null;
    if (activities.length === entry.activities.length) return entry;
    return { ...entry, activities };
  }
  return entry;
}

export function resolveChatComposerSendPresentation(
  chatPresentation: boolean | undefined,
  presentation: ComposerSendPresentation,
  editingQueuedMessage: boolean,
  resolve: MessageResolver = m,
): ComposerSendPresentation {
  if (chatPresentation !== true || editingQueuedMessage) return presentation;
  return {
    label: resolve(msg({ context: "verb, sends the message" })`Send`),
    icon: "arrow.up",
    action: presentation.action,
    alternate: null,
    offersFollowUpChoice: false,
  };
}

export function chatThreadInitialTags(chat: boolean | undefined): {
  readonly tags?: ReadonlyArray<string>;
} {
  return chat === true ? { tags: [CHAT_THREAD_TAG] } : {};
}
