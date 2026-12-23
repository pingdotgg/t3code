import { durationClock, secondTick } from "@t3tools/client-runtime/clock";
import { useMemo, useSyncExternalStore } from "react";

import { useAppForeground, useIsFocused } from "./screenState.ts";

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

function useClock(
  clock: typeof secondTick,
  active: boolean,
  select?: (nowMs: number) => number,
): number {
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const ticking = active && focused && foreground;
  const readSnapshot = () => {
    const nowMs = active ? clock.getSnapshot() : 0;
    return select ? select(nowMs) : nowMs;
  };
  return useSyncExternalStore(
    ticking ? clock.subscribe : subscribeInactive,
    active || select ? readSnapshot : inactiveSnapshot,
  );
}
