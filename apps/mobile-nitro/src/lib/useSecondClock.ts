import { durationClock, secondTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useSyncExternalStore } from "react";

import { useAppForeground, useIsFocused } from "./screenState.ts";

const subscribeInactive = () => () => {};
const inactiveSnapshot = () => 0;

/** A covered screen stays mounted, so its clocks stop until it shows again. */
export function useSecondClock(active: boolean, select?: (nowMs: number) => number): number {
  return useClock(secondTick, active, useIsFocused(), select);
}

/** The environment's clock while `startedAtMs`, stamped by its host, is set. */
export function useElapsedClock(environmentId: EnvironmentId, startedAtMs: number | null): number {
  return useVisibleElapsedClock(environmentId, startedAtMs, useIsFocused());
}

/** {@link useElapsedClock} for a label that may also sit in a `renderRoot` sheet, which has no screen. */
export function useVisibleElapsedClock(
  environmentId: EnvironmentId,
  startedAtMs: number | null,
  visible: boolean,
): number {
  const clock = useMemo(
    () => durationClock(environmentId, startedAtMs ?? Number.NaN),
    [environmentId, startedAtMs],
  );
  return useClock(clock, startedAtMs !== null, visible);
}

function useClock(
  clock: typeof secondTick,
  active: boolean,
  visible: boolean,
  select?: (nowMs: number) => number,
): number {
  const foreground = useAppForeground();
  const readSnapshot = () => {
    const nowMs = active ? clock.getSnapshot() : 0;
    return select ? select(nowMs) : nowMs;
  };
  return useSyncExternalStore(
    active && visible && foreground ? clock.subscribe : subscribeInactive,
    active || select ? readSnapshot : inactiveSnapshot,
  );
}
