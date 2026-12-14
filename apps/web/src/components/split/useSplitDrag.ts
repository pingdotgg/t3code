import { useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";

import { announceSplitPaneCapReached } from "../../lib/accessibilityAnnouncements";
import {
  countSplitPanes,
  findPaneByTargetKey,
  findPaneLocation,
  MAX_ROWS_PER_COLUMN,
  MAX_TOTAL_PANES,
  MIN_PANE_HEIGHT_PX,
  useSplitViewStore,
  type SplitColumn,
  type SplitDropPosition,
} from "../../splitViewStore";
import { paneTargetKey, type PaneTarget } from "./paneTargets";

const SPLIT_DRAG_SIDEBAR_THRESHOLD_PX = 12;
export const SPLIT_OUTER_RAIL_WIDTH_PX = 24;
const SPLIT_HORIZONTAL_EDGE_RATIO = 0.22;
const SPLIT_VERTICAL_EDGE_RATIO = 0.2;
const SPLIT_DRAG_ACTIVATION_DISTANCE_PX = 6;
const SPLIT_WIDE_QUERY = "(min-width: 1024px)";

export type SplitDragSource =
  | {
      readonly kind: "target";
      readonly target: PaneTarget;
      readonly title: string;
    }
  | {
      readonly kind: "pane";
      readonly paneId: string;
      readonly target: PaneTarget;
      readonly title: string;
    };

export interface SplitRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export type SplitDropBlockedReason = "cap" | "height" | "max-rows" | "self";

export type SplitDropResolution =
  | {
      readonly kind: "pane";
      readonly paneId: string;
      readonly position: SplitDropPosition;
      readonly rect: SplitRect;
      readonly blockedReason: SplitDropBlockedReason | null;
    }
  | {
      readonly kind: "rail";
      readonly side: "left" | "right";
      readonly rect: SplitRect;
      readonly blockedReason: "cap" | null;
    };

export interface SplitDragSession {
  readonly source: SplitDragSource;
  readonly x: number;
  readonly y: number;
  readonly hovered: SplitDropResolution | null;
}

export function canSplitDropInViewport(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia(SPLIT_WIDE_QUERY).matches;
}

export function readSidebarRightEdge(originElement?: Element | null): number | null {
  if (typeof document === "undefined") return null;
  const sidebar =
    originElement?.closest<HTMLElement>('[data-slot="sidebar-container"], [data-slot="sidebar"]') ??
    document.querySelector<HTMLElement>('[data-slot="sidebar-container"], [data-slot="sidebar"]');
  if (!sidebar) return null;
  const rect = sidebar.getBoundingClientRect();
  return rect.width > 0 ? rect.right : null;
}

export function isPointPastSidebarSplitThreshold(
  x: number,
  sidebarRightEdge: number | null,
  alreadyInSplitMode = false,
): boolean {
  if (sidebarRightEdge === null) return true;
  // Hysteresis: entering split mode requires crossing +12px past the sidebar edge, while staying
  // in split mode lets the pointer reach the entire 24px far-left rail until it re-enters the sidebar.
  return alreadyInSplitMode
    ? x > sidebarRightEdge
    : x > sidebarRightEdge + SPLIT_DRAG_SIDEBAR_THRESHOLD_PX;
}

/** Pure 5-zone compass + 24px outer edge rail resolver for WorkspaceSplitHost. */
function resolveSplitDropTarget(input: {
  readonly point: { readonly x: number; readonly y: number };
  readonly source: SplitDragSource;
  readonly hostRect: SplitRect;
  readonly paneRects: ReadonlyArray<{
    readonly paneId: string;
    readonly rect: SplitRect;
    readonly columnHeight: number;
  }>;
  readonly columns: ReadonlyArray<SplitColumn>;
}): SplitDropResolution | null {
  const { point, source, hostRect, paneRects, columns } = input;
  if (
    point.x < hostRect.left ||
    point.x > hostRect.left + hostRect.width ||
    point.y < hostRect.top ||
    point.y > hostRect.top + hostRect.height
  ) {
    return null;
  }

  const totalPanes = countSplitPanes(columns);
  const existingForTarget =
    source.kind === "target" ? findPaneByTargetKey(columns, paneTargetKey(source.target)) : null;
  const addsNewPane = source.kind === "target" && existingForTarget === null;
  const atCap = addsNewPane && totalPanes >= MAX_TOTAL_PANES;

  // 24px outer full-height column rails when >= 2 panes exist.
  if (totalPanes >= 2 && hostRect.width > SPLIT_OUTER_RAIL_WIDTH_PX * 3) {
    const leftDist = point.x - hostRect.left;
    const rightDist = hostRect.left + hostRect.width - point.x;
    if (leftDist <= SPLIT_OUTER_RAIL_WIDTH_PX) {
      return {
        kind: "rail",
        side: "left",
        rect: {
          left: hostRect.left,
          top: hostRect.top,
          width: SPLIT_OUTER_RAIL_WIDTH_PX,
          height: hostRect.height,
        },
        blockedReason: atCap ? "cap" : null,
      };
    }
    if (rightDist <= SPLIT_OUTER_RAIL_WIDTH_PX) {
      return {
        kind: "rail",
        side: "right",
        rect: {
          left: hostRect.left + hostRect.width - SPLIT_OUTER_RAIL_WIDTH_PX,
          top: hostRect.top,
          width: SPLIT_OUTER_RAIL_WIDTH_PX,
          height: hostRect.height,
        },
        blockedReason: atCap ? "cap" : null,
      };
    }
  }

  const hoveredPane = paneRects.find(
    ({ rect }) =>
      rect.width > 0 &&
      rect.height > 0 &&
      point.x >= rect.left &&
      point.x <= rect.left + rect.width &&
      point.y >= rect.top &&
      point.y <= rect.top + rect.height,
  );
  if (!hoveredPane) return null;

  const relX = (point.x - hoveredPane.rect.left) / hoveredPane.rect.width;
  const relY = (point.y - hoveredPane.rect.top) / hoveredPane.rect.height;
  const inLeft = relX <= SPLIT_HORIZONTAL_EDGE_RATIO;
  const inRight = relX >= 1 - SPLIT_HORIZONTAL_EDGE_RATIO;
  const inTop = relY <= SPLIT_VERTICAL_EDGE_RATIO;
  const inBottom = relY >= 1 - SPLIT_VERTICAL_EDGE_RATIO;

  let position: SplitDropPosition = "center";
  const inHoriz = inLeft || inRight;
  const inVert = inTop || inBottom;
  if (inHoriz && inVert) {
    const horizNorm = Math.min(relX, 1 - relX) / SPLIT_HORIZONTAL_EDGE_RATIO;
    const vertNorm = Math.min(relY, 1 - relY) / SPLIT_VERTICAL_EDGE_RATIO;
    if (horizNorm <= vertNorm) {
      position = inLeft ? "left" : "right";
    } else {
      position = inTop ? "top" : "bottom";
    }
  } else if (inLeft) {
    position = "left";
  } else if (inRight) {
    position = "right";
  } else if (inTop) {
    position = "top";
  } else if (inBottom) {
    position = "bottom";
  }

  let blockedReason: SplitDropBlockedReason | null = null;
  if (source.kind === "pane" && source.paneId === hoveredPane.paneId) {
    blockedReason = "self";
  } else if (position !== "center") {
    if (atCap) {
      blockedReason = "cap";
    } else if (position === "top" || position === "bottom") {
      const targetLoc = findPaneLocation(columns, hoveredPane.paneId);
      const sourceLoc =
        source.kind === "pane"
          ? findPaneLocation(columns, source.paneId)
          : existingForTarget !== null
            ? findPaneLocation(columns, existingForTarget.id)
            : null;
      const sameColumn =
        targetLoc !== null && sourceLoc !== null && targetLoc.columnIndex === sourceLoc.columnIndex;
      if (hoveredPane.columnHeight < MIN_PANE_HEIGHT_PX * 2) {
        blockedReason = "height";
      } else if (
        targetLoc !== null &&
        !sameColumn &&
        targetLoc.column.panes.length >= MAX_ROWS_PER_COLUMN
      ) {
        blockedReason = "max-rows";
      }
    }
  }

  return {
    kind: "pane",
    paneId: hoveredPane.paneId,
    position,
    rect: hoveredPane.rect,
    blockedReason,
  };
}

let session: SplitDragSession | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function setSession(next: SplitDragSession | null) {
  session = next;
  notify();
}

export function useSplitDragSession(): SplitDragSession | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => session,
    () => null,
  );
}

export function isSplitDragActive(): boolean {
  return session !== null;
}

function measureHoveredDrop(
  point: { readonly x: number; readonly y: number },
  source: SplitDragSource,
): SplitDropResolution | null {
  if (typeof document === "undefined" || !canSplitDropInViewport()) return null;
  const host = document.querySelector<HTMLElement>("[data-workspace-split-host]");
  if (!host) return null;
  const rawHost = host.getBoundingClientRect();
  const hostRect: SplitRect = {
    left: rawHost.left,
    top: rawHost.top,
    width: rawHost.width,
    height: rawHost.height,
  };
  const paneNodes = host.querySelectorAll<HTMLElement>("[data-workspace-pane]");
  const paneRects: Array<{
    readonly paneId: string;
    readonly rect: SplitRect;
    readonly columnHeight: number;
  }> = [];
  for (const node of paneNodes) {
    const paneId = node.dataset.workspacePane;
    if (!paneId) continue;
    const r = node.getBoundingClientRect();
    const colEl = node.closest<HTMLElement>("[data-split-column]");
    const colHeight = colEl ? colEl.getBoundingClientRect().height : rawHost.height;
    paneRects.push({
      paneId,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      columnHeight: colHeight,
    });
  }
  return resolveSplitDropTarget({
    point,
    source,
    hostRect,
    paneRects,
    columns: useSplitViewStore.getState().columns,
  });
}

export function moveSplitDrag(
  point: { readonly x: number; readonly y: number },
  source: SplitDragSource,
): void {
  const hovered = measureHoveredDrop(point, source);
  setSession({ source, x: point.x, y: point.y, hovered });
}

export function endSplitDrag(): void {
  if (session === null) return;
  setSession(null);
}

export function commitSplitDrop(): boolean {
  const current = session;
  setSession(null);
  if (current === null || current.hovered === null) return false;
  const { source, hovered } = current;
  if (hovered.blockedReason !== null) {
    if (hovered.blockedReason === "cap") {
      announceSplitPaneCapReached();
    }
    return false;
  }

  const store = useSplitViewStore.getState();
  if (hovered.kind === "rail") {
    if (source.kind === "pane") {
      store.movePaneToEdge(source.paneId, hovered.side);
      return true;
    }
    const existing = findPaneByTargetKey(store.columns, paneTargetKey(source.target));
    if (existing !== null) {
      store.movePaneToEdge(existing.id, hovered.side);
      return true;
    }
    const anchorPane =
      hovered.side === "left" ? store.columns[0]?.panes[0] : store.columns.at(-1)?.panes[0];
    store.openBeside(source.target, {
      ...(anchorPane ? { anchorPaneId: anchorPane.id } : {}),
      position: hovered.side,
      title: source.title,
    });
    return true;
  }

  if (source.kind === "pane") {
    store.movePane(source.paneId, hovered.paneId, hovered.position);
    return true;
  }

  const existing = findPaneByTargetKey(store.columns, paneTargetKey(source.target));
  if (existing !== null) {
    if (existing.id === hovered.paneId) {
      store.focusPane(existing.id, { announce: true });
    } else {
      store.movePane(existing.id, hovered.paneId, hovered.position);
    }
    return true;
  }
  store.openBeside(source.target, {
    anchorPaneId: hovered.paneId,
    position: hovered.position,
    title: source.title,
  });
  return true;
}

/**
 * Starts a pointer-driven split drag from any sidebar row (Messaging, Bots, Manage, Footer, Draft)
 * or pane header grip (`⠿`), with clean click suppression and Escape cancellation.
 */
function startSplitPointerDrag(
  event: PointerEvent,
  source: SplitDragSource,
  options?: {
    readonly requireSidebarExit?: boolean;
    readonly originElement?: Element | null;
  },
): void {
  if (!event.isPrimary || event.button !== 0 || event.altKey || event.metaKey || event.ctrlKey) {
    return;
  }
  if (!canSplitDropInViewport()) return;
  const doc = event.target instanceof Node ? (event.target.ownerDocument ?? document) : document;
  const win = doc.defaultView ?? window;
  const pointerId = event.pointerId;
  const startX = event.clientX;
  const startY = event.clientY;
  const requireSidebarExit = options?.requireSidebarExit ?? true;
  const originElement =
    options?.originElement ?? (event.target instanceof Element ? event.target : null);
  let phase: "pending" | "dragging" | "finished" = "pending";

  const preventDefault = (e: Event) => e.preventDefault();
  const clearSelection = () => doc.getSelection()?.removeAllRanges();
  const clearClickSuppression = () => {
    doc.removeEventListener("click", suppressClick, true);
    doc.removeEventListener("pointerdown", clearClickSuppression, true);
  };
  const suppressClick = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    clearClickSuppression();
  };

  const cleanup = (didDrag: boolean) => {
    if (phase === "finished") return;
    phase = "finished";
    doc.removeEventListener("pointermove", onMove, true);
    doc.removeEventListener("pointerup", onUp, true);
    doc.removeEventListener("pointercancel", onCancel, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    doc.removeEventListener("dragstart", preventDefault, true);
    doc.removeEventListener("selectionchange", clearSelection);
    win.removeEventListener("blur", onCancel);
    win.removeEventListener("resize", onCancel);
    if (didDrag) {
      doc.addEventListener("click", suppressClick, true);
      doc.addEventListener("pointerdown", clearClickSuppression, true);
    }
  };

  const updatePoint = (x: number, y: number) => {
    if (requireSidebarExit) {
      const rightEdge = readSidebarRightEdge(originElement);
      if (!isPointPastSidebarSplitThreshold(x, rightEdge, isSplitDragActive())) {
        endSplitDrag();
        return;
      }
    }
    moveSplitDrag({ x, y }, source);
  };

  const onMove = (moveEvent: PointerEvent) => {
    if (phase === "finished" || moveEvent.pointerId !== pointerId) return;
    const x = moveEvent.clientX;
    const y = moveEvent.clientY;
    if ((moveEvent.buttons & 1) === 0) {
      if (phase === "dragging") {
        updatePoint(x, y);
        commitSplitDrop();
      }
      cleanup(phase === "dragging");
      endSplitDrag();
      return;
    }
    if (phase === "pending") {
      if (Math.hypot(x - startX, y - startY) <= SPLIT_DRAG_ACTIVATION_DISTANCE_PX) return;
      phase = "dragging";
      clearSelection();
      doc.addEventListener("selectionchange", clearSelection);
    }
    if (moveEvent.cancelable) moveEvent.preventDefault();
    updatePoint(x, y);
  };

  const onUp = (upEvent: PointerEvent) => {
    if (upEvent.pointerId !== pointerId) return;
    const wasDragging = phase === "dragging";
    if (wasDragging) {
      updatePoint(upEvent.clientX, upEvent.clientY);
      commitSplitDrop();
    }
    cleanup(wasDragging);
    endSplitDrag();
  };

  const onCancel = () => {
    const wasDragging = phase === "dragging";
    cleanup(wasDragging);
    endSplitDrag();
  };

  const onKeyDown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key !== "Escape") return;
    if (phase === "dragging") {
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
    }
    onCancel();
  };

  doc.addEventListener("pointermove", onMove, { passive: false, capture: true });
  doc.addEventListener("pointerup", onUp, true);
  doc.addEventListener("pointercancel", onCancel, true);
  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("dragstart", preventDefault, true);
  win.addEventListener("blur", onCancel);
  win.addEventListener("resize", onCancel);
}

/** Returns drag-source props for sidebar rows and pane header grips. */
export function splitDragSourceProps(
  source: SplitDragSource,
  options?: { readonly requireSidebarExit?: boolean },
) {
  return {
    draggable: false as const,
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      startSplitPointerDrag(event.nativeEvent, source, {
        ...(options?.requireSidebarExit !== undefined
          ? { requireSidebarExit: options.requireSidebarExit }
          : {}),
        originElement: event.currentTarget,
      });
    },
  };
}
