export function resolveComposerMenuActiveItemId(input: {
  items: ReadonlyArray<{ id: string }>;
  highlightedItemId: string | null;
  currentSearchKey: string | null;
  highlightedSearchKey: string | null;
}): string | null {
  if (input.items.length === 0) {
    return null;
  }

  if (
    input.currentSearchKey === input.highlightedSearchKey &&
    input.highlightedItemId &&
    input.items.some((item) => item.id === input.highlightedItemId)
  ) {
    return input.highlightedItemId;
  }

  return input.items[0]?.id ?? null;
}

/**
 * Puts the row the user highlighted back where it was when they picked it, so results that
 * arrive later cannot move another row under the pointer. The menu is anchored at its bottom
 * edge and grows upward, so the place that stays still on screen is counted from the end.
 */
export function holdComposerMenuItemIndex<T extends { id: string }>(
  items: T[],
  highlightedItemId: string | null,
  highlightedIndexFromEnd: number,
): T[] {
  const from = items.findIndex((item) => item.id === highlightedItemId);
  const to = Math.max(0, items.length - 1 - highlightedIndexFromEnd);
  const held = items[from];
  if (held === undefined || highlightedIndexFromEnd < 0 || from === to) return items;
  const next = items.filter((_, index) => index !== from);
  next.splice(to, 0, held);
  return next;
}
