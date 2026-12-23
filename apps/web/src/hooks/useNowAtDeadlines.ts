import { deadlineStore } from "@t3tools/client-runtime/clock";
import { useState, useSyncExternalStore } from "react";

/**
 * The time, no earlier than `floorMs`, read again each time the deadline `next` names for it
 * passes. For data that lapses at a known moment: it re-renders then and at no other time.
 */
export function useNowAtDeadlines(floorMs: number, next: (nowMs: number) => number | null): number {
  const [readAt, setReadAt] = useState(() => Date.now());
  const now = Math.max(floorMs, readAt);
  const store = deadlineStore(next(now));
  const passed = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // Read inside the updater: the compiler caches a bare `Date.now()` in render.
  if (passed) setReadAt(() => Date.now());
  return now;
}
