import { durationClock, minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import { useMemo, useSyncExternalStore } from "react";

const subscribeInactive = () => () => {};
const inactiveSnapshot = () => 0;

export function useSecondClock(active: boolean, select?: (nowMs: number) => number): number {
  return useClock(secondTick, active, select);
}

export function useElapsedClock(startedAtMs: number | null): number {
  const clock = useMemo(
    () => (startedAtMs === null ? secondTick : durationClock(startedAtMs)),
    [startedAtMs],
  );
  return useClock(clock, startedAtMs !== null);
}

/** Epoch ms floored to the minute, for labels that read the wall clock. */
export function useMinuteClockMs(): number {
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  return Date.parse(`${minute}:00Z`);
}

function useClock(
  clock: typeof secondTick,
  active: boolean,
  select?: (nowMs: number) => number,
): number {
  const readSnapshot = () => {
    const nowMs = active ? clock.getSnapshot() : 0;
    return select ? select(nowMs) : nowMs;
  };
  return useSyncExternalStore(
    active ? clock.subscribe : subscribeInactive,
    active || select ? readSnapshot : inactiveSnapshot,
  );
}
