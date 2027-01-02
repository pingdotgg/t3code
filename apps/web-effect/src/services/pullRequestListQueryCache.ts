import { persistQuery } from "@t3tools/client-runtime/state/query-persistence";
import { queryPersistenceKey } from "@t3tools/client-runtime/state/runtime";
import { type PullRequestListInput, PullRequestListResult } from "@t3tools/contracts/pullRequest";

// apps/web's per-query cache of each machine's list reads (client-runtime's persistQuery under
// its list query's label), so a machine that is not connected answers from its last read.
const LIST_QUERY_LABEL = "environment-data:pull-requests:list";

/** The input as apps/web's list targets build it, in its key order, so both apps name a read alike. */
const asAppsWebInput = (input: PullRequestListInput): PullRequestListInput => ({
  state: input.state,
  ...(input.involvement === undefined ? {} : { involvement: input.involvement }),
  ...(input.limit === undefined ? {} : { limit: input.limit }),
  ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
  ...(input.projectIds === undefined ? {} : { projectIds: input.projectIds }),
  ...(input.host === undefined ? {} : { host: input.host }),
  ...(input.filters === undefined ? {} : { filters: input.filters }),
  ...(input.query === undefined ? {} : { query: input.query }),
  ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
});

/** apps/web's queryPersistenceKey for one machine's list read. */
export const pullRequestListQueryKey = (input: PullRequestListInput): string =>
  queryPersistenceKey(LIST_QUERY_LABEL, asAppsWebInput(input));

/** Loads and saves a read's answer through client-runtime's EnvironmentQueryStore. */
export const pullRequestListQueryPersistence = persistQuery(PullRequestListResult);
