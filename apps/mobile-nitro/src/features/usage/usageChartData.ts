import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { formatUsageCost } from "@t3tools/shared/usageFormatCopy";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { msg, type M } from "gt-i18n";

import { PROVIDER_LABEL, PROVIDER_ORDER } from "./usageProviders.ts";

export type UsageChartMetric = "cost" | "tokens";

export interface UsageChartDay {
  readonly day: string;
  readonly total: number;
  /** Bottom-first, empty providers left out. */
  readonly values: readonly { readonly provider: UsageProviderKind; readonly value: number }[];
}

export interface UsageChartBar {
  readonly day: string;
  readonly height: number;
  /** Bottom-first, empty providers left out. */
  readonly segments: readonly { readonly provider: UsageProviderKind; readonly height: number }[];
}

/** A free or unpriced call has no bar height but is still activity when scrubbing. */
export function formatChartSelection(
  period: DailyTotals | undefined,
  metric: UsageChartMetric,
  resolve: M,
  locale: string,
) {
  const format = (entry: Omit<DailyTotals, "day" | "byProvider"> | undefined) =>
    metric === "cost"
      ? (formatUsageCost(entry, resolve, locale) ??
        resolve(msg({ context: "model with no known price" })`Unpriced`))
      : formatTokens(entry?.totalTokens ?? 0, locale);
  const providers = PROVIDER_ORDER.flatMap((provider) => {
    const entry = period?.byProvider.get(provider);
    return entry && entry.records > 0 ? [`${PROVIDER_LABEL[provider]} ${format(entry)}`] : [];
  });
  return {
    total: format(period),
    detail: providers.join(" · ") || resolve(msg("No activity in this window.")),
  };
}

/** Raw stacked totals per period in chart order. */
export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
): readonly UsageChartDay[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  return days.map((day) => {
    const totals = byDay.get(day);
    const values = PROVIDER_ORDER.flatMap((provider) => {
      const entry = totals?.byProvider.get(provider);
      const value = entry === undefined ? 0 : metric === "cost" ? entry.costUsd : entry.totalTokens;
      return value > 0 ? [{ provider, value }] : [];
    });
    return { day, values, total: values.reduce((sum, entry) => sum + entry.value, 0) };
  });
}

/** One stacked bar per period, scaled so the tallest period fills `height`. */
export function buildChartBars(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  height: number,
): readonly UsageChartBar[] {
  const periods = buildChartDays(days, daily, metric);
  const peak = periods.reduce((max, period) => Math.max(max, period.total), 0);
  const scale = peak === 0 ? 0 : height / peak;
  return periods.map((period) => ({
    day: period.day,
    height: period.total * scale,
    segments: period.values.map((entry) => ({
      provider: entry.provider,
      height: entry.value * scale,
    })),
  }));
}
