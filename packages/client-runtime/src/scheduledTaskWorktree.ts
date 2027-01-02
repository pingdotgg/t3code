import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { refSearchMatcher, sanitizeNewRefName } from "@t3tools/shared/git";

/** An empty base is automatic: the project's default branch, else `main`, `master` or the only branch. */
export function scheduledTaskWorktreeBaseRef(
  baseRef: string,
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault">>,
): string {
  const picked = trimAsciiWhitespace(baseRef);
  if (picked) return picked;
  const defaultRef = refs.find((ref) => ref.isDefault);
  if (defaultRef) return defaultRef.name;
  for (const name of ["main", "master"]) {
    const match = refs.find((ref) => ref.name === name || ref.name === `origin/${name}`);
    if (match) return match.name;
  }
  // Saving a missing "main" would make each run follow whichever branch is checked out then.
  return refs.length === 1 ? refs[0]!.name : "main";
}

/** Typed paths lose stray edge spaces; the saved path may really end in one, so it stays as is. */
export function scheduledTaskCheckoutPath(
  checkoutPath: string,
  saved: ScheduledTask["workspaceStrategy"] | undefined,
): string {
  return saved?.type === "existing_worktree" && saved.worktreePath === checkoutPath
    ? checkoutPath
    : checkoutPath.trim();
}

// Git refs cannot hold ASCII whitespace, so `feature login` searches as `feature-login`.
export function scheduledTaskBaseBranches<T extends Pick<VcsRef, "name" | "isRemote">>(
  refs: ReadonlyArray<T>,
  query: string,
): T[] {
  const matches = refSearchMatcher(sanitizeNewRefName(query));
  return refs.filter((ref) => !ref.isRemote && matches(ref.name));
}
