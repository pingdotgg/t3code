import * as HomeProjectScopes from "@t3tools/client-runtime/state/home-project-scopes";
import {
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadSearchScope } from "@t3tools/client-runtime/state/thread-search";
import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  SidebarProjectGroupingMode,
} from "@t3tools/contracts";

import type { MessageResolver } from "../../i18n/messages";
import { mSource } from "gt-react-native";

export {
  homeProjectIconFallbacksByKey,
  resolveHomeProjectFilterScope,
  sortHomeProjectScopes,
  type HomeProjectScope,
  type HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";

export function buildHomeProjectScopes(
  input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly environmentId: EnvironmentId | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<HomeProjectScopes.HomeProjectScope> {
  return HomeProjectScopes.buildHomeProjectScopes(input, resolve);
}

export function shouldBatchThreadUpdates(
  scopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
) {
  const environments = new Set<EnvironmentId>();
  for (const scope of scopes) {
    for (const project of scope.projectRefs) {
      environments.add(project.environmentId);
      if (environments.size > 2) return true;
    }
  }
  return false;
}

export function resolveHomeProjectFilterSelection(
  scopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
  projects: ReadonlyArray<EnvironmentProject>,
  options: {
    readonly selectedProjectKeys: ReadonlyArray<string>;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
): {
  readonly selectedProjectScopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>;
  readonly hiddenProjectKeys: ReadonlyArray<string>;
} {
  if (options.selectedProjectKeys.length === 0) {
    return { selectedProjectScopes: [], hiddenProjectKeys: [] };
  }
  const byKey = new Map(pickableProjectGroups(scopes).map((scope) => [scope.key, scope]));
  const resolved = new Set<HomeProjectScopes.HomeProjectScope>();
  const hiddenProjectKeys: string[] = [];
  // A legacy per-environment scratch key resolves here; the stored value is only
  // rewritten when the user picks a filter.
  for (const key of options.selectedProjectKeys) {
    const migrated =
      byKey.get(key) ??
      byKey.get(
        resolveScratchProjectScopeKey(key, projects, {
          sidebarProjectGroupingMode: options.projectGroupingMode,
          sidebarProjectGroupingOverrides: {},
        }) ?? key,
      );
    if (migrated) resolved.add(migrated);
    else hiddenProjectKeys.push(key);
  }
  return { selectedProjectScopes: Array.from(resolved), hiddenProjectKeys };
}

export function homeProjectSearchScope(
  projectRefs: ReadonlyArray<ScopedProjectRef> | null,
): ThreadSearchScope {
  if (projectRefs === null) return {};
  const projectIdsByEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const { environmentId, projectId } of projectRefs) {
    let ids = projectIdsByEnvironment.get(environmentId);
    if (ids === undefined) {
      ids = [];
      projectIdsByEnvironment.set(environmentId, ids);
    }
    ids.push(projectId);
  }
  return { projectIdsByEnvironment: Object.fromEntries(projectIdsByEnvironment) };
}
