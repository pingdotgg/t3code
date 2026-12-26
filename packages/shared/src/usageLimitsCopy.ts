import {
  DEFAULT_USAGE_QUOTA_EFFICIENCY_SCALE,
  DEFAULT_USAGE_USD_TO_IDR_RATE,
  type UsageQuotaEfficiencyScale,
} from "@t3tools/contracts/settings";
import type {
  QuotaModelTokenEfficiency,
  QuotaModelTokenEfficiencyUnavailableReason,
  QuotaTokenEfficiency,
  QuotaTokenEfficiencyComparison,
  QuotaTokenEfficiencyNotComparableReason,
  QuotaTokenEfficiencyUnavailableReason,
} from "@t3tools/contracts/usage";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { mSource, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatDeltaPercent, formatIdrCompact, formatIdrRate, formatUsd } from "./usageFormat.ts";
import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  collectLimitNotices as collectLimitNoticesWith,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  type LimitPool,
  type LimitPresentations,
  limitsNotice as limitsNoticeWith,
  type ResetCreditChoice,
  resetCountdown,
} from "./usageLimits.ts";
import {
  computeSubscriptionWindowCost,
  formatQuotaTokensPerPercent,
  type FormattedQuotaTokensPerPercent,
  resolveSubscriptionMonthlyPriceUsd,
} from "./usageQuotaEfficiency.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CURSOR_USAGE_WINDOW_COPY: Readonly<
  Record<string, { readonly label: string | Msg; readonly description: string }>
> = {
  totalPercentUsed: {
    label: msg({ context: "usage limit covering the whole plan" })`Overall`,
    description: msg("All usage on your plan this billing cycle."),
  },
  autoPercentUsed: {
    label: msg("Cursor Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  apiPercentUsed: {
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
};

/** @public */
export function cursorUsageWindowDetails(id: string, pool: LimitPool, resolve: M = mSource) {
  const details = cursorUsageWindowDetailsBase(id, pool);
  const copy = CURSOR_USAGE_WINDOW_COPY[id];
  if (!details || !copy) return details;
  return {
    ...details,
    label: details.label === null ? null : resolve(copy.label),
    description: details.description === undefined ? undefined : resolve(copy.description),
  };
}

/** @public */
export function collectExternalUsageLinks(presentations: LimitPresentations, resolve: M = mSource) {
  return collectExternalUsageLinksWith(presentations, (provider, environment) =>
    resolve(msg`${{ provider }} on ${{ environment }}`),
  );
}

const limitNoticeCopy = (resolve: M) => ({
  needsUsageAccess: () => resolve(msg("Allow usage access to show this agent's limits.")),
  unsupported: () => resolve(msg("This account has no subscription limits.")),
  probeFailed: () => resolve(msg("Could not read limits.")),
  noLimitsReported: () => resolve(msg("No limits reported.")),
  unreadProviders: (source: string, providers: string) =>
    resolve(msg`${{ source }}: No Codex, Claude, or Grok accounts. Skipped ${{ providers }}.`),
  noAccountsReported: (source: string) => resolve(msg`${{ source }}: No accounts reported.`),
});

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: M = mSource,
): string | null {
  return limitsNoticeWith(limits, limitNoticeCopy(resolve));
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: M = mSource,
): readonly string[] {
  return collectLimitNoticesWith(presentations, limitNoticeCopy(resolve));
}

/** @public */
export function formatDuration(ms: number, resolve: M = mSource): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg`${{ days }}d ${{ hours }}h`);
  if (hours > 0) return resolve(msg`${{ hours }}h ${{ minutes }}m`);
  // Time still left under a minute counts as a minute, so a countdown never reads "0m" early.
  return resolve(msg`${{ minutes: remaining > 0 ? Math.max(1, minutes) : 0 }}m`);
}

/** @public */
export function resetCreditChoices(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: M = mSource,
): ReadonlyArray<ResetCreditChoice> {
  const expiresIn = (at: string | undefined) =>
    at ? formatDuration(Date.parse(at) - now, resolve) : null;
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expires = expiresIn(option.expiresAt);
      const values = { label: option.label, count: option.availableCount };
      return {
        key: option.creditId,
        summary: expires
          ? resolve(
              msg`${{ label: values.label }} · ${{ count: values.count }} left · expires in ${{ expires }}`,
            )
          : resolve(msg`${{ label: values.label }} · ${{ count: values.count }} left`),
        actionLabel: resolve(msg({ context: "button that redeems a reset credit" })`Use`),
        confirmDescription: resolve(
          msg`${{ label: option.label }}: ${{ description: option.description }} This cannot be undone.`,
        ),
        availableCount: option.availableCount,
        input: { ...input, creditId: option.creditId },
      };
    });
  }
  const count = credits.availableCount;
  const expires = expiresIn(credits.nextExpiresAt);
  return [
    {
      key: "next",
      summary:
        count === 0
          ? resolve(msg("No reset credits banked"))
          : compact
            ? expires
              ? resolve(msg`${{ count }} banked · expires in ${{ expires }}`)
              : resolve(msg`${{ count }} banked`)
            : expires
              ? resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked · next expires in ${{ expires }}`,
                      other: part`${{ count }} reset credits banked · next expires in ${{ expires }}`,
                    },
                  )}`,
                )
              : resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked`,
                      other: part`${{ count }} reset credits banked`,
                    },
                  )}`,
                ),
      actionLabel: resolve(msg("Use reset")),
      confirmDescription: resolve(
        msg(
          "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
        ),
      ),
      availableCount: count,
      input,
    },
  ];
}

/**
 * `full` reads "resets in 2h 5m", `in` reads "in 2h 5m", `refill` reads "↻ 2h 5m".
 * @public
 */
export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: M = mSource,
  style: "full" | "in" | "refill" = "full",
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return resolve(msg("resets now"));
  if (countdown.kind === "momentarily") return resolve(msg("Resets momentarily"));
  const duration = formatDuration(countdown.ms, resolve);
  if (style === "in") {
    return resolve(msg({ context: "time until a usage window resets" })`in ${{ duration }}`);
  }
  if (style === "refill") return resolve(msg`↻ ${{ duration }}`);
  return resolve(msg`resets in ${{ duration }}`);
}

/** @public */
export const QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL = msg("Estimated");

/** @public */
export const QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL = msg("Unavailable");

/** @public */
export const QUOTA_TOKEN_EFFICIENCY_TOOLTIP = msg(
  "Tokens recorded by T3 in this window divided by the quota percentage used. Excludes usage outside T3; not a measured quota capacity.",
);

/** @public */
export const QUOTA_TOKEN_EFFICIENCY_SO_FAR_LABEL = msg("So far");

/** @public */
export const QUOTA_TOKEN_EFFICIENCY_PARTIAL_COMPARE_LABEL = msg("So far vs previous full cycle");

/** @public */
export const QUOTA_TOKEN_EFFICIENCY_COMPARISON_TOOLTIP = msg(
  "Change in tokens recorded by T3 per quota percent compared to the previous cycle. It may reflect changes in usage mix or outside-T3 usage and is not proof the provider changed capacity.",
);

const QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_REASONS: Readonly<
  Record<QuotaTokenEfficiencyUnavailableReason, string>
> = {
  below_min_percent: msg("Less than 1% used (too noisy)"),
  window_unknown: msg("Window boundaries unknown"),
  incomplete_history: msg("Incomplete cycle history"),
  tokens_missing: msg("Token records unavailable"),
  account_mismatch: msg("Account identity mismatch"),
  usage_outside_t3: msg("Usage outside T3 likely"),
};

const QUOTA_MODEL_TOKEN_EFFICIENCY_REASONS: Readonly<
  Record<QuotaModelTokenEfficiencyUnavailableReason, string>
> = {
  mixed_usage: msg("Mixed usage"),
  not_enough_history: msg("Not enough history"),
  no_quota_pool: msg("No quota pool"),
  account_mismatch: msg("Account identity mismatch"),
  tokens_missing: msg("Token records unavailable"),
};

const QUOTA_EFFICIENCY_NOT_COMPARABLE_REASONS: Readonly<
  Record<QuotaTokenEfficiencyNotComparableReason, string>
> = {
  no_previous_cycle: msg("No previous cycle to compare"),
  incomplete_previous_cycle: msg("Previous cycle incomplete"),
  scope_mismatch: msg("Different window or account scope"),
  ...QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_REASONS,
  mixed_usage: msg("Mixed usage"),
  not_enough_history: msg("Not enough history"),
  no_quota_pool: msg("No quota pool"),
};

/** @public */
export function formatQuotaTokenEfficiencyUnavailableReason(
  reason: QuotaTokenEfficiencyUnavailableReason,
  resolve: M = mSource,
): string {
  return resolve(QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_REASONS[reason]);
}

/** @public */
export type QuotaTokenEfficiencyDisplay =
  | {
      readonly kind: "estimate";
      readonly label: string;
      readonly valueText: string;
      readonly text: string;
      /** Alias of `subscriptionCostText`: prorated subscription cost per unit of `scale`. */
      readonly costText: string | null;
      /** Alias of `subscriptionSpentText`: subscription amount already spent in the window. */
      readonly spentText: string | null;
      /** `~$0.63 (Rp 11.8K)` prorated subscription cost per unit of `scale`, or null. */
      readonly subscriptionCostText: string | null;
      /** `$37.50 (Rp 708.8K)` subscription amount already spent in the window, or null. */
      readonly subscriptionSpentText: string | null;
      /** `$250.00/mo ÷ 4 · auto (Ultra)` formula basis for the popover, or null. */
      readonly subscriptionBasisText: string | null;
      /** True for a window shorter than 5 days: a burst cap inside the paid cycle. */
      readonly subscriptionIs5hBurst: boolean;
      /** `~$1.42 (Rp 26.8K)` API-equivalent value per unit of `scale`, or null. */
      readonly apiCostText: string | null;
      /** `$85.20 (Rp 1.61M)` API-equivalent value already recorded, kept for ROI. */
      readonly apiSpentText: string | null;
      /** True when part of the matched usage had unknown pricing. */
      readonly costPartial: boolean;
      readonly rateText: string;
      readonly scale: UsageQuotaEfficiencyScale;
      readonly tooltip: string;
    }
  | {
      readonly kind: "unavailable";
      readonly label: string;
      readonly reasonText: string;
      readonly tooltip: string;
    };

/** Per-screen overrides for the quota efficiency readout; every field falls back to the default. */
export interface QuotaEfficiencyDisplayOptions {
  readonly scale?: UsageQuotaEfficiencyScale | undefined;
  readonly usdToIdrRate?: number | undefined;
  /** Usage provider key (`claude`, `codex`, `cursor`, `antigravity`, `opencode`) or driver kind. */
  readonly provider?: string | undefined;
  /** Plan string the account reported, used for subscription price auto-detection. */
  readonly plan?: string | null | undefined;
  readonly windowKind?: string | null | undefined;
  readonly windowDurationMins?: number | null | undefined;
  readonly subscriptionPricesUsd?: Readonly<Record<string, number>> | undefined;
}

interface ResolvedQuotaEfficiencyDisplayOptions {
  readonly scale: UsageQuotaEfficiencyScale;
  readonly usdToIdrRate: number;
  readonly provider: string | undefined;
  readonly plan: string | null | undefined;
  readonly windowKind: string | null | undefined;
  readonly windowDurationMins: number | null | undefined;
  readonly subscriptionPricesUsd: Readonly<Record<string, number>> | undefined;
}

function resolveQuotaEfficiencyDisplayOptions(
  options?: QuotaEfficiencyDisplayOptions,
): ResolvedQuotaEfficiencyDisplayOptions {
  return {
    scale: options?.scale ?? DEFAULT_USAGE_QUOTA_EFFICIENCY_SCALE,
    usdToIdrRate: options?.usdToIdrRate ?? DEFAULT_USAGE_USD_TO_IDR_RATE,
    provider: options?.provider,
    plan: options?.plan,
    windowKind: options?.windowKind,
    windowDurationMins: options?.windowDurationMins,
    subscriptionPricesUsd: options?.subscriptionPricesUsd,
  };
}

function formatTokensPerPercentText(
  formatted: FormattedQuotaTokensPerPercent,
  resolve: M,
  scale: UsageQuotaEfficiencyScale,
): string {
  if (scale === "per_100_percent") {
    return formatted.unit === "B"
      ? resolve(msg`~${{ value: formatted.value }}B tokens / 100%`)
      : formatted.unit === "M"
        ? resolve(msg`~${{ value: formatted.value }}M tokens / 100%`)
        : resolve(msg`~${{ value: formatted.value }}K tokens / 100%`);
  }
  return formatted.unit === "B"
    ? resolve(msg`~${{ value: formatted.value }}B tokens / 1%`)
    : formatted.unit === "M"
      ? resolve(msg`~${{ value: formatted.value }}M tokens / 1%`)
      : resolve(msg`~${{ value: formatted.value }}K tokens / 1%`);
}

/** `~$1.42 (Rp 26.8K)` per unit of the chosen scale; unpriceable usage yields null, never `$0`. */
function formatCostText(
  costUsd: number,
  usdToIdrRate: number,
  locale: string | undefined,
  approximate: boolean,
): string {
  const usd = `${approximate ? "~" : ""}${formatUsd(costUsd, locale)}`;
  return `${usd} (${formatIdrCompact(costUsd * usdToIdrRate, locale)})`;
}

interface SubscriptionCostTexts {
  readonly costText: string | null;
  readonly spentText: string | null;
  readonly basisText: string | null;
  readonly is5hBurst: boolean;
}

/**
 * Prorates the flat subscription price over the window. API token rates stay in `apiCostText`;
 * on a subscription the user paid the plan, not the token meter.
 */
function formatSubscriptionCostTexts(input: {
  readonly provider: string | undefined;
  readonly plan: string | null | undefined;
  readonly windowKind: string | null | undefined;
  readonly windowDurationMins: number | null | undefined;
  readonly subscriptionPricesUsd: Readonly<Record<string, number>> | undefined;
  readonly percentUsed: number;
  readonly scale: UsageQuotaEfficiencyScale;
  readonly usdToIdrRate: number;
  readonly locale: string | undefined;
}): SubscriptionCostTexts {
  const resolved =
    input.provider === undefined
      ? null
      : resolveSubscriptionMonthlyPriceUsd({
          provider: input.provider,
          plan: input.plan,
          overrides: input.subscriptionPricesUsd,
        });
  if (resolved === null) {
    return { costText: null, spentText: null, basisText: null, is5hBurst: false };
  }
  const cost = computeSubscriptionWindowCost({
    monthlyUsd: resolved.monthlyUsd,
    windowKind: input.windowKind,
    windowDurationMins: input.windowDurationMins,
    percentUsed: input.percentUsed,
    scale: input.scale,
    usdToIdrRate: input.usdToIdrRate,
  });
  if (cost === null) {
    // Shorter than 5 days: a burst cap inside the weekly or monthly subscription.
    return { costText: null, spentText: null, basisText: null, is5hBurst: true };
  }
  const monthlyText = `${formatUsd(resolved.monthlyUsd, input.locale)}/mo`;
  const formula = cost.periodKind === "weekly" ? `${monthlyText} ÷ 4` : monthlyText;
  const sourceText =
    resolved.source === "override"
      ? "custom"
      : resolved.planLabel === null
        ? "auto"
        : `auto (${resolved.planLabel})`;
  return {
    costText: formatCostText(cost.costUsdAtScale, input.usdToIdrRate, input.locale, true),
    spentText: formatCostText(cost.spentUsd, input.usdToIdrRate, input.locale, false),
    basisText: `${formula} · ${sourceText}`,
    is5hBurst: false,
  };
}

/** @public */
export function formatQuotaTokenEfficiencyDisplay(
  efficiency: QuotaTokenEfficiency,
  locale?: string,
  resolve: M = mSource,
  options?: QuotaEfficiencyDisplayOptions,
): QuotaTokenEfficiencyDisplay {
  const tooltip = resolve(QUOTA_TOKEN_EFFICIENCY_TOOLTIP);
  if (efficiency.kind === "unavailable") {
    return {
      kind: "unavailable",
      label: resolve(QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL),
      reasonText: formatQuotaTokenEfficiencyUnavailableReason(efficiency.reason, resolve),
      tooltip,
    };
  }
  const {
    scale,
    usdToIdrRate,
    provider,
    plan,
    windowKind,
    windowDurationMins,
    subscriptionPricesUsd,
  } = resolveQuotaEfficiencyDisplayOptions(options);
  const formatted = formatQuotaTokensPerPercent(efficiency.tokensPerPercent, locale, scale);
  if (formatted === null) {
    return {
      kind: "unavailable",
      label: resolve(QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL),
      reasonText: formatQuotaTokenEfficiencyUnavailableReason("tokens_missing", resolve),
      tooltip,
    };
  }
  const valueText = formatTokensPerPercentText(formatted, resolve, scale);
  const perScaleMultiplier = scale === "per_100_percent" ? 100 : 1;
  const apiCostUsdPerScale =
    efficiency.costUsdPerPercent === undefined
      ? null
      : efficiency.costUsdPerPercent * perScaleMultiplier;
  const subscription = formatSubscriptionCostTexts({
    provider,
    plan,
    windowKind,
    windowDurationMins,
    subscriptionPricesUsd,
    percentUsed: efficiency.percentUsed,
    scale,
    usdToIdrRate,
    locale,
  });
  return {
    kind: "estimate",
    label: resolve(QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL),
    valueText,
    text: `${resolve(QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL)}: ${valueText}`,
    costText: subscription.costText,
    spentText: subscription.spentText,
    subscriptionCostText: subscription.costText,
    subscriptionSpentText: subscription.spentText,
    subscriptionBasisText: subscription.basisText,
    subscriptionIs5hBurst: subscription.is5hBurst,
    apiCostText:
      apiCostUsdPerScale === null
        ? null
        : formatCostText(apiCostUsdPerScale, usdToIdrRate, locale, true),
    apiSpentText:
      efficiency.costUsd === undefined
        ? null
        : formatCostText(efficiency.costUsd, usdToIdrRate, locale, false),
    costPartial: efficiency.costPartial === true,
    rateText: `$1 = ${formatIdrRate(usdToIdrRate, locale)}`,
    scale,
    tooltip,
  };
}

/** @public */
export function formatQuotaTokenEfficiencyNotComparableReason(
  reason: QuotaTokenEfficiencyNotComparableReason,
  resolve: M = mSource,
): string {
  return resolve(QUOTA_EFFICIENCY_NOT_COMPARABLE_REASONS[reason]);
}

/** @public */
export function formatQuotaEfficiencyAbsoluteDelta(
  deltaTokensPerPercent: number,
  locale?: string,
  resolve: M = mSource,
  scale: UsageQuotaEfficiencyScale = DEFAULT_USAGE_QUOTA_EFFICIENCY_SCALE,
): string {
  const perHundred = scale === "per_100_percent";
  if (!Number.isFinite(deltaTokensPerPercent) || deltaTokensPerPercent === 0) {
    return resolve(perHundred ? msg("0 tokens / 100%") : msg("0 tokens / 1%"));
  }
  const formatted = formatQuotaTokensPerPercent(Math.abs(deltaTokensPerPercent), locale, scale);
  if (formatted === null) {
    return resolve(perHundred ? msg("0 tokens / 100%") : msg("0 tokens / 1%"));
  }
  const sign = deltaTokensPerPercent > 0 ? "+" : "-";
  if (perHundred) {
    return formatted.unit === "B"
      ? resolve(msg`${{ sign }}${{ value: formatted.value }}B tokens / 100%`)
      : formatted.unit === "M"
        ? resolve(msg`${{ sign }}${{ value: formatted.value }}M tokens / 100%`)
        : resolve(msg`${{ sign }}${{ value: formatted.value }}K tokens / 100%`);
  }
  return formatted.unit === "B"
    ? resolve(msg`${{ sign }}${{ value: formatted.value }}B tokens / 1%`)
    : formatted.unit === "M"
      ? resolve(msg`${{ sign }}${{ value: formatted.value }}M tokens / 1%`)
      : resolve(msg`${{ sign }}${{ value: formatted.value }}K tokens / 1%`);
}

/** @public */
export type QuotaTokenEfficiencyComparisonDisplay =
  | {
      readonly kind: "comparison";
      readonly direction: "up" | "down" | "flat";
      readonly deltaText: string;
      readonly percentText: string | null;
      readonly currentText: string;
      readonly previousText: string;
      readonly partial: boolean;
      readonly scopeLabel: string | null;
      readonly tooltip: string;
    }
  | {
      readonly kind: "not_comparable";
      readonly reasonText: string;
      readonly tooltip: string;
    };

/** @public */
export function formatQuotaTokenEfficiencyComparisonDisplay(
  comparison: QuotaTokenEfficiencyComparison,
  locale?: string,
  resolve: M = mSource,
  options?: QuotaEfficiencyDisplayOptions,
): QuotaTokenEfficiencyComparisonDisplay {
  const tooltip = resolve(QUOTA_TOKEN_EFFICIENCY_COMPARISON_TOOLTIP);
  if (comparison.kind === "not_comparable") {
    return {
      kind: "not_comparable",
      reasonText: formatQuotaTokenEfficiencyNotComparableReason(comparison.reason, resolve),
      tooltip,
    };
  }
  const { scale } = resolveQuotaEfficiencyDisplayOptions(options);
  const formatSide = (tokensPerPercent: number): string => {
    const formatted = formatQuotaTokensPerPercent(tokensPerPercent, locale, scale);
    return formatted === null
      ? resolve(QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL)
      : formatTokensPerPercentText(formatted, resolve, scale);
  };
  return {
    kind: "comparison",
    direction: comparison.direction,
    deltaText: formatQuotaEfficiencyAbsoluteDelta(
      comparison.absoluteChange,
      locale,
      resolve,
      scale,
    ),
    percentText:
      comparison.percentChange === null
        ? null
        : formatDeltaPercent(
            comparison.percentChange,
            locale === undefined ? undefined : { locale },
          ),
    currentText: formatSide(comparison.currentTokensPerPercent),
    previousText: formatSide(comparison.previousTokensPerPercent),
    partial: comparison.partial,
    scopeLabel: comparison.partial ? resolve(QUOTA_TOKEN_EFFICIENCY_PARTIAL_COMPARE_LABEL) : null,
    tooltip,
  };
}

/** @public */
export type QuotaModelTokenEfficiencyDisplay =
  | {
      readonly kind: "estimate";
      readonly label: string;
      readonly valueText: string;
      readonly text: string;
      /** Alias of `subscriptionCostText`: prorated subscription cost per unit of `scale`. */
      readonly costText: string | null;
      /** Alias of `subscriptionSpentText`: subscription amount already spent in the window. */
      readonly spentText: string | null;
      /** `~$0.63 (Rp 11.8K)` prorated subscription cost per unit of `scale`, or null. */
      readonly subscriptionCostText: string | null;
      /** `$37.50 (Rp 708.8K)` subscription amount already spent in the window, or null. */
      readonly subscriptionSpentText: string | null;
      /** `$250.00/mo ÷ 4 · auto (Ultra)` formula basis for the popover, or null. */
      readonly subscriptionBasisText: string | null;
      /** True for a window shorter than 5 days: a burst cap inside the paid cycle. */
      readonly subscriptionIs5hBurst: boolean;
      /** `~$1.42 (Rp 26.8K)` API-equivalent value per unit of `scale`, or null. */
      readonly apiCostText: string | null;
      /** `$85.20 (Rp 1.61M)` API-equivalent value already recorded, kept for ROI. */
      readonly apiSpentText: string | null;
      /** True when part of the matched usage had unknown pricing. */
      readonly costPartial: boolean;
      readonly rateText: string;
      readonly scale: UsageQuotaEfficiencyScale;
      readonly tooltip: string;
    }
  | {
      readonly kind: "unavailable";
      readonly label: string;
      readonly reasonText: string;
      readonly tooltip: string;
    };

/** @public */
export function formatQuotaModelTokenEfficiencyDisplay(
  efficiency: QuotaModelTokenEfficiency,
  locale?: string,
  resolve: M = mSource,
  options?: QuotaEfficiencyDisplayOptions,
): QuotaModelTokenEfficiencyDisplay {
  const tooltip = resolve(QUOTA_TOKEN_EFFICIENCY_TOOLTIP);
  if (efficiency.kind === "unavailable") {
    return {
      kind: "unavailable",
      label: resolve(QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL),
      reasonText: resolve(QUOTA_MODEL_TOKEN_EFFICIENCY_REASONS[efficiency.reason]),
      tooltip,
    };
  }
  const {
    scale,
    usdToIdrRate,
    provider,
    plan,
    windowKind,
    windowDurationMins,
    subscriptionPricesUsd,
  } = resolveQuotaEfficiencyDisplayOptions(options);
  const formatted = formatQuotaTokensPerPercent(efficiency.tokensPerPercent, locale, scale);
  if (formatted === null) {
    return {
      kind: "unavailable",
      label: resolve(QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL),
      reasonText: resolve(QUOTA_MODEL_TOKEN_EFFICIENCY_REASONS.not_enough_history),
      tooltip,
    };
  }
  const valueText = formatTokensPerPercentText(formatted, resolve, scale);
  const perScaleMultiplier = scale === "per_100_percent" ? 100 : 1;
  const apiCostUsdPerScale =
    efficiency.costUsdPerPercent === undefined
      ? null
      : efficiency.costUsdPerPercent * perScaleMultiplier;
  const subscription = formatSubscriptionCostTexts({
    provider,
    plan,
    windowKind,
    windowDurationMins,
    subscriptionPricesUsd,
    percentUsed: efficiency.percentUsed,
    scale,
    usdToIdrRate,
    locale,
  });
  return {
    kind: "estimate",
    label: resolve(QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL),
    valueText,
    text: `${resolve(QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL)}: ${valueText}`,
    costText: subscription.costText,
    spentText: subscription.spentText,
    subscriptionCostText: subscription.costText,
    subscriptionSpentText: subscription.spentText,
    subscriptionBasisText: subscription.basisText,
    subscriptionIs5hBurst: subscription.is5hBurst,
    apiCostText:
      apiCostUsdPerScale === null
        ? null
        : formatCostText(apiCostUsdPerScale, usdToIdrRate, locale, true),
    apiSpentText:
      efficiency.costUsd === undefined
        ? null
        : formatCostText(efficiency.costUsd, usdToIdrRate, locale, false),
    costPartial: efficiency.costPartial === true,
    rateText: `$1 = ${formatIdrRate(usdToIdrRate, locale)}`,
    scale,
    tooltip,
  };
}
