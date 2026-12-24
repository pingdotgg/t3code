import { newThreadPlacementAtom } from "@t3tools/client-runtime/load-balancing";
import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { environmentCatalog } from "./environments.ts";
import { projectGroupingAtom, readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentOperateScopesAtom,
  environmentServerConfigsAtom,
} from "./threadList.ts";
import { environmentProjects, environmentThreadShells } from "./threads.ts";

/** Whether the project's machine can start a thread, with that provider if one is named. */
export function readProjectReady(
  { environmentId, id }: EnvironmentProject,
  provider?: ProviderInstanceId,
): boolean | null {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  return projectHasReadyProvider(
    appAtomRegistry.get(connectedEnvironmentIdsAtom).includes(environmentId) &&
      appAtomRegistry.get(environmentOperateScopesAtom).get(environmentId)?.canOperate === true,
    config === undefined || provider === undefined
      ? config
      : {
          ...config,
          providers: config.providers.filter((entry) => entry.instanceId === provider),
        },
    id,
  );
}

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const target = resolveNewThreadProject({
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: appAtomRegistry.get(projectGroupingAtom),
    hasReadyProvider: readProjectReady,
  });
  if (readPreferences().loadBalancingEnabled) {
    appAtomRegistry.set(newThreadPlacementAtom, {
      environmentId: target.environmentId,
      projectId: target.id,
    });
  }
  return target;
}

/**
 * The project a draft without one opens on, from its environment's `projects`: the one with the
 * latest thread, else the first listed. Without `useLastProject`, only a sole project.
 */
export function newChatFallbackProject(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly useLastProject: boolean;
}): EnvironmentProject | null {
  const { environmentId, projects, threads, useLastProject } = input;
  if (environmentId === null) return null;
  if (!useLastProject) return projects.length === 1 ? (projects[0] ?? null) : null;
  const latest = threads
    .filter((thread) => thread.environmentId === environmentId && thread.archivedAt === null)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  return projects.find((project) => project.id === latest?.projectId) ?? projects[0] ?? null;
}

interface NewChatSeed {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: EnvironmentProject["id"] | null;
}

/** `seed`, moved to another machine when the project the draft would open on has no provider. */
export function readNewChatSeed(seed: NewChatSeed): NewChatSeed {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  const environmentId =
    seed.environmentId ??
    [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.keys()].find((id) =>
      connectedIds.includes(id),
    ) ??
    null;
  const scratchRoot =
    environmentId === null
      ? undefined
      : appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.scratchWorkspaceRoot;
  const project =
    projects.find(
      (entry) => entry.environmentId === seed.environmentId && entry.id === seed.projectId,
    ) ??
    newChatFallbackProject({
      environmentId,
      projects: projects.filter(
        (entry) => entry.environmentId === environmentId && !isScratchProject(entry, scratchRoot),
      ),
      threads: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
      useLastProject: readPreferences().useLastProjectForNewThreads,
    });
  if (project === null) return seed;
  const target = readNewThreadProject(project);
  return target === project ? seed : { environmentId: target.environmentId, projectId: target.id };
}
