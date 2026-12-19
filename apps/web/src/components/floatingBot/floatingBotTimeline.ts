import {
  botReplyCopyItemIds,
  botReplyMetadataByAssistantItemId,
  turnItemIsWithdrawnReply,
  turnItemIsWorkspacePreparation,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type {
  OrchestrationMessageContext,
  OrchestrationV2MessageMediaSizes,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  botMessageFromToolItem,
  sentMessageFromToolItem,
  type BotSentMessageMeta,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { ChatAttachment } from "../../types";

export interface FloatingBotOptimisticMessage {
  readonly id: string;
  readonly text: string;
  /** The draft's attachments; images carry the blob preview the bubble shows until the server's copy loads. */
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
  readonly createdAt: string;
}

export type FloatingBotBubble =
  | {
      readonly kind: "user";
      readonly id: string;
      readonly messageId: string;
      readonly text: string;
      readonly attachments: ReadonlyArray<ChatAttachment>;
      /** The records the text's references name, such as an attached image or file. */
      readonly context?: OrchestrationMessageContext;
      readonly pending: boolean;
      readonly createdAt: string;
    }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly botMessage?: BotSentMessageMeta;
      readonly mediaSizes?: OrchestrationV2MessageMediaSizes;
      readonly createdAt: string;
    }
  | {
      readonly kind: "error";
      /** The first of the merged errors, so a repeat updates the bubble in place. */
      readonly id: string;
      readonly message: string;
      /** How many times in a row the error came, with no other bubble in between. */
      readonly count: number;
    };

type UserMessageItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
type AssistantMessageItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>;

/** A message a person wrote, as bot sync also tells it from a prompt an agent or a task sent. */
function isWrittenByUser(item: UserMessageItem): boolean {
  return item.createdBy === "user" && item.scheduledTaskId === undefined;
}

/** A message that joined the run in progress instead of opening an exchange of its own. */
function isSteer(item: UserMessageItem): boolean {
  return item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer";
}

/**
 * The replies the bot left as plain text, at most one per exchange: the last text after a message
 * the user wrote, when the bot ended that exchange without sending its reply. History from another
 * machine and from before `send_message` holds only such replies.
 */
function unsentReplyItemIds(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  sentReplyMeta: ReadonlyMap<string, BotSentMessageMeta>,
  unfinishedRunIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  // Loaded history can begin after the message that opened its first exchange.
  let askedByUser = true;
  let replySent = false;
  let lastText: AssistantMessageItem | null = null;
  const closeExchange = () => {
    if (askedByUser && !replySent && lastText !== null) ids.add(lastText.id);
    replySent = false;
    lastText = null;
  };
  for (const { item } of rows) {
    if (item.type === "user_message") {
      if (isSteer(item)) {
        askedByUser ||= isWrittenByUser(item);
      } else {
        closeExchange();
        askedByUser = isWrittenByUser(item);
      }
    } else if (item.type === "assistant_message") {
      if (sentReplyMeta.has(item.id)) {
        replySent = true;
      } else if (
        !item.streaming &&
        item.text.trim().length > 0 &&
        (item.runId === null || !unfinishedRunIds.has(item.runId))
      ) {
        lastText = item;
      }
    } else if (
      item.type === "dynamic_tool" &&
      item.status === "completed" &&
      botMessageFromToolItem(item)?.final === true
    ) {
      replySent = true;
    }
  }
  closeExchange();
  return ids;
}

/**
 * What the floating bot shows of a conversation: what the user wrote and what the bot sent them.
 * The bot's other text and its tool calls stay out; the feed shows a working indicator for them.
 */
export function deriveFloatingBotBubbles(input: {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly optimisticMessages: ReadonlyArray<FloatingBotOptimisticMessage>;
  /** Runs that did not complete: still going, stopped, or failed. Their text is no reply. */
  readonly unfinishedRunIds: ReadonlySet<string>;
  readonly resolve?: MessageResolver;
}): ReadonlyArray<FloatingBotBubble> {
  const m = input.resolve ?? mSource;
  const foldedAnswerRunIdByMessageId = new Map<string, OrchestrationV2TurnItem["runId"]>(
    input.visibleTurnItems.flatMap(({ item }) =>
      item.type === "user_input_request" && item.questionAnswer
        ? [[`async-answer:${item.questionAnswer.requestId}`, item.runId] as const]
        : [],
    ),
  );
  const sentReplyCopies = botReplyCopyItemIds(input.visibleTurnItems);
  const sentReplyMeta = botReplyMetadataByAssistantItemId(input.visibleTurnItems);
  const unsentReplies = unsentReplyItemIds(
    input.visibleTurnItems,
    sentReplyMeta,
    input.unfinishedRunIds,
  );
  const committedMessageIds = new Set<string>();
  const bubbles: FloatingBotBubble[] = [];

  for (const { item } of input.visibleTurnItems) {
    if (turnItemIsWorkspacePreparation(item) && !item.deferredWork) continue;
    if (turnItemIsWithdrawnReply(item) || sentReplyCopies.has(item.id)) continue;

    const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);

    if (item.type === "user_message") {
      if (item.inputIntent === "queued_turn" && item.status === "pending") continue;
      if (foldedAnswerRunIdByMessageId.get(item.messageId) === item.runId) continue;
      committedMessageIds.add(item.messageId);
      if (!isWrittenByUser(item)) continue;
      bubbles.push({
        kind: "user",
        // The message's own id, as while it was pending: the bubble stays the same one once sent.
        id: item.messageId,
        messageId: item.messageId,
        // A message of attachments alone is stored with a placeholder prompt for the model.
        text: resolveUserMessagePresentation({ ...item, role: "user" }).text,
        attachments: item.attachments ?? [],
        ...(item.context !== undefined ? { context: item.context } : {}),
        pending: false,
        createdAt,
      });
    } else if (item.type === "assistant_message") {
      const meta = sentReplyMeta.get(item.id);
      if (meta === undefined && !unsentReplies.has(item.id)) continue;
      bubbles.push({
        kind: "assistant",
        id: item.id,
        text: item.text,
        streaming: false,
        ...(meta !== undefined ? { botMessage: meta } : {}),
        ...(item.mediaSizes !== undefined ? { mediaSizes: item.mediaSizes } : {}),
        createdAt,
      });
    } else if (item.type === "proposed_plan") {
      bubbles.push({
        kind: "assistant",
        id: item.id,
        text: item.markdown,
        streaming: item.streaming,
        createdAt,
      });
    } else if (item.type === "dynamic_tool" && item.status === "completed") {
      const sentMessage = sentMessageFromToolItem(item);
      if (sentMessage === undefined) continue;
      const botSent = botMessageFromToolItem(item);
      bubbles.push({
        kind: "assistant",
        id: item.id,
        text: sentMessage,
        streaming: false,
        ...(botSent !== undefined
          ? { botMessage: { emotion: botSent.emotion?.label, final: botSent.final } }
          : {}),
        createdAt,
      });
    } else if (item.type === "error") {
      const message = item.failure.message || m(msg("Turn failed"));
      const previous = bubbles.at(-1);
      if (previous?.kind === "error" && previous.message === message) {
        bubbles[bubbles.length - 1] = { ...previous, count: previous.count + 1 };
      } else {
        bubbles.push({ kind: "error", id: item.id, message, count: 1 });
      }
    }
  }

  for (const optimistic of input.optimisticMessages) {
    if (committedMessageIds.has(optimistic.id)) continue;
    bubbles.push({
      kind: "user",
      id: optimistic.id,
      messageId: optimistic.id,
      text: optimistic.text,
      attachments: optimistic.attachments,
      ...(optimistic.context !== undefined ? { context: optimistic.context } : {}),
      pending: true,
      createdAt: optimistic.createdAt,
    });
  }

  return bubbles;
}

export const FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX = 140;

export function shouldAutoLoadEarlierFloatingBotHistory(input: {
  readonly scrollTop: number;
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly hasError: boolean;
  readonly thresholdPx?: number;
}): boolean {
  if (!input.hasMoreHistory || input.loading || input.hasError) return false;
  return input.scrollTop <= (input.thresholdPx ?? FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX);
}

/**
 * Preserves the reader's exact visual bubble position when older turns prepend at the top
 * during upward infinite scroll.
 */
export function computePreservedUpwardScrollTop(
  prevScrollHeight: number,
  prevScrollTop: number,
  nextScrollHeight: number,
): number {
  const growth = Math.max(0, nextScrollHeight - prevScrollHeight);
  return prevScrollTop + growth;
}
