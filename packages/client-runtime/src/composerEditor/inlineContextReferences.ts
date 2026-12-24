import type {
  ComposerContextId,
  ComposerContextKind,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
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
    text: `${leadingBoundary(prompt, start)}${references.map(formatInlineContextReference).join(" ")} `,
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

/** Uploads change attachment ids; keep context bindings attached to the same ordered file. */
export function uploadedComposerContext(
  context: OrchestrationMessageContext | undefined,
  drafts: readonly { readonly id: string }[],
  uploaded: readonly { readonly id?: string }[],
): OrchestrationMessageContext | undefined {
  if (!context) return undefined;
  const ids = new Map(drafts.map((draft, index) => [draft.id, uploaded[index]?.id]));
  return {
    version: 1,
    records: context.records.map((record) =>
      "attachmentId" in record
        ? { ...record, attachmentId: ids.get(record.attachmentId) ?? record.attachmentId }
        : record,
    ),
  };
}

/** Follows edits made after a caret was captured; returns null if a selection or edit touched it. */
export function mapCapturedTextRange(
  captured: { readonly text: string; readonly start: number; readonly end: number },
  text: string,
): { start: number; end: number } | null {
  if (captured.text === text) return { start: captured.start, end: captured.end };
  if (captured.start !== captured.end) return null;
  const previous = captured.text;
  const shared = Math.min(previous.length, text.length);
  let prefix = 0;
  while (prefix < shared && previous[prefix] === text[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shared - prefix &&
    previous[previous.length - 1 - suffix] === text[text.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  // Text typed at the caret lands after it, so the insertion stays before that text.
  if (captured.start <= prefix) return { start: captured.start, end: captured.end };
  if (captured.start < previous.length - suffix) return null;
  const caret = captured.start + text.length - previous.length;
  return { start: caret, end: caret };
}

/**
 * Where a finished recording's reference goes in `text`: the caret `captured` when it started, or
 * the end once an edit touched that caret. A selection stays; the reference follows it.
 */
export function voiceReferenceInsertion(
  captured:
    | {
        readonly text: string;
        readonly selection: { readonly start: number; readonly end: number };
      }
    | undefined,
  text: string,
): { text: string; start: number; end: number } {
  const caret = captured ? Math.max(captured.selection.start, captured.selection.end) : text.length;
  const start =
    mapCapturedTextRange({ text: captured?.text ?? text, start: caret, end: caret }, text)?.start ??
    text.length;
  // A reference inside a closed code fence is plain text, which would lose the recording's place.
  const probe = { kind: "file", contextId: "voice-probe", label: "-" } as const;
  const { prompt } = insertInlineContextReference(text, start, probe);
  const at = collectInlineContextIds(prompt).includes(probe.contextId) ? start : text.length;
  return { text, start: at, end: at };
}

/** Where a caret at `caret` goes once `edit` is applied: it stays with the text around it. */
export function caretAfterReferenceInsertion(
  caret: number,
  edit: ReturnType<typeof inlineContextReferenceReplacement>,
): number {
  if (caret < edit.start) return caret;
  return edit.start + edit.text.length + Math.max(0, caret - edit.end);
}
