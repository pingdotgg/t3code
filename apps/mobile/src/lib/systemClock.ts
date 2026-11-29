import { requireOptionalNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

type NativeClockControls = { readonly is24HourFormat?: () => boolean };

// Undefined keeps the locale's own hour cycle, e.g. a native binary without the method.
function readSystemUses24HourClock(): boolean | undefined {
  return requireOptionalNativeModule<NativeClockControls>("T3NativeControls")?.is24HourFormat?.();
}

let snapshot: boolean | undefined;
const listeners = new Set<() => void>();
let subscription: { remove(): void } | null = null;

function subscribe(onChange: () => void): () => void {
  if (listeners.size === 0) {
    snapshot = readSystemUses24HourClock();
    // The system setting can only change while the app is in the background.
    subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      const next = readSystemUses24HourClock();
      if (next === snapshot) return;
      snapshot = next;
      for (const listener of listeners) listener();
    });
  }
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size > 0) return;
    subscription?.remove();
    subscription = null;
  };
}

function getSnapshot(): boolean | undefined {
  return listeners.size > 0 ? snapshot : readSystemUses24HourClock();
}

export function useSystemUses24HourClock(): boolean | undefined {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
