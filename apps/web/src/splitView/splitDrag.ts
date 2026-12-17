import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type PointerEventHandler, useSyncExternalStore } from "react";

import { useStableCallback } from "../hooks/useStableCallback";

import type { DraftId } from "../composerDraftStore";
import {
  type ScreenPoint,
  threadPopoutsSupported,
  useThreadPopoutStore,
} from "../threadPopoutStore";
import type { ThreadRouteTarget } from "../threadRoutes";
import {
  canInsert,
  type DropSide,
  findPane,
  findPaneByTarget,
  insertPane,
  isSplit,
  removePane,
  type SplitLayout,
  targetKey,
} from "./splitLayout";
import { useSplitViewStore } from "./splitViewStore";

const EDGE_FRACTION = 0.25;
const DRAG_THRESHOLD_PX = 5;
const PANE_SELECTOR = "[data-split-pane]";
const COMPOSER_DROP_SELECTOR = "[data-thread-context-drop]";
const POPOUT_PANE_SELECTOR = "[data-popout-pane]";

export type SplitDragItem = { kind: "thread"; threadRef: ScopedThreadRef } | { kind: "new" };

export interface SplitDropPreview {
  readonly rect: { left: number; top: number; width: number; height: number };
  readonly side: DropSide;
  readonly paneId: string;
  /** Set when the zone is in that pop-out window rather than the main window. */
  readonly windowName?: string;
}

/** A side of a pane in a pop-out window, where a drag from the main window can drop. */
export interface PopoutDropZone {
  readonly name: string;
  readonly paneId: string;
  readonly side: DropSide;
  readonly rect: { left: number; top: number; width: number; height: number };
}

export interface SplitDropDeps {
  onNew: () => Promise<{ draftId: DraftId } | null>;
  navigate: (target: ThreadRouteTarget) => void;
  /**
   * A "+ New" dropped outside the window: opens the new session beside a pane of the pop-out
   * window under the pointer, or in a window of its own there.
   */
  onNewWindow?: (at: ScreenPoint, zone: PopoutDropZone | null) => void;
}

export function resolveDropSide(
  rect: { left: number; top: number; width: number; height: number },
  point: { x: number; y: number },
): DropSide {
  const x = (point.x - rect.left) / rect.width;
  if (x < EDGE_FRACTION) return "left";
  if (x > 1 - EDGE_FRACTION) return "right";
  return point.y - rect.top < rect.height / 2 ? "top" : "bottom";
}

function createExternalStore<T>(initial: T, same: (a: T, b: T) => boolean) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    set(next: T) {
      if (same(value, next)) return;
      value = next;
      for (const listener of listeners) listener();
    },
    use: () =>
      useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => value,
        () => initial,
      ),
  };
}

const previewStore = createExternalStore<SplitDropPreview | null>(
  null,
  (a, b) =>
    a === b ||
    (a !== null &&
      b !== null &&
      a.paneId === b.paneId &&
      a.side === b.side &&
      a.windowName === b.windowName &&
      a.rect.left === b.rect.left &&
      a.rect.top === b.rect.top &&
      a.rect.width === b.rect.width &&
      a.rect.height === b.rect.height),
);
const newChipStore = createExternalStore<{ x: number; y: number } | null>(
  null,
  (a, b) => a === b || (a !== null && b !== null && a.x === b.x && a.y === b.y),
);

export const useSplitDropPreview = previewStore.use;
export const useSplitNewDragChip = newChipStore.use;

let rootTarget: ThreadRouteTarget | null = null;

export function setSplitRootTarget(target: ThreadRouteTarget | null) {
  rootTarget = target;
}

function resolveZone(point: { x: number; y: number }, item: SplitDragItem) {
  const element = document.elementFromPoint(point.x, point.y);
  if (!element || element.closest(COMPOSER_DROP_SELECTOR)) return null;
  const paneElement = element.closest<HTMLElement>(PANE_SELECTOR);
  const paneId = paneElement?.getAttribute("data-split-pane");
  if (!paneElement || !paneId) return null;
  const rect = paneElement.getBoundingClientRect();
  const side = resolveDropSide(rect, point);
  const { layout } = useSplitViewStore.getState();
  if (paneId === "root") {
    if (!rootTarget || isSplit(layout)) return null;
    if (
      item.kind === "thread" &&
      targetKey(rootTarget) === targetKey({ kind: "server", threadRef: item.threadRef })
    ) {
      return null;
    }
    return { paneId, rect, side, at: { single: rootTarget, side } } as const;
  }
  if (!canInsert(layout, paneId, side)) return null;
  return { paneId, rect, side, at: { paneId, side } } as const;
}

export function moveSplitDrag(point: { x: number; y: number }, item: SplitDragItem): boolean {
  const zone = resolveZone(point, item);
  if (!zone) return previewPopoutDrop(point, item);
  previewStore.set({
    paneId: zone.paneId,
    side: zone.side,
    rect: {
      left: zone.rect.left,
      top: zone.rect.top,
      width: zone.rect.width,
      height: zone.rect.height,
    },
  });
  return true;
}

/**
 * The pop-out window pane under a point on the screen, and the side of it the point is on. A
 * thread that already has a window raises that window instead.
 */
export function popoutDropZoneAt(at: ScreenPoint, item: SplitDragItem): PopoutDropZone | null {
  const { popouts, layouts } = useThreadPopoutStore.getState();
  if (item.kind === "thread") {
    const key = scopedThreadKey(item.threadRef);
    if (popouts.some((popout) => popout.key === key)) return null;
  }
  const zoom = appZoom();
  for (const name of new Set(popouts.map((popout) => popout.name))) {
    const view = popouts.find((popout) => popout.name === name)?.window;
    const layout = layouts[name];
    if (!view || view.closed || !layout) continue;
    const frame = windowFrame(view, zoom);
    const x = (at.screenX - view.screenX - frame.left) / zoom;
    const y = (at.screenY - view.screenY - frame.top) / zoom;
    if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) continue;
    const zone = popoutPaneZone(view, { x, y });
    if (!zone) return null;
    return canInsert(layout, zone.paneId, zone.side) ? { name, ...zone } : null;
  }
  return null;
}

function popoutPaneZone(
  view: Window,
  point: { x: number; y: number },
): Omit<PopoutDropZone, "name"> | null {
  const pane = view.document
    .elementFromPoint(point.x, point.y)
    ?.closest<HTMLElement>(POPOUT_PANE_SELECTOR);
  const paneId = pane?.getAttribute("data-popout-pane");
  if (!pane || !paneId) return null;
  const { left, top, width, height } = pane.getBoundingClientRect();
  const rect = { left, top, width, height };
  return { paneId, side: resolveDropSide(rect, point), rect };
}

/**
 * For a pane dragged by its grip inside its pop-out window: the window's layout with the pane
 * moved beside the pane under the pointer, which the preview shows. Null over the pane itself.
 */
export function movePopoutPaneDrag(
  view: Window,
  point: { x: number; y: number },
  paneId: string,
): { readonly name: string; readonly layout: SplitLayout } | null {
  const { popouts, layouts } = useThreadPopoutStore.getState();
  const name = popouts.find((popout) => popout.window === view)?.name;
  const layout = name === undefined ? undefined : layouts[name];
  const moving = layout ? findPane(layout, paneId) : null;
  const zone = popoutPaneZone(view, point);
  const moved =
    name !== undefined && layout && moving && zone && zone.paneId !== paneId
      ? insertPane(removePane(layout, paneId), zone, moving.pane.target, paneId)
      : null;
  previewStore.set(name !== undefined && zone && moved ? { windowName: name, ...zone } : null);
  return name !== undefined && moved ? { name, layout: moved } : null;
}

/** Shows where a drag that left the main window would land in a pop-out window, if anywhere. */
export function previewPopoutDrop(point: { x: number; y: number }, item: SplitDragItem): boolean {
  const outside = threadPopoutsSupported ? screenPointOutsideWindow(point) : null;
  const zone = outside ? popoutDropZoneAt(outside, item) : null;
  previewStore.set(
    zone && { windowName: zone.name, paneId: zone.paneId, side: zone.side, rect: zone.rect },
  );
  return zone !== null;
}

// App zoom scales CSS pixels, but not the window's screen position or outer size. Pop-outs follow
// the main window's zoom.
const appZoom = () => window.desktopBridge?.getWindowZoomFactor() ?? 1;

/** Where the page starts inside the window's outer bounds, which on Windows include resize borders. */
function windowFrame(view: Window, zoom: number): { left: number; top: number } {
  const left = (view.outerWidth - view.innerWidth * zoom) / 2;
  return { left, top: view.outerHeight - view.innerHeight * zoom - left };
}

/** Null while the pointer is inside the window; otherwise where it is on the screen. */
export function screenPointOutsideWindow(point: { x: number; y: number }): ScreenPoint | null {
  const inside =
    point.x >= 0 && point.x < window.innerWidth && point.y >= 0 && point.y < window.innerHeight;
  if (inside) return null;
  const zoom = appZoom();
  const frame = windowFrame(window, zoom);
  return {
    screenX: window.screenX + frame.left + point.x * zoom,
    screenY: window.screenY + frame.top + point.y * zoom,
  };
}

export function endSplitDrag() {
  previewStore.set(null);
  newChipStore.set(null);
}

export function dropSplitDrag(
  point: { x: number; y: number },
  item: SplitDragItem,
  { onNew, navigate }: SplitDropDeps,
): boolean {
  const zone = resolveZone(point, item);
  if (!zone) return false;
  const store = useSplitViewStore.getState();

  if (item.kind === "thread") {
    const target: ThreadRouteTarget = { kind: "server", threadRef: item.threadRef };
    if (store.openAt(zone.at, target) === null) return false;
    navigate(target);
    return true;
  }

  const emptyPaneId = store.openAt(zone.at, null);
  if (emptyPaneId === null) return false;
  void onNew().then(
    (created) => {
      const { layout, close, activate, setPaneTarget } = useSplitViewStore.getState();
      if (!created) return close(emptyPaneId);
      const target: ThreadRouteTarget = { kind: "draft", draftId: created.draftId };
      const existing = findPaneByTarget(layout, target);
      if (existing && existing.id !== emptyPaneId) {
        activate(existing.id);
        close(emptyPaneId);
        navigate(target);
        return;
      }
      if (!findPane(layout, emptyPaneId)) return;
      setPaneTarget(emptyPaneId, target);
      navigate(target);
    },
    () => useSplitViewStore.getState().close(emptyPaneId),
  );
  return true;
}

export function useSplitNewDrag(deps: SplitDropDeps): {
  onPointerDown: PointerEventHandler<HTMLElement>;
} {
  const onPointerDown = useStableCallback<[React.PointerEvent<HTMLElement>], void>((event) => {
    if (event.button !== 0) return;
    const element = event.currentTarget;
    const { pointerId, clientX: startX, clientY: startY } = event;
    const item: SplitDragItem = { kind: "new" };
    let dragging = false;
    element.setPointerCapture(pointerId);

    const finish = () => {
      element.removeEventListener("pointermove", onMove);
      element.removeEventListener("pointerup", onUp);
      element.removeEventListener("pointercancel", onCancel);
      element.releasePointerCapture(pointerId);
      endSplitDrag();
    };
    const onMove = (move: PointerEvent) => {
      const point = { x: move.clientX, y: move.clientY };
      if (!dragging && Math.hypot(point.x - startX, point.y - startY) < DRAG_THRESHOLD_PX) return;
      dragging = true;
      newChipStore.set(point);
      moveSplitDrag(point, item);
    };
    const onUp = (up: PointerEvent) => {
      const wasDragging = dragging;
      finish();
      if (!wasDragging) return;
      const outside = deps.onNewWindow
        ? screenPointOutsideWindow({ x: up.clientX, y: up.clientY })
        : null;
      if (outside) deps.onNewWindow?.(outside, popoutDropZoneAt(outside, item));
      else dropSplitDrag({ x: up.clientX, y: up.clientY }, item, deps);
      // A drag must not fire the button's click; drop the guard if no click follows.
      const swallowClick = (click: MouseEvent) => click.stopPropagation();
      element.addEventListener("click", swallowClick, { capture: true, once: true });
      setTimeout(() => element.removeEventListener("click", swallowClick, { capture: true }), 0);
    };
    const onCancel = () => finish();
    element.addEventListener("pointermove", onMove);
    element.addEventListener("pointerup", onUp);
    element.addEventListener("pointercancel", onCancel);
  });
  return { onPointerDown };
}
