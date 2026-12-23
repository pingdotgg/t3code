import { useState } from "react";

import { useDeadlinePassed, useNowMinuteMs } from "../../lib/clock";
import { nextSnoozeWakeAfter } from "./threadList";

/**
 * The thread list's clock as an ISO timestamp. It advances on each wall-clock
 * minute and the moment any snooze expires, so the list re-partitions on time
 * instead of on the next minute tick. Waking on every snoozed thread, not just
 * the ones the list shows as snoozed, only costs an extra render.
 */
export function useThreadListNow(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
): string {
  const minuteMs = useNowMinuteMs();
  // The next wake is searched after the latest time returned, not after the
  // floored minute, so a second snooze expiring later in the same minute arms
  // its own wake instead of waiting for the next minute tick.
  const [latestMs, setLatestMs] = useState(Date.now);
  const wakeMs = nextSnoozeWakeAfter(threads, Math.max(minuteMs, latestMs));
  // Only a passed wake moves the clock: a state update on every mount would
  // render the whole list screen twice.
  if (useDeadlinePassed(wakeMs)) {
    setLatestMs((previous) => Math.max(previous, wakeMs ?? 0, Date.now()));
  }
  const nowMs = Math.max(minuteMs, latestMs);
  return new Date(nowMs).toISOString();
}
