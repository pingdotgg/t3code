import { describe, expect, it } from "vite-plus/test";

import { detectComposerTrigger, type ComposerTrigger } from "~/composer-logic";
import { continueNoteMentionTrigger, isMultiWordNoteQuery } from "./noteMentionTrigger";

describe("continueNoteMentionTrigger", () => {
  it.each([
    ["@release ", 0, 9, "release "],
    ["@release checklist", 0, 18, "release checklist"],
    ["See\t@release checklist later", 4, 22, "release checklist"],
    ["See\u00a0@ release checklist", 4, 23, " release checklist"],
    ["See\n@release checklist", 4, 22, "release checklist"],
  ] as const)(
    "keeps the original @ and exactly the text before the cursor in %j",
    (text, anchor, cursor, query) => {
      expect(continueNoteMentionTrigger({ text, cursor, detected: null, anchor })).toEqual({
        kind: "path",
        query,
        rangeStart: anchor,
        rangeEnd: cursor,
      });
    },
  );

  it.each([
    ["no remembered @", "@release checklist", null, 18],
    ["a deleted @", " release checklist", 0, 18],
    ["an @ inside a word", "see@release checklist", 3, 21],
    ["a line feed after @", "@release\nchecklist", 0, 18],
    ["a carriage return after @", "@release\rchecklist", 0, 18],
    ["a cursor before the @", "See @release checklist", 4, 3],
    ["a cursor at the @", "See @release checklist", 4, 4],
    ["a cursor immediately after the @", "See @release checklist", 4, 5],
    ["only whitespace after the @", "@ \t\u00a0", 0, 4],
    ["an empty prompt", "", 0, 0],
    ["a negative anchor", "@release checklist", -1, 18],
    ["an anchor past the prompt", "@release checklist", 18, 18],
    ["a negative cursor", "@release checklist", 0, -1],
  ] as const)("returns null for %s", (_case, text, anchor, cursor) => {
    expect(continueNoteMentionTrigger({ text, cursor, detected: null, anchor })).toBeNull();
  });

  it.each([
    ["@release @src/main.ts", { kind: "path", query: "src/main.ts", rangeStart: 9, rangeEnd: 21 }],
    ["@release /model", { kind: "slash-command", query: "model", rangeStart: 9, rangeEnd: 15 }],
    ["@release $review", { kind: "skill", query: "review", rangeStart: 9, rangeEnd: 16 }],
    ["@release #123", { kind: "pull-request", query: "123", rangeStart: 9, rangeEnd: 13 }],
    ["@", { kind: "path", query: "", rangeStart: 0, rangeEnd: 1 }],
  ] as const)("prefers the detected trigger in %j", (text, expected) => {
    const detected = detectComposerTrigger(text, text.length);
    expect(continueNoteMentionTrigger({ text, cursor: text.length, detected, anchor: 0 })).toEqual(
      expected,
    );
  });
});

describe("isMultiWordNoteQuery", () => {
  it.each([
    ["path", "", false],
    ["path", " \t ", false],
    ["path", " checklist ", false],
    ["path", "release checklist", true],
    ["path", "release\tchecklist", true],
    ["path", "release\u00a0checklist", true],
    ["slash-command", "release checklist", false],
    ["skill", "release checklist", false],
    ["pull-request", "release checklist", false],
  ] as const)("classifies a %s trigger with query %j", (kind, query, expected) => {
    const trigger: ComposerTrigger = { kind, query, rangeStart: 0, rangeEnd: query.length + 1 };
    expect(isMultiWordNoteQuery(trigger)).toBe(expected);
  });

  it("returns false without a trigger", () => {
    expect(isMultiWordNoteQuery(null)).toBe(false);
  });
});
