import { describe, expect, it } from "vite-plus/test";

import {
  debouncedPullRequestCompletionSearch,
  detectPullRequestComposerTrigger,
  insertPullRequestCompletion,
  narrowPullRequestMentions,
  narrowPullRequestReferences,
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
    ["(#12)", 4],
    ["(@julius)", 4],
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
  it.each([""])("replaces the partial token and adds a space before %j", (suffix) => {
    const text = `thanks @ju${suffix}`;
    const trigger = detectPullRequestComposerTrigger(text, "thanks @ju".length, GITLAB)!;
    expect(insertPullRequestCompletion(text, trigger, "@julius")).toEqual({
      text: `thanks @julius ${suffix}`,
      cursor: "thanks @julius ".length,
    });
  });
});

describe("debouncedPullRequestCompletionSearch", () => {
  it.each([
    ["a settled search", { sigil: "#" }, "#crash", "crash"],
    ["the other sigil's key", { sigil: "!" }, "#12", undefined],
  ] as const)("sends %s as the host search", (_, trigger, key, sent) => {
    expect(debouncedPullRequestCompletionSearch(trigger, key)).toBe(sent);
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
});

it("completes a parenthesized mention without adding a space inside the parentheses", () => {
  const text = "Thanks (@ju)!";
  const cursor = "Thanks (@ju".length;
  const trigger = detectPullRequestComposerTrigger(text, cursor, GITLAB);
  expect(trigger).toEqual({
    kind: "mention",
    sigil: "@",
    query: "ju",
    rangeStart: "Thanks (".length,
    rangeEnd: cursor,
  });
  expect(insertPullRequestCompletion(text, trigger!, "@julius")).toEqual({
    text: "Thanks (@julius)!",
    cursor: "Thanks (@julius".length,
  });
});
