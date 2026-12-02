import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

export type TurnFoldReplyEntry =
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      readonly phase?: AssistantMessagePhase;
      readonly hasAttachments?: boolean | undefined;
      readonly streaming?: boolean | undefined;
    }
  | { readonly kind: "steer" }
  | { readonly kind: "question-answer" }
  | { readonly kind: "interactive-pause" }
  | { readonly kind: "reasoning" }
  | { readonly kind: "tool"; readonly toolName?: string | undefined }
  | { readonly kind: "other" };

const TERMINAL_RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const STRUCTURED_BODY_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$|^\s*(?:[-*+]|\d+\.)\s+\S)/m;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/gm;

const BACKREF_RE =
  /\b(?:(?:review|summary|report|table|list|findings|analysis|plan|options|points|details|breakdown|numbers|scores|verdict|response|post|explanation|answer)\s+above|as\s+(?:noted|shown|listed|mentioned|explained|described|outlined|detailed)\s+above|see\s+above|above\s+(?:stands|is\s+complete|still\s+applies))\b/i;

const QUESTION_TOOL_RE = /(?:^|[._:/-])(?:askuserquestion|ask_question)$/i;
const INTERACTIVE_PAUSE_TOOL_RE = /(?:^|[._:/-])(?:askuserquestion|ask_question|request_secret)$/i;
const HOUSEKEEPING_TOOL_RE =
  /(?:^|[._:/-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize)$/i;

export function isAssistantReplyBlank(reply: {
  readonly text: string;
  readonly hasAttachments?: boolean | undefined;
  readonly streaming?: boolean | undefined;
}): boolean {
  return (
    reply.streaming !== true && reply.hasAttachments !== true && reply.text.trim().length === 0
  );
}

export function selectTerminalAssistantEntryId(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
): string | null {
  let fallbackId: string | null = null;
  let nonBlankId: string | null = null;
  for (const entry of entries) {
    if (entry.kind !== "assistant") continue;
    fallbackId = entry.id;
    if (!isAssistantReplyBlank(entry)) nonBlankId = entry.id;
  }
  return nonBlankId ?? fallbackId;
}

function isShortInterimNarration(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length >= 320) return false;
  if (trimmed.includes("\n\n") || STRUCTURED_BODY_RE.test(trimmed)) return false;
  return looksLikeInterimNarration(trimmed);
}

function isThinTerminalReply(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.length > 260) return false;
  if (TERMINAL_RICH_STRUCTURE_RE.test(trimmed)) return false;
  const listMatches = trimmed.match(LIST_ITEM_RE);
  return (listMatches?.length ?? 0) < 2;
}

function isQuestionTool(toolName: string | undefined): boolean {
  return toolName !== undefined && QUESTION_TOOL_RE.test(toolName);
}

function isInteractivePauseTool(toolName: string | undefined): boolean {
  return toolName !== undefined && INTERACTIVE_PAUSE_TOOL_RE.test(toolName);
}

function isHousekeepingTool(toolName: string | undefined): boolean {
  return toolName !== undefined && HOUSEKEEPING_TOOL_RE.test(toolName);
}

function onlyHousekeepingToolsBetween(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  fromIndex: number,
  toIndex: number,
): boolean {
  let toolCount = 0;
  for (let index = fromIndex + 1; index < toIndex; index += 1) {
    const entry = entries[index]!;
    if (entry.kind !== "tool") continue;
    toolCount += 1;
    if (toolCount > 4 || !isHousekeepingTool(entry.toolName)) return false;
  }
  return true;
}

export function selectRetainedTurnFoldAssistantIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  terminalEntryId: string | null,
): ReadonlySet<string> {
  const retained = new Set<string>();

  // Keep the assistant explanation immediately before an answered question card.
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index]!.kind !== "question-answer") continue;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const candidate = entries[cursor]!;
      if (candidate.kind === "reasoning") continue;
      if (candidate.kind === "tool" && isQuestionTool(candidate.toolName)) continue;
      if (
        candidate.kind === "assistant" &&
        candidate.phase !== "commentary" &&
        !isAssistantReplyBlank(candidate)
      ) {
        retained.add(candidate.id);
      }
      break;
    }
  }

  // Keep the assistant message directly preceding a steer when no unrelated tool ran between them.
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index]!.kind !== "steer") continue;
    let crossedInteractivePause = false;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const candidate = entries[cursor]!;
      if (candidate.kind === "reasoning") continue;
      if (
        candidate.kind === "interactive-pause" ||
        candidate.kind === "question-answer" ||
        (candidate.kind === "tool" && isInteractivePauseTool(candidate.toolName))
      ) {
        crossedInteractivePause = true;
        continue;
      }
      if (
        candidate.kind === "assistant" &&
        candidate.phase !== "commentary" &&
        !isAssistantReplyBlank(candidate)
      ) {
        const trimmed = candidate.text.trim();
        if (
          crossedInteractivePause ||
          (trimmed.length >= 120 && !isShortInterimNarration(trimmed))
        ) {
          retained.add(candidate.id);
        }
      }
      break;
    }
  }

  if (terminalEntryId === null) return retained;
  const terminalIndex = entries.findIndex(
    (entry) => entry.kind === "assistant" && entry.id === terminalEntryId,
  );
  if (terminalIndex < 0) return retained;
  const terminal = entries[terminalIndex]!;
  if (terminal.kind !== "assistant" || !isThinTerminalReply(terminal.text)) {
    return retained;
  }

  const terminalText = terminal.text.trim();
  const terminalLength = terminalText.length;
  const terminalReferencesAbove = BACKREF_RE.test(terminalText);

  let segmentStart = 0;
  for (let index = terminalIndex - 1; index >= 0; index -= 1) {
    if (entries[index]!.kind === "steer") {
      segmentStart = index + 1;
      break;
    }
  }

  const candidates: Array<{
    readonly id: string;
    readonly length: number;
  }> = [];

  for (let index = segmentStart; index < terminalIndex; index += 1) {
    const entry = entries[index]!;
    if (
      entry.kind !== "assistant" ||
      entry.id === terminalEntryId ||
      retained.has(entry.id) ||
      entry.phase !== undefined ||
      isAssistantReplyBlank(entry)
    ) {
      continue;
    }
    const text = entry.text.trim();
    if (isShortInterimNarration(text)) continue;
    const length = text.length;
    const qualifies =
      (terminalReferencesAbove && length >= 80 && length > terminalLength) ||
      (length >= 180 &&
        length >= terminalLength * 1.5 &&
        onlyHousekeepingToolsBetween(entries, index, terminalIndex));
    if (qualifies) {
      candidates.push({ id: entry.id, length });
    }
  }

  if (candidates.length === 0) return retained;
  const longest = candidates.reduce((best, current) =>
    current.length > best.length ? current : best,
  );
  const latest = candidates.at(-1)!;
  retained.add(latest.length >= longest.length * 0.6 ? latest.id : longest.id);
  return retained;
}
