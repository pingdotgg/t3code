import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageQuotaHistory } from "@t3tools/contracts/usage";

import {
  compareQuotaTokenEfficiency,
  computeModelQuotaTokenEfficiency,
  computeQuotaTokenEfficiency,
  computeSubscriptionWindowCost,
  doesQuotaWindowMatchModel,
  formatQuotaTokensPerPercent,
  QUOTA_MODEL_PURITY_THRESHOLD,
  resolveQuotaWindowBounds,
  resolveSubscriptionMonthlyPriceUsd,
  selectModelTokenEfficiency,
  selectProviderWindowEfficiencies,
  selectWindowTokenEfficiencies,
} from "./usageQuotaEfficiency.ts";
import { formatIdrCompact, formatIdrRate } from "./usageFormat.ts";
import {
  formatQuotaEfficiencyAbsoluteDelta,
  formatQuotaModelTokenEfficiencyDisplay,
  formatQuotaTokenEfficiencyComparisonDisplay,
  formatQuotaTokenEfficiencyDisplay,
  formatQuotaTokenEfficiencyNotComparableReason,
  formatQuotaTokenEfficiencyUnavailableReason,
  QUOTA_TOKEN_EFFICIENCY_COMPARISON_TOOLTIP,
  QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL,
  QUOTA_TOKEN_EFFICIENCY_PARTIAL_COMPARE_LABEL,
  QUOTA_TOKEN_EFFICIENCY_SO_FAR_LABEL,
  QUOTA_TOKEN_EFFICIENCY_TOOLTIP,
  QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL,
} from "./usageLimitsCopy.ts";

describe("usageQuotaEfficiency", () => {
  it("resolves flat subscription prices from overrides first, then unambiguous plans only", () => {
    expect(
      resolveSubscriptionMonthlyPriceUsd({ provider: "antigravity", plan: "Google AI Ultra" }),
    ).toEqual({ monthlyUsd: 250, source: "auto", planLabel: "Google AI Ultra" });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "antigravity", plan: "Pro" })).toEqual({
      monthlyUsd: 20,
      source: "auto",
      planLabel: "Pro",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "ChatGPT Pro" })).toEqual({
      monthlyUsd: 200,
      source: "auto",
      planLabel: "ChatGPT Pro",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "Plus" })).toEqual({
      monthlyUsd: 20,
      source: "auto",
      planLabel: "Plus",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "Team" })).toEqual({
      monthlyUsd: 30,
      source: "auto",
      planLabel: "Team",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "Business" })).toEqual({
      monthlyUsd: 30,
      source: "auto",
      planLabel: "Business",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "Go" })).toEqual({
      monthlyUsd: 8,
      source: "auto",
      planLabel: "Go",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "claude", plan: "Max 20x" })).toEqual({
      monthlyUsd: 200,
      source: "auto",
      planLabel: "Max 20x",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "claude", plan: "Max_20x" })).toEqual({
      monthlyUsd: 200,
      source: "auto",
      planLabel: "Max_20x",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "claude", plan: "Max" })).toEqual({
      monthlyUsd: 100,
      source: "auto",
      planLabel: "Max",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "claude", plan: "Pro" })).toEqual({
      monthlyUsd: 20,
      source: "auto",
      planLabel: "Pro",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "cursor", plan: "Ultra" })).toEqual({
      monthlyUsd: 200,
      source: "auto",
      planLabel: "Ultra",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "cursor", plan: "Pro+" })).toEqual({
      monthlyUsd: 60,
      source: "auto",
      planLabel: "Pro+",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "cursor", plan: "Pro Plus" })).toEqual({
      monthlyUsd: 60,
      source: "auto",
      planLabel: "Pro Plus",
    });
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "cursor", plan: "Pro" })).toEqual({
      monthlyUsd: 20,
      source: "auto",
      planLabel: "Pro",
    });
    // Never fabricate a price for free, enterprise, API, unknown, or missing plans.
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "Free" })).toBeNull();
    expect(
      resolveSubscriptionMonthlyPriceUsd({ provider: "claude", plan: "Enterprise" }),
    ).toBeNull();
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "API" })).toBeNull();
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex" })).toBeNull();
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "  " })).toBeNull();
    expect(resolveSubscriptionMonthlyPriceUsd({ provider: "opencode", plan: "Pro" })).toBeNull();
    expect(
      resolveSubscriptionMonthlyPriceUsd({ provider: "codex", plan: "Pro", overrides: {} }),
    ).toEqual({ monthlyUsd: 200, source: "auto", planLabel: "Pro" });
    // An override wins over plan auto-detection and applies to unknown plans too.
    expect(
      resolveSubscriptionMonthlyPriceUsd({
        provider: "codex",
        plan: "Pro",
        overrides: { codex: 15 },
      }),
    ).toEqual({ monthlyUsd: 15, source: "override", planLabel: "Pro" });
    expect(
      resolveSubscriptionMonthlyPriceUsd({
        provider: "opencode",
        plan: "Free",
        overrides: { opencode: 12.5 },
      }),
    ).toEqual({ monthlyUsd: 12.5, source: "override", planLabel: "Free" });
    // Out-of-range or non-finite overrides never apply.
    expect(
      resolveSubscriptionMonthlyPriceUsd({
        provider: "codex",
        plan: "Pro",
        overrides: { codex: 0 },
      }),
    ).toEqual({ monthlyUsd: 200, source: "auto", planLabel: "Pro" });
    expect(
      resolveSubscriptionMonthlyPriceUsd({
        provider: "codex",
        plan: "Pro",
        overrides: { codex: Number.POSITIVE_INFINITY },
      }),
    ).toEqual({ monthlyUsd: 200, source: "auto", planLabel: "Pro" });
  });

  it("prorates weekly as monthly / 4, monthly as monthly, and refuses burst windows", () => {
    expect(
      computeSubscriptionWindowCost({
        monthlyUsd: 250,
        windowKind: "monthly",
        windowDurationMins: 43_200,
        percentUsed: 50,
        scale: "per_1_percent",
        usdToIdrRate: 16_500,
      }),
    ).toEqual({
      monthlyUsd: 250,
      periodKind: "monthly",
      divisorLabel: "monthly",
      windowBudgetUsd: 250,
      costUsdAtScale: 2.5,
      costIdrAtScale: 41_250,
      spentUsd: 125,
      spentIdr: 2_062_500,
    });
    const weekly = computeSubscriptionWindowCost({
      monthlyUsd: 250,
      windowKind: "weekly",
      windowDurationMins: 10_080,
      percentUsed: 15,
      scale: "per_100_percent",
      usdToIdrRate: 16_500,
    });
    expect(weekly).toEqual({
      monthlyUsd: 250,
      periodKind: "weekly",
      divisorLabel: "weekly",
      windowBudgetUsd: 62.5,
      costUsdAtScale: 62.5,
      costIdrAtScale: 1_031_250,
      spentUsd: 9.375,
      spentIdr: 154_687.5,
    });
    // Duration alone decides when the window kind is generic.
    expect(
      computeSubscriptionWindowCost({
        monthlyUsd: 200,
        windowKind: "other",
        windowDurationMins: 10_080,
        percentUsed: 100,
        scale: "per_1_percent",
        usdToIdrRate: 18_900,
      })?.periodKind,
    ).toBe("weekly");
    expect(
      computeSubscriptionWindowCost({
        monthlyUsd: 200,
        windowKind: "other",
        windowDurationMins: 43_200,
        percentUsed: 1,
        scale: "per_1_percent",
        usdToIdrRate: 18_900,
      })?.periodKind,
    ).toBe("monthly");
    // A 5h session is a burst cap inside the subscription, not an extra charge.
    expect(
      computeSubscriptionWindowCost({
        monthlyUsd: 200,
        windowKind: "session",
        windowDurationMins: 300,
        percentUsed: 40,
        scale: "per_1_percent",
        usdToIdrRate: 18_900,
      }),
    ).toBeNull();
  });

  it("shows the prorated subscription cost beside the estimate and keeps API value apart", () => {
    const efficiency = {
      kind: "estimate" as const,
      tokensPerPercent: 1_800_000,
      tokens: 18_000_000,
      percentUsed: 30,
      windowStart: "2026-12-10T05:00:00.000Z",
      windowEnd: "2026-12-10T09:00:00.000Z",
      costUsd: 100,
      costUsdPerPercent: 1,
    };
    const weekly = formatQuotaTokenEfficiencyDisplay(efficiency, "en-US", undefined, {
      provider: "codex",
      plan: "Pro",
      windowKind: "weekly",
      windowDurationMins: 10_080,
      scale: "per_1_percent",
      usdToIdrRate: 20_000,
    });
    expect(weekly).toMatchObject({
      costText: "~$0.50 (Rp 10K)",
      spentText: "$15.00 (Rp 300K)",
      subscriptionCostText: "~$0.50 (Rp 10K)",
      subscriptionSpentText: "$15.00 (Rp 300K)",
      subscriptionBasisText: "$200.00/mo ÷ 4 · auto (Pro)",
      subscriptionIs5hBurst: false,
      apiCostText: "~$1.00 (Rp 20K)",
      apiSpentText: "$100.00 (Rp 2M)",
    });
    expect(
      formatQuotaTokenEfficiencyDisplay(efficiency, "en-US", undefined, {
        provider: "codex",
        plan: "Pro",
        windowKind: "weekly",
        windowDurationMins: 10_080,
        scale: "per_100_percent",
        usdToIdrRate: 20_000,
      }),
    ).toMatchObject({
      subscriptionCostText: "~$50.00 (Rp 1M)",
      subscriptionSpentText: "$15.00 (Rp 300K)",
    });
    expect(
      formatQuotaTokenEfficiencyDisplay(efficiency, "en-US", undefined, {
        provider: "antigravity",
        plan: "Ultra",
        windowKind: "monthly",
        windowDurationMins: 43_200,
        scale: "per_1_percent",
        usdToIdrRate: 20_000,
      }),
    ).toMatchObject({
      subscriptionCostText: "~$2.50 (Rp 50K)",
      subscriptionBasisText: "$250.00/mo · auto (Ultra)",
      subscriptionIs5hBurst: false,
    });
    expect(
      formatQuotaTokenEfficiencyDisplay(efficiency, "en-US", undefined, {
        provider: "codex",
        plan: "Pro",
        windowKind: "weekly",
        windowDurationMins: 10_080,
        scale: "per_1_percent",
        usdToIdrRate: 20_000,
        subscriptionPricesUsd: { codex: 100 },
      }),
    ).toMatchObject({
      subscriptionCostText: "~$0.25 (Rp 5K)",
      subscriptionSpentText: "$7.50 (Rp 150K)",
      subscriptionBasisText: "$100.00/mo ÷ 4 · custom",
    });
    const burst = formatQuotaTokenEfficiencyDisplay(efficiency, "en-US", undefined, {
      provider: "codex",
      plan: "Pro",
      windowKind: "session",
      windowDurationMins: 300,
      usdToIdrRate: 20_000,
    });
    expect(burst).toMatchObject({
      costText: null,
      spentText: null,
      subscriptionCostText: null,
      subscriptionSpentText: null,
      subscriptionBasisText: null,
      subscriptionIs5hBurst: true,
      apiCostText: "~$1.00 (Rp 20K)",
    });
    if (burst.kind !== "estimate") throw new Error("expected estimate");
    expect(burst.subscriptionBasisText ?? "").not.toContain("\u2014");
    const unknownPlan = formatQuotaTokenEfficiencyDisplay(efficiency, "en-US", undefined, {
      provider: "codex",
      plan: "Free",
      windowKind: "weekly",
      windowDurationMins: 10_080,
    });
    expect(unknownPlan).toMatchObject({
      subscriptionCostText: null,
      subscriptionSpentText: null,
      subscriptionBasisText: null,
      subscriptionIs5hBurst: false,
    });
  });

  it("resolves half-open current and completed cycle window bounds strictly from resetAt and duration", () => {
    const current = resolveQuotaWindowBounds({
      mode: "current",
      resetsAt: "2026-12-10T10:00:00Z",
      windowDurationMins: 300,
      nowMs: Date.parse("2026-12-10T08:30:00Z"),
    });
    expect(current).toEqual({
      ok: true,
      windowStartMs: Date.parse("2026-12-10T05:00:00Z"),
      windowEndMs: Date.parse("2026-12-10T08:30:00Z"),
      windowStart: "2026-12-10T05:00:00.000Z",
      windowEnd: "2026-12-10T08:30:00.000Z",
    });

    const cappedAtReset = resolveQuotaWindowBounds({
      mode: "current",
      resetsAt: "2026-12-10T10:00:00Z",
      windowDurationMins: 300,
      nowMs: Date.parse("2026-12-10T11:00:00Z"),
    });
    expect(cappedAtReset.ok && cappedAtReset.windowEndMs).toBe(Date.parse("2026-12-10T10:00:00Z"));

    expect(
      resolveQuotaWindowBounds({
        mode: "current",
        resetsAt: null,
        windowDurationMins: 300,
        nowMs: Date.parse("2026-12-10T08:30:00Z"),
      }),
    ).toEqual({ ok: false, reason: "window_unknown" });

    expect(
      resolveQuotaWindowBounds({
        mode: "current",
        resetsAt: "2026-12-10T10:00:00Z",
        windowDurationMins: null,
        nowMs: Date.parse("2026-12-10T08:30:00Z"),
      }),
    ).toEqual({ ok: false, reason: "window_unknown" });

    expect(
      resolveQuotaWindowBounds({
        mode: "cycle",
        resetsAt: "2026-12-10T10:00:00Z",
        windowDurationMins: 300,
        closedAt: "2026-12-10T10:01:00Z",
        completeness: "partial",
      }),
    ).toEqual({ ok: false, reason: "incomplete_history" });

    expect(
      resolveQuotaWindowBounds({
        mode: "cycle",
        resetsAt: "2026-12-10T10:00:00Z",
        windowDurationMins: 300,
        closedAt: null,
        completeness: "complete",
      }),
    ).toEqual({ ok: false, reason: "incomplete_history" });
  });

  it("matches model and pool scope per driver cleanly", () => {
    expect(
      doesQuotaWindowMatchModel(
        { driver: "claudeAgent", provider: "claude", windowId: "seven_day_sonnet" },
        "claude",
        "claude-sonnet-4-5",
      ),
    ).toBe(true);
    expect(
      doesQuotaWindowMatchModel(
        { driver: "claudeAgent", provider: "claude", windowId: "seven_day_sonnet" },
        "claude",
        "claude-opus-4-6",
      ),
    ).toBe(false);

    expect(
      doesQuotaWindowMatchModel(
        { driver: "cursor", provider: "cursor", windowId: "autoPercentUsed" },
        "cursor",
        "composer-1",
      ),
    ).toBe(true);
    expect(
      doesQuotaWindowMatchModel(
        { driver: "cursor", provider: "cursor", windowId: "apiPercentUsed" },
        "cursor",
        "composer-1",
      ),
    ).toBe(false);

    expect(
      doesQuotaWindowMatchModel(
        { driver: "antigravity", provider: "antigravity", windowId: "gemini-flash" },
        "antigravity",
        "google/gemini-2.5-pro",
      ),
    ).toBe(true);
    expect(
      doesQuotaWindowMatchModel(
        { driver: "antigravity", provider: "antigravity", windowId: "3p-claude" },
        "antigravity",
        "google/gemini-2.5-pro",
      ),
    ).toBe(false);

    expect(
      doesQuotaWindowMatchModel(
        { driver: "opencode", provider: "opencode", windowId: "go_5h" },
        "opencode",
        "opencode-go/glm-5",
      ),
    ).toBe(true);
    expect(
      doesQuotaWindowMatchModel(
        { driver: "opencode", provider: "opencode", windowId: "go_5h" },
        "opencode",
        "anthropic/claude-sonnet-4",
      ),
    ).toBe(false);
  });

  it("computes estimates, enforces half-open [start, end), and categorizes unavailable states", () => {
    const startMs = Date.parse("2026-12-10T05:00:00Z");
    const endMs = Date.parse("2026-12-10T10:00:00Z");
    const res = computeQuotaTokenEfficiency({
      scope: { driver: "codex", provider: "codex", windowId: "primary" },
      bounds: {
        mode: "current",
        resetsAt: "2026-12-10T10:00:00Z",
        windowDurationMins: 300,
        nowMs: Date.parse("2026-12-10T09:00:00Z"),
      },
      usedPercent: 10,
      records: [
        { provider: "codex", timestampMs: startMs - 1, model: "gpt-5.3-codex", tokens: 999_999 },
        { provider: "codex", timestampMs: startMs, model: "gpt-5.3-codex", tokens: 12_000_000 },
        {
          provider: "codex",
          timestampMs: Date.parse("2026-12-10T07:00:00Z"),
          model: "custom-unpriced",
          tokens: 6_000_000,
        },
        {
          provider: "codex",
          timestampMs: endMs,
          model: "gpt-5.3-codex",
          tokens: 500_000,
          tokensUnknown: true,
        },
        {
          provider: "claude",
          timestampMs: startMs + 1_000,
          model: "claude-sonnet-4",
          tokens: 5_000_000,
        },
      ],
    });
    expect(res).toEqual({
      kind: "estimate",
      tokensPerPercent: 1_800_000,
      tokens: 18_000_000,
      percentUsed: 10,
      windowStart: "2026-12-10T05:00:00.000Z",
      windowEnd: "2026-12-10T09:00:00.000Z",
    });

    expect(
      computeQuotaTokenEfficiency({
        scope: { driver: "codex", provider: "codex", windowId: "primary" },
        bounds: {
          mode: "current",
          resetsAt: "2026-12-10T10:00:00Z",
          windowDurationMins: 300,
          nowMs: Date.parse("2026-12-10T09:00:00Z"),
        },
        usedPercent: 0.99,
        records: [
          { provider: "codex", timestampMs: startMs, model: "gpt-5.3-codex", tokens: 10_000 },
        ],
      }),
    ).toEqual({ kind: "unavailable", reason: "below_min_percent" });

    expect(
      computeQuotaTokenEfficiency({
        scope: { driver: "codex", provider: "codex", windowId: "primary" },
        bounds: {
          mode: "current",
          resetsAt: "2026-12-10T10:00:00Z",
          windowDurationMins: 300,
          nowMs: Date.parse("2026-12-10T09:00:00Z"),
        },
        usedPercent: 5,
        records: [],
      }),
    ).toEqual({ kind: "unavailable", reason: "usage_outside_t3" });

    expect(
      computeQuotaTokenEfficiency({
        scope: { driver: "codex", provider: "codex", windowId: "primary" },
        bounds: {
          mode: "current",
          resetsAt: "2026-12-10T10:00:00Z",
          windowDurationMins: 300,
          nowMs: Date.parse("2026-12-10T09:00:00Z"),
        },
        usedPercent: 5,
        records: [
          {
            provider: "codex",
            timestampMs: startMs + 1000,
            model: "gpt-5.3-codex",
            tokens: 0,
            tokensUnknown: true,
          },
        ],
      }),
    ).toEqual({ kind: "unavailable", reason: "tokens_missing" });
  });

  it("formats M and K units accurately without em-dashes or zero values", () => {
    expect(formatQuotaTokensPerPercent(1_800_000)?.text).toBe("~1.8M tokens / 1%");
    expect(formatQuotaTokensPerPercent(100_000)?.text).toBe("~0.1M tokens / 1%");
    expect(formatQuotaTokensPerPercent(99_900)?.text).toBe("~99.9K tokens / 1%");
    expect(formatQuotaTokensPerPercent(99_999)?.text).toBe("~0.1M tokens / 1%");
    expect(formatQuotaTokensPerPercent(45_200)?.text).toBe("~45.2K tokens / 1%");
    expect(formatQuotaTokensPerPercent(12)?.text).toBe("~<0.1K tokens / 1%");
    expect(formatQuotaTokensPerPercent(0)).toBeNull();
    expect(formatQuotaTokensPerPercent(Number.NaN)).toBeNull();
    expect(formatQuotaTokensPerPercent(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatQuotaTokensPerPercent(-5)).toBeNull();

    expect(QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL).toBe("Estimated");
    expect(QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL).toBe("Unavailable");
    expect(QUOTA_TOKEN_EFFICIENCY_TOOLTIP).toBe(
      "Tokens recorded by T3 in this window divided by the quota percentage used. Excludes usage outside T3; not a measured quota capacity.",
    );
    expect(QUOTA_TOKEN_EFFICIENCY_TOOLTIP).not.toContain("—");
    expect(formatQuotaTokenEfficiencyUnavailableReason("usage_outside_t3")).toBe(
      "Usage outside T3 likely",
    );
    const display = formatQuotaTokenEfficiencyDisplay({
      kind: "estimate",
      tokensPerPercent: 1_800_000,
      tokens: 18_000_000,
      percentUsed: 10,
      windowStart: "2026-12-10T05:00:00.000Z",
      windowEnd: "2026-12-10T09:00:00.000Z",
    });
    expect(display).toEqual({
      kind: "estimate",
      label: "Estimated",
      valueText: "~1.8M tokens / 1%",
      text: "Estimated: ~1.8M tokens / 1%",
      costText: null,
      spentText: null,
      subscriptionCostText: null,
      subscriptionSpentText: null,
      subscriptionBasisText: null,
      subscriptionIs5hBurst: false,
      apiCostText: null,
      apiSpentText: null,
      costPartial: false,
      rateText: "$1 = Rp 18,900",
      scale: "per_1_percent",
      tooltip: QUOTA_TOKEN_EFFICIENCY_TOOLTIP,
    });
  });

  it("derives API-equivalent cost from priced records and never reports $0 for unpriced usage", () => {
    const startMs = Date.parse("2026-12-10T05:00:00Z");
    const bounds = {
      mode: "current" as const,
      resetsAt: "2026-12-10T10:00:00Z",
      windowDurationMins: 300,
      nowMs: Date.parse("2026-12-10T09:00:00Z"),
    };
    const scope = { driver: "codex", provider: "codex" as const, windowId: "primary" };
    const record = (tokens: number, cost: number | undefined, costUnknown?: boolean) => ({
      provider: "codex" as const,
      timestampMs: startMs,
      model: "gpt-5.3-codex",
      tokens,
      ...(cost === undefined ? {} : { costUsd: cost }),
      ...(costUnknown === true ? { costUnknown: true } : {}),
    });

    const fullyPriced = computeQuotaTokenEfficiency({
      scope,
      bounds,
      usedPercent: 10,
      records: [record(1_000_000, 1.42), record(1_000_000, 0.58)],
    });
    expect(fullyPriced).toEqual({
      kind: "estimate",
      tokensPerPercent: 200_000,
      tokens: 2_000_000,
      percentUsed: 10,
      windowStart: "2026-12-10T05:00:00.000Z",
      windowEnd: "2026-12-10T09:00:00.000Z",
      costUsd: 2,
      costUsdPerPercent: 0.2,
    });

    const partiallyPriced = computeQuotaTokenEfficiency({
      scope,
      bounds,
      usedPercent: 10,
      records: [record(1_000_000, 1), record(1_000_000, undefined, true)],
    });
    expect(partiallyPriced).toMatchObject({
      kind: "estimate",
      costUsd: 1,
      costUsdPerPercent: 0.1,
      costPartial: true,
    });

    const allUnpriced = computeQuotaTokenEfficiency({
      scope,
      bounds,
      usedPercent: 10,
      records: [record(1_000_000, undefined, true), record(1_000_000, undefined)],
    });
    expect(allUnpriced.kind).toBe("estimate");
    expect(allUnpriced).not.toHaveProperty("costUsd");
    expect(allUnpriced).not.toHaveProperty("costUsdPerPercent");
    expect(allUnpriced).not.toHaveProperty("costPartial");
  });

  it("restates token efficiency per 100 percent with a compact B unit", () => {
    expect(formatQuotaTokensPerPercent(23_000_000, "en-US", "per_100_percent")?.text).toBe(
      "~2.3B tokens / 100%",
    );
    expect(formatQuotaTokensPerPercent(2_300_000_000, "en-US", "per_100_percent")?.text).toBe(
      "~230B tokens / 100%",
    );
    expect(formatQuotaTokensPerPercent(18_000, "en-US", "per_100_percent")?.text).toBe(
      "~1.8M tokens / 100%",
    );
    expect(formatQuotaTokensPerPercent(12, "en-US", "per_100_percent")?.text).toBe(
      "~1.2K tokens / 100%",
    );
    expect(formatQuotaTokensPerPercent(1_800_000, "en-US", "per_1_percent")?.text).toBe(
      "~1.8M tokens / 1%",
    );
    expect(formatIdrCompact(0, "en-US")).toBe("Rp 0");
    expect(formatIdrCompact(500, "en-US")).toBe("Rp 500");
    expect(formatIdrCompact(26_800, "en-US")).toBe("Rp 26.8K");
    expect(formatIdrCompact(2_680_000, "en-US")).toBe("Rp 2.68M");
    expect(formatIdrCompact(1_250_000_000, "en-US")).toBe("Rp 1.25B");
    expect(formatIdrCompact(999_999, "en-US")).toBe("Rp 1M");
    expect(formatIdrRate(18_900, "en-US")).toBe("Rp 18,900");
    expect(formatIdrRate(16_500, "en-US")).toBe("Rp 16,500");

    const efficiency = {
      kind: "estimate" as const,
      tokensPerPercent: 1_800_000,
      tokens: 18_000_000,
      percentUsed: 10,
      windowStart: "2026-12-10T05:00:00.000Z",
      windowEnd: "2026-12-10T09:00:00.000Z",
      costUsd: 85.2,
      costUsdPerPercent: 1.42,
    };
    expect(formatQuotaTokenEfficiencyDisplay(efficiency, "en-US")).toMatchObject({
      valueText: "~1.8M tokens / 1%",
      costText: null,
      spentText: null,
      subscriptionCostText: null,
      subscriptionSpentText: null,
      subscriptionBasisText: null,
      subscriptionIs5hBurst: false,
      apiCostText: "~$1.42 (Rp 26.8K)",
      apiSpentText: "$85.20 (Rp 1.61M)",
      costPartial: false,
      rateText: "$1 = Rp 18,900",
      scale: "per_1_percent",
    });
    expect(
      formatQuotaTokenEfficiencyDisplay(efficiency, "en-US", undefined, {
        scale: "per_100_percent",
      }),
    ).toMatchObject({
      valueText: "~180M tokens / 100%",
      apiCostText: "~$142.00 (Rp 2.68M)",
      apiSpentText: "$85.20 (Rp 1.61M)",
      scale: "per_100_percent",
    });
    expect(
      formatQuotaTokenEfficiencyDisplay(efficiency, "en-US", undefined, {
        scale: "per_100_percent",
        usdToIdrRate: 16500,
      }),
    ).toMatchObject({
      apiCostText: "~$142.00 (Rp 2.34M)",
      rateText: "$1 = Rp 16,500",
    });

    const comparison = {
      kind: "comparison" as const,
      currentTokensPerPercent: 2_000_000,
      previousTokensPerPercent: 1_000_000,
      absoluteChange: 1_000_000,
      percentChange: 100,
      direction: "up" as const,
      partial: false,
    };
    const perHundred = formatQuotaTokenEfficiencyComparisonDisplay(comparison, "en-US", undefined, {
      scale: "per_100_percent",
    });
    expect(perHundred).toMatchObject({
      kind: "comparison",
      deltaText: "+100M tokens / 100%",
      currentText: "~200M tokens / 100%",
      previousText: "~100M tokens / 100%",
      // Relative change stays scale-invariant.
      percentText: "+100%",
    });
    expect(formatQuotaTokenEfficiencyComparisonDisplay(comparison, "en-US")).toMatchObject({
      deltaText: "+1M tokens / 1%",
      currentText: "~2M tokens / 1%",
      previousText: "~1M tokens / 1%",
      percentText: "+100%",
    });
  });

  it("selects distinct efficiencies per account target", () => {
    const envId = EnvironmentId.make("local");
    const history: UsageQuotaHistory = {
      trackingSince: "2026-12-10T00:00:00.000Z",
      capacityStatus: "unavailable",
      generatedAt: "2026-12-10T09:00:00.000Z",
      scopes: [],
      cycles: [],
      snapshots: [],
      windowEfficiencies: [
        {
          sourceKind: "provider",
          scopeTargetKey: "provider:codex-a",
          accountScopeKey: "epoch-a",
          driver: "codex" as never,
          windowId: "primary",
          windowKind: "session",
          windowLabel: "5h Session",
          resetsAt: "2026-12-10T10:00:00.000Z",
          windowDurationMins: 300,
          usedPercent: 10,
          tokenEfficiency: {
            kind: "estimate",
            tokensPerPercent: 1_200_000,
            tokens: 12_000_000,
            percentUsed: 10,
            windowStart: "2026-12-10T05:00:00.000Z",
            windowEnd: "2026-12-10T09:00:00.000Z",
          },
        },
        {
          sourceKind: "provider",
          scopeTargetKey: "provider:codex-b",
          accountScopeKey: "epoch-b",
          driver: "codex" as never,
          windowId: "primary",
          windowKind: "session",
          windowLabel: "5h Session",
          resetsAt: "2026-12-10T10:00:00.000Z",
          windowDurationMins: 300,
          usedPercent: 20,
          tokenEfficiency: {
            kind: "unavailable",
            reason: "usage_outside_t3",
          },
        },
      ],
    };
    const resolved = selectWindowTokenEfficiencies(
      [
        {
          environmentId: envId,
          scopeTargetKey: "provider:codex-a",
          accountLabel: "Work",
          windowId: "primary",
        },
        {
          environmentId: envId,
          scopeTargetKey: "provider:codex-b",
          accountLabel: "Personal",
          windowId: "primary",
        },
      ],
      new Map([[envId, { history }]]),
    );
    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.entry.tokenEfficiency.kind).toBe("estimate");
    expect(resolved[1]?.entry.tokenEfficiency).toEqual({
      kind: "unavailable",
      reason: "usage_outside_t3",
    });
  });

  it("compares current vs previous cycle estimates with strict isolation and antisymmetry", () => {
    const estimateA = {
      kind: "estimate" as const,
      tokensPerPercent: 1_800_000,
      tokens: 18_000_000,
      percentUsed: 10,
      windowStart: "2026-12-10T05:00:00.000Z",
      windowEnd: "2026-12-10T09:00:00.000Z",
    };
    const estimateB = {
      kind: "estimate" as const,
      tokensPerPercent: 1_400_000,
      tokens: 28_000_000,
      percentUsed: 20,
      windowStart: "2026-12-10T00:00:00.000Z",
      windowEnd: "2026-12-10T05:00:00.000Z",
    };

    const forward = compareQuotaTokenEfficiency(estimateA, estimateB, {
      partial: true,
      currentContext: {
        scopeTargetKey: "provider:ag-1",
        accountScopeKey: "epoch-1",
        driver: "antigravity",
        windowId: "gemini-5h",
      },
      previousContext: {
        scopeTargetKey: "provider:ag-1",
        accountScopeKey: "epoch-1",
        driver: "antigravity",
        windowId: "gemini-5h",
      },
      previousClosed: true,
      previousCompleteness: "complete",
    });
    const reverse = compareQuotaTokenEfficiency(estimateB, estimateA, {
      partial: true,
      currentContext: {
        scopeTargetKey: "provider:ag-1",
        accountScopeKey: "epoch-1",
        driver: "antigravity",
        windowId: "gemini-5h",
      },
      previousContext: {
        scopeTargetKey: "provider:ag-1",
        accountScopeKey: "epoch-1",
        driver: "antigravity",
        windowId: "gemini-5h",
      },
      previousClosed: true,
      previousCompleteness: "complete",
    });
    expect(forward).toEqual({
      kind: "comparison",
      currentTokensPerPercent: 1_800_000,
      previousTokensPerPercent: 1_400_000,
      absoluteChange: 400_000,
      percentChange: ((1_800_000 - 1_400_000) / 1_400_000) * 100,
      direction: "up",
      partial: true,
    });
    if (forward.kind === "comparison" && reverse.kind === "comparison") {
      expect(forward.absoluteChange).toBe(-reverse.absoluteChange);
      expect(reverse.direction).toBe("down");
    }

    const display = formatQuotaTokenEfficiencyComparisonDisplay(forward);
    expect(display).toEqual({
      kind: "comparison",
      direction: "up",
      deltaText: "+0.4M tokens / 1%",
      percentText: "+28.6%",
      currentText: "~1.8M tokens / 1%",
      previousText: "~1.4M tokens / 1%",
      partial: true,
      scopeLabel: QUOTA_TOKEN_EFFICIENCY_PARTIAL_COMPARE_LABEL,
      tooltip: QUOTA_TOKEN_EFFICIENCY_COMPARISON_TOOLTIP,
    });
    expect(QUOTA_TOKEN_EFFICIENCY_COMPARISON_TOOLTIP).not.toContain("—");
    expect(QUOTA_TOKEN_EFFICIENCY_SO_FAR_LABEL.length).toBeGreaterThan(0);
    expect(formatQuotaEfficiencyAbsoluteDelta(-1_200_000)).toBe("-1.2M tokens / 1%");
    expect(formatQuotaEfficiencyAbsoluteDelta(-50_000)).toBe("-50K tokens / 1%");

    expect(
      compareQuotaTokenEfficiency(estimateA, estimateB, {
        currentContext: {
          scopeTargetKey: "provider:ag-1",
          accountScopeKey: "epoch-2",
          windowId: "gemini-5h",
        },
        previousContext: {
          scopeTargetKey: "provider:ag-1",
          accountScopeKey: "epoch-1",
          windowId: "gemini-5h",
        },
        previousClosed: true,
        previousCompleteness: "complete",
      }),
    ).toEqual({ kind: "not_comparable", reason: "account_mismatch" });

    expect(
      compareQuotaTokenEfficiency(estimateA, estimateB, {
        currentContext: { scopeTargetKey: "provider:ag-1", windowId: "gemini-5h" },
        previousContext: { scopeTargetKey: "provider:ag-1", windowId: "gemini-weekly" },
      }),
    ).toEqual({ kind: "not_comparable", reason: "scope_mismatch" });

    expect(compareQuotaTokenEfficiency(estimateA, null)).toEqual({
      kind: "not_comparable",
      reason: "no_previous_cycle",
    });
    expect(
      compareQuotaTokenEfficiency(estimateA, estimateB, {
        previousClosed: true,
        previousCompleteness: "partial",
      }),
    ).toEqual({
      kind: "not_comparable",
      reason: "incomplete_previous_cycle",
    });
    expect(
      compareQuotaTokenEfficiency(estimateA, { kind: "unavailable", reason: "below_min_percent" }),
    ).toEqual({
      kind: "not_comparable",
      reason: "below_min_percent",
    });
    const uncompDisplay = formatQuotaTokenEfficiencyComparisonDisplay({
      kind: "not_comparable",
      reason: "below_min_percent",
    });
    expect(uncompDisplay.kind).toBe("not_comparable");
    if (uncompDisplay.kind === "not_comparable") {
      expect(uncompDisplay.reasonText).toBe(
        formatQuotaTokenEfficiencyNotComparableReason("below_min_percent"),
      );
      expect(uncompDisplay.tooltip).not.toContain("—");
    }
  });

  it("attributes per-model efficiency only on pure >=90% snapshot intervals without splitting", () => {
    expect(QUOTA_MODEL_PURITY_THRESHOLD).toBe(0.9);
    const t0 = Date.parse("2026-12-10T06:00:00Z");
    const t1 = Date.parse("2026-12-10T06:10:00Z");
    const t2 = Date.parse("2026-12-10T06:20:00Z");
    const t3 = Date.parse("2026-12-10T06:30:00Z");
    const resetAtMs = Date.parse("2026-12-10T11:00:00Z");

    const snapshots = [
      {
        cycleId: 1,
        accountScopeKey: "epoch-1",
        observedAtMs: t0,
        usedPercent: 0,
        resetsAtMs: resetAtMs,
      },
      // Interval 1 [t0, t1): +2pp, 900k gemini-2.5-pro + 100k gemini-2.5-flash => exact 90% pure!
      {
        cycleId: 1,
        accountScopeKey: "epoch-1",
        observedAtMs: t1,
        usedPercent: 2,
        resetsAtMs: resetAtMs,
      },
      // Interval 2 [t1, t2): +4pp, 50/50 split => mixed, MUST be excluded (no 50% splitting!).
      {
        cycleId: 1,
        accountScopeKey: "epoch-1",
        observedAtMs: t2,
        usedPercent: 6,
        resetsAtMs: resetAtMs,
      },
      // Cross-cycle jump -> cycleId 2, MUST be skipped even if delta positive.
      {
        cycleId: 2,
        accountScopeKey: "epoch-1",
        observedAtMs: t3,
        usedPercent: 10,
        resetsAtMs: resetAtMs + 5 * 3_600_000,
      },
    ];
    const records = [
      {
        provider: "antigravity" as const,
        timestampMs: t0 + 1_000,
        model: "gemini-2.5-pro",
        tokens: 900_000,
        costUsd: 1.8,
      },
      {
        provider: "antigravity" as const,
        timestampMs: t0 + 2_000,
        model: "gemini-2.5-flash",
        tokens: 100_000,
      },
      {
        provider: "antigravity" as const,
        timestampMs: t1 + 1_000,
        model: "gemini-2.5-pro",
        tokens: 500_000,
      },
      {
        provider: "antigravity" as const,
        timestampMs: t1 + 2_000,
        model: "gemini-2.5-flash",
        tokens: 500_000,
      },
    ];
    const scope = {
      driver: "antigravity",
      provider: "antigravity" as const,
      windowId: "gemini-5h",
    };

    // Pro has interval 1 (exact 90%, +2pp, 900k tokens) => 450k tokens / 1%; interval 2 excluded.
    const proEff = computeModelQuotaTokenEfficiency({
      scope,
      model: "gemini-2.5-pro",
      snapshots,
      records,
    });
    expect(proEff).toEqual({
      kind: "estimate",
      tokensPerPercent: 450_000,
      tokens: 900_000,
      percentUsed: 2,
      pureIntervals: 1,
      totalIntervals: 2,
      costUsd: 1.8,
      costUsdPerPercent: 0.9,
    });
    expect(formatQuotaModelTokenEfficiencyDisplay(proEff)).toEqual({
      kind: "estimate",
      label: "Estimated",
      valueText: "~0.5M tokens / 1%",
      text: "Estimated: ~0.5M tokens / 1%",
      costText: null,
      spentText: null,
      subscriptionCostText: null,
      subscriptionSpentText: null,
      subscriptionBasisText: null,
      subscriptionIs5hBurst: false,
      apiCostText: "~$0.90 (Rp 17K)",
      apiSpentText: "$1.80 (Rp 34K)",
      costPartial: false,
      rateText: "$1 = Rp 18,900",
      scale: "per_1_percent",
      tooltip: QUOTA_TOKEN_EFFICIENCY_TOOLTIP,
    });

    // Flash never achieved >=90% purity => mixed_usage (never divided by 2pp or 4pp!).
    const flashEff = computeModelQuotaTokenEfficiency({
      scope,
      model: "gemini-2.5-flash",
      snapshots,
      records,
    });
    expect(flashEff).toEqual({ kind: "unavailable", reason: "mixed_usage" });
    expect(formatQuotaModelTokenEfficiencyDisplay(flashEff).kind).toBe("unavailable");

    // Non-quota model => no_quota_pool
    expect(
      computeModelQuotaTokenEfficiency({
        scope,
        model: "anthropic/claude-sonnet-4-6",
        snapshots: [],
        records: [],
        hasQuotaPool: false,
      }),
    ).toEqual({ kind: "unavailable", reason: "no_quota_pool" });

    // Pure interval under 1 pp => not_enough_history
    expect(
      computeModelQuotaTokenEfficiency({
        scope,
        model: "gemini-2.5-pro",
        snapshots: [
          { cycleId: 1, accountScopeKey: "epoch-1", observedAtMs: t0, usedPercent: 0 },
          { cycleId: 1, accountScopeKey: "epoch-1", observedAtMs: t1, usedPercent: 0.5 },
        ],
        records: [
          {
            provider: "antigravity",
            timestampMs: t0 + 1_000,
            model: "gemini-2.5-pro",
            tokens: 200_000,
          },
        ],
      }),
    ).toEqual({ kind: "unavailable", reason: "not_enough_history" });
  });

  it("selects provider window efficiencies and model efficiencies cleanly", () => {
    const envId = EnvironmentId.make("local");
    const history: UsageQuotaHistory = {
      trackingSince: "2026-12-10T00:00:00.000Z",
      capacityStatus: "unavailable",
      generatedAt: "2026-12-10T09:00:00.000Z",
      scopes: [],
      cycles: [],
      snapshots: [],
      windowEfficiencies: [
        {
          sourceKind: "provider",
          scopeTargetKey: "provider:ag-1",
          accountScopeKey: "epoch-1",
          driver: "antigravity" as never,
          windowId: "gemini-5h",
          windowKind: "session",
          windowLabel: "Gemini 5h",
          resetsAt: "2026-12-10T10:00:00.000Z",
          windowDurationMins: 300,
          usedPercent: 10,
          tokenEfficiency: {
            kind: "estimate",
            tokensPerPercent: 500_000,
            tokens: 5_000_000,
            percentUsed: 10,
            windowStart: "2026-12-10T05:00:00.000Z",
            windowEnd: "2026-12-10T09:00:00.000Z",
          },
        },
        {
          sourceKind: "provider",
          scopeTargetKey: "provider:codex-1",
          accountScopeKey: "epoch-2",
          driver: "codex" as never,
          windowId: "primary",
          windowKind: "session",
          windowLabel: "5h",
          resetsAt: "2026-12-10T10:00:00.000Z",
          windowDurationMins: 300,
          usedPercent: 5,
          tokenEfficiency: { kind: "unavailable", reason: "usage_outside_t3" },
        },
      ],
      modelEfficiencies: [
        {
          provider: "antigravity",
          model: "gemini-2.5-pro",
          primary: {
            scopeTargetKey: "provider:ag-1",
            accountScopeKey: "epoch-1",
            driver: "antigravity" as never,
            windowId: "gemini-5h",
            windowKind: "session",
            windowLabel: "Gemini 5h",
            windowDurationMins: 300,
            tokenEfficiency: {
              kind: "estimate",
              tokensPerPercent: 450_000,
              tokens: 900_000,
              percentUsed: 2,
              pureIntervals: 1,
              totalIntervals: 1,
            },
          },
          otherWindows: [],
        },
      ],
    };
    const byEnv = new Map([[envId, { history }]]);
    const agWindows = selectProviderWindowEfficiencies("antigravity", byEnv);
    expect(agWindows).toHaveLength(1);
    expect(agWindows[0]?.entry.windowId).toBe("gemini-5h");

    const modelMatches = selectModelTokenEfficiency("antigravity", "gemini-2.5-pro", byEnv);
    expect(modelMatches).toHaveLength(1);
    expect(modelMatches[0]?.entry.primary.tokenEfficiency.kind).toBe("estimate");
  });
});
