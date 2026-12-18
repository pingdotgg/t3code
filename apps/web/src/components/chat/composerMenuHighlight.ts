export interface ComposerMenuPick<T> {
  readonly item: T;
  readonly index: number;
  readonly searchKey: string;
}

/** Late results for the same search must not drop the row the user picked, or Enter sends another. */
export function keepPickedComposerMenuItem<T extends { id: string }>(input: {
  items: T[];
  pick: ComposerMenuPick<T> | null;
  highlightedItemId: string | null;
  currentSearchKey: string | null;
}): T[] {
  const { items, pick } = input;
  if (
    pick === null ||
    pick.item.id !== input.highlightedItemId ||
    pick.searchKey !== input.currentSearchKey ||
    items.some((item) => item.id === pick.item.id)
  ) {
    return items;
  }
  return items.toSpliced(Math.min(pick.index, items.length), 0, pick.item);
}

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
