import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import {
  bucketUsageChartDays,
  buildUsageChartDays,
  usageChartDayAverage,
  type UsageChartDay,
  type UsageChartMetric,
} from "@t3tools/shared/usageChart";

import { PROVIDER_ORDER } from "./usageProviders.ts";

export const MAX_CHART_BARS = 90;

export type { UsageChartDay, UsageChartMetric };
export { usageChartDayAverage };

export interface UsageChartBar {
  readonly day: string;
  readonly height: number;
  /** Bottom-first, empty providers left out. */
  readonly segments: readonly { readonly provider: UsageProviderKind; readonly height: number }[];
}

function withoutZeroValues(chartDay: UsageChartDay): UsageChartDay {
  const values = chartDay.values.filter((entry) => entry.value > 0);
  return values.length === chartDay.values.length ? chartDay : { ...chartDay, values };
}

/** Raw stacked totals per period, preserving PROVIDER_ORDER for interactive scrubbing. */
export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
): readonly UsageChartDay[] {
  return buildUsageChartDays(days, daily, metric, PROVIDER_ORDER).map((chartDay) =>
    withoutZeroValues(chartDay),
  );
}

/** Bucketed series shared by the chart and the scrub card so indices stay aligned. */
export function buildBucketedChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
): readonly UsageChartDay[] {
  const chartDays = buildUsageChartDays(days, daily, metric, PROVIDER_ORDER);
  return bucketUsageChartDays(chartDays, MAX_CHART_BARS, PROVIDER_ORDER).map((chartDay) =>
    withoutZeroValues(chartDay),
  );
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
