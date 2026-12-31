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

/** Whether a route's params name an issue. */
export function isIssueParams(params: object | undefined): params is OpenedIssue {
  const value = params as Partial<Record<keyof IssueRouteIdentity, unknown>> | undefined;
  return (
    typeof value?.environmentId === "string" &&
    typeof value.projectId === "string" &&
    typeof value.scope === "string" &&
    typeof value.issueKey === "string"
  );
}

export interface OpenedIssue extends IssueRouteIdentity {
  readonly url?: string;
  readonly initialSummary?: { readonly url: string };
}

/**
 * The list row of the open issue. The server reads a scope shared by several projects through any
 * one of them, so a row of another project still counts when it is the only one left. Two accounts
 * of a tracker can share a scope and key; the URL the issue was opened with tells those apart.
 */
export function selectedIssueRow<
  Row extends Readonly<
    Record<"environmentId" | "projectId" | "host" | "scope" | "key" | "url", string>
  >,
>(opened: OpenedIssue | null | undefined, rows: ReadonlyArray<Row>): Row | null {
  if (!opened) return null;
  const host = opened.host?.toLowerCase();
  const scope = opened.scope.toLowerCase();
  const matches = rows.filter(
    (row) =>
      row.key === opened.issueKey &&
      row.environmentId === opened.environmentId &&
      row.scope.toLowerCase() === scope &&
      (!host || row.host.toLowerCase() === host),
  );
  const sameProject = matches.find((row) => row.projectId === opened.projectId);
  if (sameProject) return sameProject;
  const url = (opened.initialSummary?.url ?? opened.url)?.split("#")[0];
  const others = matches.filter((row) => !url || row.url === url);
  return others.length === 1 ? others[0]! : null;
}
