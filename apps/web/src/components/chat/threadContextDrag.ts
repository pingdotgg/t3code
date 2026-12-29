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

/** An event's place in a pop-out, or null if the system doesn't tell where that window is. */
function placeIn(view: Window, event: PointerEvent) {
  // Wayland reports every window at 0, 0. Windows misplaces a drag on a display with another scale.
  const misplaced =
    !(view.screenX || view.screenY || window.screenX || window.screenY) ||
    (isWindowsPlatform(navigator.platform) && view.devicePixelRatio !== window.devicePixelRatio);
  if (misplaced || view.document.hidden) return null;
  const x = ((event.screenX - view.screenX) * view.innerWidth) / view.outerWidth;
  const y = ((event.screenY - view.screenY) * view.innerHeight) / view.outerHeight;
  return { x, y };
}

/** Whether a window is at an event's place, in front or behind. */
function isAt(view: Window, event: PointerEvent): boolean {
  const place = placeIn(view, event);
  return place !== null && view.document.elementFromPoint(place.x, place.y) !== null;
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
  // This window held the pointer until now. Next, the window really under it hears it move, even at
  // rest. On Windows that can take 60 ms. The first one to hear it decides, so a covered composer
  // gets nothing.
  const { promise, resolve } = Promise.withResolvers<HTMLElement | null>();
  const signal = AbortSignal.timeout(250);
  // This window only counts if you let go over it. A busy page can hear the pointer come back here
  // before the pop-out hears it. Capturing leaves out the release itself, which can be a move, too.
  if (document.elementFromPoint(release.x, release.y)) {
    document.addEventListener("pointermove", () => resolve(null), { signal, capture: true });
  }
  const popouts = useThreadPopoutStore.getState().popouts.map((popout) => popout.window);
  for (const view of popouts) {
    const place = placeIn(view, release);
    const target = place && findDropTarget(view, place);
    // On X11 the page can handle that move before the release. Then the composer is already hovered.
    // On Windows a covered one can stay hovered, so this is for Linux only. A pop-out is in quirks
    // mode, where a plain :hover only matches links.
    const hovered = target?.matches(`[${DROP_TARGET_ATTRIBUTE}]:hover`);
    if (hovered && navigator.platform.startsWith("Linux")) resolve(target);
    const hear = (move: PointerEvent) => {
      // If the pointer has left another window that was there at the release, that one may have been
      // in front. A window at both places was not, or it would have heard this move.
      const maybeCovered = [window, ...popouts].some(
        (other) => other !== view && isAt(other, release) && !isAt(other, move),
      );
      resolve(maybeCovered ? null : findDropTarget(view, place ?? move));
    };
    view.document.addEventListener("pointermove", hear, { signal });
  }
  void promise.then((target) => dropOn(target, threads));
  return false;
}

export function threadContextDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}
