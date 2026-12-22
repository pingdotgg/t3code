import {
  filterSearchableThreads,
  groupProjectIdsByEnvironment,
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchRemainder,
  threadSearchSubject,
  type EnvironmentThreadSearchMatch,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { useMemo, useState } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { useThreadSearch } from "../../state/queries";

const NO_MATCHES: ReadonlyMap<string, EnvironmentThreadSearchMatch> = new Map();

/**
 * Shared thread-list search state: scopes multi-environment server search,
 * matches non-scratch project titles and environment labels, and returns a
 * stable map of settled message matches for list rows and `useThreadList`.
 */
export function useThreadListSearchMatches(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environmentLabelsById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly query: string;
}) {
  const [now] = useState(() => Date.now());
  const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
  const environmentLabelById =
    input.environmentLabelsById.size <= 1 ? undefined : input.environmentLabelsById;
  const projectTitleByKey = useMemo(
    () =>
      new Map(
        input.projects
          .filter((project) => !project.isScratch)
          .map(
            (project) =>
              [scopedProjectKey(project.environmentId, project.id), project.title] as const,
          ),
      ),
    [input.projects],
  );
  const environmentLabels =
    environmentLabelById === undefined
      ? undefined
      : Object.fromEntries(
          input.environmentIds.flatMap((environmentId) => {
            const label = environmentLabelById.get(environmentId);
            return label === undefined ? [] : [[environmentId, label]];
          }),
        );
  const search = useThreadSearch(input.environmentIds, input.query, {
    includeArchived: true,
    ...(input.projectRefs === null
      ? {}
      : { projectIdsByEnvironment: groupProjectIdsByEnvironment(input.projectRefs) }),
    ...(environmentLabels === undefined ? {} : { environmentLabels }),
  });
  const rankedKeys = useMemo(() => {
    if (search.matches.length === 0) return [];
    const subjectByKey = new Map(
      filterSearchableThreads(input.threads).map((thread) => [
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
        threadSearchSubject(
          thread,
          projectTitleByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ?? null,
          environmentLabelById?.get(thread.environmentId) ?? null,
        ),
      ]),
    );
    return rankMessageMatches(
      search.matches,
      (match) => subjectByKey.get(threadSearchMatchKey(match)),
      foldSearchQuery(search.query),
      now,
      { picks: false },
    ).map(threadSearchMatchKey);
  }, [environmentLabelById, input.threads, now, projectTitleByKey, search.matches, search.query]);
  // A list shows every match, so nothing is cut; late ones go below once settled.
  const order = nextShownOrder(shownOrder, search.query, rankedKeys, Number.POSITIVE_INFINITY, {
    locked: search.isSettled,
  });
  if (order !== shownOrder) setShownOrder(order);
  const archivedMatchesByKey = useMemo(() => {
    if (search.archivedMatches.length === 0) return NO_MATCHES;
    return new Map(
      search.archivedMatches.map((match) => [threadSearchMatchKey(match), match] as const),
    );
  }, [search.archivedMatches]);
  const archivedMatchedThreadKeys = useMemo(
    () => new Set(archivedMatchesByKey.keys()),
    [archivedMatchesByKey],
  );
  const searchMatches = useMemo(() => {
    if (order.keys.length === 0 && archivedMatchesByKey.size === 0) return NO_MATCHES;
    const matchByKey = new Map(search.matches.map((match) => [threadSearchMatchKey(match), match]));
    const merged = new Map<string, EnvironmentThreadSearchMatch>();
    for (const key of order.keys) {
      const match = matchByKey.get(key);
      if (match) merged.set(key, match);
    }
    for (const [key, match] of archivedMatchesByKey) {
      if (!merged.has(key)) merged.set(key, match);
    }
    return merged;
  }, [archivedMatchesByKey, order, search.matches]);
  return {
    search,
    searchMatches,
    remainder: threadSearchRemainder(search),
    archivedThreads: search.archivedThreads,
    archivedMatchedThreadKeys,
    projectTitleByKey,
    environmentLabelById,
  };
}
