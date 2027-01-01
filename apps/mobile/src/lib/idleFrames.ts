import { requireOptionalNativeModule } from "expo";

/**
 * Lets React Native on Android drop to about 10 frames a second while it has nothing to do.
 * Without this call it runs a frame on every display refresh, so removing it in an update turns
 * the behavior off. iOS and older Android builds have no such function.
 */
export function enableIdleFrames(): void {
  requireOptionalNativeModule<{ enableIdleFrames?: () => void }>(
    "T3NativeControls",
  )?.enableIdleFrames?.();
}
