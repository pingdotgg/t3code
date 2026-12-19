import { useState } from "react";

import { isMomentumTail } from "~/components/HistorySwipeNavigation";
import { useStableCallback } from "~/hooks/useStableCallback";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";

const DISMISS_DISTANCE = 120;
// Movement needed before the gesture picks an axis; first events are often diagonal.
const AXIS_LOCK_DISTANCE = 8;
// Wheel events carry no end signal, so a pause ends the gesture.
const GESTURE_IDLE_MS = 200;
const WHEEL_LINE_PX = 16;
// Momentum arrives every frame, so a shorter pause already means it stopped.
const MOMENTUM_GAP_MS = 100;

type WheelGesture = {
  readonly toastId: string;
  phase: "pending" | "tracking" | "ignored" | "dismissed";
  x: number;
  y: number;
};

/**
 * Trackpad momentum outlives the swipe that dismissed a toast, and must not dismiss the next one in
 * the stack. Calls back on the first wheel event of a new swipe, which can interrupt the momentum.
 * Listens on the window because the events land on the page while the next toast moves into place.
 */
function onNextSwipe(view: Window, dismissedAt: number, callback: () => void): () => void {
  let lastEventAt = dismissedAt;
  let deltas: number[] = [];
  let fingersLifted = false;
  const onWheel = (event: WheelEvent) => {
    const paused = event.timeStamp - lastEventAt > MOMENTUM_GAP_MS;
    lastEventAt = event.timeStamp;
    deltas = [...deltas.slice(-4), -event.deltaX];
    fingersLifted = fingersLifted || isMomentumTail(deltas);
    // Momentum only slows down. One larger delta can be two events merged into a frame.
    const [first = 0, second = 0, third = 0] = deltas.slice(-3);
    const speedingUp = first < second && second < third;
    if (!paused && !(fingersLifted && speedingUp)) return;
    stop();
    callback();
  };
  const stop = () => view.removeEventListener("wheel", onWheel, { capture: true });
  view.addEventListener("wheel", onWheel, { capture: true, passive: true });
  return stop;
}

/**
 * Horizontal wheel input over a toast moves it right, and dismisses it past a threshold. Like any
 * scrolled content, the toast moves against the wheel delta, so it follows a natural trackpad swipe.
 */
export function useToastWheelSwipe(onDismiss: (toastId: string) => void) {
  const [swipe, setSwipe] = useState<{ toastId: string; x: number } | null>(null);
  const dismiss = useStableCallback(onDismiss);

  const [viewportRef] = useState(() => (viewport: HTMLDivElement | null) => {
    if (!viewport) return;
    let activeGesture: WheelGesture | null = null;
    let idleTimer: number | undefined;
    let stopWaiting: (() => void) | undefined;

    const endGesture = () => {
      activeGesture = null;
      setSwipe(null);
    };

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      // Keeps the browser from also going back or forward in history.
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) event.preventDefault();

      if (activeGesture?.phase === "dismissed") return;

      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(endGesture, GESTURE_IDLE_MS);

      if (activeGesture === null) {
        const toastId = isElementOfAnyWindow(event.target)
          ? event.target
              .closest("[data-toast-id]:not([data-ending-style])")
              ?.getAttribute("data-toast-id")
          : null;
        if (!toastId) return;
        activeGesture = { toastId, phase: "pending", x: 0, y: 0 };
      }
      const gesture = activeGesture;
      if (gesture.phase === "ignored") return;

      const scale =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? WHEEL_LINE_PX
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? viewport.clientWidth
            : 1;
      gesture.x -= event.deltaX * scale;
      gesture.y -= event.deltaY * scale;

      if (gesture.phase === "pending") {
        if (Math.abs(gesture.x) + Math.abs(gesture.y) < AXIS_LOCK_DISTANCE) return;
        gesture.phase = Math.abs(gesture.x) > Math.abs(gesture.y) ? "tracking" : "ignored";
        if (gesture.phase === "ignored") return;
      }

      gesture.x = Math.max(0, gesture.x);
      if (gesture.x < DISMISS_DISTANCE) {
        setSwipe({ toastId: gesture.toastId, x: gesture.x });
        return;
      }
      gesture.phase = "dismissed";
      window.clearTimeout(idleTimer);
      setSwipe(null);
      stopWaiting = onNextSwipe(
        viewport.ownerDocument.defaultView ?? window,
        event.timeStamp,
        endGesture,
      );
      dismiss(gesture.toastId);
    };

    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.clearTimeout(idleTimer);
      stopWaiting?.();
      endGesture();
      viewport.removeEventListener("wheel", onWheel);
    };
  });

  return { swipe, viewportRef };
}
