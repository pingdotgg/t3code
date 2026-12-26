import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { USAGE_CONTRACT_VERSION, UsageDay } from "@t3tools/contracts/usage";

import {
  buildUsageComparisonSummary,
  cacheHitPercentFromTotals,
  computeComparisonWindows,
  computeMetricDelta,
  formatUsageDayInTimeZone,
  intersectHealthyEnvironments,
  localDayEndMs,
  localDayStartMs,
  shiftUsageDay,
} from "./usageCompare.ts";
import { mergeUsage } from "./usageMerge.ts";

describe("localDayStartMs and localDayEndMs DST safety", () => {
  it("computes exact 23h spring-forward and 25h fall-back day spans in America/New_York", () => {
    const spring = UsageDay.make("2026-03-08");
    const fall = UsageDay.make("2026-11-01");
    const normal = UsageDay.make("2026-06-15");

    const springMs =
      localDayEndMs(spring, "America/New_York") - localDayStartMs(spring, "America/New_York");
    const fallMs =
      localDayEndMs(fall, "America/New_York") - localDayStartMs(fall, "America/New_York");
    const normalMs =
      localDayEndMs(normal, "America/New_York") - localDayStartMs(normal, "America/New_York");

    expect(springMs).toBe(23 * 3_600_000);
    expect(fallMs).toBe(25 * 3_600_000);
    expect(normalMs).toBe(24 * 3_600_000);
    expect(
      formatUsageDayInTimeZone(localDayStartMs(fall, "America/New_York"), "America/New_York"),
    ).toBe(fall);
  });
});

describe("computeComparisonWindows", () => {
  it("preserves exact non-floored nowMs, clamps baseline elapsed time, and flags < 1000ms windows as tooEarly", () => {
    const zone = "UTC";
    const midnightMs = Date.parse("2026-08-12T00:00:00.000Z");

    const early = computeComparisonWindows(
      { preset: "today", todayMode: "elapsed" },
      midnightMs + 450,
      zone,
    );
    expect(early.tooEarly).toBe(true);
    expect(early.earlyWindowLabel).not.toBeNull();
    expect(early.current.sinceDay <= early.current.untilDay).toBe(true);
    expect(early.baseline.sinceDay <= early.baseline.untilDay).toBe(true);

    const midDayMs = Date.parse("2026-08-12T10:15:33.500Z");
    const elapsed = computeComparisonWindows(
      { preset: "today", todayMode: "elapsed" },
      midDayMs,
      zone,
    );
    expect(elapsed.tooEarly).toBe(false);
    expect(elapsed.current.untilTimeMs).toBe(midDayMs);
    expect(elapsed.baseline.durationMs).toBe(elapsed.current.durationMs);
    expect(elapsed.baseline.untilDay).toBe("2026-08-11");
  });

  it("clamps elapsed yesterday on a 25h->24h day and emits dstNote across DST transitions", () => {
    const zone = "America/New_York";
    // Day after 25h fall-back (Nov 2, 24h day): 24h - 5min elapsed would exceed Nov 1 if reversed,
    // and on fall-back day Nov 1 at 24h30m elapsed, yesterday Oct 31 only had 24h so baseline clamps to 24h!
    const nov1Start = localDayStartMs(UsageDay.make("2026-11-01"), zone);
    const nov1Late = nov1Start + 24.5 * 3_600_000;
    const windows = computeComparisonWindows(
      { preset: "today", todayMode: "elapsed" },
      nov1Late,
      zone,
    );
    expect(windows.baseline.durationMs).toBe(24 * 3_600_000);
    expect(windows.dstNote).not.toBeNull();
  });

  it("handles presets, completedDaysOnly, sameWeekdays baseline, and unequal custom spans", () => {
    const nowMs = Date.parse("2026-08-15T14:00:00.000Z");
    const completed7d = computeComparisonWindows(
      { preset: "7d", completedDaysOnly: true },
      nowMs,
      "UTC",
    );
    expect(completed7d.current.untilDay).toBe("2026-08-14");
    expect(completed7d.current.sinceDay).toBe(shiftUsageDay(UsageDay.make("2026-08-14"), -6));
    expect(completed7d.baseline.untilDay).toBe("2026-08-07");
    expect(completed7d.spanDaysA).toBe(7);
    expect(completed7d.spanDaysB).toBe(7);
    expect(completed7d.isUnequalSpan).toBe(false);

    const sameWeekdays = computeComparisonWindows(
      {
        preset: "custom",
        baselineMode: "sameWeekdays",
        customRange: {
          sinceDay: UsageDay.make("2026-08-10"),
          untilDay: UsageDay.make("2026-08-14"),
        },
      },
      nowMs,
      "UTC",
    );
    expect(sameWeekdays.baseline.sinceDay).toBe("2026-08-03");
    expect(sameWeekdays.baseline.untilDay).toBe("2026-08-07");

    const unequal = computeComparisonWindows(
      {
        preset: "custom",
        baselineMode: "custom",
        customRange: {
          sinceDay: UsageDay.make("2026-08-10"),
          untilDay: UsageDay.make("2026-08-11"),
        },
        customBaseline: {
          sinceDay: UsageDay.make("2026-08-01"),
          untilDay: UsageDay.make("2026-08-07"),
        },
      },
      nowMs,
      "UTC",
    );
    expect(unequal.isUnequalSpan).toBe(true);
    expect(unequal.spanDaysA).toBe(2);
    expect(unequal.spanDaysB).toBe(7);
  });
});

describe("computeMetricDelta & intersectHealthyEnvironments", () => {
  it("distinguishes 0->+X new, 0->0 zero, B>0->0 -100%, unavailable, unpriced, pp, and unequal spans", () => {
    expect(computeMetricDelta(42, 0, "tokens")).toMatchObject({
      state: "new",
      pct: null,
      delta: 42,
    });
    expect(computeMetricDelta(0, 0, "tokens")).toMatchObject({ state: "zero", pct: 0, delta: 0 });
    expect(computeMetricDelta(0, 50, "tokens")).toMatchObject({
      state: "down",
      pct: -100,
      delta: -50,
    });
    expect(computeMetricDelta(10, null, "currency")).toMatchObject({
      state: "unavailable",
      pct: null,
    });
    expect(computeMetricDelta(10, 0, "currency", { baselineUnpriced: true })).toMatchObject({
      state: "unpriced",
      pct: null,
      mixedUnpricedWarning: true,
    });
    expect(computeMetricDelta(65, 50, "percent")).toMatchObject({ state: "up", pp: 15, pct: null });

    const unequal = computeMetricDelta(20, 70, "currency", {
      spanDaysA: 2,
      spanDaysB: 7,
      isUnequalSpan: true,
    });
    expect(unequal.suppressRawTotalPct).toBe(true);
    expect(unequal.pct).toBeNull();
    expect(unequal.dailyAvgCurrent).toBe(10);
    expect(unequal.dailyAvgBaseline).toBe(10);
    expect(unequal.dailyAvgPct).toBe(0);
  });

  it("intersects only environments healthy in both windows", () => {
    const e1 = EnvironmentId.make("e1");
    const e2 = EnvironmentId.make("e2");
    const e3 = EnvironmentId.make("e3");
    const result = intersectHealthyEnvironments(
      [
        { environmentId: e1, healthy: true },
        { environmentId: e2, healthy: false },
        { environmentId: e3, healthy: true },
      ],
      [
        { environmentId: e1, healthy: true },
        { environmentId: e2, healthy: true },
        { environmentId: e3, error: new Error("timeout") },
      ],
    );
    expect(result.comparableIds).toEqual([e1]);
    expect(result.hasExcluded).toBe(true);
  });

  it("builds comparison summaries cleanly from merged usage snapshots", () => {
    const windows = computeComparisonWindows(
      { preset: "7d" },
      Date.parse("2026-08-14T12:00:00.000Z"),
      "UTC",
    );
    const merged = mergeUsage([], USAGE_CONTRACT_VERSION);
    expect(cacheHitPercentFromTotals(merged)).toBeNull();
    const summary = buildUsageComparisonSummary(merged, merged, windows);
    expect(summary.costUsd.state).toBe("zero");
    expect(summary.cacheHitRatePercent.state).toBe("unavailable");
  });
});
