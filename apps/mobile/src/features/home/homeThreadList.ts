import * as HomeProjectScopes from "@t3tools/client-runtime/state/home-project-scopes";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";

export {
  buildHomeProjectScopes,
  homeProjectIconFallbacksByKey,
  sortHomeProjectScopes,
  type HomeProjectScope,
  type HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";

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
