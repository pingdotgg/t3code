import { closeHistory, history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import type { Schema } from "@tiptap/pm/model";
import { EditorState, type Plugin, Selection } from "@tiptap/pm/state";

import { type ComposerImageHistoryStep, imageHistoryStep } from "../../composer-image-history";
import { collapseDetachedMarkdownSource } from "../../composer-markdown-source";
import { COMPOSER_UNDO_GROUP_DELAY } from "../../composer-undo-grouping";
import {
  type CachedComposerDraftEntry,
  type ComposerEditorMode,
  deleteEntry,
  draftHistoryByKey,
  evictOverflowEntries,
  touchEntry,
} from "./composerDraftHistoryCache";

interface HistorySnapshot {
  readonly imageStep?: ComposerImageHistoryStep | undefined;
  readonly doc: Record<string, unknown>;
  readonly selection: Record<string, unknown>;
}

function hasComposerHistory(state: EditorState): boolean {
  return undoDepth(state) > 0 || redoDepth(state) > 0;
}

function snapshotOf(state: EditorState, imageStep?: ComposerImageHistoryStep): HistorySnapshot {
  return {
    imageStep,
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
  const collapsed = collapseDetachedMarkdownSource(savedState);
  // Tiptap's appendTransaction hooks crash once the saved state's editor is destroyed.
  const cleanState = collapsed.reconfigure({
    plugins: collapsed.plugins.filter((plugin) => !plugin.spec.appendTransaction),
  });
  const past: HistorySnapshot[] = [];
  const future: HistorySnapshot[] = [];

  let cursor = cleanState;
  const maxUndo = undoDepth(cursor);
  for (let step = 0; step < maxUndo && undoDepth(cursor) > 0; step += 1) {
    let next: EditorState | null = null;
    const applied = undo(cursor, (tr) => {
      next = cursor.apply(tr);
      past.push(snapshotOf(next, imageHistoryStep(tr)));
    });
    if (!applied || !next) break;
    cursor = next;
  }

  cursor = cleanState;
  const maxRedo = redoDepth(cursor);
  for (let step = 0; step < maxRedo && redoDepth(cursor) > 0; step += 1) {
    let next: EditorState | null = null;
    const applied = redo(cursor, (tr) => {
      next = cursor.apply(tr);
      future.push(snapshotOf(next, imageHistoryStep(tr)));
    });
    if (!applied || !next) break;
    cursor = next;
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
      // Each image edit closes its own group. Past snapshots were collected going backwards.
      const imageStep =
        index < futureStartIndex ? past[index]?.imageStep?.invert() : entry.imageStep;
      const docChanged = !replayed.doc.eq(nextDoc);
      if (imageStep || docChanged) {
        const tr = closeHistory(replayed.tr);
        if (docChanged) tr.replaceWith(0, replayed.doc.content.size, nextDoc.content);
        if (imageStep) tr.step(imageStep);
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
