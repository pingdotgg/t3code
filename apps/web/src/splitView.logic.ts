import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { ThreadRouteTarget } from "./threadRoutes";

/** `row` puts the panes side by side, `column` stacks them. */
export type SplitOrientation = "row" | "column";

export interface SplitPane {
  /** Stable React key, so moving focus or closing a pane never remounts the other's thread. */
  readonly id: string;
  /** Null only between opening a pane and navigating to the thread it was opened for. */
  readonly target: ThreadRouteTarget | null;
}

/**
 * Two panes in screen order. The route is the focused pane's thread, so only the other
 * pane's thread lives here; `focusedPaneId` decides which pane a new route lands in.
 */
export interface SplitLayout {
  readonly orientation: SplitOrientation;
  readonly panes: readonly [SplitPane, SplitPane];
  readonly focusedPaneId: string;
}

export interface ShownSplitPane {
  readonly id: string;
  readonly target: ThreadRouteTarget | null;
  readonly focused: boolean;
}

const SPLIT_RATIO_MIN = 0.2;
const SPLIT_RATIO_MAX = 0.8;

export function threadRouteTargetKey(target: ThreadRouteTarget | null): string | null {
  if (!target) return null;
  return target.kind === "server" ? scopedThreadKey(target.threadRef) : `draft:${target.draftId}`;
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio));
}

/** The pane showing the route: the one already holding its thread, else the last focused one. */
function focusedPaneIdFor(layout: SplitLayout, route: ThreadRouteTarget): string {
  const routeKey = threadRouteTargetKey(route);
  const holding = layout.panes.find((pane) => threadRouteTargetKey(pane.target) === routeKey);
  if (holding) return holding.id;
  return layout.panes.some((pane) => pane.id === layout.focusedPaneId)
    ? layout.focusedPaneId
    : layout.panes[0].id;
}

export function resolveSplitPanes(
  layout: SplitLayout | null,
  soloPaneId: string,
  route: ThreadRouteTarget,
): ReadonlyArray<ShownSplitPane> {
  if (layout === null) return [{ id: soloPaneId, target: route, focused: true }];
  const focusedId = focusedPaneIdFor(layout, route);
  return layout.panes.map((pane) =>
    pane.id === focusedId
      ? { id: pane.id, target: route, focused: true }
      : { id: pane.id, target: pane.target, focused: false },
  );
}

/** Records the route in the pane showing it; returns the same layout when nothing changed. */
export function syncSplitLayoutToRoute(layout: SplitLayout, route: ThreadRouteTarget): SplitLayout {
  const focusedId = focusedPaneIdFor(layout, route);
  const routeKey = threadRouteTargetKey(route);
  const focusedPane = layout.panes.find((pane) => pane.id === focusedId)!;
  if (focusedId === layout.focusedPaneId && threadRouteTargetKey(focusedPane.target) === routeKey) {
    return layout;
  }
  return {
    ...layout,
    focusedPaneId: focusedId,
    panes: layout.panes.map((pane) =>
      pane.id === focusedId ? { ...pane, target: route } : pane,
    ) as [SplitPane, SplitPane],
  };
}

/**
 * Opens `target` (null for a thread the caller is about to create) beside the route's pane,
 * replacing the other pane's thread when already split. The new pane takes focus; the caller
 * then navigates to its thread. Null when the target is the route's own thread.
 */
export function openSplitPane(input: {
  readonly layout: SplitLayout | null;
  readonly soloPaneId: string;
  readonly route: ThreadRouteTarget;
  readonly target: ThreadRouteTarget | null;
  readonly orientation: SplitOrientation;
  readonly newPaneId: string;
}): SplitLayout | null {
  const { layout, route, target, orientation } = input;
  if (target !== null && threadRouteTargetKey(target) === threadRouteTargetKey(route)) return null;
  const currentId = layout === null ? input.soloPaneId : focusedPaneIdFor(layout, route);
  const otherId = layout?.panes.find((pane) => pane.id !== currentId)?.id ?? input.newPaneId;
  return {
    orientation,
    panes: [
      { id: currentId, target: route },
      { id: otherId, target },
    ],
    focusedPaneId: otherId,
  };
}

/**
 * Closes a pane. The other pane's id becomes the solo pane, so its thread stays mounted;
 * `navigateTo` is set when the closed pane was the focused one.
 */
export function closeSplitPane(
  layout: SplitLayout,
  route: ThreadRouteTarget,
  paneId: string,
): { readonly soloPaneId: string; readonly navigateTo: ThreadRouteTarget | null } | null {
  const remaining = layout.panes.find((pane) => pane.id !== paneId);
  if (!remaining || !layout.panes.some((pane) => pane.id === paneId)) return null;
  const closingFocused = focusedPaneIdFor(layout, route) === paneId;
  return { soloPaneId: remaining.id, navigateTo: closingFocused ? remaining.target : null };
}

/** The pane to focus and the thread to navigate to, or null when it is already focused. */
export function focusSplitPane(
  layout: SplitLayout,
  route: ThreadRouteTarget,
  paneId: string,
): { readonly layout: SplitLayout; readonly navigateTo: ThreadRouteTarget } | null {
  const synced = syncSplitLayoutToRoute(layout, route);
  const pane = synced.panes.find((candidate) => candidate.id === paneId);
  if (!pane?.target || synced.focusedPaneId === paneId) return null;
  return { layout: { ...synced, focusedPaneId: paneId }, navigateTo: pane.target };
}

export function otherSplitPaneId(layout: SplitLayout, route: ThreadRouteTarget): string {
  const focusedId = focusedPaneIdFor(layout, route);
  return layout.panes.find((pane) => pane.id !== focusedId)!.id;
}

export function focusedSplitPaneId(layout: SplitLayout, route: ThreadRouteTarget): string {
  return focusedPaneIdFor(layout, route);
}
