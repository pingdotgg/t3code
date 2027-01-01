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
  /** Monotonic open-session token for queued-edit comments so cancel+reopen rejects pre-cancel undo history. */
  queuedEditSession?: number | undefined;
  startLine: number;
  endLine: number;
  text: string;
}

export interface QueuedEditSessionState {
  readonly nextSession: number;
  readonly activeSessions: ReadonlyMap<string, number>;
}

export const INITIAL_QUEUED_EDIT_SESSION_STATE: QueuedEditSessionState = {
  nextSession: 1,
  activeSessions: new Map(),
};

export function syncQueuedEditSessions(
  previous: QueuedEditSessionState,
  activeTargetKey: string,
  liveCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>,
  sendingCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>,
  isQueuedEditTarget: (targetKey: string) => boolean,
): QueuedEditSessionState {
  const currentTargets = new Set<string>();
  if (isQueuedEditTarget(activeTargetKey)) {
    currentTargets.add(activeTargetKey);
  }
  for (const targetKey of Object.keys(liveCommentsByTarget)) {
    if (isQueuedEditTarget(targetKey)) currentTargets.add(targetKey);
  }
  for (const targetKey of Object.keys(sendingCommentsByTarget)) {
    if (isQueuedEditTarget(targetKey)) currentTargets.add(targetKey);
  }
  if (
    currentTargets.size === previous.activeSessions.size &&
    [...currentTargets].every((targetKey) => previous.activeSessions.has(targetKey))
  ) {
    return previous;
  }
  let nextSession = previous.nextSession;
  const activeSessions = new Map<string, number>();
  for (const targetKey of currentTargets) {
    const existing = previous.activeSessions.get(targetKey);
    if (existing !== undefined) {
      activeSessions.set(targetKey, existing);
    } else {
      activeSessions.set(targetKey, nextSession);
      nextSession += 1;
    }
  }
  return { nextSession, activeSessions };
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

function hasStaleQueuedSession(
  candidate: FileCommentAnnotationEntry,
  entry: FileCommentAnnotationEntry,
): boolean {
  return (
    candidate.queuedEditSession !== undefined &&
    candidate.queuedEditSession !== entry.queuedEditSession
  );
}

function withEntryOwnership(
  entry: FileCommentAnnotationEntry,
  targetKey: string,
  text: string,
  queuedEditSession?: number,
): FileCommentAnnotationEntry {
  const { queuedEditSession: _previousSession, ...baseEntry } = entry;
  return {
    ...baseEntry,
    targetKey,
    ...(queuedEditSession !== undefined ? { queuedEditSession } : {}),
    text,
  };
}

/**
 * Moves the `current` comments through an edit. The editor hands back the current entries, except
 * on undo: then they are the ones it saved before the edit.
 */
export function remapFileCommentAnnotations(
  editorAnnotations: ReadonlyArray<FileCommentLineAnnotation>,
  current: ReadonlyArray<FileCommentLineAnnotation>,
  changes: ReadonlyArray<TextChange>,
  editedText: EditedText,
  resolveRestoredComment?: (entry: FileCommentAnnotationEntry) => FileCommentAnnotationEntry | null,
  options?: { readonly isUndo?: boolean },
): FileCommentLineAnnotation[] {
  const isUndo = options?.isUndo;
  const saved = new Map(
    editorAnnotations.flatMap(({ lineNumber, metadata }) =>
      metadata.entries.map((entry) => [annotationEntryKey(entry), { entry, lineNumber }] as const),
    ),
  );
  const currentKeys = new Set(
    current.flatMap(({ metadata }) => metadata.entries.map((entry) => annotationEntryKey(entry))),
  );
  const findSavedKey = (entry: FileCommentAnnotationEntry): string | null => {
    const key = annotationEntryKey(entry);
    const exact = saved.get(key);
    if (exact !== undefined) {
      return hasStaleQueuedSession(exact.entry, entry) ? null : key;
    }
    if (entry.kind !== "comment") return null;
    for (const [candidateKey, candidate] of saved) {
      if (
        candidate.entry.kind === "comment" &&
        candidate.entry.id === entry.id &&
        !currentKeys.has(candidateKey) &&
        !hasStaleQueuedSession(candidate.entry, entry)
      ) {
        return candidateKey;
      }
    }
    const draftKey = `draft:${entry.id}`;
    return saved.has(draftKey) && !currentKeys.has(draftKey) ? draftKey : null;
  };
  const edits = lineEdits(changes, editedText);
  // Pierre keys annotations by index, so merging or dropping one would remount an open draft
  // after it and lose the typed text.
  const hasDraft = current.some(({ metadata }) =>
    metadata.entries.some((entry) => entry.kind === "draft"),
  );
  const diverged: FileCommentAnnotationEntry[] = [];
  const mapped: FileCommentLineAnnotation[] = [];
  const mappedCommentKeys = new Set<string>();
  const trackMapped = (entry: FileCommentAnnotationEntry) => {
    if (entry.kind === "comment") mappedCommentKeys.add(commentIdentityKey(entry));
  };
  for (const annotation of current) {
    let { lineNumber } = annotation;
    const entries = annotation.metadata.entries.flatMap((entry) => {
      const savedKey = findSavedKey(entry);
      const savedRecord = savedKey !== null ? saved.get(savedKey) : undefined;
      if (savedKey !== null) saved.delete(savedKey);
      const shouldRestoreSaved =
        savedRecord !== undefined &&
        (isUndo === true ||
          (isUndo === undefined &&
            savedRecord.entry !== entry &&
            savedRecord.lineNumber === savedRecord.entry.endLine));
      if (shouldRestoreSaved) {
        const savedEntry = savedRecord.entry;
        const { startLine, endLine } = savedEntry;
        const unchanged =
          savedEntry.kind === entry.kind &&
          savedEntry.targetKey === entry.targetKey &&
          savedEntry.queuedEditSession === entry.queuedEditSession &&
          savedEntry.text === entry.text;
        const restored = unchanged ? savedEntry : { ...entry, startLine, endLine };
        trackMapped(restored);
        return [restored];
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
      trackMapped(next);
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
  if (isUndo !== false) {
    const restoredEntries: FileCommentAnnotationEntry[] = [];
    for (const { metadata } of editorAnnotations) {
      for (const entry of metadata.entries) {
        const key = annotationEntryKey(entry);
        if (!saved.has(key)) continue;
        saved.delete(key);
        // Open draft forms live only in `current`; never resurrect them from undo history.
        if (entry.kind !== "comment") continue;
        const resolved = resolveRestoredComment ? resolveRestoredComment(entry) : entry;
        if (resolved === null || resolved.kind !== "comment") continue;
        const resolvedKey = commentIdentityKey(resolved);
        if (mappedCommentKeys.has(resolvedKey)) continue;
        mappedCommentKeys.add(resolvedKey);
        restoredEntries.push(resolved);
      }
    }
    appendEntriesByLine(restoredEntries);
  }
  return mapped;
}

/**
 * Drops empty annotation groups unless an open draft remains (Pierre keys annotations by index,
 * so removing an earlier slot while a draft is open would remount the draft textarea).
 */
export function compactFileCommentAnnotations(
  annotations: FileCommentLineAnnotation[],
  fallback?: ReadonlyArray<FileCommentLineAnnotation>,
  mutated = true,
): FileCommentLineAnnotation[] {
  const hasDraft = annotations.some(({ metadata }) =>
    metadata.entries.some((entry) => entry.kind === "draft"),
  );
  if (
    !mutated &&
    fallback !== undefined &&
    (hasDraft || annotations.every(({ metadata }) => metadata.entries.length > 0))
  ) {
    return fallback as FileCommentLineAnnotation[];
  }
  return hasDraft ? annotations : annotations.filter(({ metadata }) => metadata.entries.length > 0);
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
  return compactFileCommentAnnotations(filtered, annotations, changed);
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
  queuedEditSession?: number,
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
      ...(queuedEditSession !== undefined ? { queuedEditSession } : {}),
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

function indexFileCommentsByTarget(
  commentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>,
  relativePath: string,
): Map<string, Map<string, ReviewCommentContext>> {
  const fileSectionId = `file:${relativePath}`;
  const indexed = new Map<string, Map<string, ReviewCommentContext>>();
  for (const [targetKey, comments] of Object.entries(commentsByTarget)) {
    const byId = new Map<string, ReviewCommentContext>();
    for (const comment of comments) {
      if (comment.sectionId === fileSectionId && comment.text.length > 0) {
        byId.set(comment.id, comment);
      }
    }
    if (byId.size > 0) indexed.set(targetKey, byId);
  }
  return indexed;
}

function findLiveCommentTarget(
  liveByTarget: ReadonlyMap<string, ReadonlyMap<string, ReviewCommentContext>>,
  activeTargetKey: string,
  commentId: string,
): { targetKey: string; comment: ReviewCommentContext } | null {
  const activeComment = liveByTarget.get(activeTargetKey)?.get(commentId);
  if (activeComment !== undefined) {
    return { targetKey: activeTargetKey, comment: activeComment };
  }
  for (const [targetKey, byId] of liveByTarget) {
    const comment = byId.get(commentId);
    if (comment !== undefined) return { targetKey, comment };
  }
  return null;
}

function syncThreadFileCommentAnnotations(
  current: FileCommentLineAnnotation[],
  reviewCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>,
  relativePath: string,
  contents: string,
  queuedEditSessions?: ReadonlyMap<string, number>,
): FileCommentLineAnnotation[] {
  let result = current;
  for (const [targetKey, reviewComments] of Object.entries(reviewCommentsByTarget)) {
    result = syncFileCommentAnnotations(
      result,
      reviewComments,
      relativePath,
      contents,
      targetKey,
      queuedEditSessions?.get(targetKey),
    );
  }
  return result;
}

/** Restores annotations across every live composer draft belonging to the open thread. */
export function restoreThreadFileCommentAnnotations(
  reviewCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>,
  relativePath: string,
  contents: string,
  queuedEditSessions?: ReadonlyMap<string, number>,
): FileCommentLineAnnotation[] {
  return syncThreadFileCommentAnnotations(
    [],
    reviewCommentsByTarget,
    relativePath,
    contents,
    queuedEditSessions,
  );
}

/**
 * Resolves a comment restored from editor undo history against live/sending drafts and tracked
 * sent comments so undo never resurrects cancelled queued-edit comments and transfers restored
 * sent comments cleanly when their live owner has moved to a queued edit.
 */
export function createRestoredFileCommentResolver(input: {
  readonly activeTargetKey: string;
  readonly liveCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>;
  readonly sendingCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>;
  readonly sentCommentIds: ReadonlySet<string>;
  readonly queuedEditSessions?: ReadonlyMap<string, number>;
  readonly relativePath: string;
  readonly isQueuedEditTarget: (targetKey: string) => boolean;
}): (entry: FileCommentAnnotationEntry) => FileCommentAnnotationEntry | null {
  const liveByTarget = indexFileCommentsByTarget(input.liveCommentsByTarget, input.relativePath);
  const sendingByTarget = indexFileCommentsByTarget(
    input.sendingCommentsByTarget,
    input.relativePath,
  );
  return (entry) => {
    if (entry.kind !== "comment") return null;
    const ownerKey = entry.targetKey;
    if (ownerKey !== undefined) {
      const isQueuedOwner = input.isQueuedEditTarget(ownerKey);
      const currentSession = input.queuedEditSessions?.get(ownerKey);
      const sessionValid =
        !isQueuedOwner ||
        input.queuedEditSessions === undefined ||
        (currentSession !== undefined && entry.queuedEditSession === currentSession);
      if (sessionValid) {
        const ownerLive = liveByTarget.get(ownerKey)?.get(entry.id);
        if (ownerLive !== undefined) {
          return ownerLive.text === entry.text ? entry : { ...entry, text: ownerLive.text };
        }
        if (sendingByTarget.get(ownerKey)?.has(entry.id)) {
          return entry;
        }
      }
    }
    if (ownerKey === undefined || !input.isQueuedEditTarget(ownerKey)) {
      const liveTarget = findLiveCommentTarget(liveByTarget, input.activeTargetKey, entry.id);
      if (liveTarget !== null) {
        return withEntryOwnership(
          entry,
          liveTarget.targetKey,
          liveTarget.comment.text,
          input.queuedEditSessions?.get(liveTarget.targetKey),
        );
      }
    }
    return input.sentCommentIds.has(entry.id) ? entry : null;
  };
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
  queuedEditSession?: number,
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
    queuedEditSession,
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

export interface ReconcileThreadFileCommentAnnotationsResult {
  readonly annotations: FileCommentLineAnnotation[];
  readonly sentCommentIds: ReadonlySet<string>;
}

/**
 * Keeps live inactive-target comments and tracked sent comments across target switches while
 * dropping cancelled or discarded queued-edit comments so they cannot bypass
 * `fileReviewCommentMatches` on reopen.
 */
export function reconcileThreadFileCommentAnnotations(input: {
  readonly current: FileCommentLineAnnotation[];
  readonly activeTargetKey: string;
  readonly liveCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>;
  readonly sendingCommentsByTarget: Readonly<Record<string, ReadonlyArray<ReviewCommentContext>>>;
  readonly sentCommentIds: ReadonlySet<string>;
  readonly queuedEditSessions?: ReadonlyMap<string, number>;
  readonly relativePath: string;
  readonly contents: string;
  readonly isQueuedEditTarget: (targetKey: string) => boolean;
}): ReconcileThreadFileCommentAnnotationsResult {
  const liveCommentMapByTarget = indexFileCommentsByTarget(
    input.liveCommentsByTarget,
    input.relativePath,
  );
  const sendingCommentMapByTarget = indexFileCommentsByTarget(
    input.sendingCommentsByTarget,
    input.relativePath,
  );

  let nextSentCommentIds: Set<string> | null = null;
  const ensureSentIds = () => {
    if (nextSentCommentIds === null) {
      nextSentCommentIds = new Set(input.sentCommentIds);
    }
    return nextSentCommentIds;
  };
  const markSent = (id: string) => {
    if (!(nextSentCommentIds ?? input.sentCommentIds).has(id)) {
      ensureSentIds().add(id);
    }
  };
  const unmarkSent = (id: string) => {
    if ((nextSentCommentIds ?? input.sentCommentIds).has(id)) {
      ensureSentIds().delete(id);
    }
  };

  for (const byId of liveCommentMapByTarget.values()) {
    for (const id of byId.keys()) {
      unmarkSent(id);
    }
  }

  const existingCommentKeys = new Set(
    input.current.flatMap(({ metadata }) =>
      metadata.entries
        .filter((entry) => entry.kind === "comment")
        .map((entry) => commentIdentityKey(entry)),
    ),
  );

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
        // Clone the group when store positions/quotes lag behind the editor so the new
        // `lineAnnotations` identity triggers post-render store reconciliation.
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
      const isSending =
        ownerKey !== undefined && sendingCommentMapByTarget.get(ownerKey)?.has(entry.id) === true;
      const isTrackedSent =
        isSending ||
        ownerKey === undefined ||
        !input.isQueuedEditTarget(ownerKey) ||
        input.sentCommentIds.has(entry.id);
      if (isTrackedSent) {
        const reclaimedTarget = findLiveCommentTarget(
          liveCommentMapByTarget,
          input.activeTargetKey,
          entry.id,
        );
        if (reclaimedTarget !== null) {
          if (
            !existingCommentKeys.has(
              commentIdentityKey({ id: entry.id, targetKey: reclaimedTarget.targetKey }),
            )
          ) {
            const nextEntry = withEntryOwnership(
              entry,
              reclaimedTarget.targetKey,
              reclaimedTarget.comment.text,
              input.queuedEditSessions?.get(reclaimedTarget.targetKey),
            );
            existingCommentKeys.add(commentIdentityKey(nextEntry));
            entries.push(nextEntry);
          }
          groupChanged = true;
          continue;
        }
        markSent(entry.id);
        entries.push(entry);
        continue;
      }
      groupChanged = true;
    }
    if (!groupChanged) return annotation;
    mutated = true;
    return { ...annotation, metadata: { entries } };
  });

  const compacted = compactFileCommentAnnotations(updated, input.current, mutated);
  const annotations = syncThreadFileCommentAnnotations(
    compacted,
    input.liveCommentsByTarget,
    input.relativePath,
    input.contents,
    input.queuedEditSessions,
  );
  return {
    annotations,
    sentCommentIds: nextSentCommentIds ?? input.sentCommentIds,
  };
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
