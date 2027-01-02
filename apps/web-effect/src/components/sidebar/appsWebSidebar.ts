import { projectKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { LEGACY_PROJECT_EXPANSION_DEFAULT_KEY } from "../../lib/appsWebUiState.ts";
import { type ProjectItem, projectRefOf } from "../../model.ts";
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
): ReadonlyArray<ScopedProjectRef> => {
  if (keys.length === 0) return [];
  // One pass over the projects, so many filtered projects do not rescan them per key.
  const byKey = new Map<string, ScopedProjectRef>();
  for (const project of projects) {
    const key = project.layoutKeys?.project;
    if (key !== undefined && !byKey.has(key)) byKey.set(key, project.ref);
  }
  return keys.flatMap((key) => byKey.get(key) ?? []);
};

/**
 * apps/web's filterSidebarProjectScopeKeysByEnvironment: the project filter once `excluded` hides
 * its machines. Only a project the change hides drops out; one already hidden or not loaded keeps
 * its key, and hiding every machine keeps them all, so switching hosts through none keeps it.
 */
export const environmentScopeKeys = (input: {
  readonly keys: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<Pick<SidebarProject, "ref" | "groupMembers" | "layoutKeys">>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly excluded: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<string> => {
  if (input.environmentIds.every((id) => input.excluded.has(id))) return input.keys;
  const hidden = new Set(
    input.projects.flatMap((project) =>
      (project.groupMembers ?? [project.ref]).every((ref) => input.excluded.has(ref.environmentId))
        ? [project.layoutKeys?.project ?? projectKey(project.ref)]
        : [],
    ),
  );
  return input.keys.filter((key) => !hidden.has(key));
};

/**
 * apps/web's resolveScopedNewThreadProjectRef: with the filter on one open project, New starts
 * there, in the viewed thread's member of it, else the group's own; null leaves the picker.
 */
type ScopeProject = Pick<
  ProjectItem,
  "id" | "environmentId" | "archived" | "layoutKeys" | "groupMembers"
>;

const scopedGroupsOf = (
  scopeKeys: ReadonlyArray<string>,
  projects: ReadonlyArray<ScopeProject>,
) => {
  if (scopeKeys.length === 0) return [];
  const keys = new Set(scopeKeys);
  return projects.filter(
    (project) =>
      project.archived !== true &&
      project.layoutKeys !== undefined &&
      keys.has(project.layoutKeys.project),
  );
};

/**
 * apps/web's resolveSidebarProjectScope `scopedProjectKeys`: every member project of the filtered
 * groups, or null when the filter shows every project.
 */
export const scopedProjectMembers = (
  scopeKeys: ReadonlyArray<string>,
  projects: ReadonlyArray<ScopeProject>,
): ReadonlyArray<ScopedProjectRef> | null => {
  const members = scopedGroupsOf(scopeKeys, projects).flatMap(
    (group) => group.groupMembers ?? [projectRefOf(group)],
  );
  return members.length === 0 ? null : members;
};

export const scopedNewThreadProject = (input: {
  readonly scopeKeys: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<ScopeProject>;
  readonly viewed: ScopedProjectRef | null;
}): ScopedProjectRef | null => {
  const [group, ...others] = scopedGroupsOf(input.scopeKeys, input.projects);
  if (group === undefined || others.length > 0) return null;
  const members = group.groupMembers ?? [projectRefOf(group)];
  const memberAt = (ref: ScopedProjectRef) => members.find((member) => sameRef(member, ref));
  return (
    (input.viewed === null ? undefined : memberAt(input.viewed)) ??
    memberAt(projectRefOf(group)) ??
    null
  );
};

/**
 * `projects` in apps/web's manual order:its orderItemsByPreferredIds over each project's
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
