import { describe, expect, it } from "vite-plus/test";
import { pickPrefetchPaths, visibleItemIds } from "./reviewPatchPrefetch";

const lines: Record<string, number> = { big: 3_001 };
const lineCount = (path: string) => lines[path] ?? 10;

describe("pickPrefetchPaths", () => {
  const base = {
    visible: ["a", "b", "c", "d", "e"],
    hovered: null,
    skip: () => false,
    lineCount,
  };

  it("fills only the free read slots, top to bottom", () => {
    expect(pickPrefetchPaths({ ...base, inFlight: 0 })).toEqual(["a", "b", "c", "d"]);
    expect(pickPrefetchPaths({ ...base, inFlight: 3 })).toEqual(["a"]);
    expect(pickPrefetchPaths({ ...base, inFlight: 4 })).toEqual([]);
  });

  it("reads the hovered file first but never past the limits", () => {
    expect(pickPrefetchPaths({ ...base, hovered: "e", inFlight: 2 })).toEqual(["e", "a"]);
    expect(pickPrefetchPaths({ ...base, hovered: "e", inFlight: 4 })).toEqual([]);
    expect(
      pickPrefetchPaths({ ...base, visible: ["big", "a"], hovered: "big", inFlight: 0 }),
    ).toEqual(["a"]);
  });

  it("ignores a hovered file that is not on screen", () => {
    expect(pickPrefetchPaths({ ...base, hovered: "gone", inFlight: 3 })).toEqual(["a"]);
  });

  it("skips files already read or not shown", () => {
    expect(pickPrefetchPaths({ ...base, skip: (path) => path !== "c", inFlight: 0 })).toEqual([
      "c",
    ]);
  });
});

describe("visibleItemIds", () => {
  const tops: Record<string, number> = { a: 0, b: 100, c: 400, d: 900, e: 1000 };
  const viewer = (scrollTop: number) => ({
    getScrollTop: () => scrollTop,
    getHeight: () => 500,
    getScrollHeight: () => 1100,
    getRenderedItems: () => ["e", "a", "b", "c", "d"].map((id) => ({ id })),
    getTopForItem: (id: string) => tops[id],
  });

  it("returns the items that overlap the viewport, top to bottom", () => {
    expect(visibleItemIds(viewer(0))).toEqual(["a", "b", "c"]);
    expect(visibleItemIds(viewer(450))).toEqual(["c", "d"]);
    expect(visibleItemIds(viewer(600))).toEqual(["c", "d", "e"]);
  });
});
