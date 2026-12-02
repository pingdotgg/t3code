import { describe, expect, it } from "vite-plus/test";

import { noteQueryWords, noteTitleMatches } from "./noteSearch";

describe("noteQueryWords", () => {
  it.each([
    ["", []],
    [" \t\n\u00a0 ", []],
    [
      "  CHECKLIST\tRelease\nReview\u00a0checklist  ",
      ["checklist", "release", "review", "checklist"],
    ],
    ["Re-Release", ["re-release"]],
  ] as const)(
    "splits %j into lowercase words without dropping punctuation or duplicates",
    (query, expected) => {
      expect(noteQueryWords(query)).toEqual(expected);
    },
  );
});

describe("noteTitleMatches", () => {
  it.each([
    ["Tighten the RELEASE Checklist", ["check", "release"], true],
    ["Tighten the RELEASE Checklist", ["check", "payments"], false],
    ["Tighten the RELEASE Checklist", ["payments", "check"], false],
    ["Tighten the RELEASE Checklist", ["check", "check"], true],
    ["", ["check"], false],
    ["", [], true],
  ] as const)("matches %j against every word in %j", (title, words, expected) => {
    expect(noteTitleMatches(title, words)).toBe(expected);
  });
});
