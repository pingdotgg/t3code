export const THREAD_LIST_SHELF_SPACER_KEY = "list-shelf-spacer";

export interface ThreadListShelfSpacerItem {
  readonly type: "list-shelf-spacer";
  readonly key: typeof THREAD_LIST_SHELF_SPACER_KEY;
}

const SHELF_SPACER_ITEM: ThreadListShelfSpacerItem = {
  type: "list-shelf-spacer",
  key: THREAD_LIST_SHELF_SPACER_KEY,
};

// Working sits above Inbox, so only the trailing Snoozed and Settled shelves anchor to the bottom.
function isBottomShelfHeaderItem(item: { readonly type: string }): boolean {
  return item.type === "list-snoozed-shelf" || item.type === "list-settled-shelf";
}

/** Places a single anchor spacer before the first bottom shelf so short lists keep those shelves at the bottom. */
export function insertThreadListShelfSpacer<T extends { readonly type: string }>(
  items: ReadonlyArray<T>,
): ReadonlyArray<T | ThreadListShelfSpacerItem> {
  const firstShelfIndex = items.findIndex(isBottomShelfHeaderItem);
  if (firstShelfIndex < 0) return items;
  return [...items.slice(0, firstShelfIndex), SHELF_SPACER_ITEM, ...items.slice(firstShelfIndex)];
}
