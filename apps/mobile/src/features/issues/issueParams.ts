import type { NavigationState } from "@react-navigation/native";
import { type IssueSelection, issueSelectionOf } from "@t3tools/client-runtime/issue-list";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueListEntry, type IssueRef } from "@t3tools/contracts/issue";

/** Route params that name one issue. Plain strings, so a link can carry them. */
export type IssueParams = {
  readonly environmentId: string;
  readonly projectId: string;
  readonly tracker: string;
  readonly host?: string;
  readonly scope: string;
  readonly issueKey: string;
  /** The list row the issue was opened from, shown until its detail arrives. */
  readonly initialSummary?: IssueListEntry;
  /** The link the issue was opened from, kept with any comment fragment for a failed load. */
  readonly url?: string;
};

export function issueTarget(params: IssueParams) {
  const input: IssueRef = {
    projectId: ProjectId.make(params.projectId),
    tracker: IssueTrackerKind.make(params.tracker),
    ...(params.host ? { host: params.host } : {}),
    scope: params.scope,
    key: params.issueKey,
  };
  return { environmentId: EnvironmentId.make(params.environmentId), input };
}

/** The params without the list row, for the screens an issue opens. */
export function issueIdentity({ initialSummary: _, ...identity }: IssueParams) {
  return identity;
}

/** The identity the Issues tab remembers and the list marks as selected. */
export function issueParamsKey(
  params: Pick<IssueParams, "environmentId" | "projectId" | "host" | "scope" | "issueKey">,
) {
  return [
    params.environmentId,
    params.projectId,
    (params.host ?? "").toLowerCase(),
    params.scope.toLowerCase(),
    params.issueKey,
  ].join("\u0000");
}

/** The selected issue's key from a route's params, when they name one. */
export function selectedIssueKeyOf(params: object | undefined) {
  const value = params as Partial<Record<keyof IssueParams, unknown>> | undefined;
  return typeof value?.environmentId === "string" &&
    typeof value.projectId === "string" &&
    typeof value.scope === "string" &&
    typeof value.issueKey === "string"
    ? issueParamsKey({
        environmentId: value.environmentId,
        projectId: value.projectId,
        scope: value.scope,
        issueKey: value.issueKey,
        ...(typeof value.host === "string" ? { host: value.host } : {}),
      })
    : null;
}

/**
 * The open issue as one string, which props and navigation selectors compare by value.
 * `parseSelectedIssue` reads it back.
 */
export function selectedIssueOf(params: object | undefined) {
  const selection = issueSelectionOf(params);
  return selection === null ? null : JSON.stringify(selection);
}

export function parseSelectedIssue(selected: string | null | undefined) {
  return selected ? (JSON.parse(selected) as IssueSelection) : null;
}

/** The issue the detail pane shows, for marking its row in the Android sidebar. */
export function selectedIssueInState(state: Pick<NavigationState, "routes" | "index">) {
  for (let index = state.index; index >= 0; index--) {
    const route = state.routes[index];
    if (!route) continue;
    if (route.name === "Home" || !route.name.startsWith("Issue")) return null;
    const selected = selectedIssueOf(route.params);
    if (selected !== null || route.name === "Issue") return selected;
  }
  return null;
}
