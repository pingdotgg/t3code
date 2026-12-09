import type {
  SidebarThreadListOrder,
  SidebarThreadStatusFilter,
} from "@t3tools/contracts/settings";

import type { NeedsYouFilter } from "./needsYou.logic";

export type SidebarView = {
  id: string;
  name: string;
  kind: "threads" | "ado";
  /** The rail filter; read only when `statuses` is absent (views saved before status sets). */
  filter: NeedsYouFilter;
  /** Read only when `projectIds` is absent (views saved before project sets). */
  projectId?: string;
  /** Identity id of an entry in ISSUE_SAVED_VIEWS; only meaningful for kind "ado". */
  adoViewId?: string;
  statuses?: ReadonlyArray<SidebarThreadStatusFilter>;
  projectIds?: ReadonlyArray<string>;
  order?: SidebarThreadListOrder;
};

export type SidebarViewsState = {
  views: ReadonlyArray<SidebarView>;
  pinnedIds: ReadonlyArray<string>;
};

/** Appends a view. A view whose id already exists is rejected: the same state is returned. */
export function addView(state: SidebarViewsState, view: SidebarView): SidebarViewsState {
  if (state.views.some((existing) => existing.id === view.id)) return state;
  return { ...state, views: [...state.views, view] };
}

/** Removes a view and its pin. */
export function removeView(state: SidebarViewsState, id: string): SidebarViewsState {
  return {
    views: state.views.filter((view) => view.id !== id),
    pinnedIds: state.pinnedIds.filter((pinnedId) => pinnedId !== id),
  };
}

/** Pins or unpins an existing view. Ids with no matching view are ignored. */
export function togglePin(state: SidebarViewsState, id: string): SidebarViewsState {
  if (state.pinnedIds.includes(id)) {
    return { ...state, pinnedIds: state.pinnedIds.filter((pinnedId) => pinnedId !== id) };
  }
  if (!state.views.some((view) => view.id === id)) return state;
  return { ...state, pinnedIds: [...state.pinnedIds, id] };
}

/** Pinned views in pin order, skipping pins whose view no longer exists. */
export function pinnedViews(state: SidebarViewsState): SidebarView[] {
  const byId = new Map(state.views.map((view) => [view.id, view]));
  return state.pinnedIds.flatMap((id) => {
    const view = byId.get(id);
    return view ? [view] : [];
  });
}

/** ADO views whose referenced saved view is no longer in `knownAdoViewIds`. */
export function staleAdoViews(
  state: SidebarViewsState,
  knownAdoViewIds: ReadonlyArray<string>,
): SidebarView[] {
  const known = new Set(knownAdoViewIds);
  return state.views.filter(
    (view) => view.kind === "ado" && (view.adoViewId === undefined || !known.has(view.adoViewId)),
  );
}

/** A view saved before project sets names one project; read it as a one-project set. */
function migrateViewProject(view: SidebarView): SidebarView {
  if (view.projectIds !== undefined || view.projectId === undefined) return view;
  return { ...view, projectIds: [view.projectId] };
}

/** Views and pins from decoded settings, which may repeat ids: the first view and pin win. */
export function uniqueSidebarViewsState(
  views: ReadonlyArray<SidebarView>,
  pinnedIds: ReadonlyArray<string>,
): SidebarViewsState {
  const seen = new Set<string>();
  const uniqueViews = views
    .filter((view) => !seen.has(view.id) && seen.add(view.id))
    .map(migrateViewProject);
  const state = { views: uniqueViews, pinnedIds: [...new Set(pinnedIds)] };
  return { views: uniqueViews, pinnedIds: pinnedViews(state).map((view) => view.id) };
}
