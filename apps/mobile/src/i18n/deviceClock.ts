import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

let cached: boolean | undefined;
const read = () =>
  requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();

function deviceUses24HourClock(): boolean {
  if (cached === undefined) {
    cached = read();
    // The setting can only change while the app is in the background.
    AppState.addEventListener("change", (state) => {
      if (state === "active") cached = read();
    });
  }
  return cached;
}

function subscribe(listener: () => void) {
  const subscription = AppState.addEventListener("change", listener);
  return () => subscription.remove();
}

/** Whether the phone shows 17:00 rather than 5 PM, by its region or the user's own choice. */
export function useDevice24HourClock(): boolean {
  return useSyncExternalStore(subscribe, deviceUses24HourClock);
}
