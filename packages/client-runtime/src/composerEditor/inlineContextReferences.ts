import type { ComposerContextId, ComposerContextKind } from "@t3tools/contracts/composerContext";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { composerCodeBlockRanges } from "@t3tools/shared/composerCodeFence";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  isInsideMarkdownCode,
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { composerModelMentionsToPlainText } from "../composerModelMentions.ts";
import { flanksPunctuation, inlineMarkdownUnitMarks, RULE_LINE } from "./richText.ts";

export interface ComposerContextReference {
  kind: ComposerContextKind;
  contextId: string;
  label: string;
}

export function producerIdFromComposerContextId(
  kind: ComposerContextKind,
  contextId: string,
): string {
  const prefix = `${kind}_`;
  return contextId.startsWith(prefix) ? contextId.slice(prefix.length) : contextId;
}

export function formatInlineContextReference(reference: ComposerContextReference): string {
  return formatComposerContextReference({
    kind: reference.kind,
    contextId: reference.contextId as ComposerContextId,
    label: reference.label,
  });
}

/** A later attachment's chip marks the insertion point even after the editor has remounted. */
export function firstLaterAttachmentPosition(prompt: string, ids: ReadonlySet<string>) {
  if (ids.size === 0) return undefined;
  const contextIds = new Set(
    [...ids].flatMap((id) => [
      toKindScopedComposerContextId("file", id),
      toKindScopedComposerContextId("image", id),
    ]),
  );
  return collectComposerContextReferences(prompt).find(({ contextId }) => contextIds.has(contextId))
    ?.start;
}

export function collectInlineContextIds(prompt: string): string[] {
  return Array.from(
    new Set(collectComposerContextReferences(prompt).map((occurrence) => occurrence.contextId)),
  );
}

export function stripInlineContextReferences(prompt: string): string {
  return replaceComposerContextReferences(prompt, () => "");
}

const HIDDEN_MODEL_PREFIX = "model\u0000:";

/** The first line of an unsent prompt, with its chips as plain text; empty without any text. */
export function draftPromptPreview(
  prompt: string,
  labelFor: Parameters<typeof replaceComposerContextReferences>[1],
): string {
  const firstLine = (text: string) => text.trim().split("\n", 1)[0] ?? "";
  // Only the user's own text names models: chip labels hide `model:` from the scan, and quotes expand after it.
  const prose = replaceComposerContextReferences(prompt, (reference) =>
    labelFor(reference).replaceAll("model:", HIDDEN_MODEL_PREFIX),
  );
  return firstLine(
    assistantCitationsToPlainText(
      composerModelMentionsToPlainText(
        firstLine(composerFileLinksToPlainText(prose)),
        (_source, { model }) => model,
      ).replaceAll(HIDDEN_MODEL_PREFIX, "model:"),
    ),
  );
}

const FENCE_LINE = /^[ \t>]*(?:`{3,}|~{3,})[ \t\r]*$/;
const STYLED_DELIMITER = /[*~`]/;

export function leadingBoundary(prompt: string, start: number): "" | " " | "\n" {
  // Text after a closing fence on its line keeps the code block open and swallows the chip.
  const lineStart = prompt.lastIndexOf("\n", start - 1) + 1;
  const line = prompt.slice(lineStart, start);
  if (FENCE_LINE.test(line)) {
    // A closing fence's code range also covers its trailing whitespace.
    const fenceEnd = start + prompt.slice(start).search(/[^ \t\r]|$/);
    if (!isInsideMarkdownCode(prompt, fenceEnd)) return "\n";
  }
  // The empty line drawn below a last-line divider is not in the prompt, so its caret sits here.
  if (start === prompt.length && RULE_LINE.test(line) && !isInsideMarkdownCode(prompt, start)) {
    return "\n";
  }
  const prev = prompt[start - 1] ?? " ";
  if (/\s/.test(prev)) return "";
  if (STYLED_DELIMITER.test(prev)) {
    const lineEnd = prompt.indexOf("\n", start);
    const marks = inlineMarkdownUnitMarks(
      prompt.slice(lineStart, lineEnd === -1 ? undefined : lineEnd),
    );
    const at = start - lineStart;
    if (marks[at - 1] === null && marks[at]?.length) {
      let before = at - 1;
      while (before >= 0 && marks[before] === null) before -= 1;
      const outer = marks[before] ?? [];
      // A reference starts with punctuation, so the run stays an opener only after the same flanking.
      const beforeUnits = prompt.slice(lineStart + Math.max(0, before - 1), lineStart + before + 1);
      if (
        flanksPunctuation(Array.from(beforeUnits).at(-1) ?? "") &&
        marks[at].some((mark) => !outer.includes(mark)) &&
        !isInsideMarkdownCode(prompt, lineStart)
      ) {
        return "";
      }
    }
  }
  return " ";
}

/** Reads `run` as delimiters closing the `open` styles, which it removes; returns the length read. */
function closeStyles(run: string, open: Set<string>): number {
  let read = 0;
  while (read < run.length) {
    const double = run[read + 1] === run[read];
    const mark = run[read] === "~" ? "strike" : double && open.has("bold") ? "bold" : "italic";
    if ((mark === "strike" && !double) || !open.delete(mark)) break;
    read += mark === "italic" ? 1 : 2;
  }
  return read;
}

/** The delimiters at `at` that close spans opened before it, which a space before them would split. */
function closingDelimiterAt(prompt: string, at: number): string {
  if ((prompt[at] !== "*" && prompt[at] !== "~") || /\s/.test(prompt[at - 1] ?? " ")) return "";
  const lineStart = prompt.lastIndexOf("\n", at - 1) + 1;
  const lineEnd = prompt.indexOf("\n", at);
  const line = prompt.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
  const marks = inlineMarkdownUnitMarks(line);
  const from = at - lineStart;
  let to = from;
  while (marks[to] === null && (line[to] === "*" || line[to] === "~")) to += 1;
  let before = from - 1;
  while (before >= 0 && marks[before] === null) before -= 1;
  let after = to;
  while (after < line.length && marks[after] === null) after += 1;
  // A style that goes on after the run was not closed by it: the run opens the next span instead.
  const outer = marks[after] ?? [];
  const open = new Set<string>(marks[before]?.filter((mark) => !outer.includes(mark)));
  // Delimiters between the styled text and the caret have closed their spans already.
  closeStyles(line.slice(before + 1, from).replace(/[^*~]/g, ""), open);
  const closer = line.slice(from, from + closeStyles(line.slice(from, to), open));
  if (closer === "") return "";
  // Only a fence opened on an earlier line can make these delimiters code.
  const fenced =
    /```|~~~/.test(prompt.slice(0, lineStart)) &&
    composerCodeBlockRanges(prompt).some(({ start, end }) => start <= at && at <= end);
  return fenced ? "" : closer;
}

/**
 * `inserted` with the space that separates it from what follows, and the end of the range it
 * replaces. A space before a closing `**` would stop it closing, so there it goes after the run.
 */
export function withTrailingBoundary(
  prompt: string,
  range: { start: number; end: number },
  inserted: string,
): { text: string; end: number; closer: string } {
  const closer = closingDelimiterAt(prompt, range.end);
  return { text: `${inserted}${closer} `, end: range.end + closer.length, closer };
}

export function inlineContextReferenceReplacement(
  prompt: string,
  selection: { start: number; end: number },
  references: ReadonlyArray<ComposerContextReference>,
): { start: number; end: number; text: string; closer: string } {
  const start = Math.max(0, Math.min(prompt.length, Math.floor(selection.start)));
  const end = Math.max(start, Math.min(prompt.length, Math.floor(selection.end)));
  const edit = withTrailingBoundary(
    prompt,
    { start, end },
    `${leadingBoundary(prompt, start)}${references.map(formatInlineContextReference).join(" ")}`,
  );
  return { ...edit, start, end: prompt[edit.end] === " " ? edit.end + 1 : edit.end };
}

export function insertInlineContextReference(
  prompt: string,
  cursorInput: number,
  reference: ComposerContextReference,
): { prompt: string; cursor: number } {
  const edit = inlineContextReferenceReplacement(prompt, { start: cursorInput, end: cursorInput }, [
    reference,
  ]);
  return {
    prompt: `${prompt.slice(0, edit.start)}${edit.text}${prompt.slice(edit.end)}`,
    cursor: edit.start + edit.text.length,
  };
}

export function appendInlineContextReference(
  prompt: string,
  reference: ComposerContextReference,
): string {
  return insertInlineContextReference(prompt, prompt.length, reference).prompt;
}

export function removeInlineContextReference(
  prompt: string,
  contextId: string | ReadonlySet<string>,
): { prompt: string; cursor: number } {
  const occurrences = collectComposerContextReferences(prompt).filter((candidate) =>
    typeof contextId === "string"
      ? candidate.contextId === contextId
      : contextId.has(candidate.contextId),
  );
  if (occurrences.length === 0) return { prompt, cursor: prompt.length };
  let result = prompt;
  let cursor = prompt.length;
  for (const occurrence of occurrences.reverse()) {
    let { start, end } = occurrence;
    if (result[end] === " ") end += 1;
    else if (result[start - 1] === " ") start -= 1;
    result = `${result.slice(0, start)}${result.slice(end)}`;
    cursor = start;
  }
  if (cursor >= result.length) {
    result = result.trimEnd();
    cursor = result.length;
  }
  return { prompt: result, cursor };
}

export function ensureInlineContextReferences(
  prompt: string,
  references: ReadonlyArray<ComposerContextReference>,
  laterAttachmentIds?: ReadonlySet<string>,
): string {
  const referenced = new Set(collectInlineContextIds(prompt));
  let cursor = laterAttachmentIds
    ? (firstLaterAttachmentPosition(prompt, laterAttachmentIds) ?? prompt.length)
    : prompt.length;
  let result = prompt;
  for (const reference of references) {
    if (referenced.has(reference.contextId)) continue;
    referenced.add(reference.contextId);
    const inserted = insertInlineContextReference(result, cursor, reference);
    result = inserted.prompt;
    cursor = inserted.cursor;
  }
  return result;
}
