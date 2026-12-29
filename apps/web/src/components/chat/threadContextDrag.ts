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
  readonly container: HTMLElement;
  readonly x: number;
  readonly y: number;
  readonly title: string;
  readonly count: number;
}

let ghost: ThreadContextDragGhost | null = null;
const listeners = new Set<() => void>();

function setGhost(next: ThreadContextDragGhost | null) {
  if (ghost === next) return;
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

/**
 * The pop-out a drag seems to be over, and its place there. The newest comes first, because it's usually
 * in front. A drop can't rely on this: only the system knows which window is really there.
 */
export function popoutAt(event: PointerEvent) {
  // The press raised this window above the pop-outs. A touch can't drop on one: it ends on release.
  if (event.pointerType === "touch" || document.elementFromPoint(event.x, event.y)) return null;
  for (const { window: view } of useThreadPopoutStore.getState().popouts.toReversed()) {
    // Wayland reports every window at 0, 0. Windows misplaces a drag on a display with another scale.
    const misplaced =
      (view.screenX === window.screenX && view.screenY === window.screenY) ||
      (isWindowsPlatform(navigator.platform) && view.devicePixelRatio !== window.devicePixelRatio);
    if (misplaced || view.document.hidden) continue;
    const x = ((event.screenX - view.screenX) * view.innerWidth) / view.outerWidth;
    const y = ((event.screenY - view.screenY) * view.innerHeight) / view.outerHeight;
    if (view.document.elementFromPoint(x, y)) return { view, x, y };
  }
  return null;
}

let popoutMove: PromiseWithResolvers<PointerEvent | void>;
const hearPopout = (move: PointerEvent) => popoutMove.resolve(move);

export function moveThreadContextDrag(
  event: PointerEvent,
  label: { title: string; count: number },
) {
  if (!ghost) {
    // This window holds the pointer until the release. Then the window under it hears it move, even at rest.
    // On Windows that can take 60 ms, but the page can also handle it before the release. So listen from here.
    popoutMove = Promise.withResolvers();
    for (const { window: view } of useThreadPopoutStore.getState().popouts) {
      view.document.addEventListener("pointermove", hearPopout, { once: true });
    }
  }
  const { view, x, y } = popoutAt(event) ?? { view: window, x: event.x, y: event.y };
  const target = findDropTarget(view, { x, y });
  if (target !== overTarget) {
    overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
    target?.setAttribute(DROP_OVER_ATTRIBUTE, "true");
    overTarget = target;
  }
  setGhost({ container: view.document.body, x, y, ...label });
}

export function endThreadContextDrag() {
  overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
  overTarget = null;
  setGhost(null);
}

function dropIn(
  view: Window,
  point: { x: number; y: number },
  threads: ReadonlyArray<ThreadContextDropRef>,
): boolean {
  const target = findDropTarget(view, point);
  if (!target || threads.length === 0) return false;
  target.dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: threads }));
  return true;
}

export function dropThreadContext(
  point: { x: number; y: number },
  threads: ReadonlyArray<ThreadContextDropRef>,
): boolean {
  if (dropIn(window, point, threads)) return true;
  if (!ghost) return false;
  // The first pop-out to hear the pointer takes the threads.
  setTimeout(popoutMove.resolve, 250);
  void popoutMove.promise.then((move) => move?.view && dropIn(move.view, move, threads));
  return false;
}

export function threadContextDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}
