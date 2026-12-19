import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadListSettledProjectFolder } from "@t3tools/client-runtime/state/thread-list";
import {
  isListedSettledThread,
  resolveOlderSettledFolderState,
  settledShelfFrontier,
  sortOlderSettledScopes,
  unloadedOlderSettledCount,
  wantedOlderSettledFolderPages,
  wantedOlderSettledPages,
  type OlderSettledScope,
  type OlderSettledShelfEnvironment,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { appAtomRegistry } from "./registry.ts";
import { olderSettledThreads, threadFamilies } from "./threads.ts";

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();
const EMPTY_FOLDER_SHELF: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> = new Map();
const NO_FAILED_FOLDERS: ReadonlySet<string> = new Set();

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

export interface OlderSettledFolderShelfInput {
  readonly key: string;
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  /** A collapsed folder mounts no pages, so a reconnect reads none; expanding restores them. */
  readonly expanded: boolean;
  /** Rows the folder shows; pages are read until it lists that many. */
  readonly visibleCount: number;
}

interface FolderRequestedPages {
  readonly scopeKey: string;
  readonly pages: ReadonlyMap<EnvironmentId, number>;
}

const isListedByEnvironmentShelf = new WeakMap<
  ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>,
  (thread: EnvironmentThreadShell) => boolean
>();

function isListedForShelf(
  environments: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>,
): (thread: EnvironmentThreadShell) => boolean {
  let predicate = isListedByEnvironmentShelf.get(environments);
  if (predicate === undefined) {
    const frontier = settledShelfFrontier([...environments.values()]);
    predicate = (thread: EnvironmentThreadShell) => isListedSettledThread(thread.source, frontier);
    isListedByEnvironmentShelf.set(environments, predicate);
  }
  return predicate;
}

/**
 * Per-folder Settled shelves when Settled groups threads by project: collapsed folders mount
 * 0 pages and fire 0 RPCs, while expanded folders page independently scoped to their `projectIds`.
 */
export function useOlderSettledFolderShelves(input: {
  readonly folders: ReadonlyArray<OlderSettledFolderShelfInput>;
}) {
  const normalized = useMemo(
    () =>
      input.folders.map((folder) => {
        const scopes = sortOlderSettledScopes(folder.scopes);
        return {
          key: folder.key,
          scopes,
          scopeKey: JSON.stringify(scopes),
          expanded: folder.expanded,
          visibleCount: folder.expanded ? folder.visibleCount : 0,
        };
      }),
    [input.folders],
  );
  const [requestedByFolder, setRequestedByFolder] = useState<
    ReadonlyMap<string, FolderRequestedPages>
  >(() => new Map());

  const pagesByFolder = useMemo(() => {
    const map = new Map<string, ReadonlyMap<EnvironmentId, number>>();
    for (const folder of normalized) {
      const requested = requestedByFolder.get(folder.key);
      const folderPages =
        requested !== undefined && requested.scopeKey === folder.scopeKey && folder.expanded
          ? requested.pages
          : NO_PAGES;
      map.set(folder.key, folderPages);
    }
    return map;
  }, [normalized, requestedByFolder]);

  const folderShelfInputs = useMemo(
    () =>
      normalized.map((folder) => {
        const folderPages = pagesByFolder.get(folder.key) ?? NO_PAGES;
        return {
          key: folder.key,
          scopes: folder.scopes.map((scope) => ({
            scope,
            pages: folderPages.get(scope.environmentId) ?? 0,
          })),
        };
      }),
    [normalized, pagesByFolder],
  );

  const shelvesKey = JSON.stringify(folderShelfInputs);
  const shelves = useAtomValue(olderSettledThreads.folderShelvesAtom(folderShelfInputs));

  const mountedRef = useRef(new Map<string, () => void>());
  const shelvesKeyRef = useRef(shelvesKey);
  // Mounts older settled pages per expanded folder into the shared thread registry.
  useEffect(() => {
    shelvesKeyRef.current = shelvesKey;
    const parsed = JSON.parse(shelvesKey) as typeof folderShelfInputs;
    const desired = new Map<
      string,
      { readonly scope: OlderSettledScope; readonly pages: number; readonly rowsKey: string }
    >();
    for (const folder of parsed) {
      for (const { scope, pages } of folder.scopes) {
        if (pages === 0) continue;
        const rowsKey = olderSettledThreads.rowsKey(scope, pages);
        desired.set(`${folder.key}\n${rowsKey}`, { scope, pages, rowsKey });
      }
    }
    const mounted = mountedRef.current;
    for (const [mountKey, release] of mounted) {
      if (!desired.has(mountKey)) {
        release();
        mounted.delete(mountKey);
      }
    }
    for (const [mountKey, { scope, pages, rowsKey }] of desired) {
      if (!mounted.has(mountKey)) {
        mounted.set(
          mountKey,
          threadFamilies.mountRows(
            appAtomRegistry,
            scope.environmentId,
            rowsKey,
            olderSettledThreads.pageRowsAtom(scope, pages),
          ),
        );
      }
    }
  }, [shelvesKey]);

  // Releases any mounted folder pages when the screen unmounts.
  useEffect(
    () => () => {
      for (const release of mountedRef.current.values()) release();
      mountedRef.current.clear();
    },
    [],
  );

  const scopeKeyByKey = useMemo(
    () => new Map(normalized.map((folder) => [folder.key, folder.scopeKey] as const)),
    [normalized],
  );
  const grow = useCallback(
    (next: ReadonlyMap<string, ReadonlyMap<EnvironmentId, number>>) =>
      setRequestedByFolder((current) => {
        const updated = new Map(current);
        for (const [key, folderPages] of next) {
          const scopeKey = scopeKeyByKey.get(key);
          if (scopeKey !== undefined) {
            updated.set(key, { scopeKey, pages: folderPages });
          }
        }
        return updated;
      }),
    [scopeKeyByKey],
  );

  const retryFolder = useCallback((folderKey: string) => {
    const parsed = JSON.parse(shelvesKeyRef.current) as typeof folderShelfInputs;
    const folder = parsed.find((entry) => entry.key === folderKey);
    if (folder === undefined) return;
    for (const { scope, pages } of folder.scopes) {
      if (pages > 0) olderSettledThreads.retryPages(appAtomRegistry, scope, pages);
    }
  }, []);

  const folders = useMemo(
    () =>
      normalized.map((folder) => {
        const environments = shelves.get(folder.key) ?? EMPTY_FOLDER_SHELF;
        const pages = pagesByFolder.get(folder.key) ?? NO_PAGES;
        const isListed = isListedForShelf(environments);
        return {
          key: folder.key,
          scopes: folder.scopes,
          environments,
          pages,
          visibleCount: folder.visibleCount,
          isListed,
          resolveState: (threads: ReadonlyArray<EnvironmentThreadShell>) =>
            resolveOlderSettledFolderState({
              scopes: folder.scopes,
              environments,
              pages,
              threads,
            }),
          retry: () => retryFolder(folder.key),
        };
      }),
    [normalized, shelves, pagesByFolder, retryFolder],
  );

  return {
    folders,
    pages: pagesByFolder,
    grow,
    retryFolder,
  };
}

/**
 * Reads the next pages for each expanded Settled project folder while it lists fewer rows than it
 * shows. Returns the folder keys where a failed page leaves the folder short, so only Retry can
 * show more; other environments' loaded rows still reveal.
 */
export function useOlderSettledFolderShelvesGrowth(
  shelves: ReturnType<typeof useOlderSettledFolderShelves>,
  settledProjectFolders: ReadonlyArray<ThreadListSettledProjectFolder> | null | undefined,
): ReadonlySet<string> {
  const layoutFolderByKey = useMemo(
    () =>
      settledProjectFolders == null
        ? null
        : new Map(settledProjectFolders.map((folder) => [folder.key, folder] as const)),
    [settledProjectFolders],
  );
  const growthFolders = useMemo(
    () =>
      layoutFolderByKey === null
        ? []
        : shelves.folders.flatMap((folder) => {
            const layoutFolder = layoutFolderByKey.get(folder.key);
            if (layoutFolder === undefined) return [];
            return [
              {
                key: folder.key,
                environments: folder.environments,
                listedCount: layoutFolder.listedCount,
                visibleCount: folder.visibleCount,
              },
            ];
          }),
    [layoutFolderByKey, shelves.folders],
  );
  const wanted = wantedOlderSettledFolderPages({
    requested: shelves.pages,
    folders: growthFolders,
  });
  const { grow, pages } = shelves;
  // Requests more folder pages when the loaded rows list fewer threads than the folder shows.
  useEffect(() => {
    if (wanted !== pages) grow(wanted);
  }, [wanted, pages, grow]);
  return useMemo(() => {
    if (layoutFolderByKey === null) return NO_FAILED_FOLDERS;
    const failed = new Set<string>();
    for (const folder of shelves.folders) {
      const layoutFolder = layoutFolderByKey.get(folder.key);
      if (
        layoutFolder !== undefined &&
        layoutFolder.failed &&
        layoutFolder.listedCount < folder.visibleCount
      ) {
        failed.add(folder.key);
      }
    }
    return failed;
  }, [layoutFolderByKey, shelves.folders]);
}
