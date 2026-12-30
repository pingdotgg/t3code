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
