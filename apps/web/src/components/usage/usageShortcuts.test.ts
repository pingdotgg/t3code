import { describe, expect, it } from "vite-plus/test";

import { ALL_TIME_DAYS, ALL_TIME_SINCE_DAY, makeWindow } from "@t3tools/shared/usageFormat";

describe("usage window options", () => {
  it("builds an all-time request covering records older than 90 days and one year", () => {
    const window = makeWindow(ALL_TIME_DAYS, new Date("2026-12-14T00:00:00.000Z"));
    const beyondQuarter = "2026-09-01";
    const beyondYear = "2025-01-01";

    expect(window.sinceDay).toBe(ALL_TIME_SINCE_DAY);
    expect(beyondQuarter >= window.sinceDay && beyondQuarter <= window.untilDay).toBe(true);
    expect(beyondYear >= window.sinceDay && beyondYear <= window.untilDay).toBe(true);
    expect(window.sinceDay <= window.untilDay).toBe(true);
    expect(window.resolution).toBe("day");
  });
});
