import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";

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

/** The project a draft opens on when its environment is chosen without one. */
export function readNewChatFallbackProject(
  environmentId: EnvironmentId | null,
): EnvironmentProject | null {
  const scratchRoot =
    environmentId === null
      ? undefined
      : appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.scratchWorkspaceRoot;
  return newChatFallbackProject({
    environmentId,
    projects: appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .filter(
        (entry) => entry.environmentId === environmentId && !isScratchProject(entry, scratchRoot),
      ),
    threads: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
    useLastProject: readPreferences().useLastProjectForNewThreads,
  });
}

/** `seed`, moved to another machine when the project the draft would open on has no provider. */
export function readNewChatSeed(seed: NewChatSeed): NewChatSeed {
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  const environmentId =
    seed.environmentId ??
    [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.keys()].find((id) =>
      connectedIds.includes(id),
    ) ??
    null;
  const project =
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .find((entry) => entry.environmentId === seed.environmentId && entry.id === seed.projectId) ??
    readNewChatFallbackProject(environmentId);
  if (project === null) return seed;
  const target = readNewThreadProject(project);
  return target === project ? seed : { environmentId: target.environmentId, projectId: target.id };
}
