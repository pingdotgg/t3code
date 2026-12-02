import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";
import { pullRequestFilterProjects } from "@t3tools/client-runtime/pull-request-project-filter";
import {
  boundPullRequestFilters,
  combinePullRequestFilters,
  parsePullRequestQuery,
} from "@t3tools/client-runtime/pull-request-query";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  ProjectId,
  resolvePullRequestAuthorFilter,
  type EnvironmentId,
  type PullRequestDiffStat,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
  type PullRequestListStatsInput,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";
import type { PullRequestListControls } from "../../persistence/mobile-preferences";
import { compareTimestamps } from "../../lib/time";
import { m, type MessageResolver } from "../../i18n/messages";

export const PR_LIST_PAGE_SIZE = 30;
export type { PullRequestListControls } from "../../persistence/mobile-preferences";
export const DEFAULT_PR_LIST_CONTROLS: PullRequestListControls = {
  state: "open",
  involvement: "all",
  filters: {},
  sort: "updated",
};

export function withoutScratchProjectScope(
  controls: PullRequestListControls,
  projects: readonly { id: string; environmentId: string; isScratch?: true }[],
): PullRequestListControls {
  return projects.some(
    (project) =>
      project.isScratch &&
      project.id === controls.projectId &&
      project.environmentId === controls.projectEnvironmentId,
  )
    ? { ...controls, projectId: undefined, projectEnvironmentId: undefined }
    : controls;
}

type FilterProject = Parameters<typeof pullRequestFilterProjects>[0][number];

export function pullRequestProjectChoices<
  Project extends FilterProject & { readonly isScratch?: true },
>(
  projects: readonly Project[],
  input: {
    readonly environmentId: string | null;
    readonly controls: PullRequestListControls;
    readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly servesPullRequests: (environmentId: EnvironmentId) => boolean;
  },
) {
  const isSelected = (project: Project) =>
    project.id === input.controls.projectId &&
    project.environmentId === input.controls.projectEnvironmentId;
  return pullRequestFilterProjects(
    projects.filter(
      (project) =>
        !project.isScratch &&
        (input.environmentId === null || project.environmentId === input.environmentId) &&
        (input.servesPullRequests(project.environmentId) || isSelected(project)),
    ),
    input.environmentLabels,
    projects.find(isSelected),
  );
}

export function pullRequestListKey(
  item: Pick<PullRequestListEntry, "host" | "repository" | "number">,
) {
  return `${item.host.toLowerCase()}:${item.repository.toLowerCase()}:${item.number}`;
}

export type EnvironmentPullRequestListEntry = PullRequestListEntry & {
  readonly environmentId: EnvironmentId;
};

export const scopedPullRequestListKey = (entry: EnvironmentPullRequestListEntry) =>
  `${entry.environmentId}:${pullRequestListKey(entry)}`;

export const pullRequestStatKey = (
  row: Pick<PullRequestDiffStat, "projectId" | "repository" | "number">,
) => `${row.projectId}:${row.repository}:${row.number}`;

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
    "projectId" | "repository" | "number" | "updatedAt"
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
    const query = answeredBy.get(key);
    if (query) refresh.add(query);
    stats.delete(key);
    answeredBy.delete(key);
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
    const stat = shown.get(`${entry.environmentId}:${pullRequestStatKey(entry)}`);
    if (!stat || entry.additions + entry.deletions !== 0) return entry;
    if (stat.additions + stat.deletions === 0) return entry;
    changed = true;
    return { ...entry, additions: stat.additions, deletions: stat.deletions };
  });
  return changed ? next : entries;
}

export function pullRequestListRowsAreEqual(
  previous: EnvironmentPullRequestListEntry,
  next: EnvironmentPullRequestListEntry,
) {
  return (
    previous === next ||
    (previous.environmentId === next.environmentId &&
      previous.projectId === next.projectId &&
      previous.host === next.host &&
      previous.repository === next.repository &&
      previous.number === next.number &&
      previous.title === next.title &&
      previous.url === next.url &&
      previous.state === next.state &&
      previous.visibility === next.visibility &&
      previous.isDraft === next.isDraft &&
      previous.mergeability === next.mergeability &&
      previous.baseBranch === next.baseBranch &&
      previous.updatedAt === next.updatedAt &&
      previous.additions === next.additions &&
      previous.deletions === next.deletions &&
      previous.checksState === next.checksState &&
      previous.reviewDecision === next.reviewDecision &&
      previous.viewerReviewRequested === next.viewerReviewRequested &&
      previous.author?.login === next.author?.login &&
      previous.author?.avatarUrl === next.author?.avatarUrl &&
      previous.stack?.position === next.stack?.position &&
      previous.stack?.size === next.stack?.size &&
      previous.labels.length === next.labels.length &&
      previous.labels.every(
        (label, index) =>
          label.name === next.labels[index]?.name && label.color === next.labels[index]?.color,
      ))
  );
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

function sortByUpdatedAtDesc<T extends Pick<PullRequestListEntry, "updatedAt">>(
  entries: ReadonlyArray<T>,
): Array<T> {
  return entries
    .map((entry) => ({ entry, updatedAtMs: Date.parse(entry.updatedAt) || 0 }))
    .sort((left, right) => right.updatedAtMs - left.updatedAtMs)
    .map(({ entry }) => entry);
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
  return sortByUpdatedAtDesc([...entries.values()]);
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

/**
 * A filter picker's rows: what is picked stays in view, then the loaded rows' values that match,
 * then the host's answers, each once. The host matched its own way (an author's display name, say),
 * so its answers are not narrowed again here.
 */
const FILTER_CHOICE_LIMIT = 100;

export function pullRequestFilterChoices(input: {
  readonly selected: readonly string[];
  readonly suggestions: readonly string[];
  readonly hosted: readonly string[];
  readonly query: string;
}): readonly string[] {
  const plain = input.query.trim().toLowerCase();
  const folded = foldPullRequestCompletionSearch(input.query.trim());
  const loaded = input.suggestions.filter(
    (value) =>
      value.toLowerCase().includes(plain) ||
      foldPullRequestCompletionSearch(value).includes(folded),
  );
  return distinctIgnoringCase([
    ...input.selected,
    // Loaded matches alone could fill the list, so the host's answers get room after the first half.
    ...loaded.slice(0, FILTER_CHOICE_LIMIT / 2),
    ...input.hosted,
    ...loaded.slice(FILTER_CHOICE_LIMIT / 2),
  ]).slice(0, FILTER_CHOICE_LIMIT);
}

/** Each value once whatever its case; the first spelling wins. Hosts match labels and logins that way. */
export function distinctIgnoringCase(values: readonly string[]) {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const includesIgnoringCase = (values: readonly string[], value: string) =>
  values.some((held) => held.toLowerCase() === value.toLowerCase());

/** The labels picked after `label` is tapped: tapping one already picked, in any case, drops it. */
export function toggledPullRequestLabels(selected: readonly string[], label: string) {
  return includesIgnoringCase(selected, label)
    ? selected.filter((held) => held.toLowerCase() !== label.toLowerCase())
    : [...selected, label].slice(0, 10);
}

export function pullRequestListFacets(entries: readonly PullRequestListEntry[]) {
  return {
    authors: distinctIgnoringCase(
      entries.flatMap((entry) => (entry.author ? [entry.author.login] : [])),
    ).sort((a, b) => a.localeCompare(b)),
    labels: distinctIgnoringCase(
      entries.flatMap((entry) => entry.labels.map((label) => label.name)),
    ).sort((a, b) => a.localeCompare(b)),
    labelColors: pullRequestLabelColors(entries.flatMap((entry) => entry.labels)),
  };
}

/** Each label's dot color by lowercased name; the first usable color a name carries wins. */
export function pullRequestLabelColors(
  labels: readonly { readonly name: string; readonly color: string | null }[],
): Readonly<Record<string, string>> {
  const colors: Record<string, string> = {};
  for (const label of labels) {
    const key = label.name.toLowerCase();
    const color = pullRequestLabelColor(label.color);
    if (color && !(key in colors)) colors[key] = color;
  }
  return colors;
}

export interface PullRequestListAnsweredHead {
  readonly environmentId: string;
  readonly projectId?: string | undefined;
  readonly projectIds?: readonly string[] | undefined;
  readonly head: Pick<PullRequestListResult, "errors" | "providers" | "viewers">;
}

/**
 * Canonical repository keys (`host/path`, lowercased) mapped to the lowercased viewer logins that
 * listed them without error on a connected environment, so an offline environment's cached rows do
 * not keep closed or merged pull requests in the list for those repositories.
 */
export function pullRequestListCoveredRepositories(
  answeredHeads: readonly PullRequestListAnsweredHead[],
  projects: readonly {
    readonly id: string;
    readonly environmentId: string;
    readonly isScratch?: true;
    readonly repositoryIdentity?: { readonly canonicalKey?: string | null } | null;
  }[],
  connectedEnvironmentIds: ReadonlySet<string>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const covered = new Map<string, Set<string>>();
  for (const source of answeredHeads) {
    if (!connectedEnvironmentIds.has(source.environmentId)) continue;
    const resolveProject = (project: (typeof projects)[number]) => {
      const rawCanonicalKey = project.repositoryIdentity?.canonicalKey?.toLowerCase();
      if (!rawCanonicalKey) return null;
      const slash = rawCanonicalKey.indexOf("/");
      if (slash <= 0) return null;
      const rawHost = rawCanonicalKey.slice(0, slash);
      const rawPath = rawCanonicalKey.slice(slash + 1);
      const provider =
        source.head.providers.find((item) => item.projectIds?.some((id) => id === project.id)) ??
        source.head.providers.find((item) => item.host.toLowerCase() === rawHost);
      const host = provider ? provider.host.toLowerCase() : rawHost;
      return {
        key: sourceControlClients.canonicalRepositoryKey(`${host}/${rawPath}`),
        provider,
        host,
      };
    };
    const failedProjectIds = new Set<string>(source.head.errors.map((error) => error.projectId));
    // The server reads each repository once through the first project that holds it, so an error
    // carries only that project's id; suppress coverage for every checkout of that repository.
    const failedRepositoryKeys = new Set<string>();
    for (const project of projects) {
      if (project.environmentId !== source.environmentId || !failedProjectIds.has(project.id))
        continue;
      const resolved = resolveProject(project);
      if (resolved) failedRepositoryKeys.add(resolved.key);
    }
    const viewersByHost = new Map(
      Object.entries(source.head.viewers).map(([host, viewer]) => [
        host.toLowerCase(),
        viewer.trim().toLowerCase(),
      ]),
    );
    for (const project of projects) {
      if (project.isScratch || project.environmentId !== source.environmentId) continue;
      if (source.projectId !== undefined && project.id !== source.projectId) continue;
      if (source.projectIds !== undefined && !source.projectIds.includes(project.id)) continue;
      if (failedProjectIds.has(project.id)) continue;
      const resolved = resolveProject(project);
      if (!resolved?.provider?.configured || failedRepositoryKeys.has(resolved.key)) continue;
      let viewers = covered.get(resolved.key);
      if (viewers === undefined) {
        viewers = new Set();
        covered.set(resolved.key, viewers);
      }
      const viewer = viewersByHost.get(resolved.host);
      if (viewer) viewers.add(viewer);
    }
  }
  return covered;
}

function pullRequestListEntryRepositoryKey(
  entry: Pick<PullRequestListEntry, "host" | "repository" | "url">,
): string {
  const parsed = sourceControlClients.parseChangeRequestUrl(entry.url);
  if (parsed !== null) {
    const parsedHost = (parsed.link.authority ?? parsed.link.host).toLowerCase();
    const canonicalParsed = sourceControlClients.canonicalRepositoryKey(
      `${parsedHost}/${parsed.link.repository}`.toLowerCase(),
    );
    const entryHost = entry.host.toLowerCase();
    if (parsedHost === entryHost || canonicalParsed.startsWith(`${entryHost}/`)) {
      return canonicalParsed;
    }
  }
  return sourceControlClients.canonicalRepositoryKey(
    `${entry.host}/${entry.repository}`.toLowerCase(),
  );
}

export function filterPullRequestList<
  Entry extends PullRequestListEntry & { environmentId?: string },
>(
  entries: readonly Entry[],
  controls: PullRequestListControls,
  viewers: PullRequestListResult["viewers"],
  query: string,
  localSearchHosts: ReadonlySet<string>,
  connectedEnvironmentIds?: ReadonlySet<string>,
  coveredRepositories?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const normalize = (value: string) => value.toLowerCase();
  const parsed = parsePullRequestQuery(query);
  const words = foldPullRequestCompletionSearch(parsed.text).split(/\s+/).filter(Boolean);
  const filters = combinePullRequestFilters(controls.filters, parsed.filters);
  const filtered = entries.filter((entry) => {
    if (controls.state !== "all" && entry.state !== controls.state) return false;
    if (controls.projectId && entry.projectId !== controls.projectId) return false;
    if (controls.projectEnvironmentId && entry.environmentId !== controls.projectEnvironmentId)
      return false;
    const viewerKey = entry.environmentId ? `${entry.environmentId} ${entry.host}` : entry.host;
    // A row read as another account on its host names that account.
    const viewer = entry.viewer ?? viewers[viewerKey];
    if (controls.involvement === "reviewing" && !entry.viewerReviewRequested) return false;
    if (
      controls.involvement === "authored" &&
      (!viewer || normalize(entry.author?.login ?? "") !== normalize(viewer))
    )
      return false;
    if ((filters.draft === "only" && !entry.isDraft) || (filters.draft === "hide" && entry.isDraft))
      return false;
    if (filters.author) {
      const author = resolvePullRequestAuthorFilter(filters.author, viewer);
      if (normalize(entry.author?.login ?? "") !== normalize(author)) return false;
    }
    if (filters.review && entry.reviewDecision && entry.reviewDecision !== filters.review)
      return false;
    if (filters.review === "none" && entry.reviewDecision) return false;
    if (filters.checks && entry.checksState && entry.checksState !== filters.checks) return false;
    const labels = new Set(entry.labels.map((label) => normalize(label.name)));
    if (filters.labels?.some((group) => !group.some((label) => labels.has(normalize(label)))))
      return false;
    if (filters.excludedLabels?.some((label) => labels.has(normalize(label)))) return false;
    if (words.length && localSearchHosts.has(viewerKey)) {
      const text = foldPullRequestCompletionSearch(
        `${entry.repository} #${entry.number} ${entry.title} ${entry.author?.login ?? ""} ${entry.headBranch} ${entry.baseBranch} ${entry.labels.map((label) => label.name).join(" ")}`,
      );
      if (!words.every((word) => text.includes(word))) return false;
    }
    return true;
  });
  const viewerScoped =
    controls.involvement === "authored" ||
    controls.involvement === "reviewing" ||
    (filters.author !== undefined && /^@?me$/i.test(filters.author.trim()));
  const reachable = (entry: Entry) =>
    !connectedEnvironmentIds ||
    (entry.environmentId !== undefined && connectedEnvironmentIds.has(entry.environmentId));
  const unique = new Map<string, Entry>();
  for (const entry of filtered) {
    if (coveredRepositories && !reachable(entry)) {
      const coveredViewers = coveredRepositories.get(pullRequestListEntryRepositoryKey(entry));
      if (coveredViewers !== undefined) {
        if (!viewerScoped) continue;
        const viewerKey = entry.environmentId ? `${entry.environmentId} ${entry.host}` : entry.host;
        const entryViewer = (entry.viewer ?? viewers[viewerKey])?.trim().toLowerCase();
        if (entryViewer && coveredViewers.has(entryViewer)) continue;
      }
    }
    const key = pullRequestListKey(entry);
    const held = unique.get(key);
    if (!held || (!reachable(held) && reachable(entry))) unique.set(key, entry);
  }
  return [...unique.values()].sort((a, b) =>
    controls.sort === "created"
      ? compareTimestamps(b.createdAt, a.createdAt)
      : controls.sort === "oldest"
        ? compareTimestamps(a.updatedAt, b.updatedAt)
        : compareTimestamps(b.updatedAt, a.updatedAt),
  );
}

export function pullRequestListReviewStatus(
  entry: Pick<PullRequestListEntry, "reviewDecision" | "viewerReviewRequested">,
  resolve: MessageResolver = m,
) {
  if (entry.reviewDecision === "changes-requested")
    return {
      label: resolve(msg("Changes", { $context: "review status badge: changes requested" })),
      accessibleLabel: resolve(msg("Changes requested")),
      icon: "person.fill.xmark",
      tint: "accent-danger-foreground",
    } as const;
  if (entry.reviewDecision === "approved")
    return {
      label: resolve(msg("Approved", { $context: "review status badge" })),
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
      label: resolve(msg("Review", { $context: "review status badge: review required" })),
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
    msg(
      "{additions, plural, one {{additions} addition} other {{additions} additions}}, {deletions, plural, one {{deletions} deletion} other {{deletions} deletions}}",
      { additions: entry.additions, deletions: entry.deletions },
    ),
  );
}

export function pullRequestLabelColor(color: string | null) {
  const hex = color?.replace(/^#/, "");
  return hex && /^[\da-f]{6}$/i.test(hex) ? `#${hex}` : null;
}
