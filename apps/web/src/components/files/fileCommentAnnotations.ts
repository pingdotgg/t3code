import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import type { EditorChange } from "@pierre/diffs/edit";
import { findDiffExcerptInRows } from "@t3tools/shared/diffExcerpt";
import { buildFileReviewRows } from "@t3tools/shared/reviewCommentFormat";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import {
  fileLineRange,
  fileReviewCommentMatches,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

export interface FileCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  startLine: number;
  endLine: number;
  text: string;
}

export interface FileCommentAnnotationGroup {
  entries: FileCommentAnnotationEntry[];
}

export type FileCommentLineAnnotation = LineAnnotation<FileCommentAnnotationGroup>;

let fileCommentSequence = 0;

export function nextFileCommentId(): string {
  fileCommentSequence += 1;
  return `file-comment-${Date.now()}-${fileCommentSequence}`;
}

export function normalizeFileCommentRange(range: SelectedLineRange): {
  startLine: number;
  endLine: number;
} {
  return {
    startLine: Math.min(range.start, range.end),
    endLine: Math.max(range.start, range.end),
  };
}

export function formatFileCommentRange(
  startLine: number,
  endLine: number,
  resolve: MessageResolver = mSource,
): string {
  return startLine === endLine
    ? `L${startLine}`
    : resolve(msg`L${{ start: String(startLine) }} to L${{ end: String(endLine) }}`);
}

type TextChange = Pick<EditorChange, "range" | "text" | "start" | "end">;

interface EditedText {
  charAt(offset: number): string;
  positionAt(offset: number): { line: number };
}

interface LineEdit extends TextChange {
  readonly lineDelta: number;
  /** Nothing is left on the line after the replaced text. */
  readonly reachesLineEnd: boolean;
}

/** Redo maps an entry again; returning the same object keeps it equal to later history. */
const lastMapped = new WeakMap<FileCommentAnnotationEntry, FileCommentAnnotationEntry>();

/**
 * Moves the `current` comments through an edit. The editor hands back the current entries, except
 * on undo: then they are the ones it saved before the edit.
 */
export function remapFileCommentAnnotations(
  editorAnnotations: ReadonlyArray<FileCommentLineAnnotation>,
  current: ReadonlyArray<FileCommentLineAnnotation>,
  changes: ReadonlyArray<TextChange>,
  editedText: EditedText,
): FileCommentLineAnnotation[] {
  const saved = new Map(
    editorAnnotations.flatMap(({ metadata }) =>
      metadata.entries.map((entry) => [entry.id, entry] as const),
    ),
  );
  const edits = lineEdits(changes, editedText);
  // Pierre keys annotations by index, so merging or dropping one would remount an open draft
  // after it and lose the typed text.
  const hasDraft = current.some(({ metadata }) =>
    metadata.entries.some((entry) => entry.kind === "draft"),
  );
  const mapped = current.flatMap((annotation) => {
    let { lineNumber } = annotation;
    const entries = annotation.metadata.entries.flatMap((entry) => {
      const savedEntry = saved.get(entry.id) ?? entry;
      saved.delete(entry.id);
      if (savedEntry !== entry) {
        const { startLine, endLine } = savedEntry;
        const unchanged = savedEntry.kind === entry.kind && savedEntry.text === entry.text;
        return [unchanged ? savedEntry : { ...entry, startLine, endLine }];
      }
      const { deleted, ...range } = mapRangeThroughEdits(entry, edits);
      // An open draft holds typed text that exists nowhere else, so it stays where its code was.
      if (deleted && entry.kind === "comment") {
        lineNumber = range.endLine;
        return [];
      }
      const previous = lastMapped.get(entry);
      const next =
        previous?.startLine === range.startLine && previous.endLine === range.endLine
          ? previous
          : { ...entry, ...range };
      lastMapped.set(entry, next);
      return [next];
    });
    const [first] = entries;
    if (first) lineNumber = first.endLine;
    return first || hasDraft ? [{ lineNumber, metadata: { entries } }] : [];
  });
  const restored = editorAnnotations.flatMap(({ lineNumber, metadata }) => {
    const entries = metadata.entries.filter((entry) => saved.has(entry.id));
    return entries.length > 0 ? [{ lineNumber, metadata: { entries } }] : [];
  });
  return [...mapped, ...restored];
}

function lineEdits(changes: ReadonlyArray<TextChange>, editedText: EditedText): LineEdit[] {
  let offsetDelta = 0;
  let linesAdded = 0;
  return changes.map((change) => {
    const { range, text, start, end } = change;
    offsetDelta += text.length - (end - start);
    const editedEnd = end + offsetDelta;
    const lineDelta = editedText.positionAt(editedEnd).line - range.end.line - linesAdded;
    linesAdded += lineDelta;
    return {
      ...change,
      lineDelta,
      reachesLineEnd: /^[\r\n]?$/.test(editedText.charAt(editedEnd)),
    };
  });
}

/** Edits are sorted and use positions from before the change. */
function mapRangeThroughEdits(
  range: { startLine: number; endLine: number },
  edits: ReadonlyArray<LineEdit>,
): { startLine: number; endLine: number; deleted: boolean } {
  const first = range.startLine - 1;
  const last = range.endLine - 1;
  let startLine = range.startLine;
  let endLine = range.endLine;
  for (const { range: replaced, text, lineDelta, reachesLineEnd } of edits) {
    const { start, end } = replaced;
    if (start.line > last) break;
    if (lineDelta === 0) continue;

    // A whole-line replacement ends at the start of the next line, which it does not touch.
    const endLineIndex = end.character === 0 && text.endsWith("\n") ? end.line - 1 : end.line;
    const deletesPastEnd = endLineIndex > last;
    const reachesRangeEnd = end.line === last && reachesLineEnd;
    const beginsBeforeRange = start.line < first;
    const coversStart = beginsBeforeRange || (start.line === first && start.character === 0);
    const replacesRange = beginsBeforeRange || (coversStart && text === "");
    if (replacesRange && (end.line > last || reachesRangeEnd)) {
      // With as many lines or more in its place, the comment keeps its position among them.
      if (lineDelta > 0) continue;
      const line = startLine + start.line - first;
      return { startLine: line, endLine: line, deleted: true };
    }

    const isInsertion = start.line === end.line && start.character === end.character;
    if (beginsBeforeRange || (isInsertion && coversStart)) {
      // The range starts at its first surviving line.
      const removesEndLine = text === "" && reachesLineEnd && end.line >= first;
      startLine += lineDelta + Math.max(0, end.line - first) + (removesEndLine ? 1 : 0);
    }
    // Lines added after the last commented character stay out of the comment.
    if (deletesPastEnd) {
      const removesStartLine = text === "" && start.character === 0;
      endLine += start.line - last - (removesStartLine ? 1 : 0);
    } else if (!(isInsertion && reachesRangeEnd) || coversStart) endLine += lineDelta;
  }
  if (endLine >= startLine) return { startLine, endLine, deleted: false };
  // Neighbouring edits removed it together.
  const line = Math.max(1, endLine);
  return { startLine: line, endLine: line, deleted: true };
}

/**
 * The composer draft's comments on this file. Quotes have no text and are never shown inline.
 * Comments whose lines moved follow their quoted code; those whose code changed or vanished
 * are left out so the next edit cannot overwrite their quote with whatever is on those lines now.
 */
export function restoreFileCommentAnnotations(
  reviewComments: ReadonlyArray<ReviewCommentContext>,
  relativePath: string,
  contents: string,
): FileCommentLineAnnotation[] {
  const entriesByLine = new Map<number, FileCommentAnnotationEntry[]>();
  let rows: ReturnType<typeof buildFileReviewRows> | undefined;
  for (const comment of reviewComments) {
    if (comment.sectionId !== `file:${relativePath}` || comment.text.length === 0) continue;
    let startLine = comment.startIndex + 1;
    let endLine = comment.endIndex + 1;
    if (!fileReviewCommentMatches(comment, contents)) {
      const { found } = findDiffExcerptInRows(
        (rows ??= buildFileReviewRows(contents)),
        comment.diff,
        comment.startIndex,
        comment.endIndex - comment.startIndex + 1,
        true,
      );
      if (!found) continue;
      startLine = found.startIndex + 1;
      endLine = found.endIndex + 1;
    }
    const entry: FileCommentAnnotationEntry = {
      id: comment.id,
      kind: "comment",
      startLine,
      endLine,
      text: comment.text,
    };
    const entries = entriesByLine.get(endLine);
    if (entries) entries.push(entry);
    else entriesByLine.set(endLine, [entry]);
  }
  return Array.from(entriesByLine, ([lineNumber, entries]) => ({
    lineNumber,
    metadata: { entries },
  }));
}

/**
 * Reconciles inline annotations after a disk reload while preserving group indices so an open
 * draft is not remounted. Drafts drop if their line vanished; comments whose lines shifted move
 * onto the lines they still quote, and ones whose quoted code changed or vanished drop so the
 * next edit cannot requote the wrong lines.
 */
export function relocateFileCommentAnnotationsOnReload(
  lineAnnotations: ReadonlyArray<FileCommentLineAnnotation>,
  previousContents: string,
  nextContents: string,
): FileCommentLineAnnotation[] | null {
  if (lineAnnotations.length === 0) return null;
  const lastLine = Math.max(
    0,
    ...lineAnnotations.flatMap((annotation) => [
      annotation.lineNumber,
      ...annotation.metadata.entries.map((entry) => entry.endLine),
    ]),
  );
  const linesBefore = fileLineRange(previousContents, 1, lastLine);
  const linesAfter = fileLineRange(nextContents, 1, lastLine);
  let rows: ReturnType<typeof buildFileReviewRows> | undefined;
  let changed = false;
  const extraGroupsByLine = new Map<number, FileCommentAnnotationEntry[]>();
  const mapped = lineAnnotations.map((annotation) => {
    let { lineNumber } = annotation;
    const entries = annotation.metadata.entries.flatMap((entry) => {
      const start = entry.startLine - 1;
      const quotedLines = linesBefore.slice(start, entry.endLine);
      if (quotedLines.length === entry.endLine - start) {
        if (
          entry.endLine <= linesAfter.length &&
          quotedLines.every((line, index) => line === linesAfter[start + index])
        ) {
          return [entry];
        }
        const { found } = findDiffExcerptInRows(
          (rows ??= buildFileReviewRows(nextContents)),
          quotedLines.join("\n"),
          start,
          quotedLines.length,
          true,
        );
        if (found) {
          changed = true;
          return [{ ...entry, startLine: found.startIndex + 1, endLine: found.endIndex + 1 }];
        }
      }
      // Keep an open draft on its line when the reload edited it; drop it only if the file shrank past it.
      if (entry.kind === "draft" && entry.endLine <= linesAfter.length) return [entry];
      changed = true;
      return [];
    });
    const primary = entries.find((entry) => entry.kind === "draft") ?? entries[0];
    let kept = entries;
    if (primary) {
      lineNumber = primary.endLine;
      if (entries.some((entry) => entry.endLine !== primary.endLine)) {
        changed = true;
        kept = [];
        for (const entry of entries) {
          if (entry.endLine === primary.endLine) {
            kept.push(entry);
          } else {
            const extra = extraGroupsByLine.get(entry.endLine);
            if (extra) extra.push(entry);
            else extraGroupsByLine.set(entry.endLine, [entry]);
          }
        }
      }
    } else if (lineNumber > linesAfter.length) {
      lineNumber = Math.max(1, linesAfter.length);
    }
    if (lineNumber !== annotation.lineNumber) changed = true;
    return { lineNumber, metadata: { entries: kept } };
  });
  if (!changed) return null;
  const extraGroups: FileCommentLineAnnotation[] = Array.from(
    extraGroupsByLine,
    ([lineNumber, entries]) => ({ lineNumber, metadata: { entries } }),
  );
  const result = [...mapped, ...extraGroups];
  // Pierre keys annotations by index, so dropping an empty group before an open draft would remount it.
  const hasDraft = result.some(({ metadata }) =>
    metadata.entries.some((entry) => entry.kind === "draft"),
  );
  return hasDraft ? result : result.filter(({ metadata }) => metadata.entries.length > 0);
}

/** Drafts and the comments still in the prompt; sent or removed ones are not shown or re-added. */
export function promptFileCommentEntries(
  entries: ReadonlyArray<FileCommentAnnotationEntry>,
  promptCommentIds: ReadonlySet<string>,
): FileCommentAnnotationEntry[] {
  return entries.filter((entry) => entry.kind === "draft" || promptCommentIds.has(entry.id));
}
