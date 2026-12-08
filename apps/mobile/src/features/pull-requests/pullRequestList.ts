import {
  pullRequestListKey,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";
import {
  pullRequestFilterProjects,
  type PullRequestProjectFilterGroup,
} from "@t3tools/client-runtime/pull-request-project-filter";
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
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { msg, plural, part } from "gt-react-native";
import { compareTimestamps } from "../../lib/time";
import { m, type MessageResolver } from "../../i18n/messages";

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
  toggledPullRequestLabels,
  withoutScratchProjectScope,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";

type FilterProject = Parameters<typeof pullRequestFilterProjects>[0][number];

export function pullRequestProjectChoices<
  Project extends FilterProject & { readonly isScratch?: true },
>(
  projects: readonly Project[],
  input: {
    readonly environmentId: string | null;
    readonly controls: PullRequestListControls;
    readonly groups: ReadonlyArray<PullRequestProjectFilterGroup>;
    readonly servesPullRequests: (environmentId: EnvironmentId) => boolean;
  },
) {
  const isSelected = (project: Project) =>
    project.id === input.controls.projectId &&
    (input.controls.projectEnvironmentId === undefined ||
      project.environmentId === input.controls.projectEnvironmentId);
  return pullRequestFilterProjects(
    projects.filter(
      (project) =>
        !project.isScratch &&
        (input.environmentId === null || project.environmentId === input.environmentId) &&
        (input.servesPullRequests(project.environmentId) || isSelected(project)),
    ),
    input.groups,
    projects.find(isSelected),
  );
}

export function selectedPullRequestProjectRefs(
  projects: ReadonlyArray<{
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  }>,
  selectedProject: { readonly id: string; readonly environmentId?: string | undefined } | undefined,
): ReadonlyArray<ScopedProjectRef> | undefined {
  if (selectedProject === undefined) return undefined;
  const match = projects.find((project) =>
    project.memberProjectRefs.some(
      (ref) =>
        ref.projectId === selectedProject.id &&
        (selectedProject.environmentId === undefined ||
          ref.environmentId === selectedProject.environmentId),
    ),
  );
  if (match) return match.memberProjectRefs;
  return selectedProject.environmentId === undefined ? undefined : [];
}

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
 * Records the rows a list answered. Stats carry no head, so a row whose `updatedAt` moved (a push,
 * among other changes) drops its cached stat, and the stats queries that answered it are returned
 * to refresh: one can still be fresh and would otherwise answer the row's next read with the old
 * counts.
 */
export function withListedPullRequests(
  cache: PullRequestStatsCache,
  entries: readonly Pick<
    PullRequestListEntry,
    "projectId" | "host" | "repository" | "number" | "updatedAt"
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
  answered: readonly PullRequestDiffStat[],
): PullRequestStatsCache {
  const stats = new Map(cache.stats);
  const answeredBy = new Map(cache.answeredBy);
  for (const row of answered) {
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
    readonly stats: readonly PullRequestDiffStat[];
  }[],
): readonly EnvironmentPullRequestListEntry[] {
  const shown = new Map(
    answers.flatMap(({ environmentId, stats }) =>
      stats.map((row) => [`${environmentId}:${pullRequestStatKey(row)}`, row] as const),
    ),
  );
  if (!shown.size) return entries;
  let changed = false;
  const next = entries.map((entry) => {
    const stat = readPullRequestStat(shown, entry, `${entry.environmentId}:`);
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
  resolve: MessageResolver = m,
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
  resolve: MessageResolver = m,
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
