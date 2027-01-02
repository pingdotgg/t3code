import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  VcsListRefsResult,
  VcsRef as ContractVcsRef,
  VcsStatusResult,
} from "@t3tools/contracts/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";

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

function mergeBranchRefPages(pages: ReadonlyArray<VcsListRefsResult>) {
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

export function appendBranchPageCursor(
  cursors: ReadonlyArray<number | undefined>,
  nextCursor: number | null | undefined,
): ReadonlyArray<number | undefined> {
  if (nextCursor === null || nextCursor === undefined || cursors.includes(nextCursor)) {
    return cursors;
  }
  return [...cursors, nextCursor];
}

export interface BranchRefPages<E> {
  readonly results: ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, E>>;
  readonly data: VcsListRefsResult | null;
  readonly failed: AsyncResult.Failure<VcsListRefsResult, E> | undefined;
  readonly loadingInitial: boolean;
  readonly loadingMore: boolean;
}

/** Call it inside the atom that reads the pages, so the refs merge once per result, not per render. */
export function summarizeBranchRefPages<E>(
  results: ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, E>>,
): BranchRefPages<E> {
  const pages: VcsListRefsResult[] = [];
  let failed: AsyncResult.Failure<VcsListRefsResult, E> | undefined;
  for (const result of results) {
    if (AsyncResult.isFailure(result)) failed ??= result;
    const page = AsyncResult.getOrElse(result, () => null);
    if (page !== null) pages.push(page);
  }
  const first = pages[0];
  const last = pages.at(-1);
  const loading = failed === undefined && pages.length < results.length;
  return {
    results,
    data:
      first === undefined || last === undefined
        ? null
        : {
            refs: mergeBranchRefPages(pages),
            isRepo: first.isRepo,
            hasPrimaryRemote: first.hasPrimaryRemote,
            // A failed page ends the list until a retry brings it back.
            nextCursor: failed === undefined ? last.nextCursor : null,
            totalCount: Math.max(...pages.map((page) => page.totalCount)),
          },
    failed,
    loadingInitial: loading && first === undefined,
    loadingMore: loading && first !== undefined,
  };
}

/**
 * The base a New worktree thread gets without the user picking one. Only a listed ref qualifies:
 * during a clone the status names an unborn HEAD that no ref backs. Refs can be paged, so a
 * configured branch wins without being listed and is checked at creation.
 */
export function resolveDefaultWorktreeBaseBranch(
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault" | "current">>,
  configured: string | null = null,
): string | null {
  return (
    configured ??
    (refs.find((ref) => ref.isDefault) ?? refs.find((ref) => ref.current))?.name ??
    null
  );
}
