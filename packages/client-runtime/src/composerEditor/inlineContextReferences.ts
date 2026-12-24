import type {
  ComposerContextId,
  ComposerContextKind,
  ComposerContextRecord,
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

/** A message line as a title: a recording's chip is its player, not words. */
export function withoutInlineFileReferences(prompt: string): string {
  return replaceComposerContextReferences(prompt, (reference) =>
    reference.kind === "file" ? "" : reference.source,
  ).trim();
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

/**
 * A draft file's chip only marks its place in the text. The chip goes when its file left the
 * draft or the message has no record to spare, and a file still attached is sent without one.
 */
export function settleDraftFileReferences(
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
  attachments: ReadonlyArray<{ readonly id: string }>,
  maxRecords: number,
): { readonly text: string; readonly records: ReadonlyArray<ComposerContextRecord> } {
  if (!records.some((record) => "attachmentId" in record)) return { text, records };
  const attached = new Set(attachments.map((attachment) => attachment.id));
  const dropped = new Set<string>();
  for (const record of records) {
    if ("attachmentId" in record && !attached.has(record.attachmentId)) {
      dropped.add(record.contextId);
    }
  }
  // The newest chips give way first.
  for (
    let index = records.length - 1;
    index >= 0 && records.length - dropped.size > maxRecords;
    index -= 1
  ) {
    const record = records[index]!;
    if ("attachmentId" in record) dropped.add(record.contextId);
  }
  if (dropped.size === 0) return { text, records };
  let settled = text;
  for (const contextId of dropped)
    settled = removeInlineContextReference(settled, contextId).prompt;
  return { text: settled, records: records.filter((record) => !dropped.has(record.contextId)) };
}

/** Where a range captured in an earlier `text` sits now; null when an edit touched it. */
export function mapCapturedTextRange(
  captured: { readonly text: string; readonly start: number; readonly end: number },
  text: string,
): { start: number; end: number } | null {
  if (captured.text === text) return { start: captured.start, end: captured.end };
  // A replaced selection is not safe to delete after edits; only a caret follows them.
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
 * The caret a recording started at, as a collapsed insertion point that follows later edits. A
 * selection made before or during the recording is never replaced.
 */
export function recordingStartInsertion(draft: {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
}): { readonly text: string; readonly start: number; readonly end: number } {
  return { text: draft.text, start: draft.selection.end, end: draft.selection.end };
}
