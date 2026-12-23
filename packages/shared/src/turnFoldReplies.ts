import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { markdownLinkLabelTextLength } from "./markdownLinks.ts";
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
  | { readonly kind: "non-work" }
  | {
      readonly kind: "work";
      readonly toolName?: string | undefined;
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
// A 400-character placeholder clears the long-answer bar and every sign-off length
// comparison (260 * 1.5 = 390). Linked replies need more source text to measure the label.
export const TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS = 400;
export const TURN_FOLD_LINK_TEXT_MAX_CHARS = 2_000;

function replyLength(text: string): number {
  return text.length > TURN_FOLD_LINK_TEXT_MAX_CHARS
    ? text.length
    : markdownLinkLabelTextLength(text);
}

function isPlainReply(text: string): boolean {
  return !text.includes("\n\n") && !RICH_STRUCTURE_RE.test(text) && !text.match(LIST_ITEM_RE);
}

function isShortInterimNarration(text: string, length = replyLength(text)): boolean {
  return length < 320 && looksLikeInterimNarration(text) && isPlainReply(text);
}

/** A short sign-off with no headings, code, tables, or real list. */
function isThinReply(text: string, length: number): boolean {
  return (
    length <= 260 && !RICH_STRUCTURE_RE.test(text) && (text.match(LIST_ITEM_RE)?.length ?? 0) < 2
  );
}

export const NON_WORK_TURN_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "reasoning",
  "checkpoint",
  "notification",
  "system_notice",
  "todo_list",
]);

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
  fallbackType?: OrchestrationV2TurnItem["type"],
): TurnFoldReplyEntry {
  const type = item?.type ?? fallbackType;
  if (type !== undefined && NON_WORK_TURN_ITEM_TYPES.has(type)) return { kind: "non-work" };
  if (type !== undefined && INTERACTIVE_REQUEST_TYPES.has(type)) {
    return { kind: "interactive-pause" };
  }
  return {
    kind: "work",
    toolName: item?.type === "dynamic_tool" ? (item.toolName ?? undefined) : undefined,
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
    if (entry.kind === "non-work" || isAsyncAssistantReply(entry)) continue;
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

/** The reply reached by walking back from `index` past non-work items and whatever `skip` accepts. */
function replyBefore(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  index: number,
  skip: (entry: TurnFoldReplyEntry) => boolean,
): AssistantReply | null {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const entry = entries[cursor]!;
    if (entry.kind === "non-work" || skip(entry)) continue;
    return entry.kind === "assistant" ? entry : null;
  }
  return null;
}

/** A reply long enough to be an answer rather than narration between tool calls. */
export function isSubstantiveReply(reply: { readonly text: string }): boolean {
  const text = reply.text.trim();
  return text.length >= 120 && !isShortInterimNarration(text);
}

function answerBeforeSignOff(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  onUnread: TurnFoldUnreadHandler | undefined,
): string | null {
  const terminalIndex = findTerminalTurnFoldAssistantIndex(entries);
  if (terminalIndex <= 0) return null;
  const terminal = entries[terminalIndex];
  if (terminal?.kind !== "assistant") return null;
  const terminalText = terminal.text.trim();
  const terminalLength = replyLength(terminalText);
  if (!isThinReply(terminalText, terminalLength)) return null;

  let housekeepingTools = 0;
  let workItems = 0;
  let linkedAnswer: string | null = null;
  for (let index = terminalIndex - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "wake" || entry.kind === "non-work" || isAsyncAssistantReply(entry))
      continue;
    if (toolMatches(entry, HOUSEKEEPING_TOOL_RE, onUnread)) {
      housekeepingTools += 1;
      if (housekeepingTools > MAX_HOUSEKEEPING_TOOLS) break;
      continue;
    }
    if (entry.kind === "work") {
      workItems += 1;
      if (workItems > MAX_WORK_AFTER_LONG_ANSWER) break;
      continue;
    }
    if (entry.kind !== "assistant") break;
    const text = entry.text.trim();
    if (text.length < MIN_ANSWER_LENGTH) continue;

    const length = replyLength(text);
    // A progress note can reach the answer threshold without ending the search.
    if (entry.phase === undefined && isShortInterimNarration(text, length)) continue;

    const eligible =
      entry.phase === undefined &&
      (workItems === 0 || length >= TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS) &&
      length >= terminalLength * 1.5;
    // A long link can make an acknowledgment look like an answer. Prefer the report
    // before it, but keep a lone linked answer that would otherwise disappear.
    if (length >= MIN_ANSWER_LENGTH || !isPlainReply(text)) {
      return eligible ? entry.id : linkedAnswer;
    }
    if (eligible) linkedAnswer ??= entry.id;
  }
  return linkedAnswer;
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

  const answer = answerBeforeSignOff(entries, onUnread);
  if (answer !== null) retained.add(answer);
  return retained;
}
