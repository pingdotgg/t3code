import { MAX_CUSTOM_USAGE_WINDOW_MS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  customUsageBoundsError,
  formatCustomHourShort,
  lastCustomChartDay,
  localDay,
  makeCustomUsageWindow,
} from "./usageCustomWindow.logic";

describe("usageCustomWindow", () => {
  it("uses hour resolution at or under 24 hours and boundedDay above 24 hours", () => {
    const start = new Date(2026, 10, 10, 9, 15);
    const exact24h = new Date(start.getTime() + 24 * 60 * 60 * 1_000);
    const over24h = new Date(exact24h.getTime() + 60 * 1_000);

    const hourly = makeCustomUsageWindow({
      sinceTime: start.toISOString(),
      untilTime: exact24h.toISOString(),
    });
    expect(hourly.resolution).toBe("hour");
    expect(hourly.sinceTime).toBe(start.toISOString());
    expect(hourly.untilTime).toBe(exact24h.toISOString());
    expect(hourly.sinceDay).toBe(localDay(start));
    expect(hourly.untilDay).toBe(localDay(exact24h));
    expect(hourly.timeZone.length).toBeGreaterThan(0);

    const bounded = makeCustomUsageWindow({
      sinceTime: start.toISOString(),
      untilTime: over24h.toISOString(),
    });
    expect(bounded.resolution).toBe("boundedDay");
    expect(bounded.sinceTime).toBe(start.toISOString());
    expect(bounded.untilTime).toBe(over24h.toISOString());
    expect(bounded.sinceDay).toBe(localDay(start));
    expect(bounded.untilDay).toBe(localDay(over24h));
  });

  it("validates invalid, future, inverted, and over-limit bounds", () => {
    const now = Date.UTC(2026, 10, 15, 12, 0);
    const exactLimitStart = new Date(now - MAX_CUSTOM_USAGE_WINDOW_MS).toISOString();
    const overLimitStart = new Date(now - MAX_CUSTOM_USAGE_WINDOW_MS - 1).toISOString();
    const nowIso = new Date(now).toISOString();

    expect(customUsageBoundsError({ sinceTime: "not-a-date", untilTime: nowIso }, now)).toBe(
      "invalidTime",
    );
    expect(
      customUsageBoundsError(
        { sinceTime: exactLimitStart, untilTime: new Date(now + 1).toISOString() },
        now,
      ),
    ).toBe("future");
    expect(customUsageBoundsError({ sinceTime: nowIso, untilTime: nowIso }, now)).toBe("order");
    expect(customUsageBoundsError({ sinceTime: overLimitStart, untilTime: nowIso }, now)).toBe(
      "duration",
    );
    expect(
      customUsageBoundsError({ sinceTime: exactLimitStart, untilTime: nowIso }, now),
    ).toBeNull();
  });

  it.each([
    ["America/New_York", "2026-11-01T05:15:00.000Z", "2026-11-01T06:15:00.000Z", "01:15"],
    // Troll falls back two hours, so the repeat is not in the adjacent bucket.
    ["Antarctica/Troll", "2026-10-25T00:15:00.000Z", "2026-10-25T02:15:00.000Z", "02:15"],
  ])("distinguishes a repeated DST wall-clock hour in %s", (timeZone, first, second, wall) => {
    const now = new Date(Date.UTC(2026, 10, 15, 12, 0));
    const labels = [first, second].map((hour) =>
      formatCustomHourShort(hour, timeZone, false, "en", now),
    );
    expect(labels[0]).toContain(wall);
    expect(labels[1]).toContain(wall);
    expect(labels[0]).not.toBe(labels[1]);
  });

  it("plots the last local day before an end at midnight", () => {
    expect(lastCustomChartDay(new Date(2026, 10, 6).toISOString())).toBe("2026-11-05");
    expect(lastCustomChartDay(new Date(2026, 10, 6, 0, 1).toISOString())).toBe("2026-11-06");
  });
});
