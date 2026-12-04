import type { CodeViewScrollTarget } from "@pierre/diffs";
import { useEffect, useState } from "react";

interface Viewer {
  getScrollTop(): number;
  getHeight(): number;
  getRenderedItems(): ReadonlyArray<{ id: string }>;
  getTopForItem(id: string): number | undefined;
}

interface ScrollRestoreHandle {
  getInstance(): Viewer | undefined;
  getItem(id: string): { collapsed?: boolean } | undefined;
  scrollTo(target: CodeViewScrollTarget): void;
}

interface ScrollAnchor {
  readonly id: string;
  /** How far below the item's top the viewport started. */
  readonly offset: number;
}

// Session-only, like the panel's folds.
const anchorByScopeKey = new Map<string, ScrollAnchor>();

/**
 * Puts a remounted code view back on the file its scope was last scrolled to. `attach` is the
 * viewer's ref and `flush` its post-render handler. The position is kept as a file and an offset
 * into it, not pixels, so files above that load or collapse later do not move it to another file.
 */
export function createCodeViewScrollRestore() {
  let scopeKey: string | null = null;
  let viewer: Viewer | undefined;
  let handle: ScrollRestoreHandle | null = null;
  let pending: ScrollAnchor | null = null;
  // The saved file was still a bare header, so the viewer sits on its top until its body renders.
  let onHeader = false;
  // The user scrolled first: the saved position no longer moves them.
  let userScrolled = false;
  const save = (scrollTop: number) => {
    if (!viewer || scopeKey === null) return;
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
    if (scrollTop === 0) anchorByScopeKey.delete(scopeKey);
    // A jump past the rendered items finds none until the viewer renders the new range.
    else if (anchor !== null) anchorByScopeKey.set(scopeKey, anchor);
  };
  const flush = () => {
    if (!viewer || !handle || viewer.getHeight() === 0) return;
    if (pending === null) {
      save(viewer.getScrollTop());
      return;
    }
    if (viewer.getRenderedItems().length === 0) return;
    if (userScrolled || viewer.getTopForItem(pending.id) === undefined) {
      pending = null;
      return;
    }
    const { id, offset } = pending;
    // A file whose patch is not loaded yet is a collapsed header shorter than the saved offset.
    if (offset > 0 && handle.getItem(id)?.collapsed === true) {
      if (!onHeader) {
        onHeader = true;
        handle.scrollTo({ type: "item", id, align: "start" });
      }
      return;
    }
    pending = null;
    // Pierre lands an item target at the item's top less the offset.
    handle.scrollTo({ type: "item", id, align: "start", offset: -offset });
  };
  return {
    update(nextScopeKey: string | null) {
      scopeKey = nextScopeKey;
    },
    attach(next: ScrollRestoreHandle | null) {
      handle = next;
      const instance = next?.getInstance();
      if (instance && instance !== viewer) {
        viewer = instance;
        pending = scopeKey === null ? null : (anchorByScopeKey.get(scopeKey) ?? null);
        onHeader = false;
        userScrolled = false;
      }
      flush();
    },
    onScroll(scrollTop: number, source: object) {
      if (source !== viewer || !viewer || scopeKey === null) return;
      if (pending !== null && !userScrolled) {
        // A remounted viewer reports the top before anyone scrolls, and landing on the saved
        // file's header is this restore's own scroll; only other events are the user's.
        if (scrollTop === 0) return;
        if (onHeader && scrollTop === viewer.getTopForItem(pending.id)) return;
        userScrolled = true;
      }
      save(scrollTop);
    },
    /** Something else positions the viewer, such as a file reveal or collapsing every file. */
    discard() {
      pending = null;
      onHeader = false;
      userScrolled = false;
      if (scopeKey !== null) anchorByScopeKey.delete(scopeKey);
    },
    flush,
  };
}

export function useCodeViewScrollRestore(scopeKey: string | null) {
  const [restore] = useState(createCodeViewScrollRestore);
  restore.update(scopeKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer can gain its height without a post-render call, so a pending position is re-checked after each render
  useEffect(() => restore.flush());
  return restore;
}
