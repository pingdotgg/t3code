import { describe, expect, it } from "vite-plus/test";

import { ALL_TIME_DAYS, ALL_TIME_SINCE_DAY, makeWindow } from "@t3tools/shared/usageFormat";
import { WINDOW_OPTIONS } from "./usageShortcuts";

describe("usage window options", () => {
  it("keeps the existing ranges in order", () => {
    expect(WINDOW_OPTIONS.map((option) => option.days)).toEqual([1, 7, 30, 90, ALL_TIME_DAYS]);
    expect(WINDOW_OPTIONS.map((option) => option.command)).toEqual([
      "usage.period.day",
      "usage.period.week",
      "usage.period.month",
      "usage.period.quarter",
      "usage.period.all",
    ]);
  });

  it("places All time immediately after 90 days", () => {
    const quarterIndex = WINDOW_OPTIONS.findIndex((option) => option.days === 90);
    expect(WINDOW_OPTIONS[quarterIndex + 1]?.label).toBe("All time");
    expect(WINDOW_OPTIONS[quarterIndex + 1]?.days).toBe(ALL_TIME_DAYS);
  });

  it("builds a request covering records older than 90 days and one year", () => {
    const window = makeWindow(ALL_TIME_DAYS, new Date("2026-12-14T00:00:00.000Z"));
    // Fixture-style recorded days: just beyond 90 days and well beyond one year.
    const beyondQuarter = "2026-09-01";
    const beyondYear = "2025-01-01";

    expect(window.sinceDay).toBe(ALL_TIME_SINCE_DAY);
    expect(beyondQuarter >= window.sinceDay && beyondQuarter <= window.untilDay).toBe(true);
    expect(beyondYear >= window.sinceDay && beyondYear <= window.untilDay).toBe(true);
  });

  it("handles empty datasets by still producing a valid window", () => {
    const window = makeWindow(ALL_TIME_DAYS, new Date("2026-12-14T00:00:00.000Z"));

    expect(window.sinceDay <= window.untilDay).toBe(true);
    expect(window.resolution).toBe("day");
  });
});
