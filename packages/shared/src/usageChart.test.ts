// oxlint-disable effecttsgo/global-date -- Fixed calendar days keep bucket boundary assertions deterministic.
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { describe, expect, it } from "vite-plus/test";

import {
  bucketUsageChartDays,
  buildUsageChartDays,
  usageChartDayAverage,
  type UsageChartDay,
} from "./usageChart.ts";
import type { DailyTotals } from "./usageMerge.ts";

function daily(
  day: string,
  entries: ReadonlyArray<readonly [UsageProviderKind, number, number]>,
): DailyTotals {
  const byProvider = new Map<UsageProviderKind, { costUsd: number; totalTokens: number }>();
  let totalTokens = 0;
  let costUsd = 0;
  for (const [provider, tokens, cost] of entries) {
    byProvider.set(provider, { costUsd: cost, totalTokens: tokens });
    totalTokens += tokens;
    costUsd += cost;
  }
  return { day, costUsd, totalTokens, byProvider };
}

const PROVIDERS: readonly UsageProviderKind[] = ["codex", "claude"];

describe("usage chart data", () => {
  it("keeps raw totals per day in provider order with zeroes for missing periods", () => {
    const dailyTotals = [
      daily("2026-08-01", [
        ["codex", 100, 0.5],
        ["claude", 50, 0.25],
      ]),
      daily("2026-08-03", [["claude", 20, 0.1]]),
    ];
    const days = ["2026-08-01", "2026-08-02", "2026-08-03"];

    expect(buildUsageChartDays(days, dailyTotals, "tokens", PROVIDERS)).toEqual([
      {
        day: "2026-08-01",
        endDay: "2026-08-01",
        dayCount: 1,
        total: 150,
        values: [
          { provider: "codex", value: 100 },
          { provider: "claude", value: 50 },
        ],
      },
      {
        day: "2026-08-02",
        endDay: "2026-08-02",
        dayCount: 1,
        total: 0,
        values: [
          { provider: "codex", value: 0 },
          { provider: "claude", value: 0 },
        ],
      },
      {
        day: "2026-08-03",
        endDay: "2026-08-03",
        dayCount: 1,
        total: 20,
        values: [
          { provider: "codex", value: 0 },
          { provider: "claude", value: 20 },
        ],
      },
    ]);

    const cost = buildUsageChartDays(["2026-08-01"], dailyTotals, "cost", PROVIDERS);
    expect(cost[0]).toMatchObject({
      total: 0.75,
      values: [
        { provider: "codex", value: 0.5 },
        { provider: "claude", value: 0.25 },
      ],
    });
  });

  it("keeps raw totals when grouping into buckets of at most maxBars", () => {
    const days = Array.from({ length: 91 }, (_, index) =>
      new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10),
    );
    const dailyTotals = days.map((day, index) => daily(day, [["codex", index + 1, 0]]));
    const chartDays = buildUsageChartDays(days, dailyTotals, "tokens", PROVIDERS);

    expect(bucketUsageChartDays(chartDays, 0, PROVIDERS)).toBe(chartDays);
    expect(bucketUsageChartDays(chartDays, -1, PROVIDERS)).toBe(chartDays);
    const unchunked = chartDays.slice(0, 90);
    expect(bucketUsageChartDays(unchunked, 90, PROVIDERS)).toBe(unchunked);

    const buckets = bucketUsageChartDays(chartDays, 90, PROVIDERS);
    expect(buckets).toHaveLength(46);
    expect(buckets[0]).toEqual({
      day: days[0],
      endDay: days[1],
      dayCount: 2,
      total: 3,
      values: [
        { provider: "codex", value: 3 },
        { provider: "claude", value: 0 },
      ],
    });
    const last = buckets.at(-1);
    expect(last).toEqual({
      day: days[90],
      endDay: days[90],
      dayCount: 1,
      total: 91,
      values: [
        { provider: "codex", value: 91 },
        { provider: "claude", value: 0 },
      ],
    });
    expect(buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(
      chartDays.reduce((sum, day) => sum + day.total, 0),
    );
  });

  it("divides bar heights by the periods in each bucket", () => {
    expect(
      usageChartDayAverage({
        day: "2026-08-01",
        endDay: "2026-08-02",
        dayCount: 2,
        total: 10,
        values: [
          { provider: "codex", value: 10 },
          { provider: "claude", value: 0 },
        ],
      }),
    ).toEqual({
      total: 5,
      values: [
        { provider: "codex", value: 5 },
        { provider: "claude", value: 0 },
      ],
    });
    const emptyBucket: UsageChartDay = {
      day: "2026-08-01",
      endDay: "2026-08-01",
      dayCount: 0,
      total: 4,
      values: [{ provider: "codex", value: 4 }],
    };
    expect(usageChartDayAverage(emptyBucket)).toEqual({
      total: 4,
      values: [{ provider: "codex", value: 4 }],
    });
  });
});
