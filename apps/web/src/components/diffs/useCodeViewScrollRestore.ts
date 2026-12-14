import type { CodeViewScrollTarget } from "@pierre/diffs";
import { useEffect, useLayoutEffect, useState } from "react";

// StyledDiffCodeView's diffHeaderHeight.
const STICKY_HEADER_HEIGHT = 32;

interface Viewer {
  getHeight(): number;
  getScrollHeight(): number;
  getRenderedItems(): ReadonlyArray<{ id: string; element?: HTMLElement }>;
  getTopForItem(id: string): number | undefined;
  getItem(id: string): { readonly collapsed?: boolean } | undefined;
  getContainerElement(): HTMLElement | undefined;
  getScrollTop(): number;
}

interface ScrollRestoreHandle {
  getInstance(): Viewer | undefined;
  scrollTo(target: CodeViewScrollTarget): void;
}

interface TopLine {
  readonly id: string;
  readonly lineNumber: number;
  readonly side: "additions" | "deletions";
}

interface SavedPosition {
  readonly scrollTop: number;
  // Rows the viewer has not drawn since a remount, such as review threads, have estimated
  // heights, so the same scrollTop can land lines away; the line at the top does not.
  readonly line: TopLine | null;
}

// Session-only, like the panel's folds.
const positionByScopeKey = new Map<string, SavedPosition>();

// The first line under the sticky file header, by one hit test in the file's shadow root.
function topLine(viewer: Viewer): TopLine | null {
  const container = viewer.getContainerElement();
  if (!container) return null;
  const y = container.getBoundingClientRect().top + STICKY_HEADER_HEIGHT + 1;
  for (const { id, element } of viewer.getRenderedItems()) {
    const bounds = element?.getBoundingClientRect();
    if (!bounds || bounds.top > y || bounds.bottom <= y) continue;
    let row = element?.shadowRoot
      ?.elementFromPoint(bounds.left + bounds.width / 2, y)
      ?.closest("[data-line]");
    // A row cut by the header is not the first one the user could read.
    const next = row?.nextElementSibling;
    if (row && row.getBoundingClientRect().top < y - 1 && next?.hasAttribute("data-line")) {
      row = next;
    }
    const lineNumber = Number(row?.getAttribute("data-line"));
    if (!row || !Number.isInteger(lineNumber)) return null;
    const side =
      row.getAttribute("data-line-type") === "change-deletion" ? "deletions" : "additions";
    return { id, lineNumber, side };
  }
  return null;
}

/**
 * Puts a remounted code view back where its scope was last scrolled. `attach` is the viewer's
 * ref and `flush` its post-render handler; the position waits until the content can reach it,
 * loading more files while any remain, and clamps once nothing is left to load.
 */
export function createCodeViewScrollRestore() {
  let scopeKey: string | null = null;
  let settled = true;
  let loadMore: (() => void) | null = null;
  let viewer: Viewer | undefined;
  let handle: ScrollRestoreHandle | null = null;
  let pending: SavedPosition | null = null;
  // The user scrolled first: the saved position still loads its files but no longer moves them.
  let userScrolled = false;
  let loadTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelScheduledLoad = () => {
    clearTimeout(loadTimer);
    loadTimer = undefined;
  };
  const scheduleLoadMore = () => {
    if (loadTimer !== undefined || !loadMore) return;
    // A task of its own, not a microtask: cached batches settle at once, and loading each from
    // the commit (or the click that remounted the viewer) nests React updates past its limit.
    loadTimer = setTimeout(() => {
      loadTimer = undefined;
      if (pending === null || settled || !handle) return;
      loadMore?.();
    });
  };
  const flush = () => {
    if (pending === null || !viewer || !handle || viewer.getHeight() === 0) return;
    const { line } = pending;
    // A file whose patch is still loading shows a collapsed row, and its lines cannot be reached yet.
    const lineItem = line === null ? undefined : viewer.getItem(line.id);
    if (
      !userScrolled &&
      line !== null &&
      lineItem !== undefined &&
      lineItem.collapsed !== true &&
      viewer.getTopForItem(line.id) !== undefined
    ) {
      cancelScheduledLoad();
      pending = null;
      handle.scrollTo({ type: "line", ...line, align: "start" });
      return;
    }
    const maxScrollTop = viewer.getScrollHeight() - viewer.getHeight();
    if ((maxScrollTop < pending.scrollTop || line !== null) && !settled) {
      scheduleLoadMore();
      return;
    }
    // Pierre lowers an in-range position target by the sticky header, so the last header's
    // height is unreachable; an item target offset back to the saved position is not lowered.
    if (userScrolled || pending.scrollTop <= 0) {
      cancelScheduledLoad();
      pending = null;
      return;
    }
    const anchor = viewer.getRenderedItems()[0];
    const anchorTop = anchor && viewer.getTopForItem(anchor.id);
    if (!anchor || anchorTop === undefined) return;
    const offset = anchorTop - pending.scrollTop;
    cancelScheduledLoad();
    pending = null;
    handle.scrollTo({ type: "item", id: anchor.id, align: "start", offset });
  };
  return {
    update(nextScopeKey: string | null, nextSettled: boolean, nextLoadMore: (() => void) | null) {
      if (nextScopeKey !== scopeKey) cancelScheduledLoad();
      scopeKey = nextScopeKey;
      settled = nextSettled;
      loadMore = nextLoadMore;
    },
    attach(next: ScrollRestoreHandle | null) {
      handle = next;
      if (next === null) {
        cancelScheduledLoad();
        return;
      }
      const instance = next.getInstance();
      if (instance && instance !== viewer) {
        cancelScheduledLoad();
        viewer = instance;
        pending = scopeKey === null ? null : (positionByScopeKey.get(scopeKey) ?? null);
        userScrolled = false;
      }
      flush();
    },
    onScroll(scrollTop: number, source: object) {
      if (source !== viewer || scopeKey === null) return;
      // A remounted viewer reports the top before anyone scrolls; only later events are the user's.
      if (pending !== null && !userScrolled && scrollTop === 0) return;
      if (pending !== null) userScrolled = true;
      if (scrollTop === 0) positionByScopeKey.delete(scopeKey);
      else positionByScopeKey.set(scopeKey, { scrollTop, line: null });
    },
    /** Before the viewer unmounts, while the rows the user left are still laid out. */
    leave() {
      cancelScheduledLoad();
      const saved = scopeKey === null ? undefined : positionByScopeKey.get(scopeKey);
      // Development mounts run this cleanup once mid-restore, at another offset.
      if (scopeKey === null || !saved || !viewer || viewer.getScrollTop() !== saved.scrollTop)
        return;
      const line = topLine(viewer);
      if (line !== null) positionByScopeKey.set(scopeKey, { ...saved, line });
    },
    /** Something else positions the viewer, such as a file reveal or collapsing every file. */
    discard() {
      cancelScheduledLoad();
      pending = null;
      userScrolled = false;
      if (scopeKey !== null) positionByScopeKey.delete(scopeKey);
    },
    flush,
  };
}

export function useCodeViewScrollRestore(
  scopeKey: string | null,
  settled: boolean,
  loadMore: (() => void) | null,
) {
  const [restore] = useState(createCodeViewScrollRestore);
  restore.update(scopeKey, settled, loadMore);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a loaded batch can leave the viewer's rendered items alone, so no ref or post-render call re-checks the pending position
  useEffect(() => restore.flush());
  // A layout cleanup runs before the DOM is removed and before the child viewer tears down.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the line on screen as the viewer unmounts
  useLayoutEffect(() => () => restore.leave(), [restore]);
  return restore;
}
