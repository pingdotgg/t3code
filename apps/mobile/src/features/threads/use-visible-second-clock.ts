import { useIsFocused } from "@react-navigation/native";
import { durationClock, secondTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useSyncExternalStore } from "react";

import { useAppActive } from "../../lib/appState";
import { usePaneRole } from "../../components/ui/Pane";

const subscribeNever = () => () => undefined;

/**
 * Retained routes stay mounted when hidden, so an ungated tick would keep
 * re-rendering them. Every visible label shares one module-level tick.
 */
export function useVisibleSecondClock(
  enabled: boolean,
  select?: (nowMs: number) => number,
): number {
  return useVisibleClock(secondTick, enabled, select);
}

/** The environment's clock, ticking while `startedAtMs`, stamped by its host, is set. */
export function useVisibleElapsedClock(
  environmentId: EnvironmentId,
  startedAtMs: number | null,
): number {
  const clock = useMemo(
    () => durationClock(environmentId, startedAtMs ?? Number.NaN),
    [environmentId, startedAtMs],
  );
  return useVisibleClock(clock, startedAtMs !== null);
}

function useVisibleClock(
  clock: typeof secondTick,
  enabled: boolean,
  select?: (nowMs: number) => number,
): number {
  const focused = useIsFocused();
  // The sidebar's route stays unfocused under the page beside it.
  const inSidebar = usePaneRole() === "sidebar";
  const appActive = useAppActive();
  const ticking = enabled && (focused || inSidebar) && appActive;
  const readSnapshot = () => {
    const nowMs = clock.getSnapshot();
    return select ? select(nowMs) : nowMs;
  };
  // While paused the snapshot still reads the shared tick, so resuming shows
  // the current time rather than the one the clock stopped on.
  return useSyncExternalStore(
    ticking ? clock.subscribe : subscribeNever,
    readSnapshot,
    readSnapshot,
  );
}
