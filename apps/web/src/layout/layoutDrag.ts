/**
 * Keep pointer state outside React so movement re-renders only the drop zones.
 * Measure targets from current DOM geometry on each move.
 */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ContextMenuItem, RunId, ScopedThreadRef } from "@t3tools/contracts";
import { useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import { msg } from "gt-react";

import {
  dropThreadContext,
  endThreadContextDrag,
  hoverThreadContextDrop,
  threadContextDropTargets,
} from "../components/chat/threadContextDrag";
import {
  countLayoutTabs,
  findLayoutPane,
  findLayoutTab,
  findLayoutTabByContent,
  layoutTabContentKey,
  THREAD_TERMINAL_SURFACE_ID,
  selectFocusedChatTab,
  selectFocusedPane,
  type LayoutDirection,
  type LayoutLauncherContent,
  type LayoutState,
  type LayoutTab,
  type LayoutTabContent,
  type LayoutTabDestination,
  type LayoutTabLocation,
} from "./layoutModel";
import { isScrollingWorkspacesEnabled } from "./layoutBehavior";
import { registerCommands } from "../shortcuts/dispatcher";
import { useDiffPanelStore } from "../diffPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { notePaneDrop } from "../motion/paneDrop";
import { m, type MessageResolver } from "../i18n/messages";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "../rightPanelStore";
import { reorderTabGroup } from "../lib/tabSelection";
import { saveLayoutNow, useLayoutStore } from "./layoutStore";
import {
  clearPaneTabSelection,
  isLayoutTabSelected,
  readSelectedLayoutTabIds,
} from "./paneTabSelection";
import type { WorkspaceTabPageKind } from "./pageRoutes";
import { keepLayoutPreviewFileTab, openLayoutSurfaceAt } from "./surfaceSync";
import { sameSnapSlot, snapPicker, type SnapPickerState, type SnapSlot } from "./layoutSnap";

export type LayoutDragSurface =
  | Exclude<RightPanelSurface, { kind: "diff" }>
  | { id: "diff"; kind: "diff"; runId?: RunId; filePath?: string }
  | { id: typeof THREAD_TERMINAL_SURFACE_ID; kind: "thread-terminal" };

export type LayoutDragSource =
  | { kind: "tab"; tabId: string; tabIds?: readonly string[] }
  | { kind: "thread"; threadRef: ScopedThreadRef }
  | { kind: WorkspaceTabPageKind }
  | {
      kind: "surface";
      threadRef: ScopedThreadRef;
      surface: LayoutDragSurface;
      resolve?: () => Promise<LayoutDragSurface | null>;
    }
  | { kind: "new-tab"; content: LayoutLauncherContent };

export type LayoutDragContentSource = Exclude<LayoutDragSource, { kind: "tab" }>;

export type LayoutDropTarget =
  | { kind: "side"; paneId: string; side: LayoutDirection }
  | { kind: "into"; paneId: string; index?: number }
  | { kind: "extend"; edge: "left" | "right" | "bottom" };

export interface LayoutDragRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface LayoutDragPane {
  paneId: string;
  rect: LayoutDragRect;
  tabs?: readonly { id: string; rect: LayoutDragRect }[];
  tabStrip?: LayoutDragRect;
  /** A side panel or terminal pane: splits beside it, but no tabs into it. */
  companion: boolean;
}

export interface LayoutDragState {
  source: LayoutDragSource;
  sourceTabId: string | null;
  sourceTabIds: ReadonlySet<string>;
  point: { x: number; y: number };
  panes: readonly LayoutDragPane[];
  strip: LayoutDragRect;
  target: LayoutDropTarget | null;
  /** Composers that take this drag as a mention. They sit above the zones. */
  composers: readonly LayoutDragRect[];
  /** The composer under the pointer. It takes the drop, so there is no target. */
  composer: LayoutDragRect | null;
  /** Windows 11-style top-edge snap picker when dragging near the top of the strip. */
  snap: SnapPickerState | null;
}

/** The chrome row at the top of a pane: dropping there adds a tab (pen: zones start 48px down). */
export const LAYOUT_DROP_CHROME_HEIGHT = 48;
/** How close to the strip's left, right or bottom edge extends the layout (pen ZyA9S, Yyoy8, JYBD5). */
const EXTEND_BAND = 10;
/** Past the strip, toward the sidebar gutter, the edge still counts. */
const EXTEND_OUTSIDE = 16;
/** Pointer travel before a press on a tab becomes a drag, so clicks keep working. */
const DRAG_THRESHOLD = 6;

let dragState: LayoutDragState | null = null;
const listeners = new Set<() => void>();

function setDragState(next: LayoutDragState | null) {
  if (dragState === next) return;
  dragState = next;
  for (const listener of listeners) listener();
}

export function useLayoutDragState(): LayoutDragState | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => dragState,
    () => null,
  );
}

export function isLayoutDragActive(): boolean {
  return dragState !== null;
}

function toRect(rect: DOMRect): LayoutDragRect {
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

function measure(): { panes: LayoutDragPane[]; strip: LayoutDragRect } | null {
  const strip = document.querySelector<HTMLElement>("[data-layout-strip]");
  if (!strip) return null;
  const panes = [...document.querySelectorAll<HTMLElement>("[data-layout-pane-id]")].flatMap(
    (element) => {
      const paneId = element.dataset.layoutPaneId;
      const rect = element.getBoundingClientRect();
      if (!paneId || rect.width === 0 || rect.height === 0) return [];
      const tabElements = [...element.querySelectorAll<HTMLElement>("[data-layout-pane-tab]")];
      const tabs = tabElements.map((tab) => ({
        id: tab.dataset.layoutPaneTab!,
        rect: toRect(tab.getBoundingClientRect()),
      }));
      const stripEl =
        tabElements[0]?.closest<HTMLElement>("[data-layout-tab-strip]") ??
        element.querySelector<HTMLElement>("[data-layout-tab-strip]");
      const stripBox = stripEl ? toRect(stripEl.getBoundingClientRect()) : null;
      const tabStrip = stripBox
        ? {
            ...stripBox,
            left: Math.max(rect.left, stripBox.left),
            right: Math.min(rect.right, stripBox.right),
          }
        : undefined;
      return [
        {
          paneId,
          rect: toRect(rect),
          tabs,
          ...(tabStrip ? { tabStrip } : {}),
          companion: element.dataset.layoutCompanion != null,
        },
      ];
    },
  );
  return { panes, strip: toRect(strip.getBoundingClientRect()) };
}

function contains(rect: LayoutDragRect, point: { x: number; y: number }): boolean {
  return (
    point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom
  );
}

/**
 * The pane side or strip edge under the pointer. Also drives the Settings >
 * Layout editor's mini canvas, which passes its own rects and no chrome row.
 */
export function resolveLayoutDropTarget(
  point: { x: number; y: number },
  panes: readonly LayoutDragPane[],
  strip: LayoutDragRect,
  chromeHeight = LAYOUT_DROP_CHROME_HEIGHT,
): LayoutDropTarget | null {
  const withinY = point.y >= strip.top && point.y <= strip.bottom + EXTEND_OUTSIDE;
  const withinX = point.x >= strip.left - EXTEND_OUTSIDE && point.x <= strip.right + EXTEND_OUTSIDE;
  if (withinY && point.x >= strip.left - EXTEND_OUTSIDE && point.x < strip.left + EXTEND_BAND) {
    return { kind: "extend", edge: "left" };
  }
  if (withinY && point.x <= strip.right + EXTEND_OUTSIDE && point.x > strip.right - EXTEND_BAND) {
    return { kind: "extend", edge: "right" };
  }
  if (withinX && point.y <= strip.bottom + EXTEND_OUTSIDE && point.y > strip.bottom - EXTEND_BAND) {
    return { kind: "extend", edge: "bottom" };
  }
  const pane = panes.find((candidate) => contains(candidate.rect, point));
  if (!pane) return null;
  const bodyTop = pane.rect.top + chromeHeight;
  if (point.y < bodyTop) {
    return pane.companion ? null : { kind: "into", paneId: pane.paneId };
  }
  // The nearest side of the pane body, measured in fractions so wide and
  // tall panes split both ways.
  const width = Math.max(1, pane.rect.right - pane.rect.left);
  const height = Math.max(1, pane.rect.bottom - bodyTop);
  const dx = (point.x - pane.rect.left) / width;
  const dy = (point.y - bodyTop) / height;
  const distances: Array<[LayoutDirection, number]> = [
    ["left", dx],
    ["right", 1 - dx],
    ["up", dy],
    ["down", 1 - dy],
  ];
  const side = distances.reduce((best, entry) => (entry[1] < best[1] ? entry : best))[0];
  return { kind: "side", paneId: pane.paneId, side };
}

/** Where a drop target puts the tab, in model terms. */
function layoutDropDestination(
  layout: LayoutState,
  target: LayoutDropTarget,
  workspaceId = layout.focusedWorkspaceId,
): LayoutTabDestination | null {
  if (target.kind !== "extend" && !findLayoutPane(layout, target.paneId)) return null;
  if (target.kind === "side") {
    return { kind: "split", paneId: target.paneId, side: target.side, exact: true };
  }
  if (target.kind === "into")
    return {
      kind: "pane",
      paneId: target.paneId,
      ...(target.index === undefined ? {} : { index: target.index }),
    };
  const workspace = layout.workspaces.find((candidate) => candidate.id === workspaceId);
  if (!workspace) return null;
  if (target.edge === "left") return { kind: "column", workspaceId: workspace.id, index: 0 };
  if (target.edge === "right") {
    return { kind: "column", workspaceId: workspace.id, index: workspace.columns.length };
  }
  // The bottom edge starts a workspace below: the empty one that always
  // waits at the bottom. Without scrolling workspaces there is nowhere below.
  if (!isScrollingWorkspacesEnabled()) return null;
  const trailing = layout.workspaces.at(-1);
  if (!trailing || trailing.id === workspace.id) return null;
  return { kind: "column", workspaceId: trailing.id, index: 0 };
}

/**
 * Drops that would leave the layout as it is: a tab dropped on its own pane
 * when it is that pane's only tab, into the pane it already sits in, or out
 * to an edge when it is already alone there.
 */
function dragSourceTabIds(source: LayoutDragSource): readonly string[] {
  if (source.kind !== "tab") return [];
  return source.tabIds && source.tabIds.length > 0 ? source.tabIds : [source.tabId];
}

export function isLayoutDropUseful(
  layout: LayoutState,
  source: LayoutDragSource,
  target: LayoutDropTarget,
  workspaceId = layout.focusedWorkspaceId,
): boolean {
  if (layoutDropDestination(layout, target, workspaceId) === null) return false;
  if (source.kind === "thread") return true;
  const location = layoutDragSourceTab(layout, source);
  if (!location) return source.kind !== "tab";
  const movingIds = new Set(
    source.kind === "tab"
      ? dragSourceTabIds(source).filter((id) => location.pane.tabs.some((tab) => tab.id === id))
      : [location.tab.id],
  );
  const movingCount = Math.max(1, movingIds.size);
  const alone = location.pane.tabs.length <= movingCount;
  if (target.kind === "into") {
    if (target.paneId !== location.pane.id) return true;
    if (target.index === undefined) return false;
    const reordered = reorderTabGroup(location.pane.tabs, (tab) => tab.id, movingIds, target.index);
    return reordered.some((tab, index) => tab.id !== location.pane.tabs[index]?.id);
  }
  if (target.kind === "side") return !(alone && target.paneId === location.pane.id);
  if (target.edge === "bottom") {
    const tabCount = location.workspace.columns.reduce(
      (sum, column) => sum + column.panes.reduce((inner, pane) => inner + pane.tabs.length, 0),
      0,
    );
    return tabCount > movingCount;
  }
  const workspace = layout.workspaces.find((candidate) => candidate.id === workspaceId);
  if (!workspace || location.workspace.id !== workspace.id) return true;
  const paneCount = workspace.columns.reduce((sum, column) => sum + column.panes.length, 0);
  if (!alone || paneCount > 1) {
    const columns = workspace.columns;
    const edgeColumn = target.edge === "left" ? columns[0] : columns.at(-1);
    // Already the lone pane of the edge column.
    return !(
      alone &&
      edgeColumn?.panes.length === 1 &&
      edgeColumn.panes[0]!.id === location.pane.id
    );
  }
  return false;
}

/** The label on the pill under the pointer (pen MI18S "Side by side", nYpzc "Below"). */
export function layoutDropLabel(
  target: LayoutDropTarget,
  reorder: boolean,
  resolve: MessageResolver = m,
): string {
  if (target.kind === "into") {
    return reorder ? resolve(msg("Move here")) : resolve(msg("Add as tab"));
  }
  if (target.kind === "extend") {
    return target.edge === "bottom"
      ? resolve(msg("New workspace"))
      : resolve(msg({ context: "where a dragged pane lands" })`New column`);
  }
  switch (target.side) {
    case "left":
    case "right":
      return resolve(msg({ context: "where a dragged pane lands" })`Side by side`);
    case "up":
      return resolve(msg({ context: "where a dragged pane lands" })`Above`);
    case "down":
      return resolve(msg({ context: "where a dragged pane lands" })`Below`);
  }
}

export function layoutDragContent(source: LayoutDragContentSource): LayoutTabContent {
  if (source.kind === "thread") {
    return { kind: "chat", target: { kind: "server", threadRef: source.threadRef } };
  }
  if (source.kind === "new-tab") return source.content;
  if (source.kind === "surface") {
    return {
      kind: "surface",
      threadRef: layoutDragSurfaceOwner(source),
      surfaceId: source.surface.id,
    };
  }
  return { kind: source.kind };
}

function layoutDragSurfaceOwner(source: Extract<LayoutDragSource, { kind: "surface" }>) {
  return source.surface.kind === "thread-terminal"
    ? source.threadRef
    : rightPanelHostRef(source.threadRef);
}

function layoutDragSourceTab(
  layout: LayoutState,
  source: Exclude<LayoutDragSource, { kind: "thread" }>,
): LayoutTabLocation | null {
  return source.kind === "tab"
    ? findLayoutTab(layout, (tab) => tab.id === source.tabId)
    : findLayoutTabByContent(layout, layoutDragContent(source));
}

/** The thread a tab shows, which a composer can take as a mention. */
function layoutTabThreadRef(layout: LayoutState, tabId: string): ScopedThreadRef | null {
  const content = findLayoutTab(layout, (tab) => tab.id === tabId)?.tab.content;
  return content?.kind === "chat" && content.target.kind === "server"
    ? content.target.threadRef
    : null;
}

/** A thread goes into any composer except its own dragged tab's. */
function composerTakesDrag(source: LayoutDragSource, composer: HTMLElement): boolean {
  if (source.kind === "thread") return true;
  if (source.kind !== "tab") return false;
  const hostTabId = composer.closest<HTMLElement>("[data-layout-tab-id]")?.dataset.layoutTabId;
  return hostTabId === undefined || !dragSourceTabIds(source).includes(hostTabId);
}

/**
 * Follow the pointer. Pass `composer` when the drag carries a thread: the
 * composer under the pointer (or null) takes it as context, so the layout
 * targets nothing there.
 */
export function moveLayoutDrag(
  source: LayoutDragSource,
  point: { x: number; y: number },
  options: { composer?: HTMLElement | null } = {},
): void {
  const measured = measure();
  if (!measured) {
    setDragState(null);
    return;
  }
  const layout = useLayoutStore.getState().layout;
  const sourceTabId =
    source.kind === "thread" ? null : (layoutDragSourceTab(layout, source)?.tab.id ?? null);
  const sourceTabIds = new Set(
    source.kind === "tab" ? dragSourceTabIds(source) : sourceTabId !== null ? [sourceTabId] : [],
  );
  const composers =
    options.composer === undefined
      ? []
      : threadContextDropTargets()
          .filter((composer) => composerTakesDrag(source, composer))
          .map((composer) => toRect(composer.getBoundingClientRect()));
  const composer = options.composer ? toRect(options.composer.getBoundingClientRect()) : null;
  const snap = composer ? null : snapPicker(measured.strip, point, dragState?.snap != null);
  let raw =
    composer || snap ? null : resolveLayoutDropTarget(point, measured.panes, measured.strip);
  if (raw?.kind === "into") {
    const paneId = raw.paneId;
    const tabs = measured.panes
      .find((pane) => pane.paneId === paneId)
      ?.tabs?.filter((tab) => !sourceTabIds.has(tab.id));
    if (tabs) {
      const before = tabs.findIndex((tab) => point.x < (tab.rect.left + tab.rect.right) / 2);
      raw = { ...raw, index: before === -1 ? tabs.length : before };
    }
  }
  const target =
    raw && isLayoutDropUseful(layout, source, raw) && isKnownPane(layout, raw) ? raw : null;
  const previous = dragState;
  if (
    previous &&
    sameSource(previous.source, source) &&
    previous.point.x === point.x &&
    previous.point.y === point.y &&
    sameTarget(previous.target, target) &&
    (previous.snap !== null) === (snap !== null) &&
    sameSnapSlot(previous.snap?.slot ?? null, snap?.slot ?? null)
  ) {
    return;
  }
  setDragState({
    source,
    sourceTabId,
    sourceTabIds,
    point,
    panes: measured.panes,
    strip: measured.strip,
    target,
    composers,
    composer,
    snap,
  });
}

function sameSource(a: LayoutDragSource, b: LayoutDragSource): boolean {
  if (a.kind === "tab" || b.kind === "tab") {
    if (a.kind !== "tab" || b.kind !== "tab" || a.tabId !== b.tabId) return false;
    const aIds = dragSourceTabIds(a);
    const bIds = dragSourceTabIds(b);
    return aIds.length === bIds.length && aIds.every((id, index) => id === bIds[index]);
  }
  return layoutTabContentKey(layoutDragContent(a)) === layoutTabContentKey(layoutDragContent(b));
}

function isKnownPane(layout: LayoutState, target: LayoutDropTarget): boolean {
  return target.kind === "extend" || findLayoutPane(layout, target.paneId) !== null;
}

function sameTarget(a: LayoutDropTarget | null, b: LayoutDropTarget | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "extend" && b.kind === "extend") return a.edge === b.edge;
  if (a.kind === "into" && b.kind === "into") return a.paneId === b.paneId && a.index === b.index;
  return a.kind === "side" && b.kind === "side" && a.paneId === b.paneId && a.side === b.side;
}

/** Commit the current target, if any. Returns true when the layout took the drop. */
export function dropLayoutDrag(): boolean {
  const current = dragState;
  setDragState(null);
  if (current?.snap?.slot) {
    return commitLayoutSnapWithMotion(current.source, current.snap.slot);
  }
  if (!current?.target) return false;
  return commitLayoutDropWithMotion(current.source, current.target);
}

function commitLayoutSnapWithMotion(source: LayoutDragSource, slot: SnapSlot): boolean {
  const before = useLayoutStore.getState().layout;
  notePaneDrop(true);
  const committed = commitLayoutSnap(source, slot);
  if (!committed || useLayoutStore.getState().layout === before) notePaneDrop(false);
  return committed;
}

/** Commit a snap preset slot drop for a tab, multi-tab selection, thread, page, or surface. */
export function commitLayoutSnap(source: LayoutDragSource, slot: SnapSlot): boolean {
  const store = useLayoutStore.getState();
  if (source.kind === "surface" && source.resolve) {
    const { resolve, ...resolving } = source;
    void resolve().then((surface) => {
      if (surface) commitLayoutSnapWithMotion({ ...resolving, surface }, slot);
    });
    return true;
  }
  if (source.kind === "tab") {
    const tabIds = dragSourceTabIds(source);
    const movedTabs = tabIds
      .map((id) => findLayoutTab(store.layout, (tab) => tab.id === id)?.tab)
      .filter((tab): tab is LayoutTab => tab !== undefined);
    if (movedTabs.length === 0) return false;
    store.snapTab(tabIds, slot);
    for (const tab of movedTabs) keepLayoutPreviewFileTab(tab);
  } else if (source.kind === "surface") {
    const owner = layoutDragSurfaceOwner(source);
    const existing = layoutDragSourceTab(store.layout, source);
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, owner);
    const reopensOthers =
      !existing &&
      source.surface.kind !== "thread-terminal" &&
      !panel.isOpen &&
      panel.surfaces.some((surface) => surface.id !== source.surface.id);
    const open = () => openLayoutDragSurface(source.threadRef, source.surface);
    if (existing) {
      store.snapTab(existing.tab.id, slot);
      open();
    } else if (reopensOthers) {
      open();
      const placed = layoutDragSourceTab(useLayoutStore.getState().layout, source);
      if (placed) useLayoutStore.getState().snapTab(placed.tab.id, slot);
    } else {
      const focused = selectFocusedPane(store.layout);
      if (focused) openLayoutSurfaceAt(owner, { kind: "pane", paneId: focused.id }, open);
      else open();
      const placed = layoutDragSourceTab(useLayoutStore.getState().layout, source);
      if (placed) useLayoutStore.getState().snapTab(placed.tab.id, slot);
    }
  } else {
    store.snapTab(layoutDragContent(source), slot);
  }
  saveLayoutNow();
  return true;
}

function commitLayoutDropWithMotion(
  source: LayoutDragSource,
  target: LayoutDropTarget,
  workspaceId?: string,
): boolean {
  const before = useLayoutStore.getState().layout;
  notePaneDrop(true);
  const committed = commitLayoutDrop(source, target, workspaceId);
  if (!committed || useLayoutStore.getState().layout === before) notePaneDrop(false);
  return committed;
}

export function cancelLayoutDrag(): void {
  setDragState(null);
}

/**
 * Apply a drop: move the tab, or place the dragged content. A surface tab
 * without its panel store entry closes on load, so a new one opens there.
 */
export function commitLayoutDrop(
  source: LayoutDragSource,
  target: LayoutDropTarget,
  workspaceId = useLayoutStore.getState().layout.focusedWorkspaceId,
): boolean {
  const store = useLayoutStore.getState();
  const destination = layoutDropDestination(store.layout, target, workspaceId);
  if (!destination || !isLayoutDropUseful(store.layout, source, target, workspaceId)) return false;
  if (source.kind === "surface" && source.resolve) {
    const { resolve, ...resolving } = source;
    void resolve().then((surface) => {
      if (surface) commitLayoutDropWithMotion({ ...resolving, surface }, target, workspaceId);
    });
    return true;
  }
  if (source.kind === "tab") {
    const tabIds = dragSourceTabIds(source);
    const movedTabs = tabIds
      .map((id) => findLayoutTab(store.layout, (tab) => tab.id === id)?.tab)
      .filter((tab): tab is LayoutTab => tab !== undefined);
    if (tabIds.length > 1) store.moveTabs(tabIds, destination);
    else store.moveTab(source.tabId, destination);
    for (const tab of movedTabs) keepLayoutPreviewFileTab(tab);
  } else if (
    source.kind === "new-tab" &&
    destination.kind === "column" &&
    target.kind === "extend" &&
    target.edge === "bottom"
  ) {
    store.focusWorkspace(destination.workspaceId);
  } else if (source.kind === "surface") {
    const owner = layoutDragSurfaceOwner(source);
    const existing = layoutDragSourceTab(store.layout, source);
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, owner);
    const reopensOthers =
      !existing &&
      source.surface.kind !== "thread-terminal" &&
      !panel.isOpen &&
      panel.surfaces.some((surface) => surface.id !== source.surface.id);
    const open = () => openLayoutDragSurface(source.threadRef, source.surface);
    if (existing) store.moveTab(existing.tab.id, destination);
    if (existing || reopensOthers) open();
    else openLayoutSurfaceAt(owner, destination, open);
    if (reopensOthers) {
      const layout = useLayoutStore.getState().layout;
      const placed = layoutDragSourceTab(layout, source);
      const landing = placed ? layoutDropDestination(layout, target, workspaceId) : null;
      if (placed && landing) useLayoutStore.getState().moveTab(placed.tab.id, landing);
    }
  } else {
    store.placeContent(layoutDragContent(source), destination);
  }
  saveLayoutNow();
  return true;
}

function openLayoutDragSurface(threadRef: ScopedThreadRef, surface: LayoutDragSurface): void {
  const panels = useRightPanelStore.getState();
  switch (surface.kind) {
    case "thread-terminal":
      return useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true);
    case "diff":
      if (surface.runId !== undefined) {
        useDiffPanelStore.getState().selectTurn(threadRef, surface.runId, surface.filePath);
      }
      return panels.open(threadRef, "diff");
    case "files":
    case "pull-requests":
      return panels.open(threadRef, surface.kind);
    case "device":
      return surface.target
        ? panels.openDevice(threadRef, surface.target)
        : panels.open(threadRef, "device");
    case "file":
      return surface.attachment
        ? panels.openAttachment(threadRef, surface.attachment)
        : panels.openFile(threadRef, surface.relativePath, surface.revealLine ?? undefined);
    case "preview":
      return panels.openBrowser(threadRef, surface.resourceId);
    case "terminal":
      return panels.openTerminal(threadRef, surface.resourceId);
    case "pull-request":
      return panels.openPullRequest(threadRef, surface);
    case "issue":
      return panels.openIssue(threadRef, surface);
    case "thread":
      return panels.openThread(threadRef, surface.threadId);
    case "linked-thread":
      return panels.openLinkedThread(threadRef, surface);
  }
}

export const OPEN_THREAD_TO_THE_SIDE_MENU_ID = "open-to-the-side" as const;

/** The pane a thread opened "to the side" splits: the chat behind the focused pane. */
function sideAnchorPaneId(layout: LayoutState, threadRef: ScopedThreadRef): string | null {
  const focused = selectFocusedChatTab(layout);
  if (!focused) return null;
  const content = focused.tab.content;
  // The thread is the one being looked at: there is no side to open it to.
  if (
    content.kind === "chat" &&
    content.target.kind === "server" &&
    scopedThreadKey(content.target.threadRef) === scopedThreadKey(threadRef)
  ) {
    return null;
  }
  return focused.pane.id;
}

/** Whether "Open to the side" (the sidebar row menu) has somewhere to go. */
function canOpenThreadToTheSide(threadRef: ScopedThreadRef): boolean {
  return sideAnchorPaneId(useLayoutStore.getState().layout, threadRef) !== null;
}

/**
 * A thread row's menu with "Open to the side" on top when there is a side to
 * open to: the menu way to what dragging the row into the layout does.
 */
export function withOpenThreadToTheSideItem<T extends string>(
  threadRef: ScopedThreadRef,
  items: readonly ContextMenuItem<T>[],
): ContextMenuItem<T | typeof OPEN_THREAD_TO_THE_SIDE_MENU_ID>[] {
  if (!canOpenThreadToTheSide(threadRef)) return [...items];
  return [
    { id: OPEN_THREAD_TO_THE_SIDE_MENU_ID, label: m(msg("Open to the side")), icon: "panel-right" },
    ...items.map((item, index) => (index === 0 ? { ...item, separatorBefore: true } : item)),
  ];
}

/**
 * The menu alternative to dragging a sidebar thread onto the right side of
 * the focused pane: its chat opens (or moves) beside it, side by side.
 */
export function openThreadToTheSide(threadRef: ScopedThreadRef): void {
  const store = useLayoutStore.getState();
  const paneId = sideAnchorPaneId(store.layout, threadRef);
  if (paneId === null) return;
  store.placeContent(
    { kind: "chat", target: { kind: "server", threadRef } },
    { kind: "split", paneId, side: "right" },
  );
  saveLayoutNow();
}

/**
 * Start dragging a notch tab on a press that travels past the threshold.
 * Below it the press stays a click (menus, rename, focus). Once dragging, the
 * click that ends the gesture is swallowed and Escape cancels.
 */
export function beginLayoutTabDrag(event: ReactPointerEvent, tabId: string): void {
  if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
  const layout = useLayoutStore.getState().layout;
  // A lone tab has nowhere to go.
  if (countLayoutTabs(layout) < 2) return;
  const selected = isLayoutTabSelected(tabId) ? readSelectedLayoutTabIds() : [];
  const source: LayoutDragSource =
    selected.length > 1 ? { kind: "tab", tabId, tabIds: selected } : { kind: "tab", tabId };
  const threadRefs = dragSourceTabIds(source).flatMap((id) => {
    const ref = layoutTabThreadRef(layout, id);
    return ref ? [ref] : [];
  });
  beginLayoutDrag(event, source, threadRefs);
}

export function beginLayoutContentDrag(
  event: ReactPointerEvent,
  source: LayoutDragContentSource,
): void {
  beginLayoutDrag(event, source, source.kind === "thread" ? [source.threadRef] : []);
}

function beginLayoutDrag(
  event: ReactPointerEvent,
  source: LayoutDragSource,
  threadRefs: readonly ScopedThreadRef[],
): void {
  if (event.button !== 0 || event.pointerType === "touch") return;
  const start = { x: event.clientX, y: event.clientY };
  const pointerId = event.pointerId;
  const takesDrag = (composer: HTMLElement) => composerTakesDrag(source, composer);
  const clearSelection = () => document.getSelection()?.removeAllRanges();
  let started = false;

  const move = (moveEvent: PointerEvent) => {
    if (moveEvent.pointerId !== pointerId) return;
    if (!started) {
      if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < DRAG_THRESHOLD) {
        return;
      }
      started = true;
      if (source.kind !== "tab" || !source.tabIds) clearPaneTabSelection();
      clearSelection();
      document.addEventListener("selectionchange", clearSelection);
    }
    moveEvent.preventDefault();
    const point = { x: moveEvent.clientX, y: moveEvent.clientY };
    moveLayoutDrag(
      source,
      point,
      threadRefs.length > 0 ? { composer: hoverThreadContextDrop(point, takesDrag) } : {},
    );
  };
  const finish = (drop: { x: number; y: number } | null, awaitRelease = false) => {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", cancel, true);
    unregisterKey();
    window.removeEventListener("blur", cancel);
    document.removeEventListener("selectionchange", clearSelection);
    if (!started) return;
    endThreadContextDrag();
    if (drop && !(threadRefs.length > 0 && dropThreadContext(drop, threadRefs, takesDrag))) {
      dropLayoutDrag();
    } else cancelLayoutDrag();
    // The release that ends a drag must not also click what was pressed.
    const swallow = (clickEvent: MouseEvent) => {
      clickEvent.preventDefault();
      clickEvent.stopPropagation();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    if (!awaitRelease) {
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      return;
    }
    const clear = () => {
      window.removeEventListener("pointerup", onRelease, true);
      window.removeEventListener("pointercancel", onRelease, true);
      window.removeEventListener("blur", clear);
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    };
    const onRelease = (releaseEvent: PointerEvent) => {
      if (releaseEvent.pointerId === pointerId) clear();
    };
    window.addEventListener("pointerup", onRelease, true);
    window.addEventListener("pointercancel", onRelease, true);
    window.addEventListener("blur", clear);
  };
  const up = (upEvent: PointerEvent) => {
    if (upEvent.pointerId === pointerId) finish({ x: upEvent.clientX, y: upEvent.clientY });
  };
  const cancel = () => finish(null);
  const unregisterKey = registerCommands(
    {},
    {
      capture: true,
      onKeyDown: (keyEvent) => {
        if (keyEvent.key !== "Escape" || !started) return false;
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        finish(null, true);
        return true;
      },
    },
  );
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", cancel, true);
  window.addEventListener("blur", cancel);
}
