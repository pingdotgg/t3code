import { describe, expect, it } from "vite-plus/test";

import {
  debouncedPullRequestCompletionSearch,
  detectPullRequestComposerTrigger,
  insertPullRequestCompletion,
  narrowPullRequestMentions,
  narrowPullRequestReferences,
  pullRequestCompletionKey,
} from "./pullRequestComposerTrigger.ts";

const GITLAB = { mentions: true, referenceSigils: ["#", "!"] } as const;

describe("detectPullRequestComposerTrigger", () => {
  it.each([
    ["@", 0, "@", ""],
    ["cc @ju", 3, "@", "ju"],
    ["line one\n@first.last", 9, "@", "first.last"],
    ["see #12", 4, "#", "12"],
    ["after !5", 6, "!", "5"],
    ["#crash", 0, "#", "crash"],
    ["Thanks (@ju)", 8, "@", "ju"],
    ["(cc @ju)", 4, "@", "ju"],
    ["请看，@ju", 3, "@", "ju"],
    ["请看（#12）", 3, "#", "12"],
  ])("finds the trigger in %j", (text, rangeStart, sigil, query) => {
    const cursor = rangeStart + 1 + query.length;
    expect(detectPullRequestComposerTrigger(text, cursor, GITLAB)).toEqual({
      kind: sigil === "@" ? "mention" : "reference",
      sigil,
      query,
      rangeStart,
      rangeEnd: cursor,
    });
  });

  it.each([
    ["mail me at jane@example.com", "mail me at jane@example.com".length],
    ["@jane done", "@jane done".length],
    ["## Heading", 2],
    ["(jane@example.com)", 17],
    ["(see #12)", 8],
  ])("ignores %j", (text, cursor) => {
    expect(detectPullRequestComposerTrigger(text, cursor, GITLAB)).toBeNull();
  });

  it.each([
    ["@ju", {}],
    ["!important", { mentions: true, referenceSigils: ["#"] }],
  ] as const)("ignores %j on a host that cannot complete it", (text, support) => {
    expect(detectPullRequestComposerTrigger(text, text.length, support)).toBeNull();
  });
});

describe("insertPullRequestCompletion", () => {
  it.each([
    ["", "thanks @julius ", "thanks @julius ".length, false],
    // Past a skipped space the caret is off the token, so returning to it reopens the list.
    [" )", "thanks @julius )", "thanks @julius ".length, false],
    [")", "thanks @julius)", "thanks @julius".length, true],
    ["）", "thanks @julius）", "thanks @julius".length, true],
  ])("replaces the partial token before %j", (suffix, inserted, cursor, stillTriggers) => {
    const text = `thanks @ju${suffix}`;
    const trigger = detectPullRequestComposerTrigger(text, "thanks @ju".length, GITLAB)!;
    expect(insertPullRequestCompletion(text, trigger, "@julius")).toEqual({
      text: inserted,
      cursor,
      stillTriggers,
    });
  });
});

describe("debouncedPullRequestCompletionSearch", () => {
  it.each([
    ["a settled search", { sigil: "#" }, "#crash", "crash"],
    ["the other sigil's key", { sigil: "!" }, "#12", undefined],
    ["a zero-padded # reference", { sigil: "#" }, "#0042", "42"],
    ["a zero-padded ! reference", { sigil: "!" }, "!0042", "42"],
    ["an all-zero # reference", { sigil: "#" }, "#000", "0"],
    ["a zero-padded @ mention", { sigil: "@" }, "@007", "007"],
  ] as const)("sends %s as the host search", (_, trigger, key, sent) => {
    expect(debouncedPullRequestCompletionSearch(trigger, key)).toBe(sent);
  });

  it("keeps the debounced completion key uncanonicalized", () => {
    expect(pullRequestCompletionKey({ sigil: "#", query: "0042" })).toBe("#0042");
    expect(pullRequestCompletionKey({ sigil: "!", query: "0042" })).toBe("!0042");
    expect(pullRequestCompletionKey({ sigil: "@", query: "007" })).toBe("@007");
  });
});

describe("narrowPullRequestMentions", () => {
  it("matches login or name, case-insensitively, up to the limit", () => {
    const users = [
      { login: "TonybynMp4", name: null },
      { login: "16g", name: "Tom" },
      { login: "theo", name: "Theo" },
    ];
    expect(narrowPullRequestMentions(users, "to", 5).map((u) => u.login)).toEqual([
      "TonybynMp4",
      "16g",
    ]);
    expect(narrowPullRequestMentions(users, "", 2)).toHaveLength(2);
  });
});

describe("narrowPullRequestReferences", () => {
  it("keeps the sigil's kind and matches a number prefix or the title", () => {
    const candidates = [
      { reference: "#12", number: 12, title: "Crash on start" },
      { reference: "!12", number: 12, title: "Fix the crash" },
      { reference: "#3", number: 3, title: "Issue 12 follow-up" },
      { reference: "#120", number: 120, title: "Docs" },
    ];
    const narrowed = (sigil: "#" | "!", query: string) =>
      narrowPullRequestReferences(candidates, { sigil, query }, 5).map((c) => c.reference);
    expect(narrowed("#", "12")).toEqual(["#12", "#3", "#120"]);
    expect(narrowed("!", "CRASH")).toEqual(["!12"]);
    expect(narrowed("#", "")).toEqual(["#12", "#3", "#120"]);
  });

  it("matches zero-padded numeric queries by number while keeping raw title matching", () => {
    const candidates = [
      { reference: "#42", number: 42, title: "Fix crash" },
      { reference: "!42", number: 42, title: "Merge fix" },
      { reference: "#420", number: 420, title: "Unrelated" },
      { reference: "#9", number: 9, title: "Ref 0042" },
      { reference: "#10", number: 10, title: "Ref 42" },
    ];
    const narrowed = (sigil: "#" | "!", query: string) =>
      narrowPullRequestReferences(candidates, { sigil, query }, 5).map((c) => c.reference);
    expect(narrowed("#", "0042")).toEqual(["#42", "#420", "#9"]);
    expect(narrowed("!", "0042")).toEqual(["!42"]);
    expect(narrowed("#", "0")).toEqual(["#9"]);
    expect(narrowed("#", "000")).toEqual([]);
  });
});
