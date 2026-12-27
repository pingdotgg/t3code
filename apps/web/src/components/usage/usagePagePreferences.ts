import { UsageReportingKind } from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const UsageComparePresetPreferenceSchema = Schema.Literals([
  "off",
  "today",
  "3d",
  "7d",
  "30d",
  "90d",
  "custom",
]);
export type UsageComparePresetPreference = typeof UsageComparePresetPreferenceSchema.Type;

const UsageLimitsViewSchema = Schema.Struct({
  window: Schema.Literals(["weekly", "session"]),
  chart: Schema.Literals(["remaining", "rate"]),
  burnHours: Schema.Literals([1, 3, 6, 24]),
  future: Schema.Literals(["same", "double", "half", "none"]),
});

const UsagePagePreferencesSchema = Schema.Struct({
  /** How much Limits shows. Missing is simple. */
  limitsDetail: Schema.optional(Schema.Literals(["simple", "detailed"])),
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  hiddenProviders: Schema.optional(Schema.Array(UsageReportingKind)),
  chartView: Schema.optional(Schema.Literals(["share", "daily"])),
  limits: Schema.optional(UsageLimitsViewSchema),
  comparePreset: Schema.optional(UsageComparePresetPreferenceSchema),
  compareTodayMode: Schema.optional(Schema.Literals(["elapsed", "full"])),
  compareCompletedDaysOnly: Schema.optional(Schema.Boolean),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;
export type UsageLimitsDetail = NonNullable<UsagePagePreferences["limitsDetail"]>;
export type UsageChartView = NonNullable<UsagePagePreferences["chartView"]>;
export type UsageLimitsView = typeof UsageLimitsViewSchema.Type;

export const DEFAULT_LIMITS_VIEW: UsageLimitsView = {
  window: "weekly",
  chart: "remaining",
  burnHours: 6,
  future: "same",
};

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
