import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { DailyTotals } from "@t3tools/shared/usageMerge";

export type UsageBarView = "amount" | "share";
export type UsageChartMetric = "cost" | "tokens";

export interface UsageChartDay {
  readonly day: string;
  readonly total: number;
  /** Bottom-first, empty providers left out. */
  readonly values: readonly { readonly provider: UsageProviderKind; readonly value: number }[];
}

/** Amounts stay in provider order for scrubbing. Only the plotted segments use percentages. */
export function buildUsageChartDays(
  providers: readonly UsageProviderKind[],
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  view: UsageBarView = "amount",
): readonly UsageChartDay[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  return days.map((day) => {
    const totals = byDay.get(day);
    const values = providers.flatMap((provider) => {
      const entry = totals?.byProvider.get(provider);
      const value = entry === undefined ? 0 : metric === "cost" ? entry.costUsd : entry.totalTokens;
      return value > 0 ? [{ provider, value }] : [];
    });
    const total = values.reduce((sum, entry) => sum + entry.value, 0);
    if (view === "amount" || total === 0) return { day, values, total };
    return {
      day,
      total: 100,
      values: values.map(({ provider, value }) => ({ provider, value: (100 * value) / total })),
    };
  });
}
