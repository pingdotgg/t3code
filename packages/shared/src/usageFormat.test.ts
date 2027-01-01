// oxlint-disable effecttsgo/global-date -- A fixed instant keeps calendar-window assertions deterministic.
import { describe, expect, it, vi } from "vite-plus/test";
import type { UsageSource } from "@t3tools/contracts/usage";

import {
  allTimeChartSinceDay,
  firstActiveUsageDay,
  formatDayShort,
  formatRelativeHourShort,
  formatTokens,
  makeWindow,
  usageSourceMessages,
} from "./usageFormat.ts";

function malformedSource(count: number, overrides: Partial<UsageSource> = {}): UsageSource {
  return {
    fingerprint: {
      hostId: "demo-host",
      provider: "codex",
      resolvedHomePath: "/demo/codex",
      volumeId: "demo-volume",
    },
    status: "partial",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: count,
    distinctSessions: 1,
    message: `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`,
    ...overrides,
  };
}

describe("usage source messages", () => {
  it("combines different skipped-record counts into one warning", () => {
    const codex = malformedSource(1);
    const claude = malformedSource(11, {
      fingerprint: { ...codex.fingerprint, provider: "claude", resolvedHomePath: "/demo/claude" },
    });

    expect(usageSourceMessages([codex, claude])).toEqual([
      "12 malformed or inconsistent usage record(s) were skipped; usage may be incomplete.",
    ]);
  });
});

describe("token formatting", () => {
  it("uses the app language's decimal separator and keeps English unchanged", () => {
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n))).toEqual([
      "1.50K",
      "1.25M",
      "12.3K",
      "1M",
    ]);
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n, "de"))).toEqual([
      "1,50K",
      "1,25M",
      "12,3K",
      "1M",
    ]);
  });

  it("rounds halfway values up in every unit", () => {
    expect(
      [2_665, 2_675, 10_350, 100_500, 10_350_000, 999_500, -10_350].map((n) => formatTokens(n)),
    ).toEqual(["2.67K", "2.68K", "10.4K", "101K", "10.4M", "1M", "-10.4K"]);
  });
});

describe("hourly usage formatting", () => {
  it("uses ISO day keys when Intl formats Canadian dates month first", () => {
    const DateTimeFormat = Intl.DateTimeFormat;
    using _legacyFormat = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function (locale, options) {
        return new DateTimeFormat(locale === "en-CA" ? "en-US" : locale, options);
      });

    const now = new Date(2026, 7, 11, 12, 37);
    expect(makeWindow(2, now)).toMatchObject({
      sinceDay: "2026-08-10",
      untilDay: "2026-08-11",
    });
    expect(makeWindow(1, now, "hour")).toMatchObject({
      sinceDay: "2026-08-10",
      untilDay: "2026-08-11",
    });
    expect(
      formatRelativeHourShort(
        "2026-08-11T00:00:00Z",
        "2026-08-11T08:00:00Z",
        "America/Los_Angeles",
      ),
    ).toBe("5 PM yesterday");
  });

  it("builds an exact minute-aligned 24-hour request", () => {
    const window = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour");

    expect(window.resolution).toBe("hour");
    expect(window.sinceTime).toBe("2026-08-10T12:37:00.000Z");
    expect(window.untilTime).toBe("2026-08-11T12:37:00.000Z");
  });

  it("builds an all-time window starting at 1970-01-01 and trims leading empty days", () => {
    const window = makeWindow("all", new Date(2026, 11, 29, 12));
    expect(window.sinceDay).toBe("1970-01-01");
    expect(window.untilDay).toBe("2026-12-29");
    expect(window.resolution).toBe("day");

    expect(formatDayShort("2025-12-29", undefined, true)).toBe("Dec 29, 2025");
    expect(formatDayShort("2025-12-29")).toBe("Dec 29");

    expect(
      firstActiveUsageDay(
        [
          { day: "2026-08-05", totalTokens: 0, costUsd: 0 },
          { day: "2026-08-06", totalTokens: 1200, costUsd: 0.01 },
          { day: "2026-08-10", totalTokens: 500, costUsd: 0 },
        ],
        "2026-12-29",
      ),
    ).toBe("2026-08-06");
    expect(firstActiveUsageDay([], "2026-12-29")).toBe("2026-12-29");
    expect(allTimeChartSinceDay([{ day: "2026-08-06", totalTokens: 500 }], "2026-12-29")).toBe(
      "2026-08-06",
    );

    // Histories shorter than a week still get a readable chart, and cost-only days count.
    expect(
      firstActiveUsageDay([{ day: "2026-08-06", totalTokens: 0, costUsd: 0.5 }], "2026-12-29"),
    ).toBe("2026-08-06");
    expect(
      allTimeChartSinceDay([{ day: "2026-08-06", totalTokens: 0, costUsd: 0.5 }], "2026-12-29"),
    ).toBe("2026-08-06");
    expect(allTimeChartSinceDay([{ day: "2026-12-28", totalTokens: 500 }], "2026-12-29")).toBe(
      "2026-12-23",
    );
    expect(allTimeChartSinceDay([], "2026-12-29")).toBe("2026-12-23");
    expect(allTimeChartSinceDay([], "2026-12-29", 1)).toBe("2026-12-29");
  });
});
