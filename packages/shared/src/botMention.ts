import {
  type EnvironmentId,
  type OrchestrationMessageContext,
  type ThreadId,
  effectiveBotName,
} from "@t3tools/contracts";

import {
  collectComposerContextReferences,
  isInsideMarkdownCode,
  parseComposerContextHref,
  toKindScopedComposerContextId,
} from "./composerContextReferences.ts";
import {
  hasThreadLinks,
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "./threadLinks.ts";

export interface BotMentionMatchInput {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly botName: string;
  readonly botThreadId: ThreadId | null;
  readonly environmentId: EnvironmentId;
}

export interface LeadingBotMention {
  /** Message body after the leading Bot mention and any immediate separator punctuation. */
  readonly remainder: string;
}

const BOT_MENTION_RECEIPT_TURN_ITEM_PREFIX = "turn-item:bot-mention:";

/** The `system_notice` turn item that acknowledges a leading Bot mention without adding it to context. */
export function botMentionReceiptTurnItemId(messageId: string): string {
  return `${BOT_MENTION_RECEIPT_TURN_ITEM_PREFIX}${messageId}`;
}

/** The mentioned message id encoded in a receipt turn item id, or `null` for any other item. */
export function parseBotMentionReceiptMessageId(turnItemId: string): string | null {
  if (!turnItemId.startsWith(BOT_MENTION_RECEIPT_TURN_ITEM_PREFIX)) return null;
  const messageId = turnItemId.slice(BOT_MENTION_RECEIPT_TURN_ITEM_PREFIX.length);
  return messageId.length > 0 ? messageId : null;
}

const LEADING_MARKDOWN_LINK = /^@?\[[^[\]\n]{0,512}\]\(([^\s)]{1,240})\)/;
const LEADING_SEPARATOR = /^[\s,:：，]+/;

const LEADING_TEXT_TRAILING_BOUNDARY = "(?=$|[\\s,:：，;；!！?？)）\\]】。]|\\.(?=$|\\s))";
const INLINE_TEXT_TRAILING_BOUNDARY = "(?![A-Za-z0-9_/\\-]|\\.[A-Za-z0-9_])";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasTextAtMention(text: string, candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return false;
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_])@${escapeRegex(trimmed)}${INLINE_TEXT_TRAILING_BOUNDARY}`,
    "giu",
  );
  for (const match of text.matchAll(pattern)) {
    if (!isInsideMarkdownCode(text, match.index)) {
      return true;
    }
  }
  return false;
}

function matchLeadingTextAtMention(trimmedText: string, candidate: string): number | null {
  const name = candidate.trim();
  if (name.length === 0) return null;
  const pattern = new RegExp(`^@${escapeRegex(name)}${LEADING_TEXT_TRAILING_BOUNDARY}`, "iu");
  const match = trimmedText.match(pattern);
  return match ? match[0].length : null;
}

function contextIdReferencesBot(input: {
  readonly contextId: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly botThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
}): boolean {
  const expectedContextId = toKindScopedComposerContextId("thread", input.botThreadId);
  if (input.contextId === expectedContextId) {
    return true;
  }
  return (
    input.context?.records.some(
      (record) =>
        record.kind === "thread" &&
        record.contextId === input.contextId &&
        "threadId" in record &&
        record.threadId === input.botThreadId &&
        (!("environmentId" in record) || record.environmentId === input.environmentId),
    ) ?? false
  );
}

/**
 * Parses a message that explicitly starts with a Bot mention (`@<botName>`, `@bot`, a Bot
 * context chip, or a Bot thread link). Returns `null` when the Bot is only mentioned mid-message
 * or not mentioned at all.
 */
export function parseLeadingBotMention(input: BotMentionMatchInput): LeadingBotMention | null {
  const trimmed = input.text.trimStart();
  if (trimmed.length === 0) return null;

  let matchedLength: number | null = null;

  if (input.botThreadId !== null) {
    const linkMatch = trimmed.match(LEADING_MARKDOWN_LINK);
    if (linkMatch !== null) {
      const href = linkMatch[1] ?? "";
      const contextRef = parseComposerContextHref(href);
      if (
        contextRef?.kind === "thread" &&
        contextIdReferencesBot({
          contextId: contextRef.contextId,
          context: input.context,
          botThreadId: input.botThreadId,
          environmentId: input.environmentId,
        })
      ) {
        matchedLength = linkMatch[0].length;
      } else {
        const threadLink = parseThreadLinkHref(href);
        if (
          threadLink !== null &&
          threadLinkCandidates(threadLink, input.environmentId).some(
            (ref) =>
              ref.environmentId === input.environmentId && ref.threadId === input.botThreadId,
          )
        ) {
          matchedLength = linkMatch[0].length;
        }
      }
    }
  }

  if (matchedLength === null && trimmed.startsWith("@")) {
    const displayName = effectiveBotName(input.botName);
    matchedLength = matchLeadingTextAtMention(trimmed, displayName);
    if (matchedLength === null && displayName.toLowerCase() !== "bot") {
      matchedLength = matchLeadingTextAtMention(trimmed, "bot");
    }
  }

  if (matchedLength === null) return null;
  const remainder = trimmed.slice(matchedLength).replace(LEADING_SEPARATOR, "").trim();
  return { remainder };
}

/** Whether any part of the message mentions Bot (plain `@name`, `@bot`, chip, or thread link). */
export function messageMentionsBot(input: BotMentionMatchInput): boolean {
  const { text, context, botName, botThreadId, environmentId } = input;
  if (botThreadId !== null) {
    if (
      context?.records.some(
        (record) =>
          record.kind === "thread" &&
          "threadId" in record &&
          record.threadId === botThreadId &&
          (!("environmentId" in record) || record.environmentId === environmentId),
      )
    ) {
      return true;
    }

    const expectedContextId = toKindScopedComposerContextId("thread", botThreadId);
    const references = collectComposerContextReferences(text);
    if (references.some((ref) => ref.kind === "thread" && ref.contextId === expectedContextId)) {
      return true;
    }

    if (
      hasThreadLinks(text) &&
      threadLinkRefs(text, environmentId).some(
        (ref) => ref.environmentId === environmentId && ref.threadId === botThreadId,
      )
    ) {
      return true;
    }
  }

  if (!text.includes("@")) return false;
  const displayName = effectiveBotName(botName);
  if (hasTextAtMention(text, displayName)) return true;
  if (displayName.toLowerCase() !== "bot" && hasTextAtMention(text, "bot")) return true;
  return false;
}
