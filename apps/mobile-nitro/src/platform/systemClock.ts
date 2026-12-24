import { useSyncExternalStore } from "react";

import { onAppStateChange } from "./deviceSignals.ts";
import { t3Platform } from "./native.ts";

let is24Hour: boolean | undefined;
const listeners = new Set<() => void>();

/** The phone's 24-hour clock setting, which Hermes leaves out of its locale defaults. */
export function systemUses24HourClock(): boolean {
  if (is24Hour === undefined) {
    is24Hour = t3Platform().is24HourFormat();
    // Outlives its subscribers so the value stays current between them.
    onAppStateChange((state) => {
      if (state !== "active") return;
      const next = t3Platform().is24HourFormat();
      if (next === is24Hour) return;
      is24Hour = next;
      for (const listener of listeners) listener();
    });
  }
  return is24Hour;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSystemUses24HourClock(): boolean {
  return useSyncExternalStore(subscribe, systemUses24HourClock);
}
