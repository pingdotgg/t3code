import { describe, expect, it } from "vite-plus/test";
import { UsageDay } from "@t3tools/contracts";

import { buildChart, buildPeriodColumns } from "./UsageProviderChart";
import { reconcileUsageRange, usageRange, usageRangeWindow } from "./usageChartRange";

describe("usageRangeWindow", () => {
  const window = {
    sinceDay: UsageDay.make("2026-10-14"),
    untilDay: UsageDay.make("2026-10-15"),
    timeZone: "Asia/Kolkata",
  };

  it("includes both selected dates when dragging backwards", () => {
    const range = usageRange("2026-10-15", "2026-10-14");
    const preset = {
      resolution: "day",
      timeZone: window.timeZone,
      sinceDay: UsageDay.make("2026-10-12"),
      untilDay: UsageDay.make("2026-10-18"),
    } as const;
    expect(usageRangeWindow(preset, range)).toEqual({
      ...preset,
      sinceDay: UsageDay.make("2026-10-14"),
      untilDay: UsageDay.make("2026-10-15"),
    });
  });

  it("includes the selected hourly bucket across local midnight", () => {
    const bucket = "2026-10-14T18:08:00.000Z";
    const range = usageRange(bucket, bucket);
    expect(
      usageRangeWindow(
        {
          ...window,
          resolution: "hour",
          sinceTime: "2026-10-14T10:08:00.000Z",
          untilTime: "2026-10-15T10:08:00.000Z",
        },
        range,
      ),
    ).toEqual({
      ...window,
      resolution: "hour",
      sinceTime: bucket,
      untilTime: "2026-10-14T19:08:00.000Z",
    });
  });
});

describe("reconcileUsageRange", () => {
  const preset = {
    sinceDay: UsageDay.make("2026-10-14"),
    untilDay: UsageDay.make("2026-10-15"),
    timeZone: "Asia/Kolkata",
    resolution: "hour",
    sinceTime: "2026-10-14T11:08:00.000Z",
    untilTime: "2026-10-15T11:08:00.000Z",
  } as const;

  it("preserves the original selection when both hourly endpoints still exist", () => {
    const range = usageRange("2026-10-14T12:08:00.000Z", "2026-10-14T15:08:00.000Z");
    expect(reconcileUsageRange(preset, range)).toBe(range);
  });

  it("clears a selection when an endpoint ages out of the refreshed window", () => {
    const range = usageRange("2026-10-14T10:08:00.000Z", "2026-10-14T15:08:00.000Z");
    expect(reconcileUsageRange(preset, range)).toBeNull();
  });

  it("clears a selection when minute-aligned hourly buckets shift", () => {
    const range = usageRange("2026-10-14T12:00:00.000Z", "2026-10-14T15:00:00.000Z");
    expect(reconcileUsageRange(preset, range)).toBeNull();
  });

  it("preserves daily selections inside an advanced preset and clears expired ones", () => {
    const daily = {
      sinceDay: UsageDay.make("2026-10-12"),
      untilDay: UsageDay.make("2026-10-18"),
      timeZone: preset.timeZone,
      resolution: "day",
    } as const;
    const range = usageRange("2026-10-14", "2026-10-15");
    expect(reconcileUsageRange(daily, range)).toBe(range);
    expect(reconcileUsageRange(daily, usageRange("2026-10-11", "2026-10-15"))).toBeNull();
    expect(reconcileUsageRange(daily, null)).toBeNull();
  });
});

describe("buildPeriodColumns", () => {
  const days = ["2026-08-01", "2026-08-02", "2026-08-03"];
  const byDay = new Map([
    [
      "2026-08-01",
      {
        day: "2026-08-01",
        costUsd: 42,
        totalTokens: 420,
        byProvider: new Map([
          ["codex" as const, { costUsd: 10, totalTokens: 100 }],
          ["claude" as const, { costUsd: 20, totalTokens: 200 }],
          ["pi" as const, { costUsd: 5, totalTokens: 50 }],
          ["muse" as const, { costUsd: 7, totalTokens: 70 }],
        ]),
      },
    ],
    [
      "2026-08-03",
      {
        day: "2026-08-03",
        costUsd: 5,
        totalTokens: 50,
        byProvider: new Map([["claude" as const, { costUsd: 5, totalTokens: 50 }]]),
      },
    ],
  ]);

  it("keeps band values absolute rather than cumulative", () => {
    const [first] = buildPeriodColumns(days, byDay, "cost");

    expect(first?.bands).toEqual([
      { provider: "codex", value: 10 },
      { provider: "claude", value: 20 },
      { provider: "grok", value: 0 },
      { provider: "cursor", value: 0 },
      { provider: "opencode", value: 0 },
      { provider: "antigravity", value: 0 },
      { provider: "pi", value: 5 },
      { provider: "muse", value: 7 },
    ]);
  });
});

describe("buildChart", () => {
  const byDay = new Map([
    [
      "2026-08-01",
      {
        day: "2026-08-01",
        costUsd: 2,
        totalTokens: 2,
        byProvider: new Map([["claude" as const, { costUsd: 2, totalTokens: 2 }]]),
      },
    ],
  ]);

  it("keeps token ticks on whole counts for low-volume periods", () => {
    const tokens = buildChart(["2026-08-01"], byDay, "tokens", ["claude"], new Set());
    const cost = buildChart(["2026-08-01"], byDay, "cost", ["claude"], new Set());

    expect(tokens.scale.ticks).toEqual([0, 1, 2]);
    expect(cost.scale.ticks).toEqual([0, 0.5, 1, 1.5, 2]);
  });

  it("keeps cost ticks on whole cents so labels stay distinct", () => {
    const oneCentDay = new Map([
      [
        "2026-08-01",
        {
          day: "2026-08-01",
          costUsd: 0.01,
          totalTokens: 10,
          byProvider: new Map([["claude" as const, { costUsd: 0.01, totalTokens: 10 }]]),
        },
      ],
    ]);
    const { scale } = buildChart(["2026-08-01"], oneCentDay, "cost", ["claude"], new Set());

    expect(scale.ticks).toEqual([0, 0.01]);
  });
});
