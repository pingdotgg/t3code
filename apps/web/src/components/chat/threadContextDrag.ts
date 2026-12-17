import type { EnvironmentId } from "@t3tools/contracts";
import { type RefObject, useEffect, useEffectEvent, useSyncExternalStore } from "react";

import {
  SPLIT_DROP_ATTRIBUTE,
  SPLIT_DROP_EVENT,
  SPLIT_PREVIEW_EVENT,
  type SplitThreadDrop,
} from "../../splitWorkspace";
import { isThreadPoppedOut } from "../../threadPopoutStore";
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
let overPane: HTMLElement | null = null;

function findSplitDropTarget(
  point: { x: number; y: number },
  thread: ThreadContextDropRef | undefined,
): HTMLElement | null {
  if (!thread || isThreadPoppedOut(thread)) return null;
  return (
    document
      .elementFromPoint(point.x, point.y)
      ?.closest<HTMLElement>(`[${SPLIT_DROP_ATTRIBUTE}]`) ?? null
  );
}

function findDropTarget(point: { x: number; y: number }): HTMLElement | null {
  return (
    document
      .elementFromPoint(point.x, point.y)
      ?.closest<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}]`) ?? null
  );
}

export function moveThreadContextDrag(
  point: { x: number; y: number },
  label: { title: string; count: number },
  thread?: ThreadContextDropRef,
) {
  const target = findDropTarget(point);
  if (target !== overTarget) {
    overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
    target?.setAttribute(DROP_OVER_ATTRIBUTE, "true");
    overTarget = target;
  }
  const pane = target ? null : findSplitDropTarget(point, thread);
  if (!pane) overPane?.dispatchEvent(new CustomEvent(SPLIT_PREVIEW_EVENT, { bubbles: true }));
  overPane = pane;
  if (pane && thread) {
    pane.dispatchEvent(
      new CustomEvent(SPLIT_PREVIEW_EVENT, { bubbles: true, detail: splitDrop(thread, point) }),
    );
  }
  setGhost({ x: point.x, y: point.y, ...label });
}

export function endThreadContextDrag() {
  overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
  overTarget = null;
  overPane?.dispatchEvent(new CustomEvent(SPLIT_PREVIEW_EVENT, { bubbles: true }));
  overPane = null;
  setGhost(null);
}

export function dropThreadContext(
  point: { x: number; y: number },
  threads: ReadonlyArray<ThreadContextDropRef>,
): boolean {
  const target = findDropTarget(point);
  if (threads.length === 0) return false;
  if (target) {
    target.dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: threads }));
    return true;
  }
  const thread = threads.length === 1 ? threads[0] : undefined;
  const pane = findSplitDropTarget(point, thread);
  if (!pane || !thread) return false;
  return !pane.dispatchEvent(
    new CustomEvent(SPLIT_DROP_EVENT, {
      cancelable: true,
      bubbles: true,
      detail: splitDrop(thread, point),
    }),
  );
}

function splitDrop(thread: ThreadContextDropRef, point: SplitThreadDrop["point"]): SplitThreadDrop {
  return {
    target: {
      kind: "server",
      threadRef: { environmentId: thread.environmentId, threadId: thread.threadId },
    },
    point,
  };
}

export function threadContextDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}
