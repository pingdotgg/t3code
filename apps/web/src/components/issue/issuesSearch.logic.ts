import { pullRequestFilterProjects } from "@t3tools/client-runtime/pull-request-project-filter";
import type { HeldIssuePage } from "@t3tools/client-runtime/issue-list";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  type EnvironmentId,
  type IssueListInput,
  type ProjectId,
} from "@t3tools/contracts";
import type { IssueListTarget } from "@t3tools/client-runtime/state/issues";

import { boundIssueFilterText } from "./issueListPreferences";
import type { IssueSource } from "./issueListPreferences";
import type { IssuesSearch } from "./IssuesPage";

// The router reads a bare `key=42` as a number.
const bounded = (value: unknown): string | undefined => {
  const text = typeof value === "number" ? String(value) : value;
  const trimmed = typeof text === "string" ? text.trim() : "";
  return trimmed ? boundIssueFilterText(trimmed) || undefined : undefined;
};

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

// Only the kinds the source toggle lists; `all` is its own sentinel, not a source.
const SOURCE_KINDS = new Set(["github", "linear", "jira"]);
const issueSource = (raw: unknown): IssueSource | undefined => {
  const kind = bounded(raw);
  return kind !== undefined && SOURCE_KINDS.has(kind) ? (kind as IssueSource) : undefined;
};

// Every optional key is an own key, even when undefined: the router lays these over the parent
// route's unvalidated search, where a key left out would keep its raw value.
export const issuesSearchFromUrl = (raw: Record<string, unknown>): IssuesSearch => ({
  who:
    raw.who === "assigned" || raw.who === "authored" || raw.who === "mentioned" ? raw.who : "all",
  status: raw.status === "closed" || raw.status === "all" ? raw.status : "open",
  hideProjects: projectPairs(raw.hideProjects),
  host: bounded(raw.host),
  source: issueSource(raw.source),
  q: bounded(raw.q),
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
 * One held page narrowed to the chosen source, host, and visible projects. An error names the
 * tracker that failed; an older server omits it, and a missing `scopes` says nothing either, so
 * both keep the error rather than hide a failure.
 */
export function filterIssuePage(
  page: HeldIssuePage,
  chosen: {
    readonly environmentId: EnvironmentId;
    readonly source?: IssueSource | undefined;
    readonly host?: string | undefined;
    readonly hiddenProjects: ReadonlySet<string>;
  },
): HeldIssuePage {
  const source = chosen.source;
  const host = chosen.host?.toLowerCase();
  const hidden = chosen.hiddenProjects;
  const key = (projectId: ProjectId) =>
    projectKey({ environmentId: chosen.environmentId, id: projectId });
  const errorShown = (error: HeldIssuePage["errors"][number]) =>
    (source === undefined ||
      error.tracker === source ||
      (error.tracker === undefined &&
        (page.answer.scopes === undefined ||
          page.answer.scopes.some(
            (scope) => scope.projectId === error.projectId && scope.tracker === source,
          )))) &&
    !hidden.has(key(error.projectId));
  return {
    ...page,
    entries: page.entries.filter(
      (entry) =>
        (source === undefined || entry.tracker === source) && !hidden.has(key(entry.projectId)),
    ),
    errors: page.errors.filter(errorShown),
    answer: {
      ...page.answer,
      scopes: page.answer.scopes?.filter(
        (scope) =>
          (source === undefined || scope.tracker === source) && !hidden.has(key(scope.projectId)),
      ),
      trackers:
        source === undefined && host === undefined
          ? page.answer.trackers
          : page.answer.trackers.filter(
              (tracker) =>
                (source === undefined || tracker.tracker === source) &&
                (host === undefined || tracker.host.toLowerCase() === host),
            ),
    },
  };
}

/**
 * True when a source or host filter is on although the listing named trackers, so an empty list
 * means the filters excluded every tracker, not that no tracker is connected.
 */
export function issuesFiltersExcludeEveryTracker(
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  chosen: {
    readonly source?: IssueSource | undefined;
    readonly host?: string | undefined;
  },
): boolean {
  return (
    (chosen.source !== undefined || chosen.host !== undefined) &&
    [...held.values()].some((page) => page.answer.trackers.length > 0)
  );
}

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
