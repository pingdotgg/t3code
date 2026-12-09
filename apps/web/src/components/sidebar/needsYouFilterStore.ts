import { create } from "zustand";

import { persistClientSettingsUpdate } from "../../hooks/useSettings";

import type { NeedsYouFilter } from "./needsYou.logic";
import {
  EMPTY_LENS,
  needsYouLens,
  type ThreadListLens,
  type ThreadListOrder,
} from "./threadListLens";

/**
 * The lens the rail, a view or the filter applied to the thread list. Not persisted: a restart
 * shows every thread again. `order` counts only while `viewId` names a view; otherwise the
 * list takes the saved sort (`sidebarThreadListOrder`).
 */
export interface NeedsYouFilterState extends ThreadListLens {
  /** The saved view that set the lens, while it is unchanged; null for a bare lens. */
  readonly viewId: string | null;
}

export const NO_LIST_FILTER: NeedsYouFilterState = { ...EMPTY_LENS, viewId: null };

export const useNeedsYouFilterStore = create<NeedsYouFilterState>(() => NO_LIST_FILTER);

/** Applies a rail filter in every project, keeping the list's order. */
export function applyNeedsYouFilter(filter: NeedsYouFilter, viewId: string | null = null): void {
  const { order } = useNeedsYouFilterStore.getState();
  useNeedsYouFilterStore.setState({ ...needsYouLens(filter, order), viewId });
}

/** Applies a whole lens, from a view (with its id) or the filter menu (a bare lens). */
export function applyListLens(lens: ThreadListLens, viewId: string | null = null): void {
  useNeedsYouFilterStore.setState({
    statuses: lens.statuses,
    projectIds: lens.projectIds,
    order: lens.order,
    viewId,
  });
}

/** Changes part of the lens. The result is a bare lens: it no longer is the view it came from. */
export function updateListLens(change: Partial<ThreadListLens>): void {
  const current = useNeedsYouFilterStore.getState();
  applyListLens({ ...current, ...change });
}

/** Shows every thread in the default order again. */
export function clearNeedsYouFilter(): void {
  useNeedsYouFilterStore.setState(NO_LIST_FILTER);
}

/**
 * Saves the list's sort. An applied view gives way to a bare lens with the same filter, so the
 * new sort shows instead of the view's own.
 */
export function setListOrder(order: ThreadListOrder): Promise<unknown> {
  if (useNeedsYouFilterStore.getState().viewId !== null) updateListLens({ order });
  return persistClientSettingsUpdate((current) =>
    current.sidebarThreadListOrder === order
      ? current
      : { ...current, sidebarThreadListOrder: order },
  ).catch((error: unknown) => {
    console.error("[sidebar] saving the thread list sort failed", error);
  });
}
