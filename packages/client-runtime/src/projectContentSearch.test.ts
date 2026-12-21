import { describe, expect, it } from "vite-plus/test";

import {
  contentSearchFileCount,
  contentSearchListLayout,
  groupContentMatches,
} from "./projectContentSearch.ts";

describe("contentSearchListLayout", () => {
  it("places interleaved results by file and windows them by scroll position", () => {
    const groups = groupContentMatches(
      ["a", "b", "a", "b", "a", "c"].map((path, line) => ({ path, line })),
    );
    const layout = contentSearchListLayout(groups, { row: 7, header: 8, gap: 2, padding: 2 });
    expect(layout.positionOfResult).toEqual([0, 3, 1, 4, 2, 5]);
    expect([0, 2, 3, 5].map(layout.rowTop)).toEqual([10, 24, 41, 65]);
    expect(layout.height).toEqual(2 + 3 * 10 + 6 * 7 + 2);
    expect(layout.rangeBetween(0, 20)).toEqual({ start: 0, end: 2 });
    expect(layout.rangeBetween(30, 45)).toEqual({ start: 2, end: 4 });
    const viewport = { scrollTop: 0, height: 30, insetTop: 8, insetBottom: 0 };
    expect(layout.scrollTopFor(4, viewport)).toBe(48 + 7 - 30);
    expect(layout.scrollTopFor(5, viewport)).toBe(65 + 7 - 30);
    expect(layout.scrollTopFor(5, { ...viewport, height: 50, insetBottom: 10 })).toBe(
      layout.height - 50,
    );
    expect(layout.scrollTopFor(0, { ...viewport, scrollTop: 40 })).toBe(2);
  });
});

describe("groupContentMatches", () => {
  it("groups matches by file in first-match order and keeps flat indexes", () => {
    const groups = groupContentMatches([
      { path: "src/a.ts", line: 1 },
      { path: "README.md", line: 4 },
      { path: "src/a.ts", line: 9 },
    ]);
    expect(
      groups.map((group) => [
        group.name,
        group.directory,
        group.matches.map((entry) => entry.resultIndex),
      ]),
    ).toEqual([
      ["a.ts", "src", [0, 2]],
      ["README.md", "", [1]],
    ]);
    expect(contentSearchFileCount([{ path: "a" }, { path: "b" }, { path: "a" }])).toBe(2);
  });
});
