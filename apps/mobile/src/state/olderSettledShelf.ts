import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isListedSettledThread,
  resolveOlderSettledFolderState,
  settledShelfFrontier,
  sortOlderSettledScopes,
  unloadedOlderSettledCount,
  wantedOlderSettledFolderPages,
  wantedOlderSettledPages,
  type OlderSettled,
  type OlderSettledScope,
  type OlderSettledShelfEnvironment,
} from "@t3tools/client-runtime/state/threads";
import type { ThreadListSettledProjectFolder } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useMemo, useState } from "react";

import { appAtomRegistry } from "./atom-registry";
import { olderSettledThreads, threadFamilies } from "./threads";

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();
const NO_OLDER_SETTLED: Atom.Atom<OlderSettled | null> = Atom.make(null);
const EMPTY_FOLDER_SHELVES: ReadonlyMap<
  string,
  ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>
> = new Map();
const EMPTY_FOLDER_SHELVES_ATOM = Atom.make(EMPTY_FOLDER_SHELVES);
const EMPTY_FOLDER_ENVIRONMENTS: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> =
  new Map();

/**
 * The Settled shelf for one scope when shells leave older settled threads out: which rows it may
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts older settled thread pages into the shared thread registry while the shelf shows them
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

  const olderOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.older ?? null;
  const pagesOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.pages;
  const frontier = settledShelfFrontier([...shelf.values()]);
  const loaded = shelfScopes.filter(({ pages }) => pages > 0);
  return {
    environments: shelf,
    visibleCount: input.expanded ? input.visibleCount : 0,
    pages,
    grow: (next: ReadonlyMap<EnvironmentId, number>) => setRequested({ scopeKey, pages: next }),
    isListed: (thread: EnvironmentThreadShell) => isListedSettledThread(thread.source, frontier),
    /** Older settled threads in scope that are not local; add it to the local Settled rows. */
    unloadedCount: (threads: ReadonlyArray<EnvironmentThreadShell>) =>
      unloadedOlderSettledCount({ olderSettled: olderOf, scopes, threads }),
    loading: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "pending"),
    failed: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "failed"),
    retry: () => {
      for (const { scope, pages } of loaded) {
        olderSettledThreads.retryPages(appAtomRegistry, scope, pages);
      }
    },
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests more shelf pages when the loaded rows list fewer threads than the shelf shows
  useEffect(() => {
    if (wanted !== pages) grow(wanted);
  }, [wanted, pages, grow]);
  return shelf.failed && listedSettledThreads.length < shelf.visibleCount;
}

export interface OlderSettledFolderInput {
  readonly key: string;
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  readonly expanded: boolean;
  readonly visibleCount: number;
}

export interface OlderSettledFolderEntry {
  readonly key: string;
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  readonly environments: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>;
  readonly pages: ReadonlyMap<EnvironmentId, number>;
  readonly visibleCount: number;
}

interface FolderRequestedPages {
  readonly scopeKey: string;
  readonly pages: ReadonlyMap<EnvironmentId, number>;
}

/**
 * Per-folder older-settled shelves for boring-mode Settled project folders. Collapsed folders
 * mount zero pages and issue zero RPCs while still reporting snapshot unloaded counts.
 */
export function useOlderSettledFolderShelves(input: {
  readonly folders: ReadonlyArray<OlderSettledFolderInput>;
}) {
  const [requestedByFolder, setRequestedByFolder] = useState<
    ReadonlyMap<string, FolderRequestedPages>
  >(() => new Map());

  const normalized = input.folders.map((folder) => {
    const scopes = sortOlderSettledScopes(folder.scopes);
    const scopeKey = JSON.stringify(scopes);
    const current = requestedByFolder.get(folder.key);
    const pages =
      folder.expanded && current !== undefined && current.scopeKey === scopeKey
        ? current.pages
        : NO_PAGES;
    const shelfScopes = scopes.map((scope) => ({
      scope,
      pages: pages.get(scope.environmentId) ?? 0,
    }));
    return {
      key: folder.key,
      scopes,
      scopeKey,
      expanded: folder.expanded,
      visibleCount: folder.expanded ? folder.visibleCount : 0,
      pages,
      shelfScopes,
    };
  });

  const sortedShelfInputs = [...normalized]
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(({ key, shelfScopes }) => ({ key, scopes: shelfScopes }));
  const shelfKey = JSON.stringify(sortedShelfInputs);
  const shelves = useAtomValue(
    sortedShelfInputs.length === 0
      ? EMPTY_FOLDER_SHELVES_ATOM
      : olderSettledThreads.folderShelvesAtom(sortedShelfInputs),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts older settled thread pages into the shared thread registry while expanded folders show them
  useEffect(() => {
    const entries = JSON.parse(shelfKey) as typeof sortedShelfInputs;
    const releases = entries.flatMap(({ scopes }) =>
      scopes.flatMap(({ scope, pages }) =>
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
      ),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [shelfKey]);

  const scopeKeyByFolder = new Map(normalized.map((folder) => [folder.key, folder.scopeKey]));
  const requestedPagesMap = new Map<string, ReadonlyMap<EnvironmentId, number>>();
  const foldersByKey = new Map<string, OlderSettledFolderEntry>();
  for (const folder of normalized) {
    if (folder.pages.size > 0) {
      requestedPagesMap.set(folder.key, folder.pages);
    }
    foldersByKey.set(folder.key, {
      key: folder.key,
      scopes: folder.scopes,
      environments: shelves.get(folder.key) ?? EMPTY_FOLDER_ENVIRONMENTS,
      pages: folder.pages,
      visibleCount: folder.visibleCount,
    });
  }

  const grow = (nextPagesByFolder: ReadonlyMap<string, ReadonlyMap<EnvironmentId, number>>) => {
    setRequestedByFolder((prev) => {
      const next = new Map(prev);
      let changed = false;
      for (const [folderKey, pages] of nextPagesByFolder) {
        const scopeKey = scopeKeyByFolder.get(folderKey);
        if (scopeKey === undefined) continue;
        const existing = next.get(folderKey);
        if (existing?.scopeKey === scopeKey && existing.pages === pages) continue;
        next.set(folderKey, { scopeKey, pages });
        changed = true;
      }
      return changed ? next : prev;
    });
  };

  const retry = (folderKey: string) => {
    const folder = normalized.find((candidate) => candidate.key === folderKey);
    if (!folder) return;
    for (const { scope, pages } of folder.shelfScopes) {
      if (pages > 0) {
        olderSettledThreads.retryPages(appAtomRegistry, scope, pages);
      }
    }
  };

  return {
    foldersByKey,
    requestedPagesMap,
    grow,
    retry,
    resolveState: (folderKey: string, threads: ReadonlyArray<EnvironmentThreadShell>) => {
      const entry = foldersByKey.get(folderKey);
      if (!entry) {
        return { frontier: null, unloadedCount: 0, loading: false, failed: false };
      }
      return resolveOlderSettledFolderState({
        scopes: entry.scopes,
        environments: entry.environments,
        pages: entry.pages,
        threads,
      });
    },
  };
}

const EMPTY_FAILED_FOLDERS: ReadonlySet<string> = new Set();

/**
 * Requests the next pages for expanded Settled project folders that show fewer rows than their
 * limit, and returns the keys of folders currently blocked on a failed page.
 */
export function useOlderSettledFolderShelvesGrowth(
  folderShelves: ReturnType<typeof useOlderSettledFolderShelves>,
  settledProjectFolders: ReadonlyArray<ThreadListSettledProjectFolder> | null | undefined,
): ReadonlySet<string> {
  const layoutByKey = new Map(
    (settledProjectFolders ?? []).map((folder) => [folder.key, folder] as const),
  );
  const growthInputs: Array<{
    readonly key: string;
    readonly environments: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>;
    readonly listedCount: number;
    readonly visibleCount: number;
  }> = [];
  const failedFolders = new Set<string>();
  for (const [key, entry] of folderShelves.foldersByKey) {
    if (entry.visibleCount <= 0) continue;
    const layoutFolder = layoutByKey.get(key);
    if (!layoutFolder) continue;
    growthInputs.push({
      key,
      environments: entry.environments,
      listedCount: layoutFolder.listedCount,
      visibleCount: entry.visibleCount,
    });
    if (layoutFolder.failed && layoutFolder.listedCount < entry.visibleCount) {
      failedFolders.add(key);
    }
  }
  const wanted = wantedOlderSettledFolderPages({
    requested: folderShelves.requestedPagesMap,
    folders: growthInputs,
  });
  const { grow, requestedPagesMap } = folderShelves;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests more folder shelf pages when loaded rows list fewer threads than the folder shows
  useEffect(() => {
    if (wanted !== requestedPagesMap) grow(wanted);
  }, [wanted, requestedPagesMap, grow]);
  return failedFolders.size === 0 ? EMPTY_FAILED_FOLDERS : failedFolders;
}

/**
 * Threads of these projects that this client does not hold (older settled threads), for counts
 * shown outside the shelf, such as a removal confirm.
 */
export function readUnloadedThreadCount(
  members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): number {
  return unloadedOlderSettledCount({
    olderSettled: (environmentId) =>
      appAtomRegistry.get(olderSettledThreads.olderSettledAtom(environmentId)),
    scopes: [...new Set(members.map((member) => member.environmentId))].map((environmentId) => ({
      environmentId,
      projectIds: members.flatMap((member) =>
        member.environmentId === environmentId ? [member.id] : [],
      ),
    })),
    threads: threads.filter((thread) =>
      members.some(
        (member) => member.environmentId === thread.environmentId && member.id === thread.projectId,
      ),
    ),
  });
}

/** How many older settled threads one project has, loaded or not, kept current for render. */
export function useOlderSettledCount(
  project: { readonly environmentId: EnvironmentId; readonly id: ProjectId } | null,
): number {
  const older = useAtomValue(
    project === null
      ? NO_OLDER_SETTLED
      : olderSettledThreads.olderSettledAtom(project.environmentId),
  );
  return project === null ? 0 : (older?.counts.get(project.id) ?? 0);
}
