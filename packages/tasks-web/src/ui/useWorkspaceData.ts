import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { msg } from "gt-react";
import { sameTaskTargets } from "../state/taskPages.ts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import {
  loadAgentsState,
  loadTasksState,
  compareScopedTaskOrder,
  readableAgentsState,
  readableTasksState,
  reuseAgentsState,
  reuseTasksState,
  type AgentsDataState,
  type AgentsStateTarget,
  type TasksDataState,
  type TasksStateTarget,
} from "../state/index.ts";
import type { TasksWebAccess, TasksWebRpcClient } from "../rpc/index.ts";
import {
  readTasksWebAccess,
  readTasksWebClient,
  useTasksWebAccessRevision,
} from "../environmentApi.ts";
import { useProjects, useServerConfigs } from "../../../../apps/web/src/state/entities.ts";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../../../apps/web/src/state/environments.ts";
import { useUiStateStore } from "../../../../apps/web/src/uiStateStore.ts";
import {
  useSidebarComputerProjects,
  useSidebarComputerScope,
} from "../../../../apps/web/src/sidebarComputers/sidebarComputerSelection.ts";
import { filterIdsToComputerScope } from "../../../../apps/web/src/sidebarComputers/sidebarComputers.logic.ts";
import { usePrimarySettings } from "../../../../apps/web/src/hooks/useSettings.ts";
import { useHeldClientNotices } from "../../../../apps/web/src/sidebarNotifications/clientNotices.ts";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { buildSidebarProjectSnapshots } from "../../../../apps/web/src/sidebarProjectGrouping.ts";
import { orderItemsByPreferredIds } from "../../../../apps/web/src/components/Sidebar.logic.ts";

import {
  resolveEnvironmentsViewStatus,
  useTasksInitialWaitOver,
} from "../planner/ui/tasksViewGate.ts";
import type { AgentProject } from "./AgentsView.tsx";
import { tasksEnvironmentIds, type TasksWebProject } from "./shared.ts";
import { taskProjectsOf } from "./taskProjects.ts";

const EMPTY_TASKS: TasksDataState = { byEnvironment: {}, tasks: [] };
const EMPTY_AGENTS: AgentsDataState = { byEnvironment: {}, agents: [], runs: [] };

/** The last load of any mount: the Tasks panel mounts again with every thread. */
let recentTasks = EMPTY_TASKS;
let recentAgents = EMPTY_AGENTS;

export interface TasksWorkspaceData {
  readonly taskTargets: readonly TasksStateTarget[];
  readonly projects: readonly TasksWebProject[];
  readonly agentProjects: readonly AgentProject[];
  readonly tasks: TasksDataState;
  readonly agents: AgentsDataState;
  readonly tasksStatus: "loading" | "ready" | "error" | "offline";
  readonly tasksErrorMessage?: string;
  readonly agentsStatus: "loading" | "ready" | "error" | "offline";
  readonly agentsErrorMessage?: string;
  readonly getClient: (environmentId: EnvironmentId) => TasksWebRpcClient | null;
  readonly canMutateTasks: (environmentId: EnvironmentId) => boolean;
  readonly canMutateAgents: (environmentId: EnvironmentId) => boolean;
  readonly reload: () => void;
}

/**
 * The sidebar's logical projects, grouped and ordered as the sidebar shows them. Tasks and
 * Workers follow the sidebar's Computers section; a screen for one computer passes `scoped` false.
 */
export function useSidebarProjectSnapshots(scoped = true) {
  const projects = useSidebarComputerProjects(useProjects(), scoped);
  const { environments } = useEnvironments();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const grouping = usePrimarySettings(selectProjectGroupingSettings);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentLabelById = useMemo(
    () =>
      new Map(environments.map((environment) => [environment.environmentId, environment.label])),
    [environments],
  );
  const ordered = useMemo(
    () =>
      orderItemsByPreferredIds({
        items: projects,
        preferredIds: projectOrder,
        getId: getProjectOrderKey,
      }),
    [projectOrder, projects],
  );

  return useMemo(
    () =>
      buildSidebarProjectSnapshots({
        projects: ordered,
        settings: grouping,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
      }),
    [environmentLabelById, grouping, ordered, primaryEnvironmentId],
  );
}

function useWorkspaceProjects(): {
  projects: readonly TasksWebProject[];
  agentProjects: readonly AgentProject[];
} {
  const snapshots = useSidebarProjectSnapshots();
  return useMemo(() => {
    const projects = taskProjectsOf(snapshots);
    return {
      projects,
      agentProjects: projects.flatMap(({ defaultModelSelection, ...project }) =>
        defaultModelSelection ? [{ ...project, defaultModelSelection }] : [],
      ),
    };
  }, [snapshots]);
}

export function useTasksWorkspaceData(loadLegacyTasks = true): TasksWorkspaceData {
  const { projects, agentProjects } = useWorkspaceProjects();
  // These subscriptions make authoritative manifest and connection changes
  // recompute access for every environment, including saved remotes.
  const serverConfigs = useServerConfigs();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const [reloadVersion, setReloadVersion] = useState(0);

  const computerScope = useSidebarComputerScope();
  const environmentIds = useMemo(
    () =>
      filterIdsToComputerScope(tasksEnvironmentIds(projects, primaryEnvironmentId), computerScope),
    [projects, primaryEnvironmentId, computerScope],
  );
  const projectNamesByEnvironment = useMemo(() => {
    const result = new Map<EnvironmentId, Map<ProjectId, string>>();
    for (const project of projects) {
      const names = result.get(project.environmentId) ?? new Map<ProjectId, string>();
      names.set(project.id, project.name);
      result.set(project.environmentId, names);
    }
    return result;
  }, [projects]);

  const accessRevision = useTasksWebAccessRevision();
  const clientsAndAccess = useMemo(() => {
    const result = new Map<EnvironmentId, { client: TasksWebRpcClient; access: TasksWebAccess }>();
    for (const environmentId of environmentIds) {
      const client = readTasksWebClient(environmentId);
      const access = readTasksWebAccess(environmentId);
      result.set(environmentId, { client, access });
    }
    return result;
  }, [environmentIds, reloadVersion, serverConfigs, accessRevision]);

  // The last loaded data of readable environments shows until this mount's
  // load answers; `loading` still waits for that answer.
  const [tasks, setTasks] = useState<TasksDataState>(() =>
    loadLegacyTasks
      ? readableTasksState(
          recentTasks,
          (environmentId) =>
            clientsAndAccess.get(environmentId as EnvironmentId)?.access.canReadTasks === true,
        )
      : EMPTY_TASKS,
  );
  const [agents, setAgents] = useState<AgentsDataState>(() =>
    readableAgentsState(
      recentAgents,
      (environmentId) =>
        clientsAndAccess.get(environmentId as EnvironmentId)?.access.canReadAgents === true,
    ),
  );
  const [loading, setLoading] = useState(true);
  const priorTasks = useRef<TasksDataState>(tasks);
  const priorAgents = useRef<AgentsDataState>(agents);

  const previousTaskTargets = useRef<readonly TasksStateTarget[]>([]);
  const taskTargets = useMemo(() => {
    const next = environmentIds.flatMap((environmentId) => {
      const entry = clientsAndAccess.get(environmentId);
      return entry
        ? [
            {
              environmentId,
              ...entry,
              projectNameById: projectNamesByEnvironment.get(environmentId) ?? new Map(),
            },
          ]
        : [];
    });
    if (!sameTaskTargets(previousTaskTargets.current, next)) previousTaskTargets.current = next;
    return previousTaskTargets.current;
  }, [clientsAndAccess, environmentIds, projectNamesByEnvironment]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const taskTargets: TasksStateTarget[] = [];
    const agentTargets: AgentsStateTarget[] = [];
    for (const [environmentId, entry] of clientsAndAccess) {
      const projectNameById = projectNamesByEnvironment.get(environmentId);
      const target = {
        environmentId,
        ...entry,
        ...(projectNameById === undefined ? {} : { projectNameById }),
      };
      taskTargets.push(target);
      agentTargets.push(target);
    }
    void Promise.all([
      loadLegacyTasks
        ? loadTasksState(taskTargets, priorTasks.current)
        : Promise.resolve(EMPTY_TASKS),
      loadAgentsState(agentTargets, priorAgents.current),
    ]).then(([nextTasks, nextAgents]) => {
      if (cancelled) return;
      const taskStates = { ...nextTasks.byEnvironment };
      const agentStates = { ...nextAgents.byEnvironment };
      for (const environmentId of environmentIds) {
        if (clientsAndAccess.has(environmentId)) continue;
        const priorTaskState = priorTasks.current.byEnvironment[environmentId];
        const priorAgentState = priorAgents.current.byEnvironment[environmentId];
        taskStates[environmentId] = {
          status: "unavailable",
          tasks: priorTaskState?.tasks ?? [],
          message: "The extension connection is unavailable for this environment.",
        };
        agentStates[environmentId] = {
          status: "unavailable",
          agents: priorAgentState?.agents ?? [],
          runs: priorAgentState?.runs ?? [],
          message: "The extension connection is unavailable for this environment.",
        };
      }
      const mergedTasks: TasksDataState = {
        byEnvironment: taskStates,
        tasks: Object.values(taskStates)
          .flatMap((state) => state.tasks)
          .sort(compareScopedTaskOrder),
      };
      const mergedAgents: AgentsDataState = {
        byEnvironment: agentStates,
        agents: Object.values(agentStates)
          .flatMap((state) => state.agents)
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
        runs: Object.values(agentStates)
          .flatMap((state) => state.runs)
          .sort((left, right) => right.startedAt.localeCompare(left.startedAt)),
      };
      // Unchanged rows keep their objects, so a background load repaints nothing.
      const shownTasks = reuseTasksState(priorTasks.current, mergedTasks);
      const shownAgents = reuseAgentsState(priorAgents.current, mergedAgents);
      priorTasks.current = shownTasks;
      priorAgents.current = shownAgents;
      if (loadLegacyTasks) recentTasks = shownTasks;
      recentAgents = shownAgents;
      setTasks(shownTasks);
      setAgents(shownAgents);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [clientsAndAccess, environmentIds, projectNamesByEnvironment, reloadVersion, loadLegacyTasks]);

  const getClient = useCallback(
    (environmentId: EnvironmentId) => clientsAndAccess.get(environmentId)?.client ?? null,
    [clientsAndAccess],
  );
  const canMutateTasks = useCallback(
    (environmentId: EnvironmentId) =>
      clientsAndAccess.get(environmentId)?.access.canMutateTasks ?? false,
    [clientsAndAccess],
  );
  const canMutateAgents = useCallback(
    (environmentId: EnvironmentId) =>
      clientsAndAccess.get(environmentId)?.access.canMutateAgents ?? false,
    [clientsAndAccess],
  );
  const reload = useCallback(() => setReloadVersion((current) => current + 1), []);
  const initialWaitOver = useTasksInitialWaitOver();
  const tasksViewStatus = resolveEnvironmentsViewStatus({
    loading,
    states: Object.values(tasks.byEnvironment),
    initialWaitOver,
  });
  const agentsViewStatus = resolveEnvironmentsViewStatus({
    loading,
    states: Object.values(agents.byEnvironment),
    initialWaitOver,
  });
  useHeldClientNotices(
    Object.entries(agents.byEnvironment).flatMap(([environmentId, state]) =>
      state.status === "error"
        ? [
            {
              id: "workers:list",
              environmentId: environmentId as EnvironmentId,
              severity: "error" as const,
              title: msg("Workers didn't load on {computer}"),
              message: msg("The list shows what it had before."),
              detail: state.message,
            },
          ]
        : [],
    ),
    reload,
  );

  return {
    taskTargets,
    projects,
    agentProjects,
    tasks,
    agents,
    tasksStatus: tasksViewStatus.status,
    ...(tasksViewStatus.message ? { tasksErrorMessage: tasksViewStatus.message } : {}),
    agentsStatus: agentsViewStatus.status,
    ...(agentsViewStatus.message ? { agentsErrorMessage: agentsViewStatus.message } : {}),
    getClient,
    canMutateTasks,
    canMutateAgents,
    reload,
  };
}
