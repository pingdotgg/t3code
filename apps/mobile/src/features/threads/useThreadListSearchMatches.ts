import {
  filterSearchableThreads,
  groupProjectIdsByEnvironment,
  leadFor,
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type EnvironmentThreadSearchMatch,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { canLeadThreadList } from "@t3tools/client-runtime/state/thread-list";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { useMemo, useState } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { useThreadSearch } from "../../state/queries";

const NO_MATCHES: ReadonlyMap<string, EnvironmentThreadSearchMatch & { readonly leads: boolean }> =
  new Map();

/**
 * Shared thread-list search state: scopes multi-environment server search,
 * matches the project names rows show (scratch projects aside) and environment
 * labels, and returns a stable map of settled message matches for list rows and
 * `useThreadList`.
 */
export function useThreadListSearchMatches(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly environmentLabelsById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly query: string;
  readonly selectedThreadKey: string | null;
}) {
  const [now] = useState(() => Date.now());
  const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
  const environmentLabelById =
    input.environmentLabelsById.size <= 1 ? undefined : input.environmentLabelsById;
  const { projects, projectDisplayNameByKey } = input;
  const projectTitleByKey = useMemo(
    () =>
      new Map(
        projects
          .filter((project) => !project.isScratch)
          .map((project) => {
            const key = scopedProjectKey(project.environmentId, project.id);
            return [key, projectDisplayNameByKey.get(key) ?? project.title] as const;
          }),
      ),
    [projects, projectDisplayNameByKey],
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
    ...(input.projectRefs === null
      ? {}
      : { projectIdsByEnvironment: groupProjectIdsByEnvironment(input.projectRefs) }),
    ...(environmentLabels === undefined ? {} : { environmentLabels }),
  });
  const hasMatches = search.matches.length > 0;
  const subjectByKey = useMemo(
    () =>
      new Map(
        (hasMatches ? filterSearchableThreads(input.threads) : []).map((thread) => [
          threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
          threadSearchSubject(
            thread,
            projectTitleByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ?? null,
            environmentLabelById?.get(thread.environmentId) ?? null,
          ),
        ]),
      ),
    [environmentLabelById, hasMatches, input.threads, projectTitleByKey],
  );
  const rankedKeys = useMemo(() => {
    if (search.matches.length === 0) return [];
    return rankMessageMatches(
      search.matches,
      (match) => subjectByKey.get(threadSearchMatchKey(match)),
      foldSearchQuery(search.query),
      now,
      { picks: false },
    ).map(threadSearchMatchKey);
  }, [now, search.matches, search.query, subjectByKey]);
  const matchByKey = useMemo(
    () => new Map(search.matches.map((match) => [threadSearchMatchKey(match), match])),
    [search.matches],
  );
  // A list shows every match, so nothing is cut; late ones go below once settled.
  const order = nextShownOrder(shownOrder, search.query, rankedKeys, Number.POSITIVE_INFINITY, {
    locked: search.isSettled,
    canLead: (key) =>
      canLeadThreadList({
        match: matchByKey.get(key),
        subject: subjectByKey.get(key),
        openThreadKey: input.selectedThreadKey,
        query: search.query,
        now,
      }),
  });
  if (order !== shownOrder) setShownOrder(order);
  const leadKey = leadFor(order, input.query);
  const searchMatches = useMemo(() => {
    if (order.keys.length === 0) return NO_MATCHES;
    return new Map(
      order.keys.flatMap((key) => {
        const match = matchByKey.get(key);
        return match ? [[key, { ...match, leads: key === leadKey }] as const] : [];
      }),
    );
  }, [leadKey, matchByKey, order]);
  return {
    search,
    searchMatches,
    projectTitleByKey,
    environmentLabelById,
  };
}
