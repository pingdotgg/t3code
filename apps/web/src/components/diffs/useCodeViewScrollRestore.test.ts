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
  it.each([4000, 9469, 9500])(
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

  it("loads more files until the position is reachable, then gives up once none remain", () => {
    const first = viewer(10_000);
    mount("thread-c", first).onScroll(4000, first.instance);

    const loading = viewer(700);
    let batches = 0;
    const restore = mount("thread-c", loading, false, () => {
      batches += 1;
    });
    restore.onScroll(0, loading.instance);
    restore.flush();
    expect(loading.scrolls).toEqual([]);
    expect(batches).toBe(2);
    loading.instance.scrollHeight = 10_000;
    restore.flush();
    restore.flush();
    expect(loading.scrolls).toEqual([4000]);

    const shrunk = viewer(2000);
    const settling = mount("thread-c", shrunk, false);
    settling.flush();
    expect(shrunk.scrolls).toEqual([]);
    settling.update("thread-c", true, null);
    settling.flush();
    expect(shrunk.scrolls).toEqual([1500]);
  });

  it("keeps loading but stays where the user scrolls while the saved position is pending", () => {
    const first = viewer(10_000);
    mount("thread-e", first).onScroll(4000, first.instance);

    const loading = viewer(700);
    let batches = 0;
    const restore = mount("thread-e", loading, false, () => {
      batches += 1;
    });
    restore.onScroll(0, loading.instance);
    restore.onScroll(150, loading.instance);
    restore.onScroll(0, loading.instance);
    restore.flush();
    expect(batches).toBe(2);
    loading.instance.scrollHeight = 10_000;
    restore.update("thread-e", true, null);
    restore.flush();
    expect(loading.scrolls).toEqual([]);

    const again = viewer(10_000);
    mount("thread-e", again);
    expect(again.scrolls).toEqual([]);
  });

  it("forgets a position that a reveal or collapsing every file replaced", () => {
    const first = viewer(10_000);
    const restore = mount("thread-d", first);
    restore.onScroll(4000, first.instance);
    restore.discard();

    const again = viewer(10_000);
    mount("thread-d", again);
    expect(again.scrolls).toEqual([]);
  });
});
