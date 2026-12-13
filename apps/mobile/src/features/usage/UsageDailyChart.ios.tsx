import { Chart, Host, type ChartDataPoint } from "@expo/ui/swift-ui";
import { frame } from "@expo/ui/swift-ui/modifiers";

import type { UsageProviderKind } from "@t3tools/contracts";
import type { DailyTotals } from "@t3tools/shared/usageMerge";

import { buildChartDays, type UsageChartMetric } from "./usageChartData";
import { useProviderColors } from "./usageProviders";

export interface UsageDailyChartProps {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly height: number;
  readonly providerOrder?: readonly UsageProviderKind[];
}

export function UsageDailyChart({
  days,
  daily,
  metric,
  height,
  providerOrder,
}: UsageDailyChartProps) {
  const colors = useProviderColors();

  const data: ChartDataPoint[] = buildChartDays(days, daily, metric, providerOrder).flatMap((day) =>
    day.values.map((entry) => ({
      x: day.day,
      y: entry.value,
      color: colors[entry.provider],
    })),
  );

  return (
    // SwiftUI would push the fixed-height chart down by any safe area the host overlaps (the header).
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
