import { createNumericDatePatternStore } from "@t3tools/client-runtime/numeric-date-pattern";
import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

const store = createNumericDatePatternStore(async () =>
  // An app binary from before this method has none.
  requireNativeModule<{ numericDatePattern?: () => Promise<string | null> }>(
    "T3NativeControls",
  ).numericDatePattern?.(),
);

// Read off the JS thread at launch, so the first thread to open already has it, and again on each
// return to the app, where Settings may have changed it.
if (Platform.OS === "ios") {
  store.refresh();
  AppState.addEventListener("change", (state) => {
    if (state === "active") store.refresh();
  });
}

/** iOS's Date Format setting as a pattern such as `d.M.yyyy`; undefined on Android. */
export function useNumericDatePattern(): string | undefined {
  return useSyncExternalStore(store.subscribe, store.get);
}
