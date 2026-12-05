import type { IssueListFilters } from "@t3tools/client-runtime/issue-list";
import { Atom } from "effect/reactivity";

export { issueSearchQuery, unofferedIssueFilters } from "@t3tools/client-runtime/issue-list";

/** Shared by the list and the sheets that search a tracker for a label or person. */
export const issueListFiltersAtom = Atom.make<IssueListFilters>({
  labels: [],
  assignee: null,
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:issues:list-filters"));
