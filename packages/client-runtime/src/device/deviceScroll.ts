// @effect-diagnostics globalTimers:off - Runs in wheel handlers and the stream transport, outside an Effect runtime.

interface Point {
  readonly x: number;
  readonly y: number;
}

/** A scroll at a 0..1 point in the displayed frame, with deltas as fractions of the frame. */
export interface DeviceScroll {
  readonly dx: number;
  readonly dy: number;
  readonly x: number;
  readonly y: number;
}

/** Browser wheel units vary by device; this measures a wheel in fractions of the frame. */
export function deviceWheelScroll(input: {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly width: number;
  readonly height: number;
  readonly x: number;
  readonly y: number;
}): DeviceScroll | null {
  const { deltaX, deltaY, deltaMode, width, height } = input;
  if (![deltaX, deltaY, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
    return null;
  if (deltaMode !== 0 && deltaMode !== 1 && deltaMode !== 2) return null;
  if (deltaX === 0 && deltaY === 0) return null;
  const pixels = (delta: number, page: number) =>
    deltaMode === 1 ? delta * 16 : deltaMode === 2 ? delta * page : delta;
  const unit = (value: number) => Math.min(1, Math.max(0, value));
  return {
    dx: pixels(deltaX, width) / width,
    dy: pixels(deltaY, height) / height,
    x: unit(input.x),
    y: unit(input.y),
  };
}

// Devices play a scroll as a finger drag, so one that moves less than the touch slop (about 1% of a
// phone screen) lands as a tap. Scrolls start only past this distance.
const PRESS_AFTER = 0.02;
const EDGE = 0.05;
const LIFT_AFTER_MS = 120;

/**
 * Holds back the start of a scroll until it travels past the touch slop, for devices that play
 * scroll input as a finger drag. Once started, every scroll passes until scrolling goes quiet.
 */
export function createScrollSlop(send: (scroll: DeviceScroll) => void) {
  let pending: DeviceScroll | null = null;
  let started = false;
  let quiet: ReturnType<typeof setTimeout> | null = null;
  const reset = () => {
    if (quiet) clearTimeout(quiet);
    quiet = null;
    pending = null;
    started = false;
  };
  return {
    scroll(scroll: DeviceScroll) {
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(reset, LIFT_AFTER_MS);
      if (started) return send(scroll);
      pending = pending
        ? { ...pending, dx: pending.dx + scroll.dx, dy: pending.dy + scroll.dy }
        : scroll;
      if (Math.hypot(pending.dx, pending.dy) < PRESS_AFTER) return;
      started = true;
      send(pending);
      pending = null;
    },
    cancel: reset,
  };
}

const inside = (value: number) => Math.min(0.8, Math.max(0.2, value));
// The share of a move along one axis that fits before the edge.
const room = (at: number, by: number) =>
  by < 0 ? (at - EDGE) / -by : by > 0 ? (1 - EDGE - at) / by : Infinity;

/**
 * Plays scrolls as a finger drag in the opposite direction, for devices with no scroll input.
 * The finger lifts once scrolling goes quiet. A move that reaches an edge lifts there and goes on
 * from a fresh press, so no part of a scroll is dropped.
 */
export function createWheelDrag(touch: (phase: "down" | "move" | "up", point: Point) => void) {
  let drag: { start: Point; point: Point; pressed: boolean } | null = null;
  let lift: ReturnType<typeof setTimeout> | null = null;
  const release = () => {
    if (lift) clearTimeout(lift);
    lift = null;
    if (drag?.pressed) touch("up", drag.point);
    drag = null;
  };
  const moveTo = (current: NonNullable<typeof drag>, next: Point) => {
    current.point = next;
    if (!current.pressed) {
      if (Math.hypot(next.x - current.start.x, next.y - current.start.y) < PRESS_AFTER) return;
      current.pressed = true;
      touch("down", current.start);
    }
    touch("move", next);
  };
  return {
    scroll({ dx, dy, x, y }: DeviceScroll) {
      const start = drag?.start ?? { x: inside(x), y: inside(y) };
      let current = drag ?? { start, point: start, pressed: false };
      drag = current;
      let rest = { x: -dx, y: -dy };
      for (;;) {
        const share = Math.min(1, room(current.point.x, rest.x), room(current.point.y, rest.y));
        moveTo(current, {
          x: current.point.x + rest.x * share,
          y: current.point.y + rest.y * share,
        });
        if (share === 1) break;
        rest = { x: rest.x * (1 - share), y: rest.y * (1 - share) };
        release();
        current = { start, point: start, pressed: false };
        drag = current;
      }
      if (lift) clearTimeout(lift);
      lift = setTimeout(release, LIFT_AFTER_MS);
    },
    cancel: release,
  };
}
