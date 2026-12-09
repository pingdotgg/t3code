import type { IssueListFilters } from "@t2code/client-runtime/issue-list";
import * as Atom from "effect/reactivity/Atom";

/** Shared by the issue list and the screens that search a tracker for a label or person. */
export const issueListFiltersAtom = Atom.make<IssueListFilters>({
  labels: [],
  assignee: null,
}).pipe(Atom.keepAlive);
