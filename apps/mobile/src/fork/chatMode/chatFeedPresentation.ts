import { CHAT_THREAD_TAG, type MessageId } from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";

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

export function chatTerminalAssistantMessageIds(
  feed: ReadonlyArray<{
    readonly type: string;
    readonly message?: { readonly role: string; readonly id: string };
  }>,
): Set<string> {
  return new Set(
    feed.flatMap((entry) =>
      entry.type === "message" && entry.message?.role === "assistant" ? [entry.message.id] : [],
    ),
  );
}

export function canShowChatAssistantMeta(
  chatPresentation: boolean | undefined,
  assistantTurnStillInProgress: boolean,
): {
  readonly showMetaForTurn: boolean;
  readonly canForkForTurn: boolean;
} {
  return {
    showMetaForTurn: chatPresentation === true || !assistantTurnStillInProgress,
    canForkForTurn: !assistantTurnStillInProgress,
  };
}

export function chatThreadInitialTags(chat: boolean | undefined): {
  readonly tags?: ReadonlyArray<string>;
} {
  return chat === true ? { tags: [CHAT_THREAD_TAG] } : {};
}
