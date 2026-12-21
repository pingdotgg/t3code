import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ProjectId,
  ScopedThreadRef,
  SidebarThreadSortOrder,
} from "@t3tools/contracts";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import { memo, useEffect } from "react";
import { useShallow } from "zustand/react/shallow";

import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { reconcileProjectRailVisibility, useProjectRailStore } from "../projectRailStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { projectSnapshotEnvironmentIdsAtom } from "../state/projects";
import { buildThreadRouteParams } from "../threadRoutes";
import { ProjectRail } from "./ProjectRail";
import {
  buildProjectRailActivity,
  buildProjectRailEntries,
  buildProjectRailSelection,
  resolveAdjacentProjectKey,
  selectRailTargetThread,
  type ProjectRailDirection,
  type ProjectRailEntry,
} from "./ProjectRail.logic";

export interface SidebarProjectRailProps {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly excludedEnvironmentIds: readonly EnvironmentId[];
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
  readonly toggleProjectScopeKey: (
    key: string,
    environmentId?: EnvironmentId,
    visibleEnvironmentIds?: ReadonlySet<EnvironmentId>,
  ) => void;
  readonly startThreadInProjectFolder: (group: SidebarProjectSnapshot) => void;
  readonly onGroupContextMenu: (
    entry: ProjectRailEntry<SidebarProjectSnapshot>,
    position: { x: number; y: number },
  ) => void;
  readonly onAddProject: () => void;
}

function resolveRouteProjectKey(
  routeDraftThread: SidebarProjectRailProps["routeDraftThread"],
  routeThreadRef: ScopedThreadRef | null,
  threads: readonly EnvironmentThreadShell[],
): string | null {
  if (routeDraftThread) {
    return `${routeDraftThread.environmentId}:${routeDraftThread.projectId}`;
  }
  if (!routeThreadRef) return null;
  const shell = threads.find(
    (thread) =>
      thread.environmentId === routeThreadRef.environmentId &&
      thread.id === routeThreadRef.threadId,
  );
  return shell ? `${shell.environmentId}:${shell.projectId}` : null;
}

function openRailProjectGroup(input: {
  readonly entry: ProjectRailEntry<SidebarProjectSnapshot>;
  readonly additive: boolean;
  readonly railEntries: readonly ProjectRailEntry<SidebarProjectSnapshot>[];
  readonly railThreads: readonly EnvironmentThreadShell[];
  readonly chosenProjectScopeKeys: readonly string[];
  readonly isMobile: boolean;
  readonly setOpenMobile: (open: boolean) => void;
  readonly setProjectScopeKeys: (keys: readonly string[]) => void;
  readonly toggleProjectScopeKey: SidebarProjectRailProps["toggleProjectScopeKey"];
  readonly routeDraftThread: SidebarProjectRailProps["routeDraftThread"];
  readonly routeThreadRef: ScopedThreadRef | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly sidebarThreadSortOrder: SidebarThreadSortOrder;
  readonly router: AnyRouter;
  readonly startThreadInProjectFolder: (group: SidebarProjectSnapshot) => void;
}) {
  const { entry, additive } = input;
  const group = entry.group;
  const scopeKey = entry.key;
  if (additive) {
    const visibleEnvironmentIds = new Set(
      input.railEntries
        .filter((candidate) => candidate.group.projectKey === group.projectKey)
        .map((candidate) => candidate.environmentId),
    );
    input.toggleProjectScopeKey(group.projectKey, entry.environmentId, visibleEnvironmentIds);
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
  const routeProjectKey = resolveRouteProjectKey(
    input.routeDraftThread,
    input.routeThreadRef,
    input.threads,
  );
  // Rescoping must not yank the main view when it already shows this project.
  if (routeProjectKey !== null && memberProjectKeys.has(routeProjectKey)) return;
  const latestThread = selectRailTargetThread({
    memberProjectRefs: group.memberProjectRefs,
    visibleThreads: input.railThreads,
    sortOrder: input.sidebarThreadSortOrder,
  });
  if (input.isMobile) input.setOpenMobile(false);
  if (latestThread) {
    void input.router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(latestThread.environmentId, latestThread.id)),
    });
    return;
  }
  input.startThreadInProjectFolder(group);
}

/**
 * Keyboard cycling read on demand from stores so `Sidebar` never subscribes to
 * rail visibility or draft edits.
 */
export function navigateAdjacentRailProject(
  input: Omit<
    SidebarProjectRailProps,
    "environmentMachineById" | "onGroupContextMenu" | "onAddProject"
  > & {
    readonly direction: ProjectRailDirection;
    readonly router: AnyRouter;
  },
): boolean {
  const railThreads = filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const draftStore = useComposerDraftStore.getState();
  const railDraftSessions = Object.entries(draftStore.draftThreadsByThreadKey)
    .filter(
      ([draftId, session]) =>
        session.promotedTo == null &&
        (draftId === input.routeDraftIdForRows ||
          composerDraftHasUserContent(draftStore.draftsByThreadKey[draftId])),
    )
    .map(([, session]) => session);
  const railEntries = buildProjectRailEntries({
    groups: input.scopeGroups,
    primaryEnvironmentId: input.primaryEnvironmentId,
    onlineEnvironmentIds: new Set(input.connectedEnvironmentIds),
    environmentLabelById: input.environmentLabelById,
    sessionProjectRefs: [...railThreads, ...railDraftSessions],
  });
  const excludedSet = new Set(input.excludedEnvironmentIds);
  const rawSnapshotEnvironmentIds = appAtomRegistry.get(projectSnapshotEnvironmentIdsAtom);
  const snapshotEnvironmentIds =
    excludedSet.size === 0
      ? rawSnapshotEnvironmentIds
      : rawSnapshotEnvironmentIds.filter((id) => !excludedSet.has(id));
  const effectiveRailPreferences = reconcileProjectRailVisibility(
    useProjectRailStore.getState().byEnvironment,
    railEntries.map((entry) => entry.group),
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
  const routeProjectKey = resolveRouteProjectKey(
    input.routeDraftThread,
    input.routeThreadRef,
    input.threads,
  );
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
    direction: input.direction,
  });
  const targetEntry = railEntries.find((entry) => entry.key === targetProjectKey);
  if (!targetEntry) return false;
  openRailProjectGroup({
    entry: targetEntry,
    additive: false,
    railEntries,
    railThreads,
    chosenProjectScopeKeys: input.chosenProjectScopeKeys,
    isMobile: input.isMobile,
    setOpenMobile: input.setOpenMobile,
    setProjectScopeKeys: input.setProjectScopeKeys,
    toggleProjectScopeKey: input.toggleProjectScopeKey,
    routeDraftThread: input.routeDraftThread,
    routeThreadRef: input.routeThreadRef,
    threads: input.threads,
    sidebarThreadSortOrder: getClientSettings().sidebarThreadSortOrder,
    router: input.router,
    startThreadInProjectFolder: input.startThreadInProjectFolder,
  });
  return true;
}

/**
 * Owns rail visibility and draft subscriptions so toggling projects in the rail
 * popover never re-renders `Sidebar` or its thread rows. All read hooks sit at
 * the top before derivations so React Compiler memoizes every derived structure.
 */
export const SidebarProjectRail = memo(function SidebarProjectRail(input: SidebarProjectRailProps) {
  const router = useRouter();
  const sidebarThreadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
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
  const railPreferences = useProjectRailStore((state) => state.byEnvironment);
  const rawSnapshotEnvironmentIds = useAtomValue(projectSnapshotEnvironmentIdsAtom);

  const railThreads = filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const railEntries = buildProjectRailEntries({
    groups: input.scopeGroups,
    primaryEnvironmentId: input.primaryEnvironmentId,
    onlineEnvironmentIds: new Set(input.connectedEnvironmentIds),
    environmentLabelById: input.environmentLabelById,
    sessionProjectRefs: [...railThreads, ...railDraftSessions],
  });
  const railGroups = railEntries.map((entry) => entry.group);
  const excludedSet = new Set(input.excludedEnvironmentIds);
  const snapshotEnvironmentIds =
    excludedSet.size === 0
      ? rawSnapshotEnvironmentIds
      : rawSnapshotEnvironmentIds.filter((id) => !excludedSet.has(id));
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist first-seen project visibility as environment snapshots arrive.
  useEffect(() => {
    useProjectRailStore.getState().reconcile(railGroups, snapshotEnvironmentIds);
  }, [railGroups, snapshotEnvironmentIds]);

  const setRailGroupsVisible = useStableCallback(
    (entries: Readonly<typeof railEntries>, visible: boolean) => {
      useProjectRailStore.getState().setVisible(
        entries.flatMap((entry) => entry.group.memberProjectRefs),
        visible,
      );
    },
  );
  const handleOpenGroup = useStableCallback(
    (entry: ProjectRailEntry<SidebarProjectSnapshot>, additive: boolean) => {
      openRailProjectGroup({
        entry,
        additive,
        railEntries,
        railThreads,
        chosenProjectScopeKeys: input.chosenProjectScopeKeys,
        isMobile: input.isMobile,
        setOpenMobile: input.setOpenMobile,
        setProjectScopeKeys: input.setProjectScopeKeys,
        toggleProjectScopeKey: input.toggleProjectScopeKey,
        routeDraftThread: input.routeDraftThread,
        routeThreadRef: input.routeThreadRef,
        threads: input.threads,
        sidebarThreadSortOrder,
        router,
        startThreadInProjectFolder: input.startThreadInProjectFolder,
      });
    },
  );
  const handleOpenAllProjects = useStableCallback(() => input.setProjectScopeKeys([]));

  return (
    <ProjectRail
      entries={railEntries}
      machineByEnvironmentId={input.environmentMachineById}
      visibleProjectKeys={railVisibleProjectKeys}
      onVisibilityChange={setRailGroupsVisible}
      activityByProjectKey={railActivityByProjectKey}
      selectionByProjectKey={railSelectionByProjectKey}
      allProjectsSelected={input.chosenProjectScopeKeys.length === 0}
      onOpenAllProjects={handleOpenAllProjects}
      onOpenGroup={handleOpenGroup}
      onGroupContextMenu={input.onGroupContextMenu}
      onAddProject={input.onAddProject}
    />
  );
});
