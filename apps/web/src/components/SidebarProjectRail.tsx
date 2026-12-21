import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  SidebarThreadSortOrder,
} from "@t3tools/contracts";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { memo, useEffect } from "react";
import { useShallow } from "zustand/react/shallow";

import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  reconcileProjectRailVisibility,
  useProjectRailStore,
  type MachineRailPreferences,
} from "../projectRailStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { projectSnapshotEnvironmentIdsAtom } from "../state/projects";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { resolveThreadLastVisitedAt } from "./Sidebar.logic";
import { ProjectRail } from "./ProjectRail";
import {
  buildProjectRailActivitySummary,
  buildProjectRailEntries,
  buildProjectRailSelection,
  moveProjectRailKeyToTop,
  resolveAdjacentProjectKey,
  selectRailTargetThread,
  type ProjectRailDirection,
  type ProjectRailEntry,
} from "./ProjectRail.logic";

export interface RailContextMenuAction {
  readonly id: string;
  readonly label: string;
  readonly icon?: string;
  readonly onSelect: () => void;
}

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
    extraActions?: readonly RailContextMenuAction[],
  ) => void;
  readonly onAddProject: () => void;
}

function selectRailDraftSessions(
  store: ReturnType<typeof useComposerDraftStore.getState>,
  routeDraftIdForRows: DraftId | null,
): ScopedProjectRef[] {
  return Object.entries(store.draftThreadsByThreadKey)
    .filter(
      ([draftId, session]) =>
        session.promotedTo == null &&
        (draftId === routeDraftIdForRows ||
          composerDraftHasUserContent(store.draftsByThreadKey[draftId])),
    )
    .map(([, session]) => session);
}

function buildOrderByEnvironment(
  byEnvironment: Readonly<Record<string, MachineRailPreferences>>,
): ReadonlyMap<EnvironmentId, readonly string[]> {
  const map = new Map<EnvironmentId, readonly string[]>();
  for (const [environmentId, machine] of Object.entries(byEnvironment)) {
    if (machine.order && machine.order.length > 0) {
      map.set(environmentId as EnvironmentId, machine.order);
    }
  }
  return map;
}

function buildCollapsedEnvironmentIds(
  byEnvironment: Readonly<Record<string, MachineRailPreferences>>,
): ReadonlySet<EnvironmentId> {
  const collapsed = new Set<EnvironmentId>();
  for (const [environmentId, machine] of Object.entries(byEnvironment)) {
    if (machine.collapsed === true) {
      collapsed.add(environmentId as EnvironmentId);
    }
  }
  return collapsed;
}

function deriveRailModel(input: {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly excludedEnvironmentIds: readonly EnvironmentId[];
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly railDraftSessions: readonly ScopedProjectRef[];
  readonly railPreferences: Readonly<Record<string, MachineRailPreferences>>;
  readonly rawSnapshotEnvironmentIds: readonly EnvironmentId[];
}) {
  const railThreads = filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const railEntries = buildProjectRailEntries({
    groups: input.scopeGroups,
    primaryEnvironmentId: input.primaryEnvironmentId,
    onlineEnvironmentIds: new Set(input.connectedEnvironmentIds),
    environmentLabelById: input.environmentLabelById,
    sessionProjectRefs: [...railThreads, ...input.railDraftSessions],
    projectOrderByEnvironment: buildOrderByEnvironment(input.railPreferences),
  });
  const railGroups = railEntries.map((entry) => entry.group);
  const excludedSet = new Set(input.excludedEnvironmentIds);
  const snapshotEnvironmentIds =
    excludedSet.size === 0
      ? input.rawSnapshotEnvironmentIds
      : input.rawSnapshotEnvironmentIds.filter((id) => !excludedSet.has(id));
  const effectiveRailPreferences = reconcileProjectRailVisibility(
    input.railPreferences,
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
  const collapsedEnvironmentIds = buildCollapsedEnvironmentIds(effectiveRailPreferences);
  return {
    railThreads,
    railEntries,
    railGroups,
    snapshotEnvironmentIds,
    railVisibleProjectKeys,
    collapsedEnvironmentIds,
  };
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
  const { railThreads, railEntries, railVisibleProjectKeys, collapsedEnvironmentIds } =
    deriveRailModel({
      scopeGroups: input.scopeGroups,
      primaryEnvironmentId: input.primaryEnvironmentId,
      connectedEnvironmentIds: input.connectedEnvironmentIds,
      excludedEnvironmentIds: input.excludedEnvironmentIds,
      environmentLabelById: input.environmentLabelById,
      threads: input.threads,
      delegatedUnderParent: input.delegatedUnderParent,
      railDraftSessions: selectRailDraftSessions(
        useComposerDraftStore.getState(),
        input.routeDraftIdForRows,
      ),
      railPreferences: useProjectRailStore.getState().byEnvironment,
      rawSnapshotEnvironmentIds: appAtomRegistry.get(projectSnapshotEnvironmentIdsAtom),
    });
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
      .filter(
        (entry) =>
          !entry.offline &&
          railVisibleProjectKeys.has(entry.key) &&
          !collapsedEnvironmentIds.has(entry.environmentId),
      )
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
  const gt = useGT();
  const router = useRouter();
  const sidebarThreadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const railDraftSessions = useComposerDraftStore(
    useShallow((store) => selectRailDraftSessions(store, input.routeDraftIdForRows)),
  );
  const railPreferences = useProjectRailStore((state) => state.byEnvironment);
  const threadLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const rawSnapshotEnvironmentIds = useAtomValue(projectSnapshotEnvironmentIdsAtom);

  const {
    railThreads,
    railEntries,
    railGroups,
    snapshotEnvironmentIds,
    railVisibleProjectKeys,
    collapsedEnvironmentIds,
  } = deriveRailModel({
    scopeGroups: input.scopeGroups,
    primaryEnvironmentId: input.primaryEnvironmentId,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
    excludedEnvironmentIds: input.excludedEnvironmentIds,
    environmentLabelById: input.environmentLabelById,
    threads: input.threads,
    delegatedUnderParent: input.delegatedUnderParent,
    railDraftSessions,
    railPreferences,
    rawSnapshotEnvironmentIds,
  });
  // The dot speaks for active rows the sidebar actually lists; settled, snoozed,
  // and child threads (subagents, delegated children) stay out of the count, and
  // local visit timestamps clear the done dot in the same frame as the row badge.
  const railActivityByProjectKey = buildProjectRailActivitySummary({
    groups: railEntries.map((entry) => ({
      projectKey: entry.key,
      environmentId: entry.environmentId,
      memberProjectRefs: entry.group.memberProjectRefs,
    })),
    threads: railThreads.map((thread) => ({
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        threadLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    })),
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
  const handleToggleMachineCollapsed = useStableCallback((environmentId: EnvironmentId) => {
    useProjectRailStore.getState().toggleCollapsed(environmentId);
  });
  const handleReorderMachineProjects = useStableCallback(
    (environmentId: EnvironmentId, orderedProjectKeys: readonly string[]) => {
      useProjectRailStore.getState().setOrder(environmentId, orderedProjectKeys);
    },
  );
  const handleGroupContextMenu = useStableCallback(
    (entry: ProjectRailEntry<SidebarProjectSnapshot>, position: { x: number; y: number }) => {
      const machineEntries = railEntries.filter(
        (candidate) => candidate.environmentId === entry.environmentId,
      );
      const visibleMachineEntries = machineEntries.filter((candidate) =>
        railVisibleProjectKeys.has(candidate.key),
      );
      const canMoveToTop =
        visibleMachineEntries.length > 1 && visibleMachineEntries[0]?.key !== entry.key;
      const extraActions: RailContextMenuAction[] = [
        ...(canMoveToTop
          ? [
              {
                id: "move-to-top",
                label: gt`Move to top`,
                icon: "arrow-up",
                onSelect: () => {
                  const nextOrder = moveProjectRailKeyToTop(
                    machineEntries.map((candidate) => candidate.group.projectKey),
                    entry.group.projectKey,
                  );
                  if (nextOrder) {
                    useProjectRailStore.getState().setOrder(entry.environmentId, nextOrder);
                  }
                },
              },
            ]
          : []),
        {
          id: "hide-from-rail",
          label: gt`Hide from project rail`,
          icon: "eye-off",
          onSelect: () => {
            useProjectRailStore.getState().setVisible(entry.group.memberProjectRefs, false);
          },
        },
      ];
      input.onGroupContextMenu(entry, position, extraActions);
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
      collapsedEnvironmentIds={collapsedEnvironmentIds}
      onVisibilityChange={setRailGroupsVisible}
      onToggleMachineCollapsed={handleToggleMachineCollapsed}
      onReorderMachineProjects={handleReorderMachineProjects}
      activityByProjectKey={railActivityByProjectKey}
      selectionByProjectKey={railSelectionByProjectKey}
      allProjectsSelected={input.chosenProjectScopeKeys.length === 0}
      onOpenAllProjects={handleOpenAllProjects}
      onOpenGroup={handleOpenGroup}
      onGroupContextMenu={handleGroupContextMenu}
      onAddProject={input.onAddProject}
    />
  );
});
