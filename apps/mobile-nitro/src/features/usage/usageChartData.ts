import type { UsageProviderKind } from "@t3tools/contracts";
import type { DailyTotals } from "@t3tools/shared/usageMerge";

import { PROVIDER_ORDER } from "./usageProviders.ts";

export type UsageChartMetric = "cost" | "tokens";

export interface UsageChartBar {
  readonly day: string;
  readonly height: number;
  /** Bottom-first, empty providers left out. */
  readonly segments: readonly { readonly provider: UsageProviderKind; readonly height: number }[];
}

/** One stacked bar per period, scaled so the tallest period fills `height`. */
export function buildChartBars(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  height: number,
): readonly UsageChartBar[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  const periods = days.map((day) => {
    const totals = byDay.get(day);
    const values = PROVIDER_ORDER.flatMap((provider) => {
      const entry = totals?.byProvider.get(provider);
      const value = entry === undefined ? 0 : metric === "cost" ? entry.costUsd : entry.totalTokens;
      return value > 0 ? [{ provider, value }] : [];
    });
    return { day, values, total: values.reduce((sum, entry) => sum + entry.value, 0) };
  });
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
