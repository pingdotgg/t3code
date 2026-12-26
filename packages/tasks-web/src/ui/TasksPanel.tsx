import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ExperimentalWebRightPanelSurfaceProps } from "../../../../apps/web/src/product/WebFeature.ts";

import { deriveProviderInstanceEntries } from "../../../../apps/web/src/providerInstances.ts";
import { useEnvironmentProviders } from "../../../../apps/web/src/state/environments.ts";
import { useRightPanelStore } from "../../../../apps/web/src/rightPanelStore.ts";
import { useHiddenRightPanelSurfaces } from "../../../../apps/web/src/product/rightPanelSurfaceVisibility.ts";

import {
  type PlannerKind,
  useStoredPlannerEnvironment,
  useStoredTasksView,
} from "../planner/data/preferences.ts";
import { AutomationsView } from "../planner/ui/AutomationsView.tsx";
import { PlannerView } from "../planner/ui/PlannerView.tsx";
import { windowStoreFor } from "../planner/windows/windowStore.ts";
import { openTaskInPanel, setPanelTaskKey } from "./openTask.ts";
import { taskKey } from "./shared.ts";
import { shownTasksGrouping, useTaskList } from "./useTaskList.ts";
import { TasksView } from "./TasksView.tsx";
import { useTasksWorkspaceData } from "./useWorkspaceData.ts";
import { type TaskFiltersScope, useTasksPageFilters } from "./pageFilters.ts";
import { usePagesProjectFilter } from "./usePagesProjectFilter.ts";
import { ProjectFilterSelect } from "./ProjectFilterSelect.tsx";

/** Which list a launcher entry of its own opens: one view, with no switches. */
type TasksPanelEntry = "my-tasks" | "worker-tasks" | "automations" | "routines";

/** The surface ids `feature.tsx` gives My tasks and the combined Tasks tab. */
const MY_TASKS_SURFACE_ID = "tasks.mine";
const TASKS_SURFACE_ID = "tasks";

/**
 * One Tasks view as its own right-panel surface: the list without the
 * switches' header, its buttons floating over it. A task opened from the
 * person's lists or from an automation shows its details here, with Back.
 */
function TasksEntryPanel(
  props: ExperimentalWebRightPanelSurfaceProps & { readonly entry: TasksPanelEntry },
) {
  const [selectedTaskKey, setSelectedTaskKey] = useState<string | undefined>(undefined);
  const openTask = useCallback(
    (environmentId: EnvironmentId, taskId: string) =>
      setSelectedTaskKey(taskKey({ environmentId, id: taskId })),
    [],
  );
  const [, setPlannerEnvironment] = useStoredPlannerEnvironment();
  const [, setStoredView] = useStoredTasksView();
  const { hidden } = useHiddenRightPanelSurfaces();
  const panelRef = useMemo(
    () => scopeThreadRef(props.environmentId, props.threadId),
    [props.environmentId, props.threadId],
  );
  const { entry } = props;
  // The task's window opens in the panel's planner: here in My tasks or My routines, or in
  // the My tasks tab, which opens beside this one, from Worker tasks or Automations. With
  // My tasks switched off in Settings, the combined Tasks tab takes it, on its planner.
  const plannerSurfaceId =
    hidden.includes(MY_TASKS_SURFACE_ID) && !hidden.includes(TASKS_SURFACE_ID)
      ? TASKS_SURFACE_ID
      : MY_TASKS_SURFACE_ID;
  const openInPlanner = useCallback(
    (environmentId: EnvironmentId, taskId: string) => {
      setPlannerEnvironment(environmentId);
      windowStoreFor(environmentId, "panel").openDetail(taskId);
      setSelectedTaskKey(undefined);
      if (entry !== "worker-tasks" && entry !== "automations") return;
      if (plannerSurfaceId === TASKS_SURFACE_ID) {
        setPanelTaskKey(panelRef, undefined);
        setStoredView("planner");
      }
      useRightPanelStore.getState().openFeature(panelRef, plannerSurfaceId);
    },
    [entry, panelRef, plannerSurfaceId, setPlannerEnvironment, setStoredView],
  );
  if (props.entry === "worker-tasks" || selectedTaskKey !== undefined)
    return (
      <TablePanel
        viewSwitch={null}
        floatingControls
        filtersScope="panel.workers"
        filePanelRef={panelRef}
        selectedTaskKey={selectedTaskKey}
        onSelectedTaskKeyChange={setSelectedTaskKey}
        onOpenInPlanner={openInPlanner}
      />
    );
  if (props.entry === "automations")
    return (
      <AutomationsPanel
        viewSwitch={null}
        floatingControls
        onOpenTask={openTask}
        onOpenInPlanner={openInPlanner}
      />
    );
  return (
    <PlannerPanel
      viewSwitch={null}
      fixedKind={props.entry === "routines" ? "routine" : "task"}
      onOpenTask={openTask}
    />
  );
}

export function MyTasksPanel(props: ExperimentalWebRightPanelSurfaceProps) {
  return <TasksEntryPanel {...props} entry="my-tasks" />;
}

export function WorkerTasksPanel(props: ExperimentalWebRightPanelSurfaceProps) {
  return <TasksEntryPanel {...props} entry="worker-tasks" />;
}

export function AutomationsEntryPanel(props: ExperimentalWebRightPanelSurfaceProps) {
  return <TasksEntryPanel {...props} entry="automations" />;
}

export function RoutinesPanel(props: ExperimentalWebRightPanelSurfaceProps) {
  return <TasksEntryPanel {...props} entry="routines" />;
}

function AutomationsPanel(props: {
  readonly viewSwitch: ReactNode;
  readonly floatingControls?: boolean;
  readonly onOpenTask: (environmentId: EnvironmentId, taskId: string) => void;
  readonly onOpenInPlanner: (environmentId: EnvironmentId, taskId: string) => void;
}) {
  const data = useTasksWorkspaceData(false);
  return (
    <AutomationsView
      panel
      floatingControls={props.floatingControls === true}
      viewSwitch={props.viewSwitch}
      projects={data.projects}
      taskTargets={data.taskTargets}
      agents={data.agents.agents}
      onOpenTask={props.onOpenTask}
      onOpenInPlanner={props.onOpenInPlanner}
      onNavigateBack={() => undefined}
    />
  );
}

function PlannerPanel(props: {
  readonly viewSwitch: ReactNode;
  readonly fixedKind?: PlannerKind;
  readonly onShowTable?: () => void;
  readonly onOpenTask: (environmentId: EnvironmentId, taskId: string) => void;
}) {
  const data = useTasksWorkspaceData(false);
  return (
    <PlannerView
      panel
      viewSwitch={props.viewSwitch}
      projects={data.projects}
      taskTargets={data.taskTargets}
      agents={data.agents.agents}
      {...(props.fixedKind === undefined ? {} : { fixedKind: props.fixedKind })}
      {...(props.onShowTable === undefined ? {} : { onShowTable: props.onShowTable })}
      onOpenTask={props.onOpenTask}
      onNavigateBack={() => undefined}
    />
  );
}

function isPlanTask(task: { readonly status: string; readonly tags: readonly string[] }) {
  return (
    task.status.trim().toLowerCase() === "backlog" ||
    task.tags.some((tag) => tag.trim().toLowerCase() === "plan")
  );
}

function TablePanel(props: {
  readonly section?: "tasks" | "plan";
  readonly viewSwitch: ReactNode;
  readonly floatingControls?: boolean;
  /** Filters of the panel entry's own, apart from the Tasks page's. */
  readonly filtersScope?: TaskFiltersScope;
  readonly filePanelRef: ScopedThreadRef;
  readonly selectedTaskKey: string | undefined;
  readonly onSelectedTaskKeyChange: (taskKey: string | undefined) => void;
  readonly onOpenInPlanner: (environmentId: EnvironmentId, taskId: string) => void;
}) {
  const navigate = useNavigate();
  const data = useTasksWorkspaceData(false);
  const providersByEnvironment = useEnvironmentProviders();
  const { projectFilter, projectGroups, setProjectKey } = usePagesProjectFilter(props.filtersScope);
  const [filters, setFilters] = useTasksPageFilters(props.filtersScope);
  const { pages, grouping } = useTaskList(data.taskTargets, projectFilter, filters);
  const visibleTasks = useMemo(() => {
    if (props.selectedTaskKey !== undefined) return pages.tasks;
    if (props.section === "plan") return pages.tasks.filter(isPlanTask);
    if (props.section === "tasks") return pages.tasks.filter((task) => !isPlanTask(task));
    return pages.tasks;
  }, [pages.tasks, props.section, props.selectedTaskKey]);
  const providerEntriesByEnvironment = useMemo(
    () =>
      new Map(
        [...providersByEnvironment].map(([environmentId, providers]) => [
          environmentId,
          deriveProviderInstanceEntries(providers),
        ]),
      ),
    [providersByEnvironment],
  );

  return (
    <TasksView
      layout="panel"
      floatingControls={props.floatingControls === true}
      filePanelRef={props.filePanelRef}
      projects={data.projects}
      tasks={visibleTasks}
      statuses={pages.statuses}
      projectFilter={projectFilter}
      viewSwitch={props.viewSwitch}
      projectSelect={
        <ProjectFilterSelect
          projectGroups={projectGroups}
          value={projectFilter?.key ?? null}
          onChange={setProjectKey}
        />
      }
      onProjectFilterReset={() => setProjectKey(null)}
      filters={filters}
      onFiltersChange={setFilters}
      hasMore={pages.hasMore}
      loadingMore={pages.loadingMore}
      onLoadMore={pages.loadMore}
      grouping={
        props.section === undefined || props.selectedTaskKey !== undefined
          ? grouping
          : shownTasksGrouping(grouping, visibleTasks)
      }
      agents={data.agents.agents}
      runs={data.agents.runs}
      providerEntriesByEnvironment={providerEntriesByEnvironment}
      status={pages.status}
      offlineEnvironmentIds={pages.offlineEnvironmentIds}
      {...(props.selectedTaskKey === undefined
        ? {}
        : { initialSelectedTaskKey: props.selectedTaskKey })}
      canMutateEnvironment={data.canMutateTasks}
      getClient={data.getClient}
      onReload={pages.reload}
      onNavigateBack={() => props.onSelectedTaskKeyChange(undefined)}
      onSelectedTaskKeyChange={(taskKey) => props.onSelectedTaskKeyChange(taskKey ?? undefined)}
      onOpenThread={(environmentId, threadId) => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId },
        });
      }}
      onOpenTaskChat={(environmentId, threadId, taskId) => {
        openTaskInPanel(scopeThreadRef(environmentId, threadId), environmentId, taskId);
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId },
        });
      }}
      onOpenInPlanner={props.onOpenInPlanner}
    />
  );
}
