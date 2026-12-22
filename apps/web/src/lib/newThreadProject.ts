import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, type ScopedProjectRef } from "@t3tools/contracts";

import {
  readSidebarPreferences,
  resolveActiveExcludedEnvironmentIds,
  resolveSidebarEnvironmentId,
} from "../components/sidebar/sidebarPreferences";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { useUiStateStore } from "../uiStateStore";

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  const liveEnvironments = appAtomRegistry.get(environmentSummaries.identitiesAtom);
  const activeEnvironmentId = resolveSidebarEnvironmentId(
    readSidebarPreferences().environmentId,
    liveEnvironments,
  );
  if (activeEnvironmentId !== null && project.environmentId === activeEnvironmentId) {
    return project;
  }
  const excludedEnvironmentIds =
    activeEnvironmentId === null
      ? resolveActiveExcludedEnvironmentIds(
          useUiStateStore.getState().sidebarExcludedEnvironmentIds,
          liveEnvironments.map((environment) => environment.environmentId),
        )
      : null;
  const projects =
    activeEnvironmentId !== null
      ? readProjects().filter(
          (candidate) =>
            candidate.environmentId === project.environmentId ||
            candidate.environmentId === activeEnvironmentId,
        )
      : excludedEnvironmentIds && excludedEnvironmentIds.size > 0
        ? readProjects().filter(
            (candidate) =>
              candidate.environmentId === project.environmentId ||
              !excludedEnvironmentIds.has(candidate.environmentId),
          )
        : readProjects();
  return resolveNewThreadProject({
    project,
    projects,
    settings: selectProjectGroupingSettings(getClientSettings()),
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(
        connectedIds.includes(environmentId) &&
          readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        configs.get(environmentId),
        id,
      ),
  });
}

export function readNewThreadProjectRef(projectRef: ScopedProjectRef): ScopedProjectRef {
  const project = readProject(projectRef);
  if (project === null) return projectRef;
  const target = readNewThreadProject(project);
  return target === project ? projectRef : scopeProjectRef(target.environmentId, target.id);
}
