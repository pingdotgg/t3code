import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ProjectId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";

import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { reconcileProjectRailVisibility, useProjectRailStore } from "../projectRailStore";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { projectSnapshotEnvironmentIdsAtom } from "../state/projects";
import { buildThreadRouteParams } from "../threadRoutes";
import type { ProjectRailProps } from "./ProjectRail";
import {
  buildProjectRailActivity,
  buildProjectRailEntries,
  buildProjectRailSelection,
  resolveAdjacentProjectKey,
  type ProjectRailDirection,
  type ProjectRailEntry,
} from "./ProjectRail.logic";

interface UseProjectRailControllerInput {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeDraftIdForRows: DraftId | null;
  readonly routeDraftThread: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null;
  readonly routeThreadRef: ScopedThreadRef | null;
  readonly chosenProjectScopeKeys: readonly string[];
  readonly isMobile: boolean;
  readonly setOpenMobile: (open: boolean) => void;
  readonly setProjectScopeKeys: (keys: readonly string[]) => void;
  readonly toggleProjectScopeKey: (key: string, environmentId?: EnvironmentId) => void;
  readonly startThreadInProjectFolder: (group: SidebarProjectSnapshot) => void;
  readonly onGroupContextMenu: (
    entry: ProjectRailEntry<SidebarProjectSnapshot>,
    position: { x: number; y: number },
  ) => void;
  readonly onAddProject: () => void;
}

export function useProjectRailController(input: UseProjectRailControllerInput): {
  readonly railProps: ProjectRailProps;
  readonly navigateAdjacentProject: (direction: ProjectRailDirection) => boolean;
} {
  const router = useRouter();
  const sidebarThreadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const railThreads = filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const railDraftSessions = useComposerDraftStore(
    useShallow((store) =>
      Object.entries(store.draftThreadsByThreadKey)
        .filter(
          ([draftId, session]) =>
            session.promotedTo == null &&
            (draftId === input.routeDraftIdForRows ||
              composerDraftHasUserContent(store.draftsByThreadKey[draftId])),
        )
        .map(([, session]) => session),
    ),
  );
  const railEntries = buildProjectRailEntries({
    groups: input.scopeGroups,
    primaryEnvironmentId: input.primaryEnvironmentId,
    onlineEnvironmentIds: new Set(input.connectedEnvironmentIds),
    environmentLabelById: input.environmentLabelById,
    sessionProjectRefs: [...railThreads, ...railDraftSessions],
  });
  const railPreferences = useProjectRailStore((state) => state.byEnvironment);
  const railGroups = railEntries.map((entry) => entry.group);
  const rawSnapshotEnvironmentIds = useAtomValue(projectSnapshotEnvironmentIdsAtom);
  const snapshotEnvironmentIds =
    input.excludedEnvironmentIds.size === 0
      ? rawSnapshotEnvironmentIds
      : rawSnapshotEnvironmentIds.filter((id) => !input.excludedEnvironmentIds.has(id));
  const effectiveRailPreferences = reconcileProjectRailVisibility(
    railPreferences,
    railGroups,
    snapshotEnvironmentIds,
  );
  const railVisibleProjectKeys = new Set(
    railEntries
      .filter((entry) =>
        entry.group.memberProjectRefs.some(
          (ref) => effectiveRailPreferences[ref.environmentId]?.visibility[ref.projectId] === true,
        ),
      )
      .map((entry) => entry.key),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist first-seen project visibility as environment snapshots arrive.
  useEffect(() => {
    if (!input.isMobile) {
      useProjectRailStore.getState().reconcile(railGroups, snapshotEnvironmentIds);
    }
  }, [railGroups, snapshotEnvironmentIds, input.isMobile]);
  const setRailGroupsVisible = useStableCallback(
    (entries: Readonly<typeof railEntries>, visible: boolean) => {
      useProjectRailStore.getState().setVisible(
        entries.flatMap((entry) => entry.group.memberProjectRefs),
        visible,
      );
    },
  );
  // The dot speaks for rows the sidebar actually lists; threads shown under a
  // parent (subagents, delegated children) stay out of the count.
  const railActivityByProjectKey = buildProjectRailActivity({
    groups: railEntries.map((entry) => ({
      projectKey: entry.key,
      environmentId: entry.environmentId,
      memberProjectRefs: entry.group.memberProjectRefs,
    })),
    threads: railThreads,
  });
  const railSelectionByProjectKey = buildProjectRailSelection({
    selectedProjectKeys: input.chosenProjectScopeKeys,
    entries: railEntries,
  });
  const openProjectGroupFromRail = useStableCallback(
    (entry: (typeof railEntries)[number], additive: boolean) => {
      const group = entry.group;
      const scopeKey = entry.key;
      if (additive) {
        input.toggleProjectScopeKey(group.projectKey, entry.environmentId);
        return;
      }
      if (!(
        input.chosenProjectScopeKeys.length === 1 && input.chosenProjectScopeKeys[0] === scopeKey
      )) {
        input.setProjectScopeKeys([scopeKey]);
      }
      const memberProjectKeys = new Set(
        group.memberProjectRefs.map(
          (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
        ),
      );
      const routeProjectKey = input.routeDraftThread
        ? `${input.routeDraftThread.environmentId}:${input.routeDraftThread.projectId}`
        : input.routeThreadRef
          ? (() => {
              const shell = input.threads.find(
                (thread) =>
                  thread.environmentId === input.routeThreadRef!.environmentId &&
                  thread.id === input.routeThreadRef!.threadId,
              );
              return shell ? `${shell.environmentId}:${shell.projectId}` : null;
            })()
          : null;
      // Rescoping must not yank the main view when it already shows this project.
      if (routeProjectKey !== null && memberProjectKeys.has(routeProjectKey)) return;
      const latestThread =
        sortThreads(
          input.threads.filter(
            (thread) =>
              thread.archivedAt === null &&
              thread.deletedAt === null &&
              memberProjectKeys.has(`${thread.environmentId}:${thread.projectId}`),
          ),
          sidebarThreadSortOrder,
        )[0] ?? null;
      if (input.isMobile) input.setOpenMobile(false);
      if (latestThread) {
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(latestThread.environmentId, latestThread.id),
          ),
        });
        return;
      }
      input.startThreadInProjectFolder(group);
    },
  );
  const navigateAdjacentProject = useStableCallback((direction: ProjectRailDirection) => {
    const routeProjectKey = input.routeDraftThread
      ? `${input.routeDraftThread.environmentId}:${input.routeDraftThread.projectId}`
      : input.routeThreadRef
        ? (() => {
            const shell = input.threads.find(
              (thread) =>
                thread.environmentId === input.routeThreadRef!.environmentId &&
                thread.id === input.routeThreadRef!.threadId,
            );
            return shell ? `${shell.environmentId}:${shell.projectId}` : null;
          })()
        : null;
    const anchorEntry =
      railEntries.find((entry) =>
        entry.group.memberProjectRefs.some(
          (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}` === routeProjectKey,
        ),
      ) ??
      (input.chosenProjectScopeKeys.length === 1
        ? railEntries.find(
            (entry) =>
              entry.group.projectKey === input.chosenProjectScopeKeys[0] ||
              entry.key === input.chosenProjectScopeKeys[0],
          )
        : undefined);
    const targetProjectKey = resolveAdjacentProjectKey({
      projectKeys: railEntries
        .filter((entry) => !entry.offline && railVisibleProjectKeys.has(entry.key))
        .map((entry) => entry.key),
      currentProjectKey: anchorEntry?.key ?? null,
      direction,
    });
    const targetEntry = railEntries.find((entry) => entry.key === targetProjectKey);
    if (!targetEntry) return false;
    openProjectGroupFromRail(targetEntry, false);
    return true;
  });

  return {
    railProps: {
      entries: railEntries,
      machineByEnvironmentId: input.environmentMachineById,
      visibleProjectKeys: railVisibleProjectKeys,
      onVisibilityChange: setRailGroupsVisible,
      activityByProjectKey: railActivityByProjectKey,
      selectionByProjectKey: railSelectionByProjectKey,
      allProjectsSelected: input.chosenProjectScopeKeys.length === 0,
      onOpenAllProjects: () => input.setProjectScopeKeys([]),
      onOpenGroup: openProjectGroupFromRail,
      onGroupContextMenu: input.onGroupContextMenu,
      onAddProject: input.onAddProject,
    },
    navigateAdjacentProject,
  };
}
