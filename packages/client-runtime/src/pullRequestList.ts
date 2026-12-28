import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestInvolvement,
  PullRequestListFilters,
  PullRequestListState,
  resolvePullRequestAuthorFilter,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
} from "@t3tools/contracts/pullRequest";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";
import * as Schema from "effect/Schema";

import { pullRequestFilterProjects } from "./pullRequestProjectFilter.ts";
import { combinePullRequestFilters, parsePullRequestQuery } from "./pullRequestQuery.ts";
import { SavedViewIdentity } from "./savedViews.ts";
import { sourceControlClients } from "./sourceControlClients.ts";

/** Newest update first, parsing each row's time once; an unreadable time sorts as 0. */
export function sortByUpdatedAtDesc<T extends Pick<PullRequestListEntry, "updatedAt">>(
  entries: ReadonlyArray<T>,
): Array<T> {
  return entries
    .map((entry) => ({ entry, updatedAtMs: Date.parse(entry.updatedAt) || 0 }))
    .sort((left, right) => right.updatedAtMs - left.updatedAtMs)
    .map(({ entry }) => entry);
}

/** A pull request list's saved filters, per environment scope. */
export const PullRequestListControls = Schema.Struct({
  state: PullRequestListState,
  involvement: PullRequestInvolvement,
  filters: PullRequestListFilters,
  projectId: Schema.optional(Schema.String),
  projectEnvironmentId: Schema.optional(Schema.String),
  sort: Schema.Literals(["updated", "created", "oldest"]),
});
export type PullRequestListControls = typeof PullRequestListControls.Type;

export const PullRequestSavedView = Schema.Struct({
  ...SavedViewIdentity.fields,
  environmentId: Schema.NullOr(Schema.String),
  controls: PullRequestListControls,
  query: Schema.String,
});
export type PullRequestSavedView = typeof PullRequestSavedView.Type;

export const DEFAULT_PR_LIST_CONTROLS: PullRequestListControls = {
  state: "open",
  involvement: "all",
  filters: {},
  sort: "updated",
};

const parseTimestamp = (value: string) => Date.parse(value) || 0;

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

const FILTER_CHOICE_LIMIT = 100;

/**
 * A filter picker's rows: what is picked stays in view, then the loaded rows' values that match,
 * then the host's answers, each once. The host matched its own way (an author's display name, say),
 * so its answers are not narrowed again here.
 */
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
  const colors: Record<string, string> = Object.create(null);
  for (const label of labels) {
    const key = label.name.toLowerCase();
    const color = pullRequestLabelColor(label.color);
    if (color && !(key in colors)) colors[key] = color;
  }
  return colors;
}

export function pullRequestLabelColor(color: string | null) {
  const hex = color?.replace(/^#/, "");
  return hex && /^[\da-f]{6}$/i.test(hex) ? `#${hex}` : null;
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
  const hasLabelFilter =
    (filters.labels !== undefined && filters.labels.length > 0) ||
    (filters.excludedLabels !== undefined && filters.excludedLabels.length > 0);
  const included = filters.labels?.map((group) => group.map(normalize));
  const excluded = filters.excludedLabels?.map(normalize);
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
    if (hasLabelFilter) {
      const labels = new Set(entry.labels.map((label) => normalize(label.name)));
      if (included?.some((group) => !group.some((label) => labels.has(label)))) return false;
      if (excluded?.some((label) => labels.has(label))) return false;
    }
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
  if (unique.size < 2) return [...unique.values()];
  const sortByCreated = controls.sort === "created";
  const direction = controls.sort === "oldest" ? 1 : -1;
  return Array.from(unique.values(), (entry) => ({
    entry,
    timestamp: parseTimestamp(sortByCreated ? entry.createdAt : entry.updatedAt),
  }))
    .sort((a, b) => direction * (a.timestamp - b.timestamp))
    .map(({ entry }) => entry);
}

export type PullRequestSavedViewScope = Pick<
  PullRequestSavedView,
  "environmentId" | "controls" | "query"
>;

export function pullRequestViewMatches(
  view: PullRequestSavedViewScope,
  scope: PullRequestSavedViewScope,
) {
  const key = ({ environmentId, controls, query }: PullRequestSavedViewScope) =>
    JSON.stringify([
      environmentId,
      query.trim(),
      controls.state,
      controls.involvement,
      controls.sort,
      controls.projectId,
      controls.projectEnvironmentId,
      controls.filters.draft,
      controls.filters.review,
      controls.filters.checks,
      controls.filters.author,
      controls.filters.labels
        ?.map((group) => [...group].sort())
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      controls.filters.excludedLabels ? [...controls.filters.excludedLabels].sort() : undefined,
    ]);
  return key(view) === key(scope);
}

/** Whether a list row would draw the same; rows are rebuilt on every answer. */
export function pullRequestListRowsAreEqual(
  previous: PullRequestListEntry & { readonly environmentId?: string },
  next: PullRequestListEntry & { readonly environmentId?: string },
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

export const PR_LIST_PAGE_SIZE = 30;
const PR_LIST_MAX_LIMIT = 500;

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
  return sortByUpdatedAtDesc([...entries.values()]);
}

/** A list's first page (`head`) and the rows of every page loaded after it. */
export interface PullRequestListPages {
  readonly head: PullRequestListResult;
  readonly entries: ReadonlyArray<PullRequestListEntry>;
  readonly nextCursors: PullRequestListResult["nextCursors"];
  readonly truncated: boolean;
  readonly limit: number;
  readonly continued: boolean;
  /** A refreshed head landed on later pages, which it says nothing about: read them again. */
  readonly stale?: boolean;
}

const repositoryOf = (entry: PullRequestListEntry) =>
  `${entry.host.toLowerCase()}:${entry.repository.toLowerCase()}`;

/**
 * The rows a refreshed head leaves standing. Hosts order their lists differently (by update, by
 * creation), but rows that did not change keep their order. So when the head now reaches an
 * unchanged row that used to be on a later page, a row of that repository that the head used to
 * have and no longer has did not slide down: it left the list. Later pages wait for the re-read.
 */
function heldPastPullRequestListHead(
  previous: PullRequestListPages,
  head: ReadonlyArray<PullRequestListEntry>,
) {
  const before = new Set(previous.head.entries.map(pullRequestListKey));
  const held = new Map(previous.entries.map((entry) => [pullRequestListKey(entry), entry]));
  const listed = new Set(head.map(pullRequestListKey));
  const reached = new Set<string>();
  for (const entry of head) {
    const key = pullRequestListKey(entry);
    if (!before.has(key) && held.get(key)?.updatedAt === entry.updatedAt) {
      reached.add(repositoryOf(entry));
    }
  }
  return previous.entries.filter((entry) => {
    const key = pullRequestListKey(entry);
    return listed.has(key) || !before.has(key) || !reached.has(repositoryOf(entry));
  });
}

export function pullRequestListHead(
  previous: PullRequestListPages | null,
  head: PullRequestListResult,
): PullRequestListPages {
  if (previous?.head === head) return previous;
  return previous?.continued
    ? {
        ...previous,
        head,
        entries: mergePullRequestListEntries(
          heldPastPullRequestListHead(previous, head.entries),
          head.entries,
        ),
        stale: true,
      }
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

/** One read of everything loaded, for pages a refreshed head left stale. */
export function reloadPullRequestListInput(
  pages: PullRequestListPages,
  input: PullRequestListInput,
): PullRequestListInput {
  const loaded = Math.ceil(pages.entries.length / PR_LIST_PAGE_SIZE) * PR_LIST_PAGE_SIZE;
  return { ...input, limit: Math.min(Math.max(loaded, PR_LIST_PAGE_SIZE), PR_LIST_MAX_LIMIT) };
}

type ReloadAnswer = Pick<PullRequestListResult, "entries" | "nextCursors" | "truncated">;

/** The server continues each repository under `host repository`, lower-cased here. */
const cursorKeyOf = (entry: PullRequestListEntry) =>
  `${entry.host} ${entry.repository}`.toLowerCase();

/**
 * How far a re-read vouches for what was loaded, per repository: `short` are the repositories it
 * read less far than was loaded and that can still continue, with the cursors that continue them.
 * A cursor that names no listed repository may stand for any of them.
 */
function reloadCoverage(pages: PullRequestListPages, answer: ReloadAnswer) {
  const count = (entries: ReadonlyArray<PullRequestListEntry>) => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      counts.set(cursorKeyOf(entry), (counts.get(cursorKeyOf(entry)) ?? 0) + 1);
    }
    return counts;
  };
  const loaded = count(pages.entries);
  const read = count(answer.entries);
  const cursors = Object.entries(answer.nextCursors).map(
    ([key, cursor]) => [key, cursor, key.toLowerCase()] as const,
  );
  const unnamed = cursors.filter(([, , key]) => !loaded.has(key) && !read.has(key));
  // A host without cursors says only that more follows, which may be any repository's rows.
  const anywhere = unnamed.length > 0 || (answer.truncated && cursors.length === 0);
  const short = new Set<string>();
  for (const [repository, rows] of loaded) {
    if ((read.get(repository) ?? 0) >= rows) continue;
    if (anywhere || cursors.some(([, , key]) => key === repository)) short.add(repository);
  }
  return {
    short,
    cursors: Object.fromEntries(
      cursors.filter(([, , key]) => short.has(key) || unnamed.some(([, , other]) => other === key)),
    ),
    missing: Math.max(
      0,
      ...[...short].map((repository) => loaded.get(repository)! - (read.get(repository) ?? 0)),
    ),
  };
}

/**
 * The read that follows {@link reloadPullRequestListInput} when its answer stopped short of a
 * repository's loaded rows: only those repositories are continued.
 */
export function continuedReloadPullRequestListInput(
  pages: PullRequestListPages,
  answer: ReloadAnswer,
  input: PullRequestListInput,
): PullRequestListInput | null {
  const { short, cursors, missing } = reloadCoverage(pages, answer);
  if (short.size === 0 || Object.keys(cursors).length === 0) return null;
  const limit = Math.ceil(missing / PR_LIST_PAGE_SIZE) * PR_LIST_PAGE_SIZE;
  return { ...input, limit: Math.min(limit, PR_LIST_MAX_LIMIT), cursors };
}

/**
 * The pages after the re-read answered: a row it lacks has left the list, unless the row's
 * repository was read less far than it was loaded and still has more to give.
 */
export function reloadedPullRequestListPages(
  previous: PullRequestListPages,
  answer: ReloadAnswer,
  limit: number,
): PullRequestListPages {
  const listed = new Set(answer.entries.map(pullRequestListKey));
  const { short } = reloadCoverage(previous, answer);
  const { stale: _reloaded, ...pages } = previous;
  return {
    ...pages,
    entries: mergePullRequestListEntries(previous.entries, answer.entries).filter(
      (entry) => listed.has(pullRequestListKey(entry)) || short.has(cursorKeyOf(entry)),
    ),
    nextCursors: answer.nextCursors,
    truncated: answer.truncated,
    limit,
    continued: true,
  };
}

/** Pages whose re-read failed: they stay as they are until the next head. */
export function unreloadedPullRequestListPages(previous: PullRequestListPages) {
  const { stale: _unread, ...pages } = previous;
  return pages;
}
