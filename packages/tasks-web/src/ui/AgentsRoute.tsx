import { useCallback, useMemo } from "react";
import { useCanGoBack, useLocation, useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { taskWorkflowVersionOf } from "@t3tools/tasks-contracts/v1";

import { usePrimarySettings } from "../../../../apps/web/src/hooks/useSettings.ts";
import {
  getAppModelOptionsForInstance,
  type AppModelOption,
} from "../../../../apps/web/src/modelSelection.ts";
import {
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../../../apps/web/src/providerInstances.ts";
import { useEnvironmentProviders } from "../../../../apps/web/src/state/environments.ts";

import { AgentsView } from "./AgentsView.tsx";
import { useTaskListSettings } from "./useTaskListSettings.ts";
import { useTasksWorkspaceData } from "./useWorkspaceData.ts";

export default function AgentsRoute() {
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  const selectedAgentKey = useLocation({
    select: (location) => {
      const agent = (location.search as Record<string, unknown>).agent;
      return typeof agent === "string" && agent.length > 0 ? agent : undefined;
    },
  });
  const data = useTasksWorkspaceData();
  const { settings: listSettings } = useTaskListSettings(data.taskTargets);
  const providersByEnvironment = useEnvironmentProviders();
  const settings = usePrimarySettings();
  const providerCatalogByEnvironment = useMemo(() => {
    const catalogs = new Map<
      EnvironmentId,
      {
        readonly entries: ReturnType<typeof deriveProviderInstanceEntries>;
        readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, readonly AppModelOption[]>;
      }
    >();
    for (const environmentId of new Set(
      data.agentProjects.map((project) => project.environmentId),
    )) {
      const environmentProviders = providersByEnvironment.get(environmentId);
      if (!environmentProviders) continue;
      const entries = sortProviderInstanceEntries(
        deriveProviderInstanceEntries(environmentProviders),
      );
      const modelOptionsByInstance = new Map<ProviderInstanceId, readonly AppModelOption[]>();
      for (const entry of entries) {
        modelOptionsByInstance.set(
          entry.instanceId,
          getAppModelOptionsForInstance(settings, entry),
        );
      }
      catalogs.set(environmentId, { entries, modelOptionsByInstance });
    }
    return catalogs;
  }, [data.agentProjects, providersByEnvironment, settings]);
  const navigateBack = useCallback(() => {
    if (canGoBack) {
      window.history.back();
      return;
    }
    void navigate({
      to: selectedAgentKey ? "/workers" : "/",
      ...(selectedAgentKey ? { search: {}, replace: true } : {}),
    } as never);
  }, [canGoBack, navigate, selectedAgentKey]);

  return (
    <AgentsView
      projects={data.agentProjects}
      allProjects={data.projects}
      agents={data.agents.agents}
      tasks={data.tasks.tasks}
      runs={data.agents.runs}
      status={data.agentsStatus}
      {...(selectedAgentKey === undefined ? {} : { initialSelectedAgentKey: selectedAgentKey })}
      canMutateEnvironment={data.canMutateAgents}
      workflowVersion={taskWorkflowVersionOf(listSettings)}
      providerCatalogByEnvironment={providerCatalogByEnvironment}
      getClient={data.getClient}
      onReload={data.reload}
      onNavigateBack={navigateBack}
      onSelectedAgentKeyChange={(agentKey) => {
        void navigate({
          to: "/workers",
          search: agentKey ? { agent: agentKey } : {},
          ...(agentKey ? {} : { replace: true }),
        } as never);
      }}
      onOpenTask={(environmentId, taskId) => {
        void navigate({
          to: "/tasks",
          search: { task: `${environmentId}:${taskId}` },
        } as never);
      }}
      onOpenThread={(environmentId, threadId) => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId },
        });
      }}
    />
  );
}
