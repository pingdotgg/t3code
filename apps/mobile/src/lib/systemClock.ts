import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

let current: { readonly is24Hour: boolean } | undefined;

function getSnapshot(): boolean {
  current ??= {
    is24Hour: requireNativeModule<{ is24HourFormat(): boolean }>(
      "T3NativeControls",
    ).is24HourFormat(),
  };
  return current.is24Hour;
}

const listeners = new Set<() => void>();
let watching = false;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!watching) {
    watching = true;
    // Never removed: the clock can change while no thread is open, and opening one reuses the last read.
    AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      current = undefined;
      for (const each of listeners) each();
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

/** The phone's 24-hour clock setting, read again when the app returns to the foreground. */
export function useSystemUses24HourClock(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot);
}
