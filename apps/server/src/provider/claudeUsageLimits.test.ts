import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import { paceOf, paceRemainingPercent } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  claimClaudeScopedLimitNames,
  claudeRateLimitEventToUpdate,
  claudeUsageResponseToLimits,
  makeClaudeScopedLimitNames,
  recordClaudeUsageResponse,
} from "./claudeUsageLimits.ts";

const checkedAt = "2026-07-18T10:00:00.000Z";
const noNames = { overageIncluded: undefined } as const;

describe("claudeUsageResponseToLimits", () => {
  it("maps the session, weekly, and model-scoped weekly windows", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 54, resets_at: "2026-07-18T14:39:00Z" },
            seven_day: { utilization: 18.4, resets_at: "2026-07-24T08:59:00+00:00" },
            seven_day_opus: { utilization: 3, resets_at: null },
            ...({
              model_scoped: [
                { display_name: "Fable", utilization: 73, resets_at: "2026-07-24T08:59:00Z" },
                { display_name: "Ghost", utilization: null, resets_at: null },
              ],
            } as object),
            extra_usage: {
              is_enabled: false,
              monthly_limit: null,
              used_credits: null,
              utilization: null,
            },
          },
        },
      }),
    ).toEqual({
      names: { overageIncluded: "Fable" },
      limits: {
        checkedAt,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 54,
            windowDurationMins: 300,
            resetsAt: "2026-07-18T14:39:00.000Z",
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 18.4,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
          {
            id: "seven_day_overage_included",
            kind: "weekly",
            label: "Fable",
            usedPercent: 73,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
        ],
      },
    });
  });

  it("gives an unstarted session the weekly reset while the weekly limit is spent", () => {
    const windows = (fiveHourUtilization: number, fiveHourResetsAt: string | null = null) =>
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: fiveHourUtilization, resets_at: fiveHourResetsAt },
            seven_day: { utilization: 100, resets_at: "2026-07-24T08:59:00Z" },
          },
        },
      }).limits.windows;

    const unstartedSession = windows(0)[0]!;
    expect(unstartedSession).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 0,
      resetsAt: "2026-07-24T08:59:00.000Z",
    });
    for (const now of [
      Date.parse("2026-07-20T08:59:00.000Z"),
      Date.parse("2026-07-24T06:59:00.000Z"),
    ]) {
      expect(paceOf(unstartedSession, now)).toBeNull();
      expect(paceRemainingPercent(unstartedSession, now)).toBeNull();
    }
    expect(windows(12)[0]).not.toHaveProperty("resetsAt");
    expect(windows(0, "2026-07-18T14:39:00Z")[0]).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 0,
      windowDurationMins: 300,
      resetsAt: "2026-07-18T14:39:00.000Z",
    });
  });

  it("leaves an unstarted session without a reset while weekly usage remains", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 0, resets_at: null },
            seven_day: { utilization: 99, resets_at: "2026-07-24T08:59:00Z" },
          },
        },
      }).limits.windows[0],
    ).not.toHaveProperty("resetsAt");
  });

  const enterpriseResponse = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: null,
      seven_day: null,
      spend: {
        enabled: true,
        used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
        limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
        percent: 9,
      },
      extra_usage: {
        is_enabled: true,
        used_credits: 4_631,
        monthly_limit: 50_000,
        utilization: 9.261999999999999,
        currency: "USD",
        decimal_places: 2,
      },
    },
  };
  const monthlyWindow = {
    id: "monthly_spend",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: expect.closeTo(9.262, 10),
  };

  it("maps the captured Enterprise budget precisely, preferring spend beside rolling windows", () => {
    expect(claudeUsageResponseToLimits({ checkedAt, response: enterpriseResponse }).limits).toEqual(
      {
        checkedAt,
        windows: [monthlyWindow],
      },
    );
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...enterpriseResponse.rate_limits,
        five_hour: { utilization: 12, resets_at: null },
        extra_usage: {
          ...enterpriseResponse.rate_limits.extra_usage,
          used_credits: 30_000,
          utilization: 60,
        },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 12,
        windowDurationMins: 300,
      },
      monthlyWindow,
    ]);
  });

  it("treats a plan account without readable limits as a failed probe, not an API key", () => {
    const reasonFor = (subscription_type: string | null, tokenSource?: string) =>
      claudeUsageResponseToLimits({
        checkedAt,
        response: { rate_limits_available: false, rate_limits: null, subscription_type },
        tokenSource,
      }).limits.unavailable?.reason;
    expect(reasonFor("max")).toBe("probeFailed");
    expect(reasonFor(null, "CLAUDE_CODE_OAUTH_TOKEN")).toBe("probeFailed");
    expect(reasonFor(null, "ANTHROPIC_AUTH_TOKEN")).toBe("unsupported");
    expect(reasonFor(null)).toBe("unsupported");
  });
});

describe("claudeRateLimitEventToUpdate", () => {
  it("scales the 0–1 utilization and epoch-second reset onto the probe's window id", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed_warning",
          rateLimitType: "seven_day",
          utilization: 0.85,
          resetsAt: 1_784_000_000,
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 85,
          windowDurationMins: 10080,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
      ],
    });
  });

  it("maps every window in the unifiedWindows the CLI streams below the warning threshold", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed",
          resetsAt: 1_793_576_803,
          rateLimitType: "five_hour",
          isUsingOverage: false,
          ...({
            unifiedWindows: {
              five_hour: { utilization: 0.15, resetsAt: 1_793_576_803 },
              seven_day: { utilization: 0.31, resetsAt: 1_793_994_403 },
              seven_day_overage_included: { utilization: 0.4, resetsAt: 1_793_994_403 },
            },
          } as object),
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 15,
          windowDurationMins: 300,
          resetsAt: "2026-11-01T23:46:43.000Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 31,
          windowDurationMins: 10080,
          resetsAt: "2026-11-06T19:46:43.000Z",
        },
        {
          id: "seven_day_overage_included",
          kind: "weekly",
          label: "Model-scoped",
          usedPercent: 40,
          windowDurationMins: 10080,
          resetsAt: "2026-11-06T19:46:43.000Z",
        },
      ],
    });
  });

  effectIt.effect(
    "keeps the probed model name through a failed probe on the same account only",
    () =>
      Effect.gen(function* () {
        const ref = yield* makeClaudeScopedLimitNames;
        const probe = (
          email: string | undefined,
          rate_limits: unknown,
          workspaceId: string | null = "org-1",
        ) =>
          claimClaudeScopedLimitNames(ref, { email, workspaceId: workspaceId ?? undefined }).pipe(
            Effect.andThen(
              recordClaudeUsageResponse(
                ref,
                {
                  checkedAt,
                  response: { rate_limits_available: true, rate_limits: rate_limits as never },
                },
                { email, workspaceId: workspaceId ?? undefined },
              ),
            ),
            Effect.andThen(Ref.get(ref)),
            Effect.map((names) => names.overageIncluded),
          );
        const named = {
          model_scoped: [{ display_name: "Fable", utilization: 10, resets_at: null }],
        };
        expect(yield* probe("a@example.com", named)).toBe("Fable");
        expect(yield* probe("A@example.com", null)).toBe("Fable");
        // Signed out, or a status check that lost the identity, is not the account the name came from.
        expect(yield* probe(undefined, null)).toBeUndefined();
        expect(yield* probe("a@example.com", named)).toBe("Fable");
        // A path that cannot read the workspace still probes the same account.
        expect(yield* probe("a@example.com", null, null)).toBe("Fable");
        expect(yield* probe("a@example.com", null, "org-2")).toBeUndefined();
        expect(yield* probe("a@example.com", named)).toBe("Fable");
        expect(yield* probe("b@example.com", null)).toBeUndefined();

        // An overlapping probe for another account claimed the names before this one recorded.
        yield* claimClaudeScopedLimitNames(ref, { email: "a@example.com" });
        yield* claimClaudeScopedLimitNames(ref, { email: "b@example.com" });
        yield* recordClaudeUsageResponse(
          ref,
          { checkedAt, response: { rate_limits_available: true, rate_limits: named as never } },
          { email: "a@example.com" },
        );
        expect((yield* Ref.get(ref)).overageIncluded).toBeUndefined();

        // A probe that read account A before B's probe and failed late keeps B's name.
        const b = { email: "b@example.com", accountCheckedAt: "2026-11-06T12:01:00.000Z" };
        yield* claimClaudeScopedLimitNames(ref, b);
        yield* recordClaudeUsageResponse(
          ref,
          { checkedAt, response: { rate_limits_available: true, rate_limits: named as never } },
          b,
        );
        yield* claimClaudeScopedLimitNames(ref, {
          email: "a@example.com",
          accountCheckedAt: "2026-11-06T12:00:00.000Z",
        });
        expect((yield* Ref.get(ref)).overageIncluded).toBe("Fable");
        // A newer probe of another account still drops it.
        yield* claimClaudeScopedLimitNames(ref, {
          email: "a@example.com",
          accountCheckedAt: "2026-11-06T12:02:00.000Z",
        });
        expect((yield* Ref.get(ref)).overageIncluded).toBeUndefined();

        // The workspace is read after the account, so an organization switch compares its own read time.
        const w1 = {
          email: "c@example.com",
          workspaceId: "org-1",
          accountCheckedAt: "2026-11-06T12:05:00.000Z",
          workspaceCheckedAt: "2026-11-06T12:05:00.000Z",
        };
        yield* claimClaudeScopedLimitNames(ref, w1);
        yield* recordClaudeUsageResponse(
          ref,
          { checkedAt, response: { rate_limits_available: true, rate_limits: named as never } },
          w1,
        );
        const w2 = {
          ...w1,
          workspaceId: "org-2",
          accountCheckedAt: "2026-11-06T12:04:00.000Z",
          workspaceCheckedAt: "2026-11-06T12:06:00.000Z",
        };
        yield* claimClaudeScopedLimitNames(ref, {
          ...w2,
          workspaceCheckedAt: "2026-11-06T12:04:30.000Z",
        });
        expect((yield* Ref.get(ref)).overageIncluded).toBe("Fable");
        yield* claimClaudeScopedLimitNames(ref, w2);
        expect((yield* Ref.get(ref)).overageIncluded).toBeUndefined();
      }),
  );

  it("keeps one row per window when a warning frame also carries unifiedWindows", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed_warning",
          rateLimitType: "seven_day",
          utilization: 0.8,
          ...({
            unifiedWindows: {
              seven_day: { utilization: 0.81 },
              seven_day_overage_included: { utilization: 0.4 },
            },
          } as object),
        },
        { overageIncluded: "Fable" },
      ),
    ).toEqual({
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 81,
        },
        {
          id: "seven_day_overage_included",
          kind: "weekly",
          label: "Fable",
          usedPercent: 40,
          windowDurationMins: 10080,
        },
      ],
    });
  });

  it("omits window duration without a reset so borrowed weekly resets stay unpaced while real sessions keep pace", () => {
    const borrowed = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 0, resets_at: null },
          seven_day: { utilization: 100, resets_at: "2026-07-24T08:59:00Z" },
        },
      },
    }).limits;

    const noResetUpdate = claudeRateLimitEventToUpdate(
      { status: "rejected", rateLimitType: "five_hour", utilization: 0.12 },
      noNames,
    )!;
    expect(noResetUpdate.windows[0]).not.toHaveProperty("windowDurationMins");

    const afterBorrowedEvent = applyUsageLimitsUpdate({
      previous: borrowed,
      update: noResetUpdate,
      checkedAt: "2026-07-18T10:05:00.000Z",
    })!;
    const borrowedSession = afterBorrowedEvent.windows[0]!;
    expect(borrowedSession).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 12,
      resetsAt: "2026-07-24T08:59:00.000Z",
    });
    const twoHoursBeforeWeekly = Date.parse("2026-07-24T06:59:00.000Z");
    expect(paceOf(borrowedSession, twoHoursBeforeWeekly)).toBeNull();
    expect(paceRemainingPercent(borrowedSession, twoHoursBeforeWeekly)).toBeNull();

    const realResetUpdate = claudeRateLimitEventToUpdate(
      {
        status: "allowed",
        rateLimitType: "five_hour",
        utilization: 0.1,
        resetsAt: Math.floor(Date.parse("2026-07-24T13:59:00.000Z") / 1000),
      },
      noNames,
    )!;
    const restoredSession = applyUsageLimitsUpdate({
      previous: afterBorrowedEvent,
      update: realResetUpdate,
      checkedAt: "2026-07-24T09:05:00.000Z",
    })!.windows[0]!;
    expect(restoredSession).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 10,
      windowDurationMins: 300,
      resetsAt: "2026-07-24T13:59:00.000Z",
    });
    expect(paceRemainingPercent(restoredSession, Date.parse("2026-07-24T11:59:00.000Z"))).toBe(40);

    const started = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 20, resets_at: "2026-07-18T14:39:00Z" },
          seven_day: { utilization: 50, resets_at: "2026-07-24T08:59:00Z" },
        },
      },
    }).limits;
    const startedSession = applyUsageLimitsUpdate({
      previous: started,
      update: claudeRateLimitEventToUpdate(
        { status: "allowed", rateLimitType: "five_hour", utilization: 0.35 },
        noNames,
      )!,
      checkedAt: "2026-07-18T10:39:00.000Z",
    })!.windows[0]!;
    expect(startedSession).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 35,
      windowDurationMins: 300,
      resetsAt: "2026-07-18T14:39:00.000Z",
    });
    expect(paceRemainingPercent(startedSession, Date.parse("2026-07-18T12:39:00.000Z"))).toBe(40);
  });
});
