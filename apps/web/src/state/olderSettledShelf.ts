import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isListedSettledThread,
  projectThreadCount,
  settledShelfFrontier,
  sortOlderSettledScopes,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettledScope,
  type OlderSettledShelfEnvironment,
  type ProjectThreadCount,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { olderSettledThreads, projectRecentDelegated, threadFamilies } from "./threads";

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();

type ShelfScope = { readonly scope: OlderSettledScope; readonly pages: number };

export function projectConversationScopes(
  projects: readonly ScopedProjectRef[],
): OlderSettledScope[] {
  const projectIdsByEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const { environmentId, projectId } of projects) {
    const ids = projectIdsByEnvironment.get(environmentId) ?? [];
    ids.push(projectId);
    projectIdsByEnvironment.set(environmentId, ids);
  }
  return Array.from(projectIdsByEnvironment, ([environmentId, projectIds]) => ({
    environmentId,
    projectIds,
  }));
}

function useMountOlderSettledPages(shelfScopes: readonly ShelfScope[]) {
  const shelfKey = JSON.stringify(shelfScopes.filter(({ pages }) => pages > 0));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the requested older settled pages into the thread family registry while shown
  useEffect(() => {
    const releases = (JSON.parse(shelfKey) as typeof shelfScopes).map(({ scope, pages }) =>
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
  }, [shelfKey]);
}

function readShelfPages(
  shelfScopes: readonly ShelfScope[],
  shelf: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>,
) {
  const pagesOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.pages;
  const frontier = settledShelfFrontier([...shelf.values()]);
  const loaded = shelfScopes.filter(({ pages }) => pages > 0);
  return {
    isListed: (thread: EnvironmentThreadShell) => isListedSettledThread(thread.source, frontier),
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
  const shelf = useAtomValue(olderSettledThreads.shelfAtom(shelfScopes));
  useMountOlderSettledPages(shelfScopes);
  return {
    ...readShelfPages(shelfScopes, shelf),
    environments: shelf,
    visibleCount: input.expanded ? input.visibleCount : 0,
    pages,
    grow: (next: ReadonlyMap<EnvironmentId, number>) => setRequested({ scopeKey, pages: next }),
    unloadedCount: (threads: ReadonlyArray<EnvironmentThreadShell>) =>
      unloadedOlderSettledCount({
        olderSettled: (environmentId) => shelf.get(environmentId)?.older ?? null,
        scopes,
        threads,
      }),
  };
}

type ProjectShelfScopes = ReadonlyArray<readonly [string, readonly ShelfScope[]]>;

const projectShelvesAtom = Atom.family((key: string) => {
  const scopes = JSON.parse(key) as ProjectShelfScopes;
  return Atom.make(
    (get) =>
      new Map(scopes.map(([key, shelf]) => [key, get(olderSettledThreads.shelfAtom(shelf))])),
  );
});

export function useProjectConversationShelves(
  projects: ReadonlyArray<{
    readonly key: string;
    readonly members: readonly ScopedProjectRef[];
    readonly settledThreads: readonly EnvironmentThreadShell[];
    readonly visibleCount: number;
  }>,
) {
  const [requested, setRequested] = useState<ReadonlyMap<string, typeof NO_PAGES>>(new Map());
  const shelves = projects
    .map((project) => {
      const scopes = sortOlderSettledScopes(projectConversationScopes(project.members));
      const key = JSON.stringify([project.key, scopes]);
      const pages = requested.get(key) ?? NO_PAGES;
      return {
        project,
        key,
        pages,
        scopes: scopes.map((scope) => ({ scope, pages: pages.get(scope.environmentId) ?? 0 })),
      };
    })
    .sort((left, right) => left.key.localeCompare(right.key));
  const environmentsByShelf = useAtomValue(
    projectShelvesAtom(JSON.stringify(shelves.map(({ key, scopes }) => [key, scopes]))),
  );
  useMountOlderSettledPages(shelves.flatMap(({ scopes }) => scopes));
  const nextRequested = new Map<string, typeof NO_PAGES>();
  let requestsChanged = false;
  const views = new Map<string, ReturnType<typeof readShelfPages> & { hasOlderPages: boolean }>();
  for (const { project, key, scopes, pages } of shelves) {
    const environments = environmentsByShelf.get(key);
    if (environments === undefined) continue;
    const shelf = readShelfPages(scopes, environments);
    const listed = project.settledThreads.filter(shelf.isListed);
    const wanted = wantedOlderSettledPages({
      requested: pages,
      environments,
      listedCount: listed.length,
      visibleCount: project.visibleCount,
    });
    if (wanted.size > 0) nextRequested.set(key, wanted);
    if (wanted !== pages) requestsChanged = true;
    const hasOlderPages = [...environments.values()].some(({ pages }) => pages.frontier !== null);
    views.set(project.key, { ...shelf, hasOlderPages });
  }
  const next = requestsChanged || nextRequested.size !== requested.size ? nextRequested : requested;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches enough older settled pages to fill each expanded project folder
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the external shelf response determines which page subscription to open next
    if (next !== requested) setRequested(next);
  }, [next, requested]);
  return views;
}

export function useProjectRecentDelegatedThreads(
  scopes: ReadonlyMap<EnvironmentId, ReadonlySet<ProjectId>>,
) {
  const keys = JSON.stringify(
    Array.from(
      scopes,
      ([environmentId, projectIds]) =>
        [environmentId, projectRecentDelegated.scopeKey(environmentId, [...projectIds])] as const,
    ).sort(([left], [right]) => left.localeCompare(right)),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts recent delegated rows into the thread family registry while the folder view is active
  useEffect(() => {
    const releases = (JSON.parse(keys) as ReadonlyArray<readonly [EnvironmentId, string]>).map(
      ([environmentId, key]) =>
        threadFamilies.mountRows(
          appAtomRegistry,
          environmentId,
          `recent-delegated:${key}`,
          projectRecentDelegated.rowsAtom(key),
        ),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [keys]);
}

/** Reads the next pages while the shelf lists fewer rows than it shows. */
export function useOlderSettledShelfGrowth(
  shelf: ReturnType<typeof useOlderSettledShelf>,
  listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>,
) {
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
}

/** Older settled threads in these projects that the client has not loaded. */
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

/** The thread count a project menu shows and a removal confirm deletes. */
export function readProjectThreadCount(
  members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ProjectThreadCount {
  return projectThreadCount({
    olderSettled: (environmentId) =>
      appAtomRegistry.get(olderSettledThreads.olderSettledAtom(environmentId)),
    projects: members.map((member) => ({
      environmentId: member.environmentId,
      projectId: member.id,
    })),
    threads,
  });
}
