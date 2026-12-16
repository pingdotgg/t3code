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

function viewer(
  scrollHeight: number,
  height = 500,
  topLineNumber: number | null = null,
  tops: Record<string, number> = { "notes.txt": 120 },
) {
  const instance = {
    scrollHeight,
    height,
    scrollTop: 0,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getScrollTop: () => instance.scrollTop,
    getRenderedItems: () =>
      topLineNumber === null
        ? Object.keys(tops).map((id) => ({ id }))
        : [renderedFile(topLineNumber)],
    getTopForItem: (id: string) => tops[id],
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
      const top = tops[target.id]! - (target.offset ?? 0);
      scrolls.push(Math.max(0, Math.min(top, instance.scrollHeight - instance.height)));
    },
  };
}

function mount(
  scopeKey: string,
  view: ReturnType<typeof viewer>,
  settled = true,
  loadMore: (() => void) | null = null,
  isPending: (id: string) => boolean = () => false,
) {
  const restore = createCodeViewScrollRestore();
  restore.update(scopeKey, settled, loadMore, isPending);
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

  it("puts a remounted viewer back on its scope's file after files above it change height", () => {
    const first = viewer(10_000, 500, null, { "a.ts": 0, "b.ts": 1000, "c.ts": 3000 });
    mount("grown-scope", first).onScroll(1200, first.instance);

    const grown = viewer(10_000, 500, null, { "a.ts": 0, "b.ts": 4000, "c.ts": 6000 });
    mount("grown-scope", grown);
    expect(grown.scrolls).toEqual([4200]);
  });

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

  it("reads the anchor at unmount when a jump outran the rendered rows", () => {
    const first = viewer(10_000, 500, null, { "a.ts": 0, "b.ts": 1000, "c.ts": 3000 });
    let rendered = ["c.ts"];
    first.instance.getRenderedItems = () => rendered.map((id) => ({ id }));
    const left = mount("jump-scope", first);
    first.instance.scrollTop = 1200;
    left.onScroll(1200, first.instance);
    rendered = ["b.ts"];
    left.leave();

    const again = viewer(10_000, 500, null, { "a.ts": 0, "b.ts": 4000, "c.ts": 6000 });
    mount("jump-scope", again);
    expect(again.targets).toEqual([{ type: "item", id: "b.ts", align: "start", offset: -200 }]);
  });

  // A pending file has no rows yet, so an offset into it would land past its header.
  it("lands on a pending anchor's header instead of offsetting into its unloaded rows", () => {
    const first = viewer(10_000, 500, null, { "notes.txt": 120 });
    mount("pending-scope", first).onScroll(170, first.instance);

    const again = viewer(10_000, 500, null, { "notes.txt": 120 });
    mount("pending-scope", again, true, null, (id) => id === "notes.txt");
    expect(again.targets).toEqual([{ type: "item", id: "notes.txt", align: "start", offset: 0 }]);
  });
});
