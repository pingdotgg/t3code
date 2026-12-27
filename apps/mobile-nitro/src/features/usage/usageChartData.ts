import {
  buildUsageChartDays,
  type UsageBarView,
  type UsageChartMetric,
} from "@t3tools/client-runtime/usage-chart";
export type { UsageChartMetric } from "@t3tools/client-runtime/usage-chart";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { DailyTotals } from "@t3tools/shared/usageMerge";

import { PROVIDER_ORDER } from "./usageProviders.ts";

export interface UsageChartBar {
  readonly day: string;
  readonly height: number;
  /** Bottom-first, empty providers left out. */
  readonly segments: readonly { readonly provider: UsageProviderKind; readonly height: number }[];
}

export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  view?: UsageBarView,
) {
  return buildUsageChartDays(PROVIDER_ORDER, days, daily, metric, view);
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
