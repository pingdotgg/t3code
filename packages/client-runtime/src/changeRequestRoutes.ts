const IDENTITY = {
  PullRequest: ["environmentId", "projectId", "host", "repository", "number"],
  Issue: ["environmentId", "projectId", "tracker", "host", "scope", "issueKey"],
} as const;

type RouteParams = Readonly<Record<string, unknown>> | undefined;

/** Whether two routes' params name the same pull request or issue, so its open page can be reused. */
export function sameChangeRequestRoute(
  name: keyof typeof IDENTITY,
  left: RouteParams,
  right: RouteParams,
): boolean {
  return IDENTITY[name].every((key) => (left?.[key] ?? "") === (right?.[key] ?? ""));
}

interface IssueRouteIdentity {
  readonly environmentId: string;
  readonly projectId: string;
  readonly host?: string;
  readonly scope: string;
  readonly issueKey: string;
}

/** One issue's identity from its route params, for the selected row and keyed picks. */
export function issueParamsKey(params: IssueRouteIdentity): string {
  return [
    params.environmentId,
    params.projectId,
    (params.host ?? "").toLowerCase(),
    params.scope.toLowerCase(),
    params.issueKey,
  ].join("\u0000");
}

/** Whether a list row is the selected issue. A key without a host names the issue on its public host. */
export function isSelectedIssueRow(
  selectedKey: string | null | undefined,
  row: Readonly<Record<"environmentId" | "projectId" | "host" | "scope" | "key", string>>,
): boolean {
  return [row.host, ""].some(
    (host) => selectedKey === issueParamsKey({ ...row, issueKey: row.key, host }),
  );
}

/** The selected issue's key from a route's params, when they name one. */
export function selectedIssueKeyOf(params: object | undefined): string | null {
  const value = params as Partial<Record<keyof IssueRouteIdentity, unknown>> | undefined;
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
