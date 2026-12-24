import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";

import { subscribeAppActive } from "./appState";

const readNative = () =>
  requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();

let is24Hour: boolean | undefined;
const listeners = new Set<() => void>();

function systemUses24HourClock(): boolean {
  if (is24Hour === undefined) {
    is24Hour = readNative();
    // Outlives its subscribers so the value stays current between them.
    subscribeAppActive(() => {
      const next = readNative();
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

/** The phone's 24-hour clock setting, which Hermes leaves out of its locale defaults. */
export function useSystemUses24HourClock(): boolean {
  return useSyncExternalStore(subscribe, systemUses24HourClock);
}
