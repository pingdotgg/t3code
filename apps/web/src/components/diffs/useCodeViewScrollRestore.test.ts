import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

const measured = { getVirtualizedHeight: () => 2000, getNumericScrollAnchor: () => undefined };

const rect = (top: number, bottom = top + 20) => ({ top, bottom, left: 0, width: 600 }) as DOMRect;

// A file whose first readable row under the sticky header is `topLineNumber`.
function renderedFile(topLineNumber: number) {
  const row = {
    getAttribute: (name: string) =>
      name === "data-line" ? String(topLineNumber) : "change-addition",
    closest: () => null,
    getBoundingClientRect: () => rect(33),
    nextElementSibling: null,
  };
  return {
    id: "notes.txt",
    instance: measured,
    element: {
      getBoundingClientRect: () => rect(-500, 2000),
      // The menu that switches the diff still covers it when the viewer detaches.
      shadowRoot: { elementsFromPoint: () => [{ closest: () => null }, { closest: () => row }] },
    } as unknown as HTMLElement,
  };
}

function splitRow(lineNumber: number, lineType: string, pane: "deletions" | "additions") {
  return {
    getAttribute: (name: string) => (name === "data-line" ? String(lineNumber) : lineType),
    closest: (selector: string) =>
      selector === (pane === "deletions" ? "[data-deletions]" : "[data-additions]") ? {} : null,
    getBoundingClientRect: () => rect(33),
    nextElementSibling: null,
  };
}

function splitViewer(hits: Partial<Record<number, ReturnType<typeof splitRow>>>) {
  const instance = {
    scrollHeight: 10_000,
    height: 500,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getRenderedItems: () => [
      {
        id: "notes.txt",
        instance: measured,
        element: {
          getBoundingClientRect: () => rect(-500, 2000),
          shadowRoot: {
            elementsFromPoint: (x: number) => [{ closest: () => hits[x] ?? null }],
          },
        } as unknown as HTMLElement,
      },
    ],
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
    getContainerElement: () =>
      ({ isConnected: true, getBoundingClientRect: () => rect(0) }) as unknown as HTMLElement,
  };
  const targets: CodeViewScrollTarget[] = [];
  return {
    instance,
    targets,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => {
      targets.push(target);
    },
  };
}

function viewer(scrollHeight: number, height = 500, topLineNumber: number | null = null) {
  const instance = {
    scrollHeight,
    height,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getRenderedItems: () =>
      topLineNumber === null
        ? [{ id: "notes.txt", instance: measured }]
        : [renderedFile(topLineNumber)],
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
    getContainerElement: () =>
      topLineNumber === null
        ? undefined
        : ({
            isConnected: true,
            getBoundingClientRect: () => rect(0),
          } as unknown as HTMLElement),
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
    const first = viewer(10_000, 500, 18);
    const left = mount("line-scope", first);
    left.onScroll(644, first.instance);
    left.attach(null);

    const again = viewer(10_160);
    mount("line-scope", again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 18, side: "additions", align: "start" },
    ]);
  });

  it("anchors split diff scroll restore to the additions pane when the midpoint hits the gutter", () => {
    const first = splitViewer({ 450: splitRow(24, "change-addition", "additions") });
    const left = mount("split-add", first);
    left.onScroll(644, first.instance);
    left.attach(null);

    const again = viewer(10_160);
    mount("split-add", again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 24, side: "additions", align: "start" },
    ]);
  });

  it("falls back to the deletions pane and keeps its side for a context row", () => {
    const first = splitViewer({ 150: splitRow(9, "context", "deletions") });
    const left = mount("split-ctx-del", first);
    left.onScroll(644, first.instance);
    left.attach(null);

    const again = viewer(10_160);
    mount("split-ctx-del", again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 9, side: "deletions", align: "start" },
    ]);
  });

  // Unloaded files are one header high, and Pierre keeps a clamped scroll when they load.
  it("waits for the files below before it puts a file header back below the top", () => {
    const first = viewer(10_000);
    const left = mount("header-scope", first);
    left.onScroll(100, first.instance);
    left.attach(null);

    const again = viewer(560);
    let requests = 0;
    const restore = mount("header-scope", again, false, () => requests++);
    expect(again.targets).toEqual([]);
    expect(requests).toBe(1);
    again.instance.scrollHeight = 10_000;
    restore.flush();
    expect(again.targets).toEqual([{ type: "item", id: "notes.txt", align: "start", offset: 20 }]);
  });
});
