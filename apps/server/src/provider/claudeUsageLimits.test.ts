import { describe, expect, it } from "vite-plus/test";

import { claudeRateLimitEventToUpdate, claudeUsageResponseToLimits } from "./claudeUsageLimits.ts";

const checkedAt = "2026-07-18T10:00:00.000Z";
const noNames = { overageIncluded: undefined } as const;

describe("claudeUsageResponseToLimits", () => {
  it("maps the session, weekly, and model-scoped weekly windows", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        tokenSource: undefined,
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

  it("waits for a streamed reading from a setup token the probe cannot read, not from an API key", () => {
    const response = { rate_limits_available: false, rate_limits: null };
    expect(
      claudeUsageResponseToLimits({ checkedAt, response, tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" })
        .limits.unavailable?.reason,
    ).toBe("probeFailed");
    expect(
      claudeUsageResponseToLimits({ checkedAt, response, tokenSource: "none" }).limits.unavailable
        ?.reason,
    ).toBe("unsupported");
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
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: enterpriseResponse,
        tokenSource: undefined,
      }).limits,
    ).toEqual({
      checkedAt,
      windows: [monthlyWindow],
    });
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
    expect(
      claudeUsageResponseToLimits({ checkedAt, response, tokenSource: undefined }).limits.windows,
    ).toEqual([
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

  it("reads every window from a setup-token event that has no top-level utilization", () => {
    // Captured from `claude -p --output-format stream-json` under CLAUDE_CODE_OAUTH_TOKEN.
    const event = {
      status: "allowed",
      rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.2, resetsAt: 1_792_759_800 },
        seven_day: { utilization: 0.59, resetsAt: 1_792_760_400 },
      },
    } as const;
    expect(claudeRateLimitEventToUpdate(event, noNames)).toEqual({
      clearsProbeFailure: true,
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 20,
          windowDurationMins: 300,
          resetsAt: "2026-10-23T12:50:00.000Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 59,
          windowDurationMins: 10080,
          resetsAt: "2026-10-23T13:00:00.000Z",
        },
      ],
    });
  });

  it("prefers the event's own window over the per-window snapshot, which can lag it", () => {
    const event = {
      status: "allowed",
      rateLimitType: "five_hour",
      utilization: 0.75,
      resetsAt: 1_792_759_810,
      unifiedWindows: {
        five_hour: { utilization: 0.25, resetsAt: 1_792_759_800 },
        seven_day: { utilization: 0.5, resetsAt: 1_792_760_400 },
      },
    } as const;
    expect(
      claudeRateLimitEventToUpdate(event, noNames)?.windows.map(({ id, usedPercent, resetsAt }) => [
        id,
        usedPercent,
        resetsAt,
      ]),
    ).toEqual([
      ["five_hour", 75, "2026-10-23T12:50:10.000Z"],
      ["seven_day", 50, "2026-10-23T13:00:00.000Z"],
    ]);
  });

  it("skips a malformed snapshot window and keeps the rest", () => {
    const event = {
      status: "allowed",
      unifiedWindows: {
        five_hour: { utilization: 0.3, resetsAt: 1_792_759_800 },
        seven_day: { utilization: Number.NaN },
        seven_day_overage_included: null,
      },
    } as never;
    expect(claudeRateLimitEventToUpdate(event, noNames)).toMatchObject({
      clearsProbeFailure: true,
      windows: [{ id: "five_hour", usedPercent: 30 }],
    });
  });
});
