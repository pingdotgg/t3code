import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

interface AndroidLaunchIntentControls {
  consumeLaunchIntent?(kind: "url" | "shortcut"): boolean;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidLaunchIntentControls>("T3NativeControls")
    : null;

/**
 * Consumes the current Android activity's cold-start navigation intent once so an
 * in-process JS reload cannot replay it. Returns true on iOS and on older Android
 * binaries that do not expose `consumeLaunchIntent` yet.
 */
export function consumeAndroidLaunchIntent(kind: "url" | "shortcut"): boolean {
  if (Platform.OS !== "android") return true;
  if (typeof native?.consumeLaunchIntent !== "function") return true;
  return native.consumeLaunchIntent(kind);
}
