import * as Router from "effect/ui/Router";
import {
  applyPullRequestFilterChange,
  parsePullRequestQuery,
  pullRequestMenuFilters,
} from "@t3tools/client-runtime/pull-request-query";
import { sortPullRequestsByRecency } from "@t3tools/client-runtime/pull-request-list-merge";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";
import {
  PullRequestInvolvement as Involvement,
  PullRequestListState,
  resolvePullRequestAuthorFilter,
  type PullRequestInvolvement,
  type PullRequestListFilters,
  type PullRequestProviderSummary,
} from "@t3tools/contracts/pullRequest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import type * as SourceControlApi from "../../services/SourceControlApi.ts";
import { sortPullRequestGroups } from "./listSort.ts";
import {
  listFilters,
  type ListArgs,
  type ListPage,
  type Partitions,
} from "./pullRequestListQueries.ts";
import { pullRequestRefKey, type PullRequestRefArgs } from "./pullRequestRef.ts";
import {
  ChecksFilter,
  DraftFilter,
  ReviewFilter,
  type PullRequestsSearch,
} from "./pullRequestsRoute.ts";

const decodeProjectId = Schema.decodeOption(ProjectId);
const decodeEnvironmentId = Schema.decodeOption(EnvironmentId);

export interface PullRequestEnvironmentLike {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId>;
}

export type SearchPatch = Router.SearchPatch<{ readonly search: PullRequestsSearch }>;

/** The host reads a search asks for. The typed query goes in as typed; the query entry debounces it. */
export function listArgsOf(
  search: PullRequestsSearch,
  environments: ReadonlyArray<PullRequestEnvironmentLike>,
): ListArgs {
  const server = search.environmentId ?? null;
  return {
    state: search.state,
    involvement: search.involvement,
    draft: search.draft,
    review: search.review,
    checks: search.checks,
    author: search.author ?? "",
    labels: search.labels ?? [],
    projectId: search.projectId ?? null,
    host: search.host ?? "",
    query: (search.q ?? "").trim(),
    server,
    serverProjects:
      server === null
        ? []
        : (environments.find((environment) => environment.environmentId === server)?.projectIds ??
          []),
    connected: server === null ? environments.map((environment) => environment.environmentId) : [],
  };
}

/** The pull request the search has open, or null. */
export function selectedOf(search: PullRequestsSearch): PullRequestRefArgs | null {
  return search.repository !== undefined &&
    search.number !== undefined &&
    search.selectedEnvironmentId !== undefined &&
    search.selectedProjectId !== undefined
    ? {
        environmentId: search.selectedEnvironmentId,
        projectId: search.selectedProjectId,
        host: search.selectedHost ?? "",
        repository: search.repository,
        number: search.number,
      }
    : null;
}

export const selectPatch = (ref: PullRequestRefArgs | null): SearchPatch => ({
  repository: ref?.repository,
  number: ref?.number,
  selectedEnvironmentId: ref?.environmentId,
  selectedProjectId: ref?.projectId,
  selectedHost: ref === null || ref.host === "" ? undefined : ref.host,
});

const isState = Schema.is(PullRequestListState);
const isInvolvement = Schema.is(Involvement);
const isDraft = Schema.is(DraftFilter);
const isReview = Schema.is(ReviewFilter);
const isChecks = Schema.is(ChecksFilter);

/** The search patch a menu pick asks for, or null when the pick changes nothing. */
export function pickFilter(
  group: string,
  value: string,
  search?: PullRequestsSearch,
): SearchPatch | null {
  const all = value === "all";
  switch (group) {
    case "state":
      return isState(value) ? { state: value } : null;
    case "involvement":
      return isInvolvement(value) ? { involvement: value } : null;
    case "draft":
    case "review":
    case "checks": {
      const valid =
        group === "draft" ? isDraft(value) : group === "review" ? isReview(value) : isChecks(value);
      if (!valid) return null;
      return search === undefined
        ? { [group]: value }
        : pickMenuQualifier(search, group, all ? undefined : value);
    }
    case "author": {
      const author = value.length === 0 ? undefined : value;
      return search === undefined ? { author } : pickMenuQualifier(search, "author", author);
    }
    case "host":
      return { host: all ? undefined : value };
    // The menus' values are the filter options' ids, as plain strings.
    case "project":
      return { projectId: all ? undefined : Option.getOrUndefined(decodeProjectId(value)) };
    case "server":
      return {
        environmentId: all ? undefined : Option.getOrUndefined(decodeEnvironmentId(value)),
        projectId: undefined,
        ...selectPatch(null),
      };
    default:
      return null;
  }
}

/** The menu's own radio values, as apps/web's menuFilters. */
function menuFiltersOf(search: PullRequestsSearch): PullRequestListFilters {
  return {
    ...(search.draft === "all" ? {} : { draft: search.draft }),
    ...(search.review === "all" ? {} : { review: search.review }),
    ...(search.checks === "all" ? {} : { checks: search.checks }),
    ...(search.author === undefined ? {} : { author: search.author }),
  };
}

/** apps/web's pullRequestMenuFilters: the menu shows a typed qualifier in place of its value. */
export function shownMenuFilters(search: PullRequestsSearch) {
  const shown = pullRequestMenuFilters(
    parsePullRequestQuery(search.q ?? "").filters,
    menuFiltersOf(search),
  );
  return {
    draft: shown.draft ?? "all",
    review: shown.review ?? "all",
    checks: shown.checks ?? "all",
    author: shown.author,
  } as const;
}

/**
 * apps/web's applyPullRequestFilterChange: picking another value for a radio qualifier takes the
 * typed one out of the query, which would otherwise keep outranking the menu.
 */
function pickMenuQualifier(
  search: PullRequestsSearch,
  key: "draft" | "review" | "checks" | "author",
  value: string | undefined,
): SearchPatch {
  const menu = menuFiltersOf(search);
  const typed = search.q ?? "";
  const { query, filters } = applyPullRequestFilterChange(typed, menu, {
    ...menu,
    [key]: value,
  } as PullRequestListFilters);
  return {
    ...(query === typed ? {} : { q: query.length === 0 ? undefined : query }),
    draft: filters.draft ?? "all",
    review: filters.review ?? "all",
    checks: filters.checks ?? "all",
    author: filters.author,
  };
}

/** Every filter back to its default but the state, as apps/web's "Clear filters". */
export const CLEAR_FILTERS: SearchPatch = {
  involvement: undefined,
  draft: undefined,
  review: undefined,
  checks: undefined,
  author: undefined,
  labels: undefined,
  projectId: undefined,
  host: undefined,
  environmentId: undefined,
  q: undefined,
};

/** apps/web's label pick: toggles one label, keeping at most 10. */
export function toggleLabel(search: PullRequestsSearch, label: string): SearchPatch {
  const current = search.labels ?? [];
  const key = label.toLowerCase();
  const next = current.some((name) => name.toLowerCase() === key)
    ? current.filter((name) => name.toLowerCase() !== key)
    : [...current, label].slice(0, 10);
  return { labels: next.length === 0 ? undefined : next };
}

/** A server choice the menu hides (one environment) doesn't count toward the Filters badge. */
export const activeFilterCount = (search: PullRequestsSearch, showsServerFilter: boolean) =>
  [
    search.state !== "open",
    search.involvement !== "all",
    search.draft !== "all",
    search.review !== "all",
    search.checks !== "all",
    search.author !== undefined,
    (search.labels ?? []).length > 0,
    search.projectId !== undefined,
    search.host !== undefined,
    showsServerFilter && search.environmentId !== undefined,
  ].filter(Boolean).length;

/** apps/web's pullRequestEntryViewer: the row's machine's viewer on its host. */
function viewerFor(
  entry: SourceControlApi.ListedPullRequest,
  viewers: Record<string, string>,
): string | null {
  return (
    (viewers[`${entry.environmentId} ${entry.host}`] ?? viewers[entry.host])?.toLowerCase() ?? null
  );
}

function matchesLocalFilters(
  entry: SourceControlApi.ListedPullRequest,
  filters: PullRequestListFilters,
  viewer: string | null,
): boolean {
  const labels = entry.labels.map((label) => label.name.trim().toLowerCase());
  const holds = (label: string) => labels.includes(label.trim().toLowerCase());
  return (
    (filters.draft === undefined || entry.isDraft === (filters.draft === "only")) &&
    (filters.review === undefined ||
      (filters.review === "none"
        ? entry.reviewDecision === undefined
        : entry.reviewDecision === filters.review)) &&
    (filters.checks === undefined ||
      entry.checksState === undefined ||
      entry.checksState === filters.checks) &&
    (filters.labels === undefined || filters.labels.every((group) => group.some(holds))) &&
    (filters.excludedLabels === undefined || !filters.excludedLabels.some(holds)) &&
    (filters.author === undefined ||
      entry.author?.login.toLowerCase() ===
        resolvePullRequestAuthorFilter(filters.author, viewer).toLowerCase())
  );
}

/**
 * apps/web's author and label submenu search. Folding alone composes a stored "café" into
 * "café", which "cafe" no longer reaches, so the plain text is tried too.
 */
export function filterQueryMatcher(query: string): (value: string) => boolean {
  const plain = query.trim().toLowerCase();
  const folded = foldPullRequestCompletionSearch(query.trim());
  return (value) =>
    value.toLowerCase().includes(plain) || foldPullRequestCompletionSearch(value).includes(folded);
}

/** apps/web's matchesPullRequestQuery: every word, ignoring case and accents. */
function matchesText(entry: SourceControlApi.ListedPullRequest, text: string): boolean {
  const query = foldPullRequestCompletionSearch(text.trim());
  if (query.length === 0) return true;
  const haystack = foldPullRequestCompletionSearch(
    `#${entry.number} ${entry.title} ${entry.repository} ${entry.headBranch} ${entry.author?.login ?? ""}`,
  );
  return query.split(/\s+/u).every((term) => haystack.includes(term));
}

/** apps/web's scorePullRequestMatch: a number, then the title, beat the fields a host also searches. */
export function scorePullRequestMatch(
  entry: SourceControlApi.ListedPullRequest,
  query: string,
): number {
  const needle = foldPullRequestCompletionSearch(query.trim());
  if (needle.length === 0) return 0;
  if (String(entry.number) === needle.replace(/^#/u, "")) return 100;
  const title = foldPullRequestCompletionSearch(entry.title);
  const terms = needle.split(/\s+/u).filter((term) => term.length > 0);
  if (title === needle) return 90;
  if (title.includes(needle)) return 80;
  if (terms.length > 1 && terms.every((term) => title.includes(term))) return 70;
  if (foldPullRequestCompletionSearch(entry.headBranch).includes(needle)) return 60;
  if (foldPullRequestCompletionSearch(entry.author?.login ?? "").includes(needle)) return 50;
  if (foldPullRequestCompletionSearch(entry.repository).includes(needle)) return 40;
  if (terms.some((term) => title.includes(term))) return 30;
  return 10;
}

/** apps/web's rankPullRequestMatches: best match first, then the most recently updated. */
export function rankPullRequestMatches(
  entries: ReadonlyArray<SourceControlApi.ListedPullRequest>,
  query: string,
): ReadonlyArray<SourceControlApi.ListedPullRequest> {
  if (query.trim().length === 0) return entries;
  return entries
    .map((entry) => ({
      entry,
      score: scorePullRequestMatch(entry, query),
      // Host UTC offsets make lexical timestamp sorting unsafe.
      updatedAt: Date.parse(entry.updatedAt) || 0,
    }))
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
    .map(({ entry }) => entry);
}

const GROUP_LABEL = {
  authored: msg("Authored"),
  reviewRequested: msg("Review requested"),
  others: msg("Others"),
} as const;

export interface ListGroup {
  readonly key: "authored" | "reviewRequested" | "others";
  readonly label: string;
  readonly entries: ReadonlyArray<SourceControlApi.ListedPullRequest>;
}

/** apps/web's partitionPullRequestsWithPriority: rows matched by URL, the main page's copy wins. */
function partitionEntries(
  entries: ReadonlyArray<SourceControlApi.ListedPullRequest>,
  authored: ReadonlyArray<SourceControlApi.ListedPullRequest>,
  reviewing: ReadonlyArray<SourceControlApi.ListedPullRequest>,
): ReadonlyArray<ListGroup> {
  const authoredByUrl = new Map(authored.map((entry) => [entry.url, entry]));
  const reviewByUrl = new Map(
    reviewing.flatMap((entry) =>
      authoredByUrl.has(entry.url) ? [] : [[entry.url, entry] as const],
    ),
  );
  const others: SourceControlApi.ListedPullRequest[] = [];
  for (const entry of entries) {
    if (authoredByUrl.has(entry.url)) authoredByUrl.set(entry.url, entry);
    else if (reviewByUrl.has(entry.url)) reviewByUrl.set(entry.url, entry);
    else others.push(entry);
  }
  const buckets = {
    authored: sortPullRequestsByRecency([...authoredByUrl.values()]),
    reviewRequested: sortPullRequestsByRecency([...reviewByUrl.values()]),
    others,
  };
  return (["authored", "reviewRequested", "others"] as const)
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, label: GROUP_LABEL[key], entries: buckets[key] }));
}

function groupEntries(
  entries: ReadonlyArray<SourceControlApi.ListedPullRequest>,
  viewers: Record<string, string>,
  involvement: PullRequestInvolvement,
): ReadonlyArray<ListGroup> {
  if (involvement !== "all") return [{ key: "others", label: "", entries }];
  const buckets = {
    authored: [] as SourceControlApi.ListedPullRequest[],
    reviewRequested: [] as SourceControlApi.ListedPullRequest[],
    others: [] as SourceControlApi.ListedPullRequest[],
  };
  for (const entry of entries) {
    const viewer = viewerFor(entry, viewers);
    if (viewer !== null && entry.author?.login.toLowerCase() === viewer)
      buckets.authored.push(entry);
    else if (entry.viewerReviewRequested) buckets.reviewRequested.push(entry);
    else buckets.others.push(entry);
  }
  const groups = (["authored", "reviewRequested", "others"] as const)
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, label: GROUP_LABEL[key], entries: buckets[key] }));
  return groups.length === 1 && groups[0]?.key === "others"
    ? [{ key: "others", label: "", entries }]
    : groups;
}

/** What the held pages say about the list as a whole. */
export interface ListData {
  readonly entries: ReadonlyArray<SourceControlApi.ListedPullRequest>;
  readonly partitions: Partitions | null;
  readonly viewers: Record<string, string>;
  readonly providers: ReadonlyArray<PullRequestProviderSummary>;
  readonly refinedProjects: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
  readonly failed: SourceControlApi.ListReadFailure | null;
  readonly waiting: ReadonlyArray<SourceControlApi.ListReadWaiting>;
  readonly truncated: boolean;
}

export const EMPTY_LIST: ListData = {
  entries: [],
  partitions: null,
  viewers: {},
  providers: [],
  refinedProjects: [],
  errors: [],
  failed: null,
  waiting: [],
  truncated: false,
};

export interface ExpectedHost {
  readonly host: string;
  readonly kind: string;
  /** `projectRefKey`s of the projects whose remotes point at this host. */
  readonly projectKeys: ReadonlyArray<string>;
}

/**
 * apps/web's host menu entries. A list narrowed to one host answers for that host alone, so the
 * projects' other hosts stay offered, except those the hosts resolved to another (an SSH alias).
 */
export function pullRequestHostEntries(
  data: Pick<ListData, "providers" | "refinedProjects">,
  expected: ReadonlyArray<ExpectedHost>,
  host: string | undefined,
): ReadonlyArray<{ readonly host: string; readonly kind: string }> {
  if (host === undefined) return data.providers.length > 0 ? data.providers : expected;
  const answered = new Map(data.providers.map((entry) => [entry.host.toLowerCase(), entry]));
  const refined = new Set(data.refinedProjects);
  const offered = new Set(expected.map((entry) => entry.host.toLowerCase()));
  return [
    ...expected.flatMap(
      (entry): ReadonlyArray<{ readonly host: string; readonly kind: string }> => {
        const answer = answered.get(entry.host.toLowerCase());
        if (answer !== undefined) return [answer];
        const resolved =
          entry.projectKeys.length > 0 && entry.projectKeys.every((key) => refined.has(key));
        return resolved ? [] : [entry];
      },
    ),
    ...data.providers.filter((entry) => !offered.has(entry.host.toLowerCase())),
  ];
}

/** Joins the held pages, with each row's line counts and the detail panel's newer state applied. */
export function listDataOf(
  pages: ReadonlyArray<ListPage>,
  entries: ReadonlyArray<SourceControlApi.ListedPullRequest>,
  partitions: Partitions | null,
  patch: (entry: SourceControlApi.ListedPullRequest) => SourceControlApi.ListedPullRequest,
): ListData {
  const first = pages[0];
  const last = pages.at(-1);
  return {
    entries: entries.map(patch),
    partitions:
      partitions === null
        ? null
        : {
            authored: partitions.authored.map(patch),
            reviewing: partitions.reviewing.map(patch),
          },
    viewers: Object.assign({}, ...pages.map((page) => page.viewers)),
    providers: first?.providers ?? [],
    refinedProjects: pages.flatMap((page) => page.refinedProjects ?? []),
    errors: pages.flatMap((page) => page.errors),
    failed: pages.find((page) => page.failed !== undefined)?.failed ?? null,
    waiting: pages.flatMap((page) => page.waiting ?? []),
    truncated: last?.truncated ?? false,
  };
}

/** The rows the list shows, grouped and in reading order; keyboard navigation walks this. */
export function visibleGroups(
  data: ListData,
  search: PullRequestsSearch,
  args: ListArgs,
  /** The rows answer the typed query; rows held from another query match it here instead. */
  answered: boolean,
  /**
   * The text-free rows already loaded. apps/web adds those a partial word matches here, which a
   * host's whole-word search can miss, after the host's ranked answer.
   */
  baseline: ReadonlyArray<SourceControlApi.ListedPullRequest> = [],
): {
  readonly groups: ReadonlyArray<ListGroup>;
  readonly ordered: ReadonlyArray<SourceControlApi.ListedPullRequest>;
} {
  // The typed query filters at once; the host search follows once it settles.
  const typed = { ...args, query: search.q ?? "" };
  const parsed = parsePullRequestQuery(typed.query);
  const localFilters = listFilters(typed);
  const searchingHosts = new Set(
    data.providers.flatMap((provider) => (provider.searchesOnHost ? [provider.host] : [])),
  );
  const narrowed = (entry: SourceControlApi.ListedPullRequest) =>
    (search.state === "all" || entry.state === search.state) &&
    matchesLocalFilters(entry, localFilters, viewerFor(entry, data.viewers));
  const shown = (entry: SourceControlApi.ListedPullRequest) =>
    narrowed(entry) &&
    ((answered && searchingHosts.has(entry.host)) || matchesText(entry, parsed.text));
  const matched = rankPullRequestMatches(data.entries.filter(shown), parsed.text);
  const listed = new Set(matched.map(pullRequestRefKey));
  // The baseline was read without typed qualifiers, and rows cannot be checked for `checks:`.
  const missed =
    parsed.text.length === 0 || parsed.filters.checks !== undefined
      ? []
      : baseline.filter(
          (entry) =>
            !listed.has(pullRequestRefKey(entry)) &&
            narrowed(entry) &&
            matchesText(entry, parsed.text),
        );
  const visible =
    missed.length === 0 ? matched : [...matched, ...rankPullRequestMatches(missed, parsed.text)];
  const partitions = search.involvement === "all" ? data.partitions : null;
  const groups = sortPullRequestGroups(
    partitions === null
      ? groupEntries(visible, data.viewers, search.involvement)
      : partitionEntries(
          visible,
          partitions.authored.filter(shown),
          partitions.reviewing.filter(shown),
        ),
    search.sort,
    parsed.text,
    search.involvement,
  );
  return { groups, ordered: groups.flatMap((group) => group.entries) };
}

export interface AuthorFacet {
  readonly login: string;
  readonly avatarUrl: string | null;
  readonly count: number;
  readonly mergedCount: number;
}

export interface LabelFacet {
  readonly name: string;
  readonly color: string | null;
  readonly count: number;
}

const facetKey = (value: string | null | undefined) => {
  const trimmed = value?.trim().toLowerCase() ?? "";
  return trimmed.length > 0 ? trimmed : null;
};

/** apps/web's pullRequestLabelColor: a six-digit hex, else no color. */
export function labelColor(color: string | null): string | null {
  const hex = color?.trim().replace(/^#/, "") ?? "";
  return /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex}` : null;
}

/** apps/web's collectPullRequestListFacets: the loaded rows' authors and labels, busiest first. */
export function collectFacets(
  entries: ReadonlyArray<SourceControlApi.ListedPullRequest>,
  state: PullRequestListState,
): { readonly authors: ReadonlyArray<AuthorFacet>; readonly labels: ReadonlyArray<LabelFacet> } {
  const authors = new Map<string, AuthorFacet>();
  const labels = new Map<string, LabelFacet>();
  const unique = new Map(entries.map((entry) => [entry.url, entry]));
  for (const entry of unique.values()) {
    const inState = state === "all" || entry.state === state;
    const author = facetKey(entry.author?.login);
    if (entry.author !== null && author !== null) {
      const held = authors.get(author);
      authors.set(author, {
        login: held?.login ?? entry.author.login,
        avatarUrl: held?.avatarUrl ?? entry.author.avatarUrl,
        count: (held?.count ?? 0) + Number(inState),
        mergedCount: (held?.mergedCount ?? 0) + Number(entry.state === "merged"),
      });
    }
    if (!inState) continue;
    for (const label of entry.labels) {
      const key = facetKey(label.name);
      if (key === null) continue;
      const held = labels.get(key);
      labels.set(key, {
        name: held?.name ?? label.name,
        color: held?.color ?? label.color,
        count: (held?.count ?? 0) + 1,
      });
    }
  }
  return {
    authors: [...authors.values()]
      .filter((author) => author.count > 0)
      .toSorted(
        (left, right) =>
          right.mergedCount - left.mergedCount ||
          right.count - left.count ||
          left.login.localeCompare(right.login),
      ),
    labels: [...labels.values()].toSorted(
      (left, right) => right.count - left.count || left.name.localeCompare(right.name),
    ),
  };
}
