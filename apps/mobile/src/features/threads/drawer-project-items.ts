import type { HomeProjectScope } from "../home/homeThreadList";
import type { ResolvedHomeListOptions } from "../home/home-list-options";
import { scopedProjectKey } from "../../lib/scopedEntities";
import type { ThreadListV2ListItem } from "./threadListV2";

/** The phone drawer always searches all environments and projects without changing saved filters. */
export function drawerListOptions(
  options: ResolvedHomeListOptions,
  isDrawer: boolean,
): ResolvedHomeListOptions {
  return isDrawer ? { ...options, selectedEnvironmentId: null, selectedProjectKey: null } : options;
}

type ProjectThread = Extract<ThreadListV2ListItem, { readonly type: "v2-thread" | "v2-pending" }>;

export type DrawerProjectItem =
  | { readonly type: "drawer-projects-label"; readonly key: "drawer-projects-label" }
  | {
      readonly type: "drawer-project";
      readonly key: string;
      readonly title: string;
      readonly projectKey: string;
      readonly expanded: boolean;
      readonly count: number;
    }
  | { readonly type: "drawer-project-thread"; readonly key: string; readonly item: ProjectThread };

export function showDrawerProjectGroups(enabled: boolean, searchQuery: string): boolean {
  return enabled && searchQuery.trim().length === 0;
}

/** Project copies are separate list rows so even expanded projects remain virtualized. */
export function drawerProjectItems(
  scopes: ReadonlyArray<HomeProjectScope>,
  listItems: ReadonlyArray<ThreadListV2ListItem>,
  expanded: ReadonlySet<string>,
): DrawerProjectItem[] {
  if (scopes.length === 0) return [];
  const scopeByProject = new Map(
    scopes.flatMap((scope) =>
      scope.projectRefs.map(
        (ref) => [scopedProjectKey(ref.environmentId, ref.projectId), scope.key] as const,
      ),
    ),
  );
  const threadsByScope = new Map<string, ProjectThread[]>();
  for (const item of listItems) {
    const thread =
      item.type === "v2-thread"
        ? item.item.thread
        : item.type === "v2-pending"
          ? item.pendingTask
          : null;
    if (!thread) continue;
    const scope = scopeByProject.get(scopedProjectKey(thread.environmentId, thread.projectId));
    if (!scope) continue;
    const items = threadsByScope.get(scope) ?? [];
    items.push(item as ProjectThread);
    threadsByScope.set(scope, items);
  }
  const rows: DrawerProjectItem[] = [
    { type: "drawer-projects-label", key: "drawer-projects-label" },
  ];
  for (const scope of scopes) {
    const items = threadsByScope.get(scope.key) ?? [];
    const open = expanded.has(scope.key);
    rows.push({
      type: "drawer-project",
      key: "drawer-project:" + scope.key,
      projectKey: scope.key,
      title: scope.title,
      expanded: open,
      count: items.length,
    });
    if (open) {
      rows.push(
        ...items.map((item) => ({
          type: "drawer-project-thread" as const,
          key: `drawer-project-thread:${scope.key}:${item.key}`,
          item,
        })),
      );
    }
  }
  return rows;
}
