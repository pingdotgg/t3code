import type { NavigationState } from "@react-navigation/native";
import type { EnvironmentPullRequestListEntry } from "./pullRequestList";

/** Whether a row is the one a selected key, spelled as its route spells it, names. */
export function isSelectedPullRequest(
  selectedKey: string | null | undefined,
  row: EnvironmentPullRequestListEntry,
) {
  const key = `${row.environmentId}:${row.host}:${row.repository}:${row.number}`;
  // Azure rows carry a bare repository name; two that differ only in case are two repositories.
  return row.provider === "azure-devops"
    ? selectedKey === key
    : selectedKey?.toLowerCase() === key.toLowerCase();
}

export function selectedPullRequestKey(state: Pick<NavigationState, "routes" | "index">) {
  for (let index = state.index; index >= 0; index--) {
    const route = state.routes[index];
    if (!route) continue;
    if (route.name === "Home" || route.name.startsWith("Thread")) return null;
    if (!route.name.startsWith("PullRequest")) continue;
    const params = route.params;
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
      return `${params.environmentId}:${params.host}:${params.repository}:${params.number}`;
    }
    if (route.name === "PullRequest") return null;
  }
  return null;
}
