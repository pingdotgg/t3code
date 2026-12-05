import { createContext, use, useSyncExternalStore } from "react";

let ready = false;
const listeners = new Set<() => void>();
let externalUnsubscribe: (() => void) | null = null;
let pendingFrame: number | null = null;
let pendingTimeout: ReturnType<typeof setTimeout> | null = null;

function notify() {
  for (const listener of listeners) listener();
}

function clearPendingTimers(): void {
  if (pendingFrame !== null) {
    cancelAnimationFrame(pendingFrame);
    pendingFrame = null;
  }
  if (pendingTimeout !== null) {
    clearTimeout(pendingTimeout);
    pendingTimeout = null;
  }
}

export function isHomeFirstPaintReady(): boolean {
  return ready;
}

export function markHomeFirstPaintReady(): void {
  if (ready) return;
  ready = true;
  clearPendingTimers();
  notify();
}

/**
 * Schedules the first-paint gate to flip `true` on the next idle frame after Home's `LegendList`
 * reports `onLoad`. Repeated calls coalesce until the gate opens.
 */
export function scheduleHomeFirstPaintReady(): void {
  if (ready || pendingFrame !== null || pendingTimeout !== null) return;
  const finish = () => {
    pendingFrame = null;
    pendingTimeout = null;
    markHomeFirstPaintReady();
  };
  if (typeof requestAnimationFrame === "function") {
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = null;
      pendingTimeout = setTimeout(finish, 0);
    });
  } else {
    pendingTimeout = setTimeout(finish, 0);
  }
}

export function subscribeHomeFirstPaintReady(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Integration hook to tie this gate to an external readiness signal (such as `postSplashReadyAtom`).
 * When `mode` is `"idle"`, opening waits for the next idle frame (`scheduleHomeFirstPaintReady`);
 * otherwise it flips immediately.
 */
export function connectHomeFirstPaintSignal(source: {
  readonly getSnapshot: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly mode?: "immediate" | "idle";
}): () => void {
  externalUnsubscribe?.();
  externalUnsubscribe = null;
  const open = source.mode === "idle" ? scheduleHomeFirstPaintReady : markHomeFirstPaintReady;
  if (source.getSnapshot()) {
    open();
    return () => {};
  }
  const unsubscribe = source.subscribe(() => {
    if (source.getSnapshot()) {
      open();
      unsubscribe();
      if (externalUnsubscribe === unsubscribe) externalUnsubscribe = null;
    }
  });
  externalUnsubscribe = unsubscribe;
  return () => {
    unsubscribe();
    if (externalUnsubscribe === unsubscribe) externalUnsubscribe = null;
  };
}

export function useHomeFirstPaintReady(): boolean {
  return useSyncExternalStore(subscribeHomeFirstPaintReady, isHomeFirstPaintReady);
}

/**
 * Context scoped to Home's list so components rendered outside Home (Settings, project pickers,
 * isolated tests) default to `true` and never stall waiting for Home to mount.
 */
export const HomeFirstPaintReadyContext = createContext(true);

export function useHomeRowFirstPaintReady(): boolean {
  return use(HomeFirstPaintReadyContext);
}

export function resetHomeFirstPaintGateForTests(): void {
  clearPendingTimers();
  externalUnsubscribe?.();
  externalUnsubscribe = null;
  ready = false;
  notify();
}
