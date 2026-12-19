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
  type OlderSettledFolderShelfInput,
  type OlderSettledScope,
  type OlderSettledShelfEnvironment,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { olderSettledThreads, threadFamilies } from "./threads";

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();
const NO_ENVIRONMENTS: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> = new Map();
const EMPTY_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];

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
  const scopes = sortOlderSettledScopes(input.scopes);
  const scopeKey = JSON.stringify(scopes);
  const [requested, setRequested] = useState({ scopeKey, pages: NO_PAGES });
  const pages = requested.scopeKey === scopeKey && input.expanded ? requested.pages : NO_PAGES;
  const shelfScopes = scopes.map((scope) => ({
    scope,
    pages: pages.get(scope.environmentId) ?? 0,
  }));
  const shelfKey = JSON.stringify(shelfScopes);
  const shelf = useAtomValue(olderSettledThreads.shelfAtom(shelfScopes));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the requested older settled pages into the thread family registry while shown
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests more older settled pages when the listed threads cannot fill the visible count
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

export interface OlderSettledFolderShelf {
  readonly key: string;
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  readonly environments: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>;
  readonly pages: ReadonlyMap<EnvironmentId, number>;
  readonly visibleCount: number;
  readonly isListed: (thread: EnvironmentThreadShell) => boolean;
  /** Older settled threads in this folder that are not local; add to local Settled rows. */
  readonly unloadedCount: (threads: ReadonlyArray<EnvironmentThreadShell>) => number;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly retry: () => void;
}

/**
 * Per-folder older-settled shelves for boring mode: keeps independent cursors and mounted pages
 * per folder, while collapsed folders (or a collapsed Settled shelf) mount zero pages and issue
 * zero RPCs.
 */
export function useOlderSettledFolderShelves(input: {
  readonly settledShelfExpanded: boolean;
  readonly folders: ReadonlyArray<OlderSettledFolderInput>;
}) {
  const [requestedByFolder, setRequestedByFolder] = useState<
    ReadonlyMap<
      string,
      { readonly scopeKey: string; readonly pages: ReadonlyMap<EnvironmentId, number> }
    >
  >(() => new Map());

  const effectiveRequested = new Map<string, ReadonlyMap<EnvironmentId, number>>();
  const scopeKeyByFolder = new Map<string, string>();
  const atomInputs: OlderSettledFolderShelfInput[] = [];
  const mountEntries: Array<{ readonly scope: OlderSettledScope; readonly pages: number }> = [];

  const normalized = input.folders.map((folder) => {
    const scopes = sortOlderSettledScopes(folder.scopes);
    const scopeKey = JSON.stringify(scopes);
    scopeKeyByFolder.set(folder.key, scopeKey);
    const active = input.settledShelfExpanded && folder.expanded && folder.visibleCount > 0;
    const entry = requestedByFolder.get(folder.key);
    const pages = active && entry?.scopeKey === scopeKey ? entry.pages : NO_PAGES;
    if (pages.size > 0) effectiveRequested.set(folder.key, pages);
    const shelfScopes = scopes.map((scope) => ({
      scope,
      pages: pages.get(scope.environmentId) ?? 0,
    }));
    atomInputs.push({ key: folder.key, scopes: shelfScopes });
    for (const item of shelfScopes) {
      if (item.pages > 0) mountEntries.push(item);
    }
    return {
      key: folder.key,
      scopes,
      pages,
      shelfScopes,
      visibleCount: active ? folder.visibleCount : 0,
    };
  });

  const mountKey = JSON.stringify(mountEntries);
  const shelves = useAtomValue(olderSettledThreads.folderShelvesAtom(atomInputs));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts requested per-folder older settled pages into the thread family registry while expanded
  useEffect(() => {
    const releases = (JSON.parse(mountKey) as typeof mountEntries).map(({ scope, pages }) =>
      threadFamilies.mountRows(
        appAtomRegistry,
        scope.environmentId,
        olderSettledThreads.rowsKey(scope, pages),
        olderSettledThreads.pageRowsAtom(scope, pages),
      ),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [mountKey]);

  const folders: OlderSettledFolderShelf[] = normalized.map((folder) => {
    const environments = shelves.get(folder.key) ?? NO_ENVIRONMENTS;
    const state = resolveOlderSettledFolderState({
      scopes: folder.scopes,
      environments,
      pages: folder.pages,
      threads: EMPTY_THREADS,
    });
    return {
      key: folder.key,
      scopes: folder.scopes,
      environments,
      pages: folder.pages,
      visibleCount: folder.visibleCount,
      isListed: (thread) => isListedSettledThread(thread.source, state.frontier),
      unloadedCount: (threads) =>
        resolveOlderSettledFolderState({
          scopes: folder.scopes,
          environments,
          pages: folder.pages,
          threads,
        }).unloadedCount,
      loading: state.loading,
      failed: state.failed,
      retry: () => {
        for (const { scope, pages } of folder.shelfScopes) {
          if (pages > 0) {
            olderSettledThreads.retryPages(appAtomRegistry, scope, pages);
          }
        }
      },
    };
  });

  return {
    folders,
    byKey: new Map(folders.map((folder) => [folder.key, folder] as const)),
    requested: effectiveRequested,
    grow: (next: ReadonlyMap<string, ReadonlyMap<EnvironmentId, number>>) =>
      setRequestedByFolder(() => {
        const updated = new Map<
          string,
          { readonly scopeKey: string; readonly pages: ReadonlyMap<EnvironmentId, number> }
        >();
        for (const [key, pages] of next) {
          const scopeKey = scopeKeyByFolder.get(key);
          if (scopeKey !== undefined && pages.size > 0) {
            updated.set(key, { scopeKey, pages });
          }
        }
        return updated;
      }),
  };
}

/**
 * Reads the next pages for any expanded Settled folder listing fewer rows than its `visibleCount`.
 * Returns the set of folder keys whose failed page leaves them short, so only Retry can advance.
 */
export function useOlderSettledFolderShelvesGrowth(
  shelves: ReturnType<typeof useOlderSettledFolderShelves>,
  listedCountByFolderKey: ReadonlyMap<string, number>,
): ReadonlySet<string> {
  const wanted = wantedOlderSettledFolderPages({
    requested: shelves.requested,
    folders: shelves.folders.map((folder) => ({
      key: folder.key,
      environments: folder.environments,
      listedCount: listedCountByFolderKey.get(folder.key) ?? 0,
      visibleCount: folder.visibleCount,
    })),
  });
  const { grow, requested } = shelves;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests more older settled pages when an expanded folder's listed threads cannot fill its visible count
  useEffect(() => {
    if (wanted !== requested) grow(wanted);
  }, [wanted, requested, grow]);
  return new Set(
    shelves.folders.flatMap((folder) =>
      folder.failed && (listedCountByFolderKey.get(folder.key) ?? 0) < folder.visibleCount
        ? [folder.key]
        : [],
    ),
  );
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
