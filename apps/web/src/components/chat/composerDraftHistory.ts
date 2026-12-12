import { closeHistory, history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import type { Schema } from "@tiptap/pm/model";
import { EditorState, type Plugin, Selection } from "@tiptap/pm/state";

import { collapseDetachedMarkdownSource } from "../../composer-markdown-source";
import { COMPOSER_UNDO_GROUP_DELAY } from "../../composer-undo-grouping";

export type ComposerEditorMode = "rich" | "plain" | "literal";

const MAX_CACHED_COMPOSER_DRAFTS = 20;

const QUESTION_ANSWER_SUFFIX = "\u0000answer";

interface CachedDraftPayloads {
  readonly value: unknown;
  readonly clear: () => void;
}

interface CachedComposerDraftEntry {
  editorState: EditorState | null;
  mode: ComposerEditorMode | null;
  retained: CachedDraftPayloads | null;
}

interface HistorySnapshot {
  readonly doc: Record<string, unknown>;
  readonly selection: Record<string, unknown>;
}

const draftHistoryByKey = new Map<string, CachedComposerDraftEntry>();

function touchEntry(key: string, entry: CachedComposerDraftEntry): void {
  draftHistoryByKey.delete(key);
  draftHistoryByKey.set(key, entry);
}

function evictOverflowEntries(): void {
  while (draftHistoryByKey.size > MAX_CACHED_COMPOSER_DRAFTS) {
    const oldest = draftHistoryByKey.entries().next();
    if (oldest.done) break;
    const [key, entry] = oldest.value;
    entry.retained?.clear();
    draftHistoryByKey.delete(key);
  }
}

function hasComposerHistory(state: EditorState): boolean {
  return undoDepth(state) > 0 || redoDepth(state) > 0;
}

function snapshotOf(state: EditorState): HistorySnapshot {
  return {
    doc: state.doc.toJSON() as Record<string, unknown>,
    selection: state.selection.toJSON() as Record<string, unknown>,
  };
}

function applySnapshotSelection(state: EditorState, snapshot: HistorySnapshot): EditorState {
  try {
    const selection = Selection.fromJSON(state.doc, snapshot.selection);
    return state.apply(state.tr.setSelection(selection));
  } catch {
    return state.apply(state.tr.setSelection(Selection.atEnd(state.doc)));
  }
}

/**
 * Rebuilds a saved ProseMirror history stack onto a new editor schema after remounting
 * (for example, switching between a new-thread draft and an existing thread).
 */
function rehydrateEditorState(
  savedState: EditorState,
  targetSchema: Schema,
  targetPlugins: readonly Plugin[],
): EditorState | null {
  const cleanState = collapseDetachedMarkdownSource(savedState);
  const past: HistorySnapshot[] = [];
  const future: HistorySnapshot[] = [];

  let cursor = cleanState;
  const maxUndo = undoDepth(cursor);
  for (let step = 0; step < maxUndo && undoDepth(cursor) > 0; step += 1) {
    let next: EditorState | null = null;
    const applied = undo(cursor, (tr) => {
      next = cursor.apply(tr);
    });
    if (!applied || !next) break;
    cursor = next;
    past.push(snapshotOf(cursor));
  }

  cursor = cleanState;
  const maxRedo = redoDepth(cursor);
  for (let step = 0; step < maxRedo && redoDepth(cursor) > 0; step += 1) {
    let next: EditorState | null = null;
    const applied = redo(cursor, (tr) => {
      next = cursor.apply(tr);
    });
    if (!applied || !next) break;
    cursor = next;
    future.push(snapshotOf(cursor));
  }

  const timeline = [...past.reverse(), snapshotOf(cleanState), ...future];
  const [first, ...rest] = timeline;
  if (!first || rest.length === 0) return null;

  try {
    let replayed = EditorState.create({
      doc: targetSchema.nodeFromJSON(first.doc),
      plugins: [history({ newGroupDelay: COMPOSER_UNDO_GROUP_DELAY })],
    });
    replayed = applySnapshotSelection(replayed, first);

    let replayedFutureSteps = 0;
    const futureStartIndex = past.length;
    for (let index = 0; index < rest.length; index += 1) {
      const entry = rest[index]!;
      const nextDoc = targetSchema.nodeFromJSON(entry.doc);
      if (!replayed.doc.eq(nextDoc)) {
        const tr = closeHistory(
          replayed.tr.replaceWith(0, replayed.doc.content.size, nextDoc.content),
        );
        replayed = replayed.apply(tr);
        if (index >= futureStartIndex) replayedFutureSteps += 1;
      }
      replayed = applySnapshotSelection(replayed, entry);
    }

    // Undo through the editor's own plugins, so state such as the markdown source's
    // detached mode comes back as a live undo leaves it, and normalizing keeps redo.
    replayed = replayed.reconfigure({ plugins: targetPlugins });
    for (let step = 0; step < replayedFutureSteps; step += 1) {
      let next: EditorState | null = null;
      const applied = undo(replayed, (tr) => {
        next = replayed.apply(tr);
      });
      if (!applied || !next) break;
      replayed = next;
    }

    return replayed;
  } catch {
    return null;
  }
}

export function getOrCreateComposerDraftPayloads<T>(
  draftKey: string,
  create: () => T,
  clear: (payloads: T) => void,
): T {
  const existing = draftHistoryByKey.get(draftKey);
  if (existing?.retained) {
    touchEntry(draftKey, existing);
    return existing.retained.value as T;
  }
  const payloads = create();
  const entry: CachedComposerDraftEntry = existing ?? {
    editorState: null,
    mode: null,
    retained: null,
  };
  entry.retained = { value: payloads, clear: () => clear(payloads) };
  touchEntry(draftKey, entry);
  evictOverflowEntries();
  return payloads;
}

function deleteEntry(key: string): void {
  const entry = draftHistoryByKey.get(key);
  if (!entry) return;
  entry.retained?.clear();
  draftHistoryByKey.delete(key);
}

export function saveComposerDraftEditorState(
  draftKey: string,
  state: EditorState,
  mode: ComposerEditorMode,
): void {
  if (draftKey.length === 0) return;
  if (!hasComposerHistory(state)) {
    deleteEntry(draftKey);
    return;
  }
  const entry: CachedComposerDraftEntry = draftHistoryByKey.get(draftKey) ?? {
    editorState: null,
    mode: null,
    retained: null,
  };
  entry.editorState = state;
  entry.mode = mode;
  touchEntry(draftKey, entry);
  evictOverflowEntries();
}

export function restoreComposerDraftEditorState(input: {
  draftKey: string;
  mode: ComposerEditorMode;
  expectedValue: string;
  serialize: (state: EditorState) => string;
  targetSchema: Schema;
  targetPlugins: readonly Plugin[];
}): EditorState | null {
  const entry = draftHistoryByKey.get(input.draftKey);
  if (!entry?.editorState) {
    // No history to undo into, so deleted chips can no longer come back.
    entry?.retained?.clear();
    return null;
  }

  const savedState = entry.editorState;
  const matchesDraft =
    entry.mode === input.mode && input.serialize(savedState) === input.expectedValue;
  if (!matchesDraft) {
    // Drop the stale state and release old chip payloads in place while keeping the active slot attached.
    entry.editorState = null;
    entry.mode = null;
    entry.retained?.clear();
    return null;
  }

  touchEntry(input.draftKey, entry);
  if (savedState.schema === input.targetSchema) {
    return savedState.reconfigure({ plugins: input.targetPlugins });
  }

  const rehydrated = rehydrateEditorState(savedState, input.targetSchema, input.targetPlugins);
  if (!rehydrated) {
    entry.editorState = null;
    entry.mode = null;
    entry.retained?.clear();
    return null;
  }
  entry.editorState = rehydrated;
  return rehydrated;
}

function draftKeyWithAnswer(draftKey: string): string[] {
  return draftKey.endsWith(QUESTION_ANSWER_SUFFIX)
    ? [draftKey]
    : [draftKey, `${draftKey}${QUESTION_ANSWER_SUFFIX}`];
}

export function clearComposerDraftHistory(draftKey: string): void {
  if (draftKey.length === 0) return;
  for (const key of draftKeyWithAnswer(draftKey)) deleteEntry(key);
}

/**
 * Drops the saved history of a draft whose content was cleared. Its chip payloads stay, since a
 * mounted editor keeps its live history and can still undo the clear.
 */
export function forgetComposerDraftEditorState(draftKey: string): void {
  if (draftKey.length === 0) return;
  for (const key of draftKeyWithAnswer(draftKey)) {
    const entry = draftHistoryByKey.get(key);
    if (!entry) continue;
    entry.editorState = null;
    entry.mode = null;
  }
}

/** `draftKey` is the base key: a question answer's key is passed without its suffix. */
export function clearComposerDraftHistoryWhere(matches: (draftKey: string) => boolean): void {
  for (const key of draftHistoryByKey.keys()) {
    const baseKey = key.endsWith(QUESTION_ANSWER_SUFFIX)
      ? key.slice(0, -QUESTION_ANSWER_SUFFIX.length)
      : key;
    if (matches(baseKey)) deleteEntry(key);
  }
}

export function clearAllComposerDraftHistory(): void {
  for (const entry of draftHistoryByKey.values()) {
    entry.retained?.clear();
  }
  draftHistoryByKey.clear();
}
