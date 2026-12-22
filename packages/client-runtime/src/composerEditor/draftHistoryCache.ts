import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import type { EditorState } from "@tiptap/pm/state";

export type ComposerEditorMode = "rich" | "plain" | "literal";

const MAX_CACHED_COMPOSER_DRAFTS = 20;
/** The undo history's own depth; an older change is already out of reach. */
const MAX_IMAGE_RELEASES = 100;

interface CachedDraftPayloads {
  readonly value: unknown;
  readonly clear: () => void;
}

export interface CachedComposerDraftEntry {
  editorState: EditorState | null;
  mode: ComposerEditorMode | null;
  retained: CachedDraftPayloads | null;
  /** By context id: false once it left for good, or the context id of the image it repeats. */
  undoableImages: Map<string, boolean | string>;
  /** Set once the draft was cleared of images: one that `undoableImages` lacks is gone for good. */
  droppedImages: boolean;
  /** Let go of the bytes that the image changes in the undo history hold. */
  imageReleases: Array<() => void>;
}

export const draftHistoryByKey = new Map<string, CachedComposerDraftEntry>();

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

function evictOverflowEntries(): void {
  for (const [key, entry] of draftHistoryByKey) {
    if (draftHistoryByKey.size <= MAX_CACHED_COMPOSER_DRAFTS) return;
    if (mountedDraftCounts.has(key)) continue;
    entry.retained?.clear();
    draftHistoryByKey.delete(key);
  }
}

export function getOrCreateEntry(key: string): CachedComposerDraftEntry {
  const entry = draftHistoryByKey.get(key) ?? {
    editorState: null,
    mode: null,
    retained: null,
    undoableImages: new Map(),
    droppedImages: false,
    imageReleases: [],
  };
  touchEntry(key, entry);
  evictOverflowEntries();
  return entry;
}

export function getOrCreateComposerDraftPayloads<T>(
  draftKey: string,
  create: () => T,
  clear: (payloads: T) => void,
): T {
  const entry = getOrCreateEntry(draftKey);
  if (entry.retained) return entry.retained.value as T;
  const payloads = create();
  entry.retained = { value: payloads, clear: () => clear(payloads) };
  return payloads;
}

export function deleteEntry(key: string): void {
  const entry = draftHistoryByKey.get(key);
  if (!entry) return;
  entry.retained?.clear();
  draftHistoryByKey.delete(key);
}

/** Images that left a draft for good stay gone from its undo, unless they are moved back. */
export function setComposerDraftImagesUndoable(
  draftKey: string,
  images: ReadonlyArray<{ readonly id: string }>,
  undoable: boolean,
): void {
  const undoableImages = draftHistoryByKey.get(draftKey)?.undoableImages;
  for (const { id } of images) {
    undoableImages?.set(toKindScopedComposerContextId("image", id), undoable);
  }
}

export function addComposerImageRelease(draftKey: string, release: () => void): void {
  const { imageReleases } = getOrCreateEntry(draftKey);
  imageReleases.push(release);
  if (imageReleases.length > MAX_IMAGE_RELEASES) imageReleases.shift();
}

export function clearComposerDraftHistory(draftKey: string): void {
  deleteEntry(draftKey);
}

/**
 * Drops the saved history of a draft whose content was cleared. Its chip payloads stay, since a
 * mounted editor keeps its live history and can still undo the clear, but without the images.
 */
export function forgetComposerDraftEditorState(draftKey: string, hadImages = false): void {
  const entry = draftHistoryByKey.get(draftKey);
  if (!entry) return;
  entry.editorState = null;
  entry.mode = null;
  if (!hadImages && entry.undoableImages.size === 0) return;
  entry.droppedImages = true;
  entry.undoableImages = new Map();
  for (const release of entry.imageReleases) release();
  entry.imageReleases = [];
}

export function clearComposerDraftHistoryWhere(matches: (draftKey: string) => boolean): void {
  for (const key of draftHistoryByKey.keys()) {
    if (matches(key)) deleteEntry(key);
  }
}

export function clearAllComposerDraftHistory(): void {
  for (const entry of draftHistoryByKey.values()) {
    entry.retained?.clear();
  }
  draftHistoryByKey.clear();
}
