import { parsePullRequestQuery } from "@t3tools/client-runtime/pull-request-query";
import type {
  EnvironmentId,
  PullRequestInvolvement,
  PullRequestListEntry,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListState,
} from "@t3tools/contracts";

export const PR_LIST_PAGE_SIZE = 30;
const PR_LIST_MAX_LIMIT = 300;

export interface PullRequestListControls {
  readonly state: PullRequestListState;
  readonly involvement: PullRequestInvolvement;
}

export type EnvironmentPullRequestListEntry = PullRequestListEntry & {
  readonly environmentId: EnvironmentId;
};

/** `query` takes the same qualifiers as the RN app's search (`author:`, `label:`, `is:draft`). */
export function pullRequestListInput(
  controls: PullRequestListControls,
  query: string,
  limit: number,
): PullRequestListInput {
  const parsed = parsePullRequestQuery(query);
  return {
    state: controls.state,
    involvement: controls.involvement,
    filters: parsed.filters,
    limit,
    ...(parsed.text ? { query: parsed.text } : {}),
  };
}

export const nextPullRequestListLimit = (limit: number) =>
  Math.min(limit + PR_LIST_PAGE_SIZE, PR_LIST_MAX_LIMIT);

export const pullRequestListKey = (
  entry: Pick<PullRequestListEntry, "host" | "repository" | "number">,
) => `${entry.host.toLowerCase()}:${entry.repository.toLowerCase()}:${entry.number}`;

/**
 * Rows from every environment that answered, newest first. Two environments holding the same
 * repository list the same pull request; the first keeps it.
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
  let hasMore = false;
  for (const { environmentId, result } of answers) {
    for (const entry of result.entries) {
      const key = pullRequestListKey(entry);
      if (!entries.has(key)) entries.set(key, { ...entry, environmentId });
    }
    for (const error of result.errors)
      errors.push({ environmentId, message: `${error.projectTitle}: ${error.message}` });
    hasMore ||= result.truncated || Object.keys(result.nextCursors).length > 0;
  }
  return {
    entries: [...entries.values()].sort(
      (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
    ),
    errors,
    hasMore: hasMore && limit < PR_LIST_MAX_LIMIT,
  };
}
