import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  countThreadsAwaitingUser,
  threadListTabProjectKeys,
  type ThreadListTab,
} from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId } from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react-native";
import { AsyncResult } from "effect/reactivity";
import { type RefObject, useMemo, useState } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import type { HomeProjectScope } from "./homeThreadList";

/**
 * The thread list's tab, saved per device, and the scope it lists: the Projects tab's project
 * filter or every project of the tab, and whether agent-started threads stay out.
 */
export function useThreadListTab(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  /** The project filter, which applies in the Projects tab only. */
  readonly filterScope: HomeProjectScope | null;
}) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const tab: ThreadListTab = saved?.threadListTab ?? "projects";
  const showAgentStartedThreads = saved?.showAgentStartedThreads === true;
  const { projects, threads, environmentId } = input;
  const tabProjectKeys = useMemo(
    () => ({
      projects: threadListTabProjectKeys(projects, "projects"),
      "no-project": threadListTabProjectKeys(projects, "no-project"),
    }),
    [projects],
  );
  const tabProjectRefs = useMemo(
    () =>
      projects.flatMap((project) =>
        tabProjectKeys[tab].has(scopedProjectKey(project.environmentId, project.id))
          ? [{ environmentId: project.environmentId, projectId: project.id }]
          : [],
      ),
    [projects, tabProjectKeys, tab],
  );
  const awaitingUser = useMemo(
    () => ({
      projects: countThreadsAwaitingUser(threads, {
        environmentId,
        excludedProjectKeys: tabProjectKeys["no-project"],
      }),
      "no-project": countThreadsAwaitingUser(threads, {
        environmentId,
        scopedProjectKeys: tabProjectKeys["no-project"],
        excludeAgentCreated: !showAgentStartedThreads,
      }),
    }),
    [threads, environmentId, tabProjectKeys, showAgentStartedThreads],
  );
  const filterScope = tab === "projects" ? input.filterScope : null;
  return {
    tab,
    showAgentStartedThreads,
    excludeAgentCreated: tab === "no-project" && !showAgentStartedThreads,
    filterScope,
    // Projects lists everything but scratch, so threads of projects not loaded yet stay listed.
    projectRefs: filterScope?.projectRefs ?? (tab === "no-project" ? tabProjectRefs : null),
    excludedProjectKeys: tab === "no-project" ? undefined : tabProjectKeys["no-project"],
    settledProjectRefs: filterScope?.projectRefs ?? tabProjectRefs,
    awaitingUser,
    setTab: (next: ThreadListTab) => void savePreferences({ threadListTab: next }),
    toggleShowAgentStartedThreads: () =>
      void savePreferences({
        transform: (current) => ({
          showAgentStartedThreads: current.showAgentStartedThreads !== true,
        }),
      }),
  };
}

export type ThreadListTabState = ReturnType<typeof useThreadListTab>;

interface ThreadListTabAnchor {
  readonly key: string;
  /** How far the row's top sat above the viewport's start. */
  readonly offset: number;
}

type ThreadListTabAnchors = Map<ThreadListTab, ThreadListTabAnchor | null>;

function rememberTabAnchor(
  anchors: ThreadListTabAnchors,
  tab: ThreadListTab,
  anchor: ThreadListTabAnchor | null,
) {
  anchors.set(tab, anchor);
}

/**
 * Where each tab of one thread list was left. Key the list by its tab: each tab gets a list of its
 * own, so no row animates across a switch, and it starts on the row it was left on.
 */
export function useThreadListTabPositions(listRef: RefObject<LegendListRef | null>) {
  const [anchors] = useState<ThreadListTabAnchors>(() => new Map());
  return {
    /** Records the row at the top as the list switches away from `tab`. */
    leave: (tab: ThreadListTab) =>
      rememberTabAnchor(
        anchors,
        tab,
        listRef.current?.anchorVisibleContent({ hold: false }) ?? null,
      ),
    /**
     * Where the tab's list starts: on its row, or at the top for a tab a switch shows first.
     * Undefined until the first switch, so a list keeps its own startup position.
     */
    start: (
      tab: ThreadListTab,
      rows: ReadonlyArray<{ readonly key: string }>,
    ): { readonly index: number; readonly viewOffset: number } | "top" | undefined => {
      if (anchors.size === 0) return undefined;
      const anchor = anchors.get(tab);
      const index = anchor ? rows.findIndex((row) => row.key === anchor.key) : -1;
      return anchor && index >= 0 ? { index, viewOffset: -anchor.offset } : "top";
    },
  };
}
