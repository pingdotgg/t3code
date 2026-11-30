import { pullRequestFilterProjects } from "@t3tools/client-runtime/pull-request-project-filter";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { HeldIssuePage } from "@t3tools/client-runtime/issue-list";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  ISSUE_LIST_RAW_QUERY_MAX_LENGTH,
  issueRawQuerySortQualifier,
  stripIssueRawQueryQuotes,
  type EnvironmentId,
  type IssueListInput,
  type IssueTrackerSummary,
  type ProjectId,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import type { IssueListTarget } from "@t3tools/client-runtime/state/issues";

import type { IssuesSearch } from "./IssuesPage";
import type { GitHubQueryAutocompleteContext } from "./issueRawQuerySyntax";

// The router reads a bare `key=42` as a number.
const bounded = (value: unknown, max = 200): string | undefined => {
  const text = typeof value === "number" ? String(value) : value;
  const trimmed = typeof text === "string" ? text.trim() : "";
  return trimmed ? trimmed.slice(0, splitsSurrogatePair(trimmed, max) ? max - 1 : max) : undefined;
};

const GITHUB_QUALIFIER_KEYS =
  "is|state|type|user|org|repo|archived|author|assignee|mentions|involves|commenter|label|milestone|no|sort|created|updated|closed|comments|interactions|reactions|in|linked|reason";

const GITHUB_QUERY_QUALIFIER = new RegExp(`(?:^|\\s)-?(?:${GITHUB_QUALIFIER_KEYS}):\\S`, "i");

const INCOMPLETE_QUALIFIER = new RegExp(
  `(?:^|[\\s(])-?(?:${GITHUB_QUALIFIER_KEYS}):(?=[\\s)]|$)`,
  "i",
);

/** Whether a search string uses GitHub issue search qualifiers rather than plain keywords. */
export function looksLikeGitHubIssueQuery(value: string): boolean {
  return GITHUB_QUERY_QUALIFIER.test(value);
}

/** Whether a raw GitHub query specifies its own `sort:` qualifier. */
export function hasExplicitIssueSort(rawQuery: string): boolean {
  return issueRawQuerySortQualifier(rawQuery) !== null;
}

/** Whether a draft raw query still contains an unfinished `qualifier:` with no value. */
export function isIncompleteRawQuery(value: string): boolean {
  return INCOMPLETE_QUALIFIER.test(stripIssueRawQueryQuotes(value));
}

/** Drops a remembered host filter when entering raw query mode if that host lacks raw queries. */
export function rawQueryCompatibleHost(
  host: string | undefined,
  trackers: ReadonlyArray<Pick<IssueTrackerSummary, "host" | "capabilities">>,
): string | undefined {
  if (!host) return undefined;
  const normalized = host.toLowerCase();
  const matching = trackers.filter((tracker) => tracker.host.toLowerCase() === normalized);
  if (matching.length === 0) return host;
  return matching.some((tracker) => tracker.capabilities?.rawQuery === true) ? host : undefined;
}

const labels = (raw: unknown): ReadonlyArray<string> | undefined => {
  const names = (Array.isArray(raw) ? raw : [raw]).flatMap((name) => bounded(name) ?? []);
  return names.length === 0 ? undefined : names.slice(0, 20);
};

const projectPairs = (raw: unknown): IssuesSearch["hideProjects"] => {
  const pairs = (Array.isArray(raw) ? raw : []).flatMap((pair) => {
    const environmentId = Array.isArray(pair) ? bounded(pair[0]) : undefined;
    const projectId = Array.isArray(pair) ? bounded(pair[1]) : undefined;
    return environmentId && projectId
      ? [[environmentId as EnvironmentId, projectId as ProjectId] as const]
      : [];
  });
  return pairs.length === 0 ? undefined : pairs.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS);
};

// Every optional key is an own key, even when undefined: the router lays these over the parent
// route's unvalidated search, where a key left out would keep its raw value.
export const issuesSearchFromUrl = (raw: Record<string, unknown>): IssuesSearch => ({
  who:
    raw.who === "assigned" || raw.who === "authored" || raw.who === "mentioned" ? raw.who : "all",
  status: raw.status === "closed" || raw.status === "all" ? raw.status : "open",
  hideProjects: projectPairs(raw.hideProjects),
  host: bounded(raw.host),
  q: bounded(raw.q),
  rawQuery: bounded(raw.rawQuery, ISSUE_LIST_RAW_QUERY_MAX_LENGTH),
  label: labels(raw.label),
  assignee: bounded(raw.assignee),
  order: raw.order === "created" ? "created" : undefined,
  selectedEnvironmentId: bounded(raw.selectedEnvironmentId) as EnvironmentId | undefined,
  selectedProjectId: bounded(raw.selectedProjectId) as ProjectId | undefined,
  selectedHost: bounded(raw.selectedHost),
  tracker: bounded(raw.tracker),
  scope: bounded(raw.scope),
  key: bounded(raw.key),
});

/**
 * One choice per project: projects on one repository can read different Linear teams. Scratch
 * projects stay, since Settings can bind one to a Linear team.
 */
export const issueFilterProjects = (
  projects: ReadonlyArray<EnvironmentProject>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
) =>
  pullRequestFilterProjects(
    projects.map((project) => ({ ...project, repositoryIdentity: null })),
    environmentLabels,
  );

/** The same key as `pullRequestProjectKey`. */
const projectKey = (project: { readonly id: ProjectId; readonly environmentId: EnvironmentId }) =>
  JSON.stringify([project.environmentId, project.id]);

export const issueProjectKeys = (pairs: IssuesSearch["hideProjects"]): ReadonlySet<string> =>
  new Set((pairs ?? []).map((pair) => JSON.stringify(pair)));

/**
 * Each environment leaves out its hidden projects, named from the saved pairs so a listing sent
 * before the project list loads still leaves them out. One with every project hidden is not read.
 * Rows past the request limit are hidden on the client.
 */
export function issueListTargets(
  environmentIds: ReadonlyArray<EnvironmentId>,
  projects: ReadonlyArray<{ readonly id: ProjectId; readonly environmentId: EnvironmentId }>,
  hidden: IssuesSearch["hideProjects"],
  input: IssueListInput,
): ReadonlyArray<IssueListTarget> {
  if (input.rawQuery) {
    return environmentIds.map((environmentId) => ({ environmentId, input }));
  }
  const keys = issueProjectKeys(hidden);
  return environmentIds.flatMap((environmentId) => {
    const own = projects.filter((project) => project.environmentId === environmentId);
    if (own.length > 0 && own.every((project) => keys.has(projectKey(project)))) return [];
    const excludeProjectIds = (
      own.length > 0
        ? own.filter((project) => keys.has(projectKey(project))).map((project) => project.id)
        : (hidden ?? [])
            .filter(([environment]) => environment === environmentId)
            .map(([, projectId]) => projectId)
    ).slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS);
    return [
      {
        environmentId,
        input: excludeProjectIds.length ? { ...input, excludeProjectIds } : input,
      },
    ];
  });
}

/** The lowercased hosts of the projects' GitHub issues, known without listing them. */
export function gitHubIssueHosts(
  projects: ReadonlyArray<Pick<EnvironmentProject, "repositoryIdentity">>,
): ReadonlySet<string> {
  return new Set(
    projects.flatMap((project) =>
      sourceControlClients
        .issueBindings(project.repositoryIdentity)
        .filter((binding) => binding.tracker === "github")
        .map((binding) => binding.host.toLowerCase()),
    ),
  );
}

/** Collects GitHub repos, owners, users, and labels already known to the page for query autocomplete. */
export function buildGitHubAutocompleteContext(
  projects: ReadonlyArray<EnvironmentProject>,
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
): GitHubQueryAutocompleteContext {
  const repos: string[] = [];
  const owners: string[] = [];
  const users: string[] = [];
  const labels: Array<{ readonly name: string; readonly color: string | null }> = [];

  const pushRepo = (scope: string) => {
    const trimmed = scope.trim();
    if (!trimmed.includes("/")) return;
    repos.push(trimmed);
    const owner = trimmed.slice(0, trimmed.indexOf("/")).trim();
    if (owner) owners.push(owner);
  };

  for (const project of projects) {
    for (const binding of sourceControlClients.issueBindings(project.repositoryIdentity)) {
      if (binding.tracker === "github") pushRepo(binding.scope);
    }
  }

  for (const page of held.values()) {
    for (const viewer of Object.values(page.answer.viewers)) {
      if (viewer) users.push(viewer);
    }
    for (const entry of page.entries) {
      if (String(entry.tracker) !== "github") continue;
      pushRepo(entry.scope);
      if (entry.author?.login) users.push(entry.author.login);
      for (const assignee of entry.assignees) users.push(assignee.login);
      for (const label of entry.labels) labels.push(label);
    }
  }

  return { repos, owners, users, labels };
}

/** Merges previously seen GitHub autocomplete entries with the current page's so loading stays populated. */
export function mergeGitHubAutocompleteContext(
  previous: GitHubQueryAutocompleteContext,
  current: GitHubQueryAutocompleteContext,
): GitHubQueryAutocompleteContext {
  // Runs on every keystroke: without this, the remembered lists would grow each time.
  const unique = <A>(items: ReadonlyArray<A>, key: (item: A) => string) => {
    const byKey = new Map<string, A>();
    for (const item of items) {
      const id = key(item).trim().toLowerCase();
      if (!byKey.has(id)) byKey.set(id, item);
    }
    return [...byKey.values()];
  };
  const name = (value: string) => value;
  return {
    repos: unique([...current.repos, ...previous.repos], name),
    owners: unique([...current.owners, ...previous.owners], name),
    users: unique([...current.users, ...previous.users], name),
    labels: unique([...current.labels, ...previous.labels], (label) => label.name),
  };
}

/** What the query input shows while the URL catches up with typing. */
export interface RawQueryDraft {
  readonly text: string;
  /** The URL's query once every navigation of this draft has settled. */
  readonly target: string | undefined;
  /** Queries the URL may still pass through on its way to `target`. */
  readonly pending: ReadonlyArray<string | undefined>;
}

/** Whether the URL's query is one this draft put there, rather than a later navigation's. */
export function isRawQueryDraftActive(
  draft: RawQueryDraft | null,
  current: string | undefined,
): draft is RawQueryDraft {
  return draft !== null && (draft.target === current || draft.pending.includes(current));
}

/** The next draft after typing `text`; `"keep"` leaves the URL heading where it already was. */
export function nextRawQueryDraft(
  draft: RawQueryDraft | null,
  current: string | undefined,
  text: string,
  commit: { readonly target: string | undefined } | "keep",
): RawQueryDraft {
  const active = isRawQueryDraftActive(draft, current) ? draft : null;
  const heading = active === null ? current : active.target;
  const target = commit === "keep" ? heading : commit.target;
  const passing = [...(active?.pending ?? []), current, heading];
  return {
    text,
    target,
    pending: current === target ? [] : [...new Set(passing)].filter((query) => query !== target),
  };
}

/** Once the URL reaches the target or navigates elsewhere, stale drafts must clear. */
export function settleRawQueryDraft(
  draft: RawQueryDraft | null,
  current: string | undefined,
): RawQueryDraft | null {
  if (draft === null || !isRawQueryDraftActive(draft, current)) return null;
  return draft.pending.length > 0 && draft.target === current ? { ...draft, pending: [] } : draft;
}
