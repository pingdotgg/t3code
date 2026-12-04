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
    const line = "const helper = 1";
    const runs = splitMatchedLine(
      line,
      [
        { start: 8, end: 12 },
        { start: 6, end: 9 },
        { start: 15, end: 99 },
      ],
      [{ content: line, offset: 0 }],
    );
    expect(runs.map(({ text, matched }) => ({ text, matched }))).toEqual([
      { text: "const ", matched: false },
      { text: "helper", matched: true },
      { text: " = ", matched: false },
      { text: "1", matched: true },
    ]);
  });

  it("splits a match that spans syntax tokens, keeping each token's colour", () => {
    const runs = splitMatchedLine(
      "a.helper()",
      [{ start: 0, end: 4 }],
      [
        { content: "a", offset: 0, color: "red" },
        { content: ".", offset: 1, color: "grey" },
        { content: "helper()", offset: 2, color: "blue" },
      ],
    );
    expect(runs.map(({ text, matched, token }) => [text, matched, token.color])).toEqual([
      ["a", true, "red"],
      [".", true, "grey"],
      ["he", true, "blue"],
      ["lper()", false, "blue"],
    ]);
  });
});
