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

  it("keeps an @ search open when a name with a price in brackets is pasted", () => {
    for (const [before, after] of [
      ["@docs/预算", "@docs/预算（$100）.md"],
      ["@My File", "@My File（$100）.md"],
      ["@报价", "@报价，￥100。"],
    ] as const) {
      expect(typeSequence(before.split(" ")[0]!, before, after).at(-1)).toMatchObject({
        kind: "path",
        query: after.slice(1),
        rangeStart: 0,
      });
    }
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
    ["a finished colon skill", "@src", "@src，:review。"],
    ["a finished colon skill followed by text", "@docs/a.ts", "@docs/a.ts，:review，再看"],
    ["a finished non-ASCII currency skill", "@src", "@src，$代码。"],
    ["a finished digit-prefixed currency skill", "@src", "@src，$2fa。"],
    ["its closing parenthesis", "(@My File", "(@My File)"],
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
