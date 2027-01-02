import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { EnvironmentPresentation } from "~/state/environments";

export interface SharedProjectCoverage {
  readonly totalSharedProjects: number;
  readonly hostedByEnvironment: ReadonlyMap<EnvironmentId, number>;
}

/**
 * Counts logical non-scratch, non-archived projects present on at least two
 * listed environments, and how many of those shared projects each machine hosts.
 */
export function computeSharedProjectCoverage(
  projects: ReadonlyArray<
    Pick<
      EnvironmentProject,
      "id" | "environmentId" | "workspaceRoot" | "repositoryIdentity" | "isScratch" | "archivedAt"
    >
  >,
  environments: ReadonlyArray<
    Pick<EnvironmentPresentation, "environmentId" | "connection" | "serverConfig">
  >,
  groupingSettings: ProjectGroupingSettings,
): SharedProjectCoverage {
  const scratchRootByEnv = new Map<EnvironmentId, string | null>();
  for (const environment of environments) {
    scratchRootByEnv.set(
      environment.environmentId,
      availableScratchWorkspaceRoot(environment.connection.phase, environment.serverConfig),
    );
  }

  const environmentsByGroupKey = new Map<string, Set<EnvironmentId>>();
  for (const project of projects) {
    if (!scratchRootByEnv.has(project.environmentId)) continue;
    if (!isPickableProjectMember(project)) continue;
    const scratchRoot = scratchRootByEnv.get(project.environmentId) ?? null;
    if (isScratchProject(project, scratchRoot)) continue;

    const groupKey = deriveLogicalProjectKeyFromSettings(project, groupingSettings);
    let members = environmentsByGroupKey.get(groupKey);
    if (!members) {
      members = new Set<EnvironmentId>();
      environmentsByGroupKey.set(groupKey, members);
    }
    members.add(project.environmentId);
  }

  const hostedByEnvironment = new Map<EnvironmentId, number>();
  for (const environment of environments) {
    hostedByEnvironment.set(environment.environmentId, 0);
  }

  let totalSharedProjects = 0;
  for (const memberEnvs of environmentsByGroupKey.values()) {
    if (memberEnvs.size < 2) continue;
    totalSharedProjects += 1;
    for (const environmentId of memberEnvs) {
      hostedByEnvironment.set(environmentId, (hostedByEnvironment.get(environmentId) ?? 0) + 1);
    }
  }

  return { totalSharedProjects, hostedByEnvironment };
}
