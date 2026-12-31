import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { claudeScopedWindowId } from "@t3tools/shared/usageLimits";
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

const WINDOWS: Readonly<
  Record<string, Pick<ServerProviderUsageWindow, "kind" | "label" | "windowDurationMins">>
> = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
};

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

function scopedWindow(
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  return {
    id: claudeScopedWindowId(displayName),
    kind: "weekly",
    label: displayName,
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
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

type ClaudeRateLimits = NonNullable<SDKControlGetUsageResponse["rate_limits"]>;

function readSpendBudget(rateLimits: ClaudeRateLimits) {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  // Minor-unit ratios require matching currency and scale; spend.percent is rounded.
  return spend?.enabled &&
    spend.used.currency.trim().length > 0 &&
    spend.used.currency.trim() === spend.limit.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
    ? { used: spend.used.amount_minor, limit: spend.limit.amount_minor }
    : undefined;
}

function readSpendPercent(rateLimits: ClaudeRateLimits) {
  const budget = readSpendBudget(rateLimits);
  const budgetPercent = percentFromAmounts(budget?.used, budget?.limit);
  if (budgetPercent !== undefined) return budgetPercent;

  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization;
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0
    ? clampPercent(percent)
    : undefined;
}

function creditsHaveRoom(rateLimits: ClaudeRateLimits, spendPercent: number | undefined) {
  const extra = rateLimits.extra_usage;
  const cap =
    readSpendBudget(rateLimits)?.limit ?? (extra?.is_enabled ? extra.monthly_limit : undefined);
  if (cap === undefined || cap === 0) return false;
  // A null cap is unlimited; a cap without a readable spend proves nothing.
  return spendPercent === undefined ? cap === null : spendPercent < 100;
}

/**
 * `model_scoped` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up.
 */
interface ModelScopedWindow {
  readonly display_name: string;
  readonly utilization: number | null;
  readonly resets_at: string | null;
}

function readModelScoped(rateLimits: object): ReadonlyArray<ModelScopedWindow> {
  const raw = (rateLimits as { readonly model_scoped?: unknown }).model_scoped;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is ModelScopedWindow =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as ModelScopedWindow).display_name === "string",
  );
}

function isoFromEpochSeconds(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function makeWindow(
  id: keyof typeof WINDOWS & string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window = WINDOWS[id]!;
  return {
    id,
    ...window,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** The SDK types this on rate limit events but not on the blocked assistant replies that repeat it. */
interface ClaudeRateLimitInfo {
  readonly status: string;
  readonly rateLimitType?: unknown;
  readonly utilization?: unknown;
  readonly resetsAt?: unknown;
  readonly overageStatus?: string;
  readonly overageDisabledReason?: unknown;
  readonly overageEnabled?: boolean;
  readonly isUsingOverage?: boolean;
  readonly overageInUse?: boolean;
  readonly errorCode?: unknown;
}

export function claudeOverageAllowed(
  info: Omit<ClaudeRateLimitInfo, "status">,
): boolean | undefined {
  if (
    info.overageStatus === "rejected" ||
    (typeof info.overageDisabledReason === "string" &&
      info.overageDisabledReason.length > 0 &&
      info.overageDisabledReason !== "fetch_error") ||
    info.overageEnabled === false ||
    info.errorCode === "credits_required"
  )
    return false;
  if (
    info.overageStatus === "allowed" ||
    info.overageStatus === "allowed_warning" ||
    info.isUsingOverage ||
    info.overageInUse
  )
    return true;
  return undefined;
}

/** Stream utilization is 0-1. Drop unnamed overage buckets until probed to avoid unreconcilable rows. */
function rateLimitWindow(info: ClaudeRateLimitInfo, names: ClaudeScopedLimitNames) {
  const type = info.rateLimitType;
  if (typeof type !== "string" || typeof info.utilization !== "number") return undefined;
  const usedPercent = info.utilization * 100;
  const resetsAt = isoFromEpochSeconds(info.resetsAt);
  if (type in WINDOWS) {
    const window = makeWindow(type, usedPercent, resetsAt);
    if (resetsAt) return window;
    // Omit duration without a reset so borrowed weekly timestamps do not gain session pace.
    const { windowDurationMins: _, ...withoutDuration } = window;
    return withoutDuration;
  }
  if (type === OVERAGE_INCLUDED_EVENT_TYPE && names.overageIncluded) {
    return scopedWindow(names.overageIncluded, usedPercent, resetsAt);
  }
  return undefined;
}

export function claudeRateLimitEventToUpdate(
  info: ClaudeRateLimitInfo,
  names: ClaudeScopedLimitNames,
  previous?: ServerProviderUsageLimits,
): ProviderUsageLimitsUpdate | undefined {
  const window = rateLimitWindow(info, names);
  const overage = claudeOverageAllowed(info);
  const windows: ServerProviderUsageWindow[] = [];
  if (window) {
    if (overage === undefined && info.status !== "rejected") windows.push(window);
    else windows.push({ ...window, overageAllowed: overage === true });
  }
  // A denial can arrive on the credit bucket alone, without a plan window or utilization.
  // Repeat it for windows already denied: a probe in flight may still report credits.
  if (overage === false || (info.rateLimitType === "overage" && info.status === "rejected")) {
    for (const prior of previous?.windows ?? []) {
      if (prior.id !== "monthly_spend" && prior.id !== window?.id)
        windows.push({ ...prior, overageAllowed: false });
    }
  }
  return windows.length ? { windows } : undefined;
}

/** get_usage percentages are already 0-100. */
export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly checkedAt: string;
}): { readonly limits: ServerProviderUsageLimits; readonly names: ClaudeScopedLimitNames } {
  const { response, checkedAt } = input;
  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: response.rate_limits_available ? "probeFailed" : "unsupported",
      }),
      names: { overageIncluded: undefined },
    };
  }
  const planWindows: ServerProviderUsageWindow[] = [];
  for (const id of Object.keys(WINDOWS)) {
    const window = response.rate_limits[id as "five_hour" | "seven_day"];
    if (!window || typeof window.utilization !== "number") continue;
    planWindows.push(makeWindow(id, window.utilization, isoFromString(window.resets_at)));
  }
  // An unstarted session has no clock; while the weekly limit is spent, it opens at the weekly reset.
  const session = planWindows.find((window) => window.id === "five_hour");
  const weekly = planWindows.find((window) => window.id === "seven_day");
  if (
    session &&
    session.usedPercent === 0 &&
    !session.resetsAt &&
    weekly?.resetsAt &&
    weekly.usedPercent >= 100
  ) {
    const { windowDurationMins: _, ...unstartedSession } = session;
    planWindows[planWindows.indexOf(session)] = { ...unstartedSession, resetsAt: weekly.resetsAt };
  }
  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined;
  for (const entry of readModelScoped(response.rate_limits)) {
    if (typeof entry.utilization !== "number") continue;
    planWindows.push(
      scopedWindow(entry.display_name, entry.utilization, isoFromString(entry.resets_at)),
    );
    overageIncluded ??= entry.display_name;
  }
  const spendPercent = readSpendPercent(response.rate_limits);
  const extra = response.rate_limits.extra_usage;
  const windows = creditsHaveRoom(response.rate_limits, spendPercent)
    ? planWindows.map((window) => ({ ...window, overageAllowed: true }))
    : planWindows;
  if (spendPercent !== undefined) {
    windows.push({
      id: "monthly_spend",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: spendPercent,
    });
  }
  return {
    limits: {
      ...makeUsageLimits({ checkedAt, windows }),
      ...(extra?.is_enabled && extra.monthly_limit === 0 ? { zeroSpendCap: true } : {}),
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
