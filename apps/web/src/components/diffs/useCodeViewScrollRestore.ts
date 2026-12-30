import type {
  CodeViewItemScrollTarget,
  CodeViewLineScrollTarget,
  CodeViewScrollTarget,
  NumericScrollLineAnchor,
} from "@pierre/diffs";
import { useEffect, useState } from "react";

// StyledDiffCodeView's diffHeaderHeight.
const STICKY_HEADER_HEIGHT = 32;

interface Viewer {
  getHeight(): number;
  getScrollHeight(): number;
  getRenderedItems(): ReadonlyArray<{
    id: string;
    instance: {
      getVirtualizedHeight(): number;
      getNumericScrollAnchor(localViewportTop: number): NumericScrollLineAnchor | undefined;
    };
  }>;
  getTopForItem(id: string): number | undefined;
}

interface ScrollRestoreHandle {
  getInstance(): Viewer | undefined;
  scrollTo(target: CodeViewScrollTarget): void;
}

type TopTarget = (CodeViewLineScrollTarget | CodeViewItemScrollTarget) & {
  readonly offset: number;
};

interface SavedPosition {
  readonly scrollTop: number;
  // Rows the viewer has not drawn since a remount, such as review threads, have estimated
  // heights, so the same scrollTop can land lines away; the line or file at the top does not.
  readonly target: TopTarget | null;
}

// Session-only, like the panel's folds.
const positionByScopeKey = new Map<string, SavedPosition>();

// The first line under the sticky file header, or the file itself when it shows no lines. Reads the
// viewer's measurements, not the page: a closing sheet takes the rows out before the viewer detaches.
function topTarget(viewer: Viewer, scrollTop: number): TopTarget | null {
  const visibleTop = scrollTop + STICKY_HEADER_HEIGHT;
  for (const { id, instance } of viewer.getRenderedItems()) {
    const top = viewer.getTopForItem(id);
    if (top === undefined || top + instance.getVirtualizedHeight() <= visibleTop) continue;
    const line = instance.getNumericScrollAnchor(visibleTop - top);
    if (line) {
      const { lineNumber, side } = line;
      const offset = top + line.top - visibleTop;
      return { type: "line", id, lineNumber, ...(side && { side }), align: "start", offset };
    }
    if (top >= scrollTop) return { type: "item", id, align: "start", offset: top - scrollTop };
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
    const targetTop = target === null ? undefined : viewer.getTopForItem(target.id);
    // A file near the end of a batch reaches its place once the files below it are listed.
    const reachable =
      settled || target?.type !== "item" || (targetTop ?? 0) - target.offset <= maxScrollTop;
    if (target !== null && targetTop !== undefined && reachable) {
      // The viewer drops a scroll to a line it does not have yet.
      if (!userScrolled && target.type === "line" && loadPlaceholder?.(target.id)) return;
      pending = null;
      if (!userScrolled) handle.scrollTo(target);
      return;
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
        // React clears this ref before the viewer drops its measurements.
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
