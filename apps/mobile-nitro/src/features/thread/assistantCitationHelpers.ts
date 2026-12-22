import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts";
import {
  expandAssistantCitationsForProvider,
  splitsSurrogatePair,
} from "@t3tools/shared/assistantCitations";
import { blankCodexQuestionDelimiters } from "@t3tools/shared/codexQuestionBlocks";

export function assistantCitationDraftWithinLimit(text: string): boolean {
  return (
    text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS &&
    expandAssistantCitationsForProvider(text).length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
  );
}

export function selectedCitationPassage(text: string, anchor: number, focus: number) {
  const start = Math.min(anchor, focus);
  const end = Math.max(anchor, focus);
  return { text: text.slice(start, end), start, end };
}

/** Splits assistant markdown into clean plain-text passages that can be quoted accurately. */
export function extractQuotablePassages(markdown: string): ReadonlyArray<{
  readonly text: string;
  readonly start: number;
  readonly end: number;
}> {
  const normalized = blankCodexQuestionDelimiters(markdown.replace(/\r\n/g, "\n"));
  const blocks: Array<{ readonly text: string; readonly start: number; readonly end: number }> = [];
  let cursor = 0;
  for (const chunk of normalized.split(/\n{2,}/)) {
    const start = normalized.indexOf(chunk, cursor);
    const end = start + chunk.length;
    cursor = end;
    const trimmed = chunk.trim();
    if (trimmed.length === 0) continue;
    const clampEnd =
      ASSISTANT_CITATION_MAX_TEXT_LENGTH -
      (splitsSurrogatePair(trimmed, ASSISTANT_CITATION_MAX_TEXT_LENGTH) ? 1 : 0);
    const clamped =
      trimmed.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH
        ? trimmed.slice(0, clampEnd).trimEnd()
        : trimmed;
    const trimmedStart = normalized.indexOf(clamped, start);
    if (trimmedStart < 0) continue;
    blocks.push({ text: clamped, start: trimmedStart, end: trimmedStart + clamped.length });
  }
  return blocks;
}
