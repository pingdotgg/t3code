import type { ComposerSelectionRange } from "./selection.ts";

const MAX_DRAFT_SELECTIONS = 100;

const selectionByDraftKey = new Map<string, ComposerSelectionRange & { readonly text: string }>();

/** Remembers a draft's caret or selection until the app closes. The end of the text is the default. */
export function saveComposerDraftSelection(
  draftKey: string,
  text: string,
  selection: ComposerSelectionRange,
): void {
  // Android reports a selection made right to left with its ends swapped.
  const start = Math.min(selection.start, selection.end);
  const end = Math.max(selection.start, selection.end);
  selectionByDraftKey.delete(draftKey);
  if (start === text.length) return;
  selectionByDraftKey.set(draftKey, { text, start, end });
  if (selectionByDraftKey.size > MAX_DRAFT_SELECTIONS) {
    selectionByDraftKey.delete(selectionByDraftKey.keys().next().value!);
  }
}

/** Null when the text changed since, because the offsets would point at other words. */
export function readComposerDraftSelection(
  draftKey: string,
  text: string,
): ComposerSelectionRange | null {
  const saved = selectionByDraftKey.get(draftKey);
  return saved?.text === text ? saved : null;
}
