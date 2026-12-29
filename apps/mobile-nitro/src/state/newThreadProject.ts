import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { environmentCatalog } from "./environments.ts";
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentOperateScopesAtom,
  environmentServerConfigsAtom,
} from "./threadList.ts";
import { environmentProjects, environmentThreadShells } from "./threads.ts";

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  const operateScopes = appAtomRegistry.get(environmentOperateScopesAtom);
  return resolveNewThreadProject({
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: {
      sidebarProjectGroupingMode: readPreferences().projectGroupingMode,
      sidebarProjectGroupingOverrides: {},
    },
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(
        connectedIds.includes(environmentId) &&
          operateScopes.get(environmentId)?.canOperate === true,
        configs.get(environmentId),
        id,
      ),
  });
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
  const pickable = projects.filter(
    (project) =>
      project.environmentId === environmentId &&
      isPickableProjectMember(project) &&
      project.isScratch !== true,
  );
  if (pickable.length === 0) return null;
  if (!useLastProject) return pickable.length === 1 ? (pickable[0] ?? null) : null;
  const pickableById = new Map(pickable.map((project) => [project.id, project]));
  const latest = threads
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        pickableById.has(thread.projectId),
    )
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  return (latest ? pickableById.get(latest.projectId) : undefined) ?? pickable[0] ?? null;
}

interface NewChatSeed {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: EnvironmentProject["id"] | null;
}

/**
 * `seed`, with an archived or missing project dropped in favor of the environment's fallback,
 * moved to another machine when the project the draft would open on has no provider.
 */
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
  const seededEntry =
    seed.environmentId !== null && seed.projectId !== null
      ? projects.find(
          (entry) => entry.environmentId === seed.environmentId && entry.id === seed.projectId,
        )
      : undefined;
  const seededProject =
    seededEntry !== undefined && isPickableProjectMember(seededEntry) ? seededEntry : null;
  const environmentHasProjects =
    seed.environmentId !== null &&
    projects.some((entry) => entry.environmentId === seed.environmentId);
  const droppedSeed =
    seed.projectId !== null &&
    seededProject === null &&
    (seed.environmentId === null || seededEntry !== undefined || environmentHasProjects);
  const fallbackSeed: NewChatSeed = droppedSeed
    ? { environmentId: seed.environmentId, projectId: null }
    : seed;
  const project =
    seededProject ??
    newChatFallbackProject({
      environmentId,
      projects: projects.filter(
        (entry) => entry.environmentId === environmentId && !isScratchProject(entry, scratchRoot),
      ),
      threads: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
      useLastProject: readPreferences().useLastProjectForNewThreads,
    });
  if (project === null) return fallbackSeed;
  const target = readNewThreadProject(project);
  return target === project && !droppedSeed
    ? fallbackSeed
    : { environmentId: target.environmentId, projectId: target.id };
}
