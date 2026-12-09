import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";

import type { SidebarThreadSummary } from "../../types";
import { issueListPreferences, type IssueListPreferences } from "../issue/issueListPreferences";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import type { NeedsYouFilterState } from "./needsYouFilterStore";
import { pinnedViews, uniqueSidebarViewsState, type SidebarView } from "./sidebarViews";
import { EMPTY_LENS, isLensFiltering, sameLensFilter } from "./threadListLens";

type OptionalNavigationEntry = (typeof OPTIONAL_NAVIGATION_ENTRIES)[number];

export type RailNavItem = "work-items" | "pull-requests" | "usage" | "settings";

/**
 * The rail's page buttons, top to bottom. Trackers the environments lack, and entries hidden in
 * Settings → Sidebar navigation, are left out; Settings always stays.
 */
export function railNavItems(capabilities: {
  readonly issuesSupported: boolean;
  readonly pullRequestsSupported: boolean;
  readonly hiddenEntries?: ReadonlyArray<OptionalNavigationEntry>;
}): RailNavItem[] {
  const hidden = new Set(capabilities.hiddenEntries ?? []);
  return [
    ...(capabilities.issuesSupported && !hidden.has("issues") ? (["work-items"] as const) : []),
    ...(capabilities.pullRequestsSupported && !hidden.has("pullRequests")
      ? (["pull-requests"] as const)
      : []),
    ...(hidden.has("usage") ? [] : (["usage"] as const)),
    "settings",
  ];
}

export type RailFocusItem = "my-sprint" | "daily";

/**
 * The work-tracking pages the rail always offers, as icons. They read the sprint project's
 * work items, so they follow the Work items entry: gone when no project has Azure DevOps, when
 * the environments lack issues, or when Work items is hidden in Settings → Sidebar navigation.
 */
export function railFocusItems(input: {
  readonly hasSprintProject: boolean;
  readonly issuesSupported: boolean;
  readonly hiddenEntries?: ReadonlyArray<OptionalNavigationEntry>;
}): RailFocusItem[] {
  const hidden = new Set(input.hiddenEntries ?? []);
  return input.hasSprintProject && input.issuesSupported && !hidden.has("issues")
    ? ["my-sprint", "daily"]
    : [];
}

/**
 * A pinned view's glyph on the rail: the first letters of its first two words, so pins read
 * apart from each other and from the page icons. Letters only; "?" when the name has none.
 */
export function railMonogram(name: string): string {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  const letters = words.slice(0, 2).map((word) => Array.from(word)[0]!);
  return letters.length === 0 ? "?" : letters.join("").toLocaleUpperCase();
}

/** A rail badge's text: nothing for zero, and at most "99+". */
export function railBadge(count: number): string | null {
  if (count <= 0) return null;
  return count > 99 ? "99+" : String(count);
}

/**
 * What pressing a filter or view button leads to: pressing the active one clears it. Clearing a
 * bare filter keeps the list's order; clearing a view drops the order it brought.
 */
export function nextNeedsYouFilter(
  active: NeedsYouFilterState,
  pressed: NeedsYouFilterState,
): NeedsYouFilterState {
  const isActive =
    active.viewId === pressed.viewId &&
    (pressed.viewId !== null || (isLensFiltering(active) && sameLensFilter(active, pressed)));
  if (!isActive) return pressed;
  return {
    ...EMPTY_LENS,
    order: pressed.viewId === null ? active.order : EMPTY_LENS.order,
    viewId: null,
  };
}

/**
 * Threads the needs-you counter considers, with the sidebar's local visit watermark, so the
 * counter agrees with the rows. Subagents stay in: the count de-duplicates them against their
 * parents. Archived, settled and snoozed threads, side chats and workflow steps are not on the
 * list the filter reveals, so they are not counted.
 */
export function needsYouThreads(
  threads: ReadonlyArray<SidebarThreadSummary>,
  localLastVisitedAtByKey: Readonly<Record<string, string>>,
  now: string,
): SidebarThreadSummary[] {
  return threads.flatMap((thread) => {
    if (thread.archivedAt !== null) return [];
    if (thread.lineage.sideChat === true || thread.lineage.workflowStep === true) return [];
    if (thread.settledOverride === "settled" || effectiveSnoozed(thread, { now })) return [];
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtByKey[key],
    );
    return [lastVisitedAt === undefined ? thread : { ...thread, lastVisitedAt }];
  });
}

/** Pinned views from decoded settings, which may repeat ids: the first view and pin win. */
export function uniquePinnedViews(
  views: ReadonlyArray<SidebarView>,
  pinnedIds: ReadonlyArray<string>,
): SidebarView[] {
  return pinnedViews(uniqueSidebarViewsState(views, pinnedIds));
}

/** The Work items search for a saved Azure DevOps view, or null when the view is gone. */
export function adoViewSearch(
  savedViews: ReadonlyArray<{
    readonly id: string;
    readonly preferences: Parameters<typeof issueListPreferences>[0];
  }>,
  adoViewId: string | undefined,
): IssueListPreferences | null {
  const saved = savedViews.find((view) => view.id === adoViewId);
  if (saved === undefined) return null;
  const preferences = issueListPreferences(saved.preferences);
  return { ...preferences, host: preferences.host ?? "dev.azure.com" };
}
