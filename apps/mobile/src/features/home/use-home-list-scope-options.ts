import { useAtomValue } from "@effect/atom-react";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { formatProjectDisplayName } from "@t3tools/shared/projectPresentation";
import { useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";

import { useProjectPresentation } from "../../lib/useProjectPresentation";
import { useProjects } from "../../state/entities";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useLaunchingThreads } from "../../state/use-pending-new-tasks";
import { useWorkspaceState } from "../../state/workspace";
import { useHomeListOptions } from "./home-list-options";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "./home-route-visibility";
import { homeListFilterEnvironments, type HomeListSelection } from "./home-list-filter-menu";
import {
  buildHomeProjectScopes,
  resolveHomeProjectFilterSelection,
  sortHomeProjectScopes,
} from "./homeThreadList";

/**
 * The home thread list's scope for a header that sits outside the list, such as the iOS workspace
 * root title. It reads the same options and derivations the list itself uses.
 */
export function useHomeListScopeOptions(): HomeListSelection {
  const gt = useGT();
  const m = useMessages();
  const { capitalizeProjectNames } = useProjectPresentation();
  const projects = useProjects();
  const visible = useHomeRouteVisible();
  const threads = useLaunchingThreads(
    useAtomValueWhileVisible(steadyNavigationThreadShellsAtom, visible),
  );
  const { environments: workspaceEnvironments } = useWorkspaceState();
  const machines = useAtomValue(
    threadListEnvironmentsAtom,
    (state) => state.machineByEnvironmentId,
  );
  const environments = homeListFilterEnvironments(workspaceEnvironments, machines);
  const availableEnvironmentIds = useMemo(
    () => new Set(environments.map((environment) => environment.environmentId)),
    [environments],
  );
  const { options, setSelectedEnvironmentId, setSelectedProjectKeys } =
    useHomeListOptions(availableEnvironmentIds);
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects,
          environmentId: options.selectedEnvironmentId,
          projectGroupingMode: options.projectGroupingMode,
        },
        m,
      ),
    [m, options.projectGroupingMode, options.selectedEnvironmentId, projects],
  );
  const projectFilterOptions = useMemo(
    () =>
      pickableProjectGroups(
        sortHomeProjectScopes({
          scopes: projectScopes,
          threads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
        }),
      ).map((scope) => ({
        key: scope.key,
        label: scope.representative.isScratch
          ? gt`No project`
          : formatProjectDisplayName(scope.title, capitalizeProjectNames),
      })),
    [capitalizeProjectNames, gt, projectScopes, threads],
  );
  return {
    environments,
    projects: projectFilterOptions,
    selectedEnvironmentId: options.selectedEnvironmentId,
    selectedProjectKeys: resolveHomeProjectFilterSelection(
      projectScopes,
      projects,
      options,
    ).selectedProjectScopes.map((scope) => scope.key),
    onEnvironmentChange: setSelectedEnvironmentId,
    onProjectsChange: setSelectedProjectKeys,
  };
}
