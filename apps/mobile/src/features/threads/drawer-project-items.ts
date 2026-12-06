import {
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";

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

export type ProjectThread = Extract<
  ThreadListV2ListItem,
  { readonly type: "v2-thread" | "v2-pending" }
>;

export type DrawerDateBucket =
  | { readonly kind: "today" | "yesterday" | "week" | "month" | "older" }
  | { readonly kind: "calendar"; readonly year: number; readonly month: number };

export type DrawerProjectItem =
  | {
      readonly type: "drawer-section-label";
      readonly key: string;
      readonly section: "pinned" | "projects" | "recent";
    }
  | {
      readonly type: "drawer-project";
      readonly key: string;
      readonly title: string;
      readonly projectKey: string;
      readonly pinned: boolean;
      readonly expanded: boolean;
      readonly count: number;
    }
  | { readonly type: "drawer-project-thread"; readonly key: string; readonly item: ProjectThread }
  | { readonly type: "drawer-project-empty"; readonly key: string; readonly projectKey: string }
  | {
      readonly type: "drawer-project-more";
      readonly key: string;
      readonly projectKey: string;
      readonly hiddenCount: number;
      readonly showingAll: boolean;
    }
  | { readonly type: "drawer-date-label"; readonly key: string; readonly bucket: DrawerDateBucket }
  | { readonly type: "drawer-chrono-thread"; readonly key: string; readonly item: ProjectThread };

export function showDrawerProjectGroups(enabled: boolean, searchQuery: string): boolean {
  return enabled && searchQuery.trim().length === 0;
}

function threadOf(item: ThreadListV2ListItem) {
  return item.type === "v2-thread"
    ? item.item.thread
    : item.type === "v2-pending"
      ? item.pendingTask
      : null;
}

function threadActivityTimestamp(item: Extract<ProjectThread, { readonly type: "v2-thread" }>) {
  return (
    toSortableTimestamp(resolveThreadActivityTimestamp(item.item.thread) ?? undefined) ??
    toSortableTimestamp(item.item.thread.createdAt) ??
    Number.NEGATIVE_INFINITY
  );
}

/** Pending drafts lead, then pinned chats in pin order, then unpinned chats newest first. */
function sortProjectThreads(items: ReadonlyArray<ProjectThread>): ProjectThread[] {
  const pending: ProjectThread[] = [];
  const pinned: ProjectThread[] = [];
  const unpinned: { readonly item: ProjectThread; readonly at: number; readonly index: number }[] =
    [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item.type === "v2-pending") {
      pending.push(item);
      continue;
    }
    if (item.item.pinned) {
      pinned.push(item);
      continue;
    }
    unpinned.push({ item, at: threadActivityTimestamp(item), index });
  }
  unpinned.sort((left, right) => right.at - left.at || left.index - right.index);
  return [...pending, ...pinned, ...unpinned.map((entry) => entry.item)];
}

export const DRAWER_PROJECT_CHAT_LIMIT = 5;

/** The first chats an open project shows, plus any chat that must stay visible (the open one). */
export function limitProjectChats<T>(
  items: ReadonlyArray<T>,
  limit: number,
  keepVisible: (item: T) => boolean,
): { readonly visible: ReadonlyArray<T>; readonly hiddenCount: number } {
  if (items.length <= limit) return { visible: items, hiddenCount: 0 };
  const visible = items.filter((item, index) => index < limit || keepVisible(item));
  return { visible, hiddenCount: items.length - visible.length };
}

/** Project copies are separate list rows so even expanded projects remain virtualized. */
export function drawerProjectItems(
  scopes: ReadonlyArray<HomeProjectScope>,
  listItems: ReadonlyArray<ThreadListV2ListItem>,
  expanded: ReadonlySet<string>,
  showAll: ReadonlySet<string> = new Set(),
  keepVisible: (item: ProjectThread) => boolean = () => false,
  countsByScope?: ReadonlyMap<string, number>,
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
    const thread = threadOf(item);
    if (!thread) continue;
    const scope = scopeByProject.get(scopedProjectKey(thread.environmentId, thread.projectId));
    if (!scope) continue;
    const items = threadsByScope.get(scope) ?? [];
    items.push(item as ProjectThread);
    threadsByScope.set(scope, items);
  }
  const pinned = scopes.filter((scope) => scope.pinned);
  const unpinned = scopes.filter((scope) => !scope.pinned);
  const rows: DrawerProjectItem[] = [];
  const section = (name: "pinned" | "projects", group: ReadonlyArray<HomeProjectScope>) => {
    if (group.length === 0) return;
    rows.push({ type: "drawer-section-label", key: `drawer-section:${name}`, section: name });
    for (const scope of group) {
      const items = sortProjectThreads(threadsByScope.get(scope.key) ?? []);
      const open = expanded.has(scope.key);
      rows.push({
        type: "drawer-project",
        key: "drawer-project:" + scope.key,
        projectKey: scope.key,
        title: scope.title,
        pinned: scope.pinned,
        expanded: open,
        count: open ? items.length : (countsByScope?.get(scope.key) ?? items.length),
      });
      if (open) {
        if (items.length === 0) {
          rows.push({
            type: "drawer-project-empty",
            key: `drawer-project-empty:${scope.key}`,
            projectKey: scope.key,
          });
          continue;
        }
        const all = showAll.has(scope.key);
        const { visible, hiddenCount } = all
          ? { visible: items, hiddenCount: 0 }
          : limitProjectChats(items, DRAWER_PROJECT_CHAT_LIMIT, keepVisible);
        rows.push(
          ...visible.map((item) => ({
            type: "drawer-project-thread" as const,
            key: `drawer-project-thread:${scope.key}:${item.key}`,
            item,
          })),
        );
        if (hiddenCount > 0 || (all && items.length > DRAWER_PROJECT_CHAT_LIMIT)) {
          rows.push({
            type: "drawer-project-more",
            key: `drawer-project-more:${scope.key}`,
            projectKey: scope.key,
            hiddenCount,
            showingAll: all,
          });
        }
      }
    }
  };
  section("pinned", pinned);
  section("projects", unpinned);
  return rows;
}

export function drawerDateBucket(timestamp: number, now: Date): DrawerDateBucket {
  if (!Number.isFinite(timestamp)) return { kind: "older" };
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return { kind: "older" };
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  if (timestamp >= new Date(year, month, day).getTime()) return { kind: "today" };
  if (timestamp >= new Date(year, month, day - 1).getTime()) return { kind: "yesterday" };
  if (timestamp >= new Date(year, month, day - 7).getTime()) return { kind: "week" };
  if (timestamp >= new Date(year, month, day - 30).getTime()) return { kind: "month" };
  return { kind: "calendar", year: date.getFullYear(), month: date.getMonth() };
}

function bucketKey(bucket: DrawerDateBucket) {
  return bucket.kind === "calendar" ? `${bucket.year}-${bucket.month}` : bucket.kind;
}

/** Every conversation newest first under Today, Yesterday and older date headings; drafts lead. */
export function chronologicalDrawerItems(
  listItems: ReadonlyArray<ThreadListV2ListItem>,
  now: Date,
): DrawerProjectItem[] {
  const pending: ProjectThread[] = [];
  const dated: { readonly item: ProjectThread; readonly at: number }[] = [];
  for (const item of listItems) {
    if (item.type === "v2-pending") pending.push(item);
    if (item.type !== "v2-thread") continue;
    const at =
      toSortableTimestamp(resolveThreadActivityTimestamp(item.item.thread) ?? undefined) ??
      toSortableTimestamp(item.item.thread.createdAt) ??
      Number.NEGATIVE_INFINITY;
    dated.push({ item, at });
  }
  dated.sort((left, right) => right.at - left.at);
  const rows: DrawerProjectItem[] = [];
  if (pending.length + dated.length > 0) {
    rows.push({ type: "drawer-section-label", key: "drawer-section:recent", section: "recent" });
  }
  rows.push(
    ...pending.map((item) => ({
      type: "drawer-chrono-thread" as const,
      key: `drawer-chrono:${item.key}`,
      item,
    })),
  );
  let previous: string | null = null;
  for (const { item, at } of dated) {
    const bucket = drawerDateBucket(at, now);
    const key = bucketKey(bucket);
    if (key !== previous) {
      rows.push({ type: "drawer-date-label", key: `drawer-date:${key}`, bucket });
      previous = key;
    }
    rows.push({ type: "drawer-chrono-thread", key: `drawer-chrono:${item.key}`, item });
  }
  return rows;
}
