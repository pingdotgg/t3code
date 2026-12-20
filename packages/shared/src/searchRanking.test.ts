import { describe, expect, it } from "vite-plus/test";

import {
  insertRankedSearchResult,
  scoreQueryMatch,
  scoreSubsequenceMatch,
} from "./searchRanking.ts";

describe("scoreQueryMatch", () => {
  it("treats boundary matches as stronger than generic contains matches", () => {
    const boundaryScore = scoreQueryMatch({
      value: "gh-fix-ci",
      query: "fix",
      exactBase: 0,
      prefixBase: 10,
      boundaryBase: 20,
      includesBase: 30,
      boundaryMarkers: ["-"],
    });
    const containsScore = scoreQueryMatch({
      value: "highfixci",
      query: "fix",
      exactBase: 0,
      prefixBase: 10,
      boundaryBase: 20,
      includesBase: 30,
      boundaryMarkers: ["-"],
    });

    expect(boundaryScore).not.toBeNull();
    expect(containsScore).not.toBeNull();
    expect(boundaryScore!).toBeLessThan(containsScore!);
  });

  it("handles repeated occurrences, empty and multi-char markers, and ignorePosition", () => {
    const laterBoundary = scoreQueryMatch({
      value: "prefix-pre",
      query: "pre",
      exactBase: 0,
      boundaryBase: 20,
      includesBase: 30,
      boundaryMarkers: ["-"],
    });
    expect(laterBoundary).toBe(20 + 7 * 2 + 7);

    const laterBoundaryNoPos = scoreQueryMatch({
      value: "prefix-pre",
      query: "pre",
      exactBase: 0,
      boundaryBase: 20,
      includesBase: 30,
      boundaryMarkers: ["-"],
      ignorePosition: true,
    });
    expect(laterBoundaryNoPos).toBe(20);

    expect(
      scoreQueryMatch({
        value: "foo--bar",
        query: "bar",
        exactBase: 0,
        boundaryBase: 20,
        includesBase: 30,
        boundaryMarkers: ["--"],
      }),
    ).toBe(20 + 5 * 2 + 5);

    expect(
      scoreQueryMatch({
        value: "abc-ab",
        query: "ab",
        exactBase: 0,
        boundaryBase: 20,
        includesBase: 30,
        boundaryMarkers: ["", "-"],
      }),
    ).toBe(20 + 4);

    expect(
      scoreQueryMatch({
        value: "abc-ab",
        query: "ab",
        exactBase: 0,
        boundaryBase: 20,
        includesBase: 30,
        boundaryMarkers: [],
      }),
    ).toBe(30 + 4);
  });
});

describe("scoreSubsequenceMatch", () => {
  it("scores tighter subsequences ahead of looser ones", () => {
    const compact = scoreSubsequenceMatch("ghfixci", "gfc");
    const spread = scoreSubsequenceMatch("github-fix-ci", "gfc");

    expect(compact).not.toBeNull();
    expect(spread).not.toBeNull();
    expect(compact!).toBeLessThan(spread!);
  });

  it("handles astral pairs, lone surrogates, and ignorePosition identically", () => {
    expect(scoreSubsequenceMatch("a😀b😀c", "😀c")).toBe(1 * 2 + 3 * 3 + 3 + 4);
    expect(scoreSubsequenceMatch("a😀b😀c", "😀c", { ignorePosition: true })).toBe(3 * 3 + 3);
    expect(scoreSubsequenceMatch("a\ud83d\ude00b", "a\ude00")).toBeNull();
    expect(scoreSubsequenceMatch("a\ud83d\ude00b", "a\ud83d")).toBeNull();
    expect(scoreSubsequenceMatch("a\ud83d\ude00\ud83d", "a\ud83d")).toBe(0 + 2 * 3 + 2 + 2);
    expect(scoreSubsequenceMatch("a\ud83d\ude00\ud83d", "a\ud83d", { ignorePosition: true })).toBe(
      2 * 3 + 2,
    );
    expect(scoreSubsequenceMatch("ab", "abc")).toBeNull();
  });
});

describe("insertRankedSearchResult", () => {
  it("keeps the best-ranked candidates within the limit", () => {
    const ranked = [
      { item: "b", score: 20, tieBreaker: "b" },
      { item: "d", score: 40, tieBreaker: "d" },
    ];

    insertRankedSearchResult(ranked, { item: "a", score: 10, tieBreaker: "a" }, 2);
    insertRankedSearchResult(ranked, { item: "c", score: 30, tieBreaker: "c" }, 2);

    expect(ranked.map((entry) => entry.item)).toEqual(["a", "b"]);
    insertRankedSearchResult(ranked, { item: "b-better", score: 20, tieBreaker: "a" }, 2);

    expect(ranked.map((entry) => entry.item)).toEqual(["a", "b-better"]);
  });
});
