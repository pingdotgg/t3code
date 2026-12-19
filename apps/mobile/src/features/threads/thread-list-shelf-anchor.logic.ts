export const THREAD_LIST_SHELF_SPACER_KEY = "list-shelf-spacer";

export interface ThreadListShelfSpacerItem {
  readonly type: "list-shelf-spacer";
  readonly key: typeof THREAD_LIST_SHELF_SPACER_KEY;
}

export interface ShelfAnchorListItem {
  readonly type: string;
  readonly key: string;
  readonly expanded?: boolean;
  readonly item?: { readonly variant?: string };
}

export type ShelfAnchorAverageItemSizes = Readonly<
  Record<string, { readonly average: number; readonly count: number }>
>;

const SHELF_SPACER_ITEM: ThreadListShelfSpacerItem = {
  type: "list-shelf-spacer",
  key: THREAD_LIST_SHELF_SPACER_KEY,
};

function estimateUnmeasuredItemSize(
  item: ShelfAnchorListItem | undefined,
  estimatedItemSize: number,
  averageItemSizes?: ShelfAnchorAverageItemSizes,
): number {
  if (item !== undefined && averageItemSizes !== undefined) {
    const itemType =
      item.type === "list-thread" && item.item?.variant !== undefined
        ? `list-thread:${item.item.variant}`
        : item.type;
    const typeAverage = averageItemSizes[itemType]?.average;
    if (typeAverage !== undefined && typeAverage > 0) {
      return Math.floor(typeAverage * 8) / 8;
    }
  }
  return estimatedItemSize;
}

export function isShelfHeaderItem(item: { readonly type: string }): boolean {
  return (
    item.type === "list-working-shelf" ||
    item.type === "list-snoozed-shelf" ||
    item.type === "list-settled-shelf"
  );
}

/** Places a single anchor spacer right before the first shelf header so shelves sit at the bottom when content is short. */
export function insertThreadListShelfSpacer<T extends { readonly type: string }>(
  items: ReadonlyArray<T>,
): ReadonlyArray<T | ThreadListShelfSpacerItem> {
  const firstShelfIndex = items.findIndex(isShelfHeaderItem);
  if (firstShelfIndex < 0) return items;
  return [...items.slice(0, firstShelfIndex), SHELF_SPACER_ITEM, ...items.slice(firstShelfIndex)];
}

export function measureExpandedShelfContent(input: {
  readonly data: ReadonlyArray<ShelfAnchorListItem>;
  readonly spacerIndex: number;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
  readonly estimatedItemSize: number;
  readonly averageItemSizes?: ShelfAnchorAverageItemSizes;
  readonly expandedFooterHeight?: number;
}): number {
  let total = input.expandedFooterHeight ?? 0;
  let shelfExpanded = false;
  for (let i = input.spacerIndex + 1; i < input.data.length; i++) {
    const item = input.data[i];
    if (!item) continue;
    if (isShelfHeaderItem(item)) {
      shelfExpanded = item.expanded === true;
      continue;
    }
    if (!shelfExpanded && item.type !== "list-show-more") continue;
    const start = input.positionAtIndex(i);
    const nextStart = input.positionAtIndex(i + 1);
    if (start !== undefined && nextStart !== undefined) {
      total += Math.max(0, nextStart - start);
      continue;
    }
    total +=
      input.sizeAtIndex(i) ??
      estimateUnmeasuredItemSize(item, input.estimatedItemSize, input.averageItemSizes);
  }
  return total;
}

export function computeThreadListShelfSpacerHeight(input: {
  readonly scrollLength: number;
  readonly contentLength: number;
  readonly spacerInContent: number;
  readonly expandedShelfContent?: number;
  readonly nativeTopInset: number;
}): number {
  if (!(input.scrollLength > 0)) return 0;
  // LegendList's contentLength already includes its header, footer, padding and bottom inset.
  const availableHeight = Math.max(0, input.scrollLength - input.nativeTopInset);
  const collapsedContent = Math.max(
    0,
    input.contentLength - input.spacerInContent - (input.expandedShelfContent ?? 0),
  );
  return Math.max(0, Math.floor(availableHeight - collapsedContent));
}

export interface ThreadListShelfExpandScrollTarget {
  readonly index: number;
  readonly viewPosition: 0 | 1;
  readonly viewOffset: number;
}

export function resolveThreadListShelfExpandScrollTarget(input: {
  readonly data: ReadonlyArray<ShelfAnchorListItem>;
  readonly shelfKey: string;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
  readonly estimatedItemSize: number;
  readonly averageItemSizes?: ShelfAnchorAverageItemSizes;
  readonly scroll: number;
  readonly scrollLength: number;
  readonly contentLength: number;
  readonly nativeTopInset: number;
  readonly paddingBottom: number;
  readonly expandedFooterHeight?: number;
}): ThreadListShelfExpandScrollTarget | null {
  if (!(input.scrollLength > 0)) return null;
  const shelfIndex = input.data.findIndex((item) => item.key === input.shelfKey);
  if (shelfIndex < 0) return null;
  const shelfItem = input.data[shelfIndex];
  if (!shelfItem || !isShelfHeaderItem(shelfItem) || shelfItem.expanded !== true) return null;

  let lastRowIndex = shelfIndex;
  for (let i = shelfIndex + 1; i < input.data.length; i++) {
    const item = input.data[i];
    if (!item || isShelfHeaderItem(item)) break;
    lastRowIndex = i;
  }
  if (lastRowIndex === shelfIndex) return null;

  // Include immediately following collapsed shelf headers (and any retained selected row under
  // them) so they are not clipped behind the floating bottom tab bar when a compact shelf expands.
  let trailingCollapsedIndex = lastRowIndex;
  let hasTrailingCollapsedShelf = false;
  for (let i = lastRowIndex + 1; i < input.data.length; i++) {
    const item = input.data[i];
    if (!item) break;
    if (isShelfHeaderItem(item)) {
      if (item.expanded === true) break;
      hasTrailingCollapsedShelf = true;
      trailingCollapsedIndex = i;
    } else if (hasTrailingCollapsedShelf) {
      trailingCollapsedIndex = i;
    } else {
      break;
    }
  }

  const endOfIndex = (index: number): number | undefined => {
    const after = input.positionAtIndex(index + 1);
    if (after !== undefined) return after;
    const start = input.positionAtIndex(index);
    if (start === undefined) return undefined;
    return (
      start +
      (input.sizeAtIndex(index) ??
        estimateUnmeasuredItemSize(
          input.data[index],
          input.estimatedItemSize,
          input.averageItemSizes,
        ))
    );
  };

  const shelfTop = input.positionAtIndex(shelfIndex);
  if (shelfTop === undefined) return null;
  const lastRowEnd = endOfIndex(lastRowIndex);
  if (lastRowEnd === undefined) return null;

  const trailingFooterHeight =
    input.shelfKey === "list-settled-shelf" ? (input.expandedFooterHeight ?? 0) : 0;
  const shelfEnd = lastRowEnd + trailingFooterHeight;
  const visibleBodyHeight = Math.max(
    0,
    input.scrollLength - input.nativeTopInset - input.paddingBottom,
  );
  const trailingCollapsedEnd =
    trailingCollapsedIndex > lastRowIndex ? endOfIndex(trailingCollapsedIndex) : undefined;
  const includeTrailingHeaders =
    trailingCollapsedEnd !== undefined &&
    Math.max(0, trailingCollapsedEnd - shelfTop) <= visibleBodyHeight;
  const targetIndex = includeTrailingHeaders ? trailingCollapsedIndex : lastRowIndex;
  const targetEnd = includeTrailingHeaders ? trailingCollapsedEnd : shelfEnd;
  const targetTrailingOffset = includeTrailingHeaders ? 0 : trailingFooterHeight;

  const lastIndex = input.data.length - 1;
  const totalItemsHeight = endOfIndex(lastIndex) ?? 0;
  const approxStartOffset = Math.max(
    0,
    input.contentLength -
      totalItemsHeight -
      (input.expandedFooterHeight ?? 0) -
      input.paddingBottom,
  );
  const visibleBottom = input.scroll + input.scrollLength - input.paddingBottom;
  if (approxStartOffset + targetEnd <= visibleBottom) {
    return null;
  }

  const targetSpan = Math.max(0, targetEnd - shelfTop);
  if (targetSpan <= visibleBodyHeight) {
    return {
      index: targetIndex,
      viewPosition: 1,
      viewOffset: -(input.paddingBottom + targetTrailingOffset),
    };
  }
  return {
    index: shelfIndex,
    viewPosition: 0,
    viewOffset: 0,
  };
}
