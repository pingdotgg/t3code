import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  VcsListRefsResult,
  VcsRef as ContractVcsRef,
  VcsStatusResult,
} from "@t3tools/contracts/git";

export interface VcsRefTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query?: string | null;
}

export type VcsRef = ContractVcsRef;

export function changesBaseRefLabel(baseRef: string, status: VcsStatusResult | null | undefined) {
  if (!status?.hasOnlyOriginRemote || !status.refName || !baseRef.startsWith("origin/")) {
    return baseRef;
  }
  const branch = baseRef.slice("origin/".length);
  return branch === status.refName ? baseRef : branch;
}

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
 * The base a New worktree thread gets without the user picking one. Only a listed ref qualifies:
 * during a clone the status names an unborn HEAD that no ref backs.
 */
export function resolveDefaultWorktreeBaseBranch(
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault" | "current">>,
): string | null {
  return (refs.find((ref) => ref.isDefault) ?? refs.find((ref) => ref.current))?.name ?? null;
}
