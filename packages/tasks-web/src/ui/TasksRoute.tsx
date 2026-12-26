import { useCallback, useMemo, type ReactNode } from "react";
import { useCanGoBack, useLocation, useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { deriveProviderInstanceEntries } from "../../../../apps/web/src/providerInstances.ts";
import { useEnvironmentProviders } from "../../../../apps/web/src/state/environments.ts";
import { useAnalyticsView } from "../../../../apps/web/src/uiAnalytics.ts";

import { useStoredPlannerEnvironment, useStoredTableSection } from "../planner/data/preferences.ts";
import { AutomationsView } from "../planner/ui/AutomationsView.tsx";
import { windowStoreFor } from "../planner/windows/windowStore.ts";
import { openTaskInPanel } from "./openTask.ts";
import { taskKey } from "./shared.ts";
import { TableSectionSwitch } from "./TableSectionSwitch.tsx";
import { shownTasksGrouping, useTaskList } from "./useTaskList.ts";
import { TasksView } from "./TasksView.tsx";
import { useTasksWorkspaceData } from "./useWorkspaceData.ts";
import { usePagesProjectFilter } from "./usePagesProjectFilter.ts";
import { ProjectFilterSelect } from "./ProjectFilterSelect.tsx";
import { useTasksPageFilters } from "./pageFilters.ts";

/**
 * /tasks has two sides, one switch: Me is the planner (person tasks and
 * routines, wande's layout, one environment), Agents is the table (agent
 * tasks of every environment, or the automations). The URL's `view` wins,
 * then the last choice; a `task` link always opens the table's task details,
 * whatever the task's audience. Only the table filters by project; the
 * planner leaves the stored choice (shared with Agents) as it is and lists
 * every project.
 */
export default function TasksRoute() {
  const [storedSection, setSection] = useStoredTableSection();
  const [, setPlannerEnvironment] = useStoredPlannerEnvironment();
  const hasTask = useLocation({
    select: (location) => {
      const task = (location.search as Record<string, unknown>).task;
      return typeof task === "string" && task.length > 0;
    },
  });
  const navigate = useNavigate();
  const section = hasTask ? "tasks" : storedSection === "live" ? "tasks" : storedSection;
  useAnalyticsView(section === "automations" ? "automations" : "tasks");
  const openInPlanner = useCallback(
    (environmentId: EnvironmentId, taskId: string) => {
      setPlannerEnvironment(environmentId);
      windowStoreFor(environmentId).openDetail(taskId);
    },
    [setPlannerEnvironment],
  );
  const viewSwitch = (
    <TableSectionSwitch
      hideLive
      value={section}
      onChange={(next) => {
        if (next === "workers") {
          void navigate({ to: "/workers" } as never);
          return;
        }
        setSection(next);
      }}
    />
  );
  return section === "automations" ? (
    <AutomationsRoute viewSwitch={viewSwitch} onOpenInPlanner={openInPlanner} />
  ) : (
    <TasksTableRoute
      section={section === "plan" ? "plan" : "tasks"}
      viewSwitch={viewSwitch}
      onOpenInPlanner={openInPlanner}
    />
  );
}

function useNavigateBack() {
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  return useCallback(() => {
    if (canGoBack) window.history.back();
    else void navigate({ to: "/" } as never);
  }, [canGoBack, navigate]);
}

function AutomationsRoute(props: {
  readonly viewSwitch: ReactNode;
  readonly onOpenInPlanner: (environmentId: EnvironmentId, taskId: string) => void;
}) {
  const navigate = useNavigate();
  const data = useTasksWorkspaceData(false);
  const navigateBack = useNavigateBack();
  return (
    <AutomationsView
      viewSwitch={props.viewSwitch}
      projects={data.projects}
      taskTargets={data.taskTargets}
      agents={data.agents.agents}
      onOpenTask={(environmentId, taskId) => {
        void navigate({
          to: "/tasks",
          search: { task: taskKey({ environmentId, id: taskId }) },
        } as never);
      }}
      onOpenInPlanner={props.onOpenInPlanner}
      onNavigateBack={navigateBack}
    />
  );
}

function isPlanTask(task: { readonly status: string; readonly tags: readonly string[] }) {
  return (
    task.status.trim().toLowerCase() === "backlog" ||
    task.tags.some((tag) => tag.trim().toLowerCase() === "plan")
  );
}

function TasksTableRoute(props: {
  readonly section?: "tasks" | "plan";
  readonly viewSwitch: ReactNode;
  readonly onOpenInPlanner: (environmentId: EnvironmentId, taskId: string) => void;
}) {
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  const selectedTaskKey = useLocation({
    select: (location) => {
      const task = (location.search as Record<string, unknown>).task;
      return typeof task === "string" && task.length > 0 ? task : undefined;
    },
  });
  const data = useTasksWorkspaceData(false);
  const { projectFilter, projectGroups, setProjectKey } = usePagesProjectFilter();
  const [filters, setFilters] = useTasksPageFilters();
  const { pages, grouping } = useTaskList(data.taskTargets, projectFilter, filters);
  const visibleTasks = useMemo(() => {
    if (selectedTaskKey !== undefined) return pages.tasks;
    if (props.section === "plan") return pages.tasks.filter(isPlanTask);
    if (props.section === "tasks") return pages.tasks.filter((task) => !isPlanTask(task));
    return pages.tasks;
  }, [pages.tasks, props.section, selectedTaskKey]);
  const providersByEnvironment = useEnvironmentProviders();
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
  const navigateBack = useCallback(() => {
    if (canGoBack) {
      window.history.back();
      return;
    }
    void navigate({
      to: selectedTaskKey ? "/tasks" : "/",
      ...(selectedTaskKey ? { search: {}, replace: true } : {}),
    } as never);
  }, [canGoBack, navigate, selectedTaskKey]);

  return (
    <TasksView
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
        props.section === undefined || selectedTaskKey !== undefined
          ? grouping
          : shownTasksGrouping(grouping, visibleTasks)
      }
      agents={data.agents.agents}
      runs={data.agents.runs}
      providerEntriesByEnvironment={providerEntriesByEnvironment}
      status={pages.status}
      offlineEnvironmentIds={pages.offlineEnvironmentIds}
      {...(selectedTaskKey === undefined ? {} : { initialSelectedTaskKey: selectedTaskKey })}
      canMutateEnvironment={data.canMutateTasks}
      getClient={data.getClient}
      onReload={pages.reload}
      onNavigateBack={navigateBack}
      onSelectedTaskKeyChange={(taskKey) => {
        void navigate({
          to: "/tasks",
          search: taskKey ? { task: taskKey } : { view: "table" },
          ...(taskKey ? {} : { replace: true }),
        } as never);
      }}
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
