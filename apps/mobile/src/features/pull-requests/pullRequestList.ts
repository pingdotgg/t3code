import {
  pullRequestListKey,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";
import {
  boundPullRequestFilters,
  combinePullRequestFilters,
  parsePullRequestQuery,
} from "@t3tools/client-runtime/pull-request-query";
import {
  ProjectId,
  type EnvironmentId,
  type PullRequestDiffStat,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
  type PullRequestListStatsInput,
} from "@t3tools/contracts";
import { mSource, msg, plural, part } from "gt-react-native";
import { compareTimestamps } from "../../lib/time";
import type { MessageResolver } from "../../i18n/messages";

export const PR_LIST_PAGE_SIZE = 30;
export {
  DEFAULT_PR_LIST_CONTROLS,
  distinctIgnoringCase,
  filterPullRequestList,
  includesIgnoringCase,
  pullRequestFilterChoices,
  pullRequestLabelColor,
  pullRequestLabelColors,
  pullRequestListCoveredRepositories,
  pullRequestListFacets,
  pullRequestListKey,
  pullRequestListRowsAreEqual,
  pullRequestProjectChoices,
  toggledPullRequestLabels,
  withoutScratchProjectScope,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";

export type EnvironmentPullRequestListEntry = PullRequestListEntry & {
  readonly environmentId: EnvironmentId;
};

export const scopedPullRequestListKey = (entry: EnvironmentPullRequestListEntry) =>
  `${entry.environmentId}:${pullRequestListKey(entry)}`;

type PullRequestStatIdentity = Pick<
  PullRequestDiffStat,
  "projectId" | "repository" | "number" | "target" | "host"
>;

export const pullRequestStatKey = (row: PullRequestStatIdentity) =>
  JSON.stringify([
    row.projectId,
    row.repository.trim().toLowerCase(),
    row.number,
    row.target?.provider,
    row.target?.origin,
    row.target === undefined ? row.host?.trim().toLowerCase() : null,
  ]);

export function readPullRequestStat(
  stats: ReadonlyMap<string, PullRequestDiffStat>,
  row: PullRequestStatIdentity,
) {
  return stats.get(pullRequestStatKey(row));
}

// An older server can omit the host. Only the matching request can supply an unambiguous one.
function qualifyLegacyStats(
  input: PullRequestListStatsInput,
  answered: readonly PullRequestDiffStat[],
): readonly PullRequestDiffStat[] {
  return answered.flatMap((row) => {
    if (row.target !== undefined || row.host !== undefined) return [row];
    const key = pullRequestStatKey(row);
    const hosts = new Set(
      input.refs
        .filter((ref) => pullRequestStatKey({ ...ref, host: undefined }) === key)
        .map((ref) => ref.host?.trim().toLowerCase()),
    );
    if (hosts.size !== 1) return [];
    const [host] = hosts;
    return host === undefined ? [row] : [{ ...row, host }];
  });
}

/**
 * Diff stats an environment has answered, the stats query that answered each, and each row's
 * `updatedAt` as its list last answered it.
 */
export interface PullRequestStatsCache {
  readonly stats: ReadonlyMap<string, PullRequestDiffStat>;
  readonly answeredBy: ReadonlyMap<string, PullRequestListStatsInput>;
  readonly updatedAt: ReadonlyMap<string, string>;
}

export const EMPTY_PULL_REQUEST_STATS_CACHE: PullRequestStatsCache = {
  stats: new Map(),
  answeredBy: new Map(),
  updatedAt: new Map(),
};

/**
 * Records the rows a list answered. Stats carry no head, so a row whose `updatedAt` moved (a push,
 * among other changes) drops its cached stat, and the stats queries that answered it are returned
 * to refresh: one can still be fresh and would otherwise answer the row's next read with the old
 * counts.
 */
export function withListedPullRequests(
  cache: PullRequestStatsCache,
  entries: readonly Pick<
    PullRequestListEntry,
    "projectId" | "repository" | "number" | "updatedAt" | "target" | "host"
  >[],
): {
  readonly cache: PullRequestStatsCache;
  readonly refresh: readonly PullRequestListStatsInput[];
} {
  const moved = entries.filter(
    (entry) => cache.updatedAt.get(pullRequestStatKey(entry)) !== entry.updatedAt,
  );
  if (!moved.length) return { cache, refresh: [] };
  const stats = new Map(cache.stats);
  const answeredBy = new Map(cache.answeredBy);
  const updatedAt = new Map(cache.updatedAt);
  const refresh = new Set<PullRequestListStatsInput>();
  for (const entry of moved) {
    const key = pullRequestStatKey(entry);
    const legacyKey = pullRequestStatKey({ ...entry, host: undefined });
    for (const previousKey of new Set([key, legacyKey])) {
      const query = answeredBy.get(previousKey);
      if (query) refresh.add(query);
      stats.delete(previousKey);
      answeredBy.delete(previousKey);
    }
    updatedAt.set(key, entry.updatedAt);
  }
  return { cache: { stats, answeredBy, updatedAt }, refresh: [...refresh] };
}

export function withAnsweredPullRequestStats(
  cache: PullRequestStatsCache,
  input: PullRequestListStatsInput,
  answered: readonly PullRequestDiffStat[],
): PullRequestStatsCache {
  const stats = new Map(cache.stats);
  const answeredBy = new Map(cache.answeredBy);
  for (const row of qualifyLegacyStats(input, answered)) {
    stats.set(pullRequestStatKey(row), row);
    answeredBy.set(pullRequestStatKey(row), input);
  }
  return { ...cache, stats, answeredBy };
}

/**
 * Fills rows that have no diff stat yet from the stats answers on screen. Returns `entries`
 * itself when no row changes, so the list keeps its identity across renders.
 */
export function withShownPullRequestStats(
  entries: readonly EnvironmentPullRequestListEntry[],
  answers: readonly {
    readonly environmentId: EnvironmentId;
    readonly input?: PullRequestListStatsInput;
    readonly stats: readonly PullRequestDiffStat[];
  }[],
): readonly EnvironmentPullRequestListEntry[] {
  const shown = new Map<string, PullRequestDiffStat>(
    answers.flatMap(({ environmentId, input, stats }) =>
      (input === undefined ? stats : qualifyLegacyStats(input, stats)).map(
        (row) => [`${environmentId}:${pullRequestStatKey(row)}`, row] as const,
      ),
    ),
  );
  if (!shown.size) return entries;
  const legacyMatches = new Map<string, number>();
  for (const entry of entries) {
    if (entry.target !== undefined) continue;
    const key = `${entry.environmentId}:${pullRequestStatKey({ ...entry, host: undefined })}`;
    legacyMatches.set(key, (legacyMatches.get(key) ?? 0) + 1);
  }
  let changed = false;
  const next = entries.map((entry) => {
    const legacyKey = `${entry.environmentId}:${pullRequestStatKey({ ...entry, host: undefined })}`;
    const stat =
      shown.get(`${entry.environmentId}:${pullRequestStatKey(entry)}`) ??
      (entry.target === undefined && legacyMatches.get(legacyKey) === 1
        ? shown.get(legacyKey)
        : undefined);
    if (!stat || entry.additions + entry.deletions !== 0) return entry;
    if (stat.additions + stat.deletions === 0) return entry;
    changed = true;
    return { ...entry, additions: stat.additions, deletions: stat.deletions };
  });
  return changed ? next : entries;
}

export function mergeEnvironmentPullRequestPages(
  sources: readonly { environmentId: EnvironmentId; pages: PullRequestListPages }[],
) {
  const viewers: Record<string, string> = {};
  const localSearchHosts = new Set<string>();
  const entries: EnvironmentPullRequestListEntry[] = [];
  const errors = [];
  for (const { environmentId, pages } of sources) {
    entries.push(...pages.entries.map((entry) => ({ ...entry, environmentId })));
    for (const [host, viewer] of Object.entries(pages.head.viewers))
      viewers[`${environmentId} ${host}`] = viewer;
    for (const provider of pages.head.providers)
      if (!provider.searchesOnHost) localSearchHosts.add(`${environmentId} ${provider.host}`);
    errors.push(...pages.head.errors.map((error) => ({ ...error, environmentId })));
  }
  return {
    entries,
    viewers,
    localSearchHosts,
    errors,
    continued: sources.some(({ pages }) => pages.continued),
  };
}

export function mergePullRequestListEntries(
  previous: readonly PullRequestListEntry[],
  incoming: readonly PullRequestListEntry[],
) {
  const entries = new Map(previous.map((entry) => [pullRequestListKey(entry), entry]));
  for (const entry of incoming) {
    const key = pullRequestListKey(entry);
    const held = entries.get(key);
    if (!held || (entry.observedAt ?? 0) >= (held.observedAt ?? 0)) entries.set(key, entry);
  }
  return [...entries.values()].sort((a, b) => compareTimestamps(b.updatedAt, a.updatedAt));
}

export interface PullRequestListPages {
  readonly head: PullRequestListResult;
  readonly entries: readonly PullRequestListEntry[];
  readonly nextCursors: PullRequestListResult["nextCursors"];
  readonly truncated: boolean;
  readonly limit: number;
  readonly continued: boolean;
}

export function pullRequestListHead(
  previous: PullRequestListPages | null,
  head: PullRequestListResult,
): PullRequestListPages {
  if (previous?.head === head) return previous;
  return previous?.continued
    ? { ...previous, head, entries: mergePullRequestListEntries(previous.entries, head.entries) }
    : {
        head,
        entries: head.entries,
        nextCursors: head.nextCursors,
        truncated: head.truncated,
        limit: PR_LIST_PAGE_SIZE,
        continued: false,
      };
}

/** The recorded pages with the current list head on top; before any answer is recorded, the head alone. */
export function shownPullRequestListPages(
  recorded: PullRequestListPages | null,
  head: PullRequestListResult | null,
): PullRequestListPages | null {
  return head ? pullRequestListHead(recorded, head) : recorded;
}

export function patchPullRequestListEntry(
  recorded: PullRequestListPages | null,
  head: PullRequestListResult | null,
  entry: PullRequestListEntry,
  patch: Partial<PullRequestListEntry>,
  observedAt: number,
): PullRequestListPages | null {
  const pages = shownPullRequestListPages(recorded, head);
  return (
    pages && {
      ...pages,
      entries: pages.entries.map((row) =>
        pullRequestListKey(row) === pullRequestListKey(entry)
          ? { ...row, ...patch, observedAt }
          : row,
      ),
    }
  );
}

export function pullRequestListInput(
  controls: PullRequestListControls,
  query: string,
): PullRequestListInput {
  const parsed = parsePullRequestQuery(query);
  return {
    state: controls.state,
    involvement: controls.involvement,
    filters: boundPullRequestFilters(combinePullRequestFilters(controls.filters, parsed.filters)),
    limit: PR_LIST_PAGE_SIZE,
    ...(controls.projectId ? { projectId: ProjectId.make(controls.projectId) } : {}),
    ...(parsed.text ? { query: parsed.text } : {}),
  };
}

export function nextPullRequestListInput(
  pages: PullRequestListPages,
  input: PullRequestListInput,
): PullRequestListInput | null {
  if (Object.keys(pages.nextCursors).length)
    return { ...input, limit: PR_LIST_PAGE_SIZE, cursors: pages.nextCursors };
  return pages.truncated && pages.limit < 500
    ? { ...input, limit: Math.min(pages.limit + PR_LIST_PAGE_SIZE, 500) }
    : null;
}

export function appendPullRequestListPage(
  previous: PullRequestListPages,
  page: PullRequestListResult,
  input: PullRequestListInput,
): PullRequestListPages {
  return {
    ...previous,
    entries: mergePullRequestListEntries(previous.entries, page.entries),
    nextCursors: page.nextCursors,
    truncated: page.truncated,
    limit: input.limit ?? PR_LIST_PAGE_SIZE,
    continued: true,
  };
}

export function pullRequestListReviewStatus(
  entry: Pick<PullRequestListEntry, "reviewDecision" | "viewerReviewRequested">,
  resolve: MessageResolver = mSource,
) {
  if (entry.reviewDecision === "changes-requested")
    return {
      label: resolve(msg({ context: "review status badge: changes requested" })`Changes`),
      accessibleLabel: resolve(msg("Changes requested")),
      icon: "person.fill.xmark",
      tint: "accent-danger-foreground",
    } as const;
  if (entry.reviewDecision === "approved")
    return {
      label: resolve(msg({ context: "review status badge" })`Approved`),
      accessibleLabel: resolve(msg("Reviews approved")),
      icon: "person.fill.checkmark",
      tint: "accent-adaptive-emerald-600-400",
    } as const;
  if (entry.viewerReviewRequested)
    return {
      label: resolve(msg("Your review")),
      accessibleLabel: resolve(msg("Your review requested")),
      icon: "person.badge.clock",
      tint: "accent-warning-foreground",
    } as const;
  if (entry.reviewDecision === "review-required")
    return {
      label: resolve(msg({ context: "review status badge: review required" })`Review`),
      accessibleLabel: resolve(msg("Review required")),
      icon: "person.badge.clock",
      tint: "accent-icon-muted",
    } as const;
  return null;
}

export function pullRequestListDiffStatsLabel(
  entry: Pick<PullRequestListEntry, "additions" | "deletions">,
  resolve: MessageResolver = mSource,
) {
  return resolve(
    msg`${plural(
      { additions: entry.additions },
      {
        one: part`${{ additions: entry.additions }} addition`,
        other: part`${{ additions: entry.additions }} additions`,
      },
    )}, ${plural(
      { deletions: entry.deletions },
      {
        one: part`${{ deletions: entry.deletions }} deletion`,
        other: part`${{ deletions: entry.deletions }} deletions`,
      },
    )}`,
  );
}
