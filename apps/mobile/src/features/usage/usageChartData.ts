import {
  buildUsageChartDays,
  type UsageBarView,
  type UsageChartMetric,
} from "@t3tools/client-runtime/usage-chart";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { PROVIDER_ORDER } from "./usageProviders";
export type { UsageChartMetric } from "@t3tools/client-runtime/usage-chart";
export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  view: UsageBarView,
) {
  return buildUsageChartDays(PROVIDER_ORDER, days, daily, metric, view);
}
