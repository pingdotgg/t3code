import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import type { EditorChange } from "@pierre/diffs/edit";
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

type TextChange = Pick<EditorChange, "range" | "text">;

/**
 * Moves comment ranges through an edit. `annotations` are the editor's, already re-anchored but
 * with the entries they had before; `current` and `contentsBefore` are from before the edit.
 */
export function remapFileCommentAnnotations(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
  current: ReadonlyArray<FileCommentLineAnnotation>,
  changes: ReadonlyArray<TextChange>,
  contentsBefore: string,
): FileCommentLineAnnotation[] {
  const currentEntries = new Map(
    current.flatMap(({ metadata }) => metadata.entries.map((entry) => [entry.id, entry] as const)),
  );
  return annotations.flatMap((annotation) => {
    const entries = annotation.metadata.entries.flatMap((entry) => {
      const currentEntry = currentEntries.get(entry.id);
      // Undo hands back the entries saved before the edit, whose ranges are right as they are.
      if (!currentEntry) return [entry];
      if (currentEntry !== entry && entry.endLine === annotation.lineNumber) {
        const { startLine, endLine } = entry;
        return [currentEntry.kind === entry.kind ? entry : { ...currentEntry, startLine, endLine }];
      }
      const range = mapRangeThroughChanges(currentEntry, changes, contentsBefore);
      return range ? [{ ...currentEntry, ...range }] : [];
    });
    const [first] = entries;
    return first ? [{ ...annotation, lineNumber: first.endLine, metadata: { entries } }] : [];
  });
}

/** Changes are sorted and use positions from before the edit. Null when the range was deleted. */
function mapRangeThroughChanges(
  range: { startLine: number; endLine: number },
  changes: ReadonlyArray<TextChange>,
  contentsBefore: string,
): { startLine: number; endLine: number } | null {
  const first = range.startLine - 1;
  const last = range.endLine - 1;
  let startLine = range.startLine;
  let endLine = range.endLine;
  for (const { range: replaced, text } of changes) {
    const { start, end } = replaced;
    if (start.line > last) break;
    const lineDelta = text.split("\n").length - 1 - (end.line - start.line);
    if (lineDelta === 0 && start.line === end.line) continue;

    // A whole-line replacement ends at the start of the next line, which it does not touch.
    const endLineIndex = end.character === 0 && text.endsWith("\n") ? end.line - 1 : end.line;
    const deletesPastEnd = endLineIndex > last;
    const beginsBeforeRange = start.line < first;
    if (text === "" && beginsBeforeRange && (deletesPastEnd || endsLine(end, last, contentsBefore)))
      return null;

    const isInsertion = start.line === end.line && start.character === end.character;
    if (beginsBeforeRange || (isInsertion && start.line === first && start.character === 0)) {
      // The range starts at its first surviving line, or after a replacement that swallowed it.
      startLine += lineDelta + Math.max(0, end.line - first);
    }
    // Lines added after the last commented character stay out of the comment.
    if (deletesPastEnd) endLine += start.line - last;
    else if (!endsLine(start, last, contentsBefore)) endLine += lineDelta;
  }
  return { startLine, endLine: Math.max(startLine, endLine) };
}

function endsLine(position: TextChange["range"]["start"], line: number, contents: string): boolean {
  if (position.line !== line) return false;
  const [text = ""] = fileLineRange(contents, line + 1, line + 1);
  return position.character >= text.length;
}

/**
 * The composer draft's comments on this file. Quotes have no text and are never shown inline.
 * A comment whose code moved or changed is left out: once annotated, the next edit would replace
 * the code it quotes with whatever is on its lines now.
 */
export function restoreFileCommentAnnotations(
  reviewComments: ReadonlyArray<ReviewCommentContext>,
  relativePath: string,
  contents: string,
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
  return Array.from(entriesByLine, ([lineNumber, entries]) => ({
    lineNumber,
    metadata: { entries },
  }));
}

/** Drafts and the comments still in the prompt; sent or removed ones are not shown or re-added. */
export function promptFileCommentEntries(
  entries: ReadonlyArray<FileCommentAnnotationEntry>,
  promptCommentIds: ReadonlySet<string>,
): FileCommentAnnotationEntry[] {
  return entries.filter((entry) => entry.kind === "draft" || promptCommentIds.has(entry.id));
}
