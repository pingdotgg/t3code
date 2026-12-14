import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

const rect = (top: number, bottom = top + 20) => ({ top, bottom, left: 0, width: 600 }) as DOMRect;

// A file whose first readable row under the sticky header is `topLineNumber`.
function renderedFile(topLineNumber: number) {
  const row = {
    getAttribute: (name: string) =>
      name === "data-line" ? String(topLineNumber) : "change-addition",
    getBoundingClientRect: () => rect(33),
    nextElementSibling: null,
  };
  return {
    id: "notes.txt",
    element: {
      getBoundingClientRect: () => rect(-500, 2000),
      shadowRoot: { elementFromPoint: () => ({ closest: () => row }) },
    } as unknown as HTMLElement,
  };
}

function viewer(scrollHeight: number, height = 500, topLineNumber: number | null = null) {
  const instance = {
    scrollHeight,
    height,
    scrollTop: 0,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getScrollTop: () => instance.scrollTop,
    getRenderedItems: () =>
      topLineNumber === null ? [{ id: "notes.txt" }] : [renderedFile(topLineNumber)],
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
    getContainerElement: () =>
      topLineNumber === null
        ? undefined
        : ({ getBoundingClientRect: () => rect(0) } as unknown as HTMLElement),
  };
  // Where Pierre lands each request: an item target at its top less the offset, clamped.
  const scrolls: number[] = [];
  const targets: CodeViewScrollTarget[] = [];
  return {
    instance,
    scrolls,
    targets,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => {
      targets.push(target);
      if (target.type !== "item") return;
      const top = 120 - (target.offset ?? 0);
      scrolls.push(Math.max(0, Math.min(top, instance.scrollHeight - instance.height)));
    },
  };
}

function mount(
  scopeKey: string,
  view: ReturnType<typeof viewer>,
  settled = true,
  loadMore: (() => void) | null = null,
) {
  const restore = createCodeViewScrollRestore();
  restore.update(scopeKey, settled, loadMore);
  restore.attach(view);
  return restore;
}

describe("createCodeViewScrollRestore", () => {
  // 9500 is the very end and 9469 sits within the last sticky header's height of it.
  it.each([4000])(
    "puts a remounted viewer back at its scope's position %i, not another scope's",
    (scrollTop) => {
      const first = viewer(10_000);
      mount(`thread-a-${scrollTop}`, first).onScroll(scrollTop, first.instance);
      const other = viewer(10_000);
      mount(`thread-b-${scrollTop}`, other).onScroll(1200, other.instance);

      const again = viewer(10_000);
      mount(`thread-a-${scrollTop}`, again);
      expect(again.scrolls).toEqual([scrollTop]);
    },
  );

  // Rows not drawn since the remount, such as review threads, have estimated heights.
  it("puts a remounted viewer back at the line it left, not the same offset", () => {
    const first = viewer(10_000, 500, 18);
    const left = mount("line-scope", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    left.leave();

    const again = viewer(10_160);
    mount("line-scope", again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 18, side: "additions", align: "start" },
    ]);
  });

  it("defers and coalesces loadMore across batches and cancels when detached or discarded", async () => {
    const scopeKey = "large-diff-scope";
    const first = viewer(200_000);
    mount(scopeKey, first).onScroll(180_000, first.instance);

    const remounted = viewer(4_000);
    let markRestored = () => {};
    const restored = new Promise<void>((resolve) => {
      markRestored = resolve;
    });
    const baseScrollTo = remounted.scrollTo;
    remounted.scrollTo = (target) => {
      baseScrollTo(target);
      markRestored();
    };
    let batches = 0;
    const restore = createCodeViewScrollRestore();
    const loadMore = () => {
      batches += 1;
      remounted.instance.scrollHeight += 3_000;
      const settled = remounted.instance.scrollHeight >= 200_000;
      restore.update(scopeKey, settled, settled ? null : loadMore);
      restore.flush();
    };
    restore.update(scopeKey, false, loadMore);
    restore.attach(remounted);
    restore.flush();
    restore.flush();

    // Never runs synchronously during attach/flush, and coalesces repeated flushes in one turn.
    expect(batches).toBe(0);
    await Promise.resolve();
    expect(batches).toBe(1);

    await restored;
    expect(batches).toBeGreaterThan(50);
    expect(remounted.scrolls).toEqual([180_000]);

    // Detaching or discarding before the microtask runs cancels the pending loadMore call.
    const cancelScope = "cancel-load-scope";
    const saved = viewer(20_000);
    mount(cancelScope, saved).onScroll(15_000, saved.instance);
    let cancelledCalls = 0;
    const detached = createCodeViewScrollRestore();
    detached.update(cancelScope, false, () => {
      cancelledCalls += 1;
    });
    detached.attach(viewer(2_000));
    detached.attach(null);
    await Promise.resolve();
    expect(cancelledCalls).toBe(0);

    const discarded = createCodeViewScrollRestore();
    discarded.update(cancelScope, false, () => {
      cancelledCalls += 1;
    });
    discarded.attach(viewer(2_000));
    discarded.discard();
    await Promise.resolve();
    expect(cancelledCalls).toBe(0);
  });
});
