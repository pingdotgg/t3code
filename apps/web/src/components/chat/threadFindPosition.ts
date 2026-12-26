import type { ThreadFindStart } from "./threadFind";
import { collectThreadFindRanges } from "./threadFindHighlights";

function matchBottom(range: Range, row: HTMLElement): number {
  if (range.getClientRects().length > 0) return range.getBoundingClientRect().bottom;
  let element: Element | null = range.startContainer.parentElement;
  while (element && element !== row && element.getClientRects().length === 0)
    element = element.parentElement;
  return (element ?? row).getBoundingClientRect().bottom;
}

export function readThreadFindPosition(
  container: HTMLElement,
  query: string,
  resolveEntry: (rowId: string) => string | undefined,
  contentInsetEndAdjustment: number,
): ThreadFindStart | undefined {
  const viewport = container.getBoundingClientRect();
  for (const row of container.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= viewport.top || rect.top >= viewport.bottom - contentInsetEndAdjustment)
      continue;
    const rowId = row.dataset.timelineRowId;
    const entryId = rowId ? resolveEntry(rowId) : undefined;
    if (!entryId) continue;
    if (entryId !== rowId) return { entryId, occurrence: 0 };
    const matches = collectThreadFindRanges(row, query);
    const next = matches.find((match) => matchBottom(match.range, row) > viewport.top);
    return { entryId, occurrence: next?.occurrence ?? matches.length };
  }
  return undefined;
}
