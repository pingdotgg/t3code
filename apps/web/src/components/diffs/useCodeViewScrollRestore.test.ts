import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

function viewer(scrollHeight: number, height = 500) {
  const instance = {
    scrollHeight,
    height,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getRenderedItems: () => [{ id: "notes.txt" }],
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
  };
  // Where Pierre lands each request: an item target at its top less the offset, clamped.
  const scrolls: number[] = [];
  return {
    instance,
    scrolls,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => {
      if (target.type !== "item") throw new Error(`unexpected ${target.type} target`);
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
});
