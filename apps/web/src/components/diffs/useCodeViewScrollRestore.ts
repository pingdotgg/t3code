import type { CodeViewScrollTarget } from "@pierre/diffs";
import { useEffect, useState } from "react";

// StyledDiffCodeView's diffHeaderHeight.
const STICKY_HEADER_HEIGHT = 32;
// Capture the top line once scrolling settles so a portal sheet still has it if its DOM detaches before ref cleanup.
const SAVE_TOP_LINE_DEBOUNCE_MS = 250;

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

interface SavedPosition {
  readonly scrollTop: number;
  // Rows the viewer has not drawn since a remount, such as review threads, have estimated
  // heights, so the same scrollTop can land lines away; the line at the top does not.
  readonly line: TopLine | null;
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
  if (!container || container.isConnected === false) return null;
  const containerBounds = container.getBoundingClientRect();
  if (containerBounds.width === 0 && containerBounds.bottom <= containerBounds.top) return null;
  const y = containerBounds.top + STICKY_HEADER_HEIGHT + 1;
  for (const { id, element } of viewer.getRenderedItems()) {
    const bounds = element?.getBoundingClientRect();
    if (!bounds || bounds.top > y || bounds.bottom <= y) continue;
    const root = element?.shadowRoot;
    if (!root) return null;
    let row = hitRow(root, bounds, y, "[data-line]");
    let fromHeader = false;
    if (!row) {
      const separator = hitRow(root, bounds, y, "[data-separator]");
      if (separator) {
        row = hitRow(root, bounds, separator.getBoundingClientRect().bottom + 1, "[data-line]");
      } else {
        const header = hitRow(root, bounds, y, "[data-diffs-header]");
        if (header) {
          fromHeader = true;
          const afterHeaderY = header.getBoundingClientRect().bottom + 1;
          row = hitRow(root, bounds, afterHeaderY, "[data-line]");
          if (!row) {
            const headerSeparator = hitRow(root, bounds, afterHeaderY, "[data-separator]");
            if (headerSeparator) {
              row = hitRow(
                root,
                bounds,
                headerSeparator.getBoundingClientRect().bottom + 1,
                "[data-line]",
              );
            }
          }
          if (!row) {
            row = root.querySelector?.("[data-line]") ?? null;
          }
        }
      }
    }
    // A row cut by the header is not the first one the user could read.
    const next = row?.nextElementSibling;
    if (
      !fromHeader &&
      row &&
      row.getBoundingClientRect().top < y - 1 &&
      next?.hasAttribute("data-line")
    ) {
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
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelSaveTimer = () => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  };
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
    // Development mounts detach once mid-restore, at another offset.
    if (viewerScopeKey === null || !saved || !viewer || viewer.getScrollTop() !== saved.scrollTop)
      return;
    const line = topLine(viewer);
    if (line !== null) positionByScopeKey.set(viewerScopeKey, { ...saved, line });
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
        cancelSaveTimer();
        // React clears the viewer's ref before it removes the rows the user left, except in a
        // portal sheet where the debounced save already captured the top line.
        saveTopLine();
        return;
      }
      const instance = next.getInstance();
      if (instance && instance !== viewer) {
        cancelSaveTimer();
        viewer = instance;
        viewerScopeKey = scopeKey;
        pending = scopeKey === null ? null : (positionByScopeKey.get(scopeKey) ?? null);
        userScrolled = false;
      }
      flush();
    },
    onScroll(scrollTop: number, source: object) {
      if (source !== viewer || viewerScopeKey === null) return;
      // A remounted viewer reports the top before anyone scrolls; only later events are the user's.
      if (pending !== null && !userScrolled && scrollTop === 0) return;
      if (pending !== null) userScrolled = true;
      cancelSaveTimer();
      if (scrollTop === 0) {
        positionByScopeKey.delete(viewerScopeKey);
        return;
      }
      positionByScopeKey.set(viewerScopeKey, { scrollTop, line: null });
      saveTimer = setTimeout(() => {
        saveTimer = null;
        saveTopLine();
      }, SAVE_TOP_LINE_DEBOUNCE_MS);
    },
    /** Something else positions the viewer, such as a file reveal or collapsing every file. */
    discard() {
      cancelSaveTimer();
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
