// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type RefObject, useEffect, useEffectEvent, useSyncExternalStore } from "react";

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
/** A larger area, such as a whole chat, that hands drops anywhere inside it to its drop target. */
const DROP_ZONE_ATTRIBUTE = "data-thread-context-zone";
const DROP_OVER_ATTRIBUTE = "data-thread-context-over";

/** What a drag carries, which picks the icon beside its title. */
export type DragKind = "thread" | "pull-request" | "issue" | "link" | "file";

export interface ThreadContextDragGhost {
  readonly x: number;
  readonly y: number;
  readonly title: string;
  readonly count: number;
  /** Any reference, not a chat from the sidebar. */
  readonly reference?: boolean;
  /** A chat unless set. */
  readonly kind?: DragKind;
  /** The window the pointer is in, when it is a pop-out. */
  readonly view?: Document;
  /** What a drop here does, when that is not adding the threads to a message. */
  readonly action?: string;
}

export type ThreadContextDragLabel = Omit<ThreadContextDragGhost, "x" | "y">;

/** A drag whose title is not known, such as one from another window of the app. */
const NATIVE_DRAG: ThreadContextDragGhost = { x: 0, y: 0, title: "", count: 1, reference: true };

let ghost: ThreadContextDragGhost | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setGhost(next: ThreadContextDragGhost | null) {
  if (ghost === next) return;
  ghost = next;
  for (const listener of listeners) listener();
}

/** How many threads are being dragged, or 0. Changes only when a drag starts or ends. */
export function useThreadContextDragCount(): number {
  return useSyncExternalStore(
    subscribe,
    () => ghost?.count ?? 0,
    () => 0,
  );
}

/** Whether what is dragged is any reference, rather than chats from the sidebar. */
export function useIsReferenceDrag(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => ghost?.reference === true,
    () => false,
  );
}

export function useThreadContextDragGhost(): ThreadContextDragGhost | null {
  return useSyncExternalStore(
    subscribe,
    () => (ghost === NATIVE_DRAG ? null : ghost),
    () => null,
  );
}

let overTarget: HTMLElement | null = null;
let overZone: HTMLElement | null = null;

interface ThreadContextDropPlace {
  readonly target: HTMLElement | null;
  readonly zone: HTMLElement | null;
}

/** The composer a drop on `element` goes to, and the chat around it that shows the overlay. */
export function findThreadContextDropTarget(element: Element | null): ThreadContextDropPlace {
  const zone = element?.closest<HTMLElement>(`[${DROP_ZONE_ATTRIBUTE}]`) ?? null;
  const target =
    element?.closest<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}]`) ??
    zone?.querySelector<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}]`) ??
    null;
  // A zone only counts while it holds a target, so an overlay never promises a drop that does nothing.
  return { target, zone: target && zone?.contains(target) ? zone : null };
}

const views = new Set<Document>();

export function registerDragView(view: Document) {
  views.add(view);
  return () => views.delete(view);
}

// A captured pointer keeps reporting coordinates in its original window after leaving it.
export function pointerDragLocation(point: { x: number; y: number }, view: Document = document) {
  const over = view.elementFromPoint(point.x, point.y);
  const origin = view.defaultView;
  if (!over && origin) {
    for (const other of views) {
      const win = other.defaultView;
      if (view === other || !win || win.closed) continue;
      const x = point.x + origin.screenX - win.screenX;
      const y = point.y + origin.screenY - win.screenY;
      const element = other.elementFromPoint(x, y);
      if (element) return { view: other, x, y, over: element };
    }
  }
  return { view, ...point, over };
}

function markOver(current: HTMLElement | null, next: HTMLElement | null): HTMLElement | null {
  if (next !== current) {
    current?.removeAttribute(DROP_OVER_ATTRIBUTE);
    next?.setAttribute(DROP_OVER_ATTRIBUTE, "true");
  }
  return next;
}

export function moveThreadContextDrag(
  point: { x: number; y: number },
  label: ThreadContextDragLabel,
) {
  const { over, ...location } = pointerDragLocation(point, label.view);
  overThreadContextTarget(findThreadContextDropTarget(over), { ...label, ...location });
}

/** Shows what is dragged where a drop would not add it to a chat. */
export function showThreadContextDragGhost(
  point: { x: number; y: number },
  label: ThreadContextDragLabel,
) {
  overTarget = markOver(overTarget, null);
  overZone = markOver(overZone, null);
  setGhost({ x: point.x, y: point.y, ...label });
}

/** Marks where a drag the browser runs would drop. */
export function overThreadContextTarget(
  place: ThreadContextDropPlace,
  shown: ThreadContextDragGhost | null,
) {
  overTarget = markOver(overTarget, place.target);
  overZone = markOver(overZone, place.zone);
  setGhost(shown ?? NATIVE_DRAG);
}

export function endThreadContextDrag() {
  overTarget = markOver(overTarget, null);
  overZone = markOver(overZone, null);
  setGhost(null);
}

export function dropThreadContext(
  point: { x: number; y: number },
  threads: ReadonlyArray<ThreadContextDropRef>,
): boolean {
  const { target } = findThreadContextDropTarget(pointerDragLocation(point).over);
  if (!target || threads.length === 0) return false;
  target.dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: threads }));
  return true;
}

export function threadContextDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}

/** Spread on an area, such as a whole chat, whose drops go to the drop target inside it. */
export function threadContextDropZoneProps() {
  return { [DROP_ZONE_ATTRIBUTE]: "true" } as const;
}
