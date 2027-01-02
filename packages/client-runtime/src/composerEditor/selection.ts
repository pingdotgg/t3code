export type ComposerSelectionRange = {
  start: number;
  end: number;
};

export function didComposerSelectionChangeVisibly(
  previous: ComposerSelectionRange,
  next: ComposerSelectionRange | null,
): boolean {
  return (
    next !== null &&
    next.start !== next.end &&
    (next.start !== previous.start || next.end !== previous.end)
  );
}

const MAX_DRAFT_SELECTIONS = 100;
const draftSelections = new Map<string, ComposerSelectionRange & { text: string }>();

/** Remembers where the caret or selection is in a draft, in memory only. */
export function saveDraftSelection(key: string, text: string, range: ComposerSelectionRange): void {
  draftSelections.delete(key);
  // Android swaps the ends of a selection made right to left.
  const [start, end] = [Math.min(range.start, range.end), Math.max(range.start, range.end)];
  draftSelections.set(key, { text, start, end });
  if (draftSelections.size > MAX_DRAFT_SELECTIONS) {
    draftSelections.delete(draftSelections.keys().next().value!);
  }
}

/** Null when the text changed since, because the offsets would point at other words. */
export function readDraftSelection(key: string, text: string): ComposerSelectionRange | null {
  const saved = draftSelections.get(key);
  return saved?.text === text ? saved : null;
}
