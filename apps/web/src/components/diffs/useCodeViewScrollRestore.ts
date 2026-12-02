import type { CodeViewScrollTarget } from "@pierre/diffs";
import { useEffect, useState } from "react";

interface Viewer {
  getHeight(): number;
  getScrollHeight(): number;
  getRenderedItems(): ReadonlyArray<{ id: string }>;
  getTopForItem(id: string): number | undefined;
}

interface ScrollRestoreHandle {
  getInstance(): Viewer | undefined;
  scrollTo(target: CodeViewScrollTarget): void;
}

// Session-only, like the panel's folds.
const scrollTopByScopeKey = new Map<string, number>();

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
  let pending: number | null = null;
  const flush = () => {
    if (pending === null || !viewer || !handle || viewer.getHeight() === 0) return;
    const maxScrollTop = viewer.getScrollHeight() - viewer.getHeight();
    if (maxScrollTop < pending && !settled) {
      loadMore?.();
      return;
    }
    // Pierre lowers an in-range position target by the sticky header, so the last header's
    // height is unreachable; an item target offset back to the saved position is not lowered.
    const anchor = viewer.getRenderedItems()[0];
    const anchorTop = anchor && viewer.getTopForItem(anchor.id);
    if (pending > 0 && (!anchor || anchorTop === undefined)) return;
    const position = pending;
    pending = null;
    if (position > 0 && anchor && anchorTop !== undefined) {
      handle.scrollTo({
        type: "item",
        id: anchor.id,
        align: "start",
        offset: anchorTop - position,
      });
    }
  };
  return {
    update(nextScopeKey: string | null, nextSettled: boolean, nextLoadMore: (() => void) | null) {
      scopeKey = nextScopeKey;
      settled = nextSettled;
      loadMore = nextLoadMore;
    },
    attach(next: ScrollRestoreHandle | null) {
      handle = next;
      const instance = next?.getInstance();
      if (instance && instance !== viewer) {
        viewer = instance;
        pending = scopeKey === null ? null : (scrollTopByScopeKey.get(scopeKey) ?? null);
      }
      flush();
    },
    onScroll(scrollTop: number, source: object) {
      if (source !== viewer || pending !== null || scopeKey === null) return;
      scrollTopByScopeKey.set(scopeKey, scrollTop);
    },
    /** Something else positions the viewer, such as a file reveal or collapsing every file. */
    discard() {
      pending = null;
      if (scopeKey !== null) scrollTopByScopeKey.delete(scopeKey);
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
  return restore;
}
