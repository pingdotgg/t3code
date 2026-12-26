import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  applyUsageLimitsUpdate,
  resolveUsageLimitsAfterProbe,
  usageReports,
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

  it("toggles usageBlocked on windowless updates and preserves identity on repeats", () => {
    const blocked = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [], usageBlocked: true },
    });
    expect(blocked).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [session, weekly],
      usageBlocked: true,
    });
    expect(
      applyUsageLimitsUpdate({
        previous: blocked,
        checkedAt: "2026-09-03T12:00:06.000Z",
        update: { windows: [], usageBlocked: true },
      }),
    ).toBe(blocked);
    const unblocked = applyUsageLimitsUpdate({
      previous: blocked,
      checkedAt: "2026-09-03T12:00:07.000Z",
      update: { windows: [], usageBlocked: false },
    });
    expect(unblocked).toEqual({
      checkedAt: "2026-09-03T12:00:07.000Z",
      windows: [session, weekly],
    });

    const baseProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
    };
    expect(
      usageReports({ ...baseProvider, usageLimits: blocked }).map((r) => ({
        partial: r.partial ?? false,
        checkedAt: r.usageLimits?.checkedAt,
        usageBlocked: r.usageLimits?.usageBlocked,
      })),
    ).toEqual([
      { partial: false, checkedAt, usageBlocked: undefined },
      { partial: true, checkedAt: "2026-09-03T12:00:05.000Z", usageBlocked: true },
    ]);
    expect(
      usageReports({ ...baseProvider, usageLimits: unblocked }).map((r) => ({
        partial: r.partial ?? false,
        checkedAt: r.usageLimits?.checkedAt,
        usageBlocked: r.usageLimits?.usageBlocked,
      })),
    ).toEqual([
      { partial: false, checkedAt, usageBlocked: undefined },
      { partial: true, checkedAt: "2026-09-03T12:00:07.000Z", usageBlocked: undefined },
    ]);
    const clearedFromBlockedProbe = applyUsageLimitsUpdate({
      previous: { ...published, usageBlocked: true },
      checkedAt: "2026-09-03T12:00:08.000Z",
      update: { windows: [], usageBlocked: false },
    });
    expect(
      usageReports({ ...baseProvider, usageLimits: clearedFromBlockedProbe }).every(
        (r) => r.usageLimits?.usageBlocked === undefined,
      ),
    ).toBe(true);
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

  it("keeps a read's denial until a read restores usage", () => {
    const denied = { checkedAt, windows: [session, weekly], ordinaryUsageDenied: true };
    // The stream only knows the workspace reason; clearing it leaves the denial.
    expect(
      applyUsageLimitsUpdate({
        previous: denied,
        checkedAt: "2026-09-03T12:00:05.000Z",
        update: { windows: [{ ...session, usedPercent: 0 }], usageBlocked: false },
      }),
    ).toMatchObject({ ordinaryUsageDenied: true });
    const unknown = { checkedAt: "2026-09-03T12:01:00.000Z", windows: [session, weekly] };
    const stillDenied = resolveUsageLimitsAfterProbe({ published: denied, probed: unknown });
    expect(stillDenied).toMatchObject({ ordinaryUsageDenied: true });
    expect(
      resolveUsageLimitsAfterProbe({
        published: stillDenied,
        probed: { ...unknown, checkedAt: "2026-09-03T12:02:00.000Z", ordinaryUsageDenied: false },
      }),
    ).toMatchObject({ ordinaryUsageDenied: false });

    // A tick during the null read keeps the denial on the full report too.
    const ticked = applyUsageLimitsUpdate({
      previous: denied,
      checkedAt: "2026-09-03T12:00:40.000Z",
      update: { windows: [{ ...session, usedPercent: 41 }] },
    });
    const overlapping = resolveUsageLimitsAfterProbe({
      published: ticked,
      probed: { ...unknown, checkedAt: "2026-09-03T12:00:30.000Z" },
    });
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      ...(overlapping ? { usageLimits: overlapping } : {}),
    };
    expect(
      usageReports(provider)
        .filter((report) => !report.partial)
        .map((report) => report.usageLimits?.ordinaryUsageDenied),
    ).toEqual([true]);

    // An older overlapping probe cannot clear a newer denial or reinstate a cleared one.
    const newerDenied = {
      checkedAt: "2026-09-03T12:02:00.000Z",
      windows: [session, weekly],
      ordinaryUsageDenied: true,
    };
    const olderAllowed = {
      checkedAt: "2026-09-03T12:01:00.000Z",
      windows: [session, weekly],
      ordinaryUsageDenied: false,
    };
    expect(
      resolveUsageLimitsAfterProbe({ published: newerDenied, probed: olderAllowed }),
    ).toMatchObject({ checkedAt: newerDenied.checkedAt, ordinaryUsageDenied: true });
    expect(
      resolveUsageLimitsAfterProbe({
        published: { ...newerDenied, ordinaryUsageDenied: false },
        probed: { ...olderAllowed, ordinaryUsageDenied: true },
      }),
    ).toMatchObject({ checkedAt: newerDenied.checkedAt, ordinaryUsageDenied: false });
  });

  it("keeps a newer streamed usageBlocked over an older probe without overriding a newer probe flag", () => {
    const streamedBlock = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [], usageBlocked: true },
    });
    const olderProbe = { checkedAt: "2026-09-03T12:00:03.000Z", windows: [session, weekly] };
    expect(
      resolveUsageLimitsAfterProbe({ published: streamedBlock, probed: olderProbe }),
    ).toMatchObject({ checkedAt: "2026-09-03T12:00:05.000Z", usageBlocked: true });

    const windowTick = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });
    const blockedProbe = {
      checkedAt: "2026-09-03T12:00:03.000Z",
      windows: [session, weekly],
      usageBlocked: true,
    };
    expect(
      resolveUsageLimitsAfterProbe({ published: windowTick, probed: blockedProbe }),
    ).toMatchObject({ checkedAt: "2026-09-03T12:00:05.000Z", usageBlocked: true });
  });
});
