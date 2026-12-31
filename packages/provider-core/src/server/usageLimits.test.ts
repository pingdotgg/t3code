import { nextPendingWindowResetMs } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  applyUsageLimitsUpdate,
  resolveUsageLimitsAfterProbe,
  workspaceUsage,
} from "./usageLimits.ts";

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
  });

  it("keeps the last good windows through a failed probe, stamps lastRefreshFailedAt, and clears it on recovery", () => {
    const failedAt = "2026-09-03T12:05:00.000Z";
    const failed = {
      checkedAt: failedAt,
      windows: [],
      unavailable: { reason: "probeFailed" as const },
    };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    const fallbackWorkspace = { checkedAt, windows: [weekly] };
    workspaceUsage.set(published, fallbackWorkspace);

    const stamped = resolveUsageLimitsAfterProbe({ published, probed: failed });
    expect(stamped).toEqual({ ...published, lastRefreshFailedAt: failedAt });
    expect(stamped?.windows).toBe(published.windows);
    expect(stamped?.checkedAt).toBe(published.checkedAt);
    expect(stamped ? workspaceUsage.get(stamped) : undefined).toBe(fallbackWorkspace);

    // A later successful probe replaces the stamped limits and clears lastRefreshFailedAt.
    const recovered = {
      checkedAt: "2026-09-03T12:06:00.000Z",
      windows: [{ ...session, usedPercent: 0 }, weekly],
    };
    const afterRecovery = resolveUsageLimitsAfterProbe({ published: stamped, probed: recovered });
    expect(afterRecovery).toBe(recovered);
    expect(afterRecovery?.lastRefreshFailedAt).toBeUndefined();

    // Empty-window published limits keep the published reference without stamping failure metadata.
    const emptyPublished = { checkedAt, windows: [] };
    expect(resolveUsageLimitsAfterProbe({ published: emptyPublished, probed: failed })).toBe(
      emptyPublished,
    );

    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});

it("keeps an unread window's age and failure when a later update only names another window", () => {
  const resetsAt = "2026-09-03T12:30:00.000Z";
  const failedAt = "2026-09-03T12:31:00.000Z";
  const updatedAt = "2026-09-03T12:32:00.000Z";
  const published = { checkedAt, windows: [{ ...session, resetsAt }, weekly] };
  const live = applyUsageLimitsUpdate({
    previous: published,
    update: { windows: [{ ...weekly, usedPercent: 76 }] },
    checkedAt: "2026-09-03T12:29:00.000Z",
  });
  const failed = resolveUsageLimitsAfterProbe({
    published: live,
    probed: { checkedAt: failedAt, windows: [], unavailable: { reason: "probeFailed" } },
  });
  const updated = applyUsageLimitsUpdate({
    previous: failed,
    update: { windows: [{ ...weekly, usedPercent: 77 }] },
    checkedAt: updatedAt,
  });
  // `checkedAt` picks the freshest environment for an account, so it must follow the update.
  expect(updated).toMatchObject({
    checkedAt: updatedAt,
    unreadSince: checkedAt,
    lastRefreshFailedAt: failedAt,
  });
  expect(nextPendingWindowResetMs(updated)).toBe(Date.parse(resetsAt));

  const settled = applyUsageLimitsUpdate({
    previous: updated,
    update: { windows: [{ ...session, usedPercent: 1, resetsAt: "2026-09-03T17:30:00.000Z" }] },
    checkedAt: "2026-09-03T12:33:00.000Z",
  });
  expect(settled).not.toHaveProperty("unreadSince");
  expect(settled).not.toHaveProperty("lastRefreshFailedAt");

  // Naming a window without changing it reads it too.
  const confirmed = applyUsageLimitsUpdate({
    previous: updated,
    update: {
      windows: [
        { ...session, resetsAt },
        { ...weekly, usedPercent: 78 },
      ],
    },
    checkedAt: "2026-09-03T12:33:00.000Z",
  });
  const later = applyUsageLimitsUpdate({
    previous: confirmed,
    update: { windows: [{ ...weekly, usedPercent: 79 }] },
    checkedAt: "2026-09-03T12:34:00.000Z",
  });
  expect(later).not.toHaveProperty("unreadSince");
});
