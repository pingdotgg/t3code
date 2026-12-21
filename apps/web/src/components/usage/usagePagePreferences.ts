import { UsageProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";

export const USAGE_LIMITS_LAYOUTS = ["pooled", "accounts"] as const;
export type UsageLimitsLayout = (typeof USAGE_LIMITS_LAYOUTS)[number];

export const USAGE_LIMITS_SORTS = [
  "default",
  "session_asc",
  "session_desc",
  "weekly_asc",
  "weekly_desc",
] as const;
export type UsageLimitsSort = (typeof USAGE_LIMITS_SORTS)[number];

const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  limitsLayout: Schema.optional(Schema.Literals(USAGE_LIMITS_LAYOUTS)),
  limitsSort: Schema.optional(Schema.Literals(USAGE_LIMITS_SORTS)),
  warmUpPoolCollapsed: Schema.optional(Schema.Boolean),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", windowDays: 30 };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    return getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema) ?? DEFAULT_PREFERENCES;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  try {
    setLocalStorageItem(STORAGE_KEY, preferences, UsagePagePreferencesSchema);
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
}
