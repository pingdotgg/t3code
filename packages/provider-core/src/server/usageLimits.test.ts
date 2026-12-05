import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 55 },
        { ...weekly, checkedAt },
      ],
    });

    // Do not inherit a previous resetsAt that has already passed before the new update.
    const afterExpiredReset = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T14:05:00.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 100 }],
      },
    });
    expect(afterExpiredReset?.windows[0]).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 100,
      windowDurationMins: 300,
    });
  });

  it("preserves older per-window checkedAt across partial updates until refreshed", () => {
    const first = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });
    const second = applyUsageLimitsUpdate({
      previous: first,
      checkedAt: "2026-09-03T12:00:10.000Z",
      update: { windows: [{ ...session, usedPercent: 60 }] },
    });
    expect(second).toEqual({
      checkedAt: "2026-09-03T12:00:10.000Z",
      windows: [
        { ...session, usedPercent: 60 },
        { ...weekly, checkedAt },
      ],
    });
    // Once the untouched window is reported again—even with the same percent—its carried-forward
    // timestamp refreshes to the new snapshot's checkedAt; repeating it again stays a no-op.
    const refreshedUnchanged = applyUsageLimitsUpdate({
      previous: second,
      checkedAt: "2026-09-03T12:00:12.000Z",
      update: { windows: [weekly] },
    });
    expect(refreshedUnchanged).toEqual({
      checkedAt: "2026-09-03T12:00:12.000Z",
      windows: [{ ...session, usedPercent: 60, checkedAt: "2026-09-03T12:00:10.000Z" }, weekly],
    });
    expect(
      applyUsageLimitsUpdate({
        previous: refreshedUnchanged,
        checkedAt: "2026-09-03T12:00:13.000Z",
        update: { windows: [weekly] },
      }),
    ).toBe(refreshedUnchanged);

    const third = applyUsageLimitsUpdate({
      previous: second,
      checkedAt: "2026-09-03T12:00:15.000Z",
      update: { windows: [{ ...session, usedPercent: 65 }, weekly] },
    });
    expect(third).toEqual({
      checkedAt: "2026-09-03T12:00:15.000Z",
      windows: [{ ...session, usedPercent: 65 }, weekly],
    });
  });

  it("leaves an unsupported account and an empty update alone", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(
      applyUsageLimitsUpdate({ previous: unsupported, checkedAt, update: { windows: [session] } }),
    ).toBe(unsupported);
    expect(
      applyUsageLimitsUpdate({ previous: published, checkedAt, update: { windows: [] } }),
    ).toBe(published);
  });

  it("marks a first sparse update as unavailable", () => {
    expect(
      applyUsageLimitsUpdate({ previous: undefined, checkedAt, update: { windows: [weekly] } }),
    ).toEqual({ checkedAt, windows: [weekly], unavailable: { reason: "probeFailed" } });
  });

  it("preserves reset credits and a $0 cap when a streamed window update changes usage", () => {
    const resetCredits = { availableCount: 2, nextExpiresAt: "2026-10-01T00:00:00.000Z" };
    const next = applyUsageLimitsUpdate({
      previous: { ...published, resetCredits, zeroSpendCap: true },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });

    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 55 },
        { ...weekly, checkedAt },
      ],
      resetCredits,
      zeroSpendCap: true,
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("reconciles overlapping windows by per-window timestamp when a partial update advanced checkedAt", () => {
    const partialLive = {
      checkedAt: "2026-09-03T12:00:04.000Z",
      windows: [
        { ...session, usedPercent: 0, checkedAt: "2026-09-03T12:00:02.000Z" },
        { ...weekly, usedPercent: 55 },
      ],
    };
    const probed = {
      checkedAt: "2026-09-03T12:00:03.000Z",
      windows: [
        { ...session, usedPercent: 100 },
        { ...weekly, usedPercent: 50 },
      ],
    };

    expect(resolveUsageLimitsAfterProbe({ published: partialLive, probed })).toEqual({
      checkedAt: "2026-09-03T12:00:04.000Z",
      windows: [
        { ...session, usedPercent: 100, checkedAt: "2026-09-03T12:00:03.000Z" },
        { ...weekly, usedPercent: 55 },
      ],
    });

    // An older probe must not restore a window removed by a newer complete snapshot.
    const completeLive = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 0 }],
    };
    expect(resolveUsageLimitsAfterProbe({ published: completeLive, probed })).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 0 }],
    });
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});
