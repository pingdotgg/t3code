import { describe, expect, it } from "vite-plus/test";
import {
  antigravityQuotaWindow,
  isAntigravitySource,
  QUOTA_CLOCK_SKEW_MS,
  quotaReadingOutdated,
  quotaReserve,
  quotaSourceRefreshFailed,
  QUOTA_FRESHNESS_MS,
} from "./quotaPace";

const now = Date.parse("2026-01-01T12:00:00Z");
const checkedAt = new Date(now).toISOString();
const window = {
  id: "weekly",
  kind: "weekly" as const,
  label: "Weekly",
  usedPercent: 10,
  resetsAt: new Date(now + 3.5 * 24 * 60 * 60_000).toISOString(),
  windowDurationMins: 7 * 24 * 60,
};

describe("quotaReserve", () => {
  it("compares quota remaining against the known portion of the window", () => {
    expect(quotaReserve(window, checkedAt, now, false)).toBe(40);
    expect(quotaReserve({ ...window, usedPercent: 70 }, checkedAt, now, false)).toBe(-20);
    expect(quotaReserve({ ...window, usedPercent: 50 }, checkedAt, now, false)).toBe(0);
  });

  it("omits estimates for stale, failed, or incomplete readings", () => {
    expect(
      quotaReserve(window, new Date(now - QUOTA_FRESHNESS_MS - 1).toISOString(), now, false),
    ).toBeNull();
    expect(quotaReserve(window, checkedAt, now, true)).toBeNull();
    expect(
      quotaReserve({ ...window, windowDurationMins: undefined }, checkedAt, now, false),
    ).toBeNull();
    expect(
      quotaReserve({ ...window, resetsAt: new Date(now).toISOString() }, checkedAt, now, false),
    ).toBeNull();
    expect(quotaReserve(window, "invalid", now, false)).toBeNull();
    expect(
      quotaReserve(
        { ...window, resetsAt: new Date(now + 8 * 24 * 60 * 60_000).toISOString() },
        checkedAt,
        now,
        false,
      ),
    ).toBeNull();
    expect(
      quotaReserve({ ...window, windowDurationMins: Number.NaN }, checkedAt, now, false),
    ).toBeNull();
    expect(
      quotaReserve(
        { ...window, windowDurationMins: Number.POSITIVE_INFINITY },
        checkedAt,
        now,
        false,
      ),
    ).toBeNull();
    expect(quotaReserve({ ...window, usedPercent: Number.NaN }, checkedAt, now, false)).toBeNull();
    expect(
      quotaReserve({ ...window, usedPercent: Number.POSITIVE_INFINITY }, checkedAt, now, false),
    ).toBeNull();
  });

  it("allows small clock skew on reset and checkedAt timestamps", () => {
    const windowLengthMs = window.windowDurationMins * 60_000;
    expect(
      quotaReserve(
        { ...window, resetsAt: new Date(now + windowLengthMs + QUOTA_CLOCK_SKEW_MS).toISOString() },
        checkedAt,
        now,
        false,
      ),
    ).toBe(-10);
    expect(
      quotaReserve(
        {
          ...window,
          resetsAt: new Date(now + windowLengthMs + QUOTA_CLOCK_SKEW_MS + 1).toISOString(),
        },
        checkedAt,
        now,
        false,
      ),
    ).toBeNull();
    expect(
      quotaReadingOutdated(window, new Date(now + QUOTA_CLOCK_SKEW_MS).toISOString(), now, false),
    ).toBe(false);
    expect(
      quotaReadingOutdated(
        window,
        new Date(now + QUOTA_CLOCK_SKEW_MS + 1).toISOString(),
        now,
        false,
      ),
    ).toBe(true);
  });
});

describe("Antigravity quota windows", () => {
  it("recognizes a named Antigravity feed and only assigns documented windows", () => {
    expect(isAntigravitySource("antigravity-feed", "Google")).toBe(true);
    expect(isAntigravitySource("other", "Antigravity")).toBe(true);
    expect(isAntigravitySource("other", "Something else")).toBe(false);
    expect(isAntigravitySource("other", "SuperAntigravity")).toBe(false);

    const weekly = { ...window, windowDurationMins: undefined };
    const fiveHour = {
      ...weekly,
      id: "five-hour",
      label: "Five Hour Limit",
      kind: "session" as const,
      resetsAt: new Date(now + 2.5 * 60 * 60_000).toISOString(),
    };
    expect(antigravityQuotaWindow(weekly, true).windowDurationMins).toBe(7 * 24 * 60);
    expect(antigravityQuotaWindow(fiveHour, true).windowDurationMins).toBe(5 * 60);
    expect(quotaReserve(antigravityQuotaWindow(weekly, true), checkedAt, now, false)).toBe(40);
    expect(quotaReserve(antigravityQuotaWindow(fiveHour, true), checkedAt, now, false)).toBe(40);
    expect(antigravityQuotaWindow(fiveHour, false).windowDurationMins).toBeUndefined();
    expect(
      antigravityQuotaWindow({ ...fiveHour, id: "session", label: "Session" }, true)
        .windowDurationMins,
    ).toBeUndefined();
    expect(
      antigravityQuotaWindow({ ...weekly, kind: "monthly" }, true).windowDurationMins,
    ).toBeUndefined();
    expect(
      antigravityQuotaWindow({ ...weekly, kind: "other" }, true).windowDurationMins,
    ).toBeUndefined();
    expect(
      antigravityQuotaWindow({ ...weekly, windowDurationMins: 123 }, true).windowDurationMins,
    ).toBe(123);
  });

  it("marks snapshots outdated when their reset passed, refresh failed, or reading aged", () => {
    expect(quotaReadingOutdated(window, checkedAt, now, false)).toBe(false);
    expect(quotaReadingOutdated(window, checkedAt, now, true)).toBe(true);
    expect(
      quotaReadingOutdated(
        window,
        new Date(now - QUOTA_FRESHNESS_MS - 1).toISOString(),
        now,
        false,
      ),
    ).toBe(true);
    expect(
      quotaReadingOutdated(
        { ...window, resetsAt: new Date(now).toISOString() },
        checkedAt,
        now,
        false,
      ),
    ).toBe(true);
    expect(quotaReadingOutdated({ ...window, resetsAt: undefined }, checkedAt, now, false)).toBe(
      false,
    );
  });
});

describe("quota source refresh failures", () => {
  it("marks only the source owned by the environment whose refresh failed", () => {
    const failed = new Set(["mac:primary"]);
    expect(quotaSourceRefreshFailed("mac:primary:quota", "quota", failed)).toBe(true);
    expect(quotaSourceRefreshFailed("mac:secondary:quota", "quota", failed)).toBe(false);
    expect(quotaSourceRefreshFailed("mac:primary:other", "quota", failed)).toBe(false);
    expect(quotaSourceRefreshFailed("mac:primary:quota", "quota", new Set())).toBe(false);
  });
});
