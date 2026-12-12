import { describe, expect, it } from "vite-plus/test";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";

import {
  claudeRateLimitEventToUpdate,
  claudeUsageResponseToLimits,
  windowLimitsModel,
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
            seven_day_sonnet: { utilization: 62, resets_at: "2026-07-24T08:59:00Z" },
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
            label: "Weekly · Fable",
            usedPercent: 73,
            windowDurationMins: 10080,
            model: "Fable",
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
          {
            id: "seven_day_opus",
            kind: "weekly",
            label: "Weekly · Opus",
            usedPercent: 3,
            windowDurationMins: 10080,
            model: "Opus",
          },
          {
            id: "seven_day_sonnet",
            kind: "weekly",
            label: "Weekly · Sonnet",
            usedPercent: 62,
            windowDurationMins: 10080,
            model: "Sonnet",
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
        ],
      },
    });
  });

  it("names the overage-included bucket only from a scoped entry that drew a row", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            ...({
              model_scoped: [
                { display_name: "Ghost", utilization: null, resets_at: null },
                { display_name: "Fable", utilization: 5, resets_at: null },
              ],
            } as object),
          },
        },
      }).names,
    ).toEqual({ overageIncluded: "Fable" });
  });

  it("merges a repeated model-scoped family into its native weekly row", () => {
    const { limits, names } = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          seven_day_opus: { utilization: 15, resets_at: null },
          model_scoped: [{ display_name: "Opus", utilization: 15, resets_at: null }],
        },
      },
    });
    expect(names.overageIncluded).toBe("Opus");
    expect(limits.windows).toEqual([
      expect.objectContaining({ id: "seven_day_opus", usedPercent: 15, model: "Opus" }),
    ]);
  });

  it("skips a window the endpoint reports without a utilization", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: null, resets_at: null },
            seven_day: { utilization: 250, resets_at: null },
          },
        },
      }).limits.windows,
    ).toEqual([
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 100,
        windowDurationMins: 10080,
      },
    ]);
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
    scope: "spending-cap",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: expect.closeTo(9.262, 10),
  };

  it("maps the captured Enterprise budget precisely, preferring spend beside rolling windows", () => {
    expect(claudeUsageResponseToLimits({ checkedAt, response: enterpriseResponse }).limits).toEqual(
      {
        checkedAt,
        windows: [monthlyWindow],
        credits: { balance: "453.69", currency: "USD", unlimited: false },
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

  it("falls back to enabled extra usage amounts or utilization when spend is unusable", () => {
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...enterpriseResponse.rate_limits,
        spend: {
          ...enterpriseResponse.rate_limits.spend,
          enabled: false,
          used: { amount_minor: 30_000, currency: "USD", exponent: 2 },
        },
        extra_usage: { ...enterpriseResponse.rate_limits.extra_usage, utilization: 9 },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([
      monthlyWindow,
    ]);
    const utilizationOnly = {
      ...response,
      rate_limits: {
        ...response.rate_limits,
        spend: { enabled: true, used: null, limit: null, percent: 9 },
        extra_usage: {
          ...enterpriseResponse.rate_limits.extra_usage,
          used_credits: null,
          monthly_limit: null,
        },
      },
    };
    expect(
      claudeUsageResponseToLimits({ checkedAt, response: utilizationOnly }).limits.windows,
    ).toEqual([monthlyWindow]);
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.credits).toEqual({
      balance: "453.69",
      currency: "USD",
      unlimited: false,
    });
  });

  it("publishes extra usage without a monthly limit as unlimited, and none while it is off", () => {
    const rateLimits = enterpriseResponse.rate_limits;
    const withExtra = (extra_usage: object) => ({
      ...enterpriseResponse,
      rate_limits: { ...rateLimits, spend: { ...rateLimits.spend, enabled: false }, extra_usage },
    });
    const credits = (extra_usage: object) =>
      claudeUsageResponseToLimits({ checkedAt, response: withExtra(extra_usage) as never }).limits
        .credits;
    expect(credits({ ...rateLimits.extra_usage, monthly_limit: null })).toEqual({
      currency: "USD",
      unlimited: true,
    });
    expect(credits({ ...rateLimits.extra_usage, is_enabled: false })).toBeUndefined();
    expect(
      credits({ ...rateLimits.extra_usage, currency: "jpy", decimal_places: undefined }),
    ).toEqual({ balance: "45369", currency: "JPY", unlimited: false });
  });

  it("flags a $0 cap instead of reporting a monthly window", () => {
    const response = {
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: null,
        extra_usage: { is_enabled: true, used_credits: 0, monthly_limit: 0, utilization: null },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits).toEqual({
      checkedAt,
      windows: [],
      zeroSpendCap: true,
      credits: { balance: "0.00", currency: "USD", unlimited: false },
    });
  });

  it("omits disabled budgets and refuses invalid money without an enabled fallback", () => {
    const rateLimits = enterpriseResponse.rate_limits;
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...rateLimits,
        spend: { ...rateLimits.spend, enabled: false },
        extra_usage: { ...rateLimits.extra_usage, is_enabled: false },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
    response.rate_limits.spend = {
      ...rateLimits.spend,
      limit: { ...rateLimits.spend.limit, currency: "EUR" },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
    response.rate_limits.spend = {
      ...rateLimits.spend,
      limit: { ...rateLimits.spend.limit, amount_minor: 0 },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
  });
});

describe("claudeRateLimitEventToUpdate", () => {
  it.each([undefined, {}, { five_hour: { utilization: "unknown" } }])(
    "recovers an unavailable OAuth account from a valid top-level window: %j",
    (unifiedWindows) => {
      const previous = claudeUsageResponseToLimits({
        checkedAt,
        allowStreamedLimits: true,
        response: { rate_limits_available: false, rate_limits: null },
      }).limits;
      const update = claudeRateLimitEventToUpdate(
        {
          status: "allowed",
          rateLimitType: "five_hour",
          utilization: 0.2,
          ...(unifiedWindows === undefined ? {} : { unifiedWindows }),
        },
        noNames,
      );
      expect(update).toBeDefined();
      const recovered = applyUsageLimitsUpdate({ previous, checkedAt, update: update! });
      expect(recovered?.unavailable).toBeUndefined();
      expect(recovered?.windows).toEqual([
        expect.objectContaining({ id: "five_hour", usedPercent: 20 }),
      ]);
    },
  );

  it.each([undefined, 1_792_760_400])(
    "retains a unified reset unless the current event supplies one: %s",
    (resetsAt) => {
      const event = {
        status: "allowed" as const,
        rateLimitType: "five_hour" as const,
        utilization: 0.7,
        ...(resetsAt === undefined ? {} : { resetsAt }),
        unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: 1_792_759_800 } },
      };
      expect(claudeRateLimitEventToUpdate(event, noNames)?.windows).toEqual([
        expect.objectContaining({
          id: "five_hour",
          usedPercent: 70,
          resetsAt:
            resetsAt === undefined ? "2026-10-23T12:50:00.000Z" : "2026-10-23T13:00:00.000Z",
        }),
      ]);
    },
  );

  // Anonymized setup-token frames. ProviderInstanceRegistry.test.ts exercises the
  // remaining frame, which lacks top-level utilization, through a managed snapshot.
  const weeklyFrames = [
    {
      status: "allowed_warning",
      resetsAt: 1792760400,
      rateLimitType: "seven_day",
      utilization: 0.57,
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
      isUsingOverage: false,
      unifiedWindows: { seven_day: { utilization: 0.57, resetsAt: 1792760400, status: "allowed" } },
      overageEnabled: false,
    },
    {
      status: "allowed_warning",
      resetsAt: 1792760400,
      rateLimitType: "seven_day",
      utilization: 0.66,
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
      isUsingOverage: false,
      unifiedWindows: { seven_day: { utilization: 0.66, resetsAt: 1792760400, status: "allowed" } },
    },
    {
      status: "allowed_warning",
      resetsAt: 1792760400,
      rateLimitType: "seven_day",
      utilization: 0.75,
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
      isUsingOverage: false,
      surpassedThreshold: 0.75,
      unifiedWindows: {
        seven_day: {
          utilization: 0.75,
          resetsAt: 1792760400,
          status: "allowed_warning",
          surpassedThreshold: 0.75,
        },
      },
    },
    {
      status: "allowed_warning",
      resetsAt: 1792760400,
      rateLimitType: "seven_day",
      utilization: 0.86,
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
      isUsingOverage: false,
      surpassedThreshold: 0.75,
      unifiedWindows: {
        seven_day: {
          utilization: 0.86,
          resetsAt: 1792760400,
          status: "allowed_warning",
          surpassedThreshold: 0.75,
        },
      },
    },
  ] as const;

  it.each(weeklyFrames)("reads recorded weekly window %# with status $status", (info) => {
    const update = claudeRateLimitEventToUpdate(info, noNames);
    expect(update).toMatchObject({
      overage: { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
    });
    expect(update?.windows).toEqual([
      expect.objectContaining({
        id: "seven_day",
        usedPercent: info.unifiedWindows.seven_day.utilization * 100,
        resetsAt: "2026-10-23T13:00:00.000Z",
      }),
    ]);
  });

  it.each([
    { type: "seven_day_opus", expected: { id: "seven_day_opus", kind: "weekly", model: "Opus" } },
    {
      type: "seven_day_sonnet",
      expected: { id: "seven_day_sonnet", kind: "weekly", model: "Sonnet" },
    },
    {
      type: "overage",
      expected: { id: "monthly_spend", kind: "monthly", scope: "spending-cap" },
    },
  ] as const)(
    "merges the current $type reading onto the probe row and keeps its unified reset",
    ({ type, expected }) => {
      const event = {
        status: "allowed",
        rateLimitType: type,
        utilization: 0.7,
        unifiedWindows: { [type]: { utilization: 0.1, resetsAt: 1_792_760_400 } },
      } as const;

      expect(claudeRateLimitEventToUpdate(event, noNames)?.windows).toEqual([
        expect.objectContaining({
          ...expected,
          usedPercent: 70,
          resetsAt: "2026-10-23T13:00:00.000Z",
        }),
      ]);
    },
  );

  it("keeps spend caps out of model holds even when Claude reports a reset", () => {
    const update = claudeRateLimitEventToUpdate(
      {
        status: "allowed",
        rateLimitType: "overage",
        utilization: 1,
        overageResetsAt: 1_792_760_400,
      },
      noNames,
    );
    expect(update?.windows).toEqual([
      expect.objectContaining({ id: "monthly_spend", resetsAt: "2026-10-23T13:00:00.000Z" }),
    ]);
    expect(windowLimitsModel(update!.windows[0]!, "claude-opus-5-5")).toBe(false);
    expect(update?.available).toBeUndefined();
  });

  it("retains both weekly families and the separate spend cap on a unified-only frame", () => {
    const event = {
      status: "allowed",
      unifiedWindows: {
        seven_day_opus: { utilization: 1 },
        seven_day_sonnet: { utilization: 0.25 },
        overage: { utilization: 0.5 },
      },
    } as const;

    expect(claudeRateLimitEventToUpdate(event, noNames)?.windows).toEqual([
      expect.objectContaining({ id: "seven_day_opus", model: "Opus", usedPercent: 100 }),
      expect.objectContaining({ id: "seven_day_sonnet", model: "Sonnet", usedPercent: 25 }),
      expect.objectContaining({ id: "monthly_spend", scope: "spending-cap", usedPercent: 50 }),
    ]);
  });

  it.each([
    {
      info: {
        overageEnabled: false,
        overageDisabledReason: "org_level_disabled",
        isUsingOverage: false,
        overageStatus: "rejected",
      },
      overage: {
        enabled: false,
        disabledReason: "org_level_disabled",
        inUse: false,
        status: "rejected",
      },
    },
    {
      info: { overageInUse: true, overageStatus: "allowed_warning" },
      overage: { inUse: true, status: "allowed_warning" },
    },
    { info: { isUsingOverage: true }, overage: { inUse: true } },
    { info: { isUsingOverage: true, overageInUse: false }, overage: { inUse: true } },
  ] as const)(
    "reports overage without claiming a rate window or a balance for $info",
    ({ info, overage }) => {
      const update = claudeRateLimitEventToUpdate({ status: "allowed", ...info }, noNames);

      expect(update).toStrictEqual({ windows: [], overage });
    },
  );

  it("drops unrecognized overage metadata without publishing free text or an empty update", () => {
    const unrecognized = {
      overageDisabledReason: "provider detail",
      overageStatus: "not_a_status",
      overageEnabled: "false",
    };
    const event = { status: "allowed" as const, ...(unrecognized as object) };

    expect(claudeRateLimitEventToUpdate(event, noNames)).toBeUndefined();
  });

  it("reads the unified windows emitted by setup-token sessions without top-level utilization", () => {
    const event = {
      status: "allowed" as const,
      rateLimitType: "five_hour" as const,
      unifiedWindows: {
        five_hour: { utilization: 0.2, resetsAt: 1_792_759_800 },
        seven_day: { utilization: 0.59, resetsAt: 1_792_760_400 },
      },
    };
    expect(claudeRateLimitEventToUpdate(event, noNames)).toEqual({
      available: true,
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          windowDurationMins: 300,
          usedPercent: 20,
          resetsAt: "2026-10-23T12:50:00.000Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          windowDurationMins: 10080,
          usedPercent: 59,
          resetsAt: "2026-10-23T13:00:00.000Z",
        },
      ],
    });
  });

  it("does not make malformed or unknown unified windows available", () => {
    for (const unifiedWindows of [
      null,
      [],
      {},
      { five_hour: { utilization: NaN } },
      { five_hour: { utilization: -1 } },
      { five_hour: { utilization: "0.2" } },
      { unknown: { utilization: 0.2 } },
    ]) {
      const event = { status: "allowed" as const, unifiedWindows };
      expect(claudeRateLimitEventToUpdate(event, noNames)).toBeUndefined();
    }
  });

  it("takes the current top-level window over its unified snapshot while retaining other windows", () => {
    const event = {
      status: "allowed" as const,
      rateLimitType: "five_hour" as const,
      utilization: 0.7,
      unifiedWindows: { five_hour: { utilization: 0.2 }, seven_day: { utilization: 0.3 } },
    };
    expect(
      claudeRateLimitEventToUpdate(event, noNames)?.windows.map(({ id, usedPercent }) => ({
        id,
        usedPercent,
      })),
    ).toEqual([
      { id: "seven_day", usedPercent: 30 },
      { id: "five_hour", usedPercent: 70 },
    ]);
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
      available: true,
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

  it("lands the streamed overage-included bucket on the row the probe named", () => {
    const event = {
      status: "allowed",
      rateLimitType: "seven_day_overage_included" as never,
      utilization: 0.4,
    } as const;
    expect(claudeRateLimitEventToUpdate(event, noNames)).toBeUndefined();
    expect(claudeRateLimitEventToUpdate(event, { overageIncluded: "Fable" })).toEqual({
      available: true,
      windows: [
        {
          id: "seven_day_fable",
          kind: "weekly",
          label: "Weekly · Fable",
          usedPercent: 40,
          windowDurationMins: 10080,
          model: "Fable",
        },
      ],
    });
  });
});
