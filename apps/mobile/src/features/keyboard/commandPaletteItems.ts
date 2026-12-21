import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  foldSearchQuery,
  isMessagePhraseMatch,
  isWholeNameMatch,
  PALETTE_SECONDARY_LIMIT,
  PALETTE_THREAD_LIMIT,
  rankSearchGroups,
  scoreSearchTerms,
  scoreThreadSearch,
  type SearchMatchHint,
  type SearchRange,
  type SearchTermsMatch,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";

export interface CommandPaletteItem {
  readonly key: string;
  readonly kind: "action" | "project" | "thread";
  readonly project?: EnvironmentProject;
  readonly title: string;
  readonly detail?: string;
  readonly searchTerms: ReadonlyArray<string>;
  /** Thread rows rank by match quality and use instead of by `searchTerms`. */
  readonly threadSearch?: ThreadSearchSubject;
  /** Listed last in its group, as the thread already open. */
  readonly secondary?: boolean;
  /** Runs without closing the palette. */
  readonly keepOpen?: boolean;
  readonly run: () => void;
}

export interface CommandPaletteResult extends CommandPaletteItem {
  /** Listed because its messages match; the row shows the message snippet. */
  readonly fromMessages?: boolean;
  /** Archived thread result, shown after active matches. */
  readonly archived?: boolean;
  /** Title ranges the query matched, for highlighting. */
  readonly titleRanges?: ReadonlyArray<SearchRange>;
  /** Shown in place of the detail when the match is not in the title. */
  readonly matchHint?: SearchMatchHint;
}

/**
 * Whole names and exact message phrases precede weaker matches, as in the web palette.
 */
export function filterCommandPaletteItems(
  items: ReadonlyArray<CommandPaletteItem>,
  query: string,
  messageMatchKeys: ReadonlyArray<string>,
  now = Date.now(),
  currentMessageMatches?: ReadonlyMap<string, { readonly quality?: number | undefined }>,
  archivedItems?: ReadonlyArray<CommandPaletteResult>,
  threadLimit = PALETTE_THREAD_LIMIT,
  /** Closes the results when matching threads were left out, here or already (`threadsCut`). */
  remainder?: { readonly item: CommandPaletteResult; readonly threadsCut: boolean },
): CommandPaletteResult[] {
  const actionsOnly = query.startsWith(">");
  const normalizedQuery = foldSearchQuery(actionsOnly ? query.slice(1) : query);
  const candidates = actionsOnly ? items.filter((item) => item.kind === "action") : items;
  if (!normalizedQuery) return candidates.filter((item) => item.kind !== "project");

  // On equal match classes, groups keep this order, as on web.
  const kinds = ["action", "thread", "project"] as const;
  const groups = rankSearchGroups(
    kinds.map((kind) => ({ group: kind, items: candidates.filter((item) => item.kind === kind) })),
    (
      item,
      options,
    ): (SearchTermsMatch & { explain?: () => SearchMatchHint | undefined }) | null => {
      const match = item.threadSearch
        ? scoreThreadSearch(normalizedQuery, item.threadSearch, now, options)
        : scoreSearchTerms(normalizedQuery, [item.title, ...item.searchTerms], options);
      // The open thread, listed last, does not decide where its group sits.
      return match && item.secondary ? { ...match, groupQuality: 0 } : match;
    },
  );
  const threadsMatch = groups.some(({ group }) => group === "thread");
  const phraseKeys = new Set(
    currentMessageMatches
      ? messageMatchKeys.filter((key) =>
          isMessagePhraseMatch(currentMessageMatches.get(key)?.quality),
        )
      : [],
  );
  const wholeNames: CommandPaletteResult[] = [];
  const ranked: CommandPaletteResult[] = [];
  let threadsCut = remainder?.threadsCut ?? false;
  for (const { group, ranked: entries } of groups) {
    const limit =
      group === "thread"
        ? threadLimit
        : threadsMatch && !actionsOnly
          ? PALETTE_SECONDARY_LIMIT
          : entries.length;
    let remaining = limit;
    for (const { item, match } of [...entries].sort(
      (left, right) => Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false),
    )) {
      const wholeName = !item.secondary && phraseKeys.size > 0 && isWholeNameMatch(match.quality);
      if (!wholeName && phraseKeys.has(item.key)) continue;
      if (remaining === 0) {
        threadsCut ||= group === "thread";
        break;
      }
      const matchHint = match.explain?.();
      const result = { ...item, titleRanges: match.ranges, ...(matchHint ? { matchHint } : {}) };
      (wholeName ? wholeNames : ranked).push(result);
      remaining -= 1;
    }
  }
  const last = !actionsOnly && threadsCut && remainder ? [remainder.item] : [];
  const archived = !actionsOnly && archivedItems && archivedItems.length > 0 ? archivedItems : [];
  if (actionsOnly || (messageMatchKeys.length === 0 && archived.length === 0)) {
    return [...ranked, ...last];
  }

  const listed = new Set([...wholeNames, ...ranked].map((item) => item.key));
  const threadByKey = new Map(
    items.filter((item) => item.kind === "thread").map((item) => [item.key, item]),
  );
  // `messageMatchKeys` arrive cut to what the palette shows; see `nextShownOrder`.
  const phrases: CommandPaletteResult[] = [];
  const fromMessages: CommandPaletteResult[] = [];
  for (const key of messageMatchKeys) {
    const item = threadByKey.get(key);
    if (item && !listed.has(key)) {
      (phraseKeys.has(key) ? phrases : fromMessages).push({ ...item, fromMessages: true });
    }
  }
  const shown = new Set([
    ...listed,
    ...phrases.map((item) => item.key),
    ...fromMessages.map((item) => item.key),
  ]);
  const visibleArchived = archived.filter((item) => !shown.has(item.key));
  return [...wholeNames, ...phrases, ...ranked, ...fromMessages, ...visibleArchived, ...last];
}

export function nextPaletteIndex(index: number, direction: -1 | 1, count: number) {
  return count === 0 ? 0 : (index + direction + count) % count;
}
