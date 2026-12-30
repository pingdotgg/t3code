import type { CodeViewScrollTarget, NumericScrollLineAnchor } from "@pierre/diffs";
import { useEffect, useState } from "react";

// StyledDiffCodeView's diffHeaderHeight.
const STICKY_HEADER_HEIGHT = 32;

interface Viewer {
  getHeight(): number;
  getScrollHeight(): number;
  getRenderedItems(): ReadonlyArray<{
    id: string;
    element?: HTMLElement;
    instance: {
      getVirtualizedHeight(): number;
      getNumericScrollAnchor(localViewportTop: number): NumericScrollLineAnchor | undefined;
    };
  }>;
  getTopForItem(id: string): number | undefined;
  getContainerElement(): HTMLElement | undefined;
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

interface TopTarget {
  readonly id: string;
  readonly scrollTo: CodeViewScrollTarget;
  // How far below the file's top the content must be able to scroll before the target is reached.
  readonly depth: number;
}

interface SavedPosition {
  readonly scrollTop: number;
  // Rows the viewer has not drawn since a remount, such as review threads, have estimated
  // heights, so the same scrollTop can land lines away; the file or line at the top does not.
  readonly target: TopTarget | null;
}

// Session-only, like the panel's folds.
const positionByScopeKey = new Map<string, SavedPosition>();

// Looks under whatever covers the diff: the menu that switches it is still open when it detaches.
function hitRow(root: ShadowRoot, bounds: DOMRect, y: number, selector: string) {
  // A split diff's midpoint is the gap between its panes; try the new pane, then the old.
  for (const fraction of [0.5, 0.75, 0.25]) {
    for (const hit of root.elementsFromPoint(bounds.left + bounds.width * fraction, y)) {
      const row = hit.closest(selector);
      if (row) return row;
    }
  }
  return null;
}

// The first line under the sticky file header, by hit tests in the file's shadow root.
function topLine(viewer: Viewer): TopLine | null {
  const container = viewer.getContainerElement();
  if (!container) return null;
  const y = container.getBoundingClientRect().top + STICKY_HEADER_HEIGHT + 1;
  for (const { id, element } of viewer.getRenderedItems()) {
    const bounds = element?.getBoundingClientRect();
    if (!bounds || bounds.top > y || bounds.bottom <= y) continue;
    const root = element?.shadowRoot;
    if (!root) return null;
    let row = hitRow(root, bounds, y, "[data-line]");
    if (!row) {
      const separator = hitRow(root, bounds, y, "[data-separator]");
      if (separator) {
        row = hitRow(root, bounds, separator.getBoundingClientRect().bottom + 1, "[data-line]");
      }
    }
    // A row cut by the header is not the first one the user could read.
    const next = row?.nextElementSibling;
    if (row && row.getBoundingClientRect().top < y - 1 && next?.hasAttribute("data-line")) {
      row = next;
    }
    const lineNumber = Number(row?.getAttribute("data-line"));
    if (!row || !Number.isInteger(lineNumber)) return null;
    const side =
      row.getAttribute("data-line-type") === "change-deletion" ||
      row.closest("[data-deletions]") != null
        ? "deletions"
        : "additions";
    return { id, lineNumber, side };
  }
  return null;
}

// The file whose header is below the top edge, else the first line under the sticky header.
function topTarget(viewer: Viewer, scrollTop: number): TopTarget | null {
  const visibleTop = scrollTop + STICKY_HEADER_HEIGHT;
  for (const { id, instance } of viewer.getRenderedItems()) {
    const top = viewer.getTopForItem(id);
    if (top === undefined) continue;
    const bottom = top + instance.getVirtualizedHeight();
    if (bottom <= visibleTop) continue;
    const depth = scrollTop - top;
    if (depth < 0) {
      return { id, scrollTo: { type: "item", id, align: "start", offset: -depth }, depth };
    }
    // A closing sheet takes its rows out of the page before the viewer detaches, so no hit test
    // finds them; the viewer still has their measured heights.
    const anchor = viewer.getContainerElement()?.isConnected
      ? topLine(viewer)
      : instance.getNumericScrollAnchor(visibleTop - top);
    if (!anchor) continue;
    const { lineNumber, side } = anchor;
    return {
      id,
      scrollTo: {
        type: "line",
        id,
        lineNumber,
        align: "start",
        ...(side && { side }),
        ...("top" in anchor && { offset: top + anchor.top - visibleTop }),
      },
      // A file that filled the view has room below the line by itself.
      depth: bottom >= scrollTop + viewer.getHeight() ? 0 : depth,
    };
  }
  return null;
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
  // The scope's saved position is this viewer's own, not one it has yet to restore.
  let positionSaved = false;
  const flush = () => {
    if (pending === null || !viewer || !handle || viewer.getHeight() === 0) return;
    const { target } = pending;
    const maxScrollTop = viewer.getScrollHeight() - viewer.getHeight();
    const fileTop = target === null ? undefined : viewer.getTopForItem(target.id);
    if (target !== null && fileTop !== undefined) {
      // The viewer drops a scroll to a line it does not have yet.
      if (!userScrolled && target.scrollTo.type === "line" && loadPlaceholder?.(target.id)) return;
      // It also clamps a scroll past its end for good, even when more files load below.
      if (settled || fileTop + target.depth <= maxScrollTop) {
        pending = null;
        if (!userScrolled) handle.scrollTo(target.scrollTo);
        return;
      }
    }
    if ((maxScrollTop < pending.scrollTop || target !== null) && !settled) {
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
  const saveTopTarget = () => {
    // Development mounts detach once mid-restore, at another offset.
    if (viewerScopeKey === null || !viewer || !positionSaved) return;
    const saved = positionByScopeKey.get(viewerScopeKey);
    if (!saved) return;
    const target = topTarget(viewer, saved.scrollTop);
    if (target !== null) positionByScopeKey.set(viewerScopeKey, { ...saved, target });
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
        // React clears the viewer's ref before the viewer drops its rows and their heights.
        saveTopTarget();
        return;
      }
      const instance = next.getInstance();
      if (instance && instance !== viewer) {
        viewer = instance;
        viewerScopeKey = scopeKey;
        pending = scopeKey === null ? null : (positionByScopeKey.get(scopeKey) ?? null);
        userScrolled = false;
        positionSaved = false;
      }
      flush();
    },
    onScroll(scrollTop: number, source: object) {
      if (source !== viewer || viewerScopeKey === null) return;
      // A remounted viewer reports the top before anyone scrolls; only later events are the user's.
      if (pending !== null && !userScrolled && scrollTop === 0) return;
      if (pending !== null) userScrolled = true;
      positionSaved = true;
      if (scrollTop === 0) positionByScopeKey.delete(viewerScopeKey);
      else positionByScopeKey.set(viewerScopeKey, { scrollTop, target: null });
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
