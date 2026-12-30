import type { CodeViewScrollTarget, NumericScrollLineAnchor } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

function viewer(scrollHeight: number, line?: NumericScrollLineAnchor) {
  const instance = {
    scrollHeight,
    height: 500,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getRenderedItems: () => [
      {
        id: "notes.txt",
        instance: { getVirtualizedHeight: () => 2000, getNumericScrollAnchor: () => line },
      },
    ],
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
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
  it.each([
    {
      place: "line",
      scrollTop: 644,
      line: { lineNumber: 18, side: "additions" as const, top: 560 },
      target: { type: "line", lineNumber: 18, side: "additions", offset: 4 },
    },
    { place: "folded file", scrollTop: 100, line: undefined, target: { type: "item", offset: 20 } },
  ])(
    "puts a remounted viewer back at the $place it left, not the same offset",
    ({ place, scrollTop, line, target }) => {
      const first = viewer(10_000, line);
      const left = mount(place, first);
      left.onScroll(scrollTop, first.instance);
      left.attach(null);

      const again = viewer(10_160);
      mount(place, again);
      expect(again.targets).toEqual([{ id: "notes.txt", align: "start", ...target }]);
    },
  );
});
