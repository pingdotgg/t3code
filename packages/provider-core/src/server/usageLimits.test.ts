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
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("updates, preserves, and clears provider credits without reallocating on no-op ticks", () => {
    const credits = { hasCredits: true, unlimited: false, balance: "41426.55" };
    const withCredits = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [], credits },
    });
    expect(withCredits).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [session, weekly],
      credits,
    });
    expect(
      applyUsageLimitsUpdate({
        previous: withCredits,
        checkedAt: "2026-09-03T12:00:10.000Z",
        update: { windows: [], credits: { ...credits } },
      }),
    ).toBe(withCredits);

    const cleared = applyUsageLimitsUpdate({
      previous: withCredits,
      checkedAt: "2026-09-03T12:00:15.000Z",
      update: { windows: [], credits: null },
    });
    expect(cleared).toEqual({
      checkedAt: "2026-09-03T12:00:15.000Z",
      windows: [session, weekly],
    });
    expect(
      applyUsageLimitsUpdate({
        previous: undefined,
        checkedAt: "2026-09-03T12:00:20.000Z",
        update: { windows: [], credits: null },
      }),
    ).toBeUndefined();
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

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });

  it("keeps a fresher streamed credit update or clear over an older in-flight probe", () => {
    const live = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [], credits: { hasCredits: true, unlimited: false, balance: "50" } },
    });
    const probed = {
      ...published,
      checkedAt: "2026-09-03T12:00:02.000Z",
      credits: { hasCredits: true, unlimited: false, balance: "75" },
    };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed })?.credits).toEqual({
      hasCredits: true,
      unlimited: false,
      balance: "50",
    });

    const cleared = applyUsageLimitsUpdate({
      previous: live,
      checkedAt: "2026-09-03T12:00:08.000Z",
      update: { windows: [], credits: null },
    });
    expect(resolveUsageLimitsAfterProbe({ published: cleared, probed })?.credits).toBeUndefined();

    // An older probe finishing after a newer full probe must not roll back or resurrect credits.
    const newerProbe = { ...published, checkedAt: "2026-09-03T12:00:10.000Z" };
    expect(
      resolveUsageLimitsAfterProbe({ published: newerProbe, probed })?.credits,
    ).toBeUndefined();

    // A no-op credit clear recorded on a snapshot with no credits still blocks an older probe's balance.
    const noCreditPublished = { checkedAt: "2026-09-03T12:00:00.000Z", windows: [session, weekly] };
    const afterNoOpClear = applyUsageLimitsUpdate({
      previous: noCreditPublished,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [], credits: null },
    });
    expect(afterNoOpClear).toBe(noCreditPublished);
    expect(
      resolveUsageLimitsAfterProbe({ published: afterNoOpClear, probed })?.credits,
    ).toBeUndefined();

    // A window change paired with an explicit credit clear (or equal balance) also records its timestamp.
    const afterWindowAndClear = applyUsageLimitsUpdate({
      previous: { checkedAt: "2026-09-03T12:00:00.000Z", windows: [session, weekly] },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }], credits: null },
    });
    expect(
      resolveUsageLimitsAfterProbe({ published: afterWindowAndClear, probed })?.credits,
    ).toBeUndefined();

    const sameBalancePublished = {
      checkedAt: "2026-09-03T12:00:00.000Z",
      windows: [session, weekly],
      credits: { hasCredits: true, unlimited: false, balance: "50" },
    };
    const afterEqualBalance = applyUsageLimitsUpdate({
      previous: sameBalancePublished,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [], credits: { hasCredits: true, unlimited: false, balance: "50" } },
    });
    expect(afterEqualBalance).toBe(sameBalancePublished);
    expect(resolveUsageLimitsAfterProbe({ published: afterEqualBalance, probed })?.credits).toEqual(
      { hasCredits: true, unlimited: false, balance: "50" },
    );
  });
});
