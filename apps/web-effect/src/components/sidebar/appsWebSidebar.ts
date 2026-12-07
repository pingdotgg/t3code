import type { ScopedProjectRef } from "@t3tools/contracts";

import { LEGACY_PROJECT_EXPANSION_DEFAULT_KEY } from "../../lib/appsWebUiState.ts";
import type { SidebarProject } from "./sidebarLogic.ts";

// The sidebar's folders, filter and manual order live in apps/web's UI state, under the keys
// apps/web gives each project group (`layoutKeys`, set where projects are grouped).

type LayoutProject = Pick<SidebarProject, "ref" | "layoutKeys">;

const sameRef = (a: ScopedProjectRef, b: ScopedProjectRef) =>
  a.environmentId === b.environmentId && a.projectId === b.projectId;

/** apps/web's resolveProjectExpanded over the folder's sidebarFolderExpansionKeys. */
export const folderExpanded = (
  projectExpandedById: Readonly<Record<string, boolean>>,
  project: LayoutProject,
): boolean => {
  for (const key of project.layoutKeys?.expansion ?? []) {
    const expanded = projectExpandedById[key];
    if (expanded !== undefined) return expanded;
  }
  return projectExpandedById[LEGACY_PROJECT_EXPANSION_DEFAULT_KEY] ?? true;
};

/** The filter's apps/web keys: each filtered project's group key. */
export const scopeKeysOf = (
  scope: ReadonlyArray<ScopedProjectRef>,
  projects: ReadonlyArray<LayoutProject>,
): ReadonlyArray<string> =>
  scope.flatMap((ref) => {
    const key = projects.find((project) => sameRef(project.ref, ref))?.layoutKeys?.project;
    return key === undefined ? [] : [key];
  });

/** The rows apps/web's filter keys name, in the filter's order. */
export const scopeRefsOf = (
  keys: ReadonlyArray<string>,
  projects: ReadonlyArray<LayoutProject>,
): ReadonlyArray<ScopedProjectRef> =>
  keys.flatMap((key) => {
    const project = projects.find((candidate) => candidate.layoutKeys?.project === key);
    return project === undefined ? [] : [project.ref];
  });

/**
 * `projects` in apps/web's manual order: its orderItemsByPreferredIds over each project's
 * getProjectOrderKey (or pre-v1 path key), a group placed by its first member. Projects the
 * order never names follow, as they came.
 */
export const inProjectOrder = <P extends LayoutProject>(
  projects: ReadonlyArray<P>,
  order: ReadonlyArray<string>,
): ReadonlyArray<P> => {
  if (order.length === 0) return projects;
  const indexOf = new Map(order.map((key, index) => [key, index] as const));
  const rank = (project: P) =>
    Math.min(
      order.length,
      ...(project.layoutKeys?.order ?? []).map((key) => indexOf.get(key) ?? order.length),
    );
  return projects
    .map((project, index) => ({ project, index, rank: rank(project) }))
    .toSorted((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ project }) => project);
};
