import { Chart, Host, type ChartDataPoint } from "@expo/ui/swift-ui";
import { frame } from "@expo/ui/swift-ui/modifiers";
import { use, useLayoutEffect, useSyncExternalStore } from "react";

import type { DailyTotals } from "@t3tools/shared/usageMerge";

import { buildChartDays, type UsageChartMetric } from "./usageChartData";
import { UsageChartPaneContext } from "./usageChartPane";
import { useProviderColors } from "./usageProviders";

export interface UsageDailyChartProps {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly height: number;
}

const noSubscribe = () => () => {};
const noBars = () => null;

export function UsageDailyChart({ days, daily, metric, height }: UsageDailyChartProps) {
  const colors = useProviderColors();
  const pane = use(UsageChartPaneContext);
  const shown = pane === null || pane.shown;
  // Only hidden charts follow the shown bars, so publishing them never re-renders the publisher.
  const shownBars = useSyncExternalStore(
    shown ? noSubscribe : pane.shownBars.subscribe,
    shown ? noBars : pane.shownBars.get,
  );

  const data: ChartDataPoint[] = buildChartDays(days, daily, metric).flatMap((day) =>
    day.values.length === 0
      ? // An idle day still needs a point, or Swift Charts drops it from the x axis.
        [{ x: day.day, y: 0, color: colors.codex }]
      : day.values.map((entry) => ({
          x: day.day,
          y: entry.value,
          color: colors[entry.provider],
        })),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the shown bars before paint, so a chart revealed next starts from them
  useLayoutEffect(() => {
    if (shown) pane?.shownBars.set(data);
  }, [pane, shown, data]);

  return (
    // SwiftUI would push the fixed-height chart down by any safe area the host overlaps (the header).
    <Host ignoreSafeArea="all" style={{ height, width: "100%" }}>
      <Chart
        type="bar"
        data={shown ? data : (shownBars ?? data)}
        animate
        showGrid={false}
        barStyle={{ cornerRadius: 2 }}
        modifiers={[frame({ height })]}
      />
    </Host>
  );
}
