import {
  CHAT_THREAD_TAG,
  isCompactionCommandMessage,
  type MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type RunId,
} from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";

interface ChatFilterableFeedEntry {
  readonly type: string;
  readonly message?: Parameters<typeof isCompactionCommandMessage>[0];
  readonly activities?: ReadonlyArray<{
    readonly projectedItem: Pick<OrchestrationV2ProjectedTurnItem, "visibility" | "item">;
  }>;
}

export interface ChatFeedPolicy {
  readonly active: boolean;
  readonly showUserIntentBadge: boolean;
  readonly showUserPromptLinkAction: boolean;
  readonly showSystemAttribution: boolean;
  readonly showCompactionDividers: boolean;
  readonly showRunInterruptRows: boolean;
  readonly showAssistantFork: boolean;
  readonly showActiveTurnDispatchChrome: boolean;
}

const CLASSIC_FEED_POLICY: ChatFeedPolicy = {
  active: false,
  showUserIntentBadge: true,
  showUserPromptLinkAction: true,
  showSystemAttribution: true,
  showCompactionDividers: true,
  showRunInterruptRows: true,
  showAssistantFork: true,
  showActiveTurnDispatchChrome: true,
};

const CHAT_FEED_POLICY: ChatFeedPolicy = {
  active: true,
  showUserIntentBadge: false,
  showUserPromptLinkAction: false,
  showSystemAttribution: false,
  showCompactionDividers: false,
  showRunInterruptRows: false,
  showAssistantFork: false,
  showActiveTurnDispatchChrome: false,
};

export function resolveChatFeedPolicy(chatPresentation: boolean | undefined): ChatFeedPolicy {
  return chatPresentation === true ? CHAT_FEED_POLICY : CLASSIC_FEED_POLICY;
}

export interface ChatFeedDisplayInput {
  readonly toolCallVisibility: ToolCallVisibility;
  readonly revealedMessageId: MessageId | null;
  readonly chatPresentation?: boolean;
  readonly retryableWorkspacePreparationRunIds?: ReadonlySet<RunId> | undefined;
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
  retryableWorkspacePreparationRunIds?: ReadonlySet<RunId>,
): ChatFeedDisplayInput {
  return {
    toolCallVisibility: toolCallVisibility ?? "showAll",
    revealedMessageId,
    chatPresentation: chatPresentation === true,
    ...(retryableWorkspacePreparationRunIds === undefined
      ? {}
      : { retryableWorkspacePreparationRunIds }),
  };
}

function isSuppressedChatActivityItem(
  projectedItem: Pick<OrchestrationV2ProjectedTurnItem, "visibility" | "item">,
  policy: ChatFeedPolicy,
  retryableWorkspacePreparationRunIds?: ReadonlySet<RunId>,
): boolean {
  const { item, visibility } = projectedItem;
  if (!policy.showCompactionDividers && item.type === "compaction") return true;
  if (!policy.showRunInterruptRows) {
    if (item.type === "run_interrupt_request") return true;
    if (item.type === "run_interrupt_result") {
      return !(
        visibility === "local" &&
        item.runId !== null &&
        retryableWorkspacePreparationRunIds?.has(item.runId) === true
      );
    }
  }
  return false;
}

export function filterChatFeedEntry<TEntry extends ChatFilterableFeedEntry>(
  entry: TEntry,
  policy: ChatFeedPolicy,
  retryableWorkspacePreparationRunIds?: ReadonlySet<RunId>,
): TEntry | null {
  if (policy.showCompactionDividers && policy.showRunInterruptRows) return entry;
  if (entry.type === "message" && entry.message !== undefined) {
    if (!policy.showCompactionDividers && isCompactionCommandMessage(entry.message)) {
      return null;
    }
    return entry;
  }
  if (entry.type === "activity-group" && entry.activities !== undefined) {
    const activities = entry.activities.filter(
      (activity) =>
        !isSuppressedChatActivityItem(
          activity.projectedItem,
          policy,
          retryableWorkspacePreparationRunIds,
        ),
    );
    if (activities.length === 0) return null;
    if (activities.length === entry.activities.length) return entry;
    return { ...entry, activities };
  }
  return entry;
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
  const policy = resolveChatFeedPolicy(chatPresentation);
  return {
    showMetaForTurn: policy.active || !assistantTurnStillInProgress,
    canForkForTurn: policy.showAssistantFork && !assistantTurnStillInProgress,
  };
}

export function chatThreadInitialTags(chat: boolean | undefined): {
  readonly tags?: ReadonlyArray<string>;
} {
  return chat === true ? { tags: [CHAT_THREAD_TAG] } : {};
}
