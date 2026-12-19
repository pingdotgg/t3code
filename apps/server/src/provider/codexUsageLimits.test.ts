import * as DateTime from "effect/DateTime";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import {
  applyUsageLimitsUpdate,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import { exhaustedUsageWindow, isUsageBlocked } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  activeCodexUsageLimit,
  codexAccountRead,
  isCodexUsageBlocked,
  codexMessageResetAt,
  codexRateLimitsToLimits,
  codexRateLimitsToUpdate,
  codexUsageLimitResetAt,
  type CodexRateLimitSnapshot,
  mergeCodexRateLimits,
} from "./codexUsageLimits.ts";

const checkedAt = "2026-07-18T10:00:00.000Z";

describe("codexRateLimitsToLimits", () => {
  it("keeps a seat-based workspace with a zero credit cap usable while its plan windows have room", () => {
    const usageLimits = codexRateLimitsToLimits({
      checkedAt,
      snapshot: {
        limitId: "codex",
        planType: "team",
        rateLimitReachedType: null,
        primary: { usedPercent: 0, resetsAt: 1_784_000_000, windowDurationMins: 300 },
        secondary: { usedPercent: 14, resetsAt: 1_784_500_000, windowDurationMins: 10080 },
        individualLimit: { remainingPercent: 0, resetsAt: 1_796_083_200 },
      },
    });
    expect(
      exhaustedUsageWindow(
        {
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
          usageLimits,
        },
        Date.parse(checkedAt),
        "gpt-6.1-sol",
      ),
    ).toBeUndefined();
  });

  it("maps primary and secondary onto the session and weekly windows", () => {
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: {
          planType: "plus",
          primary: { usedPercent: 12, resetsAt: 1_784_000_000, windowDurationMins: 300 },
          secondary: { usedPercent: 47, resetsAt: 1_784_500_000, windowDurationMins: 10080 },
        },
      }),
    ).toEqual({
      checkedAt,
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 12,
          windowDurationMins: 300,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 47,
          windowDurationMins: 10080,
          resetsAt: "2026-07-19T22:26:40.000Z",
        },
      ],
    });
  });

  it("selects the main Codex allowance and leaves Spark out", () => {
    const spark = {
      limitId: "codex_bengalfox",
      individualLimit: { remainingPercent: 99, resetsAt: 1_784_500_000 },
      primary: { usedPercent: 0, windowDurationMins: 300 },
      secondary: { usedPercent: 90, windowDurationMins: 10080 },
    };
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: spark,
        rateLimitsByLimitId: {
          codex_bengalfox: spark,
          codex: { secondary: { usedPercent: 42, windowDurationMins: 10080 } },
        },
      }).windows,
    ).toEqual([
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 42,
        windowDurationMins: 10080,
      },
    ]);
  });
});

// regression: #60456
describe("blocked Codex accounts", () => {
  const futureReset = 1_784_714_400; // 2026-07-22T10:00:00Z
  const weekAt = (usedPercent: number, resetsAt = futureReset) => ({
    usedPercent,
    resetsAt,
    windowDurationMins: 10080,
  });

  it("leaves a model-specific workspace block out of the main allowance", () => {
    const spark = {
      limitId: "codex_bengalfox",
      rateLimitReachedType: "workspace_owner_credits_depleted",
      primary: { usedPercent: 0, windowDurationMins: 300 },
    };
    expect(codexRateLimitsToLimits({ checkedAt, snapshot: spark }).usageBlocked).toBeUndefined();
    expect(codexRateLimitsToUpdate(spark)).toBeUndefined();
  });

  it("clears a probed workspace block when the session next reports a change", () => {
    let session: CodexRateLimitSnapshot | undefined;
    let published = codexRateLimitsToLimits({ checkedAt, snapshot: {} });
    const notify = (usedPercent: number, at: string) => {
      const rateLimits = {
        limitId: "codex",
        rateLimitReachedType: null,
        primary: { usedPercent, resetsAt: futureReset, windowDurationMins: 300 },
      };
      const update = codexRateLimitsToUpdate(rateLimits, session);
      session = mergeCodexRateLimits(session, rateLimits);
      if (update)
        published = applyUsageLimitsUpdate({ previous: published, update, checkedAt: at })!;
    };
    notify(10, "2026-07-18T10:01:00.000Z");
    published = resolveUsageLimitsAfterProbe({
      published,
      probed: codexRateLimitsToLimits({
        checkedAt: "2026-07-18T10:02:00.000Z",
        ordinaryUsageAllowed: null,
        snapshot: {
          limitId: "codex",
          rateLimitReachedType: "workspace_owner_credits_depleted",
          primary: { usedPercent: 10, resetsAt: futureReset, windowDurationMins: 300 },
        },
      }),
    })!;
    expect(isUsageBlocked(published)).toBe(true);
    // A token tick repeats what the session cached before the probe.
    notify(10, "2026-07-18T10:03:00.000Z");
    expect(isUsageBlocked(published)).toBe(true);
    notify(11, "2026-07-18T10:04:00.000Z");
    expect(isUsageBlocked(published)).toBe(false);
    expect(published.windows.map((window) => window.usedPercent)).toEqual([11]);
  });

  it("keeps a denial reported beside a workspace block until a read allows usage", () => {
    const read = (
      at: string,
      ordinaryUsageAllowed: boolean | null,
      rateLimitReachedType: string | null,
      secondary: ReturnType<typeof weekAt>,
      published?: ReturnType<typeof codexRateLimitsToLimits>,
    ) =>
      resolveUsageLimitsAfterProbe({
        published,
        probed: codexRateLimitsToLimits({
          checkedAt: at,
          ordinaryUsageAllowed,
          snapshot: { limitId: "codex", planType: "team", rateLimitReachedType, secondary },
        }),
      })!;
    const blocked = read(checkedAt, false, "workspace_member_credits_depleted", weekAt(100));
    expect(blocked).toMatchObject({ usageBlocked: true, ordinaryUsageDenied: true });
    const afterReset = read("2026-07-23T10:00:00.000Z", null, null, weekAt(0), blocked);
    expect(afterReset.usageBlocked).toBeUndefined();
    expect(isUsageBlocked(afterReset)).toBe(true);
    // The stream cannot report the permission, so healthy windows do not end the denial.
    const ticked = applyUsageLimitsUpdate({
      previous: afterReset,
      checkedAt: "2026-07-23T10:01:00.000Z",
      update: { windows: [{ ...afterReset.windows[0]!, usedPercent: 1 }], usageBlocked: false },
    });
    expect(isUsageBlocked(ticked)).toBe(true);
    const allowed = read("2026-07-23T10:02:00.000Z", true, null, weekAt(1), ticked);
    expect(isUsageBlocked(allowed)).toBe(false);
  });

  it("lets an ordinary timed limit end at its reset", () => {
    const limited = resolveUsageLimitsAfterProbe({
      published: undefined,
      probed: codexRateLimitsToLimits({
        checkedAt,
        ordinaryUsageAllowed: false,
        snapshot: {
          limitId: "codex",
          planType: "plus",
          rateLimitReachedType: "rate_limit_reached",
          secondary: weekAt(100),
        },
      }),
    })!;
    expect(isUsageBlocked(limited)).toBe(false);
    expect(limited.windows[0]).toMatchObject({
      usedPercent: 100,
      resetsAt: "2026-07-22T10:00:00.000Z",
    });
    const afterReset = resolveUsageLimitsAfterProbe({
      published: limited,
      probed: codexRateLimitsToLimits({
        checkedAt: "2026-07-23T10:00:00.000Z",
        ordinaryUsageAllowed: null,
        snapshot: { limitId: "codex", planType: "plus", secondary: weekAt(0) },
      }),
    });
    expect(isUsageBlocked(afterReset)).toBe(false);
    // The same denial with no exhausted window left to explain it is a block.
    expect(
      isUsageBlocked(
        codexRateLimitsToLimits({
          checkedAt,
          ordinaryUsageAllowed: false,
          snapshot: { limitId: "codex", secondary: weekAt(100, 1_784_000_000) },
        }),
      ),
    ).toBe(true);
  });

  it("gives a workspace block no reset", () => {
    expect(
      activeCodexUsageLimit({
        limitId: "codex",
        rateLimitReachedType: "workspace_owner_credits_depleted",
        secondary: weekAt(100),
      }),
    ).toEqual({ resetAt: null });
  });

  const readAt = Date.parse(checkedAt);
  const afterReset = DateTime.makeUnsafe("2026-07-23T10:00:00.000Z");

  it("does not turn a timed limit into a denial once its window expires in the same session", () => {
    const session = mergeCodexRateLimits(
      undefined,
      codexAccountRead(
        {
          ordinaryUsageAllowed: false,
          rateLimits: {
            limitId: "codex",
            rateLimitReachedType: "rate_limit_reached",
            primary: weekAt(100),
          },
        },
        readAt,
      ),
    );
    expect(activeCodexUsageLimit(session)).toEqual({ resetAt: "2026-07-22T10:00:00.000Z" });
    // Nothing is active after the reset, so a later failure's own reset time is used.
    expect(isCodexUsageBlocked(session)).toBe(false);
    expect(activeCodexUsageLimit(session, afterReset)).toBeUndefined();
  });

  it("keeps a read's denial when a notification clears only the workspace block", () => {
    const denied = codexAccountRead(
      {
        ordinaryUsageAllowed: false,
        rateLimits: {
          limitId: "codex",
          rateLimitReachedType: "workspace_member_credits_depleted",
          secondary: weekAt(100),
        },
      },
      readAt,
    );
    const notified = mergeCodexRateLimits(denied, {
      limitId: "codex",
      rateLimitReachedType: null,
      secondary: weekAt(100),
    });
    expect(isCodexUsageBlocked(notified)).toBe(true);
    expect(activeCodexUsageLimit(notified)).toEqual({ resetAt: null });
    const read = (ordinaryUsageAllowed: boolean | null) =>
      mergeCodexRateLimits(
        notified,
        codexAccountRead(
          { ordinaryUsageAllowed, rateLimits: { limitId: "codex", secondary: weekAt(100) } },
          readAt,
        ),
      );
    expect(isCodexUsageBlocked(read(null))).toBe(true);
    expect(activeCodexUsageLimit(read(true))).toEqual({ resetAt: "2026-07-22T10:00:00.000Z" });
  });
});

describe("codexRateLimitsToUpdate", () => {
  it("carries only the windows the notification names", () => {
    expect(
      codexRateLimitsToUpdate({
        secondary: { usedPercent: 51, windowDurationMins: 10080 },
      }),
    ).toEqual({
      windows: [
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 51,
          windowDurationMins: 10080,
        },
      ],
    });
    expect(codexRateLimitsToUpdate({ planType: "plus" })).toBeUndefined();
  });

  it("ignores Spark notifications so they cannot overwrite the main allowance", () => {
    expect(
      codexRateLimitsToUpdate({
        limitId: "codex_bengalfox",
        individualLimit: { remainingPercent: 99, resetsAt: 1_784_500_000 },
        primary: { usedPercent: 0, windowDurationMins: 300 },
        secondary: { usedPercent: 90, windowDurationMins: 10080 },
      }),
    ).toBeUndefined();
    expect(
      codexRateLimitsToUpdate({
        limitId: "codex",
        secondary: { usedPercent: 42, windowDurationMins: 10080 },
      })?.windows,
    ).toEqual([
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 42,
        windowDurationMins: 10080,
      },
    ]);
  });
});

describe("mergeCodexRateLimits", () => {
  it("updates monthly credit usage, retains it when omitted, and clears an explicit null", () => {
    const snapshot = {
      limitId: "codex",
      primary: { usedPercent: 12 },
      individualLimit: { remainingPercent: 99, resetsAt: 1_784_500_000 },
    };
    const individualLimit = { remainingPercent: 75, resetsAt: 1_787_000_000 };
    const changed = mergeCodexRateLimits(snapshot, { individualLimit });
    expect(changed).toEqual({ ...snapshot, individualLimit });
    expect(codexRateLimitsToUpdate(changed!)).toEqual({
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 12,
          windowDurationMins: 300,
        },
        {
          id: "individual",
          kind: "monthly",
          label: "Monthly credit limit",
          usedPercent: 25,
          resetsAt: "2026-08-17T20:53:20.000Z",
        },
      ],
    });

    const retained = mergeCodexRateLimits(changed, { primary: null });
    expect(retained).toEqual({ ...snapshot, primary: null, individualLimit });
    const cleared = mergeCodexRateLimits(retained, { individualLimit: null });
    expect(cleared).toEqual({ ...snapshot, primary: null, individualLimit: null });
    expect(codexRateLimitsToLimits({ checkedAt, snapshot: cleared! }).windows).toEqual([]);
  });

  it("ignores a model-specific snapshot so it cannot replace the main allowance", () => {
    const main = {
      limitId: "codex",
      primary: { usedPercent: 100, resetsAt: 1_800_000_000, windowDurationMins: 300 },
    };
    expect(
      mergeCodexRateLimits(main, {
        limitId: "spark",
        individualLimit: { remainingPercent: 99, resetsAt: 1_784_500_000 },
        primary: { usedPercent: 3, resetsAt: 1_800_000_000, windowDurationMins: 300 },
      }),
    ).toBe(main);
  });
});

describe("codexUsageLimitResetAt", () => {
  it("waits for every exhausted window and never invents an unknown reset", () => {
    expect(
      codexUsageLimitResetAt({
        primary: { usedPercent: 100, resetsAt: 2000000000 },
        secondary: { usedPercent: 100, resetsAt: 2000100000 },
      }),
    ).toBe("2033-05-19T07:20:00.000Z");
    expect(codexUsageLimitResetAt({ primary: { usedPercent: 100 } })).toBeNull();
    expect(
      codexUsageLimitResetAt({ primary: { usedPercent: 50, resetsAt: 2000000000 } }),
    ).toBeNull();
  });
});

describe("codexMessageResetAt", () => {
  const dhaka = DateTime.zoneMakeNamedUnsafe("Asia/Dhaka");
  const at = (iso: string) => DateTime.makeUnsafe(iso);
  const failedAt = at("2026-11-07T03:00:00Z"); // 09:00 in Dhaka

  // Codex prints local time without seconds, so the parsed reset is the minute after.
  it("reads Codex's same-day and dated reset text in Codex's zone", () => {
    expect(
      codexMessageResetAt("You’ve hit your usage limit. Try again at 3:37 PM.", failedAt, dhaka),
    ).toBe("2026-11-07T09:38:00.000Z");
    expect(
      codexMessageResetAt("Upgrade, or try again at Dec 1st, 2026 12:05 AM.", failedAt, dhaka),
    ).toBe("2026-11-30T18:06:00.000Z");
    expect(codexMessageResetAt("Try again at 12:30 PM.", failedAt, dhaka)).toBe(
      "2026-11-07T06:31:00.000Z",
    );
  });

  it("takes the later instant of a repeated DST hour", () => {
    // 1:30 AM occurs twice in New York on Nov 1st, 2026: 05:30Z (EDT) and 06:30Z (EST).
    const newYork = DateTime.zoneMakeNamedUnsafe("America/New_York");
    for (const iso of ["2026-11-01T05:15:00Z", "2026-11-01T06:15:00Z"]) {
      expect(codexMessageResetAt("Try again at 1:30 AM.", at(iso), newYork)).toBe(
        "2026-11-01T06:31:00.000Z",
      );
    }
  });
});
