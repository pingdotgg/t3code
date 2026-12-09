import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type {
  SidebarThreadListOrder,
  SidebarThreadStatusFilter,
} from "@t3tools/contracts/settings";

import type { SidebarThreadSummary } from "../../types";
import { requestParentKeyOf, type NeedsYouFilter } from "./needsYou.logic";
import type { SidebarView } from "./sidebarViews";

export type ThreadStatusFilter = SidebarThreadStatusFilter;
export type ThreadListOrder = SidebarThreadListOrder;

/** Every status filter, in the order the filter menu lists them. */
export const THREAD_STATUS_FILTERS: ReadonlyArray<ThreadStatusFilter> = [
  "working",
  "needs-input",
  "blocked",
  "done",
  "idle",
];

export const THREAD_LIST_ORDERS: ReadonlyArray<ThreadListOrder> = ["manual", "created", "activity"];

/**
 * What the thread list shows and in which order. An empty status or project list means any;
 * order "manual" keeps the sidebar's default order.
 */
export interface ThreadListLens {
  readonly statuses: ReadonlyArray<ThreadStatusFilter>;
  readonly projectIds: ReadonlyArray<string>;
  readonly order: ThreadListOrder;
}

export const EMPTY_LENS: ThreadListLens = { statuses: [], projectIds: [], order: "manual" };

/**
 * The status a row's filter sees. Blocked, needs-input and done are the rail's needs-you
 * buckets (blocked, waiting, done), so a lens of those statuses counts as the rail counts.
 */
export function threadStatusFilterOf(thread: SidebarThreadSummary): ThreadStatusFilter {
  switch (resolveThreadListRowStatus(thread)) {
    case "failed":
    case "limited":
      return "blocked";
    case "input":
    case "approval":
    case "request":
      return "needs-input";
    case "preparing":
    case "working":
    case "waiting":
      return "working";
    case "ready":
      return hasUnseenCompletion(thread) ? "done" : "idle";
    // Its environment is not connected, so nothing about the thread is known to be in flight.
    case "connecting":
    case "reconnecting":
    case "offline":
      return "idle";
  }
}

const NEEDS_YOU_STATUSES: Record<NeedsYouFilter, ReadonlyArray<ThreadStatusFilter>> = {
  all: ["needs-input", "blocked", "done"],
  blocked: ["blocked"],
  waiting: ["needs-input"],
  done: ["done"],
};

const NEEDS_YOU_FILTERS: ReadonlyArray<NeedsYouFilter> = ["all", "blocked", "waiting", "done"];

/** Statuses in menu order, each once, for labels and saved views. */
export function orderedStatuses(
  statuses: ReadonlyArray<ThreadStatusFilter>,
): ReadonlyArray<ThreadStatusFilter> {
  const chosen = new Set(statuses);
  return THREAD_STATUS_FILTERS.filter((status) => chosen.has(status));
}

function sameSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((value) => rightSet.has(value));
}

/** The lens a rail filter applies: its statuses in every project, keeping `order`. */
export function needsYouLens(
  filter: NeedsYouFilter,
  order: ThreadListOrder = "manual",
): ThreadListLens {
  return { statuses: NEEDS_YOU_STATUSES[filter], projectIds: [], order };
}

/** The rail filter a lens is exactly, so its button shows pressed; null for any other lens. */
export function lensMatchesNeedsYou(lens: ThreadListLens): NeedsYouFilter | null {
  if (lens.projectIds.length > 0 || lens.statuses.length === 0) return null;
  return (
    NEEDS_YOU_FILTERS.find((filter) => sameSet(NEEDS_YOU_STATUSES[filter], lens.statuses)) ?? null
  );
}

/** The `filter` a saved view still writes for builds that read no status set. */
export function legacyFilterFor(statuses: ReadonlyArray<ThreadStatusFilter>): NeedsYouFilter {
  const exact = lensMatchesNeedsYou({ ...EMPTY_LENS, statuses });
  return exact ?? "all";
}

/** Whether the lens narrows the list. An order alone reorders it but hides nothing. */
export function isLensFiltering(lens: ThreadListLens): boolean {
  return lens.statuses.length > 0 || lens.projectIds.length > 0;
}

/** Whether two lenses show the same threads, whatever their order. */
export function sameLensFilter(left: ThreadListLens, right: ThreadListLens): boolean {
  return sameSet(left.statuses, right.statuses) && sameSet(left.projectIds, right.projectIds);
}

/**
 * A threads view's lens. A view saved before status and project sets has only `filter` and
 * maybe `projectId`; those are read as the matching sets.
 */
export function viewLens(view: SidebarView): ThreadListLens {
  return {
    statuses: orderedStatuses(view.statuses ?? NEEDS_YOU_STATUSES[view.filter]),
    projectIds: view.projectIds ?? (view.projectId === undefined ? [] : [view.projectId]),
    order: view.order ?? "manual",
  };
}

/**
 * The order the list takes: a view's own order while that view is applied, otherwise the
 * user's saved sort. A view saved without an order, or with "manual" (what every view saved
 * under the old Default order holds), chose no sort, so it follows the saved sort.
 */
export function effectiveListOrder(
  viewOrder: ThreadListOrder | undefined,
  preference: ThreadListOrder,
): ThreadListOrder {
  return viewOrder === undefined || viewOrder === "manual" ? preference : viewOrder;
}

/** Adds the value, or removes it when it is already there. */
export function toggleLensValue<T extends string>(list: ReadonlyArray<T>, value: T): T[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

/**
 * Counts the threads a status set matches, as the rail counts: a needs-input subagent or task
 * under a needs-input parent is the same request, so the chain counts once. An empty set
 * matches every thread, each counted once.
 */
export function countLensMatches(
  threads: ReadonlyArray<SidebarThreadSummary>,
  statuses: ReadonlyArray<ThreadStatusFilter>,
): number {
  const chosen = new Set(statuses);
  if (chosen.size === 0) return threads.length;
  const statusByKey = new Map(
    threads.map((thread) => [`${thread.environmentId}:${thread.id}`, threadStatusFilterOf(thread)]),
  );
  let count = 0;
  for (const thread of threads) {
    const status = statusByKey.get(`${thread.environmentId}:${thread.id}`)!;
    if (!chosen.has(status)) continue;
    const parentKey = requestParentKeyOf(thread);
    if (
      status === "needs-input" &&
      parentKey !== null &&
      statusByKey.get(parentKey) === "needs-input"
    ) {
      continue;
    }
    count += 1;
  }
  return count;
}

/** A project the filter menu offers: one sidebar project group and every project id in it. */
export interface LensProjectOption {
  readonly key: string;
  readonly label: string;
  readonly projectIds: ReadonlyArray<string>;
}

/** Filter menu options from the sidebar's project groups, archived ones left out. */
export function lensProjectOptions(
  groups: ReadonlyArray<{
    readonly projectKey: string;
    readonly displayName: string;
    readonly archived: boolean;
    readonly memberProjectRefs: ReadonlyArray<{ readonly projectId: string }>;
  }>,
): LensProjectOption[] {
  return groups
    .filter((group) => !group.archived)
    .map((group) => ({
      key: group.projectKey,
      label: group.displayName,
      projectIds: [...new Set(group.memberProjectRefs.map((ref) => ref.projectId))],
    }));
}

/**
 * Whether the lens includes the group: any of its project ids is chosen. A view saved before
 * the group gained an id still reads as choosing it, so it can be unticked.
 */
export function isProjectOptionChosen(
  option: LensProjectOption,
  projectIds: ReadonlyArray<string>,
): boolean {
  return option.projectIds.some((id) => projectIds.includes(id));
}

/** Chooses every project id of the group, or drops them all when any is chosen. */
export function toggleProjectOption(
  projectIds: ReadonlyArray<string>,
  option: LensProjectOption,
): string[] {
  if (isProjectOptionChosen(option, projectIds)) {
    return projectIds.filter((id) => !option.projectIds.includes(id));
  }
  return [...new Set([...projectIds, ...option.projectIds])];
}

/** The lens's project ids that no offered group covers: archived, removed or not loaded. */
export function unknownProjectIds(
  projectIds: ReadonlyArray<string>,
  options: ReadonlyArray<LensProjectOption>,
): string[] {
  const covered = new Set(options.flatMap((option) => option.projectIds));
  return [...new Set(projectIds.filter((id) => !covered.has(id)))];
}

/**
 * Names for the lens's projects: each chosen group's name, and how many chosen ids no offered
 * group covers (a view saved for a project since archived, removed or not loaded yet).
 */
export function lensProjectNames(
  projectIds: ReadonlyArray<string>,
  options: ReadonlyArray<LensProjectOption>,
): { names: string[]; unknownCount: number } {
  return {
    names: options
      .filter((option) => isProjectOptionChosen(option, projectIds))
      .map((option) => option.label),
    unknownCount: unknownProjectIds(projectIds, options).length,
  };
}

/**
 * How many filters a lens applies, as its chips show them: the rail's whole needs-you set is one,
 * each other status one, each chosen project one, and projects no longer offered one together.
 */
export function activeFilterCount(
  lens: ThreadListLens,
  options: ReadonlyArray<LensProjectOption>,
): number {
  const statuses = lensMatchesNeedsYou(lens) === "all" ? 1 : new Set(lens.statuses).size;
  const { names, unknownCount } = lensProjectNames(lens.projectIds, options);
  return statuses + names.length + (unknownCount > 0 ? 1 : 0);
}
