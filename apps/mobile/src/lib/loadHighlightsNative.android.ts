import { NativeModules } from "react-native";

// Loads libt3highlights, which registers T3Highlights with Nitro, on first use instead of at launch.
export function loadHighlightsNative(): void {
  NativeModules.T3HighlightsNativeLoader?.ensureLoaded?.();
}
