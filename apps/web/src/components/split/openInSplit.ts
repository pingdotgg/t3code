import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { getMessages, mSource, msg } from "gt-react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { announceSplitPaneCapReached } from "../../lib/accessibilityAnnouncements";
import { readLocalApi } from "../../localApi";
import {
  countSplitPanes,
  findPaneByTargetKey,
  findPaneLocation,
  MAX_ROWS_PER_COLUMN,
  MAX_TOTAL_PANES,
  MIN_PANE_HEIGHT_PX,
  useSplitViewStore,
  type SplitDropPosition,
  type SplitViewStore,
} from "../../splitViewStore";
import { toastManager } from "../ui/toast";
import { paneTargetKey, type PaneTarget } from "./paneTargets";

const SPLIT_WIDE_QUERY = "(min-width: 1024px)";
const SPLIT_INTERMEDIATE_QUERY = "(min-width: 768px)";

export type SplitViewportMode = "split" | "switcher" | "narrow";

function readSplitViewportMode(view: Window | undefined = globalThis.window): SplitViewportMode {
  if (view === undefined) return "split";
  if (view.matchMedia(SPLIT_WIDE_QUERY).matches) return "split";
  if (view.matchMedia(SPLIT_INTERMEDIATE_QUERY).matches) return "switcher";
  return "narrow";
}

export function canOpenTargetInSplit(): boolean {
  return readSplitViewportMode() !== "narrow";
}

function readSplitHostHeight(): number | null {
  if (typeof document === "undefined") return null;
  const host = document.querySelector<HTMLElement>("[data-workspace-split-host]");
  if (!host) return null;
  const rect = host.getBoundingClientRect();
  return rect.height > 0 ? rect.height : null;
}

/**
 * Opens any PaneTarget beside the focused pane (or adds it to the Pane Switcher Strip at
 * 768-1023px). Deduplicates if already open by focusing the existing pane. `layout` and `view`
 * default to the main window's; a thread pop-out passes its own.
 */
export function openTargetBeside(
  target: PaneTarget,
  options?: {
    readonly anchorPaneId?: string;
    readonly position?: SplitDropPosition;
    readonly title?: string;
    readonly layout?: SplitViewStore;
    readonly view?: Window;
  },
): boolean {
  const mode = readSplitViewportMode(options?.view);
  if (mode === "narrow") return false;
  const store = (options?.layout ?? useSplitViewStore).getState();
  const key = paneTargetKey(target);
  const existing = findPaneByTargetKey(store.columns, key);
  if (existing !== null) {
    store.focusPane(existing.id, { announce: true });
    return true;
  }
  const position = options?.position ?? "right";
  if (position !== "center" && countSplitPanes(store.columns) >= MAX_TOTAL_PANES) {
    announceSplitPaneCapReached();
    void getMessages().then((m) =>
      toastManager.add({ type: "info", title: m(msg("Maximum 4 split panes open")) }),
    );
    return false;
  }
  const { layout: _layout, view: _view, ...openOptions } = options ?? {};
  store.openBeside(target, openOptions);
  if (mode === "switcher") {
    void getMessages().then((m) =>
      toastManager.add({
        type: "info",
        title: m(msg("Added to open panes. Widen window to view side by side.")),
      }),
    );
  }
  return true;
}

/** Handles Alt+Click on sidebar links/buttons; returns true if handled as a split open. */
export function handleSplitAltClick(
  event: ReactMouseEvent<HTMLElement>,
  target: PaneTarget,
  title?: string,
): boolean {
  if (!event.altKey) return false;
  if (!canOpenTargetInSplit()) return false;
  event.preventDefault();
  event.stopPropagation();
  openTargetBeside(target, title ? { title } : undefined);
  return true;
}

/** Handles middle-click (`auxclick` button === 1) on sidebar rows. */
export function handleSplitAuxClick(
  event: ReactMouseEvent<HTMLElement>,
  target: PaneTarget,
  title?: string,
): boolean {
  if (event.button !== 1) return false;
  if (!canOpenTargetInSplit()) return false;
  event.preventDefault();
  event.stopPropagation();
  openTargetBeside(target, title ? { title } : undefined);
  return true;
}

/** Handles Alt+Enter (split right) / Alt+Shift+Enter (split below) on focused sidebar rows. */
export function handleSplitKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  target: PaneTarget,
  title?: string,
): boolean {
  if (event.key !== "Enter" || !event.altKey || event.metaKey || event.ctrlKey) return false;
  if (!canOpenTargetInSplit()) return false;
  event.preventDefault();
  event.stopPropagation();
  openTargetBeside(target, {
    position: event.shiftKey ? "bottom" : "right",
    ...(title ? { title } : {}),
  });
  return true;
}

export type SplitContextAction =
  | "open-in-split"
  | "open-in-split-below"
  | "replace-focused-pane"
  | "focus-split-pane"
  | "close-split-pane";

const SPLIT_CONTEXT_ACTION_SET: ReadonlySet<string> = new Set<SplitContextAction>([
  "open-in-split",
  "open-in-split-below",
  "replace-focused-pane",
  "focus-split-pane",
  "close-split-pane",
]);

export function isSplitContextAction(action: string): action is SplitContextAction {
  return SPLIT_CONTEXT_ACTION_SET.has(action);
}

/**
 * Builds the uniform split context menu group shared across Code, Messaging, Bots, Manage,
 * Drafts, and Footer items.
 */
export function buildSplitContextMenuItems(
  target: PaneTarget,
  options?: { readonly includeIcons?: boolean; readonly resolve?: MessageResolver },
): ReadonlyArray<ContextMenuItem<SplitContextAction>> {
  if (!canOpenTargetInSplit()) return [];
  const resolve = options?.resolve ?? mSource;
  const includeIcons = options?.includeIcons === true;
  const store = useSplitViewStore.getState();
  const existing = findPaneByTargetKey(store.columns, paneTargetKey(target));
  const totalPanes = countSplitPanes(store.columns);
  const focusedLoc = findPaneLocation(store.columns, store.focusedPaneId);
  const hostHeight = readSplitHostHeight();
  const tallEnough = hostHeight === null || hostHeight >= MIN_PANE_HEIGHT_PX * 2;
  const canStackBelow =
    tallEnough &&
    focusedLoc !== null &&
    focusedLoc.column.panes.length < MAX_ROWS_PER_COLUMN &&
    totalPanes < MAX_TOTAL_PANES;

  const items: ContextMenuItem<SplitContextAction>[] = [];
  if (existing !== null) {
    const loc = findPaneLocation(store.columns, existing.id);
    const paneNum = loc ? loc.paneIndex + 1 : 1;
    items.push({
      id: "focus-split-pane",
      label: resolve(msg`Focus pane ${{ paneNum }}`),
      ...(includeIcons ? { icon: "columns-2" } : {}),
    });
    if (totalPanes > 1) {
      items.push({
        id: "close-split-pane",
        label: resolve(msg`Close pane ${{ paneNum }}`),
      });
    }
    return items;
  }

  items.push({
    id: "open-in-split",
    label: resolve(msg("Open in split view")),
    disabled: totalPanes >= MAX_TOTAL_PANES,
    ...(includeIcons ? { icon: "columns-2" } : {}),
  });
  items.push({
    id: "open-in-split-below",
    label: resolve(msg("Open below")),
    disabled: !canStackBelow,
  });
  if (totalPanes >= 2) {
    items.push({
      id: "replace-focused-pane",
      label: resolve(msg("Replace focused pane")),
    });
  }
  return items;
}

/** Executes a split context menu action for `target`. */
export function runSplitContextMenuAction(
  action: SplitContextAction,
  target: PaneTarget,
  title?: string,
): void {
  const store = useSplitViewStore.getState();
  const existing = findPaneByTargetKey(store.columns, paneTargetKey(target));
  switch (action) {
    case "open-in-split":
      openTargetBeside(target, { position: "right", ...(title ? { title } : {}) });
      return;
    case "open-in-split-below":
      openTargetBeside(target, { position: "bottom", ...(title ? { title } : {}) });
      return;
    case "replace-focused-pane":
      openTargetBeside(target, { position: "center", ...(title ? { title } : {}) });
      return;
    case "focus-split-pane":
      if (existing !== null) store.focusPane(existing.id, { announce: true });
      return;
    case "close-split-pane":
      if (existing !== null) store.closePane(existing.id);
      return;
  }
}

/** Shows the uniform split context menu for opening any sidebar item beside/below/replacing. */
export async function showSplitContextMenu(
  event: ReactMouseEvent<HTMLElement>,
  target: PaneTarget,
  title?: string,
): Promise<boolean> {
  const items = buildSplitContextMenuItems(target);
  if (items.length === 0) return false;
  const api = readLocalApi();
  if (!api) return false;
  event.preventDefault();
  event.stopPropagation();

  const chosen = await api.contextMenu.show(items, { x: event.clientX, y: event.clientY });
  if (chosen === null) return false;
  runSplitContextMenuAction(chosen, target, title);
  return true;
}
