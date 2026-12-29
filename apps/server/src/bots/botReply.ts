import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

export interface BotRunReply {
  readonly text: string;
  readonly source: "send_to_user" | "assistant";
}

/**
 * Extracts what a bot actually said to the user during a completed run. In tool-only owner chats
 * (`prefer: "send_to_user"`, default), `send_to_user` messages take precedence over assistant text;
 * in external channels (`prefer: "assistant"`), final assistant text takes precedence so an early
 * progress note sent via `send_to_user` never hides the final answer.
 */
export function extractBotRunReply(input: {
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  /** Set false in tool-only bot chat so internal assistant notes never leak as public replies. */
  readonly allowAssistantFallback?: boolean;
  readonly prefer?: "send_to_user" | "assistant";
}): BotRunReply | undefined {
  const sent = (input.turnItems ?? [])
    .filter(
      (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> =>
        item.type === "dynamic_tool" && item.status === "completed",
    )
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .flatMap((item) => {
      const text = sentMessageFromToolItem(item)?.trim();
      return text === undefined || text === "" ? [] : [text];
    });
  const sentReply: BotRunReply | undefined =
    sent.length > 0 ? { text: sent.join("\n\n"), source: "send_to_user" } : undefined;
  const assistant = input.messages
    .filter((message) => !message.streaming && message.text.trim() !== "")
    .toSorted((left, right) => DateTime.Order(left.createdAt, right.createdAt))
    .at(-1);
  const assistantReply: BotRunReply | undefined =
    assistant === undefined ? undefined : { text: assistant.text, source: "assistant" };

  if (input.prefer === "assistant") {
    return assistantReply ?? sentReply;
  }
  if (sentReply !== undefined) return sentReply;
  if (input.allowAssistantFallback === false) return undefined;
  return assistantReply;
}
