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
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { windows: [{ ...weekly, overageAllowed: true }] },
      })?.windows.find((window) => window.id === weekly.id)?.overageAllowed,
    ).toBe(true);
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

    // The tick's utilization survives both probes, but its inherited eligibility does not.
    const liveTick = applyUsageLimitsUpdate({
      previous: undefined,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...weekly, usedPercent: 100 }] },
    });
    const probedWithCredits = {
      checkedAt,
      windows: [{ ...weekly, usedPercent: 100, overageAllowed: true }],
    };
    const mergedTick = resolveUsageLimitsAfterProbe({
      published: liveTick,
      probed: probedWithCredits,
    });
    expect(mergedTick?.windows[0]?.overageAllowed).toBe(true);
    expect(
      resolveUsageLimitsAfterProbe({
        published: mergedTick,
        probed: { checkedAt: "2026-09-03T12:00:01.000Z", windows: [weekly] },
      })?.windows,
    ).toStrictEqual([{ ...weekly, usedPercent: 100 }]);
  });

  it("keeps a repeated overage denial over an older probe, with or without a later tick", () => {
    const denied = { ...weekly, overageAllowed: false };
    const repeated = applyUsageLimitsUpdate({
      previous: { checkedAt, windows: [denied] },
      checkedAt: "2026-09-03T12:00:02.000Z",
      update: { windows: [{ ...denied }] },
    });
    expect(repeated?.checkedAt).toBe(checkedAt);
    const tick = applyUsageLimitsUpdate({
      previous: repeated,
      checkedAt: "2026-09-03T12:00:04.000Z",
      update: { windows: [{ ...weekly, usedPercent: 100 }] },
    });
    const probeAt = (checkedAt: string, published = tick) =>
      resolveUsageLimitsAfterProbe({
        published,
        probed: { checkedAt, windows: [{ ...weekly, overageAllowed: true }] },
      })?.windows[0]?.overageAllowed;
    expect(probeAt("2026-09-03T12:00:01.000Z")).toBe(false);
    expect(probeAt("2026-09-03T12:00:03.000Z")).toBe(true);
    expect(probeAt("2026-09-03T12:00:01.000Z", repeated)).toBe(false);
  });

  it("keeps the last good windows or a bare unsupported through a failed probe", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
    expect(resolveUsageLimitsAfterProbe({ published: unsupported, probed: failed })).toBe(
      unsupported,
    );
    const signIn = {
      ...unsupported,
      unavailable: { ...unsupported.unavailable, message: "Sign in" },
    };
    expect(resolveUsageLimitsAfterProbe({ published: signIn, probed: failed })).toBe(failed);
  });
});
