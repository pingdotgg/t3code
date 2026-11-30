import { ScopedThreadRef } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import type { DraftId } from "./composerDraftStore";
import { resolveStorage } from "./lib/storage";
import { randomUUID } from "./lib/utils";
import {
  clampSplitRatio,
  closeSplitPane,
  focusSplitPane,
  focusedSplitPaneId,
  openSplitPane,
  otherSplitPaneId,
  resolveSplitPanes,
  syncSplitLayoutToRoute,
  threadRouteTargetKey,
  type SplitLayout,
  type SplitOrientation,
  type SplitPane,
} from "./splitView.logic";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "./threadRoutes";

/** Narrower windows show only the focused pane, and the split entry points stand down. */
export const SPLIT_VIEW_MEDIA_QUERY = "(min-width: 1024px)";

export function isSplitViewAvailable(): boolean {
  return typeof window !== "undefined" && window.matchMedia(SPLIT_VIEW_MEDIA_QUERY).matches;
}

interface SplitViewState {
  layout: SplitLayout | null;
  /** The pane key while unsplit, so the pane that stays after a close keeps its thread mounted. */
  soloPaneId: string;
  /** The first pane's share of the split, kept across splits. */
  ratio: number;
  setLayout: (layout: SplitLayout | null, soloPaneId?: string) => void;
  setRatio: (ratio: number) => void;
}

const isScopedThreadRef = Schema.is(ScopedThreadRef);

function isThreadRouteTarget(value: unknown): value is ThreadRouteTarget {
  const target = value as ThreadRouteTarget | null;
  if (!target || typeof target !== "object") return false;
  if (target.kind === "server") return isScopedThreadRef(target.threadRef);
  return target.kind === "draft" && typeof target.draftId === "string";
}

function isPersistedPane(value: unknown): value is SplitPane & { target: ThreadRouteTarget } {
  const pane = value as SplitPane | null;
  return !!pane && typeof pane.id === "string" && isThreadRouteTarget(pane.target);
}

/** A pane still waiting for its new thread is never restored. */
export function decodePersistedSplitLayout(value: unknown): SplitLayout | null {
  const layout = value as SplitLayout | null;
  if (!layout || (layout.orientation !== "row" && layout.orientation !== "column")) return null;
  const panes = layout.panes;
  if (!Array.isArray(panes) || panes.length !== 2 || !panes.every(isPersistedPane)) return null;
  const [first, second] = panes;
  if (first.id === second.id) return null;
  if (threadRouteTargetKey(first.target) === threadRouteTargetKey(second.target)) return null;
  const focusedPaneId =
    layout.focusedPaneId === second.id || layout.focusedPaneId === first.id
      ? layout.focusedPaneId
      : first.id;
  return { orientation: layout.orientation, panes: [first, second], focusedPaneId };
}

export const useSplitViewStore = create<SplitViewState>()(
  persist(
    (set) => ({
      layout: null,
      soloPaneId: "main",
      ratio: 0.5,
      setLayout: (layout, soloPaneId) =>
        set((state) => ({ layout, soloPaneId: soloPaneId ?? state.soloPaneId })),
      setRatio: (ratio) => set({ ratio: clampSplitRatio(ratio) }),
    }),
    {
      name: "t3code:split-view:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        layout: state.layout,
        soloPaneId: state.soloPaneId,
        ratio: state.ratio,
      }),
      merge: (persisted, current) => {
        const value = (persisted ?? {}) as Partial<SplitViewState>;
        return {
          ...current,
          layout: decodePersistedSplitLayout(value.layout),
          soloPaneId: typeof value.soloPaneId === "string" ? value.soloPaneId : current.soloPaneId,
          ratio: clampSplitRatio(typeof value.ratio === "number" ? value.ratio : current.ratio),
        };
      },
    },
  ),
);

function readRouteTarget(router: AnyRouter): ThreadRouteTarget | null {
  return resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
}

function navigateToTarget(router: AnyRouter, target: ThreadRouteTarget): Promise<void> {
  return target.kind === "server"
    ? router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target.threadRef),
      })
    : router.navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(target.draftId as DraftId),
      });
}

/** Records the route in the focused pane, for routes reached without a split action. */
export function syncSplitViewToRoute(route: ThreadRouteTarget): void {
  const { layout, setLayout } = useSplitViewStore.getState();
  if (layout === null) return;
  const synced = syncSplitLayoutToRoute(layout, route);
  if (synced !== layout) setLayout(synced);
}

/** A thread opens beside the route's thread when the window is wide enough and it is another one. */
export function canOpenThreadInSplit(router: AnyRouter, threadRef: ScopedThreadRef): boolean {
  const route = readRouteTarget(router);
  return (
    isSplitViewAvailable() &&
    route !== null &&
    threadRouteTargetKey(route) !== threadRouteTargetKey({ kind: "server", threadRef })
  );
}

/** Opens a thread beside the current one and focuses it. */
export function openThreadInSplit(
  router: AnyRouter,
  target: ThreadRouteTarget,
  orientation: SplitOrientation,
): void {
  const route = readRouteTarget(router);
  if (route === null) return;
  const { layout, soloPaneId, setLayout } = useSplitViewStore.getState();
  const next = openSplitPane({
    layout,
    soloPaneId,
    route,
    target,
    orientation,
    newPaneId: randomUUID(),
  });
  if (next === null) return;
  setLayout(next);
  void navigateToTarget(router, target);
}

/** Opens a new pane for the thread `start` creates; the pane closes again if none opens there. */
export async function openNewThreadInSplit(
  router: AnyRouter,
  orientation: SplitOrientation,
  start: () => Promise<boolean>,
): Promise<void> {
  const route = readRouteTarget(router);
  if (route === null) return;
  const { layout, soloPaneId, setLayout } = useSplitViewStore.getState();
  const next = openSplitPane({
    layout,
    soloPaneId,
    route,
    target: null,
    orientation,
    newPaneId: randomUUID(),
  });
  if (next === null) return;
  setLayout(next);
  const newPaneId = next.focusedPaneId;
  const started = await start().catch(() => false);
  const current = useSplitViewStore.getState();
  const routeAfter = readRouteTarget(router);
  if (current.layout === null || routeAfter === null) return;
  const newPane = resolveSplitPanes(current.layout, current.soloPaneId, routeAfter).find(
    (pane) => pane.id === newPaneId,
  );
  // The project's empty draft can already be the open thread, so nothing lands in the new pane.
  if (!started || (newPane && newPane.target === null)) {
    current.setLayout(null, otherPaneIdOf(current.layout, newPaneId));
  }
}

function otherPaneIdOf(layout: SplitLayout, paneId: string): string {
  return layout.panes.find((pane) => pane.id !== paneId)!.id;
}

export async function closeSplitPaneById(router: AnyRouter, paneId: string): Promise<void> {
  const route = readRouteTarget(router);
  const { layout, setLayout } = useSplitViewStore.getState();
  if (layout === null || route === null) return;
  const closed = closeSplitPane(layout, route, paneId);
  if (closed === null) return;
  // Navigate first: the remaining pane then already shows the route when the split folds away.
  if (closed.navigateTo) await navigateToTarget(router, closed.navigateTo);
  setLayout(null, closed.soloPaneId);
}

export function closeFocusedSplitPane(router: AnyRouter): boolean {
  const route = readRouteTarget(router);
  const { layout } = useSplitViewStore.getState();
  if (layout === null || route === null) return false;
  void closeSplitPaneById(router, focusedSplitPaneId(layout, route));
  return true;
}

export function focusSplitPaneById(router: AnyRouter, paneId: string): boolean {
  const route = readRouteTarget(router);
  const { layout, setLayout } = useSplitViewStore.getState();
  if (layout === null || route === null) return false;
  const focused = focusSplitPane(layout, route, paneId);
  if (focused === null) return false;
  setLayout(focused.layout);
  void navigateToTarget(router, focused.navigateTo);
  return true;
}

export function focusOtherSplitPane(router: AnyRouter): boolean {
  const route = readRouteTarget(router);
  const { layout } = useSplitViewStore.getState();
  if (layout === null || route === null) return false;
  return focusSplitPaneById(router, otherSplitPaneId(layout, route));
}
