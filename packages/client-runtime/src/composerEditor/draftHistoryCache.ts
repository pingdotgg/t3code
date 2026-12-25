import type { EditorState } from "@tiptap/pm/state";

export type ComposerEditorMode = "rich" | "plain" | "literal";

const MAX_CACHED_COMPOSER_DRAFTS = 20;

interface CachedDraftPayloads {
  readonly value: unknown;
  readonly clear: () => void;
}

export interface CachedComposerDraftEntry {
  editorState: EditorState | null;
  mode: ComposerEditorMode | null;
  retained: CachedDraftPayloads | null;
}

export const draftHistoryByKey = new Map<string, CachedComposerDraftEntry>();

interface ComposerDraftSelection {
  readonly value: string;
  readonly anchor: number;
  readonly head: number;
}

// Apart from the bounded history entries, so remembering a caret never evicts another draft's undo.
const draftSelectionByKey = new Map<string, ComposerDraftSelection>();
const MAX_DRAFT_SELECTIONS = 100;

/** Remembers where the caret was in a draft that is no longer shown; the end is the default. */
export function saveComposerDraftSelection(
  draftKey: string,
  selection: ComposerDraftSelection,
): void {
  const { value, anchor, head } = selection;
  draftSelectionByKey.delete(draftKey);
  if (anchor === value.length && head === value.length) return;
  draftSelectionByKey.set(draftKey, selection);
  if (draftSelectionByKey.size <= MAX_DRAFT_SELECTIONS) return;
  for (const oldestKey of draftSelectionByKey.keys()) {
    draftSelectionByKey.delete(oldestKey);
    return;
  }
}

/** Null once the draft's text changed, since the offsets no longer point at the same place. */
export function readComposerDraftSelection(
  draftKey: string,
  value: string,
): ComposerDraftSelection | null {
  const selection = draftSelectionByKey.get(draftKey);
  return selection?.value === value ? selection : null;
}

export function touchEntry(key: string, entry: CachedComposerDraftEntry): void {
  draftHistoryByKey.delete(key);
  draftHistoryByKey.set(key, entry);
}

const mountedDraftCounts = new Map<string, number>();

/** Keeps a shown draft's chip payloads out of eviction, since its live undo can still need them. */
export function markComposerDraftMounted(draftKey: string): () => void {
  mountedDraftCounts.set(draftKey, (mountedDraftCounts.get(draftKey) ?? 0) + 1);
  return () => {
    const count = (mountedDraftCounts.get(draftKey) ?? 1) - 1;
    if (count > 0) mountedDraftCounts.set(draftKey, count);
    else mountedDraftCounts.delete(draftKey);
  };
}

export function evictOverflowEntries(): void {
  for (const [key, entry] of draftHistoryByKey) {
    if (draftHistoryByKey.size <= MAX_CACHED_COMPOSER_DRAFTS) return;
    if (mountedDraftCounts.has(key)) continue;
    entry.retained?.clear();
    draftHistoryByKey.delete(key);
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

export function deleteEntry(key: string): void {
  const entry = draftHistoryByKey.get(key);
  if (!entry) return;
  entry.retained?.clear();
  draftHistoryByKey.delete(key);
}

export function clearComposerDraftHistory(draftKey: string): void {
  draftSelectionByKey.delete(draftKey);
  deleteEntry(draftKey);
}

/**
 * Drops the saved history of a draft whose content was cleared. Its chip payloads stay, since a
 * mounted editor keeps its live history and can still undo the clear.
 */
export function forgetComposerDraftEditorState(draftKey: string): void {
  draftSelectionByKey.delete(draftKey);
  const entry = draftHistoryByKey.get(draftKey);
  if (!entry) return;
  entry.editorState = null;
  entry.mode = null;
}

export function clearComposerDraftHistoryWhere(matches: (draftKey: string) => boolean): void {
  for (const key of draftHistoryByKey.keys()) {
    if (matches(key)) deleteEntry(key);
  }
  for (const key of draftSelectionByKey.keys()) {
    if (matches(key)) draftSelectionByKey.delete(key);
  }
}

export function clearAllComposerDraftHistory(): void {
  for (const entry of draftHistoryByKey.values()) {
    entry.retained?.clear();
  }
  draftHistoryByKey.clear();
  draftSelectionByKey.clear();
}
