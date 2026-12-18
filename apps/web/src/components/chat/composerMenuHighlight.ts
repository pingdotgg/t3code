export interface ComposerMenuPick<T> {
  readonly item: T;
  readonly index: number;
  readonly searchKey: string;
}

/** Late results for the same search must not move or drop the selected row, or Enter sends another. */
export function keepPickedComposerMenuItem<T extends { id: string }>(input: {
  items: T[];
  pick: ComposerMenuPick<T> | null;
  highlightedItemId: string | null;
  currentSearchKey: string | null;
  isCurrent: (item: T) => boolean;
}): T[] {
  const { items, pick } = input;
  if (
    pick === null ||
    pick.item.id !== input.highlightedItemId ||
    pick.searchKey !== input.currentSearchKey ||
    !input.isCurrent(pick.item)
  ) {
    return items;
  }
  const fresh = items.find((item) => item.id === pick.item.id) ?? pick.item;
  const rest = items.filter((item) => item.id !== pick.item.id);
  return rest.toSpliced(Math.min(pick.index, rest.length), 0, fresh);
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
