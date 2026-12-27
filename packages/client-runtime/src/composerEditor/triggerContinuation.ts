import {
  detectComposerTrigger,
  isLineReferenceQuery,
  type ComposerTrigger,
} from "@t3tools/shared/composerTrigger";
import { foldSearchText } from "@t3tools/shared/path";

export interface ComposerTriggerSnapshot {
  /** Null when only the active trigger's range is known, before the first tracked edit. */
  readonly text: string | null;
  readonly cursor: number;
  readonly trigger: ComposerTrigger | null;
}

// A continued `@` search stays on one line and ends at a tab, chip placeholder, or another `@`.
// A space right after the `@` is prose, as in `meet @ 5pm`.
const PATH_CONTINUATION_BOUNDARY = /^\s|[\n\r\t\uFFFC@]/u;

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

export function sameComposerTrigger(
  left: ComposerTrigger | null,
  right: ComposerTrigger | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.kind === right.kind &&
      left.query === right.query &&
      left.searchQuery === right.searchQuery &&
      left.rangeStart === right.rangeStart &&
      left.rangeEnd === right.rangeEnd)
  );
}

/** The open trigger when it still sits at `cursor` in `text`, including a continued `@` search. */
export function resolveActiveComposerTrigger(
  active: ComposerTrigger | null,
  text: string,
  cursor: number,
): ComposerTrigger | null {
  if (active === null) return null;
  const clampedCursor = clampCursor(text, cursor);
  const direct = detectComposerTrigger(text, clampedCursor);
  if (direct !== null && direct.kind === active.kind && direct.rangeStart === active.rangeStart) {
    return direct;
  }
  return active.kind === "path" &&
    clampedCursor === active.rangeEnd &&
    text.slice(active.rangeStart, active.rangeEnd) === `@${active.query}`
    ? active
    : null;
}

/**
 * Detects the trigger at `cursor`, keeping an already-active `@` search open across spaces while the
 * user edits at its end. Never scans backward through prose to reopen an `@`. A new word keeps the
 * search that was running until `settleComposerSearch` finds a name that goes on that way.
 */
export function continueComposerTrigger(input: {
  readonly previous: ComposerTriggerSnapshot | null;
  readonly text: string;
  readonly cursor: number;
}): ComposerTrigger | null {
  const cursor = clampCursor(input.text, input.cursor);
  const direct = detectComposerTrigger(input.text, cursor);
  if (direct !== null) {
    return direct.kind === "path" && direct.query.includes("\uFFFC") ? null : direct;
  }

  const previous = input.previous;
  const active = previous?.trigger ?? null;
  if (previous === null || active?.kind !== "path") return null;

  if (input.text === previous.text) {
    return cursor === active.rangeEnd &&
      input.text.slice(active.rangeStart, active.rangeEnd) === `@${active.query}`
      ? active
      : null;
  }

  const prefixIntact =
    previous.text === null
      ? cursor >= active.rangeEnd &&
        input.text.slice(active.rangeStart, active.rangeEnd) === `@${active.query}`
      : clampCursor(previous.text, previous.cursor) === active.rangeEnd &&
        input.text.startsWith(previous.text.slice(0, active.rangeStart + 1));
  if (!prefixIntact || cursor <= active.rangeStart) return null;

  const query = input.text.slice(active.rangeStart + 1, cursor);
  if (
    PATH_CONTINUATION_BOUNDARY.test(query) ||
    isLineReferenceQuery(query) ||
    (input.text[active.rangeStart - 1] === "(" && query.split(")").length > query.split("(").length)
  ) {
    return null;
  }

  const wordsStayed =
    active.searchQuery === undefined && active.query.startsWith(finishedWords(query));
  return {
    kind: "path",
    query,
    ...(wordsStayed ? {} : { searchQuery: composerSearchQuery(active) }),
    rangeStart: active.rangeStart,
    rangeEnd: cursor,
  };
}

/** The query up to and including its last space. */
function finishedWords(query: string): string {
  return /^.*\s/su.exec(query)?.[0] ?? "";
}

export function composerSearchQuery(trigger: ComposerTrigger): string {
  return trigger.searchQuery ?? trigger.query;
}

// Thread and machine search match either apostrophe. Their `foldSearchQuery` also trims, and the
// space after a finished word has to count here.
function foldName(text: string): string {
  return foldSearchText(text).replace(/[\u2018\u2019]/g, "'");
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// Matches `rankComposerModelMentions`: every typed word starts a word in `mentionSearchText`.
function mentionWordPatterns(text: string): ReadonlyArray<RegExp> {
  const words = foldSearchText(text)
    .replace(/[:/-]+/gu, " ")
    .trim();
  if (words.length === 0) return [];
  return words
    .split(/\s+/u)
    .map((token) => new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(token)}`, "u"));
}

/**
 * Tells a name with spaces from prose after an unpicked `@word`. File search is fuzzy enough to
 * match almost any sentence, so past a space only results whose name or path contains the typed text
 * are offered. Results are capped, so one more word is searched before the search ends
 * (`trigger: null`) because none contains the finished words.
 */
export function settleComposerSearch<
  T extends { readonly label: string; readonly path?: string; readonly mentionSearchText?: string },
>(input: {
  readonly trigger: ComposerTrigger | null;
  /** Results for `composerSearchQuery(trigger)`, or earlier ones while it is pending. */
  readonly results: T[];
  readonly isPending: boolean;
}): { readonly trigger: ComposerTrigger | null; readonly items: T[] } {
  const { trigger, results } = input;
  if (trigger?.kind !== "path" || !/\s/u.test(trigger.query)) return { trigger, items: results };
  const named = (text: string) => {
    const typed = foldName(text);
    let mentionPatterns: ReadonlyArray<RegExp> | undefined;
    return (item: T) => {
      if (
        foldName(item.label).includes(typed) ||
        (item.path !== undefined && foldName(item.path).includes(typed))
      ) {
        return true;
      }
      if (item.mentionSearchText === undefined) return false;
      mentionPatterns ??= mentionWordPatterns(text);
      if (mentionPatterns.length === 0) return false;
      const haystack = foldSearchText(item.mentionSearchText);
      return mentionPatterns.every((pattern) => pattern.test(haystack));
    };
  };
  const items = results.filter(named(trigger.query));
  if (trigger.searchQuery === undefined) return { trigger, items };
  const finished = finishedWords(trigger.query);
  if (results.some(named(finished))) {
    const { searchQuery: _, ...confirmed } = trigger;
    return { trigger: confirmed, items };
  }
  if (input.isPending) return { trigger, items };
  const isSameWord = trigger.searchQuery.startsWith(finished);
  if (!isSameWord && !results.some(named(finishedWords(trigger.searchQuery)))) {
    return { trigger: null, items };
  }
  return {
    trigger:
      trigger.query === finished || trigger.query === trigger.searchQuery
        ? trigger
        : { ...trigger, searchQuery: trigger.query },
    items,
  };
}
