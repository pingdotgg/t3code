import { UsageProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import { customUsageBoundsError } from "@t3tools/client-runtime/state/usage-custom-window";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const CustomUsageBoundsSchema = Schema.Struct({
  sinceTime: Schema.String,
  untilTime: Schema.String,
});
const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  customWindow: Schema.optional(CustomUsageBoundsSchema),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", windowDays: 30 };

export function readUsagePagePreferences(now = Date.now()): UsagePagePreferences {
  try {
    const stored = getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema);
    if (stored === null) return DEFAULT_PREFERENCES;
    if (
      stored.customWindow !== undefined &&
      customUsageBoundsError(stored.customWindow, now) !== null
    ) {
      const { customWindow: _invalid, ...fallback } = stored;
      return fallback;
    }
    return stored;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  try {
    const normalized: UsagePagePreferences =
      preferences.customWindow === undefined
        ? {
            metric: preferences.metric,
            windowDays: preferences.windowDays,
            ...(preferences.hiddenProviders !== undefined
              ? { hiddenProviders: preferences.hiddenProviders }
              : {}),
          }
        : preferences;
    setLocalStorageItem(STORAGE_KEY, normalized, UsagePagePreferencesSchema);
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
}
