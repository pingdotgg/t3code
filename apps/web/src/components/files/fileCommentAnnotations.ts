import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import type { EditorChange } from "@pierre/diffs/edit";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { fileReviewCommentMatches, type ReviewCommentContext } from "~/reviewCommentContext";

export interface FileCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  /** Resolved composer draft key owning a saved comment; omitted for open drafts. */
  targetKey?: string | undefined;
  startLine: number;
  endLine: number;
  text: string;
}

export interface FileCommentAnnotationGroup {
  entries: FileCommentAnnotationEntry[];
}

export type FileCommentLineAnnotation = LineAnnotation<FileCommentAnnotationGroup>;

function commentIdentityKey(entry: Pick<FileCommentAnnotationEntry, "id" | "targetKey">): string {
  return entry.targetKey === undefined
    ? `comment:${entry.id}`
    : `comment:${JSON.stringify([entry.targetKey, entry.id])}`;
}

function annotationEntryKey(
  entry: Pick<FileCommentAnnotationEntry, "id" | "kind" | "targetKey">,
): string {
  return entry.kind === "draft" ? `draft:${entry.id}` : commentIdentityKey(entry);
}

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
      metadata.entries.map((entry) => [annotationEntryKey(entry), entry] as const),
    ),
  );
  const edits = lineEdits(changes, editedText);
  // Pierre keys annotations by index, so merging or dropping one would remount an open draft
  // after it and lose the typed text.
  const hasDraft = current.some(({ metadata }) =>
    metadata.entries.some((entry) => entry.kind === "draft"),
  );
  const diverged: FileCommentAnnotationEntry[] = [];
  const mapped: FileCommentLineAnnotation[] = [];
  for (const annotation of current) {
    let { lineNumber } = annotation;
    const entries = annotation.metadata.entries.flatMap((entry) => {
      const key = annotationEntryKey(entry);
      const draftKey = entry.kind === "comment" ? `draft:${entry.id}` : null;
      const savedKey = saved.has(key)
        ? key
        : draftKey !== null && saved.has(draftKey)
          ? draftKey
          : null;
      const savedEntry = savedKey !== null ? saved.get(savedKey)! : entry;
      if (savedKey !== null) saved.delete(savedKey);
      if (savedEntry !== entry) {
        const { startLine, endLine } = savedEntry;
        const unchanged =
          savedEntry.kind === entry.kind &&
          savedEntry.targetKey === entry.targetKey &&
          savedEntry.text === entry.text;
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
    if (entries.length === 0) {
      if (hasDraft) mapped.push({ lineNumber, metadata: { entries } });
      continue;
    }
    // Keep any open draft in its existing slot index so Pierre does not remount its textarea.
    const primaryLine =
      entries.find((entry) => entry.kind === "draft")?.endLine ?? entries[0]!.endLine;
    const kept: FileCommentAnnotationEntry[] = [];
    for (const entry of entries) {
      if (entry.endLine === primaryLine) kept.push(entry);
      else diverged.push(entry);
    }
    mapped.push({ lineNumber: primaryLine, metadata: { entries: kept } });
  }
  const appendEntriesByLine = (extra: ReadonlyArray<FileCommentAnnotationEntry>) => {
    for (const entry of extra) {
      const existing = mapped.find((annotation) => annotation.lineNumber === entry.endLine);
      if (existing) existing.metadata.entries.push(entry);
      else mapped.push({ lineNumber: entry.endLine, metadata: { entries: [entry] } });
    }
  };
  appendEntriesByLine(diverged);
  const restoredEntries = editorAnnotations.flatMap(({ metadata }) =>
    metadata.entries.filter((entry) => {
      const key = annotationEntryKey(entry);
      if (!saved.has(key)) return false;
      saved.delete(key);
      return true;
    }),
  );
  appendEntriesByLine(restoredEntries);
  return mapped;
}

/**
 * Removes entries that fail `predicate`. While an open draft remains, empty group slots are kept
 * in place so Pierre does not shift later group indices and remount the draft textarea.
 */
export function filterFileCommentAnnotations(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
  predicate: (entry: FileCommentAnnotationEntry) => boolean,
): FileCommentLineAnnotation[] {
  let changed = false;
  const filtered = annotations.map((annotation) => {
    const entries = annotation.metadata.entries.filter(predicate);
    if (entries.length === annotation.metadata.entries.length) return annotation;
    changed = true;
    return { ...annotation, metadata: { entries } };
  });
  const hasDraft = filtered.some(({ metadata }) =>
    metadata.entries.some((entry) => entry.kind === "draft"),
  );
  if (!changed && (hasDraft || filtered.every(({ metadata }) => metadata.entries.length > 0))) {
    return annotations as FileCommentLineAnnotation[];
  }
  return hasDraft ? filtered : filtered.filter(({ metadata }) => metadata.entries.length > 0);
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
 * A comment whose code moved or changed is left out: once annotated, the next edit would replace
 * the code it quotes with whatever is on its lines now.
 */
export function restoreFileCommentAnnotations(
  reviewComments: ReadonlyArray<ReviewCommentContext>,
  relativePath: string,
  contents: string,
  targetKey?: string,
): FileCommentLineAnnotation[] {
  const entriesByLine = new Map<number, FileCommentAnnotationEntry[]>();
  for (const comment of reviewComments) {
    if (comment.sectionId !== `file:${relativePath}` || comment.text.length === 0) continue;
    if (!fileReviewCommentMatches(comment, contents)) continue;
    const endLine = comment.endIndex + 1;
    const entry: FileCommentAnnotationEntry = {
      id: comment.id,
      kind: "comment",
      ...(targetKey !== undefined ? { targetKey } : {}),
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

/** Restores annotations across every live composer draft belonging to the open thread. */
export function restoreThreadFileCommentAnnotations(
  reviewCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>,
  relativePath: string,
  contents: string,
): FileCommentLineAnnotation[] {
  let result: FileCommentLineAnnotation[] = [];
  for (const [targetKey, reviewComments] of Object.entries(reviewCommentsByTarget)) {
    result = syncFileCommentAnnotations(result, reviewComments, relativePath, contents, targetKey);
  }
  return result;
}

/**
 * Adds newly arrived draft comments for this file without changing existing entries' indices
 * (which would remount an open draft form) or overwriting remapped line positions already
 * tracked by the editor.
 */
export function syncFileCommentAnnotations(
  current: FileCommentLineAnnotation[],
  reviewComments: ReadonlyArray<ReviewCommentContext>,
  relativePath: string,
  contents: string,
  targetKey?: string,
): FileCommentLineAnnotation[] {
  const existingKeys = new Set(
    current.flatMap(({ metadata }) =>
      metadata.entries
        .filter((entry) => entry.kind === "comment")
        .map((entry) => commentIdentityKey(entry)),
    ),
  );
  const added = restoreFileCommentAnnotations(
    reviewComments.filter(
      (comment) => !existingKeys.has(commentIdentityKey({ id: comment.id, targetKey })),
    ),
    relativePath,
    contents,
    targetKey,
  );
  if (added.length === 0) return current;
  const next = current.map((annotation) => ({
    ...annotation,
    metadata: { entries: [...annotation.metadata.entries] },
  }));
  for (const annotation of added) {
    const existing = next.find(({ lineNumber }) => lineNumber === annotation.lineNumber);
    if (existing) existing.metadata.entries.push(...annotation.metadata.entries);
    else next.push(annotation);
  }
  return next;
}

/**
 * Keeps live inactive-target comments and pending/active sent comments tracked across target
 * switches while dropping cancelled or discarded inactive-target comments so they cannot bypass
 * `fileReviewCommentMatches` on reopen.
 */
export function reconcileThreadFileCommentAnnotations(input: {
  readonly current: FileCommentLineAnnotation[];
  readonly previousActiveTargetKey: string;
  readonly activeTargetKey: string;
  readonly liveCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>;
  readonly sendingCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>;
  readonly relativePath: string;
  readonly contents: string;
}): FileCommentLineAnnotation[] {
  const targetChanged = input.previousActiveTargetKey !== input.activeTargetKey;
  const fileSectionId = `file:${input.relativePath}`;
  const liveCommentMapByTarget = new Map<string, Map<string, ReviewCommentContext>>();
  for (const [targetKey, comments] of Object.entries(input.liveCommentsByTarget)) {
    const byId = new Map<string, ReviewCommentContext>();
    for (const comment of comments) {
      if (comment.sectionId === fileSectionId && comment.text.length > 0) {
        byId.set(comment.id, comment);
      }
    }
    if (byId.size > 0) liveCommentMapByTarget.set(targetKey, byId);
  }
  const sendingIdsByTarget = new Map<string, Set<string>>();
  for (const [targetKey, comments] of Object.entries(input.sendingCommentsByTarget)) {
    const ids = new Set<string>();
    for (const comment of comments) {
      if (comment.sectionId === fileSectionId && comment.text.length > 0) {
        ids.add(comment.id);
      }
    }
    if (ids.size > 0) sendingIdsByTarget.set(targetKey, ids);
  }

  const existingCommentKeys = new Set(
    input.current.flatMap(({ metadata }) =>
      metadata.entries
        .filter((entry) => entry.kind === "comment")
        .map((entry) => commentIdentityKey(entry)),
    ),
  );
  const activeLiveComments = liveCommentMapByTarget.get(input.activeTargetKey);

  let mutated = false;
  const updated = input.current.map((annotation) => {
    let groupChanged = false;
    const entries: FileCommentAnnotationEntry[] = [];
    for (const entry of annotation.metadata.entries) {
      if (entry.kind === "draft") {
        entries.push(entry);
        continue;
      }
      const ownerKey = entry.targetKey;
      const ownerLiveComment =
        ownerKey === undefined ? undefined : liveCommentMapByTarget.get(ownerKey)?.get(entry.id);
      if (ownerLiveComment !== undefined) {
        const needsStoreSync =
          ownerLiveComment.startIndex !== entry.startLine - 1 ||
          ownerLiveComment.endIndex !== entry.endLine - 1 ||
          !fileReviewCommentMatches(ownerLiveComment, input.contents);
        if (needsStoreSync || ownerLiveComment.text !== entry.text) groupChanged = true;
        entries.push(
          ownerLiveComment.text === entry.text ? entry : { ...entry, text: ownerLiveComment.text },
        );
        continue;
      }
      if (
        targetChanged &&
        ownerKey === input.previousActiveTargetKey &&
        activeLiveComments?.has(entry.id) &&
        !existingCommentKeys.has(
          commentIdentityKey({ id: entry.id, targetKey: input.activeTargetKey }),
        )
      ) {
        const claimed = activeLiveComments.get(entry.id)!;
        const nextEntry: FileCommentAnnotationEntry = {
          ...entry,
          targetKey: input.activeTargetKey,
          text: claimed.text,
        };
        existingCommentKeys.add(commentIdentityKey(nextEntry));
        entries.push(nextEntry);
        groupChanged = true;
        continue;
      }
      if (
        (ownerKey !== undefined && sendingIdsByTarget.get(ownerKey)?.has(entry.id)) ||
        ownerKey === input.activeTargetKey
      ) {
        entries.push(entry);
        continue;
      }
      groupChanged = true;
    }
    if (!groupChanged) return annotation;
    mutated = true;
    return { ...annotation, metadata: { entries } };
  });

  const hasDraft = updated.some(({ metadata }) =>
    metadata.entries.some((entry) => entry.kind === "draft"),
  );
  let next: FileCommentLineAnnotation[];
  if (!mutated && (hasDraft || updated.every(({ metadata }) => metadata.entries.length > 0))) {
    next = input.current;
  } else {
    next = hasDraft ? updated : updated.filter(({ metadata }) => metadata.entries.length > 0);
  }

  for (const [targetKey, comments] of Object.entries(input.liveCommentsByTarget)) {
    next = syncFileCommentAnnotations(
      next,
      comments,
      input.relativePath,
      input.contents,
      targetKey,
    );
  }
  return next;
}

/** Drafts and the active target's comments still in the prompt; inactive or sent ones stay hidden. */
export function promptFileCommentEntries(
  entries: ReadonlyArray<FileCommentAnnotationEntry>,
  promptCommentIds: ReadonlySet<string>,
  activeTargetKey?: string,
): FileCommentAnnotationEntry[] {
  return entries.filter(
    (entry) =>
      entry.kind === "draft" ||
      ((activeTargetKey === undefined || entry.targetKey === activeTargetKey) &&
        promptCommentIds.has(entry.id)),
  );
}
