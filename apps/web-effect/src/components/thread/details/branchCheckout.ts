import type { VcsRef } from "@t3tools/contracts/git";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";

// apps/web BranchToolbar.logic: where a picked ref is checked out, and which checkout the thread
// then works in.

export interface BranchSelectionTarget {
  readonly checkoutCwd: string;
  readonly nextWorktreePath: string | null;
  readonly reuseExistingWorktree: boolean;
  readonly staysInActiveCheckout: boolean;
}

/** apps/web `resolveBranchSelectionTarget`. */
export function resolveBranchSelectionTarget(input: {
  readonly activeProjectCwd: string;
  readonly activeProjectCheckoutRoot?: string | undefined;
  readonly activeWorktreePath: string | null;
  readonly refName: Pick<VcsRef, "isDefault" | "worktreePath">;
}): BranchSelectionTarget {
  const { activeProjectCwd, activeWorktreePath, refName } = input;
  if (refName.worktreePath) {
    // Until the project's checkout root loads, a checkout containing the project counts as its own.
    const isProjectCheckout =
      input.activeProjectCheckoutRoot === undefined
        ? workspaceRelativeFilePath(activeProjectCwd, refName.worktreePath) !== null
        : workspaceRelativeFilePath(input.activeProjectCheckoutRoot, refName.worktreePath) === ".";
    const nextWorktreePath = isProjectCheckout ? null : refName.worktreePath;
    return {
      checkoutCwd: refName.worktreePath,
      nextWorktreePath,
      reuseExistingWorktree: true,
      staysInActiveCheckout: nextWorktreePath === activeWorktreePath,
    };
  }
  const nextWorktreePath =
    activeWorktreePath !== null && refName.isDefault ? null : activeWorktreePath;
  return {
    checkoutCwd: nextWorktreePath ?? activeProjectCwd,
    nextWorktreePath,
    reuseExistingWorktree: false,
    staysInActiveCheckout: nextWorktreePath === activeWorktreePath,
  };
}

/**
 * apps/web `resolveConfirmedSelectedRef`: a ref list can predate a checkout an agent ran itself,
 * so only a read in the claimed worktree that still finds it held there (checked out, or being
 * rebased or bisected) confirms the claim.
 */
export function resolveConfirmedSelectedRef<R extends Pick<VcsRef, "name" | "worktreePath">>(
  listedRef: R,
  freshRead: {
    readonly refs: ReadonlyArray<Pick<VcsRef, "name" | "isRemote" | "current" | "worktreePath">>;
  } | null,
): R {
  const checkedOut =
    freshRead?.refs.some(
      (ref) =>
        ref.name === listedRef.name &&
        !ref.isRemote &&
        (ref.current || ref.worktreePath === listedRef.worktreePath),
    ) ?? false;
  return checkedOut ? listedRef : { ...listedRef, worktreePath: null };
}
