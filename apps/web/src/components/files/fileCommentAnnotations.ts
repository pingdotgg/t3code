import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import type { EditorChange } from "@pierre/diffs/edit";
import { diffArrays, type ChangeObject } from "diff";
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

type LineChange = Omit<LineEdit, "start" | "end">;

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
  // after it and lose the caret.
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
    // A cancelled box would come back with the text of the one opened since.
    const entries = metadata.entries.filter(
      (entry) => saved.has(entry.id) && entry.kind !== "draft",
    );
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
  edits: ReadonlyArray<LineChange>,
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
 * The composer draft's comments on this file, and the `draft` still being written. Quotes have no
 * text and are never shown inline.
 * A comment whose code moved or changed is left out: once annotated, the next edit would replace
 * the code it quotes with whatever is on its lines now.
 */
export function restoreFileCommentAnnotations(
  reviewComments: ReadonlyArray<ReviewCommentContext>,
  relativePath: string,
  contents: string,
  draft: FileCommentAnnotationEntry | null = null,
): FileCommentLineAnnotation[] {
  const entriesByLine = new Map<number, FileCommentAnnotationEntry[]>();
  for (const comment of reviewComments) {
    if (comment.sectionId !== `file:${relativePath}` || comment.text.length === 0) continue;
    if (!fileReviewCommentMatches(comment, contents)) continue;
    const endLine = comment.endIndex + 1;
    const entry: FileCommentAnnotationEntry = {
      id: comment.id,
      kind: "comment",
      startLine: comment.startIndex + 1,
      endLine,
      text: comment.text,
    };
    const entries = entriesByLine.get(endLine);
    if (entries) entries.push(entry);
    else entriesByLine.set(endLine, [entry]);
  }
  if (draft) {
    entriesByLine.set(draft.endLine, [...(entriesByLine.get(draft.endLine) ?? []), draft]);
  }
  return Array.from(entriesByLine, ([lineNumber, entries]) => ({
    lineNumber,
    metadata: { entries },
  }));
}

// A diff runs while the file is drawn, and costs lines times edits. Past this, the box keeps the line numbers the file still has.
const MAX_LINE_EDITS = 400;

/**
 * The open comment box after its file changed outside the editor, moved as if that change had been
 * typed. Null when its lines are past the end of the file: a hidden box would block a new comment.
 */
export function moveDraftEntry(
  draft: FileCommentAnnotationEntry,
  before: string,
  after: string,
): FileCommentAnnotationEntry | null {
  if (before === after) return draft;
  const lines = fileLineRange(after, 1, Infinity);
  const runs = diffArrays(fileLineRange(before, 1, Infinity), lines, {
    maxEditLength: MAX_LINE_EDITS,
  });
  const { startLine, deleted, ...moved } = mapRangeThroughEdits(draft, wholeLineEdits(runs ?? []));
  const endLine = Math.min(moved.endLine, lines.length);
  // A file cut above the comment can still end with an empty line, which is not its line.
  const isCutOff = deleted && startLine === lines.length && draft.endLine > lines.length;
  if (isCutOff || startLine > lines.length) return null;
  if (startLine === draft.startLine && endLine === draft.endLine) return draft;
  return { ...draft, startLine, endLine };
}

function wholeLineEdits(runs: ReadonlyArray<ChangeObject<string[]>>): LineChange[] {
  const edits: LineChange[] = [];
  let line = 0;
  let removedLines = 0;
  let addedLines = 0;
  const endEdit = () => {
    if (removedLines === 0 && addedLines === 0) return;
    edits.push({
      range: { start: { line, character: 0 }, end: { line: line + removedLines, character: 0 } },
      text: "\n".repeat(addedLines),
      lineDelta: addedLines - removedLines,
      reachesLineEnd: false,
    });
    line += removedLines;
    removedLines = 0;
    addedLines = 0;
  };
  for (const { added, removed, count } of runs) {
    if (added) addedLines += count;
    else if (removed) removedLines += count;
    else {
      endEdit();
      line += count;
    }
  }
  endEdit();
  return edits;
}

/** Drafts and the comments still in the prompt; sent or removed ones are not shown or re-added. */
export function promptFileCommentEntries(
  entries: ReadonlyArray<FileCommentAnnotationEntry>,
  promptCommentIds: ReadonlySet<string>,
): FileCommentAnnotationEntry[] {
  return entries.filter((entry) => entry.kind === "draft" || promptCommentIds.has(entry.id));
}
