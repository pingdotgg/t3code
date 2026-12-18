import { describe, expect, it } from "vite-plus/test";

import { contentSearchFileCount, groupContentMatches } from "./projectContentSearch.ts";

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
