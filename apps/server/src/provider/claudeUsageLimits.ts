import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const RATE_WINDOWS = [
  { id: "five_hour", kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  { id: "seven_day", kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
  { id: "seven_day_opus", ...weeklyFamily("Opus") },
  { id: "seven_day_sonnet", ...weeklyFamily("Sonnet") },
] as const;

const SPENDING_CAP = {
  id: "monthly_spend",
  kind: "monthly",
  label: "Monthly spend",
  scope: "spending-cap",
} as const;

/** Reuse probed display names for streamed bucket types so mid-turn updates target the same row. */
const OVERAGE_INCLUDED_EVENT_TYPE = "seven_day_overage_included";

// The SDK does not yet type the spend budget returned by `get_usage`.
const SpendMoney = Schema.Struct({
  amount_minor: Schema.Natural,
  currency: Schema.NonEmptyString,
  exponent: Schema.Natural,
});
const decodeSpendBudget = Schema.decodeUnknownOption(
  Schema.Struct({ enabled: Schema.Boolean, used: SpendMoney, limit: SpendMoney }),
);

export interface ClaudeScopedLimitNames {
  readonly overageIncluded: string | undefined;
}

export const makeClaudeScopedLimitNames = Ref.make<ClaudeScopedLimitNames>({
  overageIncluded: undefined,
});

const SCOPED_WINDOW_PREFIX = "seven_day_";
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

function scopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`;
}

/** A model-scoped weekly allowance blocks only its own model; an unknown model is not blocked. */
export function windowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id" | "scope">,
  model: string | null,
): boolean {
  if (window.scope === "spending-cap" || window.id === SPENDING_CAP.id) return false;
  if (!window.id.startsWith(SCOPED_WINDOW_PREFIX)) return true;
  return model !== null && scopeToken(model).includes(window.id.slice(SCOPED_WINDOW_PREFIX.length));
}

/** The usage window a streamed rate-limit type refers to, under the id probes give it. */
export function claudeRateLimitWindowId(
  type: string,
  names: ClaudeScopedLimitNames,
): string | undefined {
  if (type === "overage") return SPENDING_CAP.id;
  if (type !== OVERAGE_INCLUDED_EVENT_TYPE) return type;
  return names.overageIncluded === undefined ? undefined : scopedWindowId(names.overageIncluded);
}

function weeklyFamily(displayName: string) {
  return {
    kind: "weekly",
    label: `Weekly · ${displayName}`,
    windowDurationMins: WEEK_MINS,
    model: displayName,
  } as const;
}

/** A non-negative amount in minor units, written in major units with `exponent` decimals. */
function formatMinorUnits(amountMinor: number, exponent: number): string {
  return (Math.max(0, amountMinor) / 10 ** exponent).toFixed(exponent);
}

const ISO_CURRENCY = /^[A-Z]{3}$/;

/** Intl accepts any well-formed ISO 4217 code and gives an unknown one two decimals. */
function currencyExponent(currency: string): number {
  return (
    new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/** What extra usage has left this billing period: the spend budget, else the extra-usage limit. */
function readClaudeCredits(
  rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>,
): ServerProviderUsageCredits | undefined {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  const spendCurrency = spend?.limit.currency.trim();
  if (
    spend?.enabled &&
    spendCurrency &&
    spendCurrency === spend.used.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
  ) {
    return {
      balance: formatMinorUnits(
        spend.limit.amount_minor - spend.used.amount_minor,
        spend.limit.exponent,
      ),
      currency: spendCurrency,
      unlimited: false,
    };
  }
  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  // Extra-usage amounts are minor units of `currency`, which the CLI takes as USD when absent.
  const currency = extra.currency?.trim().toUpperCase() || "USD";
  if (!ISO_CURRENCY.test(currency)) return { unlimited: extra.monthly_limit === null };
  if (extra.monthly_limit === null) return { currency, unlimited: true };
  if (typeof extra.used_credits !== "number" || !Number.isFinite(extra.monthly_limit)) {
    return { currency, unlimited: false };
  }
  // The endpoint states the scale as `decimal_places`, which the pinned SDK does not type yet.
  const decimalPlaces = (extra as { readonly decimal_places?: unknown }).decimal_places;
  const exponent =
    typeof decimalPlaces === "number" && Number.isInteger(decimalPlaces) && decimalPlaces >= 0
      ? Math.min(decimalPlaces, 6)
      : currencyExponent(currency);
  return {
    balance: formatMinorUnits(extra.monthly_limit - extra.used_credits, exponent),
    currency,
    unlimited: false,
  };
}

function percentFromAmounts(used: number | null | undefined, limit: number | null | undefined) {
  if (
    typeof used !== "number" ||
    typeof limit !== "number" ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined;
  }
  const percent = (used / limit) * 100;
  return Number.isFinite(percent) ? clampPercent(percent) : undefined;
}

function readSpendPercent(rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>) {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  // Minor-unit ratios require matching currency and scale; spend.percent is rounded.
  if (
    spend?.enabled &&
    spend.used.currency.trim().length > 0 &&
    spend.used.currency.trim() === spend.limit.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
  ) {
    const percent = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor);
    if (percent !== undefined) return percent;
  }

  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization;
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0
    ? clampPercent(percent)
    : undefined;
}

function validUtilization(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function makeWindow(
  definition: Omit<ServerProviderUsageWindow, "usedPercent">,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  return {
    ...definition,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

// The CLI can be newer than the SDK. Keep only known codes, never arbitrary provider text.
const overageDisabledReasons = new Set<SDKRateLimitInfo["overageDisabledReason"]>([
  "overage_not_provisioned",
  "org_level_disabled",
  "org_level_disabled_until",
  "out_of_credits",
  "seat_tier_level_disabled",
  "member_level_disabled",
  "seat_tier_zero_credit_limit",
  "group_zero_credit_limit",
  "member_zero_credit_limit",
  "org_service_level_disabled",
  "no_limits_configured",
  "fetch_error",
  "unknown",
]);

function readOverage(info: SDKRateLimitInfo): ProviderUsageLimitsUpdate["overage"] {
  const {
    overageStatus: status,
    overageEnabled: enabled,
    overageDisabledReason: disabledReason,
  } = info;
  // Match the turn adapter when old and new CLI flags coexist.
  const inUse = info.overageInUse === true || info.isUsingOverage === true;
  const overage = {
    ...(typeof enabled === "boolean" ? { enabled } : {}),
    ...(inUse || info.overageInUse === false || info.isUsingOverage === false ? { inUse } : {}),
    ...(status === "allowed" || status === "allowed_warning" || status === "rejected"
      ? { status }
      : {}),
    ...(disabledReason && overageDisabledReasons.has(disabledReason) ? { disabledReason } : {}),
  };
  return Object.keys(overage).length ? overage : undefined;
}

/** Stream utilization is 0-1. Drop unnamed overage buckets until probed to avoid unreconcilable rows. */
export function claudeRateLimitEventToUpdate(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ProviderUsageLimitsUpdate | undefined {
  // Recent CLIs report all subscription windows even when get_usage is unavailable
  // for setup-token authentication. The pinned SDK does not type this field yet.
  const unified = (info as { readonly unifiedWindows?: unknown }).unifiedWindows;
  const rows = new Map<string, ServerProviderUsageWindow>();
  const add = (type: string, utilization: unknown, reset: number | undefined) => {
    if (!validUtilization(utilization)) return;
    const id = claudeRateLimitWindowId(type, names);
    if (!id) return;
    const definition =
      type === "overage"
        ? SPENDING_CAP
        : type === OVERAGE_INCLUDED_EVENT_TYPE && names.overageIncluded
          ? { id, ...weeklyFamily(names.overageIncluded) }
          : RATE_WINDOWS.find((window) => window.id === type);
    if (!definition) return;
    // A top-level update supersedes its unified snapshot but may omit its reset.
    const resetsAt = isoFromEpochSeconds(reset) ?? rows.get(id)?.resetsAt;
    rows.delete(id);
    rows.set(id, makeWindow(definition, Math.min(1, utilization) * 100, resetsAt));
  };
  if (typeof unified === "object" && unified !== null && !Array.isArray(unified)) {
    for (const [type, window] of Object.entries(unified as Record<string, unknown>)) {
      if (typeof window !== "object" || window === null || !("utilization" in window)) continue;
      const reset =
        "resetsAt" in window && typeof window.resetsAt === "number" ? window.resetsAt : undefined;
      add(type, window.utilization, reset);
    }
  }
  if (info.rateLimitType) {
    add(
      info.rateLimitType,
      info.utilization,
      info.resetsAt ?? (info.rateLimitType === "overage" ? info.overageResetsAt : undefined),
    );
  }
  const overage = readOverage(info);
  if (!rows.size && !overage) return undefined;
  const windows = [...rows.values()];
  return {
    windows,
    ...(windows.some((window) => window.scope !== "spending-cap")
      ? { available: true as const }
      : {}),
    ...(overage ? { overage } : {}),
  };
}

/** get_usage percentages are already 0-100. */
export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly checkedAt: string;
  readonly allowStreamedLimits?: boolean;
}): { readonly limits: ServerProviderUsageLimits; readonly names: ClaudeScopedLimitNames } {
  const { response, checkedAt } = input;
  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason:
          response.rate_limits_available || input.allowStreamedLimits
            ? "probeFailed"
            : "unsupported",
        ...(!response.rate_limits_available && input.allowStreamedLimits
          ? {
              message:
                "This Claude login cannot probe limits. Limits will appear when a turn reports them.",
            }
          : {}),
      }),
      names: { overageIncluded: undefined },
    };
  }
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const definition of RATE_WINDOWS) {
    const window = response.rate_limits[definition.id];
    if (!window || !validUtilization(window.utilization)) continue;
    windows.set(
      definition.id,
      makeWindow(definition, window.utilization, isoFromString(window.resets_at)),
    );
  }
  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined;
  const scoped = response.rate_limits.model_scoped;
  for (const entry of Array.isArray(scoped) ? scoped : []) {
    if (
      typeof entry?.display_name !== "string" ||
      !entry.display_name.trim() ||
      !validUtilization(entry.utilization)
    )
      continue;
    overageIncluded ??= entry.display_name;
    const id = scopedWindowId(entry.display_name);
    if (windows.has(id)) continue;
    windows.set(
      id,
      makeWindow(
        { id, ...weeklyFamily(entry.display_name) },
        entry.utilization,
        isoFromString(entry.resets_at),
      ),
    );
  }
  const spendPercent = readSpendPercent(response.rate_limits);
  const extra = response.rate_limits.extra_usage;
  if (spendPercent !== undefined) {
    windows.set(SPENDING_CAP.id, { ...SPENDING_CAP, usedPercent: spendPercent });
  }
  const credits = readClaudeCredits(response.rate_limits);
  return {
    limits: {
      ...makeUsageLimits({ checkedAt, windows: windows.values() }),
      ...(extra?.is_enabled && extra.monthly_limit === 0 ? { zeroSpendCap: true } : {}),
      ...(credits ? { credits } : {}),
    },
    names: { overageIncluded },
  };
}

export const recordClaudeUsageResponse = (
  namesRef: Ref.Ref<ClaudeScopedLimitNames>,
  input: Parameters<typeof claudeUsageResponseToLimits>[0],
): Effect.Effect<ServerProviderUsageLimits> => {
  const { limits, names } = claudeUsageResponseToLimits(input);
  return Ref.set(namesRef, names).pipe(Effect.as(limits));
};
