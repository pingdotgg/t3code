import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
import {
  completeSelectionQuery,
  fuzzyMatchIndices,
  matchSelectionQuotes,
  parseSelectionQuoteEntries,
  recordSelectionQuote,
  removeSelectionQuote,
  selectionQuoteCitationKey,
  selectionQuoteLabel,
  setSelectionQuoteBookmark,
  setSelectionQuoteComment,
  toggleSelectionQuoteFavorite,
} from "./selectionQuotes";

function citation(text: string, overrides: Partial<AssistantCitation> = {}): AssistantCitation {
  return {
    version: 1,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make(`message-${text}`),
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
    ...overrides,
  };
}

describe("selection quote history", () => {
  it("keeps the last 50 used quotes, newest first, without duplicates", () => {
    let entries: ReturnType<typeof recordSelectionQuote> = [];
    for (let index = 0; index < 52; index += 1) {
      entries = recordSelectionQuote(entries, citation(`quote ${index}`), index);
    }
    expect(entries).toHaveLength(50);
    expect(entries[0]?.citation.text).toBe("quote 51");
    expect(entries.at(-1)?.citation.text).toBe("quote 2");

    entries = recordSelectionQuote(entries, citation("quote 5"), 100);
    expect(entries).toHaveLength(50);
    expect(entries[0]?.citation.text).toBe("quote 5");
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(50);
  });

  it("pins favorites above the recents and toggles them off again", () => {
    let entries = recordSelectionQuote([], citation("old favorite"), 1);
    entries = toggleSelectionQuoteFavorite(entries, citation("old favorite"), 2);
    entries = recordSelectionQuote(entries, citation("newer quote"), 3);
    entries = recordSelectionQuote(entries, citation("newest quote"), 4);

    expect(entries.map((entry) => entry.citation.text)).toEqual([
      "old favorite",
      "newest quote",
      "newer quote",
    ]);

    entries = toggleSelectionQuoteFavorite(entries, citation("old favorite"), 5);
    expect(entries.find((entry) => entry.citation.text === "old favorite")?.favorite).toBe(false);
    expect(entries[0]?.citation.text).toBe("newest quote");
  });

  it("keeps favorites when the recent list rolls past them", () => {
    let entries = toggleSelectionQuoteFavorite([], citation("pinned"), 0);
    for (let index = 0; index < 60; index += 1) {
      entries = recordSelectionQuote(entries, citation(`quote ${index}`), index + 1);
    }
    expect(entries).toHaveLength(51);
    expect(entries[0]?.citation.text).toBe("pinned");
    expect(entries[0]?.favorite).toBe(true);
  });

  it("keeps a bookmark through a text change and each text as its own entry", () => {
    let entries = setSelectionQuoteBookmark([], citation("quoted"), "★", 1);
    entries = setSelectionQuoteComment(entries, citation("quoted"), "look here", 2);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.bookmark).toBe("★");
    expect(selectionQuoteLabel(entries[0]!)).toBe("look here");

    entries = setSelectionQuoteBookmark(entries, entries[0]!.citation, undefined, 3);
    expect(entries[0]?.bookmark).toBeUndefined();
    expect(entries[0]?.citation.comment).toBe("look here");

    entries = recordSelectionQuote(entries, { ...citation("quoted"), comment: "other text" }, 4);
    expect(entries.map(selectionQuoteLabel)).toEqual(["other text", "look here"]);
  });

  it("distinguishes quotes by source kind and drops removed entries", () => {
    const user = citation("same words", { sourceKind: "user" });
    const assistant = citation("same words");
    expect(selectionQuoteCitationKey(user)).not.toBe(selectionQuoteCitationKey(assistant));

    const entries = recordSelectionQuote(recordSelectionQuote([], assistant, 1), user, 2);
    expect(entries).toHaveLength(2);
    expect(removeSelectionQuote(entries, entries[0]!.id)).toHaveLength(1);
  });

  it("parses stored entries defensively and keeps the legacy catalog readable", () => {
    expect(parseSelectionQuoteEntries(null)).toEqual([]);
    expect(parseSelectionQuoteEntries("not json")).toEqual([]);
    expect(parseSelectionQuoteEntries(JSON.stringify([{ id: 1 }]))).toEqual([]);
    const stored = recordSelectionQuote([], citation("kept", { sourceKind: "error" }), 7);
    expect(parseSelectionQuoteEntries(JSON.stringify(stored))).toEqual(stored);
    // v1 rows carried a typed shortcut, which the store now ignores.
    const legacy = JSON.stringify([{ ...stored[0], shortcut: "qq" }]);
    expect(parseSelectionQuoteEntries(legacy)[0]?.bookmark).toBeUndefined();
  });
});

describe("selection quote matching", () => {
  function history(): ReturnType<typeof recordSelectionQuote> {
    return [
      "banana bread recipe",
      "band practice",
      "install bandwidth monitor",
      "unrelated text",
      "banquet hall",
    ].reduce<ReturnType<typeof recordSelectionQuote>>(
      (entries, text, index) => recordSelectionQuote(entries, citation(text), index),
      [],
    );
  }

  it("puts front matches before fuzzy matches", () => {
    const matches = matchSelectionQuotes(history(), "ban");
    expect(matches.length).toBeGreaterThan(0);
    const front = matches.filter((match) => match.front);
    const fuzzy = matches.filter((match) => !match.front);
    expect(front.map((match) => match.entry.citation.text).sort()).toEqual(
      ["banana bread recipe", "band practice", "banquet hall"].sort(),
    );
    expect(front.length + fuzzy.length).toBe(matches.length);
    expect(matches.slice(0, front.length).every((match) => match.front)).toBe(true);
    expect(fuzzy.map((match) => match.entry.citation.text)).toContain("install bandwidth monitor");
  });

  it("matches comments as the row label", () => {
    const entries = setSelectionQuoteComment([], citation("original"), "my note", 1);
    expect(matchSelectionQuotes(entries, "my no")[0]?.front).toBe(true);
  });

  it("rejects fuzzy matches that skip too far", () => {
    expect(fuzzyMatchIndices("short", "sh")).not.toBeNull();
    expect(fuzzyMatchIndices(`a${"x".repeat(30)}b`, "ab")).toBeNull();
    expect(fuzzyMatchIndices("banquet hall", "bq")).not.toBeNull();
  });

  it("caps listed matches at 50 while the store keeps no more", () => {
    let entries: ReturnType<typeof recordSelectionQuote> = [];
    for (let index = 0; index < 60; index += 1) {
      entries = recordSelectionQuote(entries, citation(`item ${index}`), index);
    }
    expect(entries).toHaveLength(50);
    expect(matchSelectionQuotes(entries, "item").length).toBe(50);
    expect(matchSelectionQuotes(entries, "").length).toBe(50);
  });

  it("highlights the matched characters", () => {
    const entries = recordSelectionQuote([], citation("banana"), 1);
    expect(matchSelectionQuotes(entries, "ban")[0]?.ranges).toEqual([[0, 3]]);
    expect(matchSelectionQuotes(entries, "bna")[0]?.ranges).toEqual([
      [0, 1],
      [2, 4],
    ]);
  });
});

describe("selection quote completion", () => {
  it("completes a single match fully", () => {
    const entries = recordSelectionQuote([], citation("banana bread"), 1);
    const matches = matchSelectionQuotes(entries, "ban");
    expect(completeSelectionQuery("ban", matches)).toBe("banana bread");
    expect(completeSelectionQuery("banana bread", matches)).toBeNull();
  });

  it("completes several matches only to their shared prefix", () => {
    const entries = recordSelectionQuote(
      recordSelectionQuote([], citation("banana bread"), 1),
      citation("banquet hall"),
      2,
    );
    const matches = matchSelectionQuotes(entries, "ban");
    expect(matches).toHaveLength(2);
    expect(completeSelectionQuery("ban", matches)).toBeNull();
    expect(completeSelectionQuery("b", matchSelectionQuotes(entries, "b"))).toBe("ban");
  });

  it("has nothing to complete without matches", () => {
    expect(completeSelectionQuery("zzz", [])).toBeNull();
  });
});
