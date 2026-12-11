import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  foldSearchQuery,
  isAuthoritativeTitleMatch,
  isMessagePhraseMatch,
  isPromotedMessageMatch,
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
  readonly run: () => void;
}

export interface CommandPaletteResult extends CommandPaletteItem {
  /** Listed because its messages match; the row shows the message snippet. */
  readonly fromMessages?: boolean;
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
  currentMessageMatches?: ReadonlyMap<
    string,
    {
      readonly source?: "user" | "assistant" | undefined;
      readonly quality?: number | undefined;
    }
  >,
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
    ):
      | (SearchTermsMatch & {
          readonly linked?: boolean;
          readonly explain?: () => SearchMatchHint | undefined;
        })
      | null => {
      const match = item.threadSearch
        ? scoreThreadSearch(normalizedQuery, item.threadSearch, now, options)
        : scoreSearchTerms(normalizedQuery, [item.title, ...item.searchTerms], options);
      // The open thread, listed last, does not decide where its group sits.
      return match && item.secondary ? { ...match, groupQuality: 0 } : match;
    },
  );
  const threadsMatch = groups.some(({ group }) => group === "thread");
  const secondaryKeys = new Set(items.filter((item) => item.secondary).map((item) => item.key));
  const promotedKeys = new Set(
    currentMessageMatches
      ? messageMatchKeys.filter((key) => {
          if (secondaryKeys.has(key)) return false;
          const match = currentMessageMatches.get(key);
          return match !== undefined && isPromotedMessageMatch(match);
        })
      : [],
  );
  const leadingPhraseKeys = new Set(
    currentMessageMatches
      ? messageMatchKeys.filter((key) => {
          if (secondaryKeys.has(key)) return false;
          const match = currentMessageMatches.get(key);
          return (
            match !== undefined &&
            match.source !== "assistant" &&
            isMessagePhraseMatch(match.quality)
          );
        })
      : [],
  );
  const wholeNames: CommandPaletteResult[] = [];
  const rankedCommands: CommandPaletteResult[] = [];
  const rankedAfterPromoted: CommandPaletteResult[] = [];
  for (const { group, ranked: entries } of groups) {
    const limit =
      group === "thread"
        ? PALETTE_THREAD_LIMIT
        : threadsMatch && !actionsOnly
          ? PALETTE_SECONDARY_LIMIT
          : entries.length;
    let remaining = limit;
    for (const { item, match } of [...entries].sort(
      (left, right) => Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false),
    )) {
      if (remaining === 0) break;
      const authoritative =
        !item.secondary &&
        promotedKeys.size > 0 &&
        (group === "thread"
          ? isAuthoritativeTitleMatch(match, item.threadSearch?.titleRenamed)
          : isWholeNameMatch(match.quality));
      if (!authoritative && promotedKeys.has(item.key)) continue;
      const matchHint = match.explain?.();
      const result = { ...item, titleRanges: match.ranges, ...(matchHint ? { matchHint } : {}) };
      if (authoritative) {
        wholeNames.push(result);
      } else if (group === "action") {
        rankedCommands.push(result);
      } else {
        rankedAfterPromoted.push(result);
      }
      remaining -= 1;
    }
  }
  const ranked = [...rankedCommands, ...rankedAfterPromoted];
  if (actionsOnly || messageMatchKeys.length === 0) return [...wholeNames, ...ranked];

  const listed = new Set([...wholeNames, ...ranked].map((item) => item.key));
  const threadByKey = new Map(
    items.filter((item) => item.kind === "thread").map((item) => [item.key, item]),
  );
  // `messageMatchKeys` arrive in `rankMessageMatches` order; preserve that order inside promoted rows.
  const promoted: CommandPaletteResult[] = [];
  const fromMessages: CommandPaletteResult[] = [];
  for (const key of messageMatchKeys) {
    const item = threadByKey.get(key);
    if (item && !listed.has(key)) {
      (promotedKeys.has(key) ? promoted : fromMessages).push({ ...item, fromMessages: true });
    }
  }
  if (rankedCommands.length === 0) {
    return [...wholeNames, ...promoted, ...rankedAfterPromoted, ...fromMessages];
  }
  let phraseCutoff = 0;
  while (phraseCutoff < promoted.length && leadingPhraseKeys.has(promoted[phraseCutoff]!.key)) {
    phraseCutoff += 1;
  }
  return [
    ...wholeNames,
    ...promoted.slice(0, phraseCutoff),
    ...rankedCommands,
    ...promoted.slice(phraseCutoff),
    ...rankedAfterPromoted,
    ...fromMessages,
  ];
}

export function nextPaletteIndex(index: number, direction: -1 | 1, count: number) {
  return count === 0 ? 0 : (index + direction + count) % count;
}
