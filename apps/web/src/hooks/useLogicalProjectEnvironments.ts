import {
  canOpenScratchProject,
  findCachedScratchProject,
} from "@t3tools/client-runtime/state/scratch-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import {
  selectGroupProjectPerEnvironment,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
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
      const connectionState = environment.connection.phase;
      if (environmentId === activeProject.environmentId) {
        pushEnvironment(environmentId, activeProject.id);
      } else if (
        canOpenScratchProject({ environmentId, connectionState }, serverConfig, allProjects)
      ) {
        pushEnvironment(
          environmentId,
          findCachedScratchProject(allProjects, environmentId)?.id ?? null,
        );
      }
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
