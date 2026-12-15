import { minuteTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

export function useNowMinute(): string {
  return useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot, minuteTick.getSnapshot);
}

/** Seconds since the epoch, updated each minute. The tick is a UTC ISO minute with no zone. */
export function useNowMinuteSeconds(): number {
  return Date.parse(`${useNowMinute()}:00Z`) / 1000;
}
