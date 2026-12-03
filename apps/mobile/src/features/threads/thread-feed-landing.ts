import { useSyncExternalStore } from "react";

const MAX_LANDED_THREAD_KEYS = 64;

const landedThreadKeys = new Set<string>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function subscribeThreadFeedLanding(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isThreadFeedLanded(threadKey: string | null): boolean {
  return threadKey !== null && landedThreadKeys.has(threadKey);
}

/**
 * Records that a thread's feed rows have settled on screen. Kept in a Set so pushing/popping a
 * nested thread does not drop the parent thread's landed state.
 */
export function markThreadFeedLanded(threadKey: string): void {
  if (landedThreadKeys.has(threadKey)) {
    // Refresh recency order for LRU eviction without notifying subscribers.
    landedThreadKeys.delete(threadKey);
    landedThreadKeys.add(threadKey);
    return;
  }
  landedThreadKeys.add(threadKey);
  while (landedThreadKeys.size > MAX_LANDED_THREAD_KEYS) {
    const oldest = landedThreadKeys.values().next().value;
    if (oldest === undefined) break;
    landedThreadKeys.delete(oldest);
  }
  notify();
}

/** Lets non-critical thread work wait until the thread's feed rows have settled on screen. */
export function useThreadFeedLanded(threadKey: string | null): boolean {
  return useSyncExternalStore(
    subscribeThreadFeedLanding,
    () => threadKey !== null && landedThreadKeys.has(threadKey),
  );
}

export function resetThreadFeedLandingForTests(): void {
  if (landedThreadKeys.size === 0) return;
  landedThreadKeys.clear();
  notify();
}
