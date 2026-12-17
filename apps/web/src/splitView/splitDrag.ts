import type { ScopedThreadRef } from "@t3tools/contracts";
import { type PointerEventHandler, useSyncExternalStore } from "react";

import { useStableCallback } from "../hooks/useStableCallback";

import type { DraftId } from "../composerDraftStore";
import type { ScreenPoint } from "../threadPopoutStore";
import type { ThreadRouteTarget } from "../threadRoutes";
import {
  canInsert,
  type DropSide,
  findPane,
  findPaneByTarget,
  isSplit,
  targetKey,
} from "./splitLayout";
import { useSplitViewStore } from "./splitViewStore";

const EDGE_FRACTION = 0.25;
const DRAG_THRESHOLD_PX = 5;
const PANE_SELECTOR = "[data-split-pane]";
const COMPOSER_DROP_SELECTOR = "[data-thread-context-drop]";

export type SplitDragItem = { kind: "thread"; threadRef: ScopedThreadRef } | { kind: "new" };

export interface SplitDropPreview {
  readonly rect: { left: number; top: number; width: number; height: number };
  readonly side: DropSide;
  readonly paneId: string;
}

export interface SplitDropDeps {
  onNew: () => Promise<{ draftId: DraftId } | null>;
  navigate: (target: ThreadRouteTarget) => void;
  /** A "+ New" dropped outside the window: opens the new session in a window of its own there. */
  onNewWindow?: (at: ScreenPoint) => void;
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
  previewStore.set(
    zone && {
      paneId: zone.paneId,
      side: zone.side,
      rect: {
        left: zone.rect.left,
        top: zone.rect.top,
        width: zone.rect.width,
        height: zone.rect.height,
      },
    },
  );
  return zone !== null;
}

/** Null while the pointer is inside the window; otherwise where it is on the screen. */
export function screenPointOutsideWindow(point: { x: number; y: number }): ScreenPoint | null {
  const inside =
    point.x >= 0 && point.x < window.innerWidth && point.y >= 0 && point.y < window.innerHeight;
  return inside ? null : { screenX: window.screenX + point.x, screenY: window.screenY + point.y };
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
      if (outside) deps.onNewWindow?.(outside);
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
