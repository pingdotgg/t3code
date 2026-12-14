import * as HomeProjectScopes from "@t3tools/client-runtime/state/home-project-scopes";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";

import { m, type MessageResolver } from "../../i18n/messages";

export {
  homeProjectIconFallbacksByKey,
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
  resolve: MessageResolver = m,
): ReadonlyArray<HomeProjectScopes.HomeProjectScope> {
  return HomeProjectScopes.buildHomeProjectScopes(input, resolve);
}

/** The Projects tab's filter choices: No project threads have a tab of their own. */
export function projectsTabFilterScopes(
  scopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
): HomeProjectScopes.HomeProjectScope[] {
  return pickableProjectGroups(scopes).filter((scope) => !scope.representative.isScratch);
}

/** The Projects tab's project filter; a saved filter naming the No project group reads as all projects. */
export function resolveProjectsTabFilterScope(
  ...args: Parameters<typeof HomeProjectScopes.resolveHomeProjectFilterScope>
): HomeProjectScopes.HomeProjectScope | null {
  const scope = HomeProjectScopes.resolveHomeProjectFilterScope(...args);
  return scope?.representative.isScratch ? null : scope;
}
