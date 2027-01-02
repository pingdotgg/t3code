import * as Atom from "effect/reactivity/Atom";
import {
  isNewChatFallbackProject,
  projectHasReadyProvider,
  resolveNewThreadProject,
  selectNewChatEnvironment,
} from "@t3tools/client-runtime/state/new-thread-project";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { environmentCatalog } from "./environments.ts";
import { preferencesAtom, readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentOperateScopesAtom,
  environmentServerConfigsAtom,
} from "./threadList.ts";
import { environmentProjects, environmentThreadShells } from "./threads.ts";

/** Choose the checkout for a new thread, preserving a machine picked in the composer. */
export function readNewThreadProject(
  project: EnvironmentProject,
  explicitEnvironmentId?: EnvironmentProject["environmentId"] | null,
): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  const operateScopes = appAtomRegistry.get(environmentOperateScopesAtom);
  const preferences = readPreferences();
  return resolveNewThreadProject({
    explicitEnvironmentId: explicitEnvironmentId ?? null,
    defaultEnvironmentId: preferences.defaultEnvironmentId,
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: {
      sidebarProjectGroupingMode: preferences.projectGroupingMode,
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

export const newChatEnvironmentAtom = Atom.make((get) => {
  const connected = get(connectedEnvironmentIdsAtom);
  const ids = [...get(environmentCatalog.catalogValueAtom).entries.keys()].filter((id) =>
    connected.includes(id),
  );
  const preferred = get(preferencesAtom).defaultEnvironmentId;
  return selectNewChatEnvironment(ids, preferred, (id) => {
    if (!get(environmentOperateScopesAtom).get(id)?.canOperate) return false;
    const scratchRoot = get(environmentServerConfigsAtom).get(id)?.scratchWorkspaceRoot;
    return (
      scratchRoot != null ||
      get(environmentProjects.projectsAtom).some(
        (project) => project.environmentId === id && isNewChatFallbackProject(project, scratchRoot),
      )
    );
  });
});

/** Resolve the seed against the same initial environment as the project picker. */
export function readNewChatSeed(seed: NewChatSeed): NewChatSeed {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const environmentId = seed.environmentId ?? appAtomRegistry.get(newChatEnvironmentAtom);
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
        (entry) =>
          entry.environmentId === environmentId && isNewChatFallbackProject(entry, scratchRoot),
      ),
      threads: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
      useLastProject: readPreferences().useLastProjectForNewThreads,
    });
  if (project === null) return seed;
  const target = readNewThreadProject(project);
  return target === project ? seed : { environmentId: target.environmentId, projectId: target.id };
}
