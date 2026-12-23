import { deadlineStore } from "@t3tools/client-runtime/clock";
import { useState, useSyncExternalStore } from "react";

/** Re-renders once when `deadlineMs` (epoch ms) is reached; `null` never passes. */
export function useDeadlinePassed(deadlineMs: number | null): boolean {
  const store = deadlineStore(deadlineMs);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * `Date.now()` captured at mount and re-read when `deadlineMs` changes or
 * passes, so comparisons against the deadline flip exactly once.
 */
export function useNowAfter(deadlineMs: number | null): number {
  const passed = useDeadlinePassed(deadlineMs);
  const readNow = () => ({ deadlineMs, passed, nowMs: Date.now() });
  const [snapshot, setSnapshot] = useState(readNow);
  // The clock is read inside the updater: the compiler caches a bare
  // `Date.now()` in render once per instance, so a later adjustment would reuse
  // the first reading. React discards this render and re-runs with the update.
  if (snapshot.deadlineMs !== deadlineMs || snapshot.passed !== passed) setSnapshot(readNow);
  return snapshot.nowMs;
}

/**
 * `Date.now()` captured at mount and re-read whenever the earliest pending
 * timestamp in `deadlines` passes, so callers with future cutoffs do not
 * subscribe to a minute tick.
 */
export function useNowAfterDeadlines(deadlines: ReadonlyArray<number>): number {
  const [clockMs, setClockMs] = useState(() => Date.now());
  let nextDeadline: number | null = null;
  for (const deadline of deadlines) {
    if (Number.isFinite(deadline) && deadline > clockMs) {
      if (nextDeadline === null || deadline < nextDeadline) {
        nextDeadline = deadline;
      }
    }
  }
  const passed = useDeadlinePassed(nextDeadline);
  if (passed) {
    setClockMs((current) => Math.max(Date.now(), nextDeadline ?? current));
  }
  return clockMs;
}
