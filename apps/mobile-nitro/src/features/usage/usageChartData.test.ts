import type { UsageProviderKind } from "@t3tools/contracts";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import { buildChartBars, buildChartDays } from "./usageChartData.ts";

function day(
  date: string,
  byProvider: Partial<Record<UsageProviderKind, { costUsd: number; totalTokens: number }>>,
): DailyTotals {
  const entries = Object.entries(byProvider) as [
    UsageProviderKind,
    { costUsd: number; totalTokens: number },
  ][];
  return {
    day: date,
    costUsd: entries.reduce((sum, [, entry]) => sum + entry.costUsd, 0),
    totalTokens: entries.reduce((sum, [, entry]) => sum + entry.totalTokens, 0),
    records: 0,
    unpricedRecords: 0,
    byProvider: new Map(
      entries.map(([provider, entry]) => [provider, { ...entry, records: 0, unpricedRecords: 0 }]),
    ),
  };
}

describe("buildChartBars", () => {
  const daily = [
    day("2026-11-01", {
      claude: { costUsd: 3, totalTokens: 100 },
      codex: { costUsd: 1, totalTokens: 300 },
    }),
    day("2026-11-03", { claude: { costUsd: 2, totalTokens: 0 } }),
  ];
  const days = ["2026-11-01", "2026-11-02", "2026-11-03"];

  it("scales the busiest period to the full height and stacks providers in chart order", () => {
    const bars = buildChartBars(days, daily, "cost", 100);
    expect(bars.map((bar) => bar.height)).toEqual([100, 0, 50]);
    expect(bars[0]!.segments).toEqual([
      { provider: "codex", height: 25 },
      { provider: "claude", height: 75 },
    ]);
    expect(bars[1]!.segments).toEqual([]);
  });

  it("charts tokens independently of cost and leaves empty providers out", () => {
    const bars = buildChartBars(days, daily, "tokens", 80);
    expect(bars.map((bar) => bar.height)).toEqual([80, 0, 0]);
    expect(bars[2]!.segments).toEqual([]);
  });

  it("draws nothing when no period has activity", () => {
    expect(buildChartBars(days, [], "cost", 100).every((bar) => bar.height === 0)).toBe(true);
  });

  it("preserves raw totals and provider breakdowns in buildChartDays for scrubbing", () => {
    const buckets = buildChartDays(days, daily, "cost");
    expect(buckets).toEqual([
      {
        day: "2026-11-01",
        total: 4,
        values: [
          { provider: "codex", value: 1 },
          { provider: "claude", value: 3 },
        ],
      },
      { day: "2026-11-02", total: 0, values: [] },
      {
        day: "2026-11-03",
        total: 2,
        values: [{ provider: "claude", value: 2 }],
      },
    ]);
  });
});
