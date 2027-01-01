import { requireOptionalNativeModule } from "expo";
import { AppState, Platform } from "react-native";

const NativeControls = requireOptionalNativeModule<{
  readonly isProtectedDataAvailable?: () => Promise<boolean>;
}>("T3NativeControls");

let ready = false;
let startup: Promise<void> | undefined;
let finishStartup: (() => void) | undefined;

// Later locks don't pause an initialized runtime. A new background wake can
// also find the phone unlocked after a locked launch, before activation.
export async function canAccessStartupData(): Promise<boolean> {
  if (ready) return true;
  if (
    Platform.OS !== "ios" ||
    AppState.currentState === "active" ||
    (await NativeControls?.isProtectedDataAvailable?.().catch(() => false))
  ) {
    ready = true;
    finishStartup?.();
  }
  return ready;
}

export function whenProtectedDataAvailable(): Promise<void> {
  if (ready) return Promise.resolve();
  startup ??= new Promise((resolve) => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        ready = true;
        finishStartup?.();
      }
    });
    finishStartup = () => {
      subscription.remove();
      finishStartup = undefined;
      resolve();
    };
    void canAccessStartupData();
  });
  return startup;
}
