import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type {
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  RunAttemptId,
} from "@t3tools/contracts";
import { looksLikeInterimNarration } from "./orchestrationV2Timeline.ts";

type AssistantMessageItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>;
type AssistantMessagePhase = AssistantMessageItem["phase"];
type AssistantMessageDelivery = AssistantMessageItem["delivery"];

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
  | { readonly kind: "question-answer" }
  | { readonly kind: "interactive-pause" }
  | { readonly kind: "reasoning" }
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

/**
 * Replies a collapsed turn keeps visible besides its last one: mid-turn async
 * notifications, the reply before an answered question, the reply a steer
 * responded to, and the answer a short sign-off followed.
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
      const text = reply.text.trim();
      if (crossedPause || (text.length >= 120 && !isShortInterimNarration(text))) {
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

const SUPERSEDED_NON_WORK_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "system_notice",
  "notification",
  "handoff",
  "fork",
  "run_interrupt_request",
  "run_interrupt_result",
  "secret_request",
  "feedback_request",
  "handoff_request",
  "link_request",
]);

/** Non-message turn items that count as work after a pre-steer reply in a superseded attempt. */
export function turnItemCountsAsSupersededWork(
  itemType: OrchestrationV2TurnItem["type"] | undefined,
): boolean {
  return itemType === undefined || !SUPERSEDED_NON_WORK_ITEM_TYPES.has(itemType);
}

export type SupersededAttemptOutputEntry<Id extends string = string> =
  | {
      readonly kind: "assistant";
      readonly id: Id;
      readonly attemptId?: RunAttemptId | undefined;
      readonly attemptStatus?: OrchestrationV2RunAttempt["status"] | undefined;
      readonly attemptCompletedAt?: DateTime.Utc | null | undefined;
      readonly phase?: AssistantMessagePhase | undefined;
      readonly status?: AssistantMessageItem["status"] | undefined;
      readonly streaming: boolean;
      readonly completedAt: DateTime.Utc | null;
      readonly ordinal?: number | undefined;
    }
  | {
      readonly kind: "work";
      readonly attemptId: RunAttemptId;
      readonly attemptStatus: OrchestrationV2RunAttempt["status"];
      readonly attemptCompletedAt: DateTime.Utc | null;
      readonly startedAt?: DateTime.Utc | null | undefined;
      readonly createdAt?: string | undefined;
      readonly ordinal?: number | undefined;
      readonly hasDeferredWork?: boolean | undefined;
      readonly deferredWorkLastOrdinal?: number | undefined;
    };

/**
 * Assistant replies kept visible across superseded attempts: explicit final answers and the
 * last pre-steer completed reply when only already-running or post-supersession work followed.
 */
export function selectRetainedSupersededAttemptAssistantIds<Id extends string>(
  entries: ReadonlyArray<SupersededAttemptOutputEntry<Id>>,
): ReadonlySet<Id> {
  const replyIds = new Set<Id>();
  const lastOutputByAttemptId = new Map<RunAttemptId, SupersededAttemptOutputEntry<Id>>();
  for (const entry of entries) {
    if (entry.kind === "assistant" && entry.phase === "final_answer") {
      replyIds.add(entry.id);
    }
    if (entry.attemptStatus !== "superseded" || entry.attemptId === undefined) {
      continue;
    }
    const previous = lastOutputByAttemptId.get(entry.attemptId);
    const deferredEnd = previous?.kind === "work" ? previous.deferredWorkLastOrdinal : undefined;
    if (deferredEnd !== undefined && entry.ordinal !== undefined && deferredEnd > entry.ordinal) {
      continue;
    }
    if (entry.kind === "work" && entry.hasDeferredWork !== true) {
      const workStart =
        entry.startedAt ??
        (entry.createdAt === undefined
          ? undefined
          : Option.getOrUndefined(DateTime.make(entry.createdAt)));
      const supersededAt = entry.attemptCompletedAt;
      if (
        workStart !== undefined &&
        ((supersededAt !== null && !DateTime.isLessThan(workStart, supersededAt)) ||
          (previous?.kind === "assistant" &&
            previous.completedAt !== null &&
            DateTime.isLessThan(workStart, previous.completedAt)))
      ) {
        continue;
      }
    }
    lastOutputByAttemptId.set(entry.attemptId, entry);
  }
  for (const entry of lastOutputByAttemptId.values()) {
    const supersededAt = entry.kind === "assistant" ? (entry.attemptCompletedAt ?? null) : null;
    if (
      entry.kind === "assistant" &&
      !entry.streaming &&
      entry.phase === undefined &&
      entry.status === "completed" &&
      entry.completedAt !== null &&
      supersededAt !== null &&
      DateTime.isLessThan(entry.completedAt, supersededAt)
    ) {
      replyIds.add(entry.id);
    }
  }
  return replyIds;
}
