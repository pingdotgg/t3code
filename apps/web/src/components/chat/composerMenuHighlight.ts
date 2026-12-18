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
 * Puts the row the user highlighted back at the index it had when they picked it, so results
 * that arrive later cannot move another row under the pointer.
 */
export function holdComposerMenuItemIndex<T extends { id: string }>(
  items: T[],
  highlightedItemId: string | null,
  highlightedIndex: number,
): T[] {
  const from = items.findIndex((item) => item.id === highlightedItemId);
  const to = Math.min(highlightedIndex, items.length - 1);
  const held = items[from];
  if (held === undefined || to < 0 || from === to) return items;
  const next = items.filter((_, index) => index !== from);
  next.splice(to, 0, held);
  return next;
}
