import {
  type NewThreadProjectScope,
  projectHasReadyProvider,
  resolveDraftProject,
} from "@t3tools/client-runtime/state/new-thread-project";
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
export function readNewThreadProject(
  project: EnvironmentProject,
  scope: NewThreadProjectScope = {},
): EnvironmentProject {
  return readDraftProject(project, scope).project;
}

export function readDraftProject(project: EnvironmentProject, scope: NewThreadProjectScope) {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  const operateScopes = appAtomRegistry.get(environmentOperateScopesAtom);
  const preferences = readPreferences();
  return resolveDraftProject({
    project,
    manualEnvironmentId: scope.manualEnvironmentId ?? null,
    draftProject: scope.draftProject ?? null,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    visibleProjects: scope.projects,
    settings: {
      sidebarProjectGroupingMode: preferences.projectGroupingMode,
      sidebarProjectGroupingOverrides: {},
    },
    projectDefaultEnvironmentIds: preferences.projectDefaultEnvironmentIds,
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
  readonly awaitingProject?: true;
}

/** Defer routing until the project list arrives if no checkout is available yet. */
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
  if (project === null) return { ...seed, awaitingProject: true };
  const target = readNewThreadProject(project);
  return { environmentId: target.environmentId, projectId: target.id };
}
