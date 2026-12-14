import type { IssuesSearch } from "~/components/issue/IssuesPage";
import type { PullRequestsSearch } from "~/components/pullRequest/usePullRequestListView";
import type { WorkflowsSearch } from "~/components/workflows/WorkflowsPage";
import { isInRepository } from "./repository";
import { issueInScope, type ProjectScope } from "./scope";

/** The page's address without an open pull request that is not the chosen Project's. */
export function pullRequestSearchInScope(
  scope: ProjectScope | null,
  search: PullRequestsSearch,
): PullRequestsSearch {
  const { repository } = search;
  if (
    scope === null ||
    repository === undefined ||
    isInRepository(scope.key, { host: search.selectedHost ?? search.host, repository })
  )
    return search;
  return {
    ...search,
    repository: undefined,
    number: undefined,
    selectedUrl: undefined,
    selectedProjectId: undefined,
    selectedEnvironmentId: undefined,
    selectedHost: undefined,
  };
}

/** The same for an open issue. */
export function issueSearchInScope(scope: ProjectScope | null, search: IssuesSearch): IssuesSearch {
  if (
    search.tracker === undefined ||
    search.scope === undefined ||
    issueInScope(scope, {
      environmentId: search.selectedEnvironmentId,
      projectId: search.selectedProjectId ?? "",
      tracker: search.tracker,
      host: search.selectedHost,
      scope: search.scope,
    })
  )
    return search;
  return {
    ...search,
    selectedEnvironmentId: undefined,
    selectedProjectId: undefined,
    selectedHost: undefined,
    tracker: undefined,
    scope: undefined,
    key: undefined,
  };
}

/** A run names no project in its address, so choosing a Project closes it. */
export function workflowSearchInScope(
  scope: ProjectScope | null,
  search: WorkflowsSearch,
): WorkflowsSearch {
  if (scope === null) return search;
  const { run: _run, detail: _detail, pane: _pane, tab: _tab, ...rest } = search;
  return rest;
}
