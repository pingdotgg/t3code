import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
import {
  normalizeSelectionShortcut,
  parseSelectionQuoteEntries,
  recordSelectionQuote,
  removeSelectionQuote,
  resolveSelectionTrigger,
  selectionQuoteCitationKey,
  selectionTriggerTaken,
  setSelectionQuoteBookmark,
  setSelectionQuoteComment,
  setSelectionQuoteShortcut,
  toggleSelectionQuoteFavorite,
  DEFAULT_SELECTION_ACTION_PREFERENCES,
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
  it("keeps the last 10 used quotes, newest first, without duplicates", () => {
    let entries: ReturnType<typeof recordSelectionQuote> = [];
    for (let index = 0; index < 12; index += 1) {
      entries = recordSelectionQuote(entries, citation(`quote ${index}`), index);
    }
    expect(entries).toHaveLength(10);
    expect(entries[0]?.citation.text).toBe("quote 11");
    expect(entries.at(-1)?.citation.text).toBe("quote 2");

    entries = recordSelectionQuote(entries, citation("quote 5"), 100);
    expect(entries).toHaveLength(10);
    expect(entries[0]?.citation.text).toBe("quote 5");
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(10);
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
    for (let index = 0; index < 12; index += 1) {
      entries = recordSelectionQuote(entries, citation(`quote ${index}`), index + 1);
    }
    expect(entries).toHaveLength(11);
    expect(entries[0]?.citation.text).toBe("pinned");
    expect(entries[0]?.favorite).toBe(true);
  });

  it("stores shortcut, bookmark, and comment independently on the same quote", () => {
    let entries = setSelectionQuoteShortcut([], citation("quoted"), "qq", 1);
    entries = setSelectionQuoteBookmark(entries, citation("quoted"), "★", 2);
    entries = setSelectionQuoteComment(entries, citation("quoted"), "look here", 3);

    const entry = entries[0]!;
    expect(entry.shortcut).toBe("qq");
    expect(entry.bookmark).toBe("★");
    expect(entry.citation.comment).toBe("look here");

    entries = setSelectionQuoteShortcut(entries, citation("quoted"), undefined, 4);
    entries = setSelectionQuoteBookmark(entries, citation("quoted"), undefined, 5);
    expect(entries[0]?.shortcut).toBeUndefined();
    expect(entries[0]?.bookmark).toBeUndefined();
    expect(entries[0]?.citation.comment).toBe("look here");
  });

  it("distinguishes quotes by source kind and drops removed entries", () => {
    const user = citation("same words", { sourceKind: "user" });
    const assistant = citation("same words");
    expect(selectionQuoteCitationKey(user)).not.toBe(selectionQuoteCitationKey(assistant));

    const entries = recordSelectionQuote(recordSelectionQuote([], assistant, 1), user, 2);
    expect(entries).toHaveLength(2);
    expect(removeSelectionQuote(entries, entries[0]!.id)).toHaveLength(1);
  });

  it("parses stored entries defensively", () => {
    expect(parseSelectionQuoteEntries(null)).toEqual([]);
    expect(parseSelectionQuoteEntries("not json")).toEqual([]);
    expect(parseSelectionQuoteEntries(JSON.stringify([{ id: 1 }]))).toEqual([]);
    const stored = recordSelectionQuote([], citation("kept", { sourceKind: "error" }), 7);
    expect(parseSelectionQuoteEntries(JSON.stringify(stored))).toEqual(stored);
  });
});

describe("selection triggers", () => {
  it("resolves the longest typed match against quotes first", () => {
    const entries = setSelectionQuoteShortcut([], citation("shortcut quote"), "qq", 1);
    const preferences = { ...DEFAULT_SELECTION_ACTION_PREFERENCES, citeShortcut: "q" };

    expect(resolveSelectionTrigger("say QQ", entries, preferences)).toEqual({
      kind: "quote",
      entry: entries[0],
    });
    expect(resolveSelectionTrigger("type q", entries, preferences)).toEqual({ kind: "cite" });
    expect(resolveSelectionTrigger("nothing", entries, preferences)).toBeNull();
  });

  it("reports shortcuts that are already taken, excluding their owner", () => {
    const entries = setSelectionQuoteShortcut([], citation("owned"), "qq", 1);
    const preferences = { ...DEFAULT_SELECTION_ACTION_PREFERENCES, askShortcut: "qa" };

    expect(selectionTriggerTaken("QQ", entries, preferences)).toBe(true);
    expect(selectionTriggerTaken("qa", entries, preferences)).toBe(true);
    expect(selectionTriggerTaken("qq", entries, preferences, { entryId: entries[0]!.id })).toBe(
      false,
    );
    expect(selectionTriggerTaken("qa", entries, preferences, { action: "ask" })).toBe(false);
    expect(selectionTriggerTaken("free", entries, preferences)).toBe(false);
  });

  it("normalizes shortcuts to short single tokens", () => {
    expect(normalizeSelectionShortcut(" qq ")).toBe("qq");
    expect(normalizeSelectionShortcut("q q")).toBe("");
    expect(normalizeSelectionShortcut("x".repeat(17))).toBe("");
    expect(normalizeSelectionShortcut("")).toBe("");
  });
});
