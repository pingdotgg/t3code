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
 * Names one search's results. It changes when notes start leading the list, so a row highlighted
 * before the notes arrived does not outrank them.
 */
export function composerMenuSearchKey(input: {
  listId: string;
  trigger: { kind: string; query: string };
  items: ReadonlyArray<{ type: string }>;
}): string {
  const notesLead = input.items[0]?.type === "note";
  return `${input.listId}:${input.trigger.kind}:${input.trigger.query.trim().toLowerCase()}${notesLead ? ":notes-first" : ""}`;
}
