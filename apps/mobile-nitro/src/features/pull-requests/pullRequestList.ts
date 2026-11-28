import {
  pullRequestListKey,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";
import { parsePullRequestQuery } from "@t3tools/client-runtime/pull-request-query";
import {
  ProjectId,
  type EnvironmentId,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
} from "@t3tools/contracts";

export { pullRequestListKey };

export const PR_LIST_PAGE_SIZE = 30;
const PR_LIST_MAX_LIMIT = 500;

export type EnvironmentPullRequestListEntry = PullRequestListEntry & {
  readonly environmentId: EnvironmentId;
};

/**
 * Like apps/mobile's `pullRequestListInput`: the controls' filters with the query's qualifiers
 * (`author:`, `label:`, `is:draft`) on top. The trial pages by asking for a longer head.
 */
export function pullRequestListInput(
  controls: PullRequestListControls,
  query: string,
  limit: number,
): PullRequestListInput {
  const parsed = parsePullRequestQuery(query);
  return {
    state: controls.state,
    involvement: controls.involvement,
    filters: { ...controls.filters, ...parsed.filters },
    limit,
    ...(controls.projectId ? { projectId: ProjectId.make(controls.projectId) } : {}),
    ...(parsed.text ? { query: parsed.text } : {}),
  };
}

export const nextPullRequestListLimit = (limit: number) =>
  Math.min(limit + PR_LIST_PAGE_SIZE, PR_LIST_MAX_LIMIT);

/**
 * Rows from every environment that answered. Two environments holding the same repository list
 * the same pull request; the first keeps it. Viewers and local-search hosts are keyed
 * `${environmentId} ${host}`, as client-runtime's `filterPullRequestList` reads them.
 */
export function mergePullRequestLists(
  answers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: PullRequestListResult;
  }>,
  limit: number,
) {
  const entries = new Map<string, EnvironmentPullRequestListEntry>();
  const errors: Array<{ readonly environmentId: EnvironmentId; readonly message: string }> = [];
  const viewers: Record<string, string> = {};
  const localSearchHosts = new Set<string>();
  let hasMore = false;
  for (const { environmentId, result } of answers) {
    for (const entry of result.entries) {
      const key = pullRequestListKey(entry);
      if (!entries.has(key)) entries.set(key, { ...entry, environmentId });
    }
    for (const [host, viewer] of Object.entries(result.viewers))
      viewers[`${environmentId} ${host}`] = viewer;
    for (const provider of result.providers)
      if (!provider.searchesOnHost) localSearchHosts.add(`${environmentId} ${provider.host}`);
    for (const error of result.errors)
      errors.push({ environmentId, message: `${error.projectTitle}: ${error.message}` });
    hasMore ||= result.truncated || Object.keys(result.nextCursors).length > 0;
  }
  return {
    entries: [...entries.values()].sort(
      (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
    ),
    viewers,
    localSearchHosts,
    errors,
    hasMore: hasMore && limit < PR_LIST_MAX_LIMIT,
  };
}
