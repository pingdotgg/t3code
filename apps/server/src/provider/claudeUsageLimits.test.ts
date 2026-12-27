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
        windowDurationMins: 300,
      },
      monthlyWindow,
    ]);
  });
});

describe("claudeRateLimitEventToUpdate", () => {
  it("updates all named windows when a rejection omits top-level utilization", () => {
    const event = {
      status: "rejected",
      rateLimitType: "seven_day",
      resetsAt: 1_784_000_000,
      unifiedWindows: {
        five_hour: { utilization: 0, status: "allowed" },
        seven_day: { utilization: 1, resetsAt: 1_784_000_000, status: "rejected" },
        seven_day_overage_included: { utilization: 0.9, status: "allowed_warning" },
      },
    } as const;
    const update = claudeRateLimitEventToUpdate(event, { overageIncluded: "Fable" });
    expect(update?.windows).toEqual([
      expect.objectContaining({ id: "five_hour", usedPercent: 0 }),
      expect.objectContaining({
        id: "seven_day",
        usedPercent: 100,
        resetsAt: "2026-07-14T03:33:20.000Z",
      }),
      expect.objectContaining({ id: "seven_day_fable", usedPercent: 90 }),
    ]);
  });

  it("reports a full weekly window without granting it the model's overage", () => {
    const event = {
      status: "rejected",
      rateLimitType: "seven_day_overage_included",
      utilization: 1,
      overageStatus: "allowed",
      unifiedWindows: {
        five_hour: { utilization: 0.4 },
        seven_day: { utilization: 1, status: "rejected" },
        seven_day_overage_included: { utilization: 0.9 },
      },
    } as const;
    const update = claudeRateLimitEventToUpdate(event, { overageIncluded: "Fable" });
    expect(update?.windows).toEqual([
      expect.objectContaining({ id: "five_hour", usedPercent: 40 }),
      expect.objectContaining({ id: "seven_day", usedPercent: 100 }),
      expect.objectContaining({ id: "seven_day_fable", usedPercent: 100, overageAllowed: true }),
    ]);
    expect(update?.windows[1]?.overageAllowed).toBeUndefined();
    expect(update?.usageOnlyWindowIds).toEqual(["seven_day"]);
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
