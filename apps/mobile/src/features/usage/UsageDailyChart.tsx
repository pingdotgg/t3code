import { StyleSheet, View } from "react-native";

import type { DailyTotals } from "@t3tools/shared/usageMerge";

import { buildChartDays, type UsageChartMetric } from "./usageChartData";
import { useProviderColors } from "./usageProviders";

export interface UsageDailyChartProps {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly height: number;
}

export function UsageDailyChart({ days, daily, metric, height }: UsageDailyChartProps) {
  const colors = useProviderColors();
  const chartDays = buildChartDays(days, daily, metric);
  const max = chartDays.reduce((peak, day) => Math.max(peak, day.total), 0);

  return (
    <View style={[styles.chart, { height }]}>
      {/* Use column-reverse: provider values are bottom-first and Hermes lacks toReversed. */}
      {chartDays.map((day) => (
        <View
          key={day.day}
          style={[styles.day, { height: max === 0 ? 0 : (day.total / max) * height }]}
        >
          {day.values.map((entry) =>
            entry.value === 0 ? null : (
              <View
                key={entry.provider}
                style={{
                  height: (entry.value / max) * height,
                  backgroundColor: colors[entry.provider],
                }}
              />
            ),
          )}
        </View>
      ))}
    </View>
  );
}

// Plain styles: a 90-day window has a view per day and per provider, and resolving a
// className for each one on every period switch blocked the JS thread.
const styles = StyleSheet.create({
  chart: { flexDirection: "row", alignItems: "flex-end", gap: 1 },
  // rounded-t-sm at this app's 14pt rem.
  day: {
    flex: 1,
    flexDirection: "column-reverse",
    overflow: "hidden",
    borderTopLeftRadius: 3.5,
    borderTopRightRadius: 3.5,
  },
});
