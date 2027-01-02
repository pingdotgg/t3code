import type { NavigationState } from "@react-navigation/native";
import { pullRequestSelectionKey } from "@t3tools/client-runtime/pull-request-list";

/** The selected pull request's key from a route's params, when they name one. */
export function selectedPullRequestKeyOf(params: object | undefined) {
  if (
    params &&
    "environmentId" in params &&
    "host" in params &&
    "repository" in params &&
    "number" in params &&
    typeof params.environmentId === "string" &&
    typeof params.host === "string" &&
    typeof params.repository === "string" &&
    typeof params.number === "number"
  ) {
    return pullRequestSelectionKey({
      environmentId: params.environmentId,
      projectId:
        "projectId" in params && typeof params.projectId === "string"
          ? params.projectId
          : undefined,
      host: params.host,
      repository: params.repository,
      number: params.number,
    });
  }
  return null;
}

export function selectedPullRequestKey(state: Pick<NavigationState, "routes" | "index">) {
  for (let index = state.index; index >= 0; index--) {
    const route = state.routes[index];
    if (!route) continue;
    if (route.name === "Home" || route.name.startsWith("Thread")) return null;
    if (!route.name.startsWith("PullRequest")) continue;
    const key = selectedPullRequestKeyOf(route.params);
    if (key !== null) return key;
    if (route.name === "PullRequest") return null;
  }
  return null;
}
