import type { ComposerTrigger } from "@t3tools/shared/composerTrigger";
import { describe, expect, it } from "vite-plus/test";

import {
  type ComposerTriggerSnapshot,
  continueComposerTrigger,
  resolveActiveComposerTrigger,
  settleComposerSearch,
} from "./triggerContinuation.ts";

function typeSequence(...texts: ReadonlyArray<string>) {
  let previous: ComposerTriggerSnapshot | null = null;
  const triggers: Array<ComposerTrigger | null> = [];
  for (const text of texts) {
    const trigger = continueComposerTrigger({ previous, text, cursor: text.length });
    triggers.push(trigger);
    previous = { text, cursor: text.length, trigger };
  }
  return triggers;
}

describe("continueComposerTrigger", () => {
  it("keeps an @ search on its @ while words are typed and deleted", () => {
    const queries = ["Foreign", "Foreign ", "Foreign Sub", "Foreign ", "Foreign"];
    expect(typeSequence(...queries.map((query) => `See @${query}`))).toMatchObject(
      queries.map((query) => ({
        kind: "path",
        query,
        rangeStart: 4,
        rangeEnd: 5 + query.length,
      })),
    );
  });

  it("keeps a prompt-leading @ search open across unmatched closing parentheses", () => {
    expect(typeSequence("@docs/1)", "@docs/1) Intro.md")).toMatchObject([
      { kind: "path", query: "docs/1)", rangeStart: 0, rangeEnd: 8 },
      { kind: "path", query: "docs/1) Intro.md", rangeStart: 0, rangeEnd: 17 },
    ]);
    expect(typeSequence("@My", "@My File", "@My File) x")).toMatchObject([
      { kind: "path", query: "My", rangeStart: 0, rangeEnd: 3 },
      { kind: "path", query: "My File", rangeStart: 0, rangeEnd: 8 },
      { kind: "path", query: "My File) x", rangeStart: 0, rangeEnd: 11 },
    ]);
  });

  it("does not reopen an old @ after the caret moves away", () => {
    const text = "Check @Foreign and more";
    const trigger = continueComposerTrigger({ previous: null, text, cursor: 14 });
    expect(trigger).toMatchObject({ query: "Foreign", rangeStart: 6 });
    const previous = { text, cursor: 14, trigger };
    expect(continueComposerTrigger({ previous, text, cursor: text.length })).toBeNull();
    expect(
      continueComposerTrigger({
        previous: { text, cursor: text.length, trigger: null },
        text: `${text}!`,
        cursor: text.length + 1,
      }),
    ).toBeNull();
  });

  it.each([
    ["a newline", "@Foreign", "@Foreign\n"],
    ["an email address", "@alice and bob", "@alice and bob@example.com"],
    ["a line reference", "@My File", "@My File.ts:12"],
    ["a pasted pull request", "/tmp/log，@src", "/tmp/log，@src，#123。"],
    ["a pasted skill after a space", "@My File", "@My File，$review。"],
    ["its closing parenthesis", "(@My File", "(@My File)"],
    ["a pasted pull request after closing )", "(@src/a.ts", "(@src/a.ts)，参见(#123。"],
    ["an adjacent pasted pull request after closing )", "(@src/a.ts", "(@src/a.ts)(#123。"],
    ["prose with another ( after closing )", "(@src/a.ts", "(@src/a.ts)foo(bar"],
    ["nested parens closed before another (", "(@app/(home)/a.ts", "(@app/(home)/a.ts)foo(bar"],
    ["a pasted pull request after closing ）", "（@src/a.ts", "（@src/a.ts），参见(#123。"],
    ["a space right after the @", "@", "@ "],
    ["a space after a command", "/model", "/model "],
    ["a space after a skill", "$review", "$review "],
  ])("ends the search at %s", (_, before, after) => {
    const [open, ended] = typeSequence(before.split(" ")[0]!, before, after).slice(-2);
    expect(open).not.toBeNull();
    expect(ended).toBeNull();
  });
});

it("resolves a continued search only while the caret stays at its end", () => {
  const text = "@Foreign Subsidiaries";
  const active = typeSequence("@Foreign", text)[1]!;
  expect(resolveActiveComposerTrigger(active, text, text.length)).toEqual(active);
  expect(resolveActiveComposerTrigger(active, text, 10)).toBeNull();
});

describe("settleComposerSearch", () => {
  const folder = { label: "Foreign Subsidiaries", path: "docs/Foreign Subsidiaries" };
  const fuzzy = { label: "foreignKeys.ts", path: "src/foreignKeys.ts" };
  const settle = (typed: string, results: Array<typeof folder>, isPending = false) =>
    settleComposerSearch({
      trigger: typeSequence("@Foreign", typed).at(-1)!,
      results,
      isPending,
    });

  it("searches the whole query once a result goes on with the typed words", () => {
    const { trigger, items } = settle("@foreign sub", [fuzzy, folder]);
    expect(trigger).toEqual({ kind: "path", query: "foreign sub", rangeStart: 0, rangeEnd: 12 });
    expect(items).toEqual([folder]);
  });

  it("searches one more word of prose, then ends however many results the fuzzy search has", () => {
    const { trigger: retried } = settle("@Foreign can", [fuzzy]);
    expect(retried).toMatchObject({ query: "Foreign can", searchQuery: "Foreign can" });
    const typedOn = continueComposerTrigger({
      previous: { text: "@Foreign can", cursor: 12, trigger: retried },
      text: "@Foreign can you",
      cursor: 16,
    });
    expect(typedOn).toMatchObject({ query: "Foreign can you", searchQuery: "Foreign can" });
    expect(settleComposerSearch({ trigger: typedOn, results: [fuzzy], isPending: false })).toEqual({
      trigger: null,
      items: [],
    });
  });

  it("keeps the search that is running until it answers, offering nothing that does not fit", () => {
    const { trigger, items } = settle("@Foreign can", [fuzzy], true);
    expect(trigger).toMatchObject({ query: "Foreign can", searchQuery: "Foreign" });
    expect(items).toEqual([]);
  });

  it.each([
    ["@don\u2019t me", "Don't merge yet"],
    ["@ada's mac", "Ada\u2019s MacBook Pro"],
  ])("keeps %s on a name with the other kind of apostrophe", (typed, label) => {
    const trigger = typeSequence(typed.split(" ")[0]!, typed).at(-1)!;
    const results = [{ label }];
    expect(settleComposerSearch({ trigger, results, isPending: false }).items).toEqual(results);
  });
});
