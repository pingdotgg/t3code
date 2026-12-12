import type { ContextMenuItem } from "@t3tools/contracts";
import { msg } from "gt-react";
import type { MouseEvent as ReactMouseEvent } from "react";

import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import {
  countSplitPanes,
  findPaneByTargetKey,
  findPaneLocation,
  MAX_ROWS_PER_COLUMN,
  MAX_TOTAL_PANES,
  useSplitViewStore,
  type SplitDropPosition,
} from "../../splitViewStore";
import { toastManager } from "../ui/toast";
import { paneTargetKey, type PaneTarget } from "./paneTargets";

const SPLIT_WIDE_QUERY = "(min-width: 1024px)";
const SPLIT_INTERMEDIATE_QUERY = "(min-width: 768px)";

export type SplitViewportMode = "split" | "switcher" | "narrow";

function readSplitViewportMode(): SplitViewportMode {
  if (typeof window === "undefined") return "split";
  if (window.matchMedia(SPLIT_WIDE_QUERY).matches) return "split";
  if (window.matchMedia(SPLIT_INTERMEDIATE_QUERY).matches) return "switcher";
  return "narrow";
}

function canOpenTargetInSplit(): boolean {
  return readSplitViewportMode() !== "narrow";
}

/**
 * Opens any PaneTarget beside the focused pane (or adds it to the Pane Switcher Strip at
 * 768-1023px). Deduplicates if already open by focusing the existing pane.
 */
export function openTargetBeside(
  target: PaneTarget,
  options?: {
    readonly anchorPaneId?: string;
    readonly position?: SplitDropPosition;
  },
): boolean {
  const mode = readSplitViewportMode();
  if (mode === "narrow") return false;
  const store = useSplitViewStore.getState();
  const key = paneTargetKey(target);
  const existing = findPaneByTargetKey(store.columns, key);
  if (existing !== null) {
    store.focusPane(existing.id, { announce: true });
    return true;
  }
  const position = options?.position ?? "right";
  if (position !== "center" && countSplitPanes(store.columns) >= MAX_TOTAL_PANES) {
    toastManager.add({
      type: "info",
      title: m(msg("Maximum 4 split panes open")),
    });
    return false;
  }
  store.openBeside(target, options);
  if (mode === "switcher") {
    toastManager.add({
      type: "info",
      title: m(msg("Added to open panes. Widen window to view side by side.")),
    });
  }
  return true;
}

/** Handles Alt+Click on sidebar links/buttons; returns true if handled as a split open. */
export function handleSplitAltClick(
  event: ReactMouseEvent<HTMLElement>,
  target: PaneTarget,
): boolean {
  if (!event.altKey) return false;
  if (!canOpenTargetInSplit()) return false;
  event.preventDefault();
  event.stopPropagation();
  openTargetBeside(target);
  return true;
}

/** Handles middle-click (`auxclick` button === 1) on sidebar rows. */
export function handleSplitAuxClick(
  event: ReactMouseEvent<HTMLElement>,
  target: PaneTarget,
): boolean {
  if (event.button !== 1) return false;
  if (!canOpenTargetInSplit()) return false;
  event.preventDefault();
  event.stopPropagation();
  openTargetBeside(target);
  return true;
}

export type SplitContextAction =
  | "open-beside"
  | "open-below"
  | "replace-focused"
  | "focus-pane"
  | "close-pane";

/** Shows a minimal context menu for opening a sidebar item beside/below the current view. */
export async function showSplitContextMenu(
  event: ReactMouseEvent<HTMLElement>,
  target: PaneTarget,
): Promise<boolean> {
  if (!canOpenTargetInSplit()) return false;
  const api = readLocalApi();
  if (!api) return false;
  event.preventDefault();
  event.stopPropagation();

  const store = useSplitViewStore.getState();
  const existing = findPaneByTargetKey(store.columns, paneTargetKey(target));
  const totalPanes = countSplitPanes(store.columns);
  const focusedLoc = findPaneLocation(store.columns, store.focusedPaneId);
  const canStackBelow =
    focusedLoc !== null &&
    focusedLoc.column.panes.length < MAX_ROWS_PER_COLUMN &&
    totalPanes < MAX_TOTAL_PANES;

  const items: ContextMenuItem<SplitContextAction>[] = [];
  if (existing !== null) {
    const loc = findPaneLocation(store.columns, existing.id);
    const paneNum = loc ? loc.paneIndex + 1 : 1;
    items.push({
      id: "focus-pane",
      label: m(msg`Focus pane ${{ paneNum }}`),
    });
    if (totalPanes > 1) {
      items.push({
        id: "close-pane",
        label: m(msg`Close pane ${{ paneNum }}`),
      });
    }
  } else {
    items.push({
      id: "open-beside",
      label: m(msg("Open beside")),
      disabled: totalPanes >= MAX_TOTAL_PANES,
    });
    items.push({
      id: "open-below",
      label: m(msg("Open below")),
      disabled: !canStackBelow,
    });
    if (totalPanes >= 2) {
      items.push({
        id: "replace-focused",
        label: m(msg("Replace focused pane")),
      });
    }
  }

  const chosen = await api.contextMenu.show(items, { x: event.clientX, y: event.clientY });
  if (chosen === null) return false;
  if (chosen === "open-beside") {
    openTargetBeside(target, { position: "right" });
  } else if (chosen === "open-below") {
    openTargetBeside(target, { position: "bottom" });
  } else if (chosen === "replace-focused") {
    openTargetBeside(target, { position: "center" });
  } else if (chosen === "focus-pane" && existing !== null) {
    store.focusPane(existing.id, { announce: true });
  } else if (chosen === "close-pane" && existing !== null) {
    store.closePane(existing.id);
  }
  return true;
}
