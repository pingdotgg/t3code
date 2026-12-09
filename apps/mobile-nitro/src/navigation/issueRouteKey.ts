import type { DetailRoutes } from "../routes.ts";

type IssueRouteIdentity = Omit<DetailRoutes["Issue"], "title">;

/** The project determines which account serves the issue. An omitted host uses its binding. */
export function issueRouteKey(params: object | undefined): string | undefined {
  const { environmentId, projectId, tracker, host, scope, issueKey } = (params ?? {}) as Partial<
    Record<keyof IssueRouteIdentity, unknown>
  >;
  if (
    typeof environmentId !== "string" ||
    typeof projectId !== "string" ||
    typeof tracker !== "string" ||
    (host !== undefined && typeof host !== "string") ||
    typeof scope !== "string" ||
    typeof issueKey !== "string"
  ) {
    return undefined;
  }
  return JSON.stringify([
    environmentId,
    projectId,
    tracker,
    host?.trim().toLowerCase() ?? null,
    scope.trim().toLowerCase(),
    issueKey.trim().toLowerCase(),
  ]);
}
