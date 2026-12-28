import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { claudeRateLimitEventToUpdate, claudeUsageResponseToLimits } from "./claudeUsageLimits.ts";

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
            id: "seven_day_fable",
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
        overageAllowed: true,
        windowDurationMins: 300,
      },
      monthlyWindow,
    ]);
  });

  it("only lets a full weekly allowance use enabled credits with room to spend", () => {
    const credits = { is_enabled: true, monthly_limit: 100, used_credits: 99, utilization: 100 };
    type Extra = NonNullable<SDKControlGetUsageResponse["rate_limits"]>["extra_usage"];
    const allowed = (extra_usage: NonNullable<Extra>) =>
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            seven_day: { utilization: 100, resets_at: null },
            extra_usage,
          },
        },
      }).limits.windows[0]?.overageAllowed === true;

    expect(allowed(credits)).toBe(true);
    expect(allowed({ ...credits, used_credits: 100 })).toBe(false);
    expect(allowed({ ...credits, is_enabled: false })).toBe(false);
    expect(allowed({ ...credits, monthly_limit: 0, utilization: 0 })).toBe(false);
    expect(allowed({ ...credits, monthly_limit: null, utilization: null })).toBe(true);

    // Enterprise spend budget without extra_usage still authorizes overage unless zero-capped.
    const enterpriseOnly = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          seven_day: { utilization: 100, resets_at: null },
          extra_usage: null,
          ...({ spend: enterpriseResponse.rate_limits.spend } as object),
        },
      },
    });
    expect(enterpriseOnly.limits.windows[0]?.overageAllowed).toBe(true);
    const enterpriseZeroCap = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          seven_day: { utilization: 100, resets_at: null },
          extra_usage: null,
          ...({
            spend: {
              ...enterpriseResponse.rate_limits.spend,
              limit: { amount_minor: 0, currency: "USD", exponent: 2 },
            },
          } as object),
        },
      },
    });
    expect(enterpriseZeroCap.limits.windows[0]?.overageAllowed).toBeUndefined();
    expect(enterpriseZeroCap.limits.zeroSpendCap).toBe(true);
  });
});

describe("claudeRateLimitEventToUpdate", () => {
  it("keeps overage through a usage tick and revokes it when Claude rejects credits", () => {
    const tick = { status: "allowed", rateLimitType: "seven_day", utilization: 1 } as const;
    const previous = applyUsageLimitsUpdate({
      checkedAt,
      previous: undefined,
      update: claudeRateLimitEventToUpdate({ ...tick, overageStatus: "allowed" }, noNames)!,
    });
    const apply = (info: SDKRateLimitInfo, base = previous) => {
      const update = claudeRateLimitEventToUpdate(info, noNames, base);
      const next = update ? applyUsageLimitsUpdate({ checkedAt, previous: base, update }) : base;
      return next?.windows[0]?.overageAllowed === true;
    };

    expect(apply(tick)).toBe(true);
    expect(apply({ ...tick, overageDisabledReason: "fetch_error" })).toBe(true);
    expect(apply({ ...tick, overageStatus: "rejected", isUsingOverage: true })).toBe(false);
    expect(
      apply({
        status: "rejected",
        rateLimitType: "overage",
        overageDisabledReason: "out_of_credits",
      }),
    ).toBe(false);
    // Live server permission overrides a stale zero-cap or full-spend probe.
    const staleBlocked = {
      checkedAt,
      zeroSpendCap: true,
      windows: [
        { id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent: 100 },
        { id: "monthly_spend", kind: "monthly" as const, label: "Monthly spend", usedPercent: 100 },
      ],
    };
    expect(apply({ ...tick, overageStatus: "allowed" }, staleBlocked)).toBe(true);
  });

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
});
