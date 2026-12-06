import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

/** One settled turn in order, reduced to what decides which replies a fold keeps visible. */
export type TurnFoldReplyEntry =
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      readonly phase?: AssistantMessagePhase;
    }
  | { readonly kind: "steer" }
  | { readonly kind: "question-answer" }
  | { readonly kind: "interactive-pause" }
  | { readonly kind: "reasoning" }
  | { readonly kind: "work"; readonly toolName?: string | undefined };

type AssistantReply = Extract<TurnFoldReplyEntry, { readonly kind: "assistant" }>;

const RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/gm;

// Antigravity names tools by their display title, e.g. "Run manage_task".
const QUESTION_TOOL_RE = /(?:^|[\s._:/-])(?:askuserquestion|ask_question)$/i;
const INTERACTIVE_PAUSE_TOOL_RE = /(?:^|[\s._:/-])(?:askuserquestion|ask_question|request_secret)$/i;
// Tools an agent calls to wait or tidy up after it has already answered.
const HOUSEKEEPING_TOOL_RE =
  /(?:^|[\s._:/-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize)$/i;
const MAX_HOUSEKEEPING_TOOLS = 4;
const MIN_ANSWER_LENGTH = 180;
const MAX_CLEANUP_NOTE_LENGTH = 900;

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
  item: OrchestrationV2TurnItem | undefined,
): TurnFoldReplyEntry {
  if (item?.type === "reasoning") return { kind: "reasoning" };
  if (item !== undefined && INTERACTIVE_REQUEST_TYPES.has(item.type)) {
    return { kind: "interactive-pause" };
  }
  return {
    kind: "work",
    toolName: item?.type === "dynamic_tool" ? (item.toolName ?? undefined) : undefined,
  };
}

function toolMatches(entry: TurnFoldReplyEntry, pattern: RegExp): boolean {
  return entry.kind === "work" && entry.toolName !== undefined && pattern.test(entry.toolName);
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

/**
 * Replies a collapsed turn keeps visible besides its last one: the reply before
 * an answered question, the reply a steer responded to, and the answer a short
 * sign-off followed.
 */
export function selectRetainedTurnFoldAssistantIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
): ReadonlySet<string> {
  const retained = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "question-answer") {
      const reply = replyBefore(entries, index, (skipped) =>
        toolMatches(skipped, QUESTION_TOOL_RE),
      );
      if (reply !== null && reply.phase !== "commentary") retained.add(reply.id);
    }
    if (entry.kind === "steer") {
      let crossedPause = false;
      const reply = replyBefore(entries, index, (skipped) => {
        const pause =
          skipped.kind === "interactive-pause" ||
          skipped.kind === "question-answer" ||
          toolMatches(skipped, INTERACTIVE_PAUSE_TOOL_RE);
        crossedPause ||= pause;
        return pause;
      });
      if (reply === null || reply.phase === "commentary") continue;
      const text = reply.text.trim();
      if (crossedPause || (text.length >= 120 && !isShortInterimNarration(text))) {
        retained.add(reply.id);
      }
    }
  }

  const terminalIndex = entries.findLastIndex((entry) => entry.kind === "assistant");
  const terminal = entries[terminalIndex];
  if (terminal?.kind !== "assistant") return retained;
  const terminalText = terminal.text.trim();
  const thin = isThinReply(terminalText);
  const tooRichForNote =
    terminalText.length > MAX_CLEANUP_NOTE_LENGTH || RICH_STRUCTURE_RE.test(terminalText);
  if (!thin && tooRichForNote) return retained;
  let housekeepingTools = 0;
  const reply = replyBefore(entries, terminalIndex, (skipped) => {
    if (skipped.kind === "assistant") return skipped.text.trim().length < MIN_ANSWER_LENGTH;
    if (!toolMatches(skipped, HOUSEKEEPING_TOOL_RE)) return false;
    housekeepingTools += 1;
    return housekeepingTools <= MAX_HOUSEKEEPING_TOOLS;
  });
  if (reply === null || reply.phase !== undefined) return retained;
  // A longer plain note only counts as a sign-off when it follows cleanup, like a task kill.
  if (!thin && housekeepingTools === 0) return retained;
  const text = reply.text.trim();
  if (text.length >= terminalText.length * 1.5 && !isShortInterimNarration(text)) {
    retained.add(reply.id);
  }
  return retained;
}
