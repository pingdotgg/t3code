import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { describe, expect, it } from "vite-plus/test";

import { formatStaleLimitsNotice } from "./usageLimitsCopy.ts";

const checkedAt = "2026-09-03T11:00:00.000Z";
const resetsAt = "2026-09-03T12:00:00.000Z";
const resetMs = Date.parse(resetsAt);

const baseWindow = {
  id: "five_hour",
  kind: "session" as const,
  label: "Session",
  usedPercent: 100,
  windowDurationMins: 300,
  resetsAt,
};

const baseLimits: ServerProviderUsageLimits = {
  checkedAt,
  windows: [baseWindow],
};

describe("formatStaleLimitsNotice", () => {
  it("returns null for unavailable, needsUsageAccess, or empty windows", () => {
    const failedAt = "2026-09-03T12:05:00.000Z";
    const now = Date.parse("2026-09-03T12:10:00.000Z");

    expect(
      formatStaleLimitsNotice(
        {
          ...baseLimits,
          unavailable: { reason: "probeFailed" },
          lastRefreshFailedAt: failedAt,
        },
        now,
      ),
    ).toBeNull();
    expect(
      formatStaleLimitsNotice(
        {
          ...baseLimits,
          needsUsageAccess: true,
          lastRefreshFailedAt: failedAt,
        },
        now,
      ),
    ).toBeNull();
    expect(
      formatStaleLimitsNotice(
        {
          checkedAt,
          windows: [],
          lastRefreshFailedAt: failedAt,
        },
        now,
      ),
    ).toBeNull();
  });

  it("stays silent while fresh or within the 1-minute post-reset grace period", () => {
    expect(formatStaleLimitsNotice(baseLimits, resetMs - 60_000)).toBeNull();
    expect(formatStaleLimitsNotice(baseLimits, resetMs)).toBeNull();
    expect(formatStaleLimitsNotice(baseLimits, resetMs + 59_999)).toBeNull();
  });

  it("reports honest stale age once an expired window passes the 1-minute grace period", () => {
    expect(formatStaleLimitsNotice(baseLimits, resetMs + 60_000)).toBe("Last updated 1h 1m ago");
    expect(formatStaleLimitsNotice(baseLimits, resetMs + 25 * 60 * 60_000)).toBe(
      "Last updated 1d 2h ago",
    );
    expect(
      formatStaleLimitsNotice(
        {
          checkedAt: "2026-09-03T11:59:50.000Z",
          windows: [{ ...baseWindow, resetsAt }],
        },
        resetMs + 60_000,
      ),
    ).toBe("Last updated 1m ago");
  });

  it("shows failure copy immediately even before resetsAt or within the grace window", () => {
    const failed: ServerProviderUsageLimits = {
      ...baseLimits,
      lastRefreshFailedAt: "2026-09-03T11:00:30.000Z",
    };

    expect(formatStaleLimitsNotice(failed, Date.parse("2026-09-03T11:00:30.000Z"))).toBe(
      "Could not refresh limits · last updated less than 1m ago",
    );
    expect(formatStaleLimitsNotice(failed, Date.parse("2026-09-03T10:59:00.000Z"))).toBe(
      "Could not refresh limits · last updated less than 1m ago",
    );
    expect(formatStaleLimitsNotice(failed, Date.parse("2026-09-03T11:05:00.000Z"))).toBe(
      "Could not refresh limits · last updated 5m ago",
    );
    expect(formatStaleLimitsNotice(failed, resetMs + 10_000)).toBe(
      "Could not refresh limits · last updated 1h 0m ago",
    );
  });

  it("falls back cleanly when checkedAt is not parseable", () => {
    expect(
      formatStaleLimitsNotice(
        {
          checkedAt: "invalid",
          windows: [baseWindow],
          lastRefreshFailedAt: "2026-09-03T12:01:00.000Z",
        },
        resetMs + 120_000,
      ),
    ).toBe("Could not refresh limits.");
    expect(
      formatStaleLimitsNotice(
        {
          checkedAt: "invalid",
          windows: [baseWindow],
        },
        resetMs + 120_000,
      ),
    ).toBeNull();
  });

  it("does not show stale notice when checkedAt already advanced past resetsAt", () => {
    expect(
      formatStaleLimitsNotice(
        {
          checkedAt: resetsAt,
          windows: [baseWindow],
        },
        resetMs + 5 * 60_000,
      ),
    ).toBeNull();
  });
});
