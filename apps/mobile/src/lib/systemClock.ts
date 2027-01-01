import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState, Platform, TurboModuleRegistry, type TurboModule } from "react-native";

import { iosUses24HourClock, type IosClockDefaults } from "./iosClockDefaults";

interface SettingsManager extends TurboModule {
  readonly getConstants: () => { readonly settings: IosClockDefaults };
}

function readSystemClock(): boolean | undefined {
  if (Platform.OS === "android") {
    return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
  }
  // `Settings.get` keeps its launch snapshot when the switch changes in the Settings app.
  const settings = TurboModuleRegistry.get<SettingsManager>("SettingsManager")?.getConstants();
  return settings && iosUses24HourClock(settings.settings);
}

let current: { readonly is24Hour: boolean | undefined } | undefined;

function getSnapshot(): boolean | undefined {
  return (current ??= { is24Hour: readSystemClock() }).is24Hour;
}

const listeners = new Set<() => void>();
let subscription: { remove(): void } | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  subscription ??= AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    current = undefined;
    for (const each of listeners) each();
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    subscription?.remove();
    subscription = undefined;
    current = undefined;
  };
}

/** The phone's 24-hour clock setting, read again when the app returns to the foreground. */
export function useSystemUses24HourClock(): boolean | undefined {
  return useSyncExternalStore(subscribe, getSnapshot);
}
