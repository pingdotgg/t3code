import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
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
      readonly hasAttachments?: boolean;
      readonly phase?: AssistantMessagePhase;
      readonly delivery?: AssistantMessageDelivery;
      readonly interrupted?: boolean;
    }
  | { readonly kind: "steer" }
  /** A settled subagent wake run folded into this turn starts here. */
  | { readonly kind: "wake" }
  /** A wake notice folded into this turn while brief background updates fold once replaced. */
  | { readonly kind: "background-wake" }
  | { readonly kind: "question-answer" }
  | { readonly kind: "interactive-pause" }
  | { readonly kind: "reasoning" }
  | {
      readonly kind: "work";
      readonly toolName?: string | undefined;
      /** A task's own row. A follow-up to a finished task adds one after the turn's answer. */
      readonly subagent?: true;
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
const IMAGE_RE = /!\[[^\]]*\]/;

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
  if (item?.type === "subagent") return { kind: "work", subagent: true };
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
export function isSubstantiveReply(reply: { readonly text: string }): boolean {
  const text = reply.text.trim();
  return text.length >= 120 && !isShortInterimNarration(text);
}

function isBriefUpdate(reply: AssistantReply): boolean {
  const text = reply.text.trim();
  return (
    reply.hasAttachments !== true &&
    text.length < TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS &&
    !IMAGE_RE.test(text)
  );
}

/**
 * Brief replies from wake runs that a later run's reply replaced. The first reply after a prompt,
 * steer or answered question never counts, even when a wake had to deliver it. Progress notes replace nothing until
 * their run ends, so the update a user steered after reading stays.
 */
export function selectSupersededTurnFoldUpdateIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
): ReadonlySet<string> {
  const superseded = new Set<string>();
  let answered = false;
  let inWakeRun = false;
  let replied = false;
  let runUpdates: string[] = [];
  let earlierUpdates: string[] = [];
  const endRun = () => {
    if (!replied) return;
    for (const id of earlierUpdates) superseded.add(id);
    earlierUpdates = runUpdates;
    runUpdates = [];
    replied = false;
  };
  for (const entry of entries) {
    if (entry.kind === "background-wake") {
      endRun();
      inWakeRun = answered;
    } else if (entry.kind === "steer" || entry.kind === "question-answer") {
      answered = inWakeRun = replied = false;
      runUpdates = [];
      earlierUpdates = [];
    } else if (
      entry.kind === "assistant" &&
      !isAsyncAssistantReply(entry) &&
      entry.phase !== "commentary"
    ) {
      answered = replied = true;
      if (inWakeRun && isBriefUpdate(entry)) runUpdates.push(entry.id);
    }
  }
  endRun();
  return superseded;
}

const FENCED_CODE_RE = /^\s*(?:>\s*)*(?:```|~~~)/m;

/**
 * Brief final answers that a later subagent wake's reply replaced. Codex marks every run's last
 * message `final_answer`, even one that only reports waiting.
 */
export function selectSupersededWakeAnswerIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
): ReadonlySet<string> {
  const superseded = new Set<string>();
  let lastReply: AssistantReply | null = null;
  let awaitingReplacement: string | null = null;
  let answersUser = false;
  for (const entry of entries) {
    if (entry.kind === "steer" || entry.kind === "question-answer") {
      lastReply = null;
      awaitingReplacement = null;
      answersUser = true;
    } else if (entry.kind === "wake") {
      if (
        lastReply?.phase === "final_answer" &&
        isBriefUpdate(lastReply) &&
        isThinReply(lastReply.text.trim()) &&
        !FENCED_CODE_RE.test(lastReply.text) &&
        !isSubstantiveReply(lastReply)
      ) {
        awaitingReplacement = lastReply.id;
      }
      lastReply = null;
    } else if (
      entry.kind === "assistant" &&
      !isAsyncAssistantReply(entry) &&
      entry.phase !== "commentary"
    ) {
      lastReply = answersUser || entry.interrupted ? null : entry;
      if (entry.phase === "partial_answer" || entry.interrupted) continue;
      if (awaitingReplacement !== null) superseded.add(awaitingReplacement);
      awaitingReplacement = null;
      if (entry.phase === "final_answer") answersUser = false;
    }
  }
  return superseded;
}

/**
 * Replies a collapsed turn keeps visible besides its last one: mid-turn async
 * notifications, the reply before an answered question, the reply a steer
 * responded to, the answer a wake followed, and the answer a short sign-off
 * followed. `superseded` holds the background updates that may fold.
 */
export function selectRetainedTurnFoldAssistantIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  onUnread?: TurnFoldUnreadHandler,
  superseded?: ReadonlySet<string>,
): ReadonlySet<string> {
  const retained = new Set<string>();
  let runReplyIndex = -1;
  let runNoteId: string | null = null;
  let userReplied = false;
  for (const [index, entry] of entries.entries()) {
    if (isAsyncAssistantReply(entry)) {
      retained.add(entry.id);
      continue;
    }
    if (entry.kind === "assistant") {
      // A run can end on a progress note. A short one never takes the answer's place.
      if (entry.phase !== "commentary") {
        runReplyIndex = index;
        userReplied = false;
      }
      runNoteId = entry.phase === "commentary" && !isBriefUpdate(entry) ? entry.id : null;
    }
    if (entry.kind === "steer" || entry.kind === "question-answer") userReplied = true;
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
      const reply = replyBefore(
        entries,
        index,
        (skipped) =>
          isAsyncAssistantReply(skipped) || (skipped.kind === "work" && skipped.subagent === true),
      );
      if (reply !== null && reply.phase !== "commentary" && isSubstantiveReply(reply)) {
        retained.add(reply.id);
      }
    }
    if (entry.kind === "background-wake") {
      const reply = entries[runReplyIndex];
      const answer = answerBeforeSignOff(entries, runReplyIndex, onUnread);
      if (answer !== null && !superseded?.has(answer.id)) retained.add(answer.id);
      if (
        reply?.kind === "assistant" &&
        !superseded?.has(reply.id) &&
        !(userReplied && isBriefUpdate(reply))
      ) {
        retained.add(reply.id);
      }
      if (runNoteId !== null) retained.add(runNoteId);
      runReplyIndex = -1;
      runNoteId = null;
    }
  }

  const answer = answerBeforeSignOff(
    entries,
    findTerminalTurnFoldAssistantIndex(entries),
    onUnread,
  );
  if (answer !== null && !superseded?.has(answer.id)) retained.add(answer.id);
  return retained;
}

/** The longer answer that the short reply at `signOffIndex` only signed off. */
function answerBeforeSignOff(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  signOffIndex: number,
  onUnread: TurnFoldUnreadHandler | undefined,
): AssistantReply | null {
  const signOff = entries[signOffIndex];
  if (signOff?.kind !== "assistant") return null;
  const signOffText = signOff.text.trim();
  if (!isThinReply(signOffText)) return null;
  let housekeepingTools = 0;
  let workItems = 0;
  const reply = replyBefore(entries, signOffIndex, (skipped) => {
    if (skipped.kind === "wake" || skipped.kind === "background-wake") return true;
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
  if (reply === null || reply.phase !== undefined) return null;
  const text = reply.text.trim();
  if (workItems > 0 && text.length < TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS) return null;
  return text.length >= signOffText.length * 1.5 && !isShortInterimNarration(text) ? reply : null;
}
