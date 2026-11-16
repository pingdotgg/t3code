import type { IssueListFilters } from "@t2code/client-runtime/issue-list";
import * as Atom from "effect/reactivity/Atom";

export { issueSearchQuery, unofferedIssueFilters } from "@t2code/client-runtime/issue-list";

/** Shared by the list and the sheets that search a tracker for a label or person. */
export const issueListFiltersAtom = Atom.make<IssueListFilters>({
  labels: [],
  assignee: null,
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:issues:list-filters"));
