import { Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { ArrowLeft, ArrowRight } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { LucideIcon } from "../../ui/index.ts";
import { applyTrafficLightInset, windowChrome } from "./desktopShell.ts";

const HistoryDirection = Schema.Literals(["back", "forward"]);
type HistoryDirection = typeof HistoryDirection.Type;

const QuitHint = Schema.Literals(["hold", "double-click"]);
type QuitHint = typeof QuitHint.Type;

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
  ChangedQuitHint: { hint: Schema.NullOr(QuitHint) },
  ChangedSwipe: { swipe: SwipeIndicator },
  HidSwipe: {},
  Swiped: { direction: HistoryDirection },
});
type Message = typeof Message.Type;

export const DesktopWindowChromeEvents = UiSchema.TaggedEnum({
  RequestedHistory: { direction: HistoryDirection },
});

const HOLD_HINT_LINGER_MS = 1200;

/** apps/web's QuitHoldOverlay: the hint while ⌘Q is held, so a stray press doesn't quit. */
const quitHints = Stream.unwrap(
  Effect.map(DesktopShell.DesktopShell, (shell) =>
    Stream.suspend(() => {
      let pressed: QuitHint = "hold";
      return shell.quitShortcutHints.pipe(
        Stream.switchMap((hint) => {
          if (hint.state === "down") {
            pressed = hint.mode;
            return Stream.make(hint.mode);
          }
          return pressed === "double-click"
            ? Stream.make(null)
            : Stream.fromEffect(Effect.as(Effect.sleep(HOLD_HINT_LINGER_MS), null));
        }),
        Stream.map((hint) => Message.ChangedQuitHint({ hint })),
      );
    }),
  ),
);

/**
 * Dialogs and menus here sit in the browser's top layer, which paints over any z-index, so the
 * quit hint joins it as it appears, above whatever popup was already open (apps/web's z-[150]).
 */
const RaiseToTopLayer = Mount.make("RaiseToTopLayer", { args: {} }, (node: HTMLElement) =>
  Effect.sync(() => {
    if ("showPopover" in node) {
      node.popover = "manual";
      node.showPopover();
    }
    return Component.noop;
  }),
);

const SWIPE_TRIGGER_DISTANCE = 120;
// Movement needed before the gesture picks an axis; first events are often diagonal.
const SWIPE_AXIS_LOCK_DISTANCE = 8;
// Vertical scrolls drift sideways, so a swipe's horizontal travel must clearly dominate once
// it has moved far enough for its direction to be more than noise.
const SWIPE_HORIZONTAL_DOMINANCE = 2;
const SWIPE_DOMINANCE_DISTANCE = 30;
const MOMENTUM_SAMPLE_SIZE = 5;

type Gesture =
  | { kind: "pending"; path: EventTarget[]; y: number; sumX: number; sumY: number }
  | {
      kind: "tracking";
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
  const { path, sumX, sumY } = pending;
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
 * macOS only: elsewhere a mouse tilt wheel is indistinguishable from a trackpad swipe.
 */
const swipes = Stream.unwrap(
  Effect.map(DesktopShell.DesktopShell, (shell) =>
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
          if (gesture?.kind === "tracking" && gesture.distance >= SWIPE_TRIGGER_DISTANCE) {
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
                  };
          }
          if (gesture.kind === "ignored") return;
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
            if (event.deltaX === 0 && event.deltaY === 0) return release();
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
    quitHint: Schema.NullOr(QuitHint),
    swipe: Schema.NullOr(SwipeIndicator),
  }),
  message: Message,
  events: DesktopWindowChromeEvents,
  reads: { i18n: I18n },
}).make({
  init: ($) => $.set({ quitHint: null, swipe: null }),
  update: {
    ChangedQuitHint: ($, { hint }) => $.evolve({ quitHint: hint }),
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
      Subscription.make("quit-hint", quitHints),
      mac && Subscription.make("history-swipe", swipes),
    ];
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const shortcut = isMacPlatform(navigator.platform) ? "⌘Q" : "Ctrl+Q";
    return h.div.class("contents").children(
      model.quitHint !== null &&
        h.div
          .attr("role", "status")
          // Resets the popover's own box (margin, border, background, centred inset).
          .class(
            "pointer-events-none fixed inset-x-0 top-[22%] bottom-auto z-[150] m-0 flex h-fit w-auto justify-center overflow-visible border-0 bg-transparent p-0",
          )
          .onMount(RaiseToTopLayer({}))
          .children(
            h.div
              .class(
                "rounded-full bg-foreground/95 px-8 py-4 text-2xl font-bold text-background shadow-xl",
              )
              .children(
                model.quitHint === "hold"
                  ? m(msg`Hold ${{ shortcut }} or press twice to quit`)
                  : m(msg`Press ${{ shortcut }} again to quit`),
              ),
          ),
      model.swipe !== null && swipeIndicator(h, model.swipe),
    );
  },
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
