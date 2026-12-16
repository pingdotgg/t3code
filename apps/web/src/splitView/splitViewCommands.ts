import type { AnyRouter } from "@tanstack/react-router";

import {
  isInsideKeybindingCapture,
  registerCommands,
  registerMenuAction,
} from "../shortcuts/dispatcher";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import { findPane, isSplit, neighborPane } from "./splitLayout";
import { useSplitViewStore } from "./splitViewStore";

function focusNeighbor(router: AnyRouter, direction: "left" | "right") {
  const { layout } = useSplitViewStore.getState();
  if (!isSplit(layout) || !layout.activePaneId) return;
  const target = neighborPane(layout, layout.activePaneId, direction)?.target;
  if (!target) return;
  void (target.kind === "server"
    ? router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target.threadRef),
      })
    : router.navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(target.draftId),
      }));
}

function swap() {
  const store = useSplitViewStore.getState();
  if (isSplit(store.layout)) store.swapActive();
}

function toggleZoom() {
  useSplitViewStore.getState().toggleZoom();
}

/** Keyboard control for split panes; every command is a no-op unless the layout is split. */
export function registerSplitViewCommands(router: AnyRouter): () => void {
  const handlers = {
    "splitView.focusPaneLeft": () => focusNeighbor(router, "left"),
    "splitView.focusPaneRight": () => focusNeighbor(router, "right"),
    "splitView.swapPanes": swap,
    "splitView.toggleZoomPane": toggleZoom,
  } as const;
  const run = (handler: () => void) => (event: KeyboardEvent) => {
    if (!isSplit(useSplitViewStore.getState().layout)) return false;
    event.preventDefault();
    event.stopPropagation();
    handler();
    return undefined;
  };
  const disposers = [
    registerCommands(
      {
        "splitView.focusPaneLeft": run(handlers["splitView.focusPaneLeft"]),
        "splitView.focusPaneRight": run(handlers["splitView.focusPaneRight"]),
        "splitView.swapPanes": run(handlers["splitView.swapPanes"]),
        "splitView.toggleZoomPane": run(handlers["splitView.toggleZoomPane"]),
      },
      { capture: true, when: (event) => !isInsideKeybindingCapture(event.target) },
    ),
    // Escape unzooms once no scope (a dialog, a selection) claimed it.
    registerCommands(
      {},
      {
        observe: (event, consumed) => {
          if (consumed || event.repeat || event.isComposing || event.key !== "Escape") return;
          const { zoomedPaneId, layout } = useSplitViewStore.getState();
          if (zoomedPaneId && findPane(layout, zoomedPaneId)) {
            event.preventDefault();
            toggleZoom();
          }
        },
      },
    ),
    ...Object.entries(handlers).map(([command, handler]) => registerMenuAction(command, handler)),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
