import { mSource } from "gt-react-native";
import * as HomeProjectScopes from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";

import type { MessageResolver } from "../../i18n/messages";

export {
  findHomeProjectScope,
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
