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

export { pullRequestListKey };

export const PR_LIST_PAGE_SIZE = 30;
const PR_LIST_MAX_LIMIT = 500;

export type EnvironmentPullRequestListEntry = PullRequestListEntry & {
  readonly environmentId: EnvironmentId;
};

export const scopedPullRequestListKey = (entry: EnvironmentPullRequestListEntry) =>
  `${entry.environmentId}:${pullRequestListKey(entry)}`;

export const pullRequestStatKey = (
  row: Pick<PullRequestDiffStat, "projectId" | "host" | "repository" | "number">,
) =>
  `${row.projectId}:${row.host?.toLowerCase() ?? ""}:${row.repository.toLowerCase()}:${row.number}`;

/** Older servers send counts without a host; those stand for the repository on any host. */
export const readPullRequestStat = <Stat>(
  stats: ReadonlyMap<string, Stat>,
  row: Parameters<typeof pullRequestStatKey>[0],
  prefix = "",
) =>
  stats.get(prefix + pullRequestStatKey(row)) ??
  stats.get(prefix + pullRequestStatKey({ ...row, host: undefined }));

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
 * Records the rows a list answered. Stats carry no head, so a row whose `updatedAt` moved drops
 * its cached stat, and the stats queries that answered it are returned to refresh.
 */
export function withListedPullRequests(
  cache: PullRequestStatsCache,
  entries: ReadonlyArray<
    Pick<PullRequestListEntry, "projectId" | "host" | "repository" | "number" | "updatedAt">
  >,
): {
  readonly cache: PullRequestStatsCache;
  readonly refresh: ReadonlyArray<PullRequestListStatsInput>;
} {
  const moved = entries.filter(
    (entry) => cache.updatedAt.get(pullRequestStatKey(entry)) !== entry.updatedAt,
  );
  if (moved.length === 0) return { cache, refresh: [] };
  const stats = new Map(cache.stats);
  const answeredBy = new Map(cache.answeredBy);
  const updatedAt = new Map(cache.updatedAt);
  const refresh = new Set<PullRequestListStatsInput>();
  for (const entry of moved) {
    const key = pullRequestStatKey(entry);
    const legacy = pullRequestStatKey({ ...entry, host: undefined });
    const query = readPullRequestStat(answeredBy, entry);
    if (query) refresh.add(query);
    stats.delete(key);
    stats.delete(legacy);
    answeredBy.delete(key);
    answeredBy.delete(legacy);
    updatedAt.set(key, entry.updatedAt);
  }
  return { cache: { stats, answeredBy, updatedAt }, refresh: [...refresh] };
}

export function withAnsweredPullRequestStats(
  cache: PullRequestStatsCache,
  input: PullRequestListStatsInput,
  answered: ReadonlyArray<PullRequestDiffStat>,
): PullRequestStatsCache {
  if (answered.length === 0) return cache;
  const stats = new Map(cache.stats);
  const answeredBy = new Map(cache.answeredBy);
  for (const row of answered) {
    const key = pullRequestStatKey(row);
    stats.set(key, row);
    answeredBy.set(key, input);
  }
  return { ...cache, stats, answeredBy };
}

/**
 * Fills rows that have no diff stat yet from the stats answers on screen. Returns `entries`
 * itself when no row changes, so the list keeps its identity across renders.
 */
export function withShownPullRequestStats(
  entries: ReadonlyArray<EnvironmentPullRequestListEntry>,
  answers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly stats: ReadonlyArray<PullRequestDiffStat>;
  }>,
): ReadonlyArray<EnvironmentPullRequestListEntry> {
  const shown = new Map(
    answers.flatMap(({ environmentId, stats }) =>
      stats.map((row) => [`${environmentId}:${pullRequestStatKey(row)}`, row] as const),
    ),
  );
  if (shown.size === 0) return entries;
  let changed = false;
  const next = entries.map((entry) => {
    const stat = readPullRequestStat(shown, entry, `${entry.environmentId}:`);
    if (!stat) return entry;
    const applyCounts =
      entry.additions + entry.deletions === 0 && stat.additions + stat.deletions !== 0;
    const applyChecks = entry.checksState === undefined && stat.checksState !== undefined;
    if (!applyCounts && !applyChecks) return entry;
    changed = true;
    return {
      ...entry,
      ...(applyCounts ? { additions: stat.additions, deletions: stat.deletions } : {}),
      ...(applyChecks ? { checksState: stat.checksState } : {}),
    };
  });
  return changed ? next : entries;
}

function compareUpdatedAtDesc(left: PullRequestListEntry, right: PullRequestListEntry): number {
  const rightTime = Date.parse(right.updatedAt);
  const leftTime = Date.parse(left.updatedAt);
  return (Number.isNaN(rightTime) ? 0 : rightTime) - (Number.isNaN(leftTime) ? 0 : leftTime);
}

export function mergePullRequestListEntries(
  previous: ReadonlyArray<PullRequestListEntry>,
  incoming: ReadonlyArray<PullRequestListEntry>,
): ReadonlyArray<PullRequestListEntry> {
  const entries = new Map(previous.map((entry) => [pullRequestListKey(entry), entry]));
  for (const entry of incoming) {
    const key = pullRequestListKey(entry);
    const held = entries.get(key);
    if (!held || (entry.observedAt ?? 0) >= (held.observedAt ?? 0)) entries.set(key, entry);
  }
  return [...entries.values()].sort(compareUpdatedAtDesc);
}

export interface PullRequestListPages {
  readonly head: PullRequestListResult;
  readonly entries: ReadonlyArray<PullRequestListEntry>;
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

/**
 * The head query input: fixed `limit: PR_LIST_PAGE_SIZE` so the persisted head cache key stays
 * stable across pagination, with query qualifiers (`author:`, `label:`, `is:draft`) layered on top.
 */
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
  if (Object.keys(pages.nextCursors).length > 0) {
    return { ...input, limit: PR_LIST_PAGE_SIZE, cursors: pages.nextCursors };
  }
  return pages.truncated && pages.limit < PR_LIST_MAX_LIMIT
    ? { ...input, limit: Math.min(pages.limit + PR_LIST_PAGE_SIZE, PR_LIST_MAX_LIMIT) }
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

/** Notices above the list, each once: environments sharing a project report the same error. */
export function pullRequestListNotices(
  failures: ReadonlyArray<string>,
  errors: ReadonlyArray<{ readonly message: string }>,
) {
  return [...new Set([...failures, ...errors.map((error) => error.message)])];
}

/**
 * Rows from every environment that answered. Each environment keeps its copy so client-runtime's
 * `filterPullRequestList` can deduplicate while preferring connected rows and dropping stale
 * offline rows for covered repositories. Viewers and local-search hosts are keyed
 * `${environmentId} ${host}`, as `filterPullRequestList` reads them.
 */
export function mergeEnvironmentPullRequestPages(
  sources: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly pages: PullRequestListPages;
  }>,
) {
  const entries: Array<EnvironmentPullRequestListEntry> = [];
  const errors: Array<{ readonly environmentId: EnvironmentId; readonly message: string }> = [];
  const viewers: Record<string, string> = {};
  const localSearchHosts = new Set<string>();
  let providerCount = 0;
  let supportsListing = false;
  for (const { environmentId, pages } of sources) {
    for (const entry of pages.entries) {
      entries.push({ ...entry, environmentId });
    }
    for (const [host, viewer] of Object.entries(pages.head.viewers)) {
      viewers[`${environmentId} ${host}`] = viewer;
    }
    for (const provider of pages.head.providers) {
      providerCount += 1;
      if (provider.listsPullRequests !== false) supportsListing = true;
      if (!provider.searchesOnHost) localSearchHosts.add(`${environmentId} ${provider.host}`);
    }
    for (const error of pages.head.errors) {
      errors.push({ environmentId, message: `${error.projectTitle}: ${error.message}` });
    }
  }
  return {
    entries: entries.sort(compareUpdatedAtDesc),
    viewers,
    localSearchHosts,
    errors,
    allProvidersUnsupported: providerCount > 0 && !supportsListing,
    continued: sources.some(({ pages }) => pages.continued),
  };
}
