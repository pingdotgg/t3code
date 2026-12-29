import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopThreadPopoutPlacements } from "@t3tools/contracts/ipc";
import { type RefObject, useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { type ThreadPopout, useThreadPopoutStore } from "~/threadPopoutStore";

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
// A window that was under the pointer at the release hears of it at once. The stamps are the
// system's, so a busy page does not stretch them: it only delays when this page reads them.
const POPOUT_ENTRY_MS = 50;
const POPOUT_CLAIM_WAIT_MS = 100;

type Point = { readonly x: number; readonly y: number };
type Release = Pick<PointerEvent, "clientX" | "clientY" | "timeStamp" | "view">;

export interface ThreadContextDragGhost {
  readonly x: number;
  readonly y: number;
  readonly title: string;
  readonly count: number;
  /** In the window the pointer is over. */
  readonly container: HTMLElement;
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

function findDropTarget(view: Document, point: Point): HTMLElement | null {
  return (
    view.elementFromPoint(point.x, point.y)?.closest<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}]`) ??
    null
  );
}

interface PopoutPoint extends Point {
  readonly popout: ThreadPopout;
}

/**
 * The pop-outs of one drag. The main window holds the pointer while the button is down, so a
 * pop-out hears nothing until the release. The first thing it hears then is the system telling it
 * that the pointer is over it, which is the only proof of which window is in front.
 */
interface PopoutWatch {
  readonly popouts: ReadonlyArray<ThreadPopout>;
  /** Null until the desktop app answers, and where the system tells no window its place. */
  placements: DesktopThreadPopoutPlacements | null;
  heard: (PopoutPoint & { readonly at: number }) | null;
  onHeard: (() => void) | null;
  readonly stop: () => void;
}

let popoutWatch: PopoutWatch | null = null;

/** Starts a drag that pop-outs can take. Costs nothing while no pop-out is open. */
export function beginThreadContextDrag() {
  popoutWatch?.stop();
  const popouts = useThreadPopoutStore.getState().popouts;
  if (popouts.length === 0) return;
  const listening = new AbortController();
  const watch: PopoutWatch = {
    popouts,
    placements: null,
    heard: null,
    onHeard: null,
    stop: () => {
      listening.abort();
      if (popoutWatch === watch) popoutWatch = null;
    },
  };
  for (const popout of popouts) {
    const view = popout.window;
    const hear = (event: Event) => {
      const { clientX, clientY } = event as PointerEvent;
      watch.heard = {
        popout,
        x: clientX,
        y: clientY,
        at: view.performance.timeOrigin + event.timeStamp,
      };
      watch.onHeard?.();
    };
    const options = { capture: true, signal: listening.signal };
    view.document.addEventListener("pointerover", hear, options);
    view.document.addEventListener("pointermove", hear, options);
  }
  popoutWatch = watch;
  void window.desktopBridge?.getThreadPopoutPlacements?.(popouts.map((popout) => popout.name)).then(
    (placements) => {
      // Two windows in one place is what a system reports that tells no window where it is.
      const unplaced = Object.values(placements?.popouts ?? {}).some(
        (placement) => placement.x === placements?.main.x && placement.y === placements.main.y,
      );
      watch.placements = unplaced ? null : placements;
    },
    () => {},
  );
}

function isInside(view: Window, point: Point): boolean {
  return point.x >= 0 && point.y >= 0 && point.x < view.innerWidth && point.y < view.innerHeight;
}

/**
 * The pop-out whose window lies at this point of the main window, by the windows' places on the
 * screen. Those do not say which window is in front, so this may draw a preview and must never
 * decide a drop.
 */
function popoutAt(point: Point): PopoutPoint | null {
  const placements = popoutWatch?.placements;
  if (!popoutWatch || !placements) return null;
  const { main } = placements;
  for (const popout of popoutWatch.popouts) {
    const placement = placements.popouts[popout.name];
    if (!placement || popout.window.closed) continue;
    const at = {
      x: (main.x + point.x * main.scale - placement.x) / placement.scale,
      y: (main.y + point.y * main.scale - placement.y) / placement.scale,
    };
    if (isInside(popout.window, at)) return { popout, ...at };
  }
  return null;
}

/** Whether the pointer has left the main window for a pop-out's. */
export function isThreadContextDragOverPopout(point: Point): boolean {
  return !isInside(window, point) && popoutAt(point) !== null;
}

export function moveThreadContextDrag(point: Point, label: { title: string; count: number }) {
  const inPopout = popoutAt(point);
  const target =
    findDropTarget(document, point) ??
    (inPopout && findDropTarget(inPopout.popout.window.document, inPopout));
  if (target !== overTarget) {
    overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
    target?.setAttribute(DROP_OVER_ATTRIBUTE, "true");
    overTarget = target;
  }
  // Inside the main window a pop-out at this point may be behind it, where a label is lost.
  setGhost(
    inPopout && !isInside(window, point)
      ? { x: inPopout.x, y: inPopout.y, ...label, container: inPopout.popout.popups }
      : { x: point.x, y: point.y, ...label, container: document.body },
  );
}

/** Hides the highlight and label while the drag goes on, as over the thread list. */
export function clearThreadContextDragPreview() {
  overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
  overTarget = null;
  setGhost(null);
}

export function endThreadContextDrag() {
  clearThreadContextDragPreview();
  // A release that a pop-out may still take keeps listening until that is settled.
  if (popoutWatch?.onHeard === null) popoutWatch.stop();
}

function dispatchDrop(target: HTMLElement, threads: ReadonlyArray<ThreadContextDropRef>) {
  target.dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: threads }));
}

/**
 * Gives the threads to the pop-out that hears the pointer right after `release`, and resolves to
 * whether one did. False at once when none can: no pop-out is open, or the windows' places show
 * that none lies at the release.
 */
export function dropOnThreadPopout(
  threads: ReadonlyArray<ThreadContextDropRef>,
  release: Release,
): false | Promise<boolean> {
  const watch = popoutWatch;
  if (!watch || watch.onHeard !== null || threads.length === 0) return false;
  const view = release.view ?? window;
  const released = { x: release.clientX, y: release.clientY };
  const releasedAt = view.performance.timeOrigin + release.timeStamp;
  /** Null while no pop-out has heard the pointer at the release. */
  const judge = (): boolean | null => {
    const heard = watch.heard;
    // X11 can tell the pop-out before this window hears the release, so an earlier stamp counts.
    if (heard === null || heard.at < releasedAt - POPOUT_ENTRY_MS) return null;
    // Later, the pointer moved there from somewhere else: the release was on another window.
    if (heard.at > releasedAt + POPOUT_ENTRY_MS) return false;
    const target = findDropTarget(heard.popout.window.document, heard);
    if (target) dispatchDrop(target, threads);
    // Inside this window the release may have been on it, so only a composer takes it away.
    return target !== null || !isInside(view, released);
  };
  const heardAlready = judge();
  if (heardAlready !== null) {
    watch.stop();
    return heardAlready && Promise.resolve(true);
  }
  if (watch.placements && popoutAt(released) === null) return false;
  return new Promise((resolve) => {
    const waiting = new AbortController();
    const settle = (claimed: boolean) => {
      clearTimeout(timeout);
      waiting.abort();
      watch.stop();
      resolve(claimed);
    };
    const timeout = setTimeout(settle, POPOUT_CLAIM_WAIT_MS, false);
    watch.onHeard = () => {
      const claimed = judge();
      if (claimed !== null) settle(claimed);
    };
    // The release was on this window if it goes on hearing the pointer. What a pop-out hears
    // after that is the pointer moving on.
    view.document.addEventListener(
      "pointermove",
      (event) => {
        if (isInside(view, { x: event.clientX, y: event.clientY })) settle(false);
      },
      { capture: true, signal: waiting.signal },
    );
  });
}

/** Drops on the composer at `point` of the main window, or else on the pop-out the pointer is over. */
export function dropThreadContext(
  point: Point,
  threads: ReadonlyArray<ThreadContextDropRef>,
  release: Release,
): boolean {
  const target = findDropTarget(document, point);
  if (!target || threads.length === 0) {
    void dropOnThreadPopout(threads, release);
    return false;
  }
  dispatchDrop(target, threads);
  return true;
}

export function threadContextDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}
