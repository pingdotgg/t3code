import { RegistryContext } from "@effect/atom-react";
import { executeAtomQuery } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type {
  SpaceAllPagesResult,
  SpaceAllPagesSort,
  SpaceCursor,
  SpaceId,
  SpacePageListResult,
  SpacePageSummary,
} from "@t2code/contracts/spaces";
import { useContext, useState } from "react";
import { useEnvironmentQuery } from "../state/query";
import { spacesEnvironment } from "../state/spaces";
import { useSpacesFeatures } from "./pageActions";

export interface SpaceLibraryRow {
  readonly page: SpacePageSummary;
  readonly spaceTitle?: string;
  readonly parentTitle?: string;
  readonly snippet?: string;
}

export const DEFAULT_LIBRARY_SORT: SpaceAllPagesSort = { by: "edited", direction: "desc" };

/** A second click on the active column flips its direction; a new column starts where it reads best. */
export function toggleLibrarySort(
  current: SpaceAllPagesSort,
  by: SpaceAllPagesSort["by"],
): SpaceAllPagesSort {
  if (current.by === by) return { by, direction: current.direction === "asc" ? "desc" : "asc" };
  return { by, direction: by === "title" ? "asc" : "desc" };
}

interface Window {
  readonly rows: ReadonlyArray<SpaceLibraryRow>;
  readonly nextCursor: SpaceCursor | null;
}

const fromAll = (result: SpaceAllPagesResult): Window => ({
  rows: result.items,
  nextCursor: result.nextCursor,
});
const fromSpace = (result: SpacePageListResult): Window => ({
  rows: result.items.map((page) => ({ page, spaceTitle: result.space.title })),
  nextCursor: result.nextCursor,
});

const NO_EXTRAS = { base: null, windows: [] as ReadonlyArray<Window> };

/**
 * Pages in bounded windows. The first window is a live query; later ones are fetched on demand and
 * dropped whenever the first window is fetched again, because a cursor is only meaningful
 * for the data it followed.
 */
export function useSpacePageLibrary(input: {
  readonly environmentId: EnvironmentId;
  readonly spaceId?: SpaceId;
  readonly sort: SpaceAllPagesSort;
  readonly limit: number;
}) {
  const { environmentId, spaceId, sort, limit } = input;
  const registry = useContext(RegistryContext);
  const sorted = useSpacesFeatures(environmentId).pageLibrary === true;
  // Without the capability a keyed all-pages request would silently return every space.
  const rootsOnly = spaceId !== undefined && !sorted;
  const allAtom = (cursor?: SpaceCursor) =>
    spacesEnvironment.allPages({
      environmentId,
      input: {
        environmentId,
        limit,
        ...(sorted ? { ...(spaceId ? { spaceId } : {}), sort } : {}),
        ...(cursor ? { cursor } : {}),
      },
    });
  const rootsAtom = (cursor?: SpaceCursor) =>
    spaceId
      ? spacesEnvironment.pages({
          environmentId,
          input: { environmentId, spaceId, limit, ...(cursor ? { cursor } : {}) },
        })
      : null;
  const allQuery = useEnvironmentQuery(rootsOnly ? null : allAtom());
  const rootsQuery = useEnvironmentQuery(rootsOnly ? rootsAtom() : null);
  const query = rootsOnly ? rootsQuery : allQuery;
  const base = rootsOnly ? rootsQuery.data : allQuery.data;
  const firstWindow = rootsQuery.data
    ? fromSpace(rootsQuery.data)
    : allQuery.data
      ? fromAll(allQuery.data)
      : null;

  const [state, setState] = useState<{
    base: object | null;
    windows: ReadonlyArray<Window>;
  }>(NO_EXTRAS);
  const [more, setMore] = useState<{ loading: boolean; failed: boolean }>({
    loading: false,
    failed: false,
  });
  const windows = base && state.base === base ? state.windows : NO_EXTRAS.windows;
  const nextCursor = firstWindow ? (windows.at(-1) ?? firstWindow).nextCursor : null;

  const seen = new Set<string>();
  const rows: SpaceLibraryRow[] = [];
  for (const window of firstWindow ? [firstWindow, ...windows] : [])
    for (const row of window.rows) {
      if (seen.has(row.page.id)) continue;
      seen.add(row.page.id);
      rows.push(row);
    }

  const fetchWindow = async (cursor: SpaceCursor): Promise<Window | null> => {
    const options = { refresh: true, reportFailure: false } as const;
    const roots = rootsOnly ? rootsAtom(cursor) : null;
    if (roots) {
      const result = await executeAtomQuery(registry, roots, options);
      return result._tag === "Success" ? fromSpace(result.value) : null;
    }
    const result = await executeAtomQuery(registry, allAtom(cursor), options);
    return result._tag === "Success" ? fromAll(result.value) : null;
  };
  const loadMore = async () => {
    if (!base || !nextCursor || more.loading) return;
    setMore({ loading: true, failed: false });
    const window = await fetchWindow(nextCursor);
    if (!window) return setMore({ loading: false, failed: true });
    setState((previous) => ({
      base,
      windows: [...(previous.base === base ? previous.windows : []), window],
    }));
    setMore({ loading: false, failed: false });
  };
  const refresh = () => {
    setState(NO_EXTRAS);
    setMore({ loading: false, failed: false });
    query.refresh();
  };

  return {
    rows,
    ready: firstWindow !== null,
    error: query.error,
    sorted,
    hasMore: nextCursor !== null,
    loadingMore: more.loading,
    loadMoreFailed: more.failed,
    loadMore,
    refresh,
  };
}
