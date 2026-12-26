// oxlint-disable effecttsgo/global-date -- A fixed instant keeps calendar-window assertions deterministic.
import { describe, expect, it, vi } from "vite-plus/test";
import type { UsageSource } from "@t3tools/contracts/usage";

import {
  formatDeltaPercent,
  formatDeltaPoints,
  formatRelativeHourShort,
  formatTokens,
  makeWindow,
  usageProviderForDriver,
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

  it("builds an exact non-floored 24-hour request when floorToMinute is false", () => {
    const window = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour", {
      floorToMinute: false,
    });

    expect(window.sinceTime).toBe("2026-08-10T12:37:42.123Z");
    expect(window.untilTime).toBe("2026-08-11T12:37:42.123Z");
  });
});

describe("delta and driver usage formatting helpers", () => {
  it("formats delta percentages and percentage points safely across states", () => {
    expect(formatDeltaPercent(12.44)).toBe("+12.4%");
    expect(formatDeltaPercent(-100)).toBe("-100%");
    expect(formatDeltaPercent(0)).toBe("0%");
    expect(formatDeltaPercent(null, { state: "new" })).toBe("New");
    expect(formatDeltaPercent(null, { state: "unavailable" })).toBe("—");
    expect(formatDeltaPercent(null, { state: "unpriced" })).toBe("—");

    expect(formatDeltaPoints(4.2)).toBe("+4.2 pp");
    expect(formatDeltaPoints(-10)).toBe("-10 pp");
    expect(formatDeltaPoints(0)).toBe("0 pp");
    expect(formatDeltaPoints(null, { state: "unavailable" })).toBe("—");
  });

  it("maps provider driver strings to usage provider kinds", () => {
    expect(usageProviderForDriver("claudeAgent")).toBe("claude");
    expect(usageProviderForDriver("antigravity")).toBe("antigravity");
    expect(usageProviderForDriver("unknown-driver")).toBeNull();
  });
});
