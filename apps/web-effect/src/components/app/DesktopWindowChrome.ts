import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ArrowLeft, ArrowRight } from "lucide";

import { DesktopBridgeRef } from "../../lib/desktop.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { LucideIcon } from "../../ui/index.ts";
import { applyTrafficLightInset, windowChrome } from "./desktopShell.ts";
import { QuitHoldOverlay } from "./QuitHoldOverlay.ts";

const HistoryDirection = Schema.Literals(["back", "forward"]);
type HistoryDirection = typeof HistoryDirection.Type;

const Bounds = Schema.Struct({
  left: Schema.Number,
  top: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
type Bounds = typeof Bounds.Type;

const SwipeIndicator = Schema.Struct({
  direction: HistoryDirection,
  progress: Schema.Number,
  y: Schema.Number,
  bounds: Bounds,
  tracking: Schema.Boolean,
});
type SwipeIndicator = typeof SwipeIndicator.Type;

const Message = UiSchema.TaggedEnum({
  ChangedSwipe: { swipe: SwipeIndicator },
  HidSwipe: {},
  Swiped: { direction: HistoryDirection },
});
type Message = typeof Message.Type;

export const DesktopWindowChromeEvents = UiSchema.TaggedEnum({
  RequestedHistory: { direction: HistoryDirection },
});

const SWIPE_TRIGGER_DISTANCE = 120;
// Movement needed before the gesture picks an axis; first events are often diagonal.
const SWIPE_AXIS_LOCK_DISTANCE = 8;
// Vertical scrolls drift sideways, so a swipe's horizontal travel must clearly dominate once
// it has moved far enough for its direction to be more than noise.
const SWIPE_HORIZONTAL_DOMINANCE = 2;
const SWIPE_DOMINANCE_DISTANCE = 30;
const MOMENTUM_SAMPLE_SIZE = 5;
const WHEEL_NOTCH_DELTA = 120;

type Gesture =
  | {
      kind: "pending";
      path: EventTarget[];
      y: number;
      sumX: number;
      sumY: number;
      notchesOnly: boolean;
    }
  | {
      kind: "tracking";
      /** Every event so far moved by whole mouse wheel notches: a tilt wheel, not a swipe. */
      notchesOnly: boolean;
      direction: HistoryDirection;
      distance: number;
      deltas: number[];
      travelX: number;
      travelY: number;
      y: number;
      bounds: Bounds;
    }
  // Not a swipe, or one already decided: the rest of its events are ignored.
  | { kind: "ignored" };

interface NavigationLike {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

const canNavigate = (direction: HistoryDirection) => {
  const navigation = (window as Window & { navigation?: NavigationLike }).navigation;
  if (navigation === undefined) return true;
  return direction === "back" ? navigation.canGoBack : navigation.canGoForward;
};

function mainContentBounds(): Bounds {
  const main = document.querySelector("[data-app-main]");
  if (!main) return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const { left, top, width, height } = main.getBoundingClientRect();
  return { left, top, width, height };
}

// Electron cannot tell a wheel from a trackpad, but Chromium's legacy wheelDelta counts wheel
// notches in multiples of 120, divided by page zoom and truncated (99 for one notch at 120%).
// A trackpad's pixel deltas can land on a multiple too, but a whole swipe rarely stays on them.
function isMouseWheelNotch(event: WheelEvent, zoomFactor: number): boolean {
  const { wheelDeltaX = 0, wheelDeltaY = 0 } = event as WheelEvent & {
    wheelDeltaX?: number;
    wheelDeltaY?: number;
  };
  const notchDelta = WHEEL_NOTCH_DELTA / zoomFactor;
  const notches = [wheelDeltaX, wheelDeltaY].map((delta) => Math.round(delta / notchDelta));
  return (
    notches.some((count) => count !== 0) &&
    [wheelDeltaX, wheelDeltaY].every(
      (delta, index) => Math.abs(delta - notches[index]! * notchDelta) < 1.5,
    )
  );
}

// `event.target` stops at a shadow host; the composed path also reaches scrollers inside it.
function hasHorizontalScroller(path: ReadonlyArray<EventTarget>): boolean {
  for (const element of path) {
    if (!(element instanceof Element) || element.scrollWidth <= element.clientWidth) continue;
    const { overflowX } = getComputedStyle(element);
    if (overflowX === "auto" || overflowX === "scroll") return true;
  }
  return false;
}

const isVerticalScroll = (travelX: number, travelY: number) =>
  travelX + travelY >= SWIPE_DOMINANCE_DISTANCE && travelX <= SWIPE_HORIZONTAL_DOMINANCE * travelY;

function lockSwipeAxis(pending: Extract<Gesture, { kind: "pending" }>): Gesture {
  const { path, sumX, sumY, notchesOnly } = pending;
  if (Math.abs(sumX) <= Math.abs(sumY) || isVerticalScroll(Math.abs(sumX), Math.abs(sumY))) {
    return { kind: "ignored" };
  }
  // Preview contents can scroll in another document or on the server, outside this DOM.
  if (
    path.some(
      (node) =>
        node instanceof Element &&
        node.matches(
          '[role="dialog"], [role="alertdialog"], [data-preview-panel-mode], [data-preview-viewport], [data-server-browser-surface]',
        ),
    ) ||
    hasHorizontalScroller(path)
  ) {
    return { kind: "ignored" };
  }
  const direction = sumX < 0 ? "back" : "forward";
  if (!canNavigate(direction)) return { kind: "ignored" };
  return {
    kind: "tracking",
    notchesOnly,
    direction,
    distance: Math.abs(sumX),
    deltas: [],
    travelX: Math.abs(sumX),
    travelY: Math.abs(sumY),
    y: pending.y,
    bounds: mainContentBounds(),
  };
}

/**
 * macOS momentum after the fingers lift decays by a near-constant ratio per event; finger
 * movement is noisier. Deltas are signed along the swipe.
 */
export function isMomentumTail(deltas: ReadonlyArray<number>): boolean {
  if (deltas.length < MOMENTUM_SAMPLE_SIZE) return false;
  const recent = deltas.slice(-MOMENTUM_SAMPLE_SIZE);
  if (recent.some((delta) => delta <= 0)) return false;
  const ratios = recent.slice(1).map((delta, index) => delta / recent[index]!);
  return (
    ratios.every((ratio) => ratio >= 0.7 && ratio < 1) &&
    Math.max(...ratios) - Math.min(...ratios) < 0.1
  );
}

/**
 * apps/web's HistorySwipeNavigation: two-finger horizontal trackpad swipes go back and forward.
 * macOS only: elsewhere a mouse tilt wheel is indistinguishable from a trackpad swipe. On macOS a
 * gesture moved only by whole wheel notches is a mouse's tilt wheel, and goes nowhere.
 */
const swipes = Stream.unwrap(
  Effect.map(Effect.all([DesktopShell.DesktopShell, DesktopBridgeRef]), ([shell, bridge]) =>
    Stream.callback<Message>((queue) =>
      Effect.gen(function* () {
        const offer = (message: Message) => Queue.offerUnsafe(queue, message);
        let gesture: Gesture | null = null;
        let shown = false;
        const hide = () => {
          if (shown) offer(Message.HidSwipe());
          shown = false;
        };
        const release = () => {
          if (
            gesture?.kind === "tracking" &&
            !gesture.notchesOnly &&
            gesture.distance >= SWIPE_TRIGGER_DISTANCE
          ) {
            offer(Message.Swiped({ direction: gesture.direction }));
          }
          gesture = { kind: "ignored" };
          hide();
        };
        const onWheel = (event: WheelEvent) => {
          if (event.shiftKey) {
            if (gesture?.kind === "tracking") hide();
            gesture = { kind: "ignored" };
            return;
          }
          if (gesture === null) {
            gesture =
              event.ctrlKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL
                ? { kind: "ignored" }
                : {
                    kind: "pending",
                    path: event.composedPath(),
                    y: event.clientY,
                    sumX: 0,
                    sumY: 0,
                    notchesOnly: true,
                  };
          }
          if (gesture.kind === "ignored") return;
          const moved = event.deltaX !== 0 || event.deltaY !== 0;
          if (
            gesture.notchesOnly &&
            moved &&
            !isMouseWheelNotch(event, bridge?.getWindowZoomFactor() ?? 1)
          ) {
            gesture.notchesOnly = false;
          }
          if (gesture.kind === "pending") {
            gesture.sumX += event.deltaX;
            gesture.sumY += event.deltaY;
            if (Math.abs(gesture.sumX) + Math.abs(gesture.sumY) < SWIPE_AXIS_LOCK_DISTANCE) return;
            gesture = lockSwipeAxis({
              ...gesture,
              path: [...gesture.path, ...event.composedPath()],
            });
            if (gesture.kind !== "tracking") return;
          } else {
            const delta = gesture.direction === "back" ? -event.deltaX : event.deltaX;
            if (!moved) return release();
            gesture.travelX += Math.abs(event.deltaX);
            gesture.travelY += Math.abs(event.deltaY);
            if (isVerticalScroll(gesture.travelX, gesture.travelY)) {
              gesture = { kind: "ignored" };
              return hide();
            }
            gesture.deltas = [...gesture.deltas.slice(1 - MOMENTUM_SAMPLE_SIZE), delta];
            if (isMomentumTail(gesture.deltas)) return release();
            gesture.distance = Math.max(0, gesture.distance + delta);
          }
          if (gesture.notchesOnly) return;
          shown = true;
          offer(
            Message.ChangedSwipe({
              swipe: {
                direction: gesture.direction,
                progress: Math.min(1, gesture.distance / SWIPE_TRIGGER_DISTANCE),
                y: gesture.y,
                bounds: gesture.bounds,
                tracking: true,
              },
            }),
          );
        };
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            window.addEventListener("wheel", onWheel, { capture: true, passive: true }),
          ),
          () => Effect.sync(() => window.removeEventListener("wheel", onWheel, { capture: true })),
        );
        yield* shell.trackpadScroll.pipe(
          Stream.runForEach((phase) =>
            Effect.sync(() => {
              if (phase === "begin") {
                if (gesture?.kind === "ignored") gesture = null;
                return;
              }
              if (gesture?.kind === "tracking") release();
              gesture = null;
            }),
          ),
          Effect.forkScoped,
        );
      }),
    ),
  ),
);

const fullscreenInset = Stream.unwrap(
  Effect.map(DesktopShell.DesktopShell, (shell) =>
    shell.windowFullscreen.pipe(
      Stream.mapEffect((fullscreen) => Effect.sync(() => applyTrafficLightInset(fullscreen))),
      Stream.drain,
    ),
  ),
);

/**
 * The Electron window's own chrome: the `<html>` chrome classes, the traffic-light inset that
 * fullscreen drops, the quit hint, and swipe navigation with its edge indicator. Mounted only
 * in the desktop app.
 */
export const DesktopWindowChrome = Html.component({
  name: "DesktopWindowChrome",
  props: Schema.Struct({}),
  model: Schema.Struct({
    swipe: Schema.NullOr(SwipeIndicator),
  }),
  message: Message,
  events: DesktopWindowChromeEvents,
}).make({
  init: ($) => $.set({ swipe: null }),
  update: {
    ChangedSwipe: ($, { swipe }) => $.evolve({ swipe }),
    HidSwipe: ($) =>
      $.evolve({ swipe: (swipe) => (swipe === null ? null : { ...swipe, tracking: false }) }),
    Swiped: ($, { direction }) => $.emit(DesktopWindowChromeEvents.RequestedHistory({ direction })),
  },
  subscriptions: () => {
    const mac = isMacPlatform(navigator.platform);
    return [
      Subscription.make("window-chrome", windowChrome),
      Subscription.make("fullscreen-inset", fullscreenInset),
      mac && Subscription.make("history-swipe", swipes),
    ];
  },
  view: (h, model) =>
    h.div
      .class("contents")
      .children(QuitHoldOverlay(h, {}), model.swipe !== null && swipeIndicator(h, model.swipe)),
});

// A circle pinned to the edge of the main content that peeks in up to half its width.
function swipeIndicator<M>(h: Html.H<M>, swipe: SwipeIndicator) {
  const { direction, progress, y, bounds, tracking } = swipe;
  const hidden = 100 - progress * 50;
  return h.div
    .attr("aria-hidden", "true")
    .class("pointer-events-none fixed z-100 overflow-hidden")
    .attr(
      "style",
      `left:${bounds.left}px;top:${bounds.top}px;width:${bounds.width}px;height:${bounds.height}px`,
    )
    .children(
      h.div
        .class(
          "absolute flex size-14 items-center rounded-full bg-muted text-foreground dark:bg-black dark:text-white",
          direction === "back" ? "left-0 justify-end pr-2" : "right-0 justify-start pl-2",
          tracking ? "" : "transition-[opacity,transform] duration-200 ease-out",
        )
        .attr(
          "style",
          `top:clamp(0px, calc(${y - bounds.top}px - 1.75rem), calc(100% - 3.5rem));opacity:${tracking ? 1 : 0};transform:translateX(${direction === "back" ? -hidden : hidden}%)`,
        )
        .children(
          LucideIcon(h, direction === "back" ? ArrowLeft : ArrowRight).attr(
            "class",
            `size-4 transition-opacity duration-100 ${progress >= 1 ? "opacity-100" : "opacity-40"}`,
          ),
        ),
    );
}
