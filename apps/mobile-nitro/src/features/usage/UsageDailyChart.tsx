import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { flattenThemeColor } from "@t3tools/shared/mobileTheme";
import { useMemo } from "react";

import { useTheme } from "../../ui/theme.ts";
import { UsageChartView } from "../../ui/UsageChartView.tsx";
import { buildChartDays, type UsageChartMetric } from "./usageChartData.ts";
import { useProviderColors } from "./usageColors.ts";

export interface UsageDailyChartProps {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly height: number;
  readonly onSelectIndex?: (index: number | null) => void;
}

/**
 * Interactive stacked-bar usage chart backed by native Swift Charts on iOS and native Canvas
 * scrubbing on Android.
 */
export function UsageDailyChart(props: UsageDailyChartProps) {
  const theme = useTheme();
  const colors = useProviderColors();

  const dataJson = useMemo(() => {
    const chartDays = buildChartDays(props.days, props.daily, props.metric);
    return JSON.stringify(
      chartDays.map((bucket) => ({
        day: bucket.day,
        total: bucket.total,
        segments: bucket.values.map((entry) => ({
          provider: entry.provider,
          value: entry.value,
          color: colors[entry.provider],
        })),
      })),
    );
  }, [props.days, props.daily, props.metric, colors]);

  return (
    <UsageChartView
      dataJson={dataJson}
      ruleColor={flattenThemeColor(theme.muted, theme.screen)}
      onSelectIndex={(index) => props.onSelectIndex?.(index >= 0 ? index : null)}
      layout={{ height: props.height, width: "100%" }}
    />
  );
}
