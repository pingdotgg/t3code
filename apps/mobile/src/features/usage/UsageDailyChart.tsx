import { View } from "react-native";

import type { DailyTotals } from "@t3tools/shared/usageMerge";

import { buildChartDays, type UsageChartMetric } from "./usageChartData";
import { useProviderColors } from "./usageProviders";

export interface UsageDailyChartProps {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly height: number;
}

// Plain styles: a 90-day window mounts hundreds of these, and className styling costs per view.
const ROW_STYLE = { flexDirection: "row", alignItems: "flex-end", gap: 1 } as const;
const BAR_STYLE = {
  flex: 1,
  flexDirection: "column-reverse",
  overflow: "hidden",
  borderTopLeftRadius: 2,
  borderTopRightRadius: 2,
} as const;

export function UsageDailyChart({ days, daily, metric, height }: UsageDailyChartProps) {
  const colors = useProviderColors();
  const chartDays = buildChartDays(days, daily, metric);
  const max = chartDays.reduce((peak, day) => Math.max(peak, day.total), 0);

  return (
    <View style={[ROW_STYLE, { height }]}>
      {/* Use column-reverse: provider values are bottom-first and Hermes lacks toReversed. */}
      {chartDays.map((day) => (
        <View
          key={day.day}
          style={[BAR_STYLE, { height: max === 0 ? 0 : (day.total / max) * height }]}
        >
          {day.values.map((entry) => (
            <View
              key={entry.provider}
              style={{
                height: (entry.value / max) * height,
                backgroundColor: colors[entry.provider],
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}
