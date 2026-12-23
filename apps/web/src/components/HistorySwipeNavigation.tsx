import { ArrowLeftIcon, ArrowRightIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn, isMacPlatform } from "../lib/utils";
import { canNavigateHistory, navigateHistory, type HistoryDirection } from "../navigationHistory";
import type { ProjectSwipe, ProjectSwipeSession } from "./sidebar/projectSwipe";

const SWIPE_TRIGGER_DISTANCE = 120;
// Movement needed before the gesture picks an axis; first events are often diagonal.
const SWIPE_AXIS_LOCK_DISTANCE = 8;
// Vertical scrolls drift sideways, so a swipe's horizontal travel must clearly dominate once
// it has moved far enough for its direction to be more than noise.
const SWIPE_HORIZONTAL_DOMINANCE = 2;
const SWIPE_DOMINANCE_DISTANCE = 30;
const MOMENTUM_SAMPLE_SIZE = 5;
const WHEEL_NOTCH_DELTA = 120;
const WHEEL_IDLE_MS = 200;
// Electron can lose scroll-end. Give a native gesture room to pause before snapping it home.
const NATIVE_SWIPE_IDLE_MS = 1000;

type SwipeBounds = { left: number; top: number; width: number; height: number };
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
  const notchDelta = WHEEL_NOTCH_DELTA / (window.desktopBridge?.getWindowZoomFactor?.() ?? 1);
  const notches = [wheelDeltaX, wheelDeltaY].map((delta) => Math.round(delta / notchDelta));
  return (
    notches.some((count) => count !== 0) &&
    [wheelDeltaX, wheelDeltaY].every(
      (delta, index) => Math.abs(delta - notches[index]! * notchDelta) < 1.5,
    )
  );
}

// The composed path reaches shadow scrollers. Preview documents may scroll outside this DOM.
const SWIPE_EXCLUSIONS =
  '[role="dialog"], [role="alertdialog"], [data-preview-panel-mode], [data-preview-viewport], [data-server-browser-surface]';
function blocksSwipe(node: EventTarget) {
  if (!(node instanceof Element)) return false;
  if (node.matches(SWIPE_EXCLUSIONS)) return true;
  if (node.scrollWidth <= node.clientWidth) return false;
  return ["auto", "scroll"].includes(getComputedStyle(node).overflowX);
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
 * Two-finger swipes switch sidebar projects or navigate history, based on where they start.
 * macOS only: on Windows and Linux a mouse tilt wheel is indistinguishable from a trackpad swipe.
 */
export function HistorySwipeNavigation({ sidebarSwipe }: { sidebarSwipe?: ProjectSwipeSession }) {
  const [swipe, setSwipe] = useState<SwipeIndicatorState | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window wheel and desktop gesture listeners track trackpad swipes
  useEffect(() => {
    if (!isMacPlatform(navigator.platform)) return;
    let native = false;
    let pressed = false;
    let idle: number | undefined;
    let origin:
      | { path: EventTarget[]; sidebar: boolean; y: number; notchesOnly: boolean }
      | undefined;
    let ignored = false;
    let sign = 0;
    const distance = { x: 0, y: 0 };
    const travel = { x: 0, y: 0 };
    let project: ProjectSwipe | null = null;
    let history: Omit<SwipeIndicatorState, "progress"> | undefined;
    const deltas: number[] = [];

    function release(cancel = false, press?: PointerEvent) {
      if (native) clearTimeout(idle);
      const commit = !cancel && sign * distance.x >= SWIPE_TRIGGER_DISTANCE;
      if (project) project.finish(commit, press);
      if (history) {
        if (commit) navigateHistory(history.direction);
        setSwipe((current) => current && { ...current, tracking: false });
      }
      project = null;
      history = undefined;
      ignored = true;
    }
    function end(cancel = false) {
      clearTimeout(idle);
      release(cancel);
      native = ignored = false;
      origin = undefined;
      sign = distance.x = distance.y = 0;
      deltas.length = 0;
    }
    function resetIdle() {
      clearTimeout(idle);
      if (!native || (origin?.sidebar && !ignored)) {
        idle = window.setTimeout(onIdle, native ? NATIVE_SWIPE_IDLE_MS : WHEEL_IDLE_MS);
      }
    }
    // A late first begin belongs to this swipe. A second begin replaces a lost end.
    const offBegin = window.desktopBridge?.onTrackpadScrollBegin(() => {
      if (native) end(true);
      native = true;
      resetIdle();
    });
    const offEnd = window.desktopBridge?.onTrackpadScrollEnd(end);
    function onIdle() {
      if (native) release();
      else end(!origin?.sidebar);
    }
    function onWheel(event: WheelEvent) {
      const startPath = origin?.path;
      if (!origin) {
        const path = event.composedPath();
        const sidebar = path.some(
          (el) => el instanceof Element && el.matches("[data-app-sidebar]"),
        );
        origin = { path, sidebar, y: event.clientY, notchesOnly: true };
        ignored = event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL;
      }
      const { sidebar } = origin;
      if (native && ignored) return;
      resetIdle();
      const { deltaX: dx, deltaY: dy } = event;
      const cancel =
        event.shiftKey || event.ctrlKey || (sidebar && (pressed || event.buttons !== 0));
      if (!dx && !dy) {
        if (!native) end(cancel);
        else if (sign) release(cancel);
        return;
      }
      if (ignored) return;
      if (cancel) return release(true);
      travel.x = sign ? travel.x + Math.abs(dx) : Math.abs(distance.x + dx);
      travel.y = sign ? travel.y + Math.abs(dy) : Math.abs(distance.y + dy);
      const total = travel.x + travel.y;
      if (total >= SWIPE_DOMINANCE_DISTANCE && travel.x <= SWIPE_HORIZONTAL_DOMINANCE * travel.y)
        return release(true);
      if (sign) {
        deltas.push(sign * dx);
        if (deltas.length > MOMENTUM_SAMPLE_SIZE) deltas.shift();
        if (isMomentumTail(deltas)) return release();
      }
      distance.x += dx;
      distance.y += dy;
      if (origin.notchesOnly) {
        if (isMouseWheelNotch(event)) return;
        origin.notchesOnly = false;
      }
      if (!sign) {
        if (total < SWIPE_AXIS_LOCK_DISTANCE) return;
        if (travel.x <= travel.y) return release(true);
        if (origin.path.some(blocksSwipe)) return release(true);
        if (startPath && event.composedPath().some(blocksSwipe)) return release(true);
      }
      if (!sign || (sidebar && sign * distance.x < -SWIPE_AXIS_LOCK_DISTANCE)) {
        project?.cancel();
        deltas.length = 0;
        sign = Math.sign(distance.x);
        const direction = sign < 0 ? "back" : "forward";
        if (sidebar) project = sidebarSwipe?.start(direction) ?? null;
        else if (canNavigateHistory(direction))
          history = { direction, y: origin.y, bounds: readMainContentBounds(), tracking: true };
        if (!project && !history) return release(true);
      }
      if (project) return project.move(Math.max(0, distance.x * sign));
      if (distance.x * sign < 0) distance.x = 0;
      const progress = Math.min(1, Math.abs(distance.x) / SWIPE_TRIGGER_DISTANCE);
      if (history) setSwipe({ ...history, progress });
    }
    const listeners = new AbortController();
    const capture = { capture: true, passive: true, signal: listeners.signal };
    function onPointer(e: Event) {
      pressed = e.type === "pointerdown";
      if (pressed && e instanceof PointerEvent) {
        if (project) release(false, e);
        else sidebarSwipe?.settle(e);
      }
      if (e.type === "blur") end(true);
    }
    for (const type of ["pointerdown", "pointerup", "pointercancel"])
      window.addEventListener(type, onPointer, capture);
    window.addEventListener("blur", onPointer, { signal: listeners.signal });
    window.addEventListener("wheel", onWheel, capture);
    return () => {
      project?.cancel();
      sidebarSwipe?.settle();
      clearTimeout(idle);
      offBegin?.();
      offEnd?.();
      listeners.abort();
    };
  }, [sidebarSwipe]);

  return swipe === null ? null : <SwipeIndicator {...swipe} />;
}

// A circle pinned to the edge of the main content that peeks in up to half its width.
function SwipeIndicator({ direction, progress, y, bounds, tracking }: SwipeIndicatorState) {
  const armed = progress >= 1;
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  const hidden = 100 - progress * 50;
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
