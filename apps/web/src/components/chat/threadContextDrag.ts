import { parseScopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type RefObject, useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { canOpenSplit, setStacked, splitDropLayout, splitWith } from "../../threadSplitStore";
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

function findDropTarget(point: { x: number; y: number }, threads: readonly ThreadContextDropRef[]) {
  // The composer inside a split row still accepts context, including multi-selection.
  const target = document
    .elementFromPoint(point.x, point.y)
    ?.closest<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}], [data-thread-split-main]`);
  if (!target) return null;
  const key = target.dataset.threadSplitMain;
  if (!key) return { target, split: null, hint: "true" };
  const main = parseScopedThreadKey(key);
  const [other] = threads;
  if (!main || !other || threads.length !== 1 || !canOpenSplit(main, other, other.splitEligible))
    return null;
  const split = { main, other, ...splitDropLayout(main, target, point.y) };
  return { target, split, hint: split.stacked ? "below" : "split" };
}

export function moveThreadContextDrag(
  point: { x: number; y: number },
  label: { title: string; count: number },
  threads: readonly ThreadContextDropRef[] = [],
) {
  const drop = findDropTarget(point, threads);
  const target = drop?.target ?? null;
  if (target !== overTarget) {
    overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
    overTarget = target;
  }
  if (drop && drop.target.getAttribute(DROP_OVER_ATTRIBUTE) !== drop.hint) {
    drop.target.setAttribute(DROP_OVER_ATTRIBUTE, drop.hint);
  }
  setGhost({ x: point.x, y: point.y, ...label });
}

export function endThreadContextDrag() {
  overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
  overTarget = null;
  setGhost(null);
}

export function dropThreadContext(
  point: { x: number; y: number },
  threads: ReadonlyArray<ThreadContextDropRef>,
): boolean {
  const drop = findDropTarget(point, threads);
  if (!drop || threads.length === 0) return false;
  if (drop.split) {
    const { main, other, stacked, canSwitch } = drop.split;
    if (canSwitch) setStacked(stacked);
    splitWith(main, scopeThreadRef(other.environmentId, other.threadId));
  } else {
    drop.target.dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: threads }));
  }
  return true;
}

export function threadContextDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}
