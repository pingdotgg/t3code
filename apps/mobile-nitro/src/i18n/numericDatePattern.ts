import { createNumericDatePatternStore } from "@t3tools/client-runtime/numeric-date-pattern";
import { effectiveNumericDatePattern } from "@t3tools/shared/messageTimestamp";
import { Platform } from "nitro-ui-core";
import { useSyncExternalStore } from "react";

import { onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";

const store = createNumericDatePatternStore(() => t3Platform().numericDatePattern());

/**
 * Reads iOS's Date Format setting off the JS thread at launch, and again on each return to the
 * app, where Settings may have changed it. Android has no such setting and makes no call.
 */
export function watchNumericDatePattern(): void {
  if (Platform.OS !== "ios") return;
  store.refresh();
  onAppStateChange((state) => {
    if (state === "active") store.refresh();
  });
}

/**
 * iOS's Date Format setting as a pattern such as `d.M.yyyy`, when it writes a date differently
 * from the device's own locale. Undefined otherwise and on Android, which subscribes to nothing.
 */
export const useNumericDatePattern: () => string | undefined =
  Platform.OS === "ios"
    ? () => useSyncExternalStore(store.subscribe, () => effectiveNumericDatePattern(store.get()))
    : () => undefined;
