import { distinctIssueFilterLabels } from "@t3tools/client-runtime/issue-list";

import type { IssueSavedView } from "../../persistence/mobile-preferences";

export type IssueSavedViewScope = Omit<IssueSavedView, "id" | "name">;

export function issueViewMatches(view: IssueSavedViewScope, scope: IssueSavedViewScope) {
  const key = (value: IssueSavedViewScope) => {
    const project =
      value.projectId !== undefined && value.projectEnvironmentId !== undefined
        ? [value.projectEnvironmentId, value.projectId]
        : null;
    return JSON.stringify([
      value.query.trim(),
      value.state,
      value.involvement,
      value.sort,
      distinctIssueFilterLabels(value.labels)
        .map((name) => name.toLowerCase())
        .sort(),
      value.assignee?.login.toLowerCase() ?? null,
      project,
    ]);
  };
  return key(view) === key(scope);
}
