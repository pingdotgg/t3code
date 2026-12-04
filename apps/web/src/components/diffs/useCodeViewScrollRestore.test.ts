import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

function viewer(tops: Record<string, number>, height = 500) {
  const instance = {
    tops,
    height,
    getHeight: () => instance.height,
    getRenderedItems: () => Object.keys(instance.tops).map((id) => ({ id })),
    getTopForItem: (id: string) => instance.tops[id],
  };
  // Where Pierre lands each request: an item target at its top less the offset.
  const scrolls: number[] = [];
  return {
    instance,
    scrolls,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => {
      if (target.type !== "item") throw new Error(`unexpected ${target.type} target`);
      scrolls.push(instance.tops[target.id]! - (target.offset ?? 0));
    },
  };
}

function mount(scopeKey: string, view: ReturnType<typeof viewer>) {
  const restore = createCodeViewScrollRestore();
  restore.update(scopeKey);
  restore.attach(view);
  return restore;
}

const layout = { "a.ts": 0, "b.ts": 1000, "c.ts": 3000 };

describe("createCodeViewScrollRestore", () => {
  it("puts a remounted viewer back at its scope's position, not another scope's", () => {
    const first = viewer(layout);
    mount("thread-a", first).onScroll(1200, first.instance);
    const other = viewer(layout);
    mount("thread-b", other).onScroll(3100, other.instance);

    const again = viewer(layout);
    mount("thread-a", again);
    expect(again.scrolls).toEqual([1200]);
  });

  it("keeps the saved file in view when files above it change height", () => {
    const first = viewer(layout);
    mount("thread-c", first).onScroll(1200, first.instance);

    const grown = viewer({ "a.ts": 0, "b.ts": 4000, "c.ts": 6000 });
    mount("thread-c", grown);
    expect(grown.scrolls).toEqual([4200]);
  });

  it("waits for the viewer to have a height", () => {
    const first = viewer(layout);
    mount("thread-e", first).onScroll(3050, first.instance);

    const hidden = viewer(layout, 0);
    const restore = mount("thread-e", hidden);
    expect(hidden.scrolls).toEqual([]);
    hidden.instance.height = 500;
    restore.flush();
    expect(hidden.scrolls).toEqual([3050]);
  });

  it("stays where the user scrolls while the saved position is pending", () => {
    const first = viewer(layout);
    mount("thread-f", first).onScroll(1200, first.instance);

    const hidden = viewer(layout, 0);
    const restore = mount("thread-f", hidden);
    restore.onScroll(0, hidden.instance);
    restore.onScroll(150, hidden.instance);
    hidden.instance.height = 500;
    restore.flush();
    expect(hidden.scrolls).toEqual([]);
  });

  it("drops a position whose file left the diff", () => {
    const first = viewer(layout);
    mount("thread-g", first).onScroll(3100, first.instance);

    const shrunk = viewer({ "a.ts": 0, "b.ts": 1000 });
    mount("thread-g", shrunk);
    expect(shrunk.scrolls).toEqual([]);
  });

  it("forgets a position that a reveal or collapsing every file replaced", () => {
    const first = viewer(layout);
    const restore = mount("thread-d", first);
    restore.onScroll(1200, first.instance);
    restore.discard();

    const again = viewer(layout);
    mount("thread-d", again);
    expect(again.scrolls).toEqual([]);
  });
});
