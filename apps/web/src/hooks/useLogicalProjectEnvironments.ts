import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { scratchProjectAvailability } from "@t3tools/client-runtime/state/scratch-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import {
  selectGroupProjectPerEnvironment,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useOfflineScratchProjects, useProjects } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useClientSettings } from "./useSettings";

export function useLogicalProjectEnvironments(
  activeProject: EnvironmentProject | null,
  scratchDraft: boolean,
  /** An unsent chat can move machine, so each machine offers the chat's own folder of the repository. */
  unsentChat = false,
): readonly EnvironmentOption[] {
  const { environments } = useEnvironments();
  const allProjects = useProjects();
  const offlineScratchProjects = useOfflineScratchProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);

  if (!activeProject) return [];
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const envs: EnvironmentOption[] = [];
  const pushEnvironment = (environmentId: EnvironmentId, projectId: ProjectId | null) => {
    const environment = environmentById.get(environmentId) ?? null;
    envs.push({
      environmentId,
      projectId,
      label: environment?.label ?? environmentId,
      isPrimary: environmentId === primaryEnvironmentId,
      pinned: environment?.pinned === true,
      machine: resolveEnvironmentMachineKind(environment?.serverConfig ?? null),
    });
  };
  if (scratchDraft) {
    for (const environment of environments) {
      const { environmentId, serverConfig } = environment;
      const offlineProject = offlineScratchProjects.get(environmentId);
      const { ready } = scratchProjectAvailability({
        connected: environment.connection.phase === "connected",
        serverConfig,
        offlineProject,
      });
      if (!ready && environmentId !== activeProject.environmentId) continue;
      const scratchProject =
        environmentId === activeProject.environmentId
          ? activeProject
          : (offlineProject ??
            allProjects.find(
              (p) =>
                p.environmentId === environmentId &&
                isScratchProject(p, serverConfig?.scratchWorkspaceRoot),
            ));
      pushEnvironment(environmentId, scratchProject?.id ?? null);
    }
  } else {
    for (const project of selectGroupProjectPerEnvironment(
      activeProject,
      allProjects,
      projectGroupingSettings,
      { sameFolder: unsentChat },
    )) {
      pushEnvironment(project.environmentId, project.id);
    }
  }
  envs.sort((a, b) => {
    const aPinned = a.pinned === true;
    const bPinned = b.pinned === true;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
  });
  return envs;
}
