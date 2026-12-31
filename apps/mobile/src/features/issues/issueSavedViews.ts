import type { IssueSavedView } from "../../persistence/mobile-preferences";

export type IssueSavedViewScope = Omit<IssueSavedView, "id" | "name">;

export function issueViewMatches(view: IssueSavedViewScope, scope: IssueSavedViewScope) {
  const key = (value: IssueSavedViewScope) => {
    const project =
      value.projectId !== undefined && value.projectEnvironmentId !== undefined
        ? [value.projectEnvironmentId, value.projectId]
        : null;
    return JSON.stringify([
      value.query.trim().toLowerCase(),
      value.state,
      value.involvement,
      value.sort,
      [...value.labels].sort(),
      value.assignee?.login ?? null,
      project,
    ]);
  };
  return key(view) === key(scope);
}
