import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import type { EditorChange } from "@pierre/diffs/edit";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { fileReviewCommentMatches, type ReviewCommentContext } from "~/reviewCommentContext";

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

export function remapFileCommentAnnotations(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
  changes: ReadonlyArray<Pick<EditorChange, "range" | "text">> = [],
): FileCommentLineAnnotation[] {
  return annotations.map((annotation) => ({
    ...annotation,
    metadata: {
      entries: annotation.metadata.entries.map((entry) => {
        if (changes.length > 0) {
          const startLine = mapCommentLineThroughChanges(entry.startLine, true, changes);
          const endLine = mapCommentLineThroughChanges(entry.endLine, false, changes);
          return { ...entry, startLine, endLine };
        }
        const lineCount = entry.endLine - entry.startLine;
        return {
          ...entry,
          endLine: annotation.lineNumber,
          startLine: Math.max(1, annotation.lineNumber - lineCount),
        };
      }),
    },
  }));
}

function mapCommentLineThroughChanges(
  line: number,
  isStart: boolean,
  changes: ReadonlyArray<Pick<EditorChange, "range" | "text">>,
): number {
  const lineIndex = line - 1;
  let shift = 0;
  for (const change of changes) {
    const startLine = change.range.start.line;
    const endLine = change.range.end.line;
    const insertedLines = change.text.split("\n").length - 1;
    const lineDelta = insertedLines - (endLine - startLine);
    if (lineIndex < startLine) break;
    if (startLine === endLine) {
      if (
        lineIndex > startLine ||
        (!isStart && lineIndex === startLine) ||
        (isStart && lineIndex === startLine && change.range.start.character === 0)
      ) {
        shift += insertedLines;
      }
      continue;
    }
    if (lineIndex > endLine || (lineIndex === endLine && change.range.end.character === 0)) {
      shift += lineDelta;
      continue;
    }
    return startLine + 1 + Math.min(lineIndex - startLine, insertedLines) + shift;
  }
  return line + shift;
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
