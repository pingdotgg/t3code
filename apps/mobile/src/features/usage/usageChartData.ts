import type { DailyTotals } from "@t3tools/shared/usageMerge";
import {
  bucketUsageChartDays,
  buildUsageChartDays,
  usageChartDayAverage,
  type UsageChartDay,
  type UsageChartMetric,
} from "@t3tools/shared/usageChart";

import { PROVIDER_ORDER } from "./usageProviders";

export const MAX_CHART_BARS = 90;

export type { UsageChartDay, UsageChartMetric };
export { usageChartDayAverage };

export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
): readonly UsageChartDay[] {
  return buildUsageChartDays(days, daily, metric, PROVIDER_ORDER);
}

export function bucketChartDays(
  chartDays: readonly UsageChartDay[],
  maxBars: number,
): readonly UsageChartDay[] {
  return bucketUsageChartDays(chartDays, maxBars, PROVIDER_ORDER);
}
