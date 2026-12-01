import { useSyncExternalStore } from "react";

let landedThreadKey: string | null = null;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => landedThreadKey;

/** The feed for this thread has shown its rows at their final position. */
export function markThreadFeedLanded(threadKey: string) {
  if (landedThreadKey === threadKey) return;
  landedThreadKey = threadKey;
  for (const listener of listeners) listener();
}

/** Lets work the first frame does not show wait until the thread's feed rows are on screen. */
export function useThreadFeedLanded(threadKey: string | null): boolean {
  const landed = useSyncExternalStore(subscribe, getSnapshot);
  return threadKey !== null && landed === threadKey;
}
