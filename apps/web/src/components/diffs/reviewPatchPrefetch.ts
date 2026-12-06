// Matches the client's concurrent patch reads, so a file the user opens waits behind at most one
// batch of background reads.
const PREFETCH_CONCURRENCY = 4;
const PREFETCH_MAX_FILE_LINES = 3_000;

/**
 * The next patches to read in the background: files on screen, the hovered one first, while fewer
 * than `PREFETCH_CONCURRENCY` reads are in flight. Large files wait until someone opens them.
 */
export function pickPrefetchPaths({
  visible,
  hovered,
  skip,
  inFlight,
  lineCount,
}: {
  visible: ReadonlyArray<string>;
  hovered: string | null;
  skip: (path: string) => boolean;
  inFlight: number;
  lineCount: (path: string) => number;
}): string[] {
  const order =
    hovered !== null && visible.includes(hovered)
      ? [hovered, ...visible.filter((path) => path !== hovered)]
      : visible;
  const picks: string[] = [];
  for (const path of order) {
    if (picks.length >= PREFETCH_CONCURRENCY - inFlight) break;
    if (skip(path) || lineCount(path) > PREFETCH_MAX_FILE_LINES) continue;
    picks.push(path);
  }
  return picks;
}

interface VirtualViewer {
  getScrollTop(): number;
  getHeight(): number;
  getScrollHeight(): number;
  getRenderedItems(): ReadonlyArray<{ id: string }>;
  getTopForItem(id: string): number | undefined;
}

/** The items inside the viewport, top to bottom; rendered items also include overscan. */
export function visibleItemIds(viewer: VirtualViewer): string[] {
  const top = viewer.getScrollTop();
  const bottom = top + viewer.getHeight();
  const items = viewer
    .getRenderedItems()
    .flatMap(({ id }) => {
      const itemTop = viewer.getTopForItem(id);
      return itemTop === undefined ? [] : [{ id, top: itemTop }];
    })
    .toSorted((a, b) => a.top - b.top);
  return items
    .filter((item, index) => {
      const itemBottom = items[index + 1]?.top ?? viewer.getScrollHeight();
      return item.top < bottom && itemBottom > top;
    })
    .map(({ id }) => id);
}
