import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type RefObject, useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { isWindowsPlatform } from "~/lib/utils";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import type { ThreadContextDropRef } from "./threadContextDrop.logic";

export const THREAD_CONTEXT_DROP_EVENT = "t3-thread-context-drop";

export function useThreadContextDrop(
  targetRef: RefObject<EventTarget | null>,
  environmentId: EnvironmentId,
  targetKey: string,
  onDrop: (refs: ReadonlyArray<ThreadContextDropRef>, isActive: () => boolean) => void,
) {
  const handleDrop = useEffectEvent(onDrop);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the target element to thread-context drop events and marks old drops inactive
  useEffect(() => {
    const target = targetRef.current;
    if (!target) return;
    let active = true;
    const listener = (event: Event) =>
      handleDrop((event as CustomEvent<ReadonlyArray<ThreadContextDropRef>>).detail, () => active);
    target.addEventListener(THREAD_CONTEXT_DROP_EVENT, listener);
    return () => {
      active = false;
      target.removeEventListener(THREAD_CONTEXT_DROP_EVENT, listener);
    };
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new environment or target ends the previous listener, so isActive reports false to drops still in flight for it.
    environmentId,
    targetKey,
    targetRef,
  ]);
}

const DROP_TARGET_ATTRIBUTE = "data-thread-context-drop";
const DROP_OVER_ATTRIBUTE = "data-thread-context-over";

export interface ThreadContextDragGhost {
  readonly view: Window;
  readonly x: number;
  readonly y: number;
  readonly title: string;
  readonly count: number;
}

let ghost: ThreadContextDragGhost | null = null;
const listeners = new Set<() => void>();

function setGhost(next: ThreadContextDragGhost | null) {
  if (ghost === next) return;
  ghost?.view.removeEventListener("pagehide", endThreadContextDrag);
  next?.view.addEventListener("pagehide", endThreadContextDrag);
  ghost = next;
  for (const listener of listeners) listener();
}

export function useThreadContextDragGhost(): ThreadContextDragGhost | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => ghost,
    () => null,
  );
}

let overTarget: HTMLElement | null = null;

function findDropTarget(view: Window, point: { x: number; y: number }): HTMLElement | null {
  return (
    view.document
      .elementFromPoint(point.x, point.y)
      ?.closest<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}]`) ?? null
  );
}

/** Whether the system doesn't tell where a pop-out is, compared with this window. */
function isUnplaced(view: Window): boolean {
  // Wayland reports every window at 0, 0. Windows misplaces a drag on a display with another scale.
  return (
    !(view.screenX || view.screenY || window.screenX || window.screenY) ||
    (isWindowsPlatform(navigator.platform) && view.devicePixelRatio !== window.devicePixelRatio)
  );
}

/** An event's place in a pop-out, or null if that is unknown or the pop-out is hidden. */
function placeIn(view: Window, event: PointerEvent) {
  if (isUnplaced(view) || view.document.hidden) return null;
  const x = ((event.screenX - view.screenX) * view.innerWidth) / view.outerWidth;
  const y = ((event.screenY - view.screenY) * view.innerHeight) / view.outerHeight;
  return { x, y };
}

/**
 * The pop-out a drag seems to be over, and its place there. The newest comes first, because it's usually
 * in front. A drop can't rely on this: only the system knows which window is really there.
 */
export function popoutAt(event: PointerEvent) {
  // The press raised this window above the pop-outs. A touch can't drop on one: it ends on release.
  if (event.pointerType === "touch" || document.elementFromPoint(event.x, event.y)) return null;
  for (const { window: view } of useThreadPopoutStore.getState().popouts.toReversed()) {
    const place = placeIn(view, event);
    if (place && view.document.elementFromPoint(place.x, place.y)) return { view, ...place };
  }
  return null;
}

export function moveThreadContextDrag(
  event: PointerEvent,
  label: { title: string; count: number },
) {
  const { view, x, y } = popoutAt(event) ?? { view: window, x: event.x, y: event.y };
  const target = findDropTarget(view, { x, y });
  if (target !== overTarget) {
    overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
    target?.setAttribute(DROP_OVER_ATTRIBUTE, "true");
    overTarget = target;
  }
  setGhost({ view, x, y, ...label });
}

export function endThreadContextDrag() {
  overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
  overTarget = null;
  setGhost(null);
}

function dropOn(target: HTMLElement | null, threads: ReadonlyArray<ThreadContextDropRef>): boolean {
  if (!target || threads.length === 0) return false;
  target.dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: threads }));
  return true;
}

export function dropThreadContext(
  release: PointerEvent,
  threads: ReadonlyArray<ThreadContextDropRef>,
): boolean {
  if (dropOn(findDropTarget(window, release), threads)) return true;
  // Next, the window really under the pointer hears it, even at rest. Only a pop-out that hears it
  // where you let go counts: any other was behind a window, or the pointer came in later. Windows
  // can take 60 ms, and a moving pointer is some px on by then. A composer's margin is wider than 8.
  const heard = new AbortController();
  const signal = AbortSignal.any([heard.signal, AbortSignal.timeout(250)]);
  let dropped = false;
  for (const { window: view, lastMove } of useThreadPopoutStore.getState().popouts) {
    if (isUnplaced(view)) continue;
    const hear = (move: PointerEvent) => {
      const there = [...move.getCoalescedEvents(), move].find(
        ({ screenX, screenY }) =>
          Math.hypot(screenX - release.screenX, screenY - release.screenY) <= 8,
      );
      if (!there || heard.signal.aborted) return;
      heard.abort();
      dropped = dropOn(findDropTarget(view, there), threads);
    };
    view.document.addEventListener("pointermove", hear, { signal });
    // The page can handle that move before the release.
    const last = lastMove.current;
    const lastAge = last ? view.performance.now() - last.timeStamp : Infinity;
    if (last && lastAge <= performance.now() - release.timeStamp + 1) hear(last);
  }
  return dropped;
}

export function threadContextDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}
