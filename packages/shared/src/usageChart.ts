import type { UsageProviderKind } from "@t3tools/contracts/usage";

import type { DailyTotals } from "./usageMerge.ts";

export type UsageChartMetric = "cost" | "tokens";

export interface UsageChartValue {
  readonly provider: UsageProviderKind;
  readonly value: number;
}

export interface UsageChartDay {
  /** First day covered by this bar. */
  readonly day: string;
  /** Last day covered by this bar, inclusive. */
  readonly endDay: string;
  /** Number of periods (days or hours) aggregated into this bar. */
  readonly dayCount: number;
  /** Raw sum across the periods in this bar. */
  readonly total: number;
  readonly values: readonly UsageChartValue[];
}

export interface UsageChartAverage {
  readonly total: number;
  readonly values: readonly UsageChartValue[];
}

function chartValue(
  totals: DailyTotals | undefined,
  provider: UsageProviderKind,
  metric: UsageChartMetric,
): number {
  const entry = totals?.byProvider.get(provider);
  if (entry === undefined) return 0;
  return metric === "cost" ? entry.costUsd : entry.totalTokens;
}

/** Raw stacked totals per period, preserving `providers` order for interactive scrubbing. */
export function buildUsageChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  providers: readonly UsageProviderKind[],
): readonly UsageChartDay[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  return days.map((day) => {
    const totals = byDay.get(day);
    const values = providers.map((provider) => ({
      provider,
      value: chartValue(totals, provider, metric),
    }));
    return {
      day,
      endDay: day,
      dayCount: 1,
      values,
      total: values.reduce((sum, entry) => sum + entry.value, 0),
    };
  });
}

/**
 * Groups consecutive periods into at most `maxBars` buckets. Raw totals stay intact for
 * scrubbing; `usageChartDayAverage` yields the per-period values used for bar heights.
 */
export function bucketUsageChartDays(
  chartDays: readonly UsageChartDay[],
  maxBars: number,
  providers: readonly UsageProviderKind[],
): readonly UsageChartDay[] {
  if (maxBars <= 0 || chartDays.length <= maxBars) return chartDays;
  const bucketSize = Math.ceil(chartDays.length / maxBars);
  const buckets: UsageChartDay[] = [];
  for (let start = 0; start < chartDays.length; start += bucketSize) {
    const slice = chartDays.slice(start, start + bucketSize);
    const first = slice[0];
    const last = slice[slice.length - 1];
    if (first === undefined || last === undefined) continue;
    const totalsByProvider = new Map<UsageProviderKind, number>();
    let dayCount = 0;
    for (const chartDay of slice) {
      dayCount += chartDay.dayCount;
      for (const entry of chartDay.values) {
        totalsByProvider.set(
          entry.provider,
          (totalsByProvider.get(entry.provider) ?? 0) + entry.value,
        );
      }
    }
    const values = providers.map((provider) => ({
      provider,
      value: totalsByProvider.get(provider) ?? 0,
    }));
    buckets.push({
      day: first.day,
      endDay: last.endDay,
      dayCount,
      total: values.reduce((sum, entry) => sum + entry.value, 0),
      values,
    });
  }
  return buckets;
}

/** Per-period values for bar heights, so a shorter final bucket doesn't read as a usage drop. */
export function usageChartDayAverage(chartDay: UsageChartDay): UsageChartAverage {
  const divisor = Math.max(1, chartDay.dayCount);
  return {
    total: chartDay.total / divisor,
    values: chartDay.values.map((entry) => ({
      provider: entry.provider,
      value: entry.value / divisor,
    })),
  };
}
