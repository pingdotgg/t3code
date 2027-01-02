import type { NavigationState } from "@react-navigation/native";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { pullRequestRefKey } from "./pullRequestList";

export const pullRequestSelectionKey = (
  ref: Pick<PullRequestListEntry, "host" | "repository" | "number"> & {
    readonly environmentId: string;
  },
) => `${ref.environmentId}:${pullRequestRefKey(ref)}`;

export function selectedPullRequestKeyOf(params: object | undefined) {
  return params &&
    "environmentId" in params &&
    "host" in params &&
    "repository" in params &&
    "number" in params &&
    typeof params.environmentId === "string" &&
    typeof params.host === "string" &&
    typeof params.repository === "string" &&
    typeof params.number === "number"
    ? pullRequestSelectionKey({
        environmentId: params.environmentId,
        host: params.host,
        repository: params.repository,
        number: params.number,
      })
    : null;
}

export function selectedPullRequestKey(state: Pick<NavigationState, "routes" | "index">) {
  for (let index = state.index; index >= 0; index--) {
    const route = state.routes[index];
    if (!route) continue;
    if (route.name === "Home" || route.name.startsWith("Thread")) return null;
    if (!route.name.startsWith("PullRequest")) continue;
    const key = selectedPullRequestKeyOf(route.params);
    if (key !== null || route.name === "PullRequest") return key;
  }
  return null;
}
