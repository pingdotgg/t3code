import { Chart, Host, type ChartDataPoint } from "@expo/ui/swift-ui";
import { frame } from "@expo/ui/swift-ui/modifiers";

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

  const data: ChartDataPoint[] = buildChartDays(days, daily, metric).flatMap((day) =>
    day.values.map((entry) => ({
      x: day.day,
      y: entry.value,
      color: colors[entry.provider],
    })),
  );

  return (
    // A hosting view inherits the safe-area insets it overlaps (the header, the home indicator) and
    // shifts the fixed-height chart by them, so the bars spill out of the card while scrolling.
    <Host ignoreSafeArea="all" style={{ height, width: "100%" }}>
      <Chart
        type="bar"
        data={data}
        animate
        showGrid={false}
        barStyle={{ cornerRadius: 2 }}
        modifiers={[frame({ height })]}
      />
    </Host>
  );
}
