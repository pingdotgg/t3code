import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { looksLikeInterimNarration } from "./orchestrationV2Timeline.ts";

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

type AssistantMessageDelivery = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["delivery"];

/** One settled turn in order, reduced to what decides which replies a fold keeps visible. */
export type TurnFoldReplyEntry =
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      readonly phase?: AssistantMessagePhase;
      readonly delivery?: AssistantMessageDelivery;
    }
  | { readonly kind: "steer" }
  /** A settled subagent wake run folded into this turn starts here. */
  | { readonly kind: "wake" }
  | { readonly kind: "question-answer" }
  | { readonly kind: "interactive-pause" }
  | { readonly kind: "reasoning" }
  | {
      readonly kind: "work";
      readonly toolName?: string | undefined;
      /** Passive system/runtime notifications (e.g. Stop-hook notices) do not count as real tool work. */
      readonly isNotification?: true;
      /**
       * The caller has not read this row's tool name, or whether it is workspace preparation
       * (which drops the entry). The rules report it through `onUnread` when either could
       * change their result, and the caller reads it and asks again.
       */
      readonly unread?: true;
    };

/** Reports an unread work entry the result depends on. */
export type TurnFoldUnreadHandler = (entry: TurnFoldReplyEntry) => void;

type AssistantReply = Extract<TurnFoldReplyEntry, { readonly kind: "assistant" }>;

const RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/gm;

const QUESTION_TOOL_RE = /(?:^|[\s._:/-])(?:askuserquestion|ask_question)$/i;
const INTERACTIVE_PAUSE_TOOL_RE =
  /(?:^|[\s._:/-])(?:askuserquestion|ask_question|request_secret)$/i;
// Tools an agent calls to wait or tidy up after it has already answered.
const HOUSEKEEPING_TOOL_RE =
  /(?:^|[._:/-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize)$/i;
const MAX_HOUSEKEEPING_TOOLS = 4;
// A long answer stays visible across one real tool call before the sign-off, e.g. a notes edit.
const MAX_WORK_AFTER_LONG_ANSWER = 1;
const MIN_ANSWER_LENGTH = 180;
// Trimmed replies longer than this fail isThinReply (<=260) and isShortInterimNarration (<320)
// and exceed the max 1.5x thin-reply ratio (260 * 1.5 = 390). Server paging bounds longer
// replies to exactly this length, so it doubles as the long-answer bar both sides agree on.
export const TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS = 400;

function isShortInterimNarration(text: string): boolean {
  return (
    text.length < 320 &&
    !text.includes("\n\n") &&
    !RICH_STRUCTURE_RE.test(text) &&
    !text.match(LIST_ITEM_RE) &&
    looksLikeInterimNarration(text)
  );
}

/** A short sign-off with no headings, code, tables, or real list. */
function isThinReply(text: string): boolean {
  return (
    text.length <= 260 &&
    !RICH_STRUCTURE_RE.test(text) &&
    (text.match(LIST_ITEM_RE)?.length ?? 0) < 2
  );
}

const INTERACTIVE_REQUEST_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_input_request",
  "approval_request",
  "secret_request",
  "link_request",
  "feedback_request",
  "handoff_request",
]);

/** How a non-reply turn item counts between two replies. Anything unlisted is work. */
export function turnItemFoldReplyEntry(
  item:
    | (Pick<OrchestrationV2TurnItem, "type"> & { readonly toolName?: string | null | undefined })
    | undefined,
): TurnFoldReplyEntry {
  if (item?.type === "reasoning") return { kind: "reasoning" };
  if (item !== undefined && INTERACTIVE_REQUEST_TYPES.has(item.type)) {
    return { kind: "interactive-pause" };
  }
  return {
    kind: "work",
    toolName: item?.type === "dynamic_tool" ? (item.toolName ?? undefined) : undefined,
    ...(item?.type === "notification" ? { isNotification: true as const } : {}),
  };
}

function isAsyncAssistantReply(
  entry: TurnFoldReplyEntry,
): entry is AssistantReply & { readonly delivery: "async" } {
  return entry.kind === "assistant" && entry.delivery === "async";
}

/** Index of the turn's terminal assistant reply, excluding mid-turn async notifications. */
export function findTerminalTurnFoldAssistantIndex(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
): number {
  return entries.findLastIndex((entry) => entry.kind === "assistant" && entry.delivery !== "async");
}

/**
 * Replies that immediately answered a mid-turn steer and were followed by another reply,
 * matching zen-mode steer-answer retention across server and clients.
 */
export function selectTurnFoldSteerAnswerIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  options?: {
    readonly includeConfirmingReply?: boolean;
    readonly onUnread?: TurnFoldUnreadHandler | undefined;
  },
): ReadonlySet<string> {
  const ids = new Set<string>();
  let awaitingReply = false;
  let candidate: string | null = null;
  for (const entry of entries) {
    if (entry.kind === "reasoning" || isAsyncAssistantReply(entry)) continue;
    const reply = entry.kind === "assistant" ? entry : null;
    if (candidate !== null && entry.kind === "work" && entry.unread === true) {
      options?.onUnread?.(entry);
    }
    if (candidate !== null && reply !== null) {
      ids.add(candidate);
      if (options?.includeConfirmingReply === true) ids.add(reply.id);
    }
    candidate = null;
    if (entry.kind === "steer") {
      awaitingReply = true;
    } else if (reply !== null && awaitingReply) {
      candidate = reply.id;
      awaitingReply = false;
    }
  }
  return ids;
}

function toolMatches(
  entry: TurnFoldReplyEntry,
  pattern: RegExp,
  onUnread: TurnFoldUnreadHandler | undefined,
): boolean {
  if (entry.kind !== "work") return false;
  if (entry.unread === true) {
    onUnread?.(entry);
    return false;
  }
  return entry.toolName !== undefined && pattern.test(entry.toolName);
}

/** The reply reached by walking back from `index` past reasoning and whatever `skip` accepts. */
function replyBefore(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  index: number,
  skip: (entry: TurnFoldReplyEntry) => boolean,
): AssistantReply | null {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const entry = entries[cursor]!;
    if (entry.kind === "reasoning" || skip(entry)) continue;
    return entry.kind === "assistant" ? entry : null;
  }
  return null;
}

/** A reply long enough to be an answer rather than narration between tool calls. */
function isSubstantiveReply(reply: AssistantReply): boolean {
  const text = reply.text.trim();
  return text.length >= 120 && !isShortInterimNarration(text);
}

/**
 * Replies a collapsed turn keeps visible besides its last one: mid-turn async
 * notifications, the reply before an answered question, the reply a steer
 * responded to, the answer a subagent wake followed, and the answer a short
 * sign-off followed.
 */
export function selectRetainedTurnFoldAssistantIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  onUnread?: TurnFoldUnreadHandler,
): ReadonlySet<string> {
  const retained = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (isAsyncAssistantReply(entry)) {
      retained.add(entry.id);
      continue;
    }
    if (entry.kind === "question-answer") {
      const reply = replyBefore(
        entries,
        index,
        (skipped) =>
          isAsyncAssistantReply(skipped) || toolMatches(skipped, QUESTION_TOOL_RE, onUnread),
      );
      if (reply !== null && reply.phase !== "commentary") retained.add(reply.id);
    }
    if (entry.kind === "steer") {
      let crossedPause = false;
      const reply = replyBefore(entries, index, (skipped) => {
        if (isAsyncAssistantReply(skipped)) return true;
        const pause =
          skipped.kind === "interactive-pause" ||
          skipped.kind === "question-answer" ||
          toolMatches(skipped, INTERACTIVE_PAUSE_TOOL_RE, onUnread);
        crossedPause ||= pause;
        return pause;
      });
      if (reply === null || reply.phase === "commentary") continue;
      if (crossedPause || isSubstantiveReply(reply)) retained.add(reply.id);
    }
    if (entry.kind === "wake") {
      const reply = replyBefore(entries, index, isAsyncAssistantReply);
      if (reply !== null && reply.phase !== "commentary" && isSubstantiveReply(reply)) {
        retained.add(reply.id);
      }
    }
  }

  const terminalIndex = findTerminalTurnFoldAssistantIndex(entries);
  const terminal = entries[terminalIndex];
  if (terminal?.kind !== "assistant") return retained;
  const terminalText = terminal.text.trim();
  if (!isThinReply(terminalText)) return retained;
  let housekeepingTools = 0;
  let workItems = 0;
  const reply = replyBefore(entries, terminalIndex, (skipped) => {
    if (skipped.kind === "wake") return true;
    if (skipped.kind === "assistant") {
      return isAsyncAssistantReply(skipped) || skipped.text.trim().length < MIN_ANSWER_LENGTH;
    }
    if (toolMatches(skipped, HOUSEKEEPING_TOOL_RE, onUnread)) {
      housekeepingTools += 1;
      return housekeepingTools <= MAX_HOUSEKEEPING_TOOLS;
    }
    if (skipped.kind !== "work") return false;
    workItems += 1;
    return workItems <= MAX_WORK_AFTER_LONG_ANSWER;
  });
  if (reply === null || reply.phase !== undefined) return retained;
  const text = reply.text.trim();
  if (workItems > 0 && text.length < TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS) return retained;
  if (text.length >= terminalText.length * 1.5 && !isShortInterimNarration(text)) {
    retained.add(reply.id);
  }
  return retained;
}

const SUPERSEDED_REPLY_MIN_LENGTH_RATIO = 0.55;
const SUPERSEDED_REPLY_MIN_CONTAINMENT_CHARS = 40;
const SUPERSEDED_REPLY_MIN_TOKENS = 8;
const SUPERSEDED_REPLY_MAX_TOKENS = 2500;
const SUPERSEDED_REPLY_STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "are",
  "but",
  "not",
  "you",
  "your",
  "all",
  "can",
  "had",
  "her",
  "was",
  "one",
  "our",
  "out",
  "has",
  "have",
  "been",
  "from",
  "that",
  "this",
  "these",
  "those",
  "with",
  "they",
  "their",
  "there",
  "were",
  "will",
  "would",
  "into",
  "then",
  "than",
]);

function normalizeReplyWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function tokenizeReplyWords(text: string): ReadonlyArray<string> {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (matches === null) return [];
  return matches.length > SUPERSEDED_REPLY_MAX_TOKENS
    ? matches.slice(0, SUPERSEDED_REPLY_MAX_TOKENS)
    : matches;
}

function wordBigrams(tokens: ReadonlyArray<string>): ReadonlySet<string> {
  const bigrams = new Set<string>();
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    bigrams.add(`${tokens[index]}\0${tokens[index + 1]}`);
  }
  return bigrams;
}

function contentWords(tokens: ReadonlyArray<string>): ReadonlySet<string> {
  const words = new Set<string>();
  for (const token of tokens) {
    if (token.length >= 3 && !SUPERSEDED_REPLY_STOPWORDS.has(token)) {
      words.add(token);
    }
  }
  return words;
}

function numericTokens(tokens: ReadonlyArray<string>): ReadonlySet<string> {
  const numeric = new Set<string>();
  for (const token of tokens) {
    if (/\d/.test(token)) numeric.add(token);
  }
  return numeric;
}

function setIntersectionSize(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  let count = 0;
  for (const value of smaller) {
    if (larger.has(value)) count += 1;
  }
  return count;
}

/**
 * Whether `laterText` restates or duplicates `earlierText` (for example when a Stop hook
 * forces an agent to re-emit its answer with an extra attestation line or minor edits).
 * Short sign-offs never supersede a substantive answer.
 */
export function isSupersededAssistantReply(earlierText: string, laterText: string): boolean {
  const earlier = normalizeReplyWhitespace(earlierText);
  const later = normalizeReplyWhitespace(laterText);
  if (earlier.length === 0 || later.length === 0) return false;
  if (earlier === later) return true;
  if (earlier.length >= SUPERSEDED_REPLY_MIN_CONTAINMENT_CHARS && later.includes(earlier)) {
    return true;
  }
  if (later.length < earlier.length * SUPERSEDED_REPLY_MIN_LENGTH_RATIO) return false;

  const earlierTokens = tokenizeReplyWords(earlier);
  const laterTokens = tokenizeReplyWords(later);
  if (
    earlierTokens.length < SUPERSEDED_REPLY_MIN_TOKENS ||
    laterTokens.length < SUPERSEDED_REPLY_MIN_TOKENS
  ) {
    return false;
  }

  const earlierBigrams = wordBigrams(earlierTokens);
  const laterBigrams = wordBigrams(laterTokens);
  if (earlierBigrams.size === 0 || laterBigrams.size === 0) return false;
  // Numbers and alphanumeric IDs distinguish templated reports (e.g. "6 of 14" vs "14 of 14"
  // or two repos with different counts) that otherwise share boilerplate wording.
  const earlierNumeric = numericTokens(earlierTokens);
  if (earlierNumeric.size > 0) {
    const laterNumeric = numericTokens(laterTokens);
    if (setIntersectionSize(earlierNumeric, laterNumeric) / earlierNumeric.size < 0.7) {
      return false;
    }
  }
  const bigramShared = setIntersectionSize(earlierBigrams, laterBigrams);
  const bigramCoverage = bigramShared / earlierBigrams.size;
  const bigramJaccard = bigramShared / (earlierBigrams.size + laterBigrams.size - bigramShared);
  if (bigramCoverage >= 0.55 && bigramJaccard >= 0.3) return true;

  if (bigramCoverage < 0.4) return false;
  const earlierWords = contentWords(earlierTokens);
  const laterWords = contentWords(laterTokens);
  if (earlierWords.size === 0 || laterWords.size === 0) return false;
  const wordShared = setIntersectionSize(earlierWords, laterWords);
  const wordCoverage = wordShared / earlierWords.size;
  const wordJaccard = wordShared / (earlierWords.size + laterWords.size - wordShared);
  return wordCoverage >= 0.55 && wordJaccard >= 0.45;
}

/**
 * Earlier assistant replies within a settled turn that were immediately restated by a later
 * reply in the same uninterrupted segment (separated only by reasoning, passive notices, or
 * housekeeping tools — never across steers, interactive pauses, wakes, or real tool work).
 */
export function selectSupersededTurnFoldAssistantIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  onUnread?: TurnFoldUnreadHandler,
): ReadonlySet<string> {
  const superseded = new Set<string>();
  let segment: AssistantReply[] = [];
  let housekeepingTools = 0;

  const flush = () => {
    if (segment.length >= 2) {
      for (let index = 0; index < segment.length - 1; index += 1) {
        const earlier = segment[index]!;
        for (let laterIndex = index + 1; laterIndex < segment.length; laterIndex += 1) {
          if (isSupersededAssistantReply(earlier.text, segment[laterIndex]!.text)) {
            superseded.add(earlier.id);
            break;
          }
        }
      }
    }
    segment = [];
    housekeepingTools = 0;
  };

  for (const entry of entries) {
    if (entry.kind === "reasoning" || isAsyncAssistantReply(entry)) continue;
    if (entry.kind === "assistant") {
      segment.push(entry);
      continue;
    }
    if (entry.kind === "work") {
      if (entry.isNotification === true) continue;
      if (toolMatches(entry, HOUSEKEEPING_TOOL_RE, onUnread)) {
        housekeepingTools += 1;
        if (housekeepingTools <= MAX_HOUSEKEEPING_TOOLS) continue;
      }
    }
    flush();
  }
  flush();
  return superseded;
}
