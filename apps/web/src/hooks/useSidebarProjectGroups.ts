import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import {
  orderItemsByPreferredIds,
  scopeSidebarDelegatedUnderParent,
  sortSidebarProjectGroups,
} from "../components/Sidebar.logic";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { filterNonBotProjects } from "../lib/bot";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../state/environments";
import {
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { useClientSettings } from "./useSettings";

export function useSidebarProjectGroupViews(environmentId: EnvironmentId | null = null) {
  const projects = useProjects();
  // Activity order lags a running thread's streaming ticks until its next
  // real change; reading every tick re-rendered the whole sidebar with it.
  const threads = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  // Bot's fallback workspace can sit inside a real repository. Drop it before grouping, or the
  // two projects merge under one repository name instead of the repository keeping its own.
  const sidebarProjects = filterNonBotProjects(projects, threads, serverConfigs);
  const delegatedUnderParent = useDelegatedUnderParent();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const environments = useEnvironmentIdentities();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const resolve = useMessages();
  const orderedProjects = orderItemsByPreferredIds({
    items: sidebarProjects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  const labels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const buildGroups = (visibleProjects: typeof ordered) =>
    buildSidebarProjectSnapshots(
      {
        projects: visibleProjects,
        groupScratchProjects: true,
        settings: groupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => labels.get(environmentId) ?? null,
      },
      resolve,
    );
  const ordered = sortOrder === "manual" ? orderedProjects : sidebarProjects;
  const allGroups = buildGroups(ordered);
  const allGroupsByKey = new Map(allGroups.map((group) => [group.projectKey, group] as const));
  const visibleGroups =
    environmentId === null
      ? allGroups
      : buildGroups(ordered.filter((project) => project.environmentId === environmentId)).map(
          (group) => ({
            ...group,
            pinned: allGroupsByKey.get(group.projectKey)?.pinned ?? group.pinned,
          }),
        );
  const projectGroups = sortSidebarProjectGroups(
    visibleGroups,
    threads,
    sortOrder,
    scopeSidebarDelegatedUnderParent(environmentId, threads, delegatedUnderParent),
  );
  return { allGroupsByKey, projectGroups };
}

export function useSidebarProjectGroups() {
  return useSidebarProjectGroupViews().projectGroups;
}
