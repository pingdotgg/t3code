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

  // Switching commits or sections remounts the viewer under the same hook.
  it("puts the viewer back at the line it left when another scope replaced it", () => {
    const first = viewer(10_000, 500, 18);
    const restore = mount("commit-a", first);
    first.instance.scrollTop = 644;
    restore.onScroll(644, first.instance);

    restore.update("commit-b", true, null);
    restore.attach(null);
    restore.attach(viewer(10_000));
    restore.update("commit-a", true, null);
    restore.attach(null);
    const again = viewer(10_160);
    restore.attach(again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 18, side: "additions", align: "start" },
    ]);
  });
});
