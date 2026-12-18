import type { AssistantCitation } from "@t3tools/contracts";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";
import { useEffect, useState } from "react";

const SELECTION_QUOTE_RECENT_LIMIT = 10;
export const SELECTION_SHORTCUT_MAX_LENGTH = 16;
export const SELECTION_BOOKMARK_MAX_LENGTH = 8;

export type SelectionQuoteEntry = {
  readonly id: string;
  readonly citation: AssistantCitation;
  readonly favorite: boolean;
  readonly shortcut?: string;
  readonly bookmark?: string;
  readonly lastUsedAt: number;
};

export type SelectionActionPreferences = {
  /** Empty means the localized default label. */
  readonly citeLabel: string;
  readonly citeShortcut?: string;
  /** Empty means the localized default label. */
  readonly askLabel: string;
  readonly askShortcut?: string;
};

export const DEFAULT_SELECTION_ACTION_PREFERENCES: SelectionActionPreferences = {
  citeLabel: "",
  askLabel: "",
};

export type SelectionTriggerMatch =
  | { readonly kind: "quote"; readonly entry: SelectionQuoteEntry }
  | { readonly kind: "cite" }
  | { readonly kind: "ask" };

export function selectionQuoteCitationKey(citation: AssistantCitation): string {
  return JSON.stringify([
    citation.environmentId,
    citation.threadId,
    citation.messageId,
    citation.start,
    citation.end,
    citation.text,
    citation.sourceKind ?? "assistant",
  ]);
}

function sortSelectionQuotes(entries: ReadonlyArray<SelectionQuoteEntry>): SelectionQuoteEntry[] {
  const sorted = [...entries].sort((a, b) => {
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
    return b.lastUsedAt - a.lastUsedAt || a.id.localeCompare(b.id);
  });
  const favorites = sorted.filter((entry) => entry.favorite);
  const recent = sorted.filter((entry) => !entry.favorite).slice(0, SELECTION_QUOTE_RECENT_LIMIT);
  return [...favorites, ...recent];
}

function mergeRecordedCitation(
  recorded: AssistantCitation | undefined,
  citation: AssistantCitation,
): AssistantCitation {
  if (!recorded) return citation;
  return citation.comment === undefined && recorded.comment !== undefined
    ? withAssistantCitationComment(citation, recorded.comment)
    : citation;
}

function upsert(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  // Null clears a binding; undefined leaves the stored one alone.
  patch: {
    readonly favorite?: boolean;
    readonly shortcut?: string | null;
    readonly bookmark?: string | null;
  },
  now: number,
  options?: { readonly touch?: boolean; readonly keepRecordedComment?: boolean },
): SelectionQuoteEntry[] {
  const id = selectionQuoteCitationKey(citation);
  const existing = entries.find((entry) => entry.id === id);
  const shortcut = patch.shortcut === null ? undefined : (patch.shortcut ?? existing?.shortcut);
  const bookmark = patch.bookmark === null ? undefined : (patch.bookmark ?? existing?.bookmark);
  const entry: SelectionQuoteEntry = {
    id,
    citation:
      options?.keepRecordedComment && existing
        ? mergeRecordedCitation(existing.citation, citation)
        : citation,
    favorite: patch.favorite ?? existing?.favorite ?? false,
    ...(shortcut ? { shortcut } : {}),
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
  return upsert(entries, citation, {}, now, { touch: true, keepRecordedComment: true });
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
    keepRecordedComment: true,
  });
}

export function setSelectionQuoteShortcut(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  shortcut: string | undefined,
  now: number,
): SelectionQuoteEntry[] {
  return upsert(entries, citation, { shortcut: shortcut ?? null }, now, {
    keepRecordedComment: true,
  });
}

export function setSelectionQuoteBookmark(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  bookmark: string | undefined,
  now: number,
): SelectionQuoteEntry[] {
  return upsert(entries, citation, { bookmark: bookmark ?? null }, now, {
    keepRecordedComment: true,
  });
}

/** Saves edited quote text on the stored entry without marking it used. */
export function setSelectionQuoteComment(
  entries: ReadonlyArray<SelectionQuoteEntry>,
  citation: AssistantCitation,
  comment: string,
  now: number,
): SelectionQuoteEntry[] {
  return upsert(entries, withAssistantCitationComment(citation, comment), {}, now, {
    keepRecordedComment: true,
  });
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

/** Trims a typed shortcut, or returns empty when it cannot be a trigger. */
export function normalizeSelectionShortcut(value: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > SELECTION_SHORTCUT_MAX_LENGTH ||
    /\s/.test(trimmed) ||
    trimmed.length !== [...trimmed].length
  ) {
    return "";
  }
  return trimmed;
}

export function normalizeSelectionBookmark(value: string): string {
  return value.trim().slice(0, SELECTION_BOOKMARK_MAX_LENGTH);
}

export function selectionTriggerTaken(
  trigger: string,
  entries: ReadonlyArray<SelectionQuoteEntry>,
  preferences: SelectionActionPreferences,
  exclude?: { readonly entryId?: string | undefined; readonly action?: "cite" | "ask" },
): boolean {
  const wanted = trigger.toLowerCase();
  if (!wanted) return false;
  if (
    entries.some(
      (entry) => entry.id !== exclude?.entryId && entry.shortcut?.toLowerCase() === wanted,
    )
  ) {
    return true;
  }
  if (exclude?.action !== "cite" && preferences.citeShortcut?.toLowerCase() === wanted) {
    return true;
  }
  return exclude?.action !== "ask" && preferences.askShortcut?.toLowerCase() === wanted;
}

/** The longest trigger at the end of the typed buffer wins; stored quotes beat the actions on a tie. */
export function resolveSelectionTrigger(
  buffer: string,
  entries: ReadonlyArray<SelectionQuoteEntry>,
  preferences: SelectionActionPreferences,
): SelectionTriggerMatch | null {
  const text = buffer.toLowerCase();
  const best: { match: SelectionTriggerMatch | null; length: number } = {
    match: null,
    length: 0,
  };
  const consider = (trigger: string | undefined, match: SelectionTriggerMatch) => {
    if (!trigger) return;
    const wanted = trigger.toLowerCase();
    if (wanted && text.endsWith(wanted) && wanted.length > best.length) {
      best.match = match;
      best.length = wanted.length;
    }
  };
  for (const entry of entries) consider(entry.shortcut, { kind: "quote", entry });
  consider(preferences.citeShortcut, { kind: "cite" });
  consider(preferences.askShortcut, { kind: "ask" });
  return best.match;
}

const ENTRIES_STORAGE_KEY = "t3.selectionQuotes.v1";
const PREFERENCES_STORAGE_KEY = "t3.selectionActionPreferences.v1";
const SELECTION_QUOTE_STORE_CHANGED_EVENT = "t3-selection-quotes-changed";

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
      if (
        !citation ||
        typeof candidate.id !== "string" ||
        typeof candidate.lastUsedAt !== "number"
      ) {
        continue;
      }
      entries.push({
        id: candidate.id,
        citation,
        favorite: candidate.favorite === true,
        ...(typeof candidate.shortcut === "string" && candidate.shortcut
          ? { shortcut: candidate.shortcut }
          : {}),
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

function parseSelectionActionPreferences(json: string | null): SelectionActionPreferences {
  if (!json) return DEFAULT_SELECTION_ACTION_PREFERENCES;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_SELECTION_ACTION_PREFERENCES;
    const candidate = parsed as Record<string, unknown>;
    const shortcut = (value: unknown): string | undefined =>
      typeof value === "string" && value ? value : undefined;
    const preferences: {
      citeLabel: string;
      askLabel: string;
      citeShortcut?: string;
      askShortcut?: string;
    } = {
      citeLabel: typeof candidate.citeLabel === "string" ? candidate.citeLabel : "",
      askLabel: typeof candidate.askLabel === "string" ? candidate.askLabel : "",
    };
    const citeShortcut = shortcut(candidate.citeShortcut);
    if (citeShortcut) preferences.citeShortcut = citeShortcut;
    const askShortcut = shortcut(candidate.askShortcut);
    if (askShortcut) preferences.askShortcut = askShortcut;
    return preferences;
  } catch {
    return DEFAULT_SELECTION_ACTION_PREFERENCES;
  }
}

function loadSelectionQuoteEntries(): SelectionQuoteEntry[] {
  return parseSelectionQuoteEntries(readStorage()?.getItem(ENTRIES_STORAGE_KEY) ?? null);
}

function loadSelectionActionPreferences(): SelectionActionPreferences {
  return parseSelectionActionPreferences(readStorage()?.getItem(PREFERENCES_STORAGE_KEY) ?? null);
}

function notifySelectionQuoteStoreChanged() {
  try {
    window.dispatchEvent(new Event(SELECTION_QUOTE_STORE_CHANGED_EVENT));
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

function saveSelectionActionPreferences(preferences: SelectionActionPreferences) {
  try {
    readStorage()?.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    return;
  }
  notifySelectionQuoteStoreChanged();
}

export function useSelectionQuoteStore(): {
  readonly entries: ReadonlyArray<SelectionQuoteEntry>;
  readonly preferences: SelectionActionPreferences;
  readonly setEntries: (entries: ReadonlyArray<SelectionQuoteEntry>) => void;
  readonly setPreferences: (preferences: SelectionActionPreferences) => void;
} {
  const [state, setState] = useState(() => ({
    entries: loadSelectionQuoteEntries(),
    preferences: loadSelectionActionPreferences(),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to storage changes so every mounted selection toolbar sees the same quotes and preferences
  useEffect(() => {
    const reload = () =>
      setState({
        entries: loadSelectionQuoteEntries(),
        preferences: loadSelectionActionPreferences(),
      });
    window.addEventListener(SELECTION_QUOTE_STORE_CHANGED_EVENT, reload);
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener(SELECTION_QUOTE_STORE_CHANGED_EVENT, reload);
      window.removeEventListener("storage", reload);
    };
  }, []);
  return {
    entries: state.entries,
    preferences: state.preferences,
    setEntries: saveSelectionQuoteEntries,
    setPreferences: saveSelectionActionPreferences,
  };
}
