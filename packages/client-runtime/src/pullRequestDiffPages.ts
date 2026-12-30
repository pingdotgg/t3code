import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface PullRequestDiffPage {
  readonly cursor: string | null;
  readonly result: PullRequestDiffResult;
}

export const NO_PULL_REQUEST_DIFF_PAGES: ReadonlyArray<PullRequestDiffPage> = [];
const NO_CURSORS: ReadonlyArray<string> = [];

export interface PullRequestDiffRefreshState {
  /** Incremented whenever any screen explicitly refreshes this pull request diff. */
  readonly generation: number;
  /** Continuation cursors already refreshed during the current generation. */
  readonly refreshedCursors: ReadonlySet<string>;
}

const INITIAL_PULL_REQUEST_DIFF_REFRESH_STATE: PullRequestDiffRefreshState = {
  generation: 0,
  refreshedCursors: new Set<string>(),
};

/** Canonical scope key for a pull request (or commit) diff across screens and hooks. */
export function pullRequestDiffScopeKey(input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly host?: string;
  readonly repository: string;
  readonly number: number;
  readonly commit?: string;
}): string {
  return JSON.stringify([
    input.environmentId,
    input.projectId,
    input.host?.trim().toLowerCase() || null,
    input.repository,
    input.number,
    input.commit ?? null,
  ]);
}

/**
 * Shared refresh generation for a pull request diff scope, kept for the same 5-minute idle TTL as
 * cached diff pages so a refresh on one screen invalidates continuation pages for mounted siblings
 * and newly mounted screens.
 */
export const pullRequestDiffRefreshAtom = Atom.family((_scopeKey: string) =>
  Atom.make<PullRequestDiffRefreshState>(INITIAL_PULL_REQUEST_DIFF_REFRESH_STATE).pipe(
    Atom.setIdleTTL(5 * 60_000),
  ),
);

/** Records a diff refresh for this scope and returns the new generation. */
export function bumpPullRequestDiffRefresh(
  registry: AtomRegistry.AtomRegistry,
  scopeKey: string,
): number {
  let nextGeneration = 0;
  registry.update(pullRequestDiffRefreshAtom(scopeKey), (current) => {
    nextGeneration = current.generation + 1;
    return {
      generation: nextGeneration,
      refreshedCursors: new Set<string>(),
    };
  });
  return nextGeneration;
}

/** Whether a continuation cursor must be refreshed instead of reading a cached entry. */
export function needsPullRequestDiffContinuationRefresh(
  refreshState: PullRequestDiffRefreshState,
  staleContinuations: boolean,
  cursor: string,
): boolean {
  return (
    staleContinuations ||
    (refreshState.generation > 0 && !refreshState.refreshedCursors.has(cursor))
  );
}

/** Marks a continuation cursor as refreshed in the current refresh generation. */
export function markPullRequestDiffContinuationRefreshed(
  registry: AtomRegistry.AtomRegistry,
  scopeKey: string,
  cursor: string,
): void {
  registry.update(pullRequestDiffRefreshAtom(scopeKey), (current) => {
    if (current.generation === 0 || current.refreshedCursors.has(cursor)) return current;
    const refreshedCursors = new Set(current.refreshedCursors);
    refreshedCursors.add(cursor);
    return { ...current, refreshedCursors };
  });
}

function isSameDiffResult(
  previous: PullRequestDiffResult | undefined,
  next: PullRequestDiffResult,
): boolean {
  if (previous === next) return true;
  if (
    previous === undefined ||
    previous.patch !== next.patch ||
    previous.truncated !== next.truncated ||
    previous.nextCursor !== next.nextCursor ||
    previous.withheldFilesReadable !== next.withheldFilesReadable
  ) {
    return false;
  }
  const prevOmitted = previous.omittedFileStats ?? [];
  const nextOmitted = next.omittedFileStats ?? [];
  return (
    prevOmitted.length === nextOmitted.length &&
    prevOmitted.every((file, index) => {
      const refreshed = nextOmitted[index];
      return (
        refreshed !== undefined &&
        refreshed.path === file.path &&
        refreshed.additions === file.additions &&
        refreshed.deletions === file.deletions
      );
    })
  );
}

/** A changed page invalidates later cursors, which belong to the previous patch. */
function retainPullRequestDiffPage(
  pages: ReadonlyArray<PullRequestDiffPage>,
  cursor: string | null,
  result: PullRequestDiffResult,
): ReadonlyArray<PullRequestDiffPage> {
  const index = pages.findIndex((page) => page.cursor === cursor);
  if (index === -1) return [...pages, { cursor, result }];
  if (isSameDiffResult(pages[index]?.result, result)) return pages;
  return [...pages.slice(0, index), { cursor, result }];
}

/** Whether a settled read on a continuation cursor shows the diff moved underneath loaded pages. */
export function didPullRequestDiffRevisionMove(
  pages: ReadonlyArray<PullRequestDiffPage>,
  cursor: string | null,
  settledFirstPage: PullRequestDiffResult | null,
  settledCurrentPage: PullRequestDiffResult | null,
): boolean {
  if (cursor === null) return false;
  return (
    (settledFirstPage !== null &&
      retainPullRequestDiffPage(pages, null, settledFirstPage) !== pages) ||
    (settledCurrentPage !== null &&
      pages.some((page) => page.cursor === cursor) &&
      retainPullRequestDiffPage(pages, cursor, settledCurrentPage) !== pages)
  );
}

export interface PullRequestDiffPaginationState {
  readonly key: string;
  readonly headSha: string | undefined;
  readonly cursor: string | null;
  readonly pages: ReadonlyArray<PullRequestDiffPage>;
  readonly staleContinuations: boolean;
  readonly revalidatingCursors: ReadonlyArray<string>;
  readonly revalidatingCurrent: boolean;
  readonly pendingFirstPageRefresh: boolean;
}

export function resetPullRequestDiffPagination(
  key: string,
  headSha: string | undefined,
  staleContinuations = false,
): PullRequestDiffPaginationState {
  return {
    key,
    headSha,
    cursor: null,
    pages: NO_PULL_REQUEST_DIFF_PAGES,
    staleContinuations,
    revalidatingCursors: NO_CURSORS,
    revalidatingCurrent: false,
    pendingFirstPageRefresh: false,
  };
}

export function startPullRequestDiffRevalidation(
  previous: PullRequestDiffPaginationState,
  key: string,
  headSha: string | undefined,
): PullRequestDiffPaginationState {
  const pages = previous.key === key ? previous.pages : NO_PULL_REQUEST_DIFF_PAGES;
  if (pages.length === 0) return resetPullRequestDiffPagination(key, headSha, true);
  const cursors = pages.slice(1).flatMap((page) => (page.cursor === null ? [] : [page.cursor]));
  return {
    key,
    headSha,
    cursor: null,
    pages,
    staleContinuations: true,
    revalidatingCursors: cursors.length === 0 ? NO_CURSORS : cursors,
    revalidatingCurrent: true,
    pendingFirstPageRefresh: false,
  };
}

export function applyPullRequestDiffPage(
  previous: PullRequestDiffPaginationState,
  input: {
    readonly key: string;
    readonly headSha: string | undefined;
    readonly cursor: string | null;
    readonly result: PullRequestDiffResult;
  },
): PullRequestDiffPaginationState {
  const base =
    previous.key === input.key
      ? previous
      : resetPullRequestDiffPagination(input.key, input.headSha);
  const { pages } = base;
  const index = pages.findIndex((page) => page.cursor === input.cursor);
  // Outside sequential revalidation, a changed continuation page (e.g. after reconnect) may come
  // from a newer head than earlier pages; restart from page 1 instead of mixing revisions.
  if (
    index > 0 &&
    !base.revalidatingCurrent &&
    !isSameDiffResult(pages[index]?.result, input.result)
  ) {
    return {
      key: input.key,
      headSha: input.headSha,
      cursor: null,
      pages: pages.slice(0, 1),
      staleContinuations: true,
      revalidatingCursors: NO_CURSORS,
      revalidatingCurrent: true,
      pendingFirstPageRefresh: true,
    };
  }
  const nextPages = retainPullRequestDiffPage(pages, input.cursor, input.result);
  const nextRevalidatingCursors =
    index !== -1 && nextPages !== pages ? NO_CURSORS : base.revalidatingCursors;
  if (
    base.key === input.key &&
    base.headSha === input.headSha &&
    base.cursor === input.cursor &&
    nextPages === pages &&
    !base.revalidatingCurrent &&
    !base.pendingFirstPageRefresh &&
    nextRevalidatingCursors === base.revalidatingCursors
  ) {
    return base;
  }
  return {
    key: input.key,
    headSha: input.headSha,
    cursor: input.cursor,
    pages: nextPages,
    staleContinuations: base.staleContinuations,
    revalidatingCursors: nextRevalidatingCursors,
    revalidatingCurrent: false,
    pendingFirstPageRefresh: false,
  };
}

export function nextPullRequestDiffRevalidationCursor(
  state: PullRequestDiffPaginationState,
): string | null {
  if (state.revalidatingCurrent || state.pendingFirstPageRefresh) return null;
  const nextCursor = state.revalidatingCursors[0];
  if (nextCursor === undefined) return null;
  const currentIndex = state.pages.findIndex((page) => page.cursor === state.cursor);
  return currentIndex !== -1 && state.pages[currentIndex]?.result.nextCursor === nextCursor
    ? nextCursor
    : null;
}

export function advancePullRequestDiffRevalidation(
  state: PullRequestDiffPaginationState,
): PullRequestDiffPaginationState {
  if (state.revalidatingCurrent || state.pendingFirstPageRefresh) return state;
  const nextCursor = nextPullRequestDiffRevalidationCursor(state);
  if (nextCursor === null) {
    return state.revalidatingCursors.length === 0
      ? state
      : { ...state, revalidatingCursors: NO_CURSORS };
  }
  return {
    ...state,
    cursor: nextCursor,
    revalidatingCursors: state.revalidatingCursors.slice(1),
    revalidatingCurrent: true,
  };
}
