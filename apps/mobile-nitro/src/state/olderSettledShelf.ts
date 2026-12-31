import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isListedSettledThread,
  settledShelfFrontier,
  sortOlderSettledScopes,
  hasCachedOlderSettled,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useCallback, useEffect, useMemo, useState } from "react";

import { appAtomRegistry } from "./registry.ts";
import { olderSettledThreads, threadFamilies } from "./threads.ts";

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();

/**
 * apps/mobile's state/olderSettledShelf.ts. The Settled shelf for one scope when shells leave older settled threads out: which rows it may
 * list, how many threads it holds in all, and the pages read below each environment's cut, whose
 * rows merge into the thread list. `useOlderSettledShelfGrowth` reads the next pages.
 */
export function useOlderSettledShelf(input: {
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  /** A collapsed shelf mounts no pages, so a reconnect reads none; expanding restores them. */
  readonly expanded: boolean;
  /** Rows the shelf shows; pages are read until it lists that many. */
  readonly visibleCount: number;
}) {
  const scopes = useMemo(() => sortOlderSettledScopes(input.scopes), [input.scopes]);
  const scopeKey = JSON.stringify(scopes);
  const [requested, setRequested] = useState({ scopeKey, pages: NO_PAGES });
  const pages = requested.scopeKey === scopeKey && input.expanded ? requested.pages : NO_PAGES;
  const shelfScopes = scopes.map((scope) => ({
    scope,
    pages: pages.get(scope.environmentId) ?? 0,
  }));
  const shelfKey = JSON.stringify(shelfScopes);
  const shelf = useAtomValue(olderSettledThreads.shelfAtom(shelfScopes));
  // Mounts older settled thread pages into the shared thread registry while the shelf shows them.
  useEffect(() => {
    const releases = (JSON.parse(shelfKey) as typeof shelfScopes).flatMap(({ scope, pages }) =>
      pages === 0
        ? []
        : [
            threadFamilies.mountRows(
              appAtomRegistry,
              scope.environmentId,
              olderSettledThreads.rowsKey(scope, pages),
              olderSettledThreads.pageRowsAtom(scope, pages),
            ),
          ],
    );
    return () => {
      for (const release of releases) release();
    };
  }, [shelfKey]);

  const pagesOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.pages;
  const loaded = shelfScopes.filter(({ pages }) => pages > 0);
  // The thread list lays out again when these change identity, so they follow the shelf alone.
  const isListed = useMemo(() => {
    const frontier = settledShelfFrontier([...shelf.values()]);
    return (thread: EnvironmentThreadShell) => isListedSettledThread(thread.source, frontier);
  }, [shelf]);
  const unloadedCount = useCallback(
    (threads: ReadonlyArray<EnvironmentThreadShell>) =>
      unloadedOlderSettledCount({
        olderSettled: (environmentId) => shelf.get(environmentId)?.older ?? null,
        scopes,
        threads,
      }),
    [shelf, scopes],
  );
  const hasCached = useMemo(() => {
    let known: boolean | undefined;
    return () => (known ??= hasCachedOlderSettled(shelf, scopes));
  }, [shelf, scopes]);
  const grow = useCallback(
    (next: ReadonlyMap<EnvironmentId, number>) => setRequested({ scopeKey, pages: next }),
    [scopeKey],
  );
  const retry = useCallback(() => {
    for (const { scope, pages } of JSON.parse(shelfKey) as typeof shelfScopes) {
      if (pages > 0) olderSettledThreads.retryPages(appAtomRegistry, scope, pages);
    }
  }, [shelfKey]);
  return {
    environments: shelf,
    visibleCount: input.expanded ? input.visibleCount : 0,
    pages,
    grow,
    isListed,
    /** Older settled threads in scope that are not local; add it to the local Settled rows. */
    unloadedCount,
    /**
     * Whether a cached shell counts older settled threads in scope, which the shelf cannot list
     * yet. Only an empty list asks.
     */
    hasCached,
    loading: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "pending"),
    failed: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "failed"),
    retry,
  };
}

/**
 * `failed` is `useOlderSettledShelfGrowth`'s result: a failed page that leaves the shelf short was
 * already counted when it was first asked for, so retrying it shows no more.
 */
export function showMoreOlderSettled(
  shelf: { readonly retry: () => void },
  failed: boolean,
  showMore: () => void,
) {
  shelf.retry();
  if (!failed) showMore();
}

/**
 * Reads the next pages while the shelf lists fewer rows than it shows. Returns whether a failed page
 * leaves it short, so only Retry can show more; other environments' loaded rows still reveal.
 */
export function useOlderSettledShelfGrowth(
  shelf: ReturnType<typeof useOlderSettledShelf>,
  listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>,
): boolean {
  const wanted = wantedOlderSettledPages({
    requested: shelf.pages,
    environments: shelf.environments,
    listedCount: listedSettledThreads.length,
    visibleCount: shelf.visibleCount,
  });
  const { grow, pages } = shelf;
  // Requests more shelf pages when the loaded rows list fewer threads than the shelf shows.
  useEffect(() => {
    if (wanted !== pages) grow(wanted);
  }, [wanted, pages, grow]);
  return shelf.failed && listedSettledThreads.length < shelf.visibleCount;
}
