import { pullRequestFilterProjects } from "@t3tools/client-runtime/pull-request-project-filter";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  AzureDevOpsIssueFilters,
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  type EnvironmentId,
  type IssueListInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import type { IssueListTarget } from "@t3tools/client-runtime/state/issues";

import type { IssuesSearch } from "./IssuesPage";

// The router reads a bare `key=42` as a number.
const bounded = (value: unknown): string | undefined => {
  const text = typeof value === "number" ? String(value) : value;
  const trimmed = typeof text === "string" ? text.trim() : "";
  return trimmed ? trimmed.slice(0, splitsSurrogatePair(trimmed, 200) ? 199 : 200) : undefined;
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

const decodeAzureDevOpsFilters = Schema.decodeUnknownOption(AzureDevOpsIssueFilters);

/** Links and saved preferences from before these filters took several values hold one string. */
export function upgradeAzureDevOpsFilters(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const upgraded: Record<string, unknown> = { ...raw };
  for (const key of ["workItemType", "areaPath"]) {
    if (typeof upgraded[key] === "string") upgraded[key] = [upgraded[key]];
  }
  return upgraded;
}

/** What a board lists until a type is chosen: tasks sit under their story instead. */
export const BOARD_DEFAULT_TYPES = ["User Story", "Bug"] as const;

export function boardTypeFilters(
  filters: AzureDevOpsIssueFilters | undefined,
): AzureDevOpsIssueFilters | undefined {
  if (filters?.workItemType !== undefined) return filters;
  return { ...filters, workItemType: BOARD_DEFAULT_TYPES };
}

const azureDevOpsFilters = (raw: unknown) => {
  const decoded = decodeAzureDevOpsFilters(upgradeAzureDevOpsFilters(raw));
  return decoded._tag === "Some" && Object.keys(decoded.value).length > 0
    ? decoded.value
    : undefined;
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
  label: labels(raw.label),
  assignee: bounded(raw.assignee),
  azureDevOps: azureDevOpsFilters(raw.azureDevOps),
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

/**
 * What "Clear filters" changes: the search text, labels, assignee, work item type and area. The
 * state, whose work, the tracker and the sprint stay, since they say what the board is of. Null
 * when none of those is set, so there is nothing to clear.
 */
export function clearedIssueFilters(
  search: Pick<IssuesSearch, "q" | "label" | "assignee" | "azureDevOps">,
): Pick<IssuesSearch, "q" | "label" | "assignee" | "azureDevOps"> | null {
  const { workItemType, areaPath, involvement, ...kept } = search.azureDevOps ?? {};
  const narrowed =
    Boolean(search.q) ||
    (search.label?.length ?? 0) > 0 ||
    Boolean(search.assignee) ||
    workItemType !== undefined ||
    areaPath !== undefined ||
    involvement !== undefined;
  if (!narrowed) return null;
  return {
    q: undefined,
    label: undefined,
    assignee: undefined,
    azureDevOps: Object.keys(kept).length > 0 ? kept : undefined,
  };
}
