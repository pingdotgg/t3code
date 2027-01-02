import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import {
  lineEdits,
  mapRangeThroughEdits,
  type EditedText,
  type TextChange,
} from "@t3tools/shared/fileCommentRanges";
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
