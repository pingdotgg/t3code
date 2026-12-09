import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";

import type { SidebarThreadSummary } from "../../types";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { countNeedsYou, type NeedsYouFilter } from "./needsYou.logic";
import type { NeedsYouFilterState } from "./needsYouFilterStore";
import { needsYouThreads } from "./persistentRail.logic";
import {
  countLensMatches,
  isLensFiltering,
  legacyFilterFor,
  lensMatchesNeedsYou,
  orderedStatuses,
  sameLensFilter,
  threadStatusFilterOf,
  type ThreadListLens,
  type ThreadListOrder,
  type ThreadStatusFilter,
} from "./threadListLens";
import {
  addView,
  pinnedViews,
  removeView,
  togglePin,
  type SidebarView,
  type SidebarViewsState,
} from "./sidebarViews";

const NO_KEYS: ReadonlySet<string> = new Set();

export interface SidebarThreadFilterResult {
  /** Scoped keys of the rows the list shows, or null to show every thread. */
  readonly shownKeys: ReadonlySet<string> | null;
  /** A status or project narrows the list. An order alone does not. */
  readonly active: boolean;
  /** The rail filter the lens is exactly, or null for any other lens. */
  readonly filter: NeedsYouFilter | null;
  readonly statuses: ReadonlyArray<ThreadStatusFilter>;
  readonly projectIds: ReadonlyArray<string>;
  /** The order the Active list takes; "manual" keeps the user's arrangement. */
  readonly order: ThreadListOrder;
  /** The view that applied the filter, or null for a bare filter or a deleted view. */
  readonly view: SidebarView | null;
  /** Matches the list can show, counted as the rail counts them. */
  readonly count: number;
  /** Matches whose row the project scope hides. */
  readonly outsideScopeCount: number;
  /** Blocked or waiting matches with no row (parent archived or not loaded), as the rail says. */
  readonly unplacedCount: number;
  /** Settled or snoozed rows a rail status matches; the rail leaves them out, so the list notes them. */
  readonly shelvedCount: number;
  /** The list shows no match: it must say so instead of showing nothing. */
  readonly isEmpty: boolean;
  /** The open thread is listed though it does not match, so opening a match never removes it. */
  readonly routeShownUnmatched: boolean;
  /** Scoped keys of parents to open so matching subagents and tasks show. */
  readonly revealKeys: ReadonlySet<string>;
  /** Scoped keys of matches shown under a parent, so their subagent group opens to show them. */
  readonly nestedMatchKeys: ReadonlySet<string>;
}

function threadKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

interface NeedsYouPlacement {
  readonly thread: SidebarThreadSummary;
  /** The listed row the thread shows in: its own, or the nearest listed ancestor's. */
  readonly row: SidebarThreadSummary;
  /** The parents between the thread and its row, for the subagent tree to open. */
  readonly parents: ReadonlyArray<string>;
}

/** Settled or snoozed: the list keeps it on a shelf, or folds it away as a settled subagent. */
function isShelved(thread: SidebarThreadSummary, now: string): boolean {
  return thread.settledOverride === "settled" || effectiveSnoozed(thread, { now });
}

/**
 * Places each thread in its nearest listed row. With no listed ancestor it is unplaced; under a
 * settled or snoozed thread it is shelved, as the list folds it away. The rail and the list
 * both count through this, so they agree.
 */
function placeNeedsYouThreads(input: {
  readonly threads: ReadonlyArray<SidebarThreadSummary>;
  readonly considered: ReadonlyArray<SidebarThreadSummary>;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly now: string;
}): {
  inScope: NeedsYouPlacement[];
  outsideScope: NeedsYouPlacement[];
  unplaced: SidebarThreadSummary[];
  shelved: NeedsYouPlacement[];
} {
  const { delegatedUnderParent } = input;
  const byKey = new Map(input.threads.map((thread) => [threadKey(thread), thread]));
  const listed = (thread: SidebarThreadSummary, scope: ReadonlySet<string> | null) =>
    filterVisibleThreadListThreads([thread], { scopedProjectKeys: scope, delegatedUnderParent })
      .length === 1;
  // The parent an unlisted thread belongs under: a subagent's, or the thread a task was
  // delegated from (the partition's helper already decided the task is not listed).
  const parentKeyOf = (thread: SidebarThreadSummary): string | null => {
    if (thread.archivedAt !== null || thread.deletedAt != null) return null;
    if (thread.lineage.sideChat || thread.lineage.workflowStep) return null;
    const parent =
      thread.lineage.relationshipToParent === "subagent" && thread.lineage.parentThreadId !== null
        ? threadKey({ environmentId: thread.environmentId, id: thread.lineage.parentThreadId })
        : thread.delegatedFrom
          ? scopedThreadKey(thread.delegatedFrom)
          : null;
    return parent === threadKey(thread) ? null : parent;
  };
  const inScope: NeedsYouPlacement[] = [];
  const outsideScope: NeedsYouPlacement[] = [];
  const unplaced: SidebarThreadSummary[] = [];
  const shelved: NeedsYouPlacement[] = [];
  for (const thread of input.considered) {
    const parents: string[] = [];
    let row: SidebarThreadSummary | undefined = thread;
    let underShelved = false;
    while (row !== undefined && !listed(row, null)) {
      const parentKey = parentKeyOf(row);
      if (parentKey === null || parents.includes(parentKey)) row = undefined;
      else {
        parents.push(parentKey);
        row = byKey.get(parentKey);
        if (row !== undefined && isShelved(row, input.now)) underShelved = true;
      }
    }
    if (row === undefined) {
      unplaced.push(thread);
      continue;
    }
    const placement = { thread, row, parents };
    if (underShelved) {
      shelved.push(placement);
      continue;
    }
    if (listed(row, input.scopedProjectKeys)) inScope.push(placement);
    else outsideScope.push(placement);
  }
  return { inScope, outsideScope, unplaced, shelved };
}

/** Blocked and waiting threads with no row; done ones are left out, as nothing waits on them. */
export interface UnplacedNeedsYou {
  readonly blocked: number;
  readonly waiting: number;
}

function countUnplaced(unplaced: ReadonlyArray<SidebarThreadSummary>): UnplacedNeedsYou {
  const { blocked, waiting } = countNeedsYou(unplaced);
  return { blocked, waiting };
}

/** How many of a filter's matches have no row: the note the rail and the filtered list show. */
export function unplacedNeedsYouFor(unplaced: UnplacedNeedsYou, filter: NeedsYouFilter): number {
  switch (filter) {
    case "all":
      return unplaced.blocked + unplaced.waiting;
    case "blocked":
    case "waiting":
      return unplaced[filter];
    case "done":
      return 0;
  }
}

/** The note is about what waits on the user, so only blocked and needs-input matches count. */
function countUnplacedMatches(
  unplaced: ReadonlyArray<SidebarThreadSummary>,
  statuses: ReadonlyArray<ThreadStatusFilter>,
): number {
  const waitingOnUser = statuses.filter(
    (status) => status === "blocked" || status === "needs-input",
  );
  return waitingOnUser.length === 0 ? 0 : countLensMatches(unplaced, waitingOnUser);
}

/**
 * The rail's needs-you counts: every listed row's matches, whatever the sidebar's project scope,
 * counted as the filtered list counts them.
 */
export function countRailNeedsYou(input: {
  readonly threads: ReadonlyArray<SidebarThreadSummary>;
  readonly localLastVisitedAtByKey: Readonly<Record<string, string>>;
  readonly now: string;
  readonly delegatedUnderParent: ReadonlySet<string>;
}): { counts: Record<NeedsYouFilter, number>; unplaced: UnplacedNeedsYou } {
  const { inScope, unplaced } = placeNeedsYouThreads({
    threads: input.threads,
    considered: needsYouThreads(input.threads, input.localLastVisitedAtByKey, input.now),
    scopedProjectKeys: null,
    delegatedUnderParent: input.delegatedUnderParent,
    now: input.now,
  });
  return {
    counts: countNeedsYou(inScope.map((placement) => placement.thread)),
    unplaced: countUnplaced(unplaced),
  };
}

const RAIL_STATUSES: ReadonlySet<ThreadStatusFilter> = new Set(["needs-input", "blocked", "done"]);

/** A thread with the sidebar's local visit mark merged in, as its row reads it. */
function withLocalVisit(
  thread: SidebarThreadSummary,
  localLastVisitedAtByKey: Readonly<Record<string, string>>,
): SidebarThreadSummary {
  const lastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    localLastVisitedAtByKey[threadKey(thread)],
  );
  return lastVisitedAt === undefined ? thread : { ...thread, lastVisitedAt };
}

/**
 * Applies the lens to the thread list. Rail statuses (needs input, blocked, done) consider and
 * count what the rail does: a match shows in its placed row, revealing the parents between, and
 * settled or snoozed matches are left out but counted apart. Working, idle and a project set
 * alone match listed rows only, shelves included, and reveal nothing.
 */
export function filterSidebarThreadList(input: {
  readonly threads: ReadonlyArray<SidebarThreadSummary>;
  readonly active: NeedsYouFilterState;
  readonly views: ReadonlyArray<SidebarView>;
  readonly localLastVisitedAtByKey: Readonly<Record<string, string>>;
  readonly now: string;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly subagentTreeEnabled: boolean;
  /** The open thread's row stays listed, so opening a match never removes it. */
  readonly routeKey: string | null;
}): SidebarThreadFilterResult {
  const { threads, active } = input;
  const statuses = orderedStatuses(active.statuses);
  const lens = { statuses, projectIds: active.projectIds, order: active.order };
  const view = input.views.find((candidate) => candidate.id === active.viewId) ?? null;
  if (!isLensFiltering(lens)) {
    return {
      shownKeys: null,
      active: false,
      filter: null,
      ...lens,
      view,
      count: 0,
      outsideScopeCount: 0,
      unplacedCount: 0,
      shelvedCount: 0,
      isEmpty: false,
      routeShownUnmatched: false,
      revealKeys: NO_KEYS,
      nestedMatchKeys: NO_KEYS,
    };
  }
  const projects = new Set(active.projectIds);
  const inProject = (thread: SidebarThreadSummary) =>
    projects.size === 0 || projects.has(thread.projectId);
  const railStatuses = statuses.filter((status) => RAIL_STATUSES.has(status));
  const rowStatuses = new Set(statuses.filter((status) => !RAIL_STATUSES.has(status)));
  const inScope = (thread: SidebarThreadSummary) =>
    filterVisibleThreadListThreads([thread], {
      scopedProjectKeys: input.scopedProjectKeys,
      delegatedUnderParent: input.delegatedUnderParent,
    }).length === 1;

  const shownKeys = new Set<string>();
  const revealKeys = new Set<string>();
  const nestedMatchKeys = new Set<string>();
  let count = 0;
  let outsideScopeCount = 0;
  let unplacedCount = 0;
  let shelvedCount = 0;

  // Rows: every listed row of the projects, shelves included, matched by its own status.
  const rows = filterVisibleThreadListThreads(threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  })
    .filter(inProject)
    .map((thread) => withLocalVisit(thread, input.localLastVisitedAtByKey));
  const railChosen = new Set(railStatuses);
  for (const row of rows) {
    const status = threadStatusFilterOf(row);
    if (statuses.length > 0 && !rowStatuses.has(status)) {
      // A shelved row the rail statuses would match: the rail leaves it out, so it is noted.
      const shelved =
        row.settledOverride === "settled" || effectiveSnoozed(row, { now: input.now });
      if (shelved && railChosen.has(status) && inScope(row)) shelvedCount += 1;
      continue;
    }
    if (!inScope(row)) {
      outsideScopeCount += 1;
      continue;
    }
    shownKeys.add(threadKey(row));
    count += 1;
  }

  // Rail statuses: what the rail considers, placed in rows as the rail counts them.
  if (railStatuses.length > 0) {
    const considered = needsYouThreads(threads, input.localLastVisitedAtByKey, input.now).filter(
      inProject,
    );
    const matches = (thread: SidebarThreadSummary) => railChosen.has(threadStatusFilterOf(thread));
    const placed = placeNeedsYouThreads({
      threads,
      considered,
      scopedProjectKeys: input.scopedProjectKeys,
      delegatedUnderParent: input.delegatedUnderParent,
      now: input.now,
    });
    for (const { thread, row, parents } of placed.inScope) {
      if (!matches(thread)) continue;
      shownKeys.add(threadKey(row));
      if (input.subagentTreeEnabled && parents.length > 0) {
        for (const key of parents) revealKeys.add(key);
        nestedMatchKeys.add(threadKey(thread));
      }
    }
    count += countLensMatches(
      placed.inScope.map((placement) => placement.thread).filter(matches),
      railStatuses,
    );
    outsideScopeCount += countLensMatches(
      placed.outsideScope.map((placement) => placement.thread).filter(matches),
      railStatuses,
    );
    unplacedCount = countUnplacedMatches(placed.unplaced, railStatuses);
    shelvedCount += placed.shelved.filter(
      (placement) => matches(placement.thread) && inScope(placement.row),
    ).length;
  }

  const routeShownUnmatched = input.routeKey !== null && !shownKeys.has(input.routeKey);
  if (input.routeKey !== null) shownKeys.add(input.routeKey);
  return {
    shownKeys,
    active: true,
    filter: lensMatchesNeedsYou(lens),
    ...lens,
    view,
    count,
    outsideScopeCount,
    unplacedCount,
    shelvedCount,
    isEmpty: count === 0,
    routeShownUnmatched,
    revealKeys,
    nestedMatchKeys,
  };
}

/**
 * The project a view saved now should keep: the sidebar's scope when it is exactly one project
 * group whose members share one project id. `groups` holds each scoped group's member projects.
 */
export function singleScopeProjectId(
  groups: ReadonlyArray<ReadonlyArray<{ readonly projectId: string }>>,
): string | undefined {
  if (groups.length !== 1) return undefined;
  const projectIds = new Set(groups[0]!.map((member) => member.projectId));
  return projectIds.size === 1 ? [...projectIds][0] : undefined;
}

/**
 * Whether a view saved from a bare lens should take that lens over once the save lands. A lens
 * the user changed, cleared or handed to another view while it saved is left alone. A bare
 * lens's order is the saved sort, not part of the lens, so it is not compared.
 */
export function shouldApplySavedView(
  current: NeedsYouFilterState,
  savedFrom: ThreadListLens,
): boolean {
  return current.viewId === null && sameLensFilter(current, savedFrom);
}

/**
 * The lens a view saved now keeps: the active lens, and when it filters statuses but names no
 * project, the project the sidebar is scoped to, if exactly one. An order alone stays an order.
 */
export function savedViewLens(lens: ThreadListLens, scopeProjectId?: string): ThreadListLens {
  return {
    statuses: orderedStatuses(lens.statuses),
    projectIds:
      lens.projectIds.length > 0 || lens.statuses.length === 0 || scopeProjectId === undefined
        ? lens.projectIds
        : [scopeProjectId],
    order: lens.order,
  };
}

/**
 * Saves a lens as a named threads view and pins it. It also writes the closest rail filter and
 * a lone project as `filter` and `projectId`, which builds without status sets still read.
 */
export function createViewFromFilter(
  state: SidebarViewsState,
  input: { readonly id: string; readonly name: string; readonly lens: ThreadListLens },
): SidebarViewsState {
  const { lens } = input;
  const view: SidebarView = {
    id: input.id,
    name: input.name.trim(),
    kind: "threads",
    filter: legacyFilterFor(lens.statuses),
    ...(lens.projectIds.length === 1 ? { projectId: lens.projectIds[0]! } : {}),
    statuses: orderedStatuses(lens.statuses),
    projectIds: lens.projectIds,
    order: lens.order,
  };
  return togglePin(addView(state, view), view.id);
}

/** Unpins a view. A Work items view exists only as a pin, so it goes; the saved view stays. */
export function unpinSidebarView(state: SidebarViewsState, view: SidebarView): SidebarViewsState {
  return view.kind === "ado" ? removeView(state, view.id) : togglePin(state, view.id);
}

interface SavedIssueView {
  readonly id: string;
  readonly name: string;
}

/** Work items saved views, each with the sidebar pin that points at it, if any. */
export function savedIssueViewShortcuts<V extends SavedIssueView>(
  savedViews: ReadonlyArray<V>,
  state: SidebarViewsState,
): Array<{ savedView: V; pin: SidebarView | null }> {
  const pinned = pinnedViews(state);
  return savedViews.map((savedView) => ({
    savedView,
    pin: pinned.find((view) => view.kind === "ado" && view.adoViewId === savedView.id) ?? null,
  }));
}

/** Pins a Work items saved view to the sidebar and rail as `newId`, or removes its pin. */
export function toggleIssueViewPin(
  state: SidebarViewsState,
  savedView: SavedIssueView,
  newId: string,
): SidebarViewsState {
  const [shortcut] = savedIssueViewShortcuts([savedView], state);
  if (shortcut?.pin) return removeView(state, shortcut.pin.id);
  const view: SidebarView = {
    id: newId,
    name: savedView.name,
    kind: "ado",
    filter: "all",
    adoViewId: savedView.id,
  };
  return togglePin(addView(state, view), newId);
}
