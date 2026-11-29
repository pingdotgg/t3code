import { requireNativeModule, requireOptionalNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

type NativeClockControls = {
  readonly is24HourFormat?: () => boolean;
};

type Listener = () => void;

let cachedIs24Hour: boolean | undefined;
const listeners = new Set<Listener>();
let appStateSubscription: { remove: () => void } | null = null;

function readNativeControls(): NativeClockControls | null {
  try {
    if (typeof requireOptionalNativeModule === "function") {
      return requireOptionalNativeModule<NativeClockControls>("T3NativeControls");
    }
  } catch {
    // Partial mocks may export only requireNativeModule.
  }
  try {
    if (typeof requireNativeModule === "function") {
      return requireNativeModule<NativeClockControls>("T3NativeControls");
    }
  } catch {
    return null;
  }
  return null;
}

export function readSystemUses24HourClock(): boolean | undefined {
  try {
    const nativeControls = readNativeControls();
    if (typeof nativeControls?.is24HourFormat !== "function") return undefined;
    const value = nativeControls.is24HourFormat();
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

function refreshSystemUses24HourClock() {
  const next = readSystemUses24HourClock();
  if (next === cachedIs24Hour) return;
  cachedIs24Hour = next;
  for (const listener of listeners) listener();
}

export function subscribeSystemUses24HourClock(onChange: Listener): () => void {
  if (listeners.size === 0) {
    cachedIs24Hour = readSystemUses24HourClock();
    if (typeof AppState?.addEventListener === "function") {
      appStateSubscription = AppState.addEventListener("change", (state) => {
        if (state === "active") refreshSystemUses24HourClock();
      });
    }
  }
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) {
      appStateSubscription?.remove();
      appStateSubscription = null;
      cachedIs24Hour = undefined;
    }
  };
}

export function getSystemUses24HourClockSnapshot(): boolean | undefined {
  return listeners.size > 0 ? cachedIs24Hour : readSystemUses24HourClock();
}

export function useSystemUses24HourClock(): boolean | undefined {
  return useSyncExternalStore(
    subscribeSystemUses24HourClock,
    getSystemUses24HourClockSnapshot,
    getSystemUses24HourClockSnapshot,
  );
}
