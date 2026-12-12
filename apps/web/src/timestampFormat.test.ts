import { describe, expect, it, vi } from "vite-plus/test";

import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "./timestampFormat";

it.each([
  ["en-DE", "4.5.2025 9:05"],
  ["en-DE-u-nu-arab", "٤.٥.٢٠٢٥ ٩:٠٥"],
  ["en-TH", "4/5/2025 09:05"],
  ["en-TH-u-ca-gregory", "4/5/2025 09:05"],
])(
  "uses regional date patterns and preserves calendar and digits for %s",
  async (locale, expected) => {
    vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => locale } });
    vi.resetModules();
    try {
      const { formatDayAwareTimestamp } = await import("./timestampFormat");
      const now = Date.parse("2026-11-30T12:00:00.000Z");
      expect(formatDayAwareTimestamp("2025-05-04T09:05:00.000Z", "24-hour", now, "UTC")).toBe(
        expected,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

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
