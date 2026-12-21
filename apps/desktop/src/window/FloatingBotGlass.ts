import {
  FLOATING_BOT_CONTENT_INSETS,
  FLOATING_BOT_DEFAULT_CONTENT_SIZE,
  FLOATING_BOT_MIN_CONTENT_SIZE,
  type FloatingBotContentSize,
  type FloatingBotFeedMask,
  type FloatingBotGesture,
  type FloatingBotGlassFrame,
  type FloatingBotGlassRect,
  type FloatingBotInteractiveRect,
  type FloatingBotNativeGlassKind,
  type FloatingBotResizeEdge,
  type FloatingBotStash,
} from "@t3tools/contracts";
import type * as Electron from "electron";

import {
  activateWindowsForegroundWithApi,
  loadWindowsForegroundApi,
} from "../electron/WindowsForeground.ts";

export const FLOATING_BOT_BOTTOM_MARGIN = 12;
export const DEFAULT_FLOATING_BOT_ACCELERATOR = "Alt+`";

interface FloatingBotKeyInput {
  readonly key: string;
  readonly code?: string;
  readonly meta: boolean;
  readonly control: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

export function isFloatingBotCloseShortcutInput(
  input: FloatingBotKeyInput,
  platform: NodeJS.Platform,
): boolean {
  const isMac = platform === "darwin";
  const hasModifier = isMac ? input.meta && !input.control : input.control && !input.meta;
  if (!hasModifier || input.alt || input.shift) return false;
  const typed = input.key.toLowerCase();
  if (typed === "w") return true;
  if (typed === "process") return input.code === "KeyW";
  return (
    /^[\p{L}\p{M}]+$/u.test(typed) && !/\p{Script=Latin}/u.test(typed) && input.code === "KeyW"
  );
}
/** Feed room below which a downward height drag snaps to composer-only, and pull distance to leave it. */
export const FLOATING_BOT_COLLAPSE_SNAP_MARGIN = 24;
const FLOATING_BOT_COLLAPSE_HYSTERESIS = 12;
const FLOATING_BOT_COLLAPSE_MIN_PULL = 16;
const MAX_FLOATING_BOT_GLASS_RECTS = 40;
const INSET_WIDTH = FLOATING_BOT_CONTENT_INSETS.left + FLOATING_BOT_CONTENT_INSETS.right;
const INSET_HEIGHT = FLOATING_BOT_CONTENT_INSETS.top + FLOATING_BOT_CONTENT_INSETS.bottom;

export interface FloatingBotViewSize {
  readonly width: number;
  readonly height: number;
}

export interface FloatingBotNativeGlass {
  readonly kind: FloatingBotNativeGlassKind;
  readonly canBridgeTopResize: boolean;
  readonly updateFrame: (frame: FloatingBotGlassFrame, viewSize: FloatingBotViewSize) => void;
  readonly beginTopResizeBridge: (input: {
    readonly png: Buffer;
    readonly applyBounds: () => {
      readonly layerFrame: FloatingBotRect;
      readonly shiftedFrame: FloatingBotGlassFrame | null;
      readonly viewSize: FloatingBotViewSize;
    };
  }) => boolean;
  readonly endTopResizeBridge: () => void;
  readonly isPrimaryMouseButtonDown: () => boolean | null;
  readonly isOnActiveSpace: () => boolean | null;
  readonly dispose: () => void;
}

export interface FloatingBotPoint {
  readonly x: number;
  readonly y: number;
}

export interface FloatingBotRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The area the panel may cover on a display: its work area grown by the transparent window
 * margin, so the islands themselves can reach every edge of the work area.
 */
export function floatingBotPlacementArea(workArea: FloatingBotRect): FloatingBotRect {
  return {
    x: workArea.x - FLOATING_BOT_CONTENT_INSETS.left,
    y: workArea.y - FLOATING_BOT_CONTENT_INSETS.top,
    width: workArea.width + INSET_WIDTH,
    height: workArea.height + INSET_HEIGHT,
  };
}

function clampPanelDimension(value: number, min: number, max: number, fallback: number): number {
  const maxAllowed = Math.max(1, max);
  const minAllowed = Math.min(min, maxAllowed);
  const safe = Number.isFinite(value) ? value : fallback;
  return Math.round(Math.min(maxAllowed, Math.max(minAllowed, safe)));
}

/** The window size for a content size: the margin added, kept between the minimum and the area. */
export function floatingBotPanelSize(
  content: FloatingBotContentSize,
  area: FloatingBotRect,
): FloatingBotViewSize {
  return {
    width: clampPanelDimension(
      content.width + INSET_WIDTH,
      FLOATING_BOT_MIN_CONTENT_SIZE.width + INSET_WIDTH,
      area.width,
      FLOATING_BOT_DEFAULT_CONTENT_SIZE.width + INSET_WIDTH,
    ),
    height: clampPanelDimension(
      content.height + INSET_HEIGHT,
      FLOATING_BOT_MIN_CONTENT_SIZE.height + INSET_HEIGHT,
      area.height,
      FLOATING_BOT_DEFAULT_CONTENT_SIZE.height + INSET_HEIGHT,
    ),
  };
}

export function floatingBotContentSize(panel: FloatingBotViewSize): FloatingBotContentSize {
  return { width: panel.width - INSET_WIDTH, height: panel.height - INSET_HEIGHT };
}

// Electron's native int32 conversion rejects JavaScript -0 (`Math.round(-0.3)`).
function roundScreenPoint(value: number): number {
  return Math.round(value) + 0;
}

export function clampFloatingBotPosition(
  position: FloatingBotPoint,
  panelSize: FloatingBotViewSize,
  area: FloatingBotRect,
): FloatingBotPoint {
  const minX = area.x;
  const maxX = Math.max(minX, area.x + area.width - panelSize.width);
  const minY = area.y;
  const maxY = Math.max(minY, area.y + area.height - panelSize.height);
  return {
    x: roundScreenPoint(Math.min(Math.max(position.x, minX), maxX)),
    y: roundScreenPoint(Math.min(Math.max(position.y, minY), maxY)),
  };
}

export function computeFloatingBotPanelBounds(
  area: FloatingBotRect,
  rememberedOffset: FloatingBotPoint | undefined,
  content: FloatingBotContentSize,
  headroom = 0,
): FloatingBotRect {
  const { width, height } = floatingBotPanelSize(content, area);
  const defaultPosition = {
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + area.height - height - FLOATING_BOT_BOTTOM_MARGIN,
  };
  const desired =
    rememberedOffset === undefined
      ? defaultPosition
      : { x: area.x + rememberedOffset.x, y: area.y + rememberedOffset.y };
  const clampedShown = clampFloatingBotPosition(
    { x: desired.x, y: desired.y - headroom },
    { width, height: Math.max(1, height + headroom) },
    area,
  );
  return { x: clampedShown.x, y: clampedShown.y + headroom, width, height };
}

/** Whether `point` lies in the transparent margin of a window that fits `box`. */
export function isPointOverFloatingBotMargin(
  point: FloatingBotPoint,
  box: FloatingBotRect,
): boolean {
  const insideWindow =
    point.x >= box.x &&
    point.x < box.x + box.width &&
    point.y >= box.y &&
    point.y < box.y + box.height;
  const insideIslands =
    point.x >= box.x + FLOATING_BOT_CONTENT_INSETS.left &&
    point.x < box.x + box.width - FLOATING_BOT_CONTENT_INSETS.right &&
    point.y >= box.y + FLOATING_BOT_CONTENT_INSETS.top &&
    point.y < box.y + box.height - FLOATING_BOT_CONTENT_INSETS.bottom;
  return insideWindow && !insideIslands;
}

/**
 * Whether the page measured the islands' box at the bottom of a window `viewHeight` tall, below
 * one of `headrooms`: then it has drawn the window's latest geometry. Under a cut-off top
 * (a negative headroom) the page measures the part of the box the window shows.
 */
export function floatingBotFrameFitsWindow(
  frame: Pick<FloatingBotGlassFrame, "interactiveRect">,
  viewHeight: number,
  headrooms: ReadonlySet<number>,
): boolean {
  const box = frame.interactiveRect;
  if (
    box === null ||
    Math.abs(box.y + box.height + FLOATING_BOT_CONTENT_INSETS.bottom - viewHeight) >= 1
  ) {
    return false;
  }
  const top = Math.round(box.y - FLOATING_BOT_CONTENT_INSETS.top);
  for (const headroom of headrooms) {
    if (Math.max(0, headroom) === top) return true;
  }
  return false;
}

/**
 * The headroom that shows only the bottom `fitHeight` of the islands' box: negative, the box's top
 * cut off above the window. Zero when the box is no taller than that or nothing is fitted.
 * `minFitHeight`, set by a manual height drag, keeps the window at least as tall as dragged.
 */
export function floatingBotFitHeadroom(
  box: FloatingBotViewSize,
  fitHeight: number | null,
  minFitHeight: number | null = null,
): number {
  if (fitHeight === null) return 0;
  const shown = minFitHeight === null ? fitHeight : Math.max(fitHeight, minFitHeight);
  const cut = box.height - INSET_HEIGHT - Math.ceil(shown);
  return cut > 0 ? -cut : 0;
}

/**
 * Resolves the resting box, saved target size, headroom, composer-only flag, and manual height
 * floor when an edge resize finishes. A height drag that does not collapse to composer-only keeps
 * the window at the dragged height instead of snapping back to a short conversation's content
 * height.
 */
export function finishFloatingBotResize(input: {
  readonly kind: FloatingBotGesture;
  readonly dragged: FloatingBotRect;
  readonly startBox: FloatingBotRect;
  readonly fitHeight: number | null;
  readonly minFitHeight: number | null;
  readonly platform: NodeJS.Platform;
  readonly restoreHeight?: number;
  readonly collapsed?: boolean;
  readonly startedCollapsed?: boolean;
  readonly wasComposerOnly?: boolean;
  readonly collapsedContentHeight?: number | null;
  readonly area?: FloatingBotRect;
  readonly previousShownTop?: number;
}): {
  readonly box: FloatingBotRect;
  readonly targetSize: FloatingBotContentSize;
  readonly headroom: number;
  readonly fitHeight: number | null;
  readonly minFitHeight: number | null;
  readonly composerOnly: boolean;
} {
  const resizesHeight = floatingBotGestureResizesHeight(input.kind);
  const collapsed = input.collapsed === true;
  let rawBox: FloatingBotRect;
  let nextFitHeight = input.fitHeight;
  let nextMinFitHeight = input.minFitHeight;
  let nextComposerOnly: boolean;
  if (collapsed) {
    rawBox = floatingBotCollapsedRestoreBox(
      input.dragged,
      input.restoreHeight ?? input.dragged.height,
    );
    nextComposerOnly = true;
    nextMinFitHeight = null;
    if (input.collapsedContentHeight !== undefined && input.collapsedContentHeight !== null) {
      nextFitHeight = input.collapsedContentHeight;
    }
  } else {
    rawBox = floatingBotBoxWithMinimumHeight(input.dragged);
    if (resizesHeight && (input.wasComposerOnly === true || input.startedCollapsed === true)) {
      nextFitHeight = null;
    }
    nextComposerOnly = false;
    nextMinFitHeight =
      resizesHeight && input.dragged.height !== input.startBox.height
        ? input.dragged.height - INSET_HEIGHT
        : input.minFitHeight;
  }
  const targetSize = floatingBotContentSize(rawBox);
  const headroom =
    input.platform === "darwin" || nextComposerOnly
      ? floatingBotFitHeadroom(rawBox, nextFitHeight, nextComposerOnly ? null : nextMinFitHeight)
      : 0;
  const box = input.area
    ? floatingBotBoxForHeadroom(rawBox, headroom, input.area, input.previousShownTop)
    : rawBox;
  return {
    box,
    targetSize,
    headroom,
    fitHeight: nextFitHeight,
    minFitHeight: nextMinFitHeight,
    composerOnly: nextComposerOnly,
  };
}

export interface FloatingBotResizeSnapshot {
  /** Region of `current` window (CSS top-down DIPs) that overlaps `next`. */
  readonly captureRect: FloatingBotRect;
  /** Where that captured region sits in `next` (AppKit bottom-up DIPs, `y = 0` at bottom). */
  readonly layerFrame: FloatingBotRect;
  readonly deltaCssY: number;
}

/**
 * Overlap between `current` and `next` window bounds in screen DIPs, used to hold the live web
 * image over a top-edge resize without hiding the window.
 */
export function computeFloatingBotResizeSnapshot(
  current: FloatingBotRect,
  next: FloatingBotRect,
): FloatingBotResizeSnapshot | null {
  const left = Math.max(current.x, next.x);
  const top = Math.max(current.y, next.y);
  const right = Math.min(current.x + current.width, next.x + next.width);
  const bottom = Math.min(current.y + current.height, next.y + next.height);
  const width = Math.round(right - left);
  const height = Math.round(bottom - top);
  if (width <= 0 || height <= 0) return null;
  return {
    captureRect: {
      x: Math.round(left - current.x),
      y: Math.round(top - current.y),
      width,
      height,
    },
    layerFrame: {
      x: Math.round(left - next.x),
      y: Math.round(next.y + next.height - bottom),
      width,
      height,
    },
    deltaCssY: current.y - next.y,
  };
}

// Keep in step with `BOX_OUTLINE_INSET_PX` in FloatingBotHost.tsx.
const BOX_OUTLINE_INSET_PX = 6;

/**
 * Shifts a previously measured glass frame into a window whose top edge moved by `-deltaCssY`
 * (`current.y - next.y`), keeping every native glass view pinned to its screen position atomically
 * with `setBounds`.
 */
export function shiftFloatingBotGlassFrame(
  frame: FloatingBotGlassFrame,
  deltaCssY: number,
  nextHeadroom: number,
): FloatingBotGlassFrame {
  const shiftRect = (rect: FloatingBotGlassRect): FloatingBotGlassRect => ({
    ...rect,
    y: rect.y + deltaCssY,
  });
  let backdrop = frame.backdrop;
  if (backdrop !== null) {
    const bottom = backdrop.y + backdrop.height + deltaCssY;
    const top = Math.max(0, nextHeadroom) + FLOATING_BOT_CONTENT_INSETS.top - BOX_OUTLINE_INSET_PX;
    backdrop = {
      ...backdrop,
      y: top,
      height: Math.max(0, bottom - top),
    };
  }
  return {
    ...frame,
    rects: frame.rects.map(shiftRect),
    feedRects: frame.feedRects.map(shiftRect),
    feedMask:
      frame.feedMask === null
        ? null
        : {
            fadeInStart: frame.feedMask.fadeInStart + deltaCssY,
            fadeInEnd: frame.feedMask.fadeInEnd + deltaCssY,
            fadeOutStart: frame.feedMask.fadeOutStart + deltaCssY,
            fadeOutEnd: frame.feedMask.fadeOutEnd + deltaCssY,
          },
    interactiveRect:
      frame.interactiveRect === null
        ? null
        : { ...frame.interactiveRect, y: frame.interactiveRect.y + deltaCssY },
    backdrop,
  };
}

/**
 * The box grown upward to the minimum height, its bottom in place. A drag that began on the shown
 * part of a box can end below the minimum, which the next open would restore anyway.
 */
export function floatingBotBoxWithMinimumHeight(box: FloatingBotRect): FloatingBotRect {
  const minHeight = FLOATING_BOT_MIN_CONTENT_SIZE.height + INSET_HEIGHT;
  if (box.height >= minHeight) return box;
  return { x: box.x, y: box.y + box.height - minHeight, width: box.width, height: minHeight };
}

/**
 * Restores the pre-collapse box height with the dragged composer-only bottom edge kept in place,
 * so unfolding returns to the height used before collapsing.
 */
export function floatingBotCollapsedRestoreBox(
  dragged: FloatingBotRect,
  restoreHeight: number,
): FloatingBotRect {
  const height = Math.max(
    FLOATING_BOT_MIN_CONTENT_SIZE.height + INSET_HEIGHT,
    restoreHeight,
    dragged.height,
  );
  return {
    x: dragged.x,
    y: dragged.y + dragged.height - height,
    width: dragged.width,
    height,
  };
}

/**
 * Shifts `box` vertically into `area` only when showing it with `headroom` would reach past
 * `area`'s top or bottom borders — for example, a composer-only bar moved right under the menu bar
 * that now unfolds downward — without pulling back an intentional off-screen overhang.
 */
export function floatingBotBoxForHeadroom(
  box: FloatingBotRect,
  headroom: number,
  area: FloatingBotRect,
  previousShownTop?: number,
): FloatingBotRect {
  const shownHeight = Math.max(1, box.height + headroom);
  const shownTop = box.y - headroom;
  const minTop = previousShownTop === undefined ? area.y : Math.min(area.y, previousShownTop);
  const maxBottom = Math.max(area.y + area.height, box.y + box.height);
  const maxTop = Math.max(minTop, maxBottom - shownHeight);
  const clampedTop = roundScreenPoint(Math.min(Math.max(shownTop, minTop), maxTop));
  const nextY = clampedTop + headroom;
  if (nextY === box.y) return box;
  return { ...box, y: nextY };
}

/** Whether a gesture drags the box's top or bottom edge, which sets the box's height. */
export function floatingBotGestureResizesHeight(gesture: FloatingBotGesture): boolean {
  return gesture !== "move" && (gesture.includes("n") || gesture.includes("s"));
}

/**
 * The box a gesture starts from. A top or bottom edge — and moving a composer-only bar — starts
 * from the part of the box the window shows; the rest keep the whole box.
 */
export function floatingBotGestureStartBox(
  gesture: FloatingBotGesture,
  box: FloatingBotRect,
  headroom: number,
  moveShown = false,
): FloatingBotRect {
  if (headroom >= 0 || (!moveShown && !floatingBotGestureResizesHeight(gesture))) return box;
  return { x: box.x, y: box.y - headroom, width: box.width, height: box.height + headroom };
}

/**
 * Resizes the panel for height and sidebar toggles, extending up/right when room exists and
 * clamping onto the display otherwise. Shrinking restores `collapsedX` / `collapsedY` so squeezed
 * expansions never ratchet across toggles.
 */
export function computeFloatingBotResizedBounds(
  currentBounds: FloatingBotRect,
  content: FloatingBotContentSize,
  area: FloatingBotRect,
  collapsedY: number | null = null,
  collapsedX: number | null = null,
): FloatingBotRect {
  const { width, height } = floatingBotPanelSize(content, area);
  const deltaY = height - currentBounds.height;
  const areaBottom = area.y + area.height;
  const topGap = Math.max(0, currentBounds.y - area.y);
  const bottomGap = Math.max(0, areaBottom - (currentBounds.y + currentBounds.height));
  const nearerTop = topGap <= bottomGap;

  let desiredY = currentBounds.y;
  if (deltaY > 0) {
    if (currentBounds.y - deltaY >= area.y) {
      desiredY = currentBounds.y - deltaY;
    } else if (currentBounds.y + height > areaBottom) {
      desiredY = nearerTop ? area.y : areaBottom - height;
    }
  } else if (deltaY < 0) {
    desiredY = collapsedY ?? (nearerTop ? currentBounds.y : currentBounds.y - deltaY);
  }

  const deltaX = width - currentBounds.width;
  const areaRight = area.x + area.width;
  let desiredX = currentBounds.x;
  if (deltaX > 0) {
    if (currentBounds.x + width > areaRight) {
      desiredX = Math.max(area.x, areaRight - width);
    }
  } else if (deltaX < 0) {
    desiredX = collapsedX ?? currentBounds.x;
  }

  const clamped = clampFloatingBotPosition({ x: desiredX, y: desiredY }, { width, height }, area);
  return { x: clamped.x, y: clamped.y, width, height };
}

/** Minimum content extent kept inside a display's work area when dragging off-screen. */
export const FLOATING_BOT_MIN_VISIBLE_EDGE = 64;

function clampFloatingBotInsideAreas(
  position: FloatingBotPoint,
  panelSize: FloatingBotViewSize,
  activeArea: FloatingBotRect,
  allAreas: ReadonlyArray<FloatingBotRect>,
): FloatingBotPoint {
  const areas = allAreas.length > 0 ? allAreas : [activeArea];
  let minX = areas[0]!.x;
  let maxRight = areas[0]!.x + areas[0]!.width;
  for (const area of areas) {
    if (area.x < minX) minX = area.x;
    const right = area.x + area.width;
    if (right > maxRight) maxRight = right;
  }
  const maxX = Math.max(minX, maxRight - panelSize.width);
  const clampedX = roundScreenPoint(Math.min(Math.max(position.x, minX), maxX));

  const overlapping = areas.filter(
    (area) => area.x < clampedX + panelSize.width && area.x + area.width > clampedX,
  );
  const verticalAreas = overlapping.length > 0 ? overlapping : [activeArea];
  let topMostY = verticalAreas[0]!.y;
  let bottomMostY = verticalAreas[0]!.y + verticalAreas[0]!.height;
  for (const area of verticalAreas) {
    if (area.y < topMostY) topMostY = area.y;
    const bottom = area.y + area.height;
    if (bottom > bottomMostY) bottomMostY = bottom;
  }
  const minY = topMostY;
  const maxY = Math.max(minY, bottomMostY - panelSize.height);
  return {
    x: clampedX,
    y: roundScreenPoint(Math.min(Math.max(position.y, minY), maxY)),
  };
}

/**
 * Follows the cursor across displays and past outer screen edges, keeping at least
 * `FLOATING_BOT_MIN_VISIBLE_EDGE` of the shown islands inside a work area so the panel remains
 * grabbable.
 */
export function computeFloatingBotDraggedPosition(
  startCursor: FloatingBotPoint,
  currentCursor: FloatingBotPoint,
  startBounds: FloatingBotRect,
  activeArea: FloatingBotRect,
  allAreas: ReadonlyArray<FloatingBotRect> = [activeArea],
  headroom = 0,
): FloatingBotPoint {
  const areas = allAreas.length > 0 ? allAreas : [activeArea];
  const cut = Math.max(0, -headroom);
  const shownContentWidth = Math.max(1, startBounds.width - INSET_WIDTH);
  const shownContentHeight = Math.max(1, startBounds.height - INSET_HEIGHT - cut);
  const minVisibleX = Math.min(FLOATING_BOT_MIN_VISIBLE_EDGE, shownContentWidth);
  const minVisibleY = Math.min(FLOATING_BOT_MIN_VISIBLE_EDGE, shownContentHeight);

  let minAreaX = areas[0]!.x;
  let maxAreaRight = areas[0]!.x + areas[0]!.width;
  for (const area of areas) {
    if (area.x < minAreaX) minAreaX = area.x;
    const right = area.x + area.width;
    if (right > maxAreaRight) maxAreaRight = right;
  }
  const minX = minAreaX + INSET_WIDTH + minVisibleX - startBounds.width;
  const maxX = Math.max(minX, maxAreaRight - INSET_WIDTH - minVisibleX);
  const rawX = startBounds.x + (currentCursor.x - startCursor.x);
  const clampedX = roundScreenPoint(Math.min(Math.max(rawX, minX), maxX));

  const contentLeft = clampedX + FLOATING_BOT_CONTENT_INSETS.left;
  const contentRight = clampedX + startBounds.width - FLOATING_BOT_CONTENT_INSETS.right;
  const overlapping = areas.filter(
    (area) =>
      area.x + FLOATING_BOT_CONTENT_INSETS.left < contentRight &&
      area.x + area.width - FLOATING_BOT_CONTENT_INSETS.right > contentLeft,
  );
  const verticalAreas = overlapping.length > 0 ? overlapping : [activeArea];
  let topMostY = verticalAreas[0]!.y;
  let bottomMostY = verticalAreas[0]!.y + verticalAreas[0]!.height;
  for (const area of verticalAreas) {
    if (area.y < topMostY) topMostY = area.y;
    const bottom = area.y + area.height;
    if (bottom > bottomMostY) bottomMostY = bottom;
  }
  const minY = topMostY + INSET_HEIGHT + minVisibleY - startBounds.height;
  const maxY = Math.max(minY, bottomMostY - INSET_HEIGHT - cut - minVisibleY);
  const rawY = startBounds.y + (currentCursor.y - startCursor.y);
  return {
    x: clampedX,
    y: roundScreenPoint(Math.min(Math.max(rawY, minY), maxY)),
  };
}

/** Whether the shown islands keep enough room inside some display's work area to be grabbed. */
export function isFloatingBotBoxVisibleOnDisplays(
  box: FloatingBotRect,
  areas: ReadonlyArray<FloatingBotRect>,
  headroom = 0,
): boolean {
  const cut = Math.max(0, -headroom);
  const left = box.x + FLOATING_BOT_CONTENT_INSETS.left;
  const right = box.x + box.width - FLOATING_BOT_CONTENT_INSETS.right;
  const top = box.y + cut + FLOATING_BOT_CONTENT_INSETS.top;
  const bottom = box.y + box.height - FLOATING_BOT_CONTENT_INSETS.bottom;
  const minVisibleX = Math.min(FLOATING_BOT_MIN_VISIBLE_EDGE, Math.max(1, right - left));
  const minVisibleY = Math.min(FLOATING_BOT_MIN_VISIBLE_EDGE, Math.max(1, bottom - top));
  return areas.some((area) => {
    const workLeft = area.x + FLOATING_BOT_CONTENT_INSETS.left;
    const workRight = area.x + area.width - FLOATING_BOT_CONTENT_INSETS.right;
    const workTop = area.y + FLOATING_BOT_CONTENT_INSETS.top;
    const workBottom = area.y + area.height - FLOATING_BOT_CONTENT_INSETS.bottom;
    const overlapX = Math.min(right, workRight) - Math.max(left, workLeft);
    const overlapY = Math.min(bottom, workBottom) - Math.max(top, workTop);
    return overlapX >= minVisibleX && overlapY >= minVisibleY;
  });
}

/**
 * Returns on-screen bounds on `nearestArea` if a display change left the visible panel out of
 * reach or larger than its display, or `null` when it can stay where it is.
 */
export function recoverFloatingBotBoundsForDisplays(input: {
  readonly box: FloatingBotRect;
  readonly content: FloatingBotContentSize;
  readonly nearestArea: FloatingBotRect;
  readonly allAreas: ReadonlyArray<FloatingBotRect>;
  readonly headroom?: number;
}): FloatingBotRect | null {
  const { box, content, nearestArea, allAreas, headroom = 0 } = input;
  const areas = allAreas.length > 0 ? allAreas : [nearestArea];
  const fitsDisplay = box.width <= nearestArea.width && box.height <= nearestArea.height;
  if (fitsDisplay && isFloatingBotBoxVisibleOnDisplays(box, areas, headroom)) return null;
  return computeFloatingBotPanelBounds(
    nearestArea,
    { x: box.x - nearestArea.x, y: box.y - nearestArea.y },
    content,
  );
}

export interface FloatingBotEdgeResizeResult {
  readonly bounds: FloatingBotRect;
  readonly collapsed: boolean;
}

/**
 * Moves the dragged edges with the cursor and leaves the opposite edges where they were. An edge
 * stops at the minimum size and at the area's border, but never jumps back inside an area the
 * panel already overhung when the drag began. When `collapsedContentHeight` is given, pulling a
 * vertical edge down to it snaps into the composer-only state, and pulling back up leaves it.
 */
export function computeFloatingBotEdgeResizedBounds(input: {
  readonly edge: FloatingBotResizeEdge;
  readonly startCursor: FloatingBotPoint;
  readonly currentCursor: FloatingBotPoint;
  readonly startBounds: FloatingBotRect;
  readonly area: FloatingBotRect;
  readonly collapsedContentHeight?: number | null;
  readonly startedCollapsed?: boolean;
  readonly wasCollapsed?: boolean;
}): FloatingBotEdgeResizeResult {
  const { edge, startBounds, area } = input;
  const deltaX = input.currentCursor.x - input.startCursor.x;
  const deltaY = input.currentCursor.y - input.startCursor.y;
  const minWidth = FLOATING_BOT_MIN_CONTENT_SIZE.width + INSET_WIDTH;
  const minHeight = FLOATING_BOT_MIN_CONTENT_SIZE.height + INSET_HEIGHT;
  let left = startBounds.x;
  let top = startBounds.y;
  let right = startBounds.x + startBounds.width;
  let bottom = startBounds.y + startBounds.height;

  if (edge.includes("w")) {
    left = Math.max(Math.min(area.x, left), Math.min(left + deltaX, right - minWidth));
  }
  if (edge.includes("e")) {
    right = Math.min(
      Math.max(area.x + area.width, right),
      Math.max(right + deltaX, left + minWidth),
    );
  }

  let collapsed = input.wasCollapsed === true;
  const resizesHeight = edge.includes("n") || edge.includes("s");
  if (resizesHeight) {
    const collapsedContentHeight = input.collapsedContentHeight ?? null;
    if (collapsedContentHeight === null) {
      collapsed = false;
      if (edge.includes("n")) {
        top = Math.max(
          Math.min(area.y, top),
          Math.min(top + deltaY, Math.max(top, bottom - minHeight)),
        );
      }
      if (edge.includes("s")) {
        bottom = Math.min(
          Math.max(area.y + area.height, bottom),
          Math.max(bottom + deltaY, Math.min(bottom, top + minHeight)),
        );
      }
    } else {
      const floor = Math.min(
        Math.round(Math.ceil(collapsedContentHeight) + INSET_HEIGHT),
        area.height,
      );
      const startedCollapsed = input.startedCollapsed === true;
      const wasCollapsed = input.wasCollapsed === true;
      const rawTop = edge.includes("n") ? Math.max(Math.min(area.y, top), top + deltaY) : top;
      const rawBottom = edge.includes("s")
        ? Math.min(Math.max(area.y + area.height, bottom), bottom + deltaY)
        : bottom;
      const rawHeight = rawBottom - rawTop;

      const collapseAt = startedCollapsed
        ? floor + FLOATING_BOT_COLLAPSE_SNAP_MARGIN - FLOATING_BOT_COLLAPSE_HYSTERESIS
        : startBounds.height <= floor
          ? startBounds.height - FLOATING_BOT_COLLAPSE_MIN_PULL
          : Math.max(
              floor,
              Math.min(
                floor + FLOATING_BOT_COLLAPSE_SNAP_MARGIN,
                startBounds.height - FLOATING_BOT_COLLAPSE_MIN_PULL,
              ),
            );
      const expandAt = startedCollapsed
        ? floor + FLOATING_BOT_COLLAPSE_SNAP_MARGIN
        : collapseAt + FLOATING_BOT_COLLAPSE_HYSTERESIS;
      collapsed = wasCollapsed ? rawHeight < expandAt : rawHeight <= collapseAt;

      if (edge.includes("n")) {
        top = collapsed ? bottom - floor : Math.min(rawTop, Math.max(top, bottom - floor));
      }
      if (edge.includes("s")) {
        bottom = collapsed ? top + floor : Math.max(rawBottom, Math.min(bottom, top + floor));
      }
    }
  }

  const x = Math.round(left);
  const y = Math.round(top);
  return {
    bounds: { x, y, width: Math.round(right) - x, height: Math.round(bottom) - y },
    collapsed,
  };
}

export interface FloatingBotCursorSample {
  /** Milliseconds on a monotonic clock. */
  readonly t: number;
  readonly x: number;
  readonly y: number;
}

/**
 * Releasing a move at least this fast, in points per second, throws the panel. A hand that places
 * the panel slows down to aim, so its release stays well below this.
 */
export const FLOATING_BOT_THROW_SPEED = 1400;
const RELEASE_VELOCITY_WINDOW_MS = 50;
const RELEASE_VELOCITY_MIN_SPAN_MS = 24;
/** A smaller step between samples is a resting hand's jitter, or a cursor a screen edge holds. */
const RELEASE_MOVING_STEP = 2;
/** A cursor that rested this long before the release was put down, not thrown. */
const RELEASE_RESTING_MS = 40;
/** A screen edge stops the cursor while the hand still throws; holding it there longer is a rest. */
const RELEASE_HELD_BY_EDGE_MS = 150;
const THROW_PROBE_STEP = 2;
const THROW_OVERSHOOT_RESPONSE_SECONDS = 0.55;
const THROW_RETURN_RESPONSE_SECONDS = 0.35;
const THROW_OVERSHOOT_OMEGA = (2 * Math.PI) / THROW_OVERSHOOT_RESPONSE_SECONDS;
const THROW_RETURN_OMEGA = (2 * Math.PI) / THROW_RETURN_RESPONSE_SECONDS;
const THROW_LATERAL_DECAY = 5;
const THROW_MAX_OVERSHOOT_FACTOR = 1.5;
/** A flight this close to its resting place and this slow has landed. */
const THROW_LANDED_POINTS = 1;
const THROW_LANDED_SPEED = 12;

/** Whether the cursor lies on the outer edge of the screens, where it cannot follow the hand. */
export function isCursorOnScreenEdge(
  cursor: FloatingBotPoint,
  displays: ReadonlyArray<FloatingBotRect>,
): boolean {
  const onScreen = (x: number, y: number) =>
    displays.some(
      (bounds) =>
        x >= bounds.x &&
        x < bounds.x + bounds.width &&
        y >= bounds.y &&
        y < bounds.y + bounds.height,
    );
  return (
    !onScreen(cursor.x + 1, cursor.y) ||
    !onScreen(cursor.x - 1, cursor.y) ||
    !onScreen(cursor.x, cursor.y + 1) ||
    !onScreen(cursor.x, cursor.y - 1)
  );
}

/**
 * The cursor's velocity, in points per second, over the last 50 ms before the release. A hand that
 * places the panel slows down to aim, and a longer window would reach back into its fast middle. A
 * screen edge that stopped the cursor mid-throw ends the window where it stopped it, whatever the
 * hand jitters along the edge.
 */
export function computeFloatingBotReleaseVelocity(
  samples: ReadonlyArray<FloatingBotCursorSample>,
  releasedAt: number,
  heldByScreenEdge: boolean,
): FloatingBotPoint {
  let moved = samples.length - 1;
  while (
    moved > 0 &&
    Math.hypot(
      samples[moved]!.x - samples[moved - 1]!.x,
      samples[moved]!.y - samples[moved - 1]!.y,
    ) < RELEASE_MOVING_STEP
  ) {
    moved -= 1;
  }
  const lastMove = samples[moved];
  const restLimit = heldByScreenEdge ? RELEASE_HELD_BY_EDGE_MS : RELEASE_RESTING_MS;
  if (moved <= 0 || lastMove === undefined || releasedAt - lastMove.t > restLimit) {
    return { x: 0, y: 0 };
  }
  const end = heldByScreenEdge ? moved : samples.length - 1;
  const last = samples[end]!;
  let start = end;
  while (start > 0 && last.t - samples[start - 1]!.t <= RELEASE_VELOCITY_WINDOW_MS) start -= 1;
  const first = samples[start]!;
  const span = last.t - first.t;
  if (span < RELEASE_VELOCITY_MIN_SPAN_MS) return { x: 0, y: 0 };
  return { x: ((last.x - first.x) / span) * 1000, y: ((last.y - first.y) / span) * 1000 };
}

type FloatingBotThrowAxis =
  | {
      readonly kind: "overshoot";
      readonly from: number;
      readonly to: number;
      readonly v0: number;
      readonly coastSeconds: number;
      readonly startOffset: number;
      readonly outOmega: number;
      readonly peakAt: number;
      readonly peakOffset: number;
    }
  | {
      readonly kind: "spring";
      readonly from: number;
      readonly to: number;
      readonly v0: number;
    }
  | {
      readonly kind: "drift";
      readonly from: number;
      readonly to: number;
    };

/**
 * A thrown panel's flight: it keeps its release velocity past the screen edge it heads for, then
 * springs back inside the screen to `to`, where it shows as a button against `stash`.
 */
export interface FloatingBotThrow {
  readonly from: FloatingBotRect;
  readonly to: FloatingBotRect;
  readonly stash: FloatingBotStash;
  readonly seconds: number;
  readonly axisX: FloatingBotThrowAxis;
  readonly axisY: FloatingBotThrowAxis;
}

function buildOvershootAxis(
  from: number,
  to: number,
  v0: number,
  panelExtent: number,
): FloatingBotThrowAxis {
  const sign = v0 >= 0 ? 1 : -1;
  const distanceToEdge = sign * (to - from);
  const coastSeconds = distanceToEdge > 0 ? distanceToEdge / Math.abs(v0) : 0;
  const startOffset = distanceToEdge > 0 ? 0 : from - to;
  const maxPeak = panelExtent * THROW_MAX_OVERSHOOT_FACTOR;
  const outOmega =
    Math.abs(startOffset) < maxPeak
      ? Math.max(
          THROW_OVERSHOOT_OMEGA,
          Math.abs(v0) / Math.sqrt(maxPeak * maxPeak - startOffset * startOffset),
        )
      : Math.max(THROW_OVERSHOOT_OMEGA, Math.abs(v0) / 80);
  const tauPeak = Math.atan2(Math.abs(v0), outOmega * Math.abs(startOffset)) / outOmega;
  const peakOffset = sign * Math.hypot(startOffset, v0 / outOmega);
  return {
    kind: "overshoot",
    from,
    to,
    v0,
    coastSeconds,
    startOffset,
    outOmega,
    peakAt: coastSeconds + tauPeak,
    peakOffset,
  };
}

function evaluateThrowAxis(
  axis: FloatingBotThrowAxis,
  t: number,
): { readonly position: number; readonly velocity: number } {
  if (axis.kind === "overshoot") {
    if (t <= axis.coastSeconds) {
      return { position: axis.from + axis.v0 * t, velocity: axis.v0 };
    }
    if (t <= axis.peakAt) {
      const tau = t - axis.coastSeconds;
      const cos = Math.cos(axis.outOmega * tau);
      const sin = Math.sin(axis.outOmega * tau);
      return {
        position: axis.to + axis.startOffset * cos + (axis.v0 / axis.outOmega) * sin,
        velocity: -axis.startOffset * axis.outOmega * sin + axis.v0 * cos,
      };
    }
    const tau = t - axis.peakAt;
    const decay = Math.exp(-THROW_RETURN_OMEGA * tau);
    return {
      position: axis.to + axis.peakOffset * (1 + THROW_RETURN_OMEGA * tau) * decay,
      velocity: -axis.peakOffset * THROW_RETURN_OMEGA * THROW_RETURN_OMEGA * tau * decay,
    };
  }
  if (axis.kind === "spring") {
    const u0 = axis.from - axis.to;
    const decay = Math.exp(-THROW_RETURN_OMEGA * t);
    return {
      position: axis.to + (u0 + (axis.v0 + THROW_RETURN_OMEGA * u0) * t) * decay,
      velocity: (axis.v0 - THROW_RETURN_OMEGA * (axis.v0 + THROW_RETURN_OMEGA * u0) * t) * decay,
    };
  }
  const u0 = axis.from - axis.to;
  const decay = Math.exp(-THROW_LATERAL_DECAY * t);
  return {
    position: axis.to + u0 * decay,
    velocity: -THROW_LATERAL_DECAY * u0 * decay,
  };
}

function throwAxisSeconds(axis: FloatingBotThrowAxis): number {
  let t = axis.kind === "overshoot" ? axis.peakAt : 0;
  if (axis.kind !== "overshoot") {
    const initial = evaluateThrowAxis(axis, 0);
    if (
      Math.abs(initial.position - axis.to) <= THROW_LANDED_POINTS &&
      Math.abs(initial.velocity) <= THROW_LANDED_SPEED
    ) {
      return 0;
    }
  }
  while (t < 4) {
    const { position, velocity } = evaluateThrowAxis(axis, t);
    if (
      Math.abs(position - axis.to) <= THROW_LANDED_POINTS &&
      Math.abs(velocity) <= THROW_LANDED_SPEED
    ) {
      return t;
    }
    t += 0.004;
  }
  return t;
}

/**
 * Plans a thrown panel's flight from `box` at `velocity`: it flies past the outer display edge it
 * heads for (crossing seams to other displays), then returns on a critically damped spring to a
 * fully visible resting place against that edge. A release below the throw speed is no throw.
 */
export function planFloatingBotThrow(input: {
  readonly box: FloatingBotRect;
  readonly velocity: FloatingBotPoint;
  readonly activeArea: FloatingBotRect;
  readonly allAreas: ReadonlyArray<FloatingBotRect>;
}): FloatingBotThrow | null {
  const { box, velocity, activeArea } = input;
  const speed = Math.hypot(velocity.x, velocity.y);
  if (!(speed >= FLOATING_BOT_THROW_SPEED)) return null;
  const areas = input.allAreas.length > 0 ? input.allAreas : [activeArea];
  const size = { width: box.width, height: box.height };
  const startInside = { ...box, ...clampFloatingBotInsideAreas(box, size, activeArea, areas) };
  const left = Math.min(...areas.map((area) => area.x));
  const top = Math.min(...areas.map((area) => area.y));
  const right = Math.max(...areas.map((area) => area.x + area.width));
  const bottom = Math.max(...areas.map((area) => area.y + area.height));
  const reach = Math.hypot(right - left, bottom - top) + THROW_PROBE_STEP;
  const stash: { x: FloatingBotStash["x"]; y: FloatingBotStash["y"] } = { x: null, y: null };
  const flyUntilHeld = (start: FloatingBotRect, direction: FloatingBotPoint) => {
    for (let travel = THROW_PROBE_STEP; travel <= reach; travel += THROW_PROBE_STEP) {
      const free = {
        x: roundScreenPoint(start.x + direction.x * travel),
        y: roundScreenPoint(start.y + direction.y * travel),
      };
      const held = clampFloatingBotInsideAreas(free, size, activeArea, areas);
      if (held.x === free.x && held.y === free.y) continue;
      if (held.x !== free.x) stash.x = held.x < free.x ? "right" : "left";
      if (held.y !== free.y) stash.y = held.y < free.y ? "bottom" : "top";
      return { ...start, ...held };
    }
    return null;
  };
  const via = flyUntilHeld(startInside, { x: velocity.x / speed, y: velocity.y / speed });
  if (via === null) return null;
  let target = via;
  if (stash.x === null && Math.abs(velocity.x) >= FLOATING_BOT_THROW_SPEED) {
    target = flyUntilHeld(via, { x: Math.sign(velocity.x), y: 0 }) ?? via;
  } else if (stash.y === null && Math.abs(velocity.y) >= FLOATING_BOT_THROW_SPEED) {
    target = flyUntilHeld(via, { x: 0, y: Math.sign(velocity.y) }) ?? via;
  }

  const planAxis = <TWall extends "left" | "right" | "top" | "bottom">(
    coord: "x" | "y",
    vAxis: number,
    fromCoord: number,
    targetCoord: number,
    wall: TWall | null,
    panelExtent: number,
    otherLand: number,
    minWall: TWall,
    maxWall: TWall,
  ): {
    readonly axis: FloatingBotThrowAxis;
    readonly land: number;
    readonly stashWall: TWall | null;
  } => {
    if (wall !== null && vAxis !== 0 && (wall === maxWall) === vAxis > 0) {
      return {
        axis: buildOvershootAxis(fromCoord, targetCoord, vAxis, panelExtent),
        land: targetCoord,
        stashWall: wall,
      };
    }
    if (fromCoord !== targetCoord && (fromCoord - targetCoord) * vAxis > 0) {
      const outWall = fromCoord > targetCoord ? maxWall : minWall;
      return {
        axis: buildOvershootAxis(fromCoord, targetCoord, vAxis, panelExtent),
        land: targetCoord,
        stashWall: wall ?? outWall,
      };
    }
    if (wall === null) {
      const roundedDrift = roundScreenPoint(fromCoord + vAxis / THROW_LATERAL_DECAY);
      const candidate =
        coord === "x" ? { x: roundedDrift, y: otherLand } : { x: otherLand, y: roundedDrift };
      const clampedCoord = clampFloatingBotInsideAreas(candidate, size, activeArea, areas)[coord];
      if (clampedCoord === roundedDrift) {
        return {
          axis: { kind: "drift", from: fromCoord, to: roundedDrift },
          land: roundedDrift,
          stashWall: null,
        };
      }
      if (vAxis !== 0 && (roundedDrift - clampedCoord) * vAxis > 0) {
        const hitWall = clampedCoord < roundedDrift ? maxWall : minWall;
        return {
          axis: buildOvershootAxis(fromCoord, clampedCoord, vAxis, panelExtent),
          land: clampedCoord,
          stashWall: hitWall,
        };
      }
      return {
        axis: { kind: "spring", from: fromCoord, to: clampedCoord, v0: vAxis },
        land: clampedCoord,
        stashWall: null,
      };
    }
    return {
      axis: { kind: "spring", from: fromCoord, to: targetCoord, v0: vAxis },
      land: targetCoord,
      stashWall: wall,
    };
  };

  const plannedX = planAxis(
    "x",
    velocity.x,
    box.x,
    target.x,
    stash.x,
    box.width,
    target.y,
    "left",
    "right",
  );
  const plannedY = planAxis(
    "y",
    velocity.y,
    box.y,
    target.y,
    stash.y,
    box.height,
    plannedX.land,
    "top",
    "bottom",
  );
  const to = {
    ...box,
    ...clampFloatingBotInsideAreas({ x: plannedX.land, y: plannedY.land }, size, activeArea, areas),
  };
  return {
    from: box,
    to,
    stash: { x: plannedX.stashWall, y: plannedY.stashWall },
    seconds: Math.max(throwAxisSeconds(plannedX.axis), throwAxisSeconds(plannedY.axis)),
    axisX: plannedX.axis,
    axisY: plannedY.axis,
  };
}

/** Where a thrown panel is `elapsed` seconds into its flight. */
export function floatingBotThrowBoxAt(flight: FloatingBotThrow, elapsed: number): FloatingBotRect {
  if (!(elapsed < flight.seconds)) return flight.to;
  const t = Math.max(0, elapsed);
  return {
    ...flight.from,
    x: roundScreenPoint(evaluateThrowAxis(flight.axisX, t).position),
    y: roundScreenPoint(evaluateThrowAxis(flight.axisY, t).position),
  };
}

function pointInsideRect(
  localX: number,
  localY: number,
  rect: FloatingBotInteractiveRect,
  padding: number,
): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    localX >= rect.x - padding &&
    localX <= rect.x + rect.width + padding &&
    localY >= rect.y - padding &&
    localY <= rect.y + rect.height + padding
  );
}

export function isPointInsideFloatingBotFrame(
  point: FloatingBotPoint,
  windowBounds: Pick<FloatingBotRect, "x" | "y">,
  frame: Pick<FloatingBotGlassFrame, "rects" | "interactiveRect">,
  padding: number,
): boolean {
  const localX = point.x - windowBounds.x;
  const localY = point.y - windowBounds.y;
  if (
    frame.interactiveRect !== null &&
    pointInsideRect(localX, localY, frame.interactiveRect, padding)
  ) {
    return true;
  }
  for (const rect of frame.rects) {
    if (rect.opacity > 0.01 && pointInsideRect(localX, localY, rect, padding)) {
      return true;
    }
  }
  return false;
}

export function toAppKitViewRect(
  frame: Pick<FloatingBotGlassRect, "x" | "y" | "width" | "height">,
  contentHeight: number,
  isFlipped: boolean,
): FloatingBotRect {
  const width = Math.max(0, frame.width);
  const height = Math.max(0, frame.height);
  return {
    x: frame.x,
    y: isFlipped ? frame.y : contentHeight - frame.y - height,
    width,
    height,
  };
}

/**
 * Stop positions (0–1) of the feed's mask gradient, in the order the gradient runs. The colors
 * are always clear, clear, opaque, opaque, clear, clear. An unflipped layer runs bottom to top.
 */
export function floatingBotFeedMaskLocations(
  mask: FloatingBotFeedMask,
  viewHeight: number,
  isFlipped: boolean,
): ReadonlyArray<number> {
  if (!(viewHeight > 0)) return [0, 0, 0, 1, 1, 1];
  const toLocation = (y: number) => {
    const fraction = Math.min(1, Math.max(0, y / viewHeight));
    return isFlipped ? fraction : 1 - fraction;
  };
  const stops = [
    toLocation(mask.fadeInStart),
    toLocation(mask.fadeInEnd),
    toLocation(mask.fadeOutStart),
    toLocation(mask.fadeOutEnd),
  ];
  if (!isFlipped) stops.reverse();
  let previous = 0;
  const ordered = stops.map((stop) => {
    previous = Math.max(previous, stop);
    return previous;
  });
  return [0, ...ordered, 1];
}

// Sums of huge finite values overflow to Infinity, and CoreAnimation raises on such geometry.
const MAX_FRAME_COORDINATE = 1_000_000;

function parseFrameNumber(value: unknown): number | null {
  return typeof value === "number" && Math.abs(value) <= MAX_FRAME_COORDINATE ? value : null;
}

function parseInteractiveRect(raw: unknown): FloatingBotInteractiveRect | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const x = parseFrameNumber(value.x);
  const y = parseFrameNumber(value.y);
  const width = parseFrameNumber(value.width);
  const height = parseFrameNumber(value.height);
  if (x === null || y === null || width === null || height === null) return null;
  return {
    x,
    y,
    width: Math.max(0, width),
    height: Math.max(0, height),
  };
}

function parseGlassRect(raw: unknown): FloatingBotGlassRect | null {
  const base = parseInteractiveRect(raw);
  if (base === null) return null;
  const value = raw as Record<string, unknown>;
  const cornerRadius = parseFrameNumber(value.cornerRadius);
  const opacity = parseFrameNumber(value.opacity);
  if (cornerRadius === null || opacity === null) return null;
  return {
    ...base,
    cornerRadius: Math.max(0, cornerRadius),
    opacity: Math.min(1, Math.max(0, opacity)),
  };
}

function parseGlassRects(raw: unknown): ReadonlyArray<FloatingBotGlassRect> | null {
  if (!Array.isArray(raw)) return null;
  const rects: FloatingBotGlassRect[] = [];
  const limit = Math.min(raw.length, MAX_FLOATING_BOT_GLASS_RECTS);
  for (let index = 0; index < limit; index += 1) {
    const parsed = parseGlassRect(raw[index]);
    if (parsed === null) return null;
    rects.push(parsed);
  }
  return rects;
}

function parseFeedMask(raw: unknown): FloatingBotFeedMask | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const fadeInStart = parseFrameNumber(value.fadeInStart);
  const fadeInEnd = parseFrameNumber(value.fadeInEnd);
  const fadeOutStart = parseFrameNumber(value.fadeOutStart);
  const fadeOutEnd = parseFrameNumber(value.fadeOutEnd);
  if (fadeInStart === null || fadeInEnd === null || fadeOutStart === null || fadeOutEnd === null) {
    return null;
  }
  return { fadeInStart, fadeInEnd, fadeOutStart, fadeOutEnd };
}

export function parseFloatingBotGlassFrame(raw: unknown): FloatingBotGlassFrame | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.isDark !== "boolean") return null;
  const rects = parseGlassRects(value.rects);
  const feedRects = parseGlassRects(value.feedRects);
  if (rects === null || feedRects === null) return null;

  let feedMask: FloatingBotFeedMask | null = null;
  if (value.feedMask !== null && value.feedMask !== undefined) {
    feedMask = parseFeedMask(value.feedMask);
    if (feedMask === null) return null;
  }

  let interactiveRect: FloatingBotInteractiveRect | null = null;
  if (value.interactiveRect !== null && value.interactiveRect !== undefined) {
    interactiveRect = parseInteractiveRect(value.interactiveRect);
    if (interactiveRect === null) return null;
  }

  let backdrop: FloatingBotGlassFrame["backdrop"] = null;
  if (value.backdrop !== null && value.backdrop !== undefined) {
    const rect = parseInteractiveRect(value.backdrop);
    const cornerRadius = parseFrameNumber((value.backdrop as Record<string, unknown>).cornerRadius);
    if (rect === null || cornerRadius === null) return null;
    backdrop = { ...rect, cornerRadius: Math.max(0, cornerRadius) };
  }

  let fitHeight: number | null = null;
  if (value.fitHeight !== null && value.fitHeight !== undefined) {
    fitHeight = parseFrameNumber(value.fitHeight);
    if (fitHeight === null || fitHeight <= 0) return null;
  }

  let composerOnlyHeight: number | null = null;
  if (value.composerOnlyHeight !== null && value.composerOnlyHeight !== undefined) {
    composerOnlyHeight = parseFrameNumber(value.composerOnlyHeight);
    if (composerOnlyHeight === null || composerOnlyHeight <= 0) return null;
  }

  let composerOnly = false;
  if (value.composerOnly !== undefined) {
    if (typeof value.composerOnly !== "boolean") return null;
    composerOnly = value.composerOnly;
  }

  return {
    rects,
    feedRects,
    feedMask,
    interactiveRect,
    backdrop,
    fitHeight,
    composerOnlyHeight,
    composerOnly,
    isDark: value.isDark,
  };
}

interface CGRectValue {
  readonly origin: { readonly x: number; readonly y: number };
  readonly size: { readonly width: number; readonly height: number };
}

interface MacObjcRuntime {
  readonly objcGetClass: (name: string) => unknown;
  readonly objectGetClassName: (obj: unknown) => string;
  readonly sel: (name: string) => unknown;
  readonly msgSendPtr: (target: unknown, sel: unknown) => unknown;
  readonly msgSendPtr1: (target: unknown, sel: unknown, arg1: unknown) => unknown;
  readonly msgSendPtr3: (
    target: unknown,
    sel: unknown,
    arg1: unknown,
    arg2: unknown,
    arg3: unknown,
  ) => unknown;
  readonly msgSendPtrCStr: (target: unknown, sel: unknown, arg1: string) => unknown;
  readonly msgSendPtrDouble: (target: unknown, sel: unknown, arg1: number) => unknown;
  readonly msgSendPtrRect: (target: unknown, sel: unknown, rect: CGRectValue) => unknown;
  readonly msgSendPtrUInt64: (target: unknown, sel: unknown, arg1: bigint) => unknown;
  readonly msgSendPtrBytesLen: (
    target: unknown,
    sel: unknown,
    bytes: Uint8Array,
    length: bigint,
  ) => unknown;
  readonly msgSendBool: (target: unknown, sel: unknown) => boolean;
  readonly msgSendBoolPtr: (target: unknown, sel: unknown, arg1: unknown) => boolean;
  readonly msgSendDouble: (target: unknown, sel: unknown) => number;
  readonly msgSendPtrUInt64UInt64: (
    target: unknown,
    sel: unknown,
    arg1: bigint,
    arg2: bigint,
  ) => unknown;
  readonly msgSendUInt64: (target: unknown, sel: unknown) => number | bigint;
  readonly msgSendVoid: (target: unknown, sel: unknown) => void;
  readonly msgSendVoidPtr: (target: unknown, sel: unknown, arg1: unknown) => void;
  readonly msgSendVoidBool: (target: unknown, sel: unknown, arg1: boolean) => void;
  readonly msgSendVoidDouble: (target: unknown, sel: unknown, arg1: number) => void;
  readonly msgSendVoidInt64: (target: unknown, sel: unknown, arg1: number) => void;
  readonly msgSendVoidUInt64: (target: unknown, sel: unknown, arg1: bigint) => void;
  readonly msgSendVoidRect: (target: unknown, sel: unknown, rect: CGRectValue) => void;
  readonly msgSendAddSubview: (
    target: unknown,
    sel: unknown,
    view: unknown,
    place: number,
    otherView: unknown,
  ) => void;
  readonly decodeViewPointer: (handle: Buffer) => unknown;
  readonly setCursorInBackground: ((on: boolean) => void) | null;
  readonly usePlainCollectionBehaviorSetter: (nsWindow: unknown) => boolean;
}

const NS_WINDOW_ABOVE = 1;
const NS_WINDOW_BELOW = -1;
// A resized window shows its previous web frame pinned to the top-left until the new one arrives,
// so the glass keeps its distance from the top as well: NSViewMinYMargin, with NSViewWidthSizable
// for the feed container.
const NS_VIEW_TOP_PINNED = 8n;
const NS_VIEW_WIDTH_SIZABLE_TOP_PINNED = 2n | 8n;
// IgnoresCycle | FullScreenAuxiliary.
const NS_WINDOW_COLLECTION_BEHAVIOR_FLOATING = 64n | 256n;
const NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE = 2n;

/**
 * Native macOS glass and backdrop blur stay hidden when Reduce Transparency or Increase Contrast is
 * active so they never double-border behind the page's opaque high-contrast island borders.
 */
export function shouldRenderFloatingBotNativeGlass(accessibility: {
  readonly reduceTransparency: boolean;
  readonly increaseContrast: boolean;
}): boolean {
  return !accessibility.reduceTransparency && !accessibility.increaseContrast;
}

/**
 * The panel stays on the Space it was shown on; MoveToActiveSpace brings it to the Space it is shown
 * from. AppKit throws when that bit meets CanJoinAllSpaces, which Electron's panel setter adds.
 */
export function floatingBotCollectionBehavior(plainSetter: boolean): bigint {
  return plainSetter
    ? NS_WINDOW_COLLECTION_BEHAVIOR_FLOATING | NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE
    : NS_WINDOW_COLLECTION_BEHAVIOR_FLOATING;
}

const NS_VISUAL_EFFECT_MATERIAL_POPOVER = 6;
const NS_VISUAL_EFFECT_MATERIAL_HUD_WINDOW = 13;
const NS_VISUAL_EFFECT_BLENDING_BEHIND_WINDOW = 0;
const NS_VISUAL_EFFECT_STATE_ACTIVE = 1;
const NS_GLASS_EFFECT_VIEW_STYLE_REGULAR = 0;
const FLOATING_BOT_BACKDROP_ALPHA = 0.8;
const FLOATING_BOT_BACKDROP_FADE_SECONDS = 0.2;
// Chromium's choices for these `cursor-changed` types (ui/base/cocoa/cursor_utils.mm); others
// show the arrow. The frame resize cursors exist from macOS 15, with every direction (3).
const NS_CURSOR_BY_TYPE: Readonly<Record<string, string>> = {
  hand: "pointingHandCursor",
  text: "IBeamCursor",
  grab: "openHandCursor",
  grabbing: "closedHandCursor",
};
const NS_CURSOR_FRAME_RESIZE_POSITION_BY_TYPE: Readonly<Record<string, bigint>> = {
  "ns-resize": 1n,
  "ew-resize": 2n,
  "nwse-resize": 3n,
  "nesw-resize": 9n,
};
const NS_CURSOR_FRAME_RESIZE_DIRECTIONS_ALL = 3n;

let macObjcRuntimePromise: Promise<MacObjcRuntime | null> | undefined;

async function loadMacObjcRuntime(): Promise<MacObjcRuntime | null> {
  macObjcRuntimePromise ??= import("koffi")
    .then((mod) => {
      const koffi = mod.default ?? mod;
      const objc = koffi.load("/usr/lib/libobjc.A.dylib");
      koffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
      koffi.load("/System/Library/Frameworks/QuartzCore.framework/QuartzCore");

      const CGPoint = koffi.struct("T3FloatingBotCGPoint", { x: "double", y: "double" });
      const CGSize = koffi.struct("T3FloatingBotCGSize", { width: "double", height: "double" });
      koffi.struct("T3FloatingBotCGRect", { origin: CGPoint, size: CGSize });

      const objcGetClass = objc.func("void* objc_getClass(const char* name)");
      const selRegisterName = objc.func("void* sel_registerName(const char* name)");
      const selectorCache = new Map<string, unknown>();
      const sel = (name: string) => {
        let cached = selectorCache.get(name);
        if (cached === undefined) {
          cached = selRegisterName(name);
          selectorCache.set(name, cached);
        }
        return cached;
      };

      // Non-variadic typed bindings keep arm64 objc_msgSend register calling convention sound.
      const msgSendPtr = objc.func("void* objc_msgSend(void* target, void* sel)");
      const msgSendPtrCStr = objc.func(
        "void* objc_msgSend(void* target, void* sel, const char* arg1)",
      );

      // WindowServer drops the cursor an inactive app sets unless the app's connection has this
      // private property, and while it is on, any cursor this process sets shows over every app.
      const bindCursorInBackground = () => {
        try {
          const coreGraphics = koffi.load(
            "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
          );
          const mainConnectionId = coreGraphics.func("int32_t CGSMainConnectionID()");
          const setConnectionProperty = coreGraphics.func(
            "int32_t CGSSetConnectionProperty(int32_t connection, int32_t target, void* key, void* value)",
          );
          const msgSendPtrBool = objc.func(
            "void* objc_msgSend(void* target, void* sel, bool arg1)",
          );
          const alloc = (className: string) => msgSendPtr(objcGetClass(className), sel("alloc"));
          // Owned for the life of the process: an autoreleased key is freed once this task ends.
          const key = msgSendPtrCStr(
            alloc("NSString"),
            sel("initWithUTF8String:"),
            "SetsCursorInBackground",
          );
          const on = msgSendPtrBool(alloc("NSNumber"), sel("initWithBool:"), true);
          const off = msgSendPtrBool(alloc("NSNumber"), sel("initWithBool:"), false);
          if (!key || !on || !off) return null;
          const connection = mainConnectionId();
          return (enabled: boolean) => {
            setConnectionProperty(connection, connection, key, enabled ? on : off);
          };
        } catch {
          return null;
        }
      };

      const classGetInstanceMethod = objc.func(
        "void* class_getInstanceMethod(void* cls, void* name)",
      );
      const methodGetImplementation = objc.func("void* method_getImplementation(void* method)");
      const methodSetImplementation = objc.func(
        "void* method_setImplementation(void* method, void* imp)",
      );
      const objectGetClass = objc.func("void* object_getClass(void* obj)");
      const objectGetClassName = objc.func("const char* object_getClassName(void* obj)");
      const classGetSuperclass = objc.func("void* class_getSuperclass(void* cls)");
      // ElectronNSPanel adds CanJoinAllSpaces to every collection behavior it is given
      // (shell/browser/ui/cocoa/electron_ns_panel.mm). The class gets its superclass's setter back
      // for the whole process; the picture-in-picture panel asks for every Space itself.
      const usePlainCollectionBehaviorSetter = (nsWindow: unknown) => {
        const setter = sel("setCollectionBehavior:");
        const panelClass = objcGetClass("ElectronNSPanel");
        if (!panelClass) return false;
        const panelMethod = classGetInstanceMethod(panelClass, setter);
        const superMethod = classGetInstanceMethod(classGetSuperclass(panelClass), setter);
        if (!panelMethod || !superMethod) return false;
        const plainSetter = methodGetImplementation(superMethod);
        methodSetImplementation(panelMethod, plainSetter);
        // The window's own class, a KVO subclass, could still put another setter in front.
        const ownMethod = classGetInstanceMethod(objectGetClass(nsWindow), setter);
        return (
          !!ownMethod &&
          koffi.address(methodGetImplementation(ownMethod)) === koffi.address(plainSetter)
        );
      };

      return {
        objcGetClass,
        objectGetClassName,
        sel,
        msgSendPtr,
        msgSendPtr1: objc.func("void* objc_msgSend(void* target, void* sel, void* arg1)"),
        msgSendPtr3: objc.func(
          "void* objc_msgSend(void* target, void* sel, void* arg1, void* arg2, void* arg3)",
        ),
        msgSendPtrCStr,
        msgSendPtrDouble: objc.func("void* objc_msgSend(void* target, void* sel, double arg1)"),
        msgSendPtrRect: objc.func(
          "void* objc_msgSend(void* target, void* sel, T3FloatingBotCGRect rect)",
        ),
        msgSendPtrUInt64: objc.func("void* objc_msgSend(void* target, void* sel, uint64_t arg1)"),
        msgSendPtrBytesLen: objc.func(
          "void* objc_msgSend(void* target, void* sel, const uint8_t* bytes, uint64_t length)",
        ),
        msgSendBool: objc.func("bool objc_msgSend(void* target, void* sel)"),
        msgSendBoolPtr: objc.func("bool objc_msgSend(void* target, void* sel, void* arg1)"),
        msgSendDouble: objc.func("double objc_msgSend(void* target, void* sel)"),
        msgSendPtrUInt64UInt64: objc.func(
          "void* objc_msgSend(void* target, void* sel, uint64_t arg1, uint64_t arg2)",
        ),
        msgSendUInt64: objc.func("uint64_t objc_msgSend(void* target, void* sel)"),
        msgSendVoid: objc.func("void objc_msgSend(void* target, void* sel)"),
        msgSendVoidPtr: objc.func("void objc_msgSend(void* target, void* sel, void* arg1)"),
        msgSendVoidBool: objc.func("void objc_msgSend(void* target, void* sel, bool arg1)"),
        msgSendVoidDouble: objc.func("void objc_msgSend(void* target, void* sel, double arg1)"),
        msgSendVoidInt64: objc.func("void objc_msgSend(void* target, void* sel, int64_t arg1)"),
        msgSendVoidUInt64: objc.func("void objc_msgSend(void* target, void* sel, uint64_t arg1)"),
        msgSendVoidRect: objc.func(
          "void objc_msgSend(void* target, void* sel, T3FloatingBotCGRect rect)",
        ),
        msgSendAddSubview: objc.func(
          "void objc_msgSend(void* target, void* sel, void* view, int64_t place, void* otherView)",
        ),
        decodeViewPointer: (handle: Buffer) => koffi.decode(handle, "void*"),
        setCursorInBackground: bindCursorInBackground(),
        usePlainCollectionBehaviorSetter,
      } satisfies MacObjcRuntime;
    })
    .catch(() => null);
  return macObjcRuntimePromise;
}

function makeNoopGlass(kind: FloatingBotNativeGlassKind): FloatingBotNativeGlass {
  return {
    kind,
    canBridgeTopResize: false,
    updateFrame: () => {},
    beginTopResizeBridge: () => false,
    endTopResizeBridge: () => {},
    isPrimaryMouseButtonDown: () => null,
    isOnActiveSpace: () => null,
    dispose: () => {},
  };
}

/**
 * Chromium sets a cursor only in the key window, so over a panel that is not key the page's
 * cursor is shown from here. Leaving the panel, its click-through margin, and hiding or closing
 * it give the cursor back to the app below.
 */
function followPanelCursor(window: Electron.BrowserWindow, rt: MacObjcRuntime, nsWindow: unknown) {
  const setCursorInBackground = rt.setCursorInBackground;
  const nsCursorClass = rt.objcGetClass("NSCursor");
  if (!setCursorInBackground || !nsCursorClass) return;
  const nsCursorFor = (type: string): unknown => {
    const position = NS_CURSOR_FRAME_RESIZE_POSITION_BY_TYPE[type];
    if (position !== undefined) {
      const frameResize = rt.sel("frameResizeCursorFromPosition:inDirections:");
      return rt.msgSendBoolPtr(nsCursorClass, rt.sel("respondsToSelector:"), frameResize)
        ? rt.msgSendPtrUInt64UInt64(
            nsCursorClass,
            frameResize,
            position,
            NS_CURSOR_FRAME_RESIZE_DIRECTIONS_ALL,
          )
        : null;
    }
    const name = NS_CURSOR_BY_TYPE[type];
    return name === undefined ? null : rt.msgSendPtr(nsCursorClass, rt.sel(name));
  };
  let cursorType: string | null = null;
  let pointerInside = false;
  let showing = false;
  const release = (arrow: boolean) => {
    if (!showing) return;
    showing = false;
    if (arrow) {
      rt.msgSendVoid(rt.msgSendPtr(nsCursorClass, rt.sel("arrowCursor")), rt.sel("set"));
    }
    setCursorInBackground(false);
  };
  const sync = () => {
    if (window.isDestroyed()) return;
    if (window.isFocused()) {
      release(false);
      return;
    }
    const cursor = cursorType === null ? null : nsCursorFor(cursorType);
    if (
      !cursor ||
      !pointerInside ||
      !window.isVisible() ||
      rt.msgSendBool(nsWindow, rt.sel("ignoresMouseEvents"))
    ) {
      release(true);
      return;
    }
    if (!showing) {
      setCursorInBackground(true);
      showing = true;
    }
    // Set on every event, as Chromium does on every move: the active app may have replaced it.
    rt.msgSendVoid(cursor, rt.sel("set"));
  };
  window.webContents.on("cursor-changed", (_event, type) => {
    cursorType = type;
    sync();
  });
  // The page asks for a cursor only when it changes, so leaving the panel, or coming back to the
  // same cursor, asks for none.
  window.webContents.on("before-mouse-event", (_event, mouse) => {
    pointerInside = mouse.type !== "mouseLeave";
    sync();
  });
  window.on("focus", sync);
  window.on("blur", sync);
  window.on("hide", sync);
  window.once("closed", () => release(true));
}

export interface WindowsMouseRuntime {
  readonly getAsyncKeyState: (virtualKey: number) => number;
  readonly getSystemMetrics: (index: number) => number;
}

const WINDOWS_SM_SWAPBUTTON = 23;
const WINDOWS_VK_LBUTTON = 0x01;
const WINDOWS_VK_RBUTTON = 0x02;

let windowsMouseRuntimePromise: Promise<WindowsMouseRuntime | null> | undefined;

async function loadWindowsMouseRuntime(): Promise<WindowsMouseRuntime | null> {
  windowsMouseRuntimePromise ??= import("koffi")
    .then((mod) => {
      const koffi = mod.default ?? mod;
      const user32 = koffi.load("user32.dll");
      const getAsyncKeyState = user32.func("int16_t __stdcall GetAsyncKeyState(int32_t vKey)");
      const getSystemMetrics = user32.func("int32_t __stdcall GetSystemMetrics(int32_t nIndex)");
      return {
        getAsyncKeyState: (virtualKey: number) => Number(getAsyncKeyState(virtualKey)),
        getSystemMetrics: (index: number) => Number(getSystemMetrics(index)),
      } satisfies WindowsMouseRuntime;
    })
    .catch(() => null);
  return windowsMouseRuntimePromise;
}

export function createWindowsFloatingBotGlass(
  runtime: WindowsMouseRuntime | null,
): FloatingBotNativeGlass {
  if (runtime === null) return makeNoopGlass("none");
  return {
    ...makeNoopGlass("none"),
    isPrimaryMouseButtonDown: () => {
      try {
        const primaryButton =
          runtime.getSystemMetrics(WINDOWS_SM_SWAPBUTTON) !== 0
            ? WINDOWS_VK_RBUTTON
            : WINDOWS_VK_LBUTTON;
        return (runtime.getAsyncKeyState(primaryButton) & 0x8000) !== 0;
      } catch {
        return null;
      }
    },
  };
}

export interface FloatingBotRevealWindowLike {
  readonly isDestroyed: () => boolean;
  readonly isVisible: () => boolean;
  readonly setAlwaysOnTop: (flag: boolean, level?: "floating") => void;
  readonly show: () => void;
  readonly moveTop: () => void;
  readonly focus: () => void;
  readonly getNativeWindowHandle: () => Buffer;
}

export function revealFloatingBotPanel(
  panel: FloatingBotRevealWindowLike,
  platform: NodeJS.Platform,
  options?: {
    readonly activateWindowsForeground?: (handle: Buffer) => Promise<void>;
  },
): void {
  if (platform === "darwin") {
    panel.show();
    panel.focus();
    return;
  }
  // Windows and Linux can drop topmost Z-order across hide/show cycles, and Windows's foreground
  // lock can reject plain focus() when a global shortcut fires from another app.
  panel.setAlwaysOnTop(true, "floating");
  panel.show();
  panel.moveTop();
  panel.focus();
  if (platform === "win32") {
    if (options?.activateWindowsForeground) {
      void options.activateWindowsForeground(panel.getNativeWindowHandle()).catch(() => undefined);
      return;
    }
    void loadWindowsForegroundApi()
      .then((api) => {
        if (!panel.isDestroyed() && panel.isVisible()) {
          activateWindowsForegroundWithApi(panel.getNativeWindowHandle(), api);
        }
      })
      .catch(() => undefined);
  }
}

export async function attachFloatingBotNativeGlass(
  window: Electron.BrowserWindow,
  platform: NodeJS.Platform,
): Promise<FloatingBotNativeGlass> {
  if (platform === "win32") {
    void loadWindowsForegroundApi().catch(() => undefined);
    const runtime = await loadWindowsMouseRuntime();
    return createWindowsFloatingBotGlass(runtime);
  }
  if (platform !== "darwin") return makeNoopGlass("none");

  const rt = await loadMacObjcRuntime();
  if (rt === null || window.isDestroyed()) return makeNoopGlass("none");

  try {
    const contentView = rt.decodeViewPointer(window.getNativeWindowHandle());
    if (!contentView) return makeNoopGlass("none");

    const nsWindow = rt.msgSendPtr(contentView, rt.sel("window"));
    if (!nsWindow) return makeNoopGlass("none");
    followPanelCursor(window, rt, nsWindow);

    const nsColorClass = rt.objcGetClass("NSColor");
    const nsDataClass = rt.objcGetClass("NSData");
    const nsImageClass = rt.objcGetClass("NSImage");
    const nsStringClass = rt.objcGetClass("NSString");
    const nsNumberClass = rt.objcGetClass("NSNumber");
    const nsMutableArrayClass = rt.objcGetClass("NSMutableArray");
    const nsViewClass = rt.objcGetClass("NSView");
    const nsAppearanceClass = rt.objcGetClass("NSAppearance");
    const nsEventClass = rt.objcGetClass("NSEvent");
    const caLayerClass = rt.objcGetClass("CALayer");
    const caTransactionClass = rt.objcGetClass("CATransaction");
    const nsAnimationContextClass = rt.objcGetClass("NSAnimationContext");
    const nsWorkspaceClass = rt.objcGetClass("NSWorkspace");
    const caGradientLayerClass = rt.objcGetClass("CAGradientLayer");
    const glassClass = rt.objcGetClass("NSGlassEffectView");
    const visualClass = rt.objcGetClass("NSVisualEffectView");

    // Electron's `type: "panel"` already sets NSWindowStyleMaskNonactivatingPanel; mutating
    // styleMask after creation trips Electron's NativeWidgetNSWindowBridge check.
    rt.msgSendVoidBool(nsWindow, rt.sel("setHidesOnDeactivate:"), false);
    rt.msgSendVoidBool(nsWindow, rt.sel("setOpaque:"), false);
    rt.msgSendVoidBool(nsWindow, rt.sel("setHasShadow:"), false);
    rt.msgSendVoidUInt64(
      nsWindow,
      rt.sel("setCollectionBehavior:"),
      floatingBotCollectionBehavior(rt.usePlainCollectionBehaviorSetter(nsWindow)),
    );
    if (nsColorClass) {
      const clearColor = rt.msgSendPtr(nsColorClass, rt.sel("clearColor"));
      if (clearColor) rt.msgSendVoidPtr(nsWindow, rt.sel("setBackgroundColor:"), clearColor);
    }

    const viewClass = glassClass ?? visualClass;
    if (
      !viewClass ||
      !nsViewClass ||
      !nsColorClass ||
      !nsNumberClass ||
      !nsMutableArrayClass ||
      !caGradientLayerClass
    ) {
      return makeNoopGlass("none");
    }
    const kind: FloatingBotNativeGlassKind = glassClass ? "liquid" : "vibrancy";

    const zeroRect: CGRectValue = { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } };
    const isFlipped = rt.msgSendBool(contentView, rt.sel("isFlipped"));

    // The bubbles live in one container whose layer mask fades them out at the feed's edges.
    // A mask on an ancestor layer applies to the glass material and to its shadow alike.
    const feedContainer = rt.msgSendPtrRect(
      rt.msgSendPtr(nsViewClass, rt.sel("alloc")),
      rt.sel("initWithFrame:"),
      zeroRect,
    );
    if (!feedContainer) return makeNoopGlass("none");
    rt.msgSendVoidBool(feedContainer, rt.sel("setWantsLayer:"), true);
    rt.msgSendVoidUInt64(
      feedContainer,
      rt.sel("setAutoresizingMask:"),
      NS_VIEW_WIDTH_SIZABLE_TOP_PINNED,
    );
    rt.msgSendVoidBool(feedContainer, rt.sel("setHidden:"), true);
    rt.msgSendAddSubview(
      contentView,
      rt.sel("addSubview:positioned:relativeTo:"),
      feedContainer,
      NS_WINDOW_BELOW,
      null,
    );
    const feedIsFlipped = rt.msgSendBool(feedContainer, rt.sel("isFlipped"));
    // Owned here, not only by the container's layer, which AppKit is free to replace.
    const feedMaskLayer = rt.msgSendPtr(
      rt.msgSendPtr(caGradientLayerClass, rt.sel("alloc")),
      rt.sel("init"),
    );
    const releaseFeedViews = () => {
      rt.msgSendVoid(feedContainer, rt.sel("removeFromSuperview"));
      rt.msgSendVoid(feedContainer, rt.sel("release"));
      if (feedMaskLayer) rt.msgSendVoid(feedMaskLayer, rt.sel("release"));
    };
    const opaqueColor = rt.msgSendPtr(
      rt.msgSendPtr(nsColorClass, rt.sel("blackColor")),
      rt.sel("CGColor"),
    );
    const clearMaskColor = rt.msgSendPtr(
      rt.msgSendPtr(nsColorClass, rt.sel("clearColor")),
      rt.sel("CGColor"),
    );
    if (!feedMaskLayer || !opaqueColor || !clearMaskColor) {
      releaseFeedViews();
      return makeNoopGlass("none");
    }
    const maskColors = rt.msgSendPtr(nsMutableArrayClass, rt.sel("array"));
    for (const color of [
      clearMaskColor,
      clearMaskColor,
      opaqueColor,
      opaqueColor,
      clearMaskColor,
      clearMaskColor,
    ]) {
      rt.msgSendVoidPtr(maskColors, rt.sel("addObject:"), color);
    }
    rt.msgSendVoidPtr(feedMaskLayer, rt.sel("setColors:"), maskColors);

    const resolveAppearance = (isDark: boolean): unknown => {
      if (!nsAppearanceClass || !nsStringClass) return null;
      const name = rt.msgSendPtrCStr(
        nsStringClass,
        rt.sel("stringWithUTF8String:"),
        isDark ? "NSAppearanceNameDarkAqua" : "NSAppearanceNameAqua",
      );
      if (!name) return null;
      return rt.msgSendPtr1(nsAppearanceClass, rt.sel("appearanceNamed:"), name);
    };

    const createGlassView = (appearance: unknown, inFeed: boolean): unknown => {
      const allocated = rt.msgSendPtr(viewClass, rt.sel("alloc"));
      const glassView = rt.msgSendPtrRect(allocated, rt.sel("initWithFrame:"), zeroRect);
      if (!glassView) return null;

      rt.msgSendVoidBool(glassView, rt.sel("setWantsLayer:"), true);
      rt.msgSendVoidUInt64(glassView, rt.sel("setAutoresizingMask:"), NS_VIEW_TOP_PINNED);
      rt.msgSendVoidDouble(glassView, rt.sel("setAlphaValue:"), 0);
      rt.msgSendVoidBool(glassView, rt.sel("setHidden:"), true);

      if (kind === "liquid") {
        rt.msgSendVoidInt64(glassView, rt.sel("setStyle:"), NS_GLASS_EFFECT_VIEW_STYLE_REGULAR);
        rt.msgSendVoidDouble(glassView, rt.sel("setCornerRadius:"), 16);
      } else {
        rt.msgSendVoidInt64(
          glassView,
          rt.sel("setMaterial:"),
          NS_VISUAL_EFFECT_MATERIAL_HUD_WINDOW,
        );
        rt.msgSendVoidInt64(
          glassView,
          rt.sel("setBlendingMode:"),
          NS_VISUAL_EFFECT_BLENDING_BEHIND_WINDOW,
        );
        rt.msgSendVoidInt64(glassView, rt.sel("setState:"), NS_VISUAL_EFFECT_STATE_ACTIVE);
        const layer = rt.msgSendPtr(glassView, rt.sel("layer"));
        if (layer) {
          rt.msgSendVoidBool(layer, rt.sel("setMasksToBounds:"), true);
          rt.msgSendVoidDouble(layer, rt.sel("setCornerRadius:"), 16);
        }
      }

      if (appearance) {
        rt.msgSendVoidPtr(glassView, rt.sel("setAppearance:"), appearance);
      }

      if (inFeed) {
        rt.msgSendVoidPtr(feedContainer, rt.sel("addSubview:"), glassView);
      } else {
        // Chrome sits right above the feed container, which stays below the web contents.
        rt.msgSendAddSubview(
          contentView,
          rt.sel("addSubview:positioned:relativeTo:"),
          glassView,
          NS_WINDOW_ABOVE,
          feedContainer,
        );
      }
      return glassView;
    };

    const firstChromeView = createGlassView(null, false);
    if (!firstChromeView) {
      releaseFeedViews();
      return makeNoopGlass("none");
    }
    // Chromium's web compositor view sits directly inside contentView. Holding a snapshot CALayer
    // above it while hiding only that subview bridges a top-edge resize without fading the window.
    let compositorView: unknown = null;
    const contentSubviews = rt.msgSendPtr(contentView, rt.sel("subviews"));
    if (contentSubviews) {
      const subviewCount = Number(rt.msgSendUInt64(contentSubviews, rt.sel("count")));
      for (let i = 0; i < subviewCount; i += 1) {
        const subview = rt.msgSendPtrUInt64(contentSubviews, rt.sel("objectAtIndex:"), BigInt(i));
        if (subview && rt.objectGetClassName(subview) === "ViewsCompositorSuperview") {
          compositorView = subview;
          break;
        }
      }
    }
    let snapshotLayer: unknown = null;
    const contentLayer = rt.msgSendPtr(contentView, rt.sel("layer"));
    if (
      compositorView &&
      contentLayer &&
      caLayerClass &&
      nsDataClass &&
      nsImageClass &&
      caTransactionClass
    ) {
      const layer = rt.msgSendPtr(rt.msgSendPtr(caLayerClass, rt.sel("alloc")), rt.sel("init"));
      if (layer) {
        rt.msgSendVoidBool(layer, rt.sel("setHidden:"), true);
        rt.msgSendVoidDouble(layer, rt.sel("setZPosition:"), 1000);
        rt.msgSendVoidPtr(contentLayer, rt.sel("addSublayer:"), layer);
        snapshotLayer = layer;
      }
    }
    let topResizeBridged = false;
    // A plain blur, not glass, so the glass islands never sit on glass. It stays below them all.
    let backdropView: unknown = null;
    if (visualClass) {
      backdropView = rt.msgSendPtrRect(
        rt.msgSendPtr(visualClass, rt.sel("alloc")),
        rt.sel("initWithFrame:"),
        zeroRect,
      );
    }
    if (backdropView) {
      rt.msgSendVoidBool(backdropView, rt.sel("setWantsLayer:"), true);
      rt.msgSendVoidUInt64(backdropView, rt.sel("setAutoresizingMask:"), NS_VIEW_TOP_PINNED);
      rt.msgSendVoidDouble(backdropView, rt.sel("setAlphaValue:"), 0);
      rt.msgSendVoidInt64(backdropView, rt.sel("setMaterial:"), NS_VISUAL_EFFECT_MATERIAL_POPOVER);
      rt.msgSendVoidInt64(
        backdropView,
        rt.sel("setBlendingMode:"),
        NS_VISUAL_EFFECT_BLENDING_BEHIND_WINDOW,
      );
      rt.msgSendVoidInt64(backdropView, rt.sel("setState:"), NS_VISUAL_EFFECT_STATE_ACTIVE);
      const layer = rt.msgSendPtr(backdropView, rt.sel("layer"));
      if (layer) rt.msgSendVoidBool(layer, rt.sel("setMasksToBounds:"), true);
      rt.msgSendAddSubview(
        contentView,
        rt.sel("addSubview:positioned:relativeTo:"),
        backdropView,
        NS_WINDOW_BELOW,
        feedContainer,
      );
    }
    let backdropShown = false;
    const chromePool: unknown[] = [firstChromeView];
    const feedPool: unknown[] = [];

    let lastIsDark: boolean | null = null;
    let lastMaskKey = "";
    let disposed = false;

    const growPool = (pool: unknown[], needed: number, appearance: unknown, inFeed: boolean) => {
      while (pool.length < needed) {
        const created = createGlassView(appearance, inFeed);
        if (!created) break;
        pool.push(created);
      }
    };

    const applyRects = (
      pool: ReadonlyArray<unknown>,
      rects: ReadonlyArray<FloatingBotGlassRect>,
      needed: number,
      viewHeight: number,
      viewIsFlipped: boolean,
      appearance: unknown,
    ) => {
      for (let index = 0; index < pool.length; index += 1) {
        const view = pool[index]!;
        if (appearance) {
          rt.msgSendVoidPtr(view, rt.sel("setAppearance:"), appearance);
        }
        const rectInput = index < needed ? rects[index] : undefined;
        if (
          rectInput === undefined ||
          rectInput.width <= 0.5 ||
          rectInput.height <= 0.5 ||
          rectInput.opacity <= 0.005
        ) {
          rt.msgSendVoidDouble(view, rt.sel("setAlphaValue:"), 0);
          rt.msgSendVoidBool(view, rt.sel("setHidden:"), true);
          continue;
        }

        const rect = toAppKitViewRect(rectInput, viewHeight, viewIsFlipped);
        const safeRadius = Math.min(rectInput.cornerRadius, rect.width / 2, rect.height / 2);
        rt.msgSendVoidBool(view, rt.sel("setHidden:"), false);
        rt.msgSendVoidRect(view, rt.sel("setFrame:"), {
          origin: { x: rect.x, y: rect.y },
          size: { width: rect.width, height: rect.height },
        });
        rt.msgSendVoidDouble(view, rt.sel("setAlphaValue:"), rectInput.opacity);
        if (kind === "liquid") {
          rt.msgSendVoidDouble(view, rt.sel("setCornerRadius:"), safeRadius);
        } else {
          const layer = rt.msgSendPtr(view, rt.sel("layer"));
          if (layer) {
            rt.msgSendVoidBool(layer, rt.sel("setMasksToBounds:"), true);
            rt.msgSendVoidDouble(layer, rt.sel("setCornerRadius:"), safeRadius);
          }
        }
      }
    };

    const applyFeedMask = (mask: FloatingBotFeedMask, viewSize: FloatingBotViewSize) => {
      const locations = floatingBotFeedMaskLocations(mask, viewSize.height, feedIsFlipped);
      const maskKey = `${viewSize.width}x${viewSize.height}:${locations.join(",")}`;
      if (maskKey === lastMaskKey) return;
      lastMaskKey = maskKey;
      const bounds: CGRectValue = {
        origin: { x: 0, y: 0 },
        size: { width: viewSize.width, height: viewSize.height },
      };
      rt.msgSendVoidRect(feedContainer, rt.sel("setFrame:"), bounds);
      const feedLayer = rt.msgSendPtr(feedContainer, rt.sel("layer"));
      if (feedLayer) rt.msgSendVoidPtr(feedLayer, rt.sel("setMask:"), feedMaskLayer);
      rt.msgSendVoidRect(feedMaskLayer, rt.sel("setFrame:"), bounds);
      const values = rt.msgSendPtr(nsMutableArrayClass, rt.sel("array"));
      for (const location of locations) {
        rt.msgSendVoidPtr(
          values,
          rt.sel("addObject:"),
          rt.msgSendPtrDouble(nsNumberClass, rt.sel("numberWithDouble:"), location),
        );
      }
      rt.msgSendVoidPtr(feedMaskLayer, rt.sel("setLocations:"), values);
    };

    const placeBackdrop = (
      backdrop: NonNullable<FloatingBotGlassFrame["backdrop"]>,
      viewHeight: number,
    ) => {
      const rect = toAppKitViewRect(backdrop, viewHeight, isFlipped);
      rt.msgSendVoidRect(backdropView, rt.sel("setFrame:"), {
        origin: { x: rect.x, y: rect.y },
        size: { width: rect.width, height: rect.height },
      });
      const layer = rt.msgSendPtr(backdropView, rt.sel("layer"));
      if (layer) {
        const radius = Math.min(backdrop.cornerRadius, rect.width / 2, rect.height / 2);
        rt.msgSendVoidDouble(layer, rt.sel("setCornerRadius:"), radius);
      }
    };

    const sharedWorkspace = () =>
      nsWorkspaceClass ? rt.msgSendPtr(nsWorkspaceClass, rt.sel("sharedWorkspace")) : null;

    const prefersReducedMotion = () => {
      const workspace = sharedWorkspace();
      return (
        Boolean(workspace) &&
        rt.msgSendBool(workspace, rt.sel("accessibilityDisplayShouldReduceMotion"))
      );
    };

    const nativeGlassEnabled = () => {
      const workspace = sharedWorkspace();
      if (!workspace) return true;
      return shouldRenderFloatingBotNativeGlass({
        reduceTransparency: rt.msgSendBool(
          workspace,
          rt.sel("accessibilityDisplayShouldReduceTransparency"),
        ),
        increaseContrast: rt.msgSendBool(
          workspace,
          rt.sel("accessibilityDisplayShouldIncreaseContrast"),
        ),
      });
    };

    const fadeBackdrop = (show: boolean) => {
      if (show === backdropShown) return;
      backdropShown = show;
      const alpha = show ? FLOATING_BOT_BACKDROP_ALPHA : 0;
      if (!nsAnimationContextClass || prefersReducedMotion()) {
        rt.msgSendVoidDouble(backdropView, rt.sel("setAlphaValue:"), alpha);
        return;
      }
      // AppKit's animator needs the layer actions that the frame's own transaction turns off.
      rt.msgSendVoid(nsAnimationContextClass, rt.sel("beginGrouping"));
      rt.msgSendVoidDouble(
        rt.msgSendPtr(nsAnimationContextClass, rt.sel("currentContext")),
        rt.sel("setDuration:"),
        FLOATING_BOT_BACKDROP_FADE_SECONDS,
      );
      rt.msgSendVoidDouble(
        rt.msgSendPtr(backdropView, rt.sel("animator")),
        rt.sel("setAlphaValue:"),
        alpha,
      );
      rt.msgSendVoid(nsAnimationContextClass, rt.sel("endGrouping"));
    };

    const applyFrameGeometry = (
      frame: FloatingBotGlassFrame,
      viewSize: FloatingBotViewSize,
      allowNativeGlass: boolean,
    ) => {
      const appearanceChanged = frame.isDark !== lastIsDark;
      const chromeNeeded = allowNativeGlass
        ? Math.min(frame.rects.length, MAX_FLOATING_BOT_GLASS_RECTS)
        : 0;
      const feedVisible = allowNativeGlass && frame.feedMask !== null && frame.feedRects.length > 0;
      const feedNeeded = feedVisible
        ? Math.min(frame.feedRects.length, MAX_FLOATING_BOT_GLASS_RECTS)
        : 0;
      // Resolve autoreleased NSAppearance fresh within the current runloop turn rather than caching raw pointers.
      const appearance =
        appearanceChanged || chromePool.length < chromeNeeded || feedPool.length < feedNeeded
          ? resolveAppearance(frame.isDark)
          : null;
      if (appearanceChanged) {
        lastIsDark = frame.isDark;
      }

      growPool(chromePool, chromeNeeded, appearance, false);
      growPool(feedPool, feedNeeded, appearance, true);

      const changedAppearance = appearanceChanged ? appearance : null;
      applyRects(
        chromePool,
        frame.rects,
        chromeNeeded,
        viewSize.height,
        isFlipped,
        changedAppearance,
      );
      rt.msgSendVoidBool(feedContainer, rt.sel("setHidden:"), !feedVisible);
      if (frame.feedMask !== null && feedVisible) {
        applyFeedMask(frame.feedMask, viewSize);
      }
      applyRects(
        feedPool,
        frame.feedRects,
        feedNeeded,
        viewSize.height,
        feedIsFlipped,
        changedAppearance,
      );
      if (backdropView && changedAppearance) {
        rt.msgSendVoidPtr(backdropView, rt.sel("setAppearance:"), changedAppearance);
      }
      if (backdropView && allowNativeGlass && frame.backdrop !== null) {
        placeBackdrop(frame.backdrop, viewSize.height);
      }
    };

    const endTopResizeBridge = () => {
      if (!topResizeBridged || !compositorView || !snapshotLayer) return;
      topResizeBridged = false;
      if (caTransactionClass) {
        rt.msgSendVoid(caTransactionClass, rt.sel("begin"));
        rt.msgSendVoidBool(caTransactionClass, rt.sel("setDisableActions:"), true);
      }
      try {
        rt.msgSendVoidDouble(compositorView, rt.sel("setAlphaValue:"), 1);
        rt.msgSendVoidBool(snapshotLayer, rt.sel("setHidden:"), true);
        rt.msgSendVoidPtr(snapshotLayer, rt.sel("setContents:"), null);
      } finally {
        if (caTransactionClass) {
          rt.msgSendVoid(caTransactionClass, rt.sel("commit"));
        }
      }
    };

    return {
      kind,
      canBridgeTopResize: Boolean(snapshotLayer && compositorView),
      updateFrame: (frame, viewSize) => {
        if (disposed || window.isDestroyed()) return;
        const allowNativeGlass = nativeGlassEnabled();
        if (caTransactionClass) {
          rt.msgSendVoid(caTransactionClass, rt.sel("begin"));
          rt.msgSendVoidBool(caTransactionClass, rt.sel("setDisableActions:"), true);
        }
        try {
          applyFrameGeometry(frame, viewSize, allowNativeGlass);
        } finally {
          if (caTransactionClass) {
            rt.msgSendVoid(caTransactionClass, rt.sel("commit"));
          }
        }
        if (backdropView) fadeBackdrop(allowNativeGlass && frame.backdrop !== null);
      },
      beginTopResizeBridge: ({ png, applyBounds }) => {
        if (
          disposed ||
          window.isDestroyed() ||
          !snapshotLayer ||
          !compositorView ||
          !nsDataClass ||
          !nsImageClass ||
          !caTransactionClass ||
          png.length === 0
        ) {
          return false;
        }
        const nsData = rt.msgSendPtrBytesLen(
          nsDataClass,
          rt.sel("dataWithBytes:length:"),
          png,
          BigInt(png.length),
        );
        if (!nsData) return false;
        const nsImg = rt.msgSendPtr1(
          rt.msgSendPtr(nsImageClass, rt.sel("alloc")),
          rt.sel("initWithData:"),
          nsData,
        );
        if (!nsImg) return false;
        try {
          const cgImg = rt.msgSendPtr3(
            nsImg,
            rt.sel("CGImageForProposedRect:context:hints:"),
            null,
            null,
            null,
          );
          if (!cgImg) return false;
          const scale = rt.msgSendDouble(nsWindow, rt.sel("backingScaleFactor"));
          rt.msgSendVoid(caTransactionClass, rt.sel("begin"));
          rt.msgSendVoidBool(caTransactionClass, rt.sel("setDisableActions:"), true);
          try {
            rt.msgSendVoidDouble(snapshotLayer, rt.sel("setContentsScale:"), scale > 0 ? scale : 2);
            rt.msgSendVoidPtr(snapshotLayer, rt.sel("setContents:"), cgImg);
            rt.msgSendVoidBool(snapshotLayer, rt.sel("setHidden:"), false);
            rt.msgSendVoidDouble(compositorView, rt.sel("setAlphaValue:"), 0);
            topResizeBridged = true;
            const placed = applyBounds();
            rt.msgSendVoidRect(snapshotLayer, rt.sel("setFrame:"), {
              origin: { x: placed.layerFrame.x, y: placed.layerFrame.y },
              size: { width: placed.layerFrame.width, height: placed.layerFrame.height },
            });
            if (placed.shiftedFrame !== null) {
              applyFrameGeometry(placed.shiftedFrame, placed.viewSize, nativeGlassEnabled());
            }
          } finally {
            rt.msgSendVoid(caTransactionClass, rt.sel("commit"));
          }
          return true;
        } finally {
          rt.msgSendVoid(nsImg, rt.sel("release"));
        }
      },
      endTopResizeBridge,
      isPrimaryMouseButtonDown: () => {
        if (disposed || !nsEventClass) return null;
        try {
          const pressed = rt.msgSendUInt64(nsEventClass, rt.sel("pressedMouseButtons"));
          return (BigInt(pressed) & 1n) !== 0n;
        } catch {
          return null;
        }
      },
      isOnActiveSpace: () =>
        disposed ? null : rt.msgSendBool(nsWindow, rt.sel("isOnActiveSpace")),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        try {
          endTopResizeBridge();
          if (snapshotLayer) {
            rt.msgSendVoid(snapshotLayer, rt.sel("removeFromSuperlayer"));
            rt.msgSendVoid(snapshotLayer, rt.sel("release"));
          }
        } catch {
          // Window teardown may already have released native layers.
        }
        for (const view of [...chromePool, ...feedPool, feedContainer, backdropView]) {
          if (!view) continue;
          try {
            rt.msgSendVoid(view, rt.sel("removeFromSuperview"));
            rt.msgSendVoid(view, rt.sel("release"));
          } catch {
            // Window teardown may already have released native views.
          }
        }
        chromePool.length = 0;
        feedPool.length = 0;
        rt.msgSendVoid(feedMaskLayer, rt.sel("release"));
      },
    };
  } catch {
    return makeNoopGlass("none");
  }
}

const FLOATING_BOT_OPACITY_REVEAL_DELAY_MS = 17;
const FLOATING_BOT_BRIDGE_SWAP_DELAY_MS = 34;
const FLOATING_BOT_TRANSITION_TIMEOUT_MS = 300;

export interface FloatingBotPanelWindowLike {
  readonly isDestroyed: () => boolean;
  readonly isVisible: () => boolean;
  readonly isResizable: () => boolean;
  readonly setResizable: (resizable: boolean) => void;
  readonly getBounds: () => FloatingBotRect;
  readonly setBounds: (bounds: FloatingBotRect, animate?: boolean) => void;
  readonly setPosition: (x: number, y: number, animate?: boolean) => void;
  readonly setOpacity: (opacity: number) => void;
  readonly getContentSize: () => readonly number[];
  readonly capturePagePng: (rect: FloatingBotRect) => Promise<Buffer | null>;
}

export function wrapElectronFloatingBotWindow(
  panel: Electron.BrowserWindow,
): FloatingBotPanelWindowLike {
  return {
    isDestroyed: () => panel.isDestroyed(),
    isVisible: () => panel.isVisible(),
    isResizable: () => panel.isResizable(),
    setResizable: (resizable) => panel.setResizable(resizable),
    getBounds: () => panel.getBounds(),
    setBounds: (bounds, animate) => panel.setBounds(bounds, animate),
    setPosition: (x, y, animate) => panel.setPosition(x, y, animate),
    setOpacity: (opacity) => panel.setOpacity(opacity),
    getContentSize: () => panel.getContentSize(),
    capturePagePng: (rect) =>
      panel.isDestroyed()
        ? Promise.resolve(null)
        : panel.webContents
            .capturePage(rect)
            .then((image) => image.toPNG())
            .catch(() => null),
  };
}

export interface FloatingBotPlacementControllerOptions {
  readonly platform: NodeJS.Platform;
  readonly getGlass: () => FloatingBotNativeGlass | null;
  readonly sendHeadroom: (headroom: number) => void;
  readonly sendComposerOnly?: (collapsed: boolean) => void;
  readonly getDisplayArea?: (panel: FloatingBotPanelWindowLike) => FloatingBotRect;
  readonly onBoxAdjusted?: (panel: FloatingBotPanelWindowLike, landed: FloatingBotRect) => void;
  readonly scheduleAfter: (delayMs: number, fn: () => void) => void;
}

interface PendingFloatingBotPlacement {
  readonly panel: FloatingBotPanelWindowLike;
  readonly box: FloatingBotRect;
  readonly headroom: number;
  readonly onLanded?: ((landed: FloatingBotRect) => void) | undefined;
}

function applyPanelBounds(panel: FloatingBotPanelWindowLike, next: FloatingBotRect): void {
  const resizable = panel.isResizable();
  if (!resizable) panel.setResizable(true);
  panel.setBounds(next, false);
  if (!resizable) panel.setResizable(false);
}

function panelViewSize(panel: FloatingBotPanelWindowLike): FloatingBotViewSize {
  const [width = 0, height = 0] = panel.getContentSize();
  return { width, height };
}

/**
 * Owns the floating bot panel's box, headroom, short-conversation fit floor, and zero-flash
 * top-edge resize transitions so upstream `DesktopWindow.ts` stays thin.
 */
export function createFloatingBotPlacementController(
  options: FloatingBotPlacementControllerOptions,
) {
  let box: FloatingBotRect | null = null;
  let headroom = 0;
  let fitHeight: number | null = null;
  let minFitHeight: number | null = null;
  let fitHeldForStash = false;
  let composerOnlyHeight: number | null = null;
  let composerOnly = false;
  let pendingComposerOnly: boolean | null = null;
  let lastFrame: FloatingBotGlassFrame | null = null;

  let transitionMode: "none" | "bridge" | "opacity" = "none";
  let transitionHeadrooms: Set<number> | null = null;
  let transitionGeneration = 0;
  let transitionRevealScheduled = false;
  let transitionPanel: FloatingBotPanelWindowLike | null = null;

  let captureGeneration = 0;
  let capturing = false;
  let pendingPlacement: PendingFloatingBotPlacement | null = null;
  let deferredPlacement: PendingFloatingBotPlacement | null = null;
  let warmed = false;

  const syncHeadroom = (nextHeadroom: number) => {
    if (nextHeadroom === headroom) return;
    headroom = nextHeadroom;
    options.sendHeadroom(nextHeadroom);
  };

  const landBoxFromPanel = (panel: FloatingBotPanelWindowLike, appliedHeadroom: number) => {
    const placed = panel.getBounds();
    const landed: FloatingBotRect = {
      x: placed.x,
      y: placed.y + appliedHeadroom,
      width: placed.width,
      height: placed.height - appliedHeadroom,
    };
    box = landed;
    return landed;
  };

  const cancelCapture = () => {
    captureGeneration += 1;
    capturing = false;
    pendingPlacement = null;
  };

  const endTransition = () => {
    const mode = transitionMode;
    const panel = transitionPanel;
    if (mode === "none") return;
    transitionMode = "none";
    transitionHeadrooms = null;
    transitionRevealScheduled = false;
    transitionPanel = null;
    if (mode === "bridge") {
      options.getGlass()?.endTopResizeBridge();
    } else if (mode === "opacity" && panel && !panel.isDestroyed()) {
      panel.setOpacity(1);
    }
    const nextDeferred = deferredPlacement;
    deferredPlacement = null;
    if (nextDeferred && !nextDeferred.panel.isDestroyed()) {
      place(nextDeferred.panel, nextDeferred.box, nextDeferred.headroom, {
        onLanded: nextDeferred.onLanded,
      });
    }
  };

  const scheduleTransitionEnd = (delayMs: number) => {
    const generation = transitionGeneration;
    options.scheduleAfter(delayMs, () => {
      if (generation === transitionGeneration) endTransition();
    });
  };

  const placeSynchronously = (
    panel: FloatingBotPanelWindowLike,
    nextBox: FloatingBotRect,
    nextHeadroom: number,
    allowOpacityMask: boolean,
  ): FloatingBotRect => {
    const next = {
      x: nextBox.x,
      y: nextBox.y - nextHeadroom,
      width: nextBox.width,
      height: nextBox.height + nextHeadroom,
    };
    const current = panel.getBounds();
    if (current.width !== next.width || current.height !== next.height) {
      if (
        allowOpacityMask &&
        options.platform === "darwin" &&
        current.y !== next.y &&
        panel.isVisible()
      ) {
        if (transitionMode === "bridge") options.getGlass()?.endTopResizeBridge();
        if (transitionMode !== "opacity") panel.setOpacity(0);
        transitionMode = "opacity";
        transitionPanel = panel;
        transitionHeadrooms = new Set();
        transitionGeneration += 1;
        transitionRevealScheduled = false;
        scheduleTransitionEnd(FLOATING_BOT_TRANSITION_TIMEOUT_MS);
      }
      applyPanelBounds(panel, next);
    } else if (current.x !== next.x || current.y !== next.y) {
      panel.setPosition(next.x, next.y, false);
    }
    transitionHeadrooms?.add(nextHeadroom);
    syncHeadroom(nextHeadroom);
    return landBoxFromPanel(panel, nextHeadroom);
  };

  const place = (
    panel: FloatingBotPanelWindowLike,
    nextBox: FloatingBotRect,
    nextHeadroom: number,
    placeOptions?: { readonly onLanded?: ((landed: FloatingBotRect) => void) | undefined },
  ): FloatingBotRect => {
    const next = {
      x: nextBox.x,
      y: nextBox.y - nextHeadroom,
      width: nextBox.width,
      height: nextBox.height + nextHeadroom,
    };
    const current = panel.getBounds();
    const topEdgeResizesVisibleMac =
      options.platform === "darwin" &&
      panel.isVisible() &&
      (current.width !== next.width || current.height !== next.height) &&
      current.y !== next.y;

    if (capturing) {
      if (!topEdgeResizesVisibleMac) {
        cancelCapture();
        const landed = placeSynchronously(panel, nextBox, nextHeadroom, false);
        placeOptions?.onLanded?.(landed);
        return landed;
      }
      pendingPlacement = {
        panel,
        box: nextBox,
        headroom: nextHeadroom,
        onLanded: placeOptions?.onLanded,
      };
      return nextBox;
    }

    if (topEdgeResizesVisibleMac) {
      const glass = options.getGlass();
      if (transitionMode === "bridge") {
        // Wait for the active bridge to finish painting before taking a fresh capture.
        deferredPlacement = {
          panel,
          box: nextBox,
          headroom: nextHeadroom,
          onLanded: placeOptions?.onLanded,
        };
        return nextBox;
      }
      const snapshot = computeFloatingBotResizeSnapshot(current, next);
      if (glass?.canBridgeTopResize && snapshot !== null) {
        capturing = true;
        pendingPlacement = {
          panel,
          box: nextBox,
          headroom: nextHeadroom,
          onLanded: placeOptions?.onLanded,
        };
        const gen = ++captureGeneration;
        const capturedScreenX = current.x + snapshot.captureRect.x;
        const capturedScreenBottom =
          current.y + snapshot.captureRect.y + snapshot.captureRect.height;
        const capturedWidth = snapshot.captureRect.width;
        const capturedHeight = snapshot.captureRect.height;
        void panel.capturePagePng(snapshot.captureRect).then((png) => {
          if (gen !== captureGeneration) return;
          const target = pendingPlacement;
          capturing = false;
          pendingPlacement = null;
          if (!target || target.panel.isDestroyed()) return;
          if (!target.panel.isVisible()) {
            const landed = placeSynchronously(target.panel, target.box, target.headroom, false);
            target.onLanded?.(landed);
            return;
          }
          const latestCurrent = target.panel.getBounds();
          const latestNext = {
            x: target.box.x,
            y: target.box.y - target.headroom,
            width: target.box.width,
            height: target.box.height + target.headroom,
          };
          if (
            latestCurrent.width === latestNext.width &&
            latestCurrent.height === latestNext.height
          ) {
            const landed = placeSynchronously(target.panel, target.box, target.headroom, false);
            target.onLanded?.(landed);
            return;
          }
          const activeGlass = options.getGlass();
          let landed: FloatingBotRect | null = null;
          const bridged =
            png !== null &&
            activeGlass !== null &&
            activeGlass.beginTopResizeBridge({
              png,
              applyBounds: () => {
                applyPanelBounds(target.panel, latestNext);
                const placed = target.panel.getBounds();
                const deltaCssY = latestCurrent.y - placed.y;
                const viewSize = panelViewSize(target.panel);
                const shiftedFrame =
                  lastFrame === null
                    ? null
                    : shiftFloatingBotGlassFrame(lastFrame, deltaCssY, target.headroom);
                if (shiftedFrame !== null) lastFrame = shiftedFrame;
                return {
                  layerFrame: {
                    x: Math.round(capturedScreenX - placed.x),
                    y: Math.round(placed.y + placed.height - capturedScreenBottom),
                    width: capturedWidth,
                    height: capturedHeight,
                  },
                  shiftedFrame,
                  viewSize,
                };
              },
            });
          if (bridged) {
            transitionMode = "bridge";
            transitionPanel = target.panel;
            transitionHeadrooms = new Set([target.headroom]);
            transitionGeneration += 1;
            transitionRevealScheduled = false;
            scheduleTransitionEnd(FLOATING_BOT_TRANSITION_TIMEOUT_MS);
            syncHeadroom(target.headroom);
            landed = landBoxFromPanel(target.panel, target.headroom);
          } else {
            landed = placeSynchronously(target.panel, target.box, target.headroom, true);
          }
          target.onLanded?.(landed);
        });
        return nextBox;
      }
    }

    const landed = placeSynchronously(panel, nextBox, nextHeadroom, true);
    placeOptions?.onLanded?.(landed);
    return landed;
  };

  const fitHeadroomFor = (targetBox: FloatingBotViewSize): number =>
    options.platform === "darwin" || composerOnly
      ? floatingBotFitHeadroom(targetBox, fitHeight, composerOnly ? null : minFitHeight)
      : 0;

  const fitShown = (panel: FloatingBotPanelWindowLike, gestureActive: boolean) => {
    if (panel.isDestroyed() || !panel.isVisible() || box === null) return;
    if (gestureActive || capturing || deferredPlacement !== null) return;
    const nextHeadroom = fitHeadroomFor(box);
    if (nextHeadroom === headroom) return;
    const area = options.getDisplayArea?.(panel);
    const fittedBox = area
      ? floatingBotBoxForHeadroom(box, nextHeadroom, area, box.y - headroom)
      : box;
    const shifted = fittedBox !== box;
    place(panel, fittedBox, nextHeadroom, {
      onLanded: shifted ? (landed) => options.onBoxAdjusted?.(panel, landed) : undefined,
    });
  };

  return {
    getBox: () => pendingPlacement?.box ?? deferredPlacement?.box ?? box,
    getLandedBox: () => box,
    getHeadroom: () => headroom,
    getLastFrame: () => lastFrame,
    getFitHeight: () => fitHeight,
    getMinFitHeight: () => minFitHeight,
    getComposerOnly: () => composerOnly,
    getComposerOnlyHeight: () => composerOnlyHeight,
    isTransitioning: () => transitionMode !== "none" || capturing,
    fitHeadroomFor,
    draggedHeadroom: (from: FloatingBotRect, to: FloatingBotRect, area: FloatingBotRect) => {
      if (options.platform !== "darwin") return 0;
      const windowTop = from.y - headroom;
      return to.y >= windowTop ? to.y - windowTop : Math.max(0, to.y - area.y);
    },
    place,
    fitShown,
    finishResizeGesture: (
      panel: FloatingBotPanelWindowLike,
      gesture: {
        readonly kind: FloatingBotGesture;
        readonly startBox: FloatingBotRect;
        readonly restoreHeight?: number;
        readonly collapsedContentHeight?: number | null;
        readonly startedCollapsed?: boolean;
        readonly collapsed?: boolean;
        readonly moved?: boolean;
      },
      area?: FloatingBotRect,
    ): FloatingBotContentSize | null => {
      const dragged = pendingPlacement?.box ?? deferredPlacement?.box ?? box;
      if (gesture.kind === "move" || panel.isDestroyed() || dragged === null) return null;
      if (gesture.moved === false) return null;
      const resizesHeight = floatingBotGestureResizesHeight(gesture.kind);
      const activeBox = pendingPlacement?.box ?? deferredPlacement?.box ?? box;
      const activeHeadroom = pendingPlacement?.headroom ?? deferredPlacement?.headroom ?? headroom;
      const finished = finishFloatingBotResize({
        kind: gesture.kind,
        dragged,
        startBox: gesture.startBox,
        fitHeight,
        minFitHeight,
        platform: options.platform,
        ...(gesture.restoreHeight !== undefined ? { restoreHeight: gesture.restoreHeight } : {}),
        ...(gesture.collapsed !== undefined ? { collapsed: gesture.collapsed } : {}),
        ...(gesture.startedCollapsed !== undefined
          ? { startedCollapsed: gesture.startedCollapsed }
          : {}),
        wasComposerOnly: composerOnly,
        ...(gesture.collapsedContentHeight !== undefined
          ? { collapsedContentHeight: gesture.collapsedContentHeight }
          : {}),
        ...(area !== undefined ? { area, previousShownTop: dragged.y - activeHeadroom } : {}),
      });
      composerOnly = finished.composerOnly;
      fitHeight = finished.fitHeight;
      minFitHeight = finished.minFitHeight;
      const boxChanged =
        activeBox === null ||
        finished.box.x !== activeBox.x ||
        finished.box.y !== activeBox.y ||
        finished.box.width !== activeBox.width ||
        finished.box.height !== activeBox.height;
      if (boxChanged || finished.headroom !== activeHeadroom) {
        place(panel, finished.box, finished.headroom, {
          onLanded: (landed) => options.onBoxAdjusted?.(panel, landed),
        });
      }
      if (resizesHeight && gesture.collapsed !== undefined) {
        pendingComposerOnly = gesture.collapsed;
        options.sendComposerOnly?.(gesture.collapsed);
      }
      return finished.targetSize;
    },
    onFrame: (
      panel: FloatingBotPanelWindowLike,
      frame: FloatingBotGlassFrame,
      gestureActive: boolean,
    ) => {
      const viewSize = panelViewSize(panel);
      const fits =
        transitionHeadrooms !== null &&
        floatingBotFrameFitsWindow(frame, viewSize.height, transitionHeadrooms);
      // Skip stale mismatched frames while a snapshot bridge holds the aligned live glass views.
      if (transitionMode === "bridge" && !fits) return;

      lastFrame = frame;
      options.getGlass()?.updateFrame(frame, viewSize);

      if (fits && !transitionRevealScheduled) {
        transitionRevealScheduled = true;
        const delayMs =
          transitionMode === "bridge"
            ? gestureActive
              ? FLOATING_BOT_OPACITY_REVEAL_DELAY_MS
              : FLOATING_BOT_BRIDGE_SWAP_DELAY_MS
            : FLOATING_BOT_OPACITY_REVEAL_DELAY_MS;
        scheduleTransitionEnd(delayMs);
      }
      // A closing panel's empty frames keep the height its next show starts from.
      if (frame.interactiveRect !== null) {
        if (frame.fitHeight === null) fitHeldForStash = false;
        composerOnlyHeight = frame.composerOnlyHeight;
        const staleComposerOnly =
          pendingComposerOnly !== null && frame.composerOnly !== pendingComposerOnly;
        if (pendingComposerOnly === frame.composerOnly) {
          pendingComposerOnly = null;
        }
        if (!staleComposerOnly) {
          if (frame.composerOnly !== composerOnly) minFitHeight = null;
          composerOnly = frame.composerOnly;
          if (!fitHeldForStash) {
            fitHeight = frame.fitHeight;
            fitShown(panel, gestureActive);
          }
        }
      }
    },
    warmUp: (panel: FloatingBotPanelWindowLike) => {
      if (options.platform !== "darwin" || warmed || panel.isDestroyed()) return;
      warmed = true;
      void panel.capturePagePng({ x: 0, y: 0, width: 1, height: 1 });
    },
    beginGesture: () => {
      fitHeldForStash = false;
      pendingComposerOnly = null;
      cancelCapture();
      deferredPlacement = null;
      if (transitionMode === "bridge") endTransition();
    },
    holdForThrow: () => {
      fitHeldForStash = true;
      minFitHeight = null;
    },
    releaseStashHold: () => {
      fitHeldForStash = false;
    },
    clearManualFitFloor: () => {
      minFitHeight = null;
    },
    cancelTransitionForQuit: () => {
      cancelCapture();
      deferredPlacement = null;
      transitionGeneration += 1;
      transitionHeadrooms = null;
      transitionRevealScheduled = false;
      if (transitionMode === "bridge") options.getGlass()?.endTopResizeBridge();
      transitionMode = "none";
      transitionPanel = null;
    },
    resetForNewWindow: (initialBounds: FloatingBotRect) => {
      cancelCapture();
      deferredPlacement = null;
      endTransition();
      box = initialBounds;
      headroom = 0;
      fitHeight = null;
      minFitHeight = null;
      fitHeldForStash = false;
      composerOnlyHeight = null;
      composerOnly = false;
      pendingComposerOnly = null;
      lastFrame = null;
      warmed = false;
    },
    resetOnHide: () => {
      cancelCapture();
      deferredPlacement = null;
      fitHeldForStash = false;
      minFitHeight = null;
      pendingComposerOnly = null;
      endTransition();
    },
    resetOnClosed: () => {
      cancelCapture();
      deferredPlacement = null;
      endTransition();
      box = null;
      headroom = 0;
      minFitHeight = null;
      composerOnlyHeight = null;
      composerOnly = false;
      pendingComposerOnly = null;
      lastFrame = null;
      warmed = false;
    },
  };
}
