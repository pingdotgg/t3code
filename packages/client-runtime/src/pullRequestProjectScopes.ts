import * as Schema from "effect/Schema";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PULL_REQUEST_LIST_PROJECT_LIMIT } from "@t3tools/contracts/pullRequest";

/** A project the Pull Requests list is narrowed to. Project ids are unique only per server. */
export const PullRequestProjectScope = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type PullRequestProjectScope = typeof PullRequestProjectScope.Type;

/** The projects a list or saved view is narrowed to, bounded by the list API's project limit. */
export const PullRequestProjectScopes = Schema.Array(PullRequestProjectScope).check(
  Schema.isMaxLength(PULL_REQUEST_LIST_PROJECT_LIMIT),
);
export type PullRequestProjectScopes = typeof PullRequestProjectScopes.Type;

interface ScopeLike {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** The same key the project pickers give a project: `[environmentId, projectId]`. */
export const pullRequestProjectScopeKey = (scope: ScopeLike): string =>
  JSON.stringify([scope.environmentId, scope.projectId]);

/**
 * Copies scopes in a fixed field order without duplicates, so stored views compare equal to the
 * list they were saved from. An empty selection is no selection.
 */
export function normalizePullRequestProjectScopes(
  scopes: ReadonlyArray<ScopeLike> | undefined,
): PullRequestProjectScopes | undefined {
  if (!scopes?.length) return undefined;
  const byKey = new Map<string, PullRequestProjectScope>();
  for (const { environmentId, projectId } of scopes) {
    byKey.set(pullRequestProjectScopeKey({ environmentId, projectId }), {
      environmentId,
      projectId,
    });
  }
  return [...byKey.values()].slice(0, PULL_REQUEST_LIST_PROJECT_LIMIT);
}

/** Scopes in key order, for comparing selections that were picked in a different order. */
export function sortedPullRequestProjectScopes(
  scopes: ReadonlyArray<ScopeLike> | undefined,
): PullRequestProjectScopes | undefined {
  const normalized = normalizePullRequestProjectScopes(scopes);
  return normalized === undefined
    ? undefined
    : [...normalized].sort((left, right) =>
        pullRequestProjectScopeKey(left).localeCompare(pullRequestProjectScopeKey(right)),
      );
}

/**
 * The selection a picker shows: explicit scopes, else the legacy single project a view or link
 * still names.
 */
export function selectedPullRequestProjectScopes(input: {
  readonly projectScopes?: ReadonlyArray<ScopeLike> | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly projectEnvironmentId?: EnvironmentId | undefined;
}): PullRequestProjectScopes {
  if (input.projectScopes?.length) return normalizePullRequestProjectScopes(input.projectScopes)!;
  return input.projectId && input.projectEnvironmentId
    ? [{ environmentId: input.projectEnvironmentId, projectId: input.projectId }]
    : [];
}

/**
 * Checks or unchecks one project. Adding past the list API's limit changes nothing; removing the
 * last project returns `undefined`, which is All projects.
 */
export function togglePullRequestProjectScope(
  selected: ReadonlyArray<ScopeLike>,
  scope: ScopeLike,
  checked: boolean,
): PullRequestProjectScopes | undefined {
  const key = pullRequestProjectScopeKey(scope);
  const rest = selected.filter((candidate) => pullRequestProjectScopeKey(candidate) !== key);
  if (!checked) return normalizePullRequestProjectScopes(rest);
  if (rest.length >= PULL_REQUEST_LIST_PROJECT_LIMIT) {
    return normalizePullRequestProjectScopes(selected);
  }
  return normalizePullRequestProjectScopes([...rest, scope]);
}

/** Whether a project is one of the scopes. */
export function pullRequestProjectScopeIncludes(
  scopes: ReadonlyArray<ScopeLike>,
  project: { readonly id: ProjectId; readonly environmentId: EnvironmentId },
): boolean {
  return scopes.some(
    (scope) => scope.environmentId === project.environmentId && scope.projectId === project.id,
  );
}

/**
 * The rows of the selected projects. A list kept for later restores holds every project its
 * server answered for, so a restored list for a project selection must drop the rest.
 */
export function pullRequestEntriesInScopes<
  Entry extends { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
>(entries: ReadonlyArray<Entry>, scopes: ReadonlyArray<ScopeLike>): ReadonlyArray<Entry> {
  return entries.filter((entry) =>
    pullRequestProjectScopeIncludes(scopes, {
      id: entry.projectId,
      environmentId: entry.environmentId,
    }),
  );
}

/**
 * The servers a scoped list reads, in the given order: only those holding a selected project, so
 * a refresh never waits on a server none of the scopes is on.
 */
export function pullRequestScopeEnvironmentIds<Id extends string>(
  environmentIds: ReadonlyArray<Id>,
  scopes: ReadonlyArray<{ readonly environmentId: Id }>,
): ReadonlyArray<Id> {
  const scoped = new Set(scopes.map((scope) => scope.environmentId));
  return environmentIds.filter((environmentId) => scoped.has(environmentId));
}

/** One list request per server, carrying the selected project ids on that server. */
export function pullRequestScopeQueries(
  environmentIds: ReadonlyArray<EnvironmentId>,
  scopes: ReadonlyArray<ScopeLike>,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId>;
}> {
  return environmentIds.flatMap((environmentId) => {
    const projectIds = [
      ...new Set(
        scopes
          .filter((scope) => scope.environmentId === environmentId)
          .map((scope) => scope.projectId),
      ),
    ];
    return projectIds.length ? [{ environmentId, projectIds }] : [];
  });
}

/** Selected scopes with no matching project, so a picker can still list them for removal. */
export function missingPullRequestProjectScopes(
  scopes: ReadonlyArray<ScopeLike>,
  projects: ReadonlyArray<{ readonly id: ProjectId; readonly environmentId: EnvironmentId }>,
): ReadonlyArray<ScopeLike> {
  const known = new Set(
    projects.map((project) =>
      pullRequestProjectScopeKey({ environmentId: project.environmentId, projectId: project.id }),
    ),
  );
  return scopes.filter((scope) => !known.has(pullRequestProjectScopeKey(scope)));
}
