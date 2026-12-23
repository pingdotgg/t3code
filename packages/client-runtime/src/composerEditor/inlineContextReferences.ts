import type { ComposerContextId, ComposerContextKind } from "@t3tools/contracts/composerContext";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  isInsideMarkdownCode,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { flanksPunctuation, inlineMarkdownUnitMarks } from "./richText.ts";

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

export function collectInlineContextIds(prompt: string): string[] {
  return Array.from(
    new Set(collectComposerContextReferences(prompt).map((occurrence) => occurrence.contextId)),
  );
}

export function stripInlineContextReferences(prompt: string): string {
  return replaceComposerContextReferences(prompt, () => "");
}

const FENCE_LINE = /^[ \t>]*(?:`{3,}|~{3,})[ \t\r]*$/;
const STYLED_DELIMITER = /[*~`]/;
const CLOSING_EMPHASIS_DELIMITER = /[*~]/;

export function leadingBoundary(prompt: string, start: number): "" | " " | "\n" {
  // Text after a closing fence on its line keeps the code block open and swallows the chip.
  const lineStart = prompt.lastIndexOf("\n", start - 1) + 1;
  const line = prompt.slice(lineStart, start);
  if (FENCE_LINE.test(line)) {
    // A closing fence's code range also covers its trailing whitespace.
    const fenceEnd = start + prompt.slice(start).search(/[^ \t\r]|$/);
    if (!isInsideMarkdownCode(prompt, fenceEnd)) return "\n";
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

export function trailingBoundary(prompt: string, end: number): "" | " " {
  const next = prompt[end] ?? "";
  if (CLOSING_EMPHASIS_DELIMITER.test(next)) {
    const lineStart = prompt.lastIndexOf("\n", end - 1) + 1;
    const lineEnd = prompt.indexOf("\n", end);
    const marks = inlineMarkdownUnitMarks(
      prompt.slice(lineStart, lineEnd === -1 ? undefined : lineEnd),
    );
    const at = end - lineStart;
    const inner = marks[at - 1];
    if (marks[at] === null && inner?.length) {
      let after = at;
      while (after < marks.length && marks[after] === null) after += 1;
      const outer = marks[after] ?? [];
      let runEnd = end;
      while (prompt[runEnd] === next) runEnd += 1;
      // A reference ends with punctuation, so the run stays a closer only before the same flanking.
      const afterUnits = prompt.slice(runEnd, runEnd + 2);
      if (
        flanksPunctuation(Array.from(afterUnits)[0] ?? "") &&
        inner.some((mark) => !outer.includes(mark)) &&
        !isInsideMarkdownCode(prompt, end)
      ) {
        return "";
      }
    }
  }
  return " ";
}

export function inlineContextReferenceReplacement(
  prompt: string,
  selection: { start: number; end: number },
  references: ReadonlyArray<ComposerContextReference>,
): { start: number; end: number; text: string } {
  const start = Math.max(0, Math.min(prompt.length, Math.floor(selection.start)));
  const end = Math.max(start, Math.min(prompt.length, Math.floor(selection.end)));
  return {
    start,
    end: prompt[end] === " " ? end + 1 : end,
    text: `${leadingBoundary(prompt, start)}${references.map(formatInlineContextReference).join(" ")}${trailingBoundary(prompt, end)}`,
  };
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
  contextId: string,
): { prompt: string; cursor: number } {
  const occurrences = collectComposerContextReferences(prompt).filter(
    (candidate) => candidate.contextId === contextId,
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
): string {
  const referenced = new Set(collectInlineContextIds(prompt));
  let result = prompt;
  for (const reference of references) {
    if (referenced.has(reference.contextId)) continue;
    referenced.add(reference.contextId);
    result = appendInlineContextReference(result, reference);
  }
  return result;
}
