import { describe, expect, it } from "vite-plus/test";

import {
  formatDayAwareTimestamp,
  formatUpcomingTimestamp,
  parseTimeOfDay,
  timeOfDayReading,
} from "./timestampFormat";

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /tomorrow/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^tomorrow at /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^yesterday at /,
    );
  });
});

describe("time-of-day fields", () => {
  const digits = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
  const clock24 = { hour12: false, dayPeriods: ["AM", "PM"], digits, fallbackPm: false } as const;
  const clock12 = { hour12: true, dayPeriods: ["AM", "PM"], digits, fallbackPm: true } as const;

  it("reads what people type", () => {
    expect(parseTimeOfDay("14:30", clock24)).toBe("14:30");
    expect(parseTimeOfDay("1430", clock24)).toBe("14:30");
    expect(parseTimeOfDay("930", clock24)).toBe("09:30");
    expect(parseTimeOfDay("9", clock24)).toBe("09:00");
    expect(parseTimeOfDay("2:30 pm", clock24)).toBe("14:30");
    expect(parseTimeOfDay("12 a.m.", clock24)).toBe("00:00");
    expect(parseTimeOfDay("24:00", clock24)).toBeNull();
    expect(parseTimeOfDay("9:75", clock24)).toBeNull();
    expect(parseTimeOfDay("13 pm", clock24)).toBeNull();
    expect(parseTimeOfDay("soon", clock24)).toBeNull();
  });

  it("keeps the half of the day on a 12-hour clock when AM or PM is left out", () => {
    expect(parseTimeOfDay("3:15", clock12)).toBe("15:15");
    expect(parseTimeOfDay("3:15", { ...clock12, fallbackPm: false })).toBe("03:15");
    expect(parseTimeOfDay("15:15", clock12)).toBe("15:15");
  });

  it.each([
    ["ja", "12-hour"],
    ["ja-JP", "12-hour"],
    ["ko", "12-hour"],
    ["ar-EG", "12-hour"],
    ["en-US", "12-hour"],
    ["fr-CA", "24-hour"],
    ["cs", "24-hour"],
    ["en-US", "24-hour"],
  ] as const)("reads back what it shows in %s on the %s clock", (locale, format) => {
    const reading = timeOfDayReading(format, locale);
    for (const [hour, minute] of [
      [0, 5],
      [9, 30],
      [12, 0],
      [15, 45],
      [23, 59],
    ] as const) {
      const shown = new Intl.DateTimeFormat(locale, {
        hour: "numeric",
        minute: "2-digit",
        hour12: format === "12-hour",
        timeZone: "UTC",
      }).format(Date.UTC(2000, 0, 1, hour, minute));
      const value = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
      expect(parseTimeOfDay(shown, { ...reading, fallbackPm: false }), shown).toBe(value);
    }
  });
});
