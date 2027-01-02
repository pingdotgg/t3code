import { setBoundedMapEntry } from "~/lib/lruCache";
import type { CodeViewScrollTarget } from "@pierre/diffs";
import { useEffect, useState } from "react";

// StyledDiffCodeView's diffHeaderHeight.
const STICKY_HEADER_HEIGHT = 32;

interface ViewerRow {
  readonly lineNumber: number;
  readonly top: number;
  readonly side?: TopLine["side"];
}

interface ViewerFile {
  /** The first row that starts at or below an offset into the file. */
  getNumericScrollAnchor(top: number): ViewerRow | undefined;
}

interface Viewer {
  getHeight(): number;
  getScrollHeight(): number;
  getRenderedItems(): ReadonlyArray<{ id: string; instance: ViewerFile }>;
  getTopForItem(id: string): number | undefined;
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
  /** From the sticky header's edge down to the line. */
  readonly offset: number;
}

interface SavedPosition {
  readonly scrollTop: number;
  // Rows the viewer has not drawn since a remount, such as review threads, have estimated
  // heights, so the same scrollTop can land lines away; the line at the top does not.
  readonly line: TopLine | null;
}

// Session-only, like the panel's folds.
const MAX_CODE_VIEW_SCROLL_POSITIONS = 256;
const positionByScopeKey = new Map<string, SavedPosition>();

const toTopLine = (id: string, row: ViewerRow, offset: number): TopLine => ({
  id,
  lineNumber: row.lineNumber,
  side: row.side ?? "additions",
  offset,
});

// The last row that starts above an offset into the file. A review thread belongs to its row.
function rowAcross(file: ViewerFile, edge: number) {
  let row = file.getNumericScrollAnchor(0);
  if (!row || row.top >= edge) return null;
  let from = row.top + 1;
  let to = edge;
  while (from < to) {
    const middle = Math.floor((from + to) / 2);
    const next = file.getNumericScrollAnchor(middle);
    if (next && next.top < edge) {
      row = next;
      from = next.top + 1;
    } else to = middle;
  }
  return row;
}

// The first line that starts in view, or the one that fills the view. Read from the viewer's
// layout: a closing sheet has already removed the rows from the document.
function topLine(viewer: Viewer, scrollTop: number): TopLine | null {
  const edge = scrollTop + STICKY_HEADER_HEIGHT;
  // A sheet that hides before it unmounts leaves the viewer without a height.
  const bottom = scrollTop + (viewer.getHeight() || Infinity);
  let across: { id: string; instance: ViewerFile; edge: number } | null = null;
  for (const { id, instance } of viewer.getRenderedItems()) {
    const fileTop = viewer.getTopForItem(id);
    if (fileTop === undefined) return null;
    const row = instance.getNumericScrollAnchor(edge - fileTop);
    if (row && fileTop + row.top < bottom) {
      return toTopLine(id, row, fileTop + row.top - edge);
    }
    if (fileTop < edge) across = { id, instance, edge: edge - fileTop };
  }
  const row = across && rowAcross(across.instance, across.edge);
  // The viewer cannot hold a place inside a row while it measures the ones above.
  return across && row ? toTopLine(across.id, row, 0) : null;
}

/**
 * Puts a remounted code view back where its scope was last scrolled. `attach` is the viewer's
 * ref and `flushAfterRender` its post-render handler; the position waits until the content can
 * reach it, loading more files while any remain, and clamps once nothing is left to load.
 */
export function createCodeViewScrollRestore() {
  let scopeKey: string | null = null;
  let settled = true;
  let loadMore: (() => void) | null = null;
  let loadPlaceholder: ((id: string) => boolean) | null = null;
  let viewer: Viewer | undefined;
  // A scope change renders, and moves `scopeKey`, before the viewer it replaces detaches.
  let viewerScopeKey: string | null = null;
  let handle: ScrollRestoreHandle | null = null;
  let pending: SavedPosition | null = null;
  // The user scrolled first: the saved position still loads its files but no longer moves them.
  let userScrolled = false;
  // The attached viewer has reported a position of its own.
  let scrolled = false;
  const flush = () => {
    if (pending === null || !viewer || !handle || viewer.getHeight() === 0) return;
    const { line } = pending;
    if (line !== null && viewer.getTopForItem(line.id) !== undefined) {
      // The viewer drops a scroll to a line it does not have yet.
      if (!userScrolled && loadPlaceholder?.(line.id)) return;
      pending = null;
      if (!userScrolled) handle.scrollTo({ type: "line", ...line, align: "start" });
      return;
    }
    const maxScrollTop = viewer.getScrollHeight() - viewer.getHeight();
    if ((maxScrollTop < pending.scrollTop || line !== null) && !settled) {
      loadMore?.();
      return;
    }
    // Pierre lowers an in-range position target by the sticky header, so the last header's
    // height is unreachable; an item target offset back to the saved position is not lowered.
    if (userScrolled || pending.scrollTop <= 0) {
      pending = null;
      return;
    }
    const anchor = viewer.getRenderedItems()[0];
    const anchorTop = anchor && viewer.getTopForItem(anchor.id);
    if (!anchor || anchorTop === undefined) return;
    const offset = anchorTop - pending.scrollTop;
    pending = null;
    handle.scrollTo({ type: "item", id: anchor.id, align: "start", offset });
  };
  const saveTopLine = () => {
    const saved = viewerScopeKey === null ? undefined : positionByScopeKey.get(viewerScopeKey);
    // Development mounts detach once mid-restore, before any scroll. The offsets can differ after a
    // scroll too: the viewer corrects its own once it has measured new rows.
    if (viewerScopeKey === null || !saved || !viewer || !scrolled) return;
    // Once its rows are gone, a viewer that has to read its offset again gets 0.
    const line = topLine(viewer, viewer.getScrollTop() || saved.scrollTop);
    if (line !== null)
      setBoundedMapEntry(
        positionByScopeKey,
        viewerScopeKey,
        { ...saved, line },
        MAX_CODE_VIEW_SCROLL_POSITIONS,
      );
  };
  return {
    update(
      nextScopeKey: string | null,
      nextSettled: boolean,
      nextLoadMore: (() => void) | null,
      nextLoadPlaceholder: ((id: string) => boolean) | null = null,
    ) {
      scopeKey = nextScopeKey;
      settled = nextSettled;
      loadMore = nextLoadMore;
      loadPlaceholder = nextLoadPlaceholder;
    },
    attach(next: ScrollRestoreHandle | null) {
      handle = next;
      if (next === null) {
        saveTopLine();
        return;
      }
      const instance = next.getInstance();
      if (instance && instance !== viewer) {
        viewer = instance;
        viewerScopeKey = scopeKey;
        pending = scopeKey === null ? null : (positionByScopeKey.get(scopeKey) ?? null);
        userScrolled = false;
        scrolled = false;
      }
      flush();
    },
    onScroll(scrollTop: number, source: object) {
      if (source !== viewer || viewerScopeKey === null) return;
      // A remounted viewer reports the top before anyone scrolls; only later events are the user's.
      if (pending !== null && !userScrolled && scrollTop === 0) return;
      if (pending !== null) userScrolled = true;
      scrolled = true;
      if (scrollTop === 0) positionByScopeKey.delete(viewerScopeKey);
      else
        setBoundedMapEntry(
          positionByScopeKey,
          viewerScopeKey,
          { scrollTop, line: null },
          MAX_CODE_VIEW_SCROLL_POSITIONS,
        );
    },
    /** Something else positions the viewer, such as a file reveal or collapsing every file. */
    discard() {
      pending = null;
      userScrolled = false;
      if (scopeKey !== null) positionByScopeKey.delete(scopeKey);
    },
    flush,
    // A scroll requested inside a render pass settles on estimated heights, before wrapped lines
    // around the target are measured.
    flushAfterRender() {
      if (pending !== null) queueMicrotask(flush);
    },
  };
}

export function useCodeViewScrollRestore(
  scopeKey: string | null,
  settled: boolean,
  loadMore: (() => void) | null,
  /** Requests an item listed before its lines are loaded; false once it has them. */
  loadPlaceholder: ((id: string) => boolean) | null = null,
) {
  const [restore] = useState(createCodeViewScrollRestore);
  restore.update(scopeKey, settled, loadMore, loadPlaceholder);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a loaded batch can leave the viewer's rendered items alone, so no ref or post-render call re-checks the pending position
  useEffect(() => restore.flush());
  return restore;
}
