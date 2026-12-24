import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult, VcsRef as ContractVcsRef } from "@t3tools/contracts/git";

export interface VcsRefTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query?: string | null;
}

export type VcsRef = ContractVcsRef;

export function mergeBranchRefPages(pages: ReadonlyArray<VcsListRefsResult>) {
  const refs = new Map<string, VcsRef>();
  for (const page of pages) {
    for (const ref of page.refs) {
      const previous = refs.get(ref.name);
      // Older servers can return both refs for a short name that checks out the local branch.
      if (!ref.isRemote || previous === undefined || previous.isRemote) {
        refs.set(ref.name, ref);
      }
    }
  }
  return [...refs.values()];
}

/**
 * Whether an unfiltered listing found a repository with no branch to base a worktree on, such as
 * one with no commits. A new worktree thread there names `HEAD` and the server picks where it runs.
 */
export function repositoryHasNoRefs(
  list: Pick<VcsListRefsResult, "isRepo" | "totalCount">,
): boolean {
  return list.isRepo && list.totalCount === 0;
}
