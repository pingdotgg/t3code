import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderUsageAccess,
  isProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import { UsageProviderKind } from "@t3tools/contracts/usage";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UsagePageMetric = Schema.Literals(["cost", "tokens", "limits"]);
const UsagePageWindowDays = Schema.Literals([1, 7, 30, 90]);
const UsagePageBreakdown = Schema.Literals(["model", "time"]);

export const UsagePagePreferences = Schema.Struct({
  metric: UsagePageMetric,
  windowDays: UsagePageWindowDays,
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  selectedEnvironmentIds: Schema.optional(Schema.NullOr(Schema.Array(EnvironmentId))),
  breakdown: Schema.optional(UsagePageBreakdown),
  usageAccessDefaults: Schema.optional(Schema.Record(ProviderDriverKind, ProviderUsageAccess)),
});
export type UsagePagePreferences = typeof UsagePagePreferences.Type;
export type UsagePageWindowDays = typeof UsagePageWindowDays.Type;
export type UsagePageBreakdown = typeof UsagePageBreakdown.Type;

export const DEFAULT_USAGE_PAGE_PREFERENCES: UsagePagePreferences = {
  metric: "limits",
  windowDays: 30,
};

const isUsagePageMetric = Schema.is(UsagePageMetric);
const isUsagePageWindowDays = Schema.is(UsagePageWindowDays);
const isUsageProviderKind = Schema.is(UsageProviderKind);
const isUsagePageBreakdown = Schema.is(UsagePageBreakdown);
const isProviderUsageAccess = Schema.is(ProviderUsageAccess);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

function normalizeUsageAccessDefaults(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<ProviderDriverKind, ProviderUsageAccess> | undefined {
  if (raw === undefined) return undefined;
  const normalized: Record<string, ProviderUsageAccess> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isProviderDriverKind(key) && isProviderUsageAccess(value)) {
      normalized[key] = value;
    }
  }
  return Object.keys(normalized).length > 0
    ? (normalized as Record<ProviderDriverKind, ProviderUsageAccess>)
    : undefined;
}

export function normalizeUsagePagePreferences(
  preferences: UsagePagePreferences,
): UsagePagePreferences {
  const hiddenProviders =
    preferences.hiddenProviders !== undefined && preferences.hiddenProviders.length > 0
      ? [...new Set(preferences.hiddenProviders)]
      : undefined;
  const selectedEnvironmentIds =
    preferences.selectedEnvironmentIds !== undefined && preferences.selectedEnvironmentIds !== null
      ? [...new Set(preferences.selectedEnvironmentIds)]
      : undefined;
  const breakdown =
    preferences.breakdown !== undefined && preferences.breakdown !== "model"
      ? preferences.breakdown
      : undefined;
  const usageAccessDefaults = normalizeUsageAccessDefaults(preferences.usageAccessDefaults);
  return {
    metric: preferences.metric,
    windowDays: preferences.windowDays,
    ...(hiddenProviders !== undefined ? { hiddenProviders } : {}),
    ...(selectedEnvironmentIds !== undefined ? { selectedEnvironmentIds } : {}),
    ...(breakdown !== undefined ? { breakdown } : {}),
    ...(usageAccessDefaults !== undefined ? { usageAccessDefaults } : {}),
  };
}

export function decodeUsagePagePreferences(raw: unknown): UsagePagePreferences {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return DEFAULT_USAGE_PAGE_PREFERENCES;
  }
  const record = raw as Record<string, unknown>;
  const metric = isUsagePageMetric(record.metric)
    ? record.metric
    : DEFAULT_USAGE_PAGE_PREFERENCES.metric;
  const windowDays = isUsagePageWindowDays(record.windowDays)
    ? record.windowDays
    : DEFAULT_USAGE_PAGE_PREFERENCES.windowDays;
  const hiddenProviders = Array.isArray(record.hiddenProviders)
    ? record.hiddenProviders.filter(isUsageProviderKind)
    : undefined;

  let selectedEnvironmentIds: readonly EnvironmentId[] | undefined;
  if (Array.isArray(record.selectedEnvironmentIds)) {
    if (record.selectedEnvironmentIds.length === 0) {
      selectedEnvironmentIds = [];
    } else {
      const validIds: EnvironmentId[] = [];
      for (const candidate of record.selectedEnvironmentIds) {
        const decoded = decodeEnvironmentId(candidate);
        if (Option.isSome(decoded)) validIds.push(decoded.value);
      }
      if (validIds.length > 0) {
        selectedEnvironmentIds = validIds;
      }
    }
  }

  const breakdown = isUsagePageBreakdown(record.breakdown) ? record.breakdown : undefined;
  const usageAccessDefaults =
    typeof record.usageAccessDefaults === "object" &&
    record.usageAccessDefaults !== null &&
    !Array.isArray(record.usageAccessDefaults)
      ? normalizeUsageAccessDefaults(record.usageAccessDefaults as Record<string, unknown>)
      : undefined;
  return normalizeUsagePagePreferences({
    metric,
    windowDays,
    ...(hiddenProviders !== undefined ? { hiddenProviders } : {}),
    ...(selectedEnvironmentIds !== undefined ? { selectedEnvironmentIds } : {}),
    ...(breakdown !== undefined ? { breakdown } : {}),
    ...(usageAccessDefaults !== undefined ? { usageAccessDefaults } : {}),
  });
}

export function decodeUsagePagePreferencesJson(raw: string): UsagePagePreferences {
  try {
    return decodeUsagePagePreferences(JSON.parse(raw));
  } catch {
    return DEFAULT_USAGE_PAGE_PREFERENCES;
  }
}

export function selectedUsageEnvironmentSet(
  selectedEnvironmentIds: readonly EnvironmentId[] | null | undefined,
): ReadonlySet<EnvironmentId> | null {
  return selectedEnvironmentIds == null ? null : new Set(selectedEnvironmentIds);
}

export function resolveUsageEnvironmentSelection(
  selectedEnvironmentIds: readonly EnvironmentId[] | null | undefined,
  environments: readonly { readonly environmentId: EnvironmentId }[],
  catalogReady = true,
): ReadonlySet<EnvironmentId> | null {
  const selected = selectedUsageEnvironmentSet(selectedEnvironmentIds);
  if (selected === null || selected.size === 0 || !catalogReady || environments.length === 0) {
    return selected;
  }
  return environments.some((environment) => selected.has(environment.environmentId))
    ? selected
    : null;
}

export function serializeUsageEnvironmentSelection(
  selected: ReadonlySet<EnvironmentId> | null,
): readonly EnvironmentId[] | null {
  return selected === null ? null : [...selected];
}

/** Null follows all environments, including ones connected after the menu opened. */
export function toggleUsageEnvironment(
  selected: ReadonlySet<EnvironmentId> | null,
  environments: readonly { readonly environmentId: EnvironmentId }[],
  toggledId: EnvironmentId,
): ReadonlySet<EnvironmentId> | null {
  const ids = environments.map(({ environmentId }) => environmentId);
  const next = new Set(ids.filter((id) => selected === null || selected.has(id)));
  if (ids.includes(toggledId)) {
    if (next.has(toggledId)) next.delete(toggledId);
    else next.add(toggledId);
  }
  return ids.length > 0 && ids.every((id) => next.has(id)) ? null : next;
}
