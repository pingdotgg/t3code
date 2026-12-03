import { requireOptionalNativeModule } from "expo";
import { AppState, Platform } from "react-native";

const NativeControls = requireOptionalNativeModule<{
  readonly isProtectedDataAvailable?: () => Promise<boolean>;
  readonly isProtectedDataAvailableSync?: () => boolean;
}>("T3NativeControls");

let protectedDataReadySync = false;
let protectedDataAvailable: Promise<void> | undefined;

/**
 * Synchronous check for protected data availability so foreground launches build the runtime
 * without yielding behind bundle evaluation via `Effect.promise`.
 */
export function isProtectedDataAvailableNow(): boolean {
  if (protectedDataReadySync) return true;
  if (Platform.OS !== "ios" || AppState.currentState === "active") {
    protectedDataReadySync = true;
    return true;
  }
  try {
    if (NativeControls?.isProtectedDataAvailableSync?.() === true) {
      protectedDataReadySync = true;
      return true;
    }
  } catch {
    // Fall back to async check / AppState activation listener.
  }
  return false;
}

// A locked iOS background launch cannot read startup storage. Cache readiness
// for this launch only; later device locks do not pause an initialized runtime.
export function whenProtectedDataAvailable(): Promise<void> {
  if (isProtectedDataAvailableNow()) {
    protectedDataAvailable ??= Promise.resolve();
    return protectedDataAvailable;
  }
  protectedDataAvailable ??= new Promise((resolve) => {
    const isAvailable = NativeControls?.isProtectedDataAvailable;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") done();
    });
    function done() {
      protectedDataReadySync = true;
      subscription.remove();
      resolve();
    }
    isAvailable?.().then(
      (available) => {
        if (available) done();
      },
      () => {
        // A failed check does not establish readiness; activation still can.
      },
    );
  });
  return protectedDataAvailable;
}
