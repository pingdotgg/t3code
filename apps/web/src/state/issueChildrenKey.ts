import type { EnvironmentId, IssueScopeRef } from "@t3tools/contracts";

const SEPARATOR = "\u0000";

/** Where a parent's children are found in `useIssueChildrenForScopes`' map; hosts and scopes compare case-insensitively. */
export function issueChildrenKey(
  environmentId: EnvironmentId,
  scope: Pick<IssueScopeRef, "projectId" | "host" | "scope">,
  parentKey: string,
): string {
  return [
    environmentId,
    scope.projectId,
    (scope.host ?? "").toLowerCase(),
    scope.scope.toLowerCase(),
    parentKey,
  ].join(SEPARATOR);
}

/**
 * The keys (in `issueChildrenKey` form) of tasks that render under their story and so must not
 * also render at the top level. Only a story that itself renders at the top level nests its
 * tasks: a story that is another row's task renders there, and its own tasks stay in the list.
 */
export function nestedTaskKeys(
  childrenByParent: ReadonlyMap<
    string,
    { readonly tasks: ReadonlyArray<{ readonly key: string }> }
  >,
): ReadonlySet<string> {
  const prefixOf = (parent: string) => parent.slice(0, parent.lastIndexOf(SEPARATOR));
  const taskKeysOf = (parent: string, tasks: ReadonlyArray<{ readonly key: string }>) =>
    tasks.map((task) => `${prefixOf(parent)}${SEPARATOR}${task.key}`);
  const allTasks = new Set<string>();
  for (const [parent, children] of childrenByParent) {
    for (const key of taskKeysOf(parent, children.tasks)) allTasks.add(key);
  }
  const nested = new Set<string>();
  for (const [parent, children] of childrenByParent) {
    if (allTasks.has(parent)) continue;
    for (const key of taskKeysOf(parent, children.tasks)) nested.add(key);
  }
  return nested;
}
