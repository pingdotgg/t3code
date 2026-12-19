import type { AssistantCitation } from "@t3tools/contracts";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";
import { useEffect, useState } from "react";

/** Rows shown at once; the list scrolls through the rest up to the match limit. */
export const SELECTION_QUOTE_VISIBLE_MATCHES = 10;
/** Kept in history and listed at most: 10 rows visible, the rest by scrolling. */
export const SELECTION_QUOTE_MAX_MATCHES = 50;
const RECENT_QUOTE_LIMIT = SELECTION_QUOTE_MAX_MATCHES;
export const SELECTION_BOOKMARK_MAX_LENGTH = 8;
/** A fuzzy match may span at most this many extra characters beyond the query. */
const FUZZY_SPAN_ALLOWANCE = 24;

/** Fired by a hover quote button on an image or file; the selection toolbar listens. */
export const SELECTION_QUOTE_ATTACHMENT_EVENT = "t3-selection-quote-attachment";

export type SelectionQuoteAttachment = {
  readonly element: HTMLElement;
  readonly name: string;
  readonly url: string | null;
  readonly mimeType?: string;
  /** For attachments outside the message's text source, such as a user message's images. */
  readonly messageId?: string;
  readonly sourceKind?: "user" | "error";
};

export type SelectionQuoteEntry = {
  readonly id: string;
  readonly citation: AssistantCitation;
  readonly favorite: boolean;
  readonly bookmark?: string;
  readonly lastUsedAt: number;
};

export type SelectionQuoteMatch = {
  readonly entry: SelectionQuoteEntry;
  readonly score: number;
  /** Character ranges of the label that matched, for highlighting. */
  readonly ranges: ReadonlyArray<readonly [number, number]>;
  readonly front: boolean;
};

/** One entry per saved text: the same selection saved with another text is another entry. */
export function selectionQuoteCitationKey(citation: AssistantCitation): string {
  return JSON.stringify([
    citation.environmentId,
    citation.threadId,
    citation.messageId,
    citation.start,
    citation.end,
    citation.text,
    citation.sourceKind ?? "assistant",
    citation.comment ?? "",
  ]);
}

/** The one-line text a row shows and that matching and completion run against. */
export function selectionQuoteLabel(entry: SelectionQuoteEntry): string {
  return (entry.citation.comment?.trim() || entry.citation.text).replace(/\s+/g, " ").trim();
}

function sortSelectionQuotes(entries: ReadonlyArray<SelectionQuoteEntry>): SelectionQuoteEntry[] {
  const sorted = [...entries].sort((a, b) => {
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
    return b.lastUsedAt - a.lastUsedAt || a.id.localeCompare(b.id);
  });
  const favorites = sorted.filter((entry) => entry.favorite);
  const recent = sorted.filter((entry) => !entry.favorite).slice(0, RECENT_QUOTE_LIMIT);
  return [...favorites, ...recent];
}

function upsert(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  patch: { readonly favorite?: boolean; readonly bookmark?: string | null },
  now: number,
  options?: { readonly touch?: boolean },
): SelectionQuoteEntry[] {
  const id = selectionQuoteCitationKey(citation);
  const existing = entries.find((entry) => entry.id === id);
  const bookmark = patch.bookmark === null ? undefined : (patch.bookmark ?? existing?.bookmark);
  const entry: SelectionQuoteEntry = {
    id,
    citation,
    favorite: patch.favorite ?? existing?.favorite ?? false,
    ...(bookmark ? { bookmark } : {}),
    lastUsedAt: existing && options?.touch !== true ? existing.lastUsedAt : now,
  };
  return sortSelectionQuotes([...entries.filter((candidate) => candidate.id !== id), entry]);
}

/** Records a quote as just used: it moves to the front of the recent list. */
export function recordSelectionQuote(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  now: number,
): SelectionQuoteEntry[] {
  return upsert(entries, citation, {}, now, { touch: true });
}

export function toggleSelectionQuoteFavorite(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  now: number,
): SelectionQuoteEntry[] {
  const id = selectionQuoteCitationKey(citation);
  const existing = entries.find((entry) => entry.id === id);
  return upsert(entries, citation, { favorite: !(existing?.favorite ?? false) }, now, {
    touch: !existing,
  });
}

export function setSelectionQuoteBookmark(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  bookmark: string | undefined,
  now: number,
): SelectionQuoteEntry[] {
  const existing = findSelectionQuote(entries, citation);
  return upsert(entries, citation, { bookmark: bookmark ?? null }, now, { touch: !existing });
}

/** Replaces a saved entry's text, keeping its favorite, bookmark and place in the list. */
export function setSelectionQuoteComment(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  comment: string,
  now: number,
): SelectionQuoteEntry[] {
  const previous = findSelectionQuote(entries, citation);
  const edited = withAssistantCitationComment(citation, comment);
  const rest = previous ? removeSelectionQuote(entries, previous.id) : entries;
  const merged = findSelectionQuote(rest, edited);
  return upsert(
    rest,
    edited,
    {
      favorite: (merged?.favorite ?? false) || (previous?.favorite ?? false),
      bookmark: merged?.bookmark ?? previous?.bookmark ?? null,
    },
    now,
    { touch: !previous && !merged },
  ).map((entry) =>
    previous && !merged && entry.id === selectionQuoteCitationKey(edited)
      ? { ...entry, lastUsedAt: previous.lastUsedAt }
      : entry,
  );
}

export function removeSelectionQuote(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  id: string,
): SelectionQuoteEntry[] {
  return entries.filter((entry) => entry.id !== id);
}

export function findSelectionQuote(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
): SelectionQuoteEntry | undefined {
  const id = selectionQuoteCitationKey(citation);
  return entries.find((entry) => entry.id === id);
}

export function normalizeSelectionBookmark(value: string): string {
  return value.trim().slice(0, SELECTION_BOOKMARK_MAX_LENGTH);
}

function mergeRanges(indices: ReadonlyArray<number>): Array<readonly [number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const index of indices) {
    const last = ranges.at(-1);
    if (last && index === last[1]) last[1] = index + 1;
    else ranges.push([index, index + 1]);
  }
  return ranges;
}

function frontMatchIndices(label: string, query: string): number[] | null {
  if (!label.toLowerCase().startsWith(query)) return null;
  return Array.from({ length: query.length }, (_, index) => index);
}

/** Greedy subsequence indices, rejected when the match would skip too far. */
export function fuzzyMatchIndices(label: string, query: string): number[] | null {
  const value = label.toLowerCase();
  const indices: number[] = [];
  let from = 0;
  for (const character of query) {
    const index = value.indexOf(character, from);
    if (index === -1) return null;
    indices.push(index);
    from = index + 1;
  }
  const first = indices[0]!;
  const last = indices.at(-1)!;
  return last - first + 1 - query.length > FUZZY_SPAN_ALLOWANCE ? null : indices;
}

/**
 * Front matches first, then fuzzy matches under the cutoff. Entries without a query
 * keep their stored order (favorites first).
 */
export function matchSelectionQuotes(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  query: string,
  limit = SELECTION_QUOTE_MAX_MATCHES,
): SelectionQuoteMatch[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted) {
    return entries.slice(0, limit).map((entry) => ({ entry, score: 0, ranges: [], front: false }));
  }
  const front: SelectionQuoteMatch[] = [];
  const fuzzy: SelectionQuoteMatch[] = [];
  for (const entry of entries) {
    const label = selectionQuoteLabel(entry);
    const frontIndices = frontMatchIndices(label, wanted);
    if (frontIndices) {
      front.push({ entry, score: label.length, ranges: mergeRanges(frontIndices), front: true });
      continue;
    }
    const indices = fuzzyMatchIndices(label, wanted);
    if (!indices) continue;
    const span = indices.at(-1)! - indices[0]! + 1;
    const gaps = span - wanted.length;
    fuzzy.push({
      entry,
      score: indices[0]! * 2 + gaps * 3 + Math.min(64, label.length - wanted.length),
      ranges: mergeRanges(indices),
      front: false,
    });
  }
  front.sort((a, b) => a.score - b.score);
  fuzzy.sort((a, b) => a.score - b.score);
  return [...front, ...fuzzy].slice(0, limit);
}

function longestCommonPrefix(values: ReadonlyArray<string>): string {
  let prefix = values[0] ?? "";
  for (const value of values.slice(1)) {
    let index = 0;
    while (index < prefix.length && index < value.length && prefix[index] === value[index]) {
      index += 1;
    }
    prefix = prefix.slice(0, index);
  }
  return prefix;
}

/**
 * Terminal-style completion: a single match completes fully; several complete only
 * to their shared prefix, and null means there is nothing more to add.
 */
export function completeSelectionQuery(
  query: string,
  matches: ReadonlyArray<SelectionQuoteMatch>,
): string | null {
  if (matches.length === 0) return null;
  const candidate =
    matches.length === 1
      ? selectionQuoteLabel(matches[0]!.entry)
      : longestCommonPrefix(matches.map((match) => selectionQuoteLabel(match.entry)));
  return candidate.length > query.length ? candidate : null;
}

const ENTRIES_STORAGE_KEY = "t3.selectionQuotes.v2";
/** v1 held typed shortcuts, which are gone; its entries still load. */
const LEGACY_ENTRIES_STORAGE_KEY = "t3.selectionQuotes.v1";
const STORE_CHANGED_EVENT = "t3-selection-quotes-changed";

function readStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function parseStoredCitation(value: unknown): AssistantCitation | null {
  if (typeof value !== "object" || value === null) return null;
  const citation = value as Record<string, unknown>;
  if (
    citation.version !== 1 ||
    typeof citation.environmentId !== "string" ||
    typeof citation.threadId !== "string" ||
    typeof citation.messageId !== "string" ||
    typeof citation.text !== "string" ||
    citation.text.trim().length === 0 ||
    citation.text.length > 8_000 ||
    typeof citation.start !== "number" ||
    typeof citation.end !== "number" ||
    !(citation.end > citation.start) ||
    typeof citation.prefix !== "string" ||
    typeof citation.suffix !== "string" ||
    (citation.comment !== undefined &&
      (typeof citation.comment !== "string" || citation.comment.length > 8_000)) ||
    (citation.sourceKind !== undefined &&
      citation.sourceKind !== "user" &&
      citation.sourceKind !== "error" &&
      citation.sourceKind !== "assistant")
  ) {
    return null;
  }
  return value as AssistantCitation;
}

export function parseSelectionQuoteEntries(json: string | null): SelectionQuoteEntry[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const entries: SelectionQuoteEntry[] = [];
    for (const value of parsed) {
      if (typeof value !== "object" || value === null) continue;
      const candidate = value as Record<string, unknown>;
      const citation = parseStoredCitation(candidate.citation);
      if (!citation || typeof candidate.lastUsedAt !== "number") {
        continue;
      }
      // Older versions keyed entries by selection only; rekey so every text is its own entry.
      const id = selectionQuoteCitationKey(citation);
      if (entries.some((entry) => entry.id === id)) continue;
      entries.push({
        id,
        citation,
        favorite: candidate.favorite === true,
        ...(typeof candidate.bookmark === "string" && candidate.bookmark
          ? { bookmark: candidate.bookmark }
          : {}),
        lastUsedAt: candidate.lastUsedAt,
      });
    }
    return sortSelectionQuotes(entries);
  } catch {
    return [];
  }
}

function loadSelectionQuoteEntries(): SelectionQuoteEntry[] {
  const storage = readStorage();
  return parseSelectionQuoteEntries(
    storage?.getItem(ENTRIES_STORAGE_KEY) ?? storage?.getItem(LEGACY_ENTRIES_STORAGE_KEY) ?? null,
  );
}

function notifySelectionQuoteStoreChanged() {
  try {
    window.dispatchEvent(new Event(STORE_CHANGED_EVENT));
  } catch {
    // Storage is best-effort; a blocked dispatch only delays other instances.
  }
}

function saveSelectionQuoteEntries(entries: ReadonlyArray<SelectionQuoteEntry>) {
  try {
    readStorage()?.setItem(ENTRIES_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    return;
  }
  notifySelectionQuoteStoreChanged();
}

export function useSelectionQuoteStore(): {
  readonly entries: ReadonlyArray<SelectionQuoteEntry>;
  readonly setEntries: (entries: ReadonlyArray<SelectionQuoteEntry>) => void;
} {
  const [entries, setState] = useState(loadSelectionQuoteEntries);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to storage changes so every mounted selection toolbar sees the same quotes
  useEffect(() => {
    const reload = () => setState(loadSelectionQuoteEntries());
    window.addEventListener(STORE_CHANGED_EVENT, reload);
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener(STORE_CHANGED_EVENT, reload);
      window.removeEventListener("storage", reload);
    };
  }, []);
  return { entries, setEntries: saveSelectionQuoteEntries };
}
