import { queryPersistenceKey } from "@t3tools/client-runtime/state/runtime";
import type { IssueListInput } from "@t3tools/contracts/issue";

export { issueListPersistence } from "@t3tools/client-runtime/state/issues";

// apps/web's per-query cache of each machine's issue list read, under its list query's label.
const LIST_QUERY_LABEL = "environment-data:issues:list";

/**
 * The input as apps/web's IssuesPage builds it, in its key order, so both apps name a read alike:
 * it sends a sort only for "created", and labels in order.
 */
const asAppsWebInput = (input: IssueListInput): IssueListInput => ({
  state: input.state,
  ...(input.involvement === undefined ? {} : { involvement: input.involvement }),
  ...(input.limit === undefined ? {} : { limit: input.limit }),
  ...(input.host === undefined ? {} : { host: input.host }),
  ...(input.query === undefined ? {} : { query: input.query }),
  ...(input.labels === undefined ? {} : { labels: [...input.labels].sort() }),
  ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
  ...(input.sort === "created" ? { sort: input.sort } : {}),
  ...(input.excludeProjectIds === undefined ? {} : { excludeProjectIds: input.excludeProjectIds }),
  ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
  ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
});

/** apps/web's queryPersistenceKey for one machine's issue list read. */
export const issueListQueryKey = (input: IssueListInput): string =>
  queryPersistenceKey(LIST_QUERY_LABEL, asAppsWebInput(input));
