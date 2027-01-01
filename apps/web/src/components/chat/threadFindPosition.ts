import type { ThreadFindStart } from "./threadFind";
import {
  collectThreadFindRanges,
  findMatchRect,
  THREAD_FIND_SCROLL_SELECTOR,
} from "./threadFindHighlights";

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
    // Text scrolled out above a message body can still be below the top of the timeline.
    const body = row.querySelector(THREAD_FIND_SCROLL_SELECTOR)?.getBoundingClientRect();
    const top = Math.max(viewport.top, body?.top ?? viewport.top);
    const next = matches.find((match) => findMatchRect(match.range, row).bottom > top);
    return { entryId, occurrence: next?.occurrence ?? matches.length };
  }
  return undefined;
}
