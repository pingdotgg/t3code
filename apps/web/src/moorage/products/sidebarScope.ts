import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { inScope, type ProjectScope } from "./scope";

interface SidebarScope {
  readonly projectScopeKeys: string[];
  readonly projectGroups: SidebarProjectSnapshot[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
}

/** No project filter at all, as T3 Code's thread list starts. */
export const WHOLE_SIDEBAR: SidebarScope = {
  projectScopeKeys: [],
  projectGroups: [],
  scopedProjectKeys: null,
};

/** The groups T3 Code's own project filter can pick from under the Project. */
export function groupsInScope(
  scope: ProjectScope | null,
  groups: ReadonlyArray<SidebarProjectSnapshot>,
): SidebarProjectSnapshot[] {
  return scope === null
    ? [...groups]
    : groups.filter((group) => group.memberProjectRefs.some((ref) => inScope(scope, ref)));
}

/**
 * T3 Code's thread filter narrowed to the breadcrumb's Project: its own choice counts within the
 * Project, and one that names only other projects is left alone until the scope is All again.
 */
export function narrowSidebarScope(
  scope: ProjectScope | null,
  chosen: SidebarScope,
  groups: ReadonlyArray<SidebarProjectSnapshot>,
): SidebarScope {
  if (scope === null) return chosen;
  const picked = groupsInScope(scope, chosen.projectGroups);
  const projectGroups = picked.length > 0 ? picked : groupsInScope(scope, groups);
  return {
    projectScopeKeys: picked.map((group) => group.projectKey),
    projectGroups,
    scopedProjectKeys: new Set(
      projectGroups.flatMap((group) =>
        group.memberProjectRefs
          .filter((ref) => inScope(scope, ref))
          .map((ref) => `${ref.environmentId}:${ref.projectId}`),
      ),
    ),
  };
}
