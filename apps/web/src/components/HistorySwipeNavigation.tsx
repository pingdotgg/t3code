import { ArrowLeftIcon, ArrowRightIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn, isMacPlatform } from "../lib/utils";
import { canNavigateHistory, navigateHistory, type HistoryDirection } from "../navigationHistory";

const SWIPE_TRIGGER_DISTANCE = 120;
// Movement needed before the gesture picks an axis; first events are often diagonal.
const SWIPE_AXIS_LOCK_DISTANCE = 8;
// Vertical scrolls drift sideways, so a swipe's horizontal travel must clearly dominate once
// it has moved far enough for its direction to be more than noise.
const SWIPE_HORIZONTAL_DOMINANCE = 2;
const SWIPE_DOMINANCE_DISTANCE = 30;
const MOMENTUM_SAMPLE_SIZE = 5;
const WHEEL_NOTCH_DELTA = 120;
// Safety net for unbracketed wheels or a dropped gestureScrollEnd: long enough that brief
// pauses mid-swipe do not cancel, short enough that a stray indicator clears quickly.
const SWIPE_IDLE_TIMEOUT_MS = 800;
const SWIPE_HIDE_DURATION_MS = 200;

type SwipeBounds = { left: number; top: number; width: number; height: number };
type SwipeGesture =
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
      notchesOnly: boolean;
      direction: HistoryDirection;
      distance: number;
      deltas: number[];
      travelX: number;
      travelY: number;
      y: number;
      bounds: SwipeBounds;
    }
  // Not a swipe, or one already decided: the rest of its events are ignored.
  | { kind: "ignored" };
type SwipeIndicatorState = {
  direction: HistoryDirection;
  progress: number;
  y: number;
  bounds: SwipeBounds;
  tracking: boolean;
};

function readMainContentBounds(): SwipeBounds {
  const main = document.querySelector('[data-slot="sidebar-inset"]');
  if (!main) return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const { left, top, width, height } = main.getBoundingClientRect();
  return { left, top, width, height };
}

// Electron cannot tell a wheel from a trackpad, but Chromium's legacy wheelDelta counts wheel
// notches in multiples of 120, divided by page zoom and truncated (99 for one notch at 120%).
// A trackpad's pixel deltas can land on a multiple too, but a whole swipe rarely stays on them.
function isMouseWheelNotch(event: WheelEvent): boolean {
  const { wheelDeltaX = 0, wheelDeltaY = 0 } = event as WheelEvent & {
    wheelDeltaX?: number;
    wheelDeltaY?: number;
  };
  const notchDelta = WHEEL_NOTCH_DELTA / (window.desktopBridge?.getWindowZoomFactor() ?? 1);
  const notches = [wheelDeltaX, wheelDeltaY].map((delta) => Math.round(delta / notchDelta));
  return (
    notches.some((count) => count !== 0) &&
    [wheelDeltaX, wheelDeltaY].every(
      (delta, index) => Math.abs(delta - notches[index]! * notchDelta) < 1.5,
    )
  );
}

// `event.target` stops at a shadow host; the composed path also reaches scrollers inside it.
function hasHorizontalScroller(path: readonly EventTarget[]): boolean {
  for (const element of path) {
    if (!(element instanceof Element) || element.scrollWidth <= element.clientWidth) continue;
    const { overflowX } = getComputedStyle(element);
    if (overflowX !== "auto" && overflowX !== "scroll") continue;
    return true;
  }
  return false;
}

function isVerticalScroll(travelX: number, travelY: number): boolean {
  return (
    travelX + travelY >= SWIPE_DOMINANCE_DISTANCE && travelX <= SWIPE_HORIZONTAL_DOMINANCE * travelY
  );
}

function lockSwipeAxis(
  pending: Extract<SwipeGesture, { kind: "pending" }>,
): Exclude<SwipeGesture, { kind: "pending" }> {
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
    )
  ) {
    return { kind: "ignored" };
  }
  if (hasHorizontalScroller(path)) return { kind: "ignored" };
  const direction = sumX < 0 ? "back" : "forward";
  if (!canNavigateHistory(direction)) return { kind: "ignored" };
  return {
    kind: "tracking",
    notchesOnly,
    direction,
    distance: Math.abs(sumX),
    deltas: [],
    travelX: Math.abs(sumX),
    travelY: Math.abs(sumY),
    y: pending.y,
    bounds: readMainContentBounds(),
  };
}

/**
 * macOS momentum after the fingers lift decays by a near-constant ratio per
 * event; finger movement is noisier. Deltas are signed along the swipe.
 */
export function isMomentumTail(deltas: readonly number[]): boolean {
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
 * Two-finger horizontal trackpad swipes go back and forward, like a browser.
 * macOS only: on Windows and Linux a mouse tilt wheel is indistinguishable from a trackpad swipe.
 */
export function HistorySwipeNavigation() {
  const [swipe, setSwipe] = useState<SwipeIndicatorState | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window wheel and desktop gesture listeners track trackpad swipes
  useEffect(() => {
    if (!isMacPlatform(navigator.platform)) return;
    let gesture: SwipeGesture | null = null;
    let scrollActive = false;
    let endFrame: number | null = null;
    let idleTimer: number | null = null;
    let hideTimer: number | null = null;
    const clearEndFrame = () => {
      if (endFrame === null) return;
      window.cancelAnimationFrame(endFrame);
      endFrame = null;
    };
    const clearIdleTimer = () => {
      if (idleTimer === null) return;
      window.clearTimeout(idleTimer);
      idleTimer = null;
    };
    const clearHideTimer = () => {
      if (hideTimer === null) return;
      window.clearTimeout(hideTimer);
      hideTimer = null;
    };
    const hideIndicator = () => {
      setSwipe((current) => (current === null ? null : { ...current, tracking: false }));
      clearHideTimer();
      hideTimer = window.setTimeout(() => {
        hideTimer = null;
        setSwipe((current) => (current?.tracking ? current : null));
      }, SWIPE_HIDE_DURATION_MS);
    };
    const expireIdle = () => {
      idleTimer = null;
      // Fingers resting on the trackpad keep a scroll open, so its rejection lasts until it ends.
      if (scrollActive && gesture?.kind === "ignored") return;
      scrollActive = false;
      if (gesture?.kind === "tracking") hideIndicator();
      gesture = null;
    };
    const resetIdleTimer = () => {
      clearIdleTimer();
      idleTimer = window.setTimeout(expireIdle, SWIPE_IDLE_TIMEOUT_MS);
    };
    // The fingers lifted: navigate if the swipe went far enough, then ignore its momentum.
    const release = () => {
      if (
        gesture?.kind === "tracking" &&
        !gesture.notchesOnly &&
        gesture.distance >= SWIPE_TRIGGER_DISTANCE
      ) {
        navigateHistory(gesture.direction);
      }
      gesture = { kind: "ignored" };
      hideIndicator();
    };
    // Chromium brackets each trackpad scroll, momentum included, with these.
    const unsubscribeScrollBegin = window.desktopBridge?.onTrackpadScrollBegin(() => {
      if (endFrame !== null) {
        clearEndFrame();
      } else if (scrollActive) {
        clearIdleTimer();
        if (gesture?.kind === "tracking") hideIndicator();
        gesture = null;
      }
      scrollActive = true;
    });
    const unsubscribeScrollEnd = window.desktopBridge?.onTrackpadScrollEnd(() => {
      scrollActive = false;
      clearIdleTimer();
      if (gesture?.kind === "tracking") release();
      gesture = null;
      clearEndFrame();
      // IPC can outrun passive wheel events buffered for the next frame; ignore trailing
      // events from this scroll until that frame finishes so they cannot stick a new indicator.
      endFrame = window.requestAnimationFrame(() => {
        endFrame = null;
      });
    });
    const onWheel = (event: WheelEvent) => {
      if (endFrame !== null) return;
      if (event.ctrlKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) {
        if (gesture !== null || scrollActive) {
          if (gesture?.kind === "tracking") hideIndicator();
          gesture = { kind: "ignored" };
          resetIdleTimer();
        }
        return;
      }
      if (event.shiftKey) {
        if (gesture?.kind === "tracking") hideIndicator();
        gesture = { kind: "ignored" };
        resetIdleTimer();
        return;
      }
      if (gesture === null) {
        gesture = {
          kind: "pending",
          path: event.composedPath(),
          y: event.clientY,
          sumX: 0,
          sumY: 0,
          notchesOnly: true,
        };
      }
      resetIdleTimer();
      if (gesture.kind === "ignored") return;
      const moved = event.deltaX !== 0 || event.deltaY !== 0;
      if (gesture.notchesOnly && moved && !isMouseWheelNotch(event)) gesture.notchesOnly = false;
      if (gesture.kind === "pending") {
        gesture.sumX += event.deltaX;
        gesture.sumY += event.deltaY;
        if (Math.abs(gesture.sumX) + Math.abs(gesture.sumY) < SWIPE_AXIS_LOCK_DISTANCE) return;
        gesture = lockSwipeAxis({ ...gesture, path: [...gesture.path, ...event.composedPath()] });
        if (gesture.kind === "ignored") return;
      } else {
        const delta = gesture.direction === "back" ? -event.deltaX : event.deltaX;
        if (!moved) return release();
        gesture.travelX += Math.abs(event.deltaX);
        gesture.travelY += Math.abs(event.deltaY);
        if (isVerticalScroll(gesture.travelX, gesture.travelY)) {
          gesture = { kind: "ignored" };
          return hideIndicator();
        }
        gesture.deltas = [...gesture.deltas.slice(1 - MOMENTUM_SAMPLE_SIZE), delta];
        if (isMomentumTail(gesture.deltas)) return release();
        gesture.distance = Math.max(0, gesture.distance + delta);
      }
      if (gesture.notchesOnly) return;
      clearHideTimer();
      setSwipe({
        direction: gesture.direction,
        progress: Math.min(1, gesture.distance / SWIPE_TRIGGER_DISTANCE),
        y: gesture.y,
        bounds: gesture.bounds,
        tracking: true,
      });
    };
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    return () => {
      clearEndFrame();
      clearIdleTimer();
      clearHideTimer();
      unsubscribeScrollBegin?.();
      unsubscribeScrollEnd?.();
      window.removeEventListener("wheel", onWheel, { capture: true });
    };
  }, []);

  return swipe === null ? null : <SwipeIndicator {...swipe} />;
}

// A circle pinned to the edge of the main content that peeks in up to half its width.
function SwipeIndicator({ direction, progress, y, bounds, tracking }: SwipeIndicatorState) {
  const armed = progress >= 1;
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  const hidden = tracking ? 100 - progress * 50 : 100;
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed z-100 overflow-hidden"
      style={bounds}
    >
      <div
        className={cn(
          "absolute flex size-14 items-center rounded-full bg-muted text-foreground dark:bg-black dark:text-white",
          direction === "back" ? "left-0 justify-end pr-2" : "right-0 justify-start pl-2",
          !tracking && "transition-[opacity,transform] duration-200 ease-out",
        )}
        style={{
          top: `clamp(0px, calc(${y - bounds.top}px - 1.75rem), calc(100% - 3.5rem))`,
          opacity: tracking ? 1 : 0,
          transform: `translateX(${direction === "back" ? -hidden : hidden}%)`,
        }}
      >
        <Icon
          className={cn(
            "size-4 transition-opacity duration-100",
            armed ? "opacity-100" : "opacity-40",
          )}
        />
      </div>
    </div>
  );
}
