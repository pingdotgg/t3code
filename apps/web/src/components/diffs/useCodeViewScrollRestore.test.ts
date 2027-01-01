import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

type Row = { lineNumber: number; top: number };

const file = (rows: Row[]) => ({
  getNumericScrollAnchor: (top: number) => rows.find((row) => row.top >= top),
});

function viewer(scrollHeight: number, height = 500, rows: Row[] = []) {
  const instance = {
    scrollHeight,
    height,
    scrollTop: 0,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getScrollTop: () => instance.scrollTop,
    getRenderedItems: () => [{ id: "notes.txt", instance: file(rows) }],
    getTopForItem: (id: string): number | undefined => (id === "notes.txt" ? 120 : undefined),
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
  view: Parameters<ReturnType<typeof createCodeViewScrollRestore>["attach"]>[0],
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
    const first = viewer(10_000, 500, [
      { lineNumber: 17, top: 540 },
      { lineNumber: 18, top: 560 },
    ]);
    const left = mount("line-scope", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    // A closed sheet's scroller is hidden or out of the document and reads 0.
    first.instance.scrollTop = 0;
    first.instance.height = 0;
    left.attach(null);

    const again = viewer(10_160);
    mount("line-scope", again);
    expect(again.targets).toEqual([
      {
        type: "line",
        id: "notes.txt",
        lineNumber: 18,
        side: "additions",
        offset: 4,
        align: "start",
      },
    ]);
  });

  it("anchors to the first line of a file whose header is just below the top", () => {
    const first = viewer(10_000);
    first.instance.getRenderedItems = () => [
      { id: "above.txt", instance: file([{ lineNumber: 40, top: 580 }]) },
      { id: "notes.txt", instance: file([{ lineNumber: 42, top: 56 }]) },
    ];
    first.instance.getTopForItem = (id) => (id === "above.txt" ? 0 : 664);
    const left = mount("below-header", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    left.attach(null);

    const again = viewer(10_500);
    mount("below-header", again);
    expect(again.targets).toEqual([
      {
        type: "line",
        id: "notes.txt",
        lineNumber: 42,
        side: "additions",
        offset: 44,
        align: "start",
      },
    ]);
  });
});
