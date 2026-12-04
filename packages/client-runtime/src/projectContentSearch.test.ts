import { describe, expect, it } from "vite-plus/test";

import {
  contentSearchFileCount,
  groupContentMatches,
  splitMatchedLine,
} from "./projectContentSearch.ts";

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

describe("splitMatchedLine", () => {
  it("merges overlapping ranges and clamps them to the line", () => {
    expect(
      splitMatchedLine("const helper = 1", [
        { start: 8, end: 12 },
        { start: 6, end: 9 },
        { start: 15, end: 99 },
      ]),
    ).toEqual([
      { text: "const ", matched: false },
      { text: "helper", matched: true },
      { text: " = ", matched: false },
      { text: "1", matched: true },
    ]);
  });
});
