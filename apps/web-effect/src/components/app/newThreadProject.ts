import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import type { ProjectItem } from "../../model.ts";
import { AppRoute } from "../../routes.ts";
import type { AppState } from "./appShells.ts";

type Readiness = Pick<
  AppState,
  | "projects"
  | "environments"
  | "operableEnvironmentIds"
  | "serverConfigs"
  | "scratchRoots"
  | "projectGrouping"
>;

const checkoutOf = (state: Readiness, item: ProjectItem) => ({
  item,
  environmentId: item.environmentId,
  id: item.id,
  workspaceRoot: item.workspaceRoot,
  repositoryIdentity: item.repositoryIdentity ?? null,
  ...(isScratchProject(item, state.scratchRoots.get(item.environmentId))
    ? { isScratch: true as const }
    : {}),
});

/** apps/web's readNewThreadProject over every project App lists. */
const resolverOf = (state: Readiness) => {
  const operable = new Set(
    state.environments.flatMap((env) =>
      env.phase === "connected" && state.operableEnvironmentIds.includes(env.environmentId)
        ? [env.environmentId]
        : [],
    ),
  );
  // Archived checkouts are never picked, so they are left out of the candidates.
  const projects = state.projects.flatMap((item) =>
    item.archived === true ? [] : [checkoutOf(state, item)],
  );
  const hasReadyProvider = (project: {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
  }) =>
    projectHasReadyProvider(
      operable.has(project.environmentId),
      state.serverConfigs.get(project.environmentId),
      project.id,
    );
  return (item: ProjectItem) =>
    resolveNewThreadProject({
      project: checkoutOf(state, item),
      projects,
      settings: state.projectGrouping,
      hasReadyProvider,
    }).item;
};

/**
 * Where a new thread opens when the user named `project` but not a machine: another checkout of
 * it when its own machine has no provider that can start one.
 */
export const newThreadProjectRef = (state: Readiness, project: ScopedProjectRef) => {
  const item = state.projects.find(
    (candidate) =>
      candidate.environmentId === project.environmentId && candidate.id === project.projectId,
  );
  if (item === undefined) return project;
  const target = resolverOf(state)(item);
  return target === item ? project : { environmentId: target.environmentId, projectId: target.id };
};

/** `AppRoute.NewThread` for `project`, on the machine `newThreadProjectRef` picks. */
export const newThreadRoute = (
  state: Readiness,
  project: ScopedProjectRef,
  search: { readonly group?: string; readonly groupName?: string } = {},
) => {
  const target = newThreadProjectRef(state, project);
  return AppRoute.NewThread({
    search: { env: target.environmentId, project: target.projectId, ...search },
  });
};

interface ProviderFallback {
  readonly from: ScopedProjectRef;
  readonly to: ScopedProjectRef;
}

const sameRef = (a: ScopedProjectRef, b: ScopedProjectRef) =>
  a.environmentId === b.environmentId && a.projectId === b.projectId;

// Kept while unchanged, so the draft's props stay the same across App renders.
let lastFallbacks: ReadonlyArray<ProviderFallback> = [];

/** The projects whose new threads open on another checkout, for the draft's own project choice. */
export const newThreadFallbacks = (state: Readiness): ReadonlyArray<ProviderFallback> => {
  const resolve = resolverOf(state);
  const next = state.projects.flatMap((item): ReadonlyArray<ProviderFallback> => {
    if (item.archived === true) return [];
    const target = resolve(item);
    return target === item
      ? []
      : [
          {
            from: { environmentId: item.environmentId, projectId: item.id },
            to: { environmentId: target.environmentId, projectId: target.id },
          },
        ];
  });
  const unchanged =
    next.length === lastFallbacks.length &&
    next.every((entry, index) => {
      const last = lastFallbacks[index];
      return last !== undefined && sameRef(entry.from, last.from) && sameRef(entry.to, last.to);
    });
  if (!unchanged) lastFallbacks = next;
  return lastFallbacks;
};

let lastThreadedProjects: ReadonlyArray<string> = [];

/** The scoped keys of projects with threads, kept while unchanged as `newThreadFallbacks` is. */
export const threadedProjects = (
  threads: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }>,
): ReadonlyArray<string> => {
  const next = [...new Set(threads.map((thread) => projectKey(thread)))].sort();
  const unchanged =
    next.length === lastThreadedProjects.length &&
    next.every((key, index) => key === lastThreadedProjects[index]);
  if (!unchanged) lastThreadedProjects = next;
  return lastThreadedProjects;
};
