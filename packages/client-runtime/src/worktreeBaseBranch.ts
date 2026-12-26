import type { VcsRef } from "@t3tools/contracts/git";

/** Refs can be paged. A configured branch outside this page still wins and is checked at creation. */
export function resolveDefaultWorktreeBaseBranch(
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault" | "current">>,
  configured: string | null = null,
): string | null {
  return (
    configured ??
    refs.find((ref) => ref.isDefault)?.name ??
    refs.find((ref) => ref.current)?.name ??
    null
  );
}
