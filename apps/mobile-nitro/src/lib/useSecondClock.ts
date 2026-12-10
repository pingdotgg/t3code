import { secondTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

const subscribeInactive = () => () => {};
const inactiveSnapshot = () => 0;

export function useSecondClock(active: boolean, select?: (nowMs: number) => number): number {
  const readSnapshot = () => {
    const nowMs = active ? secondTick.getSnapshot() : 0;
    return select ? select(nowMs) : nowMs;
  };
  return useSyncExternalStore(
    active ? secondTick.subscribe : subscribeInactive,
    active || select ? readSnapshot : inactiveSnapshot,
  );
}
