import type { DailyTotals } from "@t3tools/shared/usageMerge";
import Svg, { Path } from "react-native-svg";

import { buildChartDays, type UsageChartMetric } from "./usageChartData";
import { PROVIDER_ORDER, useProviderColors } from "./usageProviders";

export function CumulativeChart({
  days,
  daily,
  metric,
  height,
}: {
  days: readonly string[];
  daily: readonly DailyTotals[];
  metric: UsageChartMetric;
  height: number;
}) {
  const colors = useProviderColors(),
    data = buildChartDays(days, daily, metric);
  const peak = data.reduce((n, d) => n + d.total, 0);
  if (!peak) return null;
  const base = days.map(() => 0);
  return (
    <Svg width="100%" height={height} viewBox={"0 0 300 " + height} preserveAspectRatio="none">
      {PROVIDER_ORDER.map((provider, p) => {
        let running = 0;
        const point = (i: number, v: number) =>
          `${(300 * i) / Math.max(1, days.length - 1)},${height * (1 - v / peak)}`;
        const bottom = base.map((v, i) => point(i, v)).reverse();
        const top = data.map((d, i) => {
          running += d.values[p]?.value ?? 0;
          base[i] = (base[i] ?? 0) + running;
          return point(i, base[i]!);
        });
        return (
          <Path
            key={provider}
            d={"M" + top.join(" L") + " L" + bottom.join(" L") + " Z"}
            fill={colors[provider]}
            fillOpacity={0.7}
            stroke={colors[provider]}
            strokeWidth={1}
          />
        );
      })}
    </Svg>
  );
}
