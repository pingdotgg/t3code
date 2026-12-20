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

export const FLOATING_BOT_BOTTOM_MARGIN = 12;
export const DEFAULT_FLOATING_BOT_ACCELERATOR = "Alt+`";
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
  readonly updateFrame: (frame: FloatingBotGlassFrame, viewSize: FloatingBotViewSize) => void;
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
    x: Math.round(Math.min(Math.max(position.x, minX), maxX)),
    y: Math.round(Math.min(Math.max(position.y, minY), maxY)),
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
 */
export function floatingBotFitHeadroom(box: FloatingBotViewSize, fitHeight: number | null): number {
  if (fitHeight === null) return 0;
  const cut = box.height - INSET_HEIGHT - Math.ceil(fitHeight);
  return cut > 0 ? -cut : 0;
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
 * Shifts `box` into `area` only when showing it with `headroom` would reach past `area`'s borders
 * — for example, a composer-only bar moved right under the menu bar that now unfolds downward.
 */
export function floatingBotBoxForHeadroom(
  box: FloatingBotRect,
  headroom: number,
  area: FloatingBotRect,
): FloatingBotRect {
  const clamped = clampFloatingBotPosition(
    { x: box.x, y: box.y - headroom },
    { width: box.width, height: Math.max(1, box.height + headroom) },
    area,
  );
  const nextY = clamped.y + headroom;
  if (clamped.x === box.x && nextY === box.y) return box;
  return { ...box, x: clamped.x, y: nextY };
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
 * Resizes the panel for the height toggle. Growing extends upward from the composer when there is
 * room, downward when the panel sits near the menu bar, and otherwise takes the space the screen
 * has. Shrinking returns to `collapsedY`, the top the panel had before it grew, so an expansion
 * the screen squeezed does not leave the panel where the screen pushed it.
 */
export function computeFloatingBotResizedBounds(
  currentBounds: FloatingBotRect,
  content: FloatingBotContentSize,
  area: FloatingBotRect,
  collapsedY: number | null = null,
): FloatingBotRect {
  const { width, height } = floatingBotPanelSize(content, area);
  const delta = height - currentBounds.height;
  const areaBottom = area.y + area.height;
  const topGap = Math.max(0, currentBounds.y - area.y);
  const bottomGap = Math.max(0, areaBottom - (currentBounds.y + currentBounds.height));
  const nearerTop = topGap <= bottomGap;

  let desiredY = currentBounds.y;
  if (delta > 0) {
    if (currentBounds.y - delta >= area.y) {
      desiredY = currentBounds.y - delta;
    } else if (currentBounds.y + height > areaBottom) {
      desiredY = nearerTop ? area.y : areaBottom - height;
    }
  } else if (delta < 0) {
    desiredY = collapsedY ?? (nearerTop ? currentBounds.y : currentBounds.y - delta);
  }

  const clamped = clampFloatingBotPosition(
    { x: currentBounds.x, y: desiredY },
    { width, height },
    area,
  );
  return { x: clamped.x, y: clamped.y, width, height };
}

export function computeFloatingBotDraggedPosition(
  startCursor: FloatingBotPoint,
  currentCursor: FloatingBotPoint,
  startBounds: FloatingBotRect,
  activeArea: FloatingBotRect,
  allAreas: ReadonlyArray<FloatingBotRect> = [activeArea],
): FloatingBotPoint {
  const areas = allAreas.length > 0 ? allAreas : [activeArea];
  let minX = areas[0]!.x;
  let maxRight = areas[0]!.x + areas[0]!.width;
  for (const area of areas) {
    if (area.x < minX) minX = area.x;
    const right = area.x + area.width;
    if (right > maxRight) maxRight = right;
  }
  const maxX = Math.max(minX, maxRight - startBounds.width);
  const rawX = startBounds.x + (currentCursor.x - startCursor.x);
  const clampedX = Math.round(Math.min(Math.max(rawX, minX), maxX));

  const overlapping = areas.filter(
    (area) => area.x < clampedX + startBounds.width && area.x + area.width > clampedX,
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
  const maxY = Math.max(minY, bottomMostY - startBounds.height);
  const rawY = startBounds.y + (currentCursor.y - startCursor.y);
  return {
    x: clampedX,
    y: Math.round(Math.min(Math.max(rawY, minY), maxY)),
  };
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
const THROW_RESPONSE_SECONDS = 0.35;
/** A flight this close to its end has landed. */
const THROW_LANDED_POINTS = 1;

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

/** A thrown panel's flight to the screen edge it heads for, where it shows as a button. */
export interface FloatingBotThrow {
  readonly from: FloatingBotRect;
  /** Where the flight turns to slide along the edge it met, or `to` when it does not slide. */
  readonly via: FloatingBotRect;
  readonly to: FloatingBotRect;
  readonly stash: FloatingBotStash;
  readonly seconds: number;
  /** The release speed in points per second, which the flight leaves with. */
  readonly startSpeed: number;
  /** The path's length in points, through `via`. */
  readonly distance: number;
}

const THROW_OMEGA = (2 * Math.PI) / THROW_RESPONSE_SECONDS;

/**
 * How far along its path a thrown panel is: a critically damped spring toward the path's end that
 * leaves at the release speed. A spring that would pass the end has met the screen's edge there.
 */
function floatingBotThrowTravel(distance: number, startSpeed: number, t: number): number {
  const offset =
    (-distance + (startSpeed - THROW_OMEGA * distance) * t) * Math.exp(-THROW_OMEGA * t);
  return Math.min(distance, distance + offset);
}

function floatingBotThrowSeconds(distance: number, startSpeed: number): number {
  let t = 0;
  while (distance - floatingBotThrowTravel(distance, startSpeed, t) > THROW_LANDED_POINTS) {
    t += 0.004;
  }
  return t;
}

/**
 * Where a panel released at `velocity` lands: where the drag's own limits first hold it on its
 * path, across seams to other screens. If its speed along the edge it met is still a throw's, it
 * slides along that edge into the corner. A release below the throw speed is no throw.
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
  const left = Math.min(...areas.map((area) => area.x));
  const top = Math.min(...areas.map((area) => area.y));
  const right = Math.max(...areas.map((area) => area.x + area.width));
  const bottom = Math.max(...areas.map((area) => area.y + area.height));
  const reach = Math.hypot(right - left, bottom - top) + THROW_PROBE_STEP;
  const origin = { x: 0, y: 0 };
  const stash: { x: FloatingBotStash["x"]; y: FloatingBotStash["y"] } = { x: null, y: null };
  // Moves the box from `start` along `direction` until the drag's limits first hold it.
  const flyUntilHeld = (start: FloatingBotRect, direction: FloatingBotPoint) => {
    for (let travel = THROW_PROBE_STEP; travel <= reach; travel += THROW_PROBE_STEP) {
      const shift = { x: direction.x * travel, y: direction.y * travel };
      const free = { x: Math.round(start.x + shift.x), y: Math.round(start.y + shift.y) };
      const held = computeFloatingBotDraggedPosition(origin, shift, start, activeArea, areas);
      if (held.x === free.x && held.y === free.y) continue;
      if (held.x !== free.x) stash.x = held.x < free.x ? "right" : "left";
      if (held.y !== free.y) stash.y = held.y < free.y ? "bottom" : "top";
      return { ...start, ...held };
    }
    return null;
  };
  const via = flyUntilHeld(box, { x: velocity.x / speed, y: velocity.y / speed });
  if (via === null) return null;
  let to = via;
  let slideSpeed = speed;
  if (stash.x === null && Math.abs(velocity.x) >= FLOATING_BOT_THROW_SPEED) {
    to = flyUntilHeld(via, { x: Math.sign(velocity.x), y: 0 }) ?? via;
    slideSpeed = Math.abs(velocity.x);
  } else if (stash.y === null && Math.abs(velocity.y) >= FLOATING_BOT_THROW_SPEED) {
    to = flyUntilHeld(via, { x: 0, y: Math.sign(velocity.y) }) ?? via;
    slideSpeed = Math.abs(velocity.y);
  }
  const toWall = Math.hypot(via.x - box.x, via.y - box.y);
  const distance = toWall + Math.hypot(to.x - via.x, to.y - via.y);
  // A panel already against the edge loses the speed into it and slides with the rest. Rounding
  // can leave a first leg of a few points to that edge.
  const startSpeed = toWall > 2 * THROW_PROBE_STEP ? speed : slideSpeed;
  return {
    from: box,
    via,
    to,
    stash,
    seconds: floatingBotThrowSeconds(distance, startSpeed),
    startSpeed,
    distance,
  };
}

/** Where a thrown panel is `elapsed` seconds into its flight. */
export function floatingBotThrowBoxAt(flight: FloatingBotThrow, elapsed: number): FloatingBotRect {
  const { from, via, to } = flight;
  if (!(elapsed < flight.seconds)) return to;
  const travel = floatingBotThrowTravel(flight.distance, flight.startSpeed, Math.max(0, elapsed));
  const toWall = Math.hypot(via.x - from.x, via.y - from.y);
  const [start, end, along] =
    travel < toWall
      ? [from, via, travel / toWall]
      : [via, to, Math.min(1, (travel - toWall) / Math.hypot(to.x - via.x, to.y - via.y))];
  return {
    ...from,
    x: Math.round(start.x + (end.x - start.x) * along),
    y: Math.round(start.y + (end.y - start.y) * along),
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
  readonly sel: (name: string) => unknown;
  readonly msgSendPtr: (target: unknown, sel: unknown) => unknown;
  readonly msgSendPtr1: (target: unknown, sel: unknown, arg1: unknown) => unknown;
  readonly msgSendPtrCStr: (target: unknown, sel: unknown, arg1: string) => unknown;
  readonly msgSendPtrDouble: (target: unknown, sel: unknown, arg1: number) => unknown;
  readonly msgSendPtrRect: (target: unknown, sel: unknown, rect: CGRectValue) => unknown;
  readonly msgSendBool: (target: unknown, sel: unknown) => boolean;
  readonly msgSendBoolPtr: (target: unknown, sel: unknown, arg1: unknown) => boolean;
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
        sel,
        msgSendPtr,
        msgSendPtr1: objc.func("void* objc_msgSend(void* target, void* sel, void* arg1)"),
        msgSendPtrCStr,
        msgSendPtrDouble: objc.func("void* objc_msgSend(void* target, void* sel, double arg1)"),
        msgSendPtrRect: objc.func(
          "void* objc_msgSend(void* target, void* sel, T3FloatingBotCGRect rect)",
        ),
        msgSendBool: objc.func("bool objc_msgSend(void* target, void* sel)"),
        msgSendBoolPtr: objc.func("bool objc_msgSend(void* target, void* sel, void* arg1)"),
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
    updateFrame: () => {},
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

export async function attachFloatingBotNativeGlass(
  window: Electron.BrowserWindow,
  platform: NodeJS.Platform,
): Promise<FloatingBotNativeGlass> {
  if (platform === "win32") return makeNoopGlass("acrylic");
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
    const nsStringClass = rt.objcGetClass("NSString");
    const nsNumberClass = rt.objcGetClass("NSNumber");
    const nsMutableArrayClass = rt.objcGetClass("NSMutableArray");
    const nsViewClass = rt.objcGetClass("NSView");
    const nsAppearanceClass = rt.objcGetClass("NSAppearance");
    const nsEventClass = rt.objcGetClass("NSEvent");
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

    const prefersReducedMotion = () =>
      rt.msgSendBool(
        rt.msgSendPtr(nsWorkspaceClass, rt.sel("sharedWorkspace")),
        rt.sel("accessibilityDisplayShouldReduceMotion"),
      );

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

    return {
      kind,
      updateFrame: (frame, viewSize) => {
        if (disposed || window.isDestroyed()) return;
        const appearanceChanged = frame.isDark !== lastIsDark;
        const chromeNeeded = Math.min(frame.rects.length, MAX_FLOATING_BOT_GLASS_RECTS);
        const feedVisible = frame.feedMask !== null && frame.feedRects.length > 0;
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

        if (caTransactionClass) {
          rt.msgSendVoid(caTransactionClass, rt.sel("begin"));
          rt.msgSendVoidBool(caTransactionClass, rt.sel("setDisableActions:"), true);
        }

        try {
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
          if (backdropView && frame.backdrop !== null) {
            placeBackdrop(frame.backdrop, viewSize.height);
          }
        } finally {
          if (caTransactionClass) {
            rt.msgSendVoid(caTransactionClass, rt.sel("commit"));
          }
        }
        if (backdropView) fadeBackdrop(frame.backdrop !== null);
      },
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
