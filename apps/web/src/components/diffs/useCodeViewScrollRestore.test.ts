import type { CodeViewScrollTarget } from "@pierre/diffs";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

const rect = (top: number, bottom = top + 20) => ({ top, bottom, left: 0, width: 600 }) as DOMRect;
const emptyRect = () => ({ top: 0, bottom: 0, left: 0, width: 0 }) as DOMRect;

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
    scrollTop: 644,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getScrollTop: () => instance.scrollTop,
    getRenderedItems: () => [
      {
        id: "notes.txt",
        element: {
          getBoundingClientRect: () => rect(-500, 2000),
          shadowRoot: {
            elementsFromPoint: (x: number) => [{ closest: () => hits[x] ?? null }],
          },
        } as unknown as HTMLElement,
      },
    ],
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
    getContainerElement: () => ({ getBoundingClientRect: () => rect(0) }) as unknown as HTMLElement,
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
    first.instance.scrollTop = 644;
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

  afterEach(() => {
    vi.useRealTimers();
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

  it("keeps the debounced top line when a portal sheet detaches its DOM before attach(null)", () => {
    vi.useFakeTimers();
    let connected = true;
    const row = splitRow(900, "change-addition", "additions");
    const instance = {
      scrollHeight: 10_000,
      height: 500,
      scrollTop: 4200,
      getHeight: () => instance.height,
      getScrollHeight: () => instance.scrollHeight,
      getScrollTop: () => instance.scrollTop,
      getRenderedItems: () => [
        {
          id: "file-5.sql",
          element: {
            getBoundingClientRect: () => (connected ? rect(-500, 2000) : emptyRect()),
            shadowRoot: {
              elementsFromPoint: () => (connected ? [{ closest: () => row }] : []),
            },
          } as unknown as HTMLElement,
        },
      ],
      getTopForItem: (id: string) => (id === "file-5.sql" ? 120 : undefined),
      getContainerElement: () =>
        ({
          isConnected: connected,
          getBoundingClientRect: () => (connected ? rect(0, 500) : emptyRect()),
        }) as unknown as HTMLElement,
    };
    const handle = {
      instance,
      getInstance: () => instance,
      scrollTo: () => {},
    };

    const left = mount("sheet-scope", handle);
    left.onScroll(4200, instance);
    vi.advanceTimersByTime(250);
    // Portal removes the sheet DOM before React runs the ref cleanup.
    connected = false;
    left.attach(null);

    const again = viewer(10_500);
    again.instance.getTopForItem = (id: string) => (id === "file-5.sql" ? 120 : undefined);
    mount("sheet-scope", again);
    expect(again.targets).toEqual([
      { type: "line", id: "file-5.sql", lineNumber: 900, side: "additions", align: "start" },
    ]);
  });

  it("cancels a pending debounced capture when scrolled back to top or discarded", () => {
    vi.useFakeTimers();
    const first = viewer(10_000, 500, 18);
    const left = mount("cancel-debounce-top", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    first.instance.scrollTop = 0;
    left.onScroll(0, first.instance);
    vi.advanceTimersByTime(250);

    const againTop = viewer(10_000);
    mount("cancel-debounce-top", againTop);
    expect(againTop.targets).toEqual([]);

    const second = viewer(10_000, 500, 18);
    const discarded = mount("cancel-debounce-discard", second);
    second.instance.scrollTop = 644;
    discarded.onScroll(644, second.instance);
    discarded.discard();
    vi.advanceTimersByTime(250);

    const againDiscarded = viewer(10_000);
    mount("cancel-debounce-discard", againDiscarded);
    expect(againDiscarded.targets).toEqual([]);
  });

  it("anchors to the first line under a file header when the probe point hits the header", () => {
    const header = { getBoundingClientRect: () => rect(20, 52) };
    const firstRow = {
      ...splitRow(1, "change-addition", "additions"),
      getBoundingClientRect: () => rect(52, 72),
    };
    const instance = {
      scrollHeight: 10_000,
      height: 500,
      scrollTop: 1500,
      getHeight: () => instance.height,
      getScrollHeight: () => instance.scrollHeight,
      getScrollTop: () => instance.scrollTop,
      getRenderedItems: () => [
        {
          id: "file-2.sql",
          element: {
            getBoundingClientRect: () => rect(20, 2000),
            shadowRoot: {
              elementsFromPoint: (_x: number, y: number) => [
                {
                  closest: (selector: string) => {
                    if (y >= 20 && y <= 52 && selector === "[data-diffs-header]") return header;
                    if (y > 52 && y <= 72 && selector === "[data-line]") return firstRow;
                    return null;
                  },
                },
              ],
            },
          } as unknown as HTMLElement,
        },
      ],
      getTopForItem: (id: string) => (id === "file-2.sql" ? 120 : undefined),
      getContainerElement: () =>
        ({ getBoundingClientRect: () => rect(0, 500) }) as unknown as HTMLElement,
    };
    const left = mount("header-hit-line", {
      getInstance: () => instance,
      scrollTo: () => {},
    });
    left.onScroll(1500, instance);
    left.attach(null);

    const again = viewer(10_500);
    again.instance.getTopForItem = (id: string) => (id === "file-2.sql" ? 120 : undefined);
    mount("header-hit-line", again);
    expect(again.targets).toEqual([
      { type: "line", id: "file-2.sql", lineNumber: 1, side: "additions", align: "start" },
    ]);
  });

  it("anchors past a hunk separator directly beneath a file header and falls back to querySelector", () => {
    const header = { getBoundingClientRect: () => rect(20, 52) };
    const separator = { getBoundingClientRect: () => rect(52, 76) };
    const hunkRow = {
      ...splitRow(42, "context", "additions"),
      getBoundingClientRect: () => rect(76, 96),
    };
    const makeHeaderViewer = (
      id: string,
      shadowRoot: {
        elementsFromPoint: (x: number, y: number) => Array<{ closest: (s: string) => unknown }>;
        querySelector?: (s: string) => unknown;
      },
    ) => {
      const instance = {
        scrollHeight: 10_000,
        height: 500,
        scrollTop: 1500,
        getHeight: () => instance.height,
        getScrollHeight: () => instance.scrollHeight,
        getScrollTop: () => instance.scrollTop,
        getRenderedItems: () => [
          {
            id,
            element: {
              getBoundingClientRect: () => rect(20, 2000),
              shadowRoot,
            } as unknown as HTMLElement,
          },
        ],
        getTopForItem: (itemId: string) => (itemId === id ? 120 : undefined),
        getContainerElement: () =>
          ({ getBoundingClientRect: () => rect(0, 500) }) as unknown as HTMLElement,
      };
      return { instance, getInstance: () => instance, scrollTo: () => {} };
    };

    const withSeparator = makeHeaderViewer("hunk.ts", {
      elementsFromPoint: (_x: number, y: number) => [
        {
          closest: (selector: string) => {
            if (y >= 20 && y <= 52 && selector === "[data-diffs-header]") return header;
            if (y > 52 && y <= 76 && selector === "[data-separator]") return separator;
            if (y > 76 && y <= 96 && selector === "[data-line]") return hunkRow;
            return null;
          },
        },
      ],
    });
    const sepRestore = mount("header-hit-separator", withSeparator);
    sepRestore.onScroll(1500, withSeparator.instance);
    sepRestore.attach(null);

    const againSep = viewer(10_500);
    againSep.instance.getTopForItem = (id: string) => (id === "hunk.ts" ? 120 : undefined);
    mount("header-hit-separator", againSep);
    expect(againSep.targets).toEqual([
      { type: "line", id: "hunk.ts", lineNumber: 42, side: "additions", align: "start" },
    ]);

    const fallbackRow = {
      ...splitRow(7, "change-deletion", "deletions"),
      getBoundingClientRect: () => rect(80, 100),
    };
    const withQueryFallback = makeHeaderViewer("fallback.ts", {
      elementsFromPoint: (_x: number, y: number) => [
        {
          closest: (selector: string) =>
            y >= 20 && y <= 52 && selector === "[data-diffs-header]" ? header : null,
        },
      ],
      querySelector: (selector: string) => (selector === "[data-line]" ? fallbackRow : null),
    });
    const fallbackRestore = mount("header-hit-fallback", withQueryFallback);
    fallbackRestore.onScroll(1500, withQueryFallback.instance);
    fallbackRestore.attach(null);

    const againFallback = viewer(10_500);
    againFallback.instance.getTopForItem = (id: string) => (id === "fallback.ts" ? 120 : undefined);
    mount("header-hit-fallback", againFallback);
    expect(againFallback.targets).toEqual([
      { type: "line", id: "fallback.ts", lineNumber: 7, side: "deletions", align: "start" },
    ]);
  });
});
