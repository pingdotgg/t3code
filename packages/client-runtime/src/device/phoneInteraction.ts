// @effect-diagnostics globalTimers:off - Gesture timing runs in canvas input handlers, outside an Effect runtime.
interface Point {
  readonly x: number;
  readonly y: number;
}

export type PhoneNavigation =
  | { readonly type: "orbit"; readonly x: number; readonly y: number }
  | { readonly type: "zoom"; readonly delta: number };

/** Browser wheel units vary by device. */
export function phoneWheelNavigation(input: {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly ctrlKey: boolean;
  readonly width: number;
  readonly height: number;
}): PhoneNavigation | null {
  const { deltaX, deltaY, deltaMode, ctrlKey, width, height } = input;
  if (![deltaX, deltaY, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
    return null;
  if (deltaMode !== 0 && deltaMode !== 1 && deltaMode !== 2) return null;
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? height : 1;
  const clamp = (value: number, limit: number) => Math.min(limit, Math.max(-limit, value));
  if (ctrlKey) return { type: "zoom", delta: clamp(-deltaY * unit * 0.01, 1) };
  return {
    type: "orbit",
    x: clamp((-deltaX * unit) / width, 0.25),
    y: clamp((-deltaY * unit) / height, 0.25),
  };
}

const FINGER_HOLD_MS = 120;
const FINGER_SLOP_OF_VIEWPORT = 0.01;

type Gesture =
  | {
      readonly kind: "touch";
      readonly id: number;
      readonly finger: boolean;
      readonly start: Point;
      readonly startScreen: Point;
      last: Point;
      screen: Point;
      pressed: boolean;
      hold: ReturnType<typeof setTimeout> | null;
    }
  | { readonly kind: "orbit"; readonly id: number; readonly finger: boolean; last: Point }
  | { readonly kind: "fingers"; readonly points: Map<number, Point> };
type TouchGesture = Extract<Gesture, { kind: "touch" }>;

const centroid = (points: ReadonlyMap<number, Point>): Point => {
  let x = 0;
  let y = 0;
  for (const point of points.values()) {
    x += point.x;
    y += point.y;
  }
  return { x: x / points.size, y: y / points.size };
};

/**
 * One gesture at a time over a 3D device: a touch on its screen, a single-pointer orbit, or a
 * multi-finger orbit that lasts until the last finger lifts. Mouse input reaches the device
 * immediately; `finger` input waits briefly so a second finger can claim the gesture.
 */
export function createPhoneInteraction(options: {
  readonly screenPoint: (point: Point, captured: boolean) => Point | null;
  readonly touch: (phase: "begin" | "move" | "end", point: Point) => void;
  readonly orbit: (deltaX: number, deltaY: number) => void;
  readonly zoomBy: (logDelta: number) => void;
  readonly onInteractionActive?: (active: boolean, mode: "touch" | "orbit") => void;
}) {
  let active: Gesture | null = null;
  const press = (gesture: TouchGesture) => {
    if (gesture.hold) clearTimeout(gesture.hold);
    gesture.hold = null;
    if (gesture.pressed) return;
    gesture.pressed = true;
    options.touch("begin", gesture.startScreen);
    const { screen, startScreen } = gesture;
    if (screen.x !== startScreen.x || screen.y !== startScreen.y) options.touch("move", screen);
  };
  const finish = (how: "end" | "cancel") => {
    const gesture = active;
    if (!gesture) return;
    active = null;
    if (gesture.kind === "touch") {
      if (how === "end") press(gesture);
      else if (gesture.hold) clearTimeout(gesture.hold);
      if (gesture.pressed) options.touch("end", gesture.screen);
    }
    options.onInteractionActive?.(false, gesture.kind === "touch" ? "touch" : "orbit");
  };
  const release = (id: number, how: "end" | "cancel") => {
    if (active?.kind !== "fingers") {
      if (active?.id === id) finish(how);
      return;
    }
    if (active.points.delete(id) && active.points.size === 0) finish(how);
  };
  return {
    navigate(gesture: PhoneNavigation) {
      // Moving the camera during a captured device touch would change its projected coordinates.
      if (active) return false;
      if (gesture.type === "zoom") options.zoomBy(gesture.delta);
      else options.orbit(gesture.x, gesture.y);
      return true;
    },
    endWheel() {
      if (!active) options.onInteractionActive?.(false, "orbit");
    },
    begin(
      id: number,
      point: Point,
      input: { readonly forceOrbit?: boolean; readonly finger?: boolean } = {},
    ) {
      const finger = input.finger ?? false;
      if (active?.kind === "fingers") {
        if (!finger || active.points.has(id)) return false;
        active.points.set(id, point);
        return true;
      }
      if (active) {
        if (!finger || !active.finger || active.id === id) return false;
        const first = active;
        finish("cancel");
        active = {
          kind: "fingers",
          points: new Map([
            [first.id, first.last],
            [id, point],
          ]),
        };
        options.onInteractionActive?.(true, "orbit");
        return true;
      }
      const screen = input.forceOrbit ? null : options.screenPoint(point, false);
      if (!screen) {
        active = { kind: "orbit", id, finger, last: point };
        options.onInteractionActive?.(true, "orbit");
        return true;
      }
      const gesture: TouchGesture = {
        kind: "touch",
        id,
        finger,
        start: point,
        startScreen: screen,
        last: point,
        screen,
        pressed: false,
        hold: null,
      };
      active = gesture;
      options.onInteractionActive?.(true, "touch");
      if (finger) gesture.hold = setTimeout(() => press(gesture), FINGER_HOLD_MS);
      else press(gesture);
      return true;
    },
    move(id: number, point: Point) {
      if (active?.kind === "fingers") {
        if (!active.points.has(id)) return;
        const before = centroid(active.points);
        active.points.set(id, point);
        const after = centroid(active.points);
        options.orbit(after.x - before.x, after.y - before.y);
        return;
      }
      if (active?.id !== id) return;
      if (active.kind === "touch") {
        const screen = options.screenPoint(point, true);
        if (screen) active.screen = screen;
        if (active.pressed) {
          if (screen) options.touch("move", screen);
        } else if (
          Math.hypot(point.x - active.start.x, point.y - active.start.y) > FINGER_SLOP_OF_VIEWPORT
        ) {
          press(active);
        }
      } else {
        options.orbit(point.x - active.last.x, point.y - active.last.y);
      }
      active.last = point;
    },
    end(id: number) {
      release(id, "end");
    },
    /** One pointer, or with no id the whole gesture, was cancelled. */
    cancel(id?: number) {
      if (id === undefined) finish("cancel");
      else release(id, "cancel");
    },
  };
}
