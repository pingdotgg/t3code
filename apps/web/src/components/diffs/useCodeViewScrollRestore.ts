import type { CodeViewScrollTarget } from "@pierre/diffs";
import { useEffect, useLayoutEffect, useState } from "react";

// StyledDiffCodeView's diffHeaderHeight.
const STICKY_HEADER_HEIGHT = 32;

interface Viewer {
  getHeight(): number;
  getScrollHeight(): number;
  getRenderedItems(): ReadonlyArray<{ id: string; element?: HTMLElement }>;
  getTopForItem(id: string): number | undefined;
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

interface ScrollAnchor {
  readonly id: string;
  /** How far below the item's top the viewport started. */
  readonly offset: number;
}

interface SavedPosition {
  readonly scrollTop: number;
  // Files above that load or collapse after a remount move the pixel offset to another file.
  readonly anchor: ScrollAnchor | null;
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

// The rendered item whose top is nearest above the scroll position, with the distance below it.
function anchorAt(viewer: Viewer, scrollTop: number): ScrollAnchor | null {
  let anchor: ScrollAnchor | null = null;
  for (const { id } of viewer.getRenderedItems()) {
    const top = viewer.getTopForItem(id);
    if (
      top !== undefined &&
      top <= scrollTop &&
      (anchor === null || top > scrollTop - anchor.offset)
    ) {
      anchor = { id, offset: scrollTop - top };
    }
  }
  return anchor;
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
  let isPending: (id: string) => boolean = () => false;
  let viewer: Viewer | undefined;
  let handle: ScrollRestoreHandle | null = null;
  let pending: SavedPosition | null = null;
  // The user scrolled first: the saved position still loads its files but no longer moves them.
  let userScrolled = false;
  const flush = () => {
    if (pending === null || !viewer || !handle || viewer.getHeight() === 0) return;
    const { line } = pending;
    if (!userScrolled && line !== null && viewer.getTopForItem(line.id) !== undefined) {
      pending = null;
      // A pending file has no rows to land a line on, so its header stands in.
      handle.scrollTo(
        isPending(line.id)
          ? { type: "item", id: line.id, align: "start" }
          : { type: "line", ...line, align: "start" },
      );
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
    const { anchor } = pending;
    if (anchor !== null && viewer.getTopForItem(anchor.id) !== undefined) {
      pending = null;
      // Pierre lands an item target at the item's top less the offset.
      const offset = isPending(anchor.id) ? 0 : -anchor.offset;
      handle.scrollTo({ type: "item", id: anchor.id, align: "start", offset });
      return;
    }
    const first = viewer.getRenderedItems()[0];
    const firstTop = first && viewer.getTopForItem(first.id);
    if (!first || firstTop === undefined) return;
    const offset = firstTop - pending.scrollTop;
    pending = null;
    handle.scrollTo({ type: "item", id: first.id, align: "start", offset });
  };
  return {
    update(
      nextScopeKey: string | null,
      nextSettled: boolean,
      nextLoadMore: (() => void) | null,
      nextIsPending: (id: string) => boolean = () => false,
    ) {
      scopeKey = nextScopeKey;
      settled = nextSettled;
      loadMore = nextLoadMore;
      isPending = nextIsPending;
    },
    attach(next: ScrollRestoreHandle | null) {
      handle = next;
      const instance = next?.getInstance();
      if (instance && instance !== viewer) {
        viewer = instance;
        pending = scopeKey === null ? null : (positionByScopeKey.get(scopeKey) ?? null);
        userScrolled = false;
      }
      flush();
    },
    onScroll(scrollTop: number, source: object) {
      if (source !== viewer || !viewer || scopeKey === null) return;
      // A remounted viewer reports the top before anyone scrolls; only later events are the user's.
      if (pending !== null && !userScrolled && scrollTop === 0) return;
      if (pending !== null) userScrolled = true;
      if (scrollTop === 0) {
        positionByScopeKey.delete(scopeKey);
        return;
      }
      const anchor = anchorAt(viewer, scrollTop);
      positionByScopeKey.set(scopeKey, { scrollTop, anchor, line: null });
    },
    /** Before the viewer unmounts, while the rows the user left are still laid out. */
    leave() {
      const saved = scopeKey === null ? undefined : positionByScopeKey.get(scopeKey);
      // Development mounts run this cleanup once mid-restore, at another offset.
      if (scopeKey === null || !saved || !viewer || viewer.getScrollTop() !== saved.scrollTop)
        return;
      // Rows can lag a fast scroll; read the anchor here, once they catch up.
      const anchor = anchorAt(viewer, saved.scrollTop) ?? saved.anchor;
      positionByScopeKey.set(scopeKey, { ...saved, anchor, line: topLine(viewer) ?? saved.line });
    },
    /** Something else positions the viewer, such as a file reveal or collapsing every file. */
    discard() {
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
  isPending: (id: string) => boolean = () => false,
) {
  const [restore] = useState(createCodeViewScrollRestore);
  restore.update(scopeKey, settled, loadMore, isPending);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a loaded batch can leave the viewer's rendered items alone, so no ref or post-render call re-checks the pending position
  useEffect(() => restore.flush());
  // A layout cleanup runs before the DOM is removed and before the child viewer tears down.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the line on screen as the viewer unmounts
  useLayoutEffect(() => () => restore.leave(), [restore]);
  return restore;
}
