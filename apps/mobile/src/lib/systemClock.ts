import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

// The formatting locale cannot carry the phone's 24-hour switch (iOS 24-Hour Time, Android's
// "Use 24-hour format"), so time labels pass this hour cycle explicitly.
let uses24Hour: boolean | undefined;
let watching = false;
const listeners = new Set<() => void>();

function readNative() {
  return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
}

export function systemUses24HourClock(): boolean {
  if (!watching) {
    watching = true;
    AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      const next = readNative();
      if (next === uses24Hour) return;
      uses24Hour = next;
      for (const listener of listeners) listener();
    });
  }
  uses24Hour ??= readNative();
  return uses24Hour;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSystemUses24HourClock(): boolean {
  return useSyncExternalStore(subscribe, systemUses24HourClock);
}
