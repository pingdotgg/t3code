import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  QuotaTokenEfficiency,
  QuotaTokenEfficiencyNotComparableReason,
  QuotaTokenEfficiencyUnavailableReason,
  UsageProviderKind,
  UsageQuotaHistory,
  UsageQuotaModelEfficiency,
  UsageQuotaWindowEfficiency,
} from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  formatQuotaModelTokenEfficiencyDisplay,
  formatQuotaTokenEfficiencyComparisonDisplay,
  formatQuotaTokenEfficiencyDisplay,
  QUOTA_TOKEN_EFFICIENCY_COMPARISON_TOOLTIP,
  QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL,
  QUOTA_TOKEN_EFFICIENCY_PARTIAL_COMPARE_LABEL,
  QUOTA_TOKEN_EFFICIENCY_TOOLTIP,
  QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL,
} from "./usageLimitsCopy.ts";
import {
  compareQuotaTokenEfficiency,
  computeModelQuotaTokenEfficiency,
  computeQuotaTokenEfficiency,
  computeSubscriptionWindowCost,
  doesQuotaWindowMatchModel,
  formatQuotaTokensPerPercent,
  QUOTA_MIN_PERCENT_USED,
  QUOTA_MODEL_PURITY_THRESHOLD,
  resolveQuotaWindowBounds,
  resolveSubscriptionMonthlyPriceUsd,
  selectModelTokenEfficiency,
  selectProviderWindowEfficiencies,
  selectWindowTokenEfficiencies,
  type QuotaEfficiencyComparisonContext,
  type QuotaSnapshotIntervalSample,
  type QuotaTokenRecordInput,
  type QuotaWindowScope,
  type ResolveQuotaWindowBoundsInput,
} from "./usageQuotaEfficiency.ts";

const PROPERTY_SEED = 0x51a72026;
const SAFETY_TRIALS = 500;
const LOW_PERCENT_TRIALS = 400;
const ISOLATION_TRIALS = 400;
const BOUNDARY_TRIALS = 300;
const SCALE_TRIALS = 400;
const COMPARE_TRIALS = 500;
const COMPARE_ISOLATION_TRIALS = 350;
const MODEL_ATTRIBUTION_TRIALS = 500;
const MODEL_SAFETY_TRIALS = 400;
const SUBSCRIPTION_TRIALS = 400;

const NOT_COMPARABLE_REASONS: ReadonlySet<QuotaTokenEfficiencyNotComparableReason> = new Set([
  "no_previous_cycle",
  "incomplete_previous_cycle",
  "account_mismatch",
  "scope_mismatch",
  "below_min_percent",
  "window_unknown",
  "incomplete_history",
  "tokens_missing",
  "usage_outside_t3",
  "mixed_usage",
  "not_enough_history",
  "no_quota_pool",
]);

const PROVIDERS: readonly UsageProviderKind[] = [
  "claude",
  "codex",
  "antigravity",
  "cursor",
  "opencode",
  "muse",
];

const UNAVAILABLE_REASONS: ReadonlySet<QuotaTokenEfficiencyUnavailableReason> = new Set([
  "below_min_percent",
  "window_unknown",
  "incomplete_history",
  "tokens_missing",
  "account_mismatch",
  "usage_outside_t3",
]);

function createSeededRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    float: next,
    int(minInclusive: number, maxInclusive: number): number {
      return minInclusive + Math.floor(next() * (maxInclusive - minInclusive + 1));
    },
    bool(probabilityTrue = 0.5): boolean {
      return next() < probabilityTrue;
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(0, items.length - 1)]!;
    },
  };
}

function isoFromMs(ms: number): string {
  const made = DateTime.make(ms);
  if (made._tag !== "Some") {
    throw new Error(`Invalid epoch ms: ${ms}`);
  }
  return DateTime.formatIso(made.value);
}

function scopeForDriverAndWindow(
  driver: string,
  provider: UsageProviderKind,
  windowId: string,
): QuotaWindowScope {
  return { driver, provider, windowId };
}

function sampleModelForScope(
  rng: ReturnType<typeof createSeededRng>,
  scope: QuotaWindowScope,
  matching: boolean,
): { readonly provider: UsageProviderKind; readonly model: string; readonly rateModel?: string } {
  if (!matching && rng.bool(0.45)) {
    const otherProvider = rng.pick(PROVIDERS.filter((p) => p !== scope.provider));
    return { provider: otherProvider, model: "claude-sonnet-4-5" };
  }
  switch (scope.driver) {
    case "claudeAgent": {
      if (scope.windowId.startsWith("seven_day_")) {
        const token = scope.windowId.slice("seven_day_".length);
        if (matching) {
          return { provider: scope.provider, model: `claude-${token}-4-6` };
        }
        const other = token === "sonnet" ? "opus" : "sonnet";
        return { provider: scope.provider, model: `claude-${other}-4-6` };
      }
      return {
        provider: matching
          ? scope.provider
          : rng.pick(PROVIDERS.filter((p) => p !== scope.provider)),
        model: "claude-sonnet-4-6",
      };
    }
    case "cursor": {
      if (scope.windowId === "autoPercentUsed") {
        return {
          provider: scope.provider,
          model: matching ? rng.pick(["auto", "composer-1.5", "grok-code"]) : "claude-4.5-sonnet",
        };
      }
      if (scope.windowId === "apiPercentUsed") {
        return {
          provider: scope.provider,
          model: matching ? "claude-4.5-sonnet" : rng.pick(["auto", "default", "composer-2"]),
        };
      }
      return {
        provider: matching
          ? scope.provider
          : rng.pick(PROVIDERS.filter((p) => p !== scope.provider)),
        model: "gpt-5.4",
      };
    }
    case "antigravity": {
      if (scope.windowId.startsWith("gemini-")) {
        return {
          provider: scope.provider,
          model: matching ? "google/gemini-2.5-pro" : "anthropic/claude-sonnet-4-5",
        };
      }
      if (scope.windowId.startsWith("3p-")) {
        return {
          provider: scope.provider,
          model: matching ? rng.pick(["claude-sonnet-4-5", "openai/gpt-5.4"]) : "gemini-2.5-flash",
        };
      }
      return {
        provider: matching
          ? scope.provider
          : rng.pick(PROVIDERS.filter((p) => p !== scope.provider)),
        model: "gemini-2.5-pro",
      };
    }
    case "opencode": {
      if (scope.windowId.startsWith("go_")) {
        return matching
          ? rng.bool(0.5)
            ? { provider: scope.provider, model: "opencode-go/kimi-k2.5" }
            : { provider: scope.provider, model: "kimi-k2.5", rateModel: "opencode_go/kimi-k2.5" }
          : { provider: scope.provider, model: "anthropic/claude-sonnet-4-5" };
      }
      return {
        provider: matching
          ? scope.provider
          : rng.pick(PROVIDERS.filter((p) => p !== scope.provider)),
        model: "anthropic/claude-sonnet-4-5",
      };
    }
    default: {
      return {
        provider: matching
          ? scope.provider
          : rng.pick(PROVIDERS.filter((p) => p !== scope.provider)),
        model: "gpt-5.4",
      };
    }
  }
}

const SCOPES: readonly QuotaWindowScope[] = [
  scopeForDriverAndWindow("claudeAgent", "claude", "five_hour"),
  scopeForDriverAndWindow("claudeAgent", "claude", "seven_day"),
  scopeForDriverAndWindow("claudeAgent", "claude", "seven_day_sonnet"),
  scopeForDriverAndWindow("codex", "codex", "session"),
  scopeForDriverAndWindow("codex", "codex", "weekly"),
  scopeForDriverAndWindow("cursor", "cursor", "autoPercentUsed"),
  scopeForDriverAndWindow("cursor", "cursor", "apiPercentUsed"),
  scopeForDriverAndWindow("antigravity", "antigravity", "gemini-pro"),
  scopeForDriverAndWindow("antigravity", "antigravity", "3p-claude"),
  scopeForDriverAndWindow("opencode", "opencode", "go_5h"),
  scopeForDriverAndWindow("opencode", "opencode", "go_weekly"),
];

describe(`usageQuotaEfficiency generative properties (seed=0x${PROPERTY_SEED.toString(16)})`, () => {
  it(`never emits NaN, Infinity, negative numbers, or 0 estimates across ${SAFETY_TRIALS} randomized inputs`, () => {
    const rng = createSeededRng(PROPERTY_SEED);
    const baseMs = Date.UTC(2026, 7, 1, 0, 0, 0);

    for (let trial = 0; trial < SAFETY_TRIALS; trial += 1) {
      const scope = rng.pick(SCOPES);
      const durationMins = rng.pick([
        undefined,
        null,
        -60,
        0,
        NaN,
        300,
        10_080,
        rng.int(1, 20_160),
      ]);
      const resetMs = baseMs + rng.int(1, 30) * 3_600_000;
      const resetsAt = rng.pick([
        undefined,
        null,
        "invalid-iso",
        isoFromMs(resetMs),
        isoFromMs(resetMs),
      ]);
      const mode = rng.bool(0.5) ? "current" : "cycle";
      const validDuration =
        typeof durationMins === "number" && Number.isFinite(durationMins) && durationMins > 0
          ? durationMins
          : 300;
      const bounds: ResolveQuotaWindowBoundsInput =
        mode === "current"
          ? {
              mode: "current",
              resetsAt,
              windowDurationMins: durationMins,
              nowMs: rng.pick([
                NaN,
                resetMs - validDuration * 60_000 - 1_000,
                resetMs - rng.int(1, validDuration * 60_000 - 1),
                resetMs + rng.int(0, 3_600_000),
              ]),
            }
          : {
              mode: "cycle",
              resetsAt,
              windowDurationMins: durationMins,
              closedAt: rng.pick([
                null,
                "bad",
                isoFromMs(resetMs - rng.int(1, 10_000)),
                isoFromMs(resetMs),
              ]),
              completeness: rng.pick(["complete", "partial"]),
            };

      const usedPercent = rng.pick([
        undefined,
        null,
        NaN,
        Infinity,
        -10,
        0,
        0.5,
        0.9999,
        1,
        rng.float() * 99 + 1,
        100,
        125,
      ]);

      const recordCount = rng.int(0, 12);
      const records: QuotaTokenRecordInput[] = [];
      for (let i = 0; i < recordCount; i += 1) {
        const sample = sampleModelForScope(rng, scope, rng.bool(0.65));
        records.push({
          ...sample,
          timestampMs: resetMs - rng.int(0, validDuration * 60_000 + 120_000),
          tokens: rng.pick([0, -100, NaN, Infinity, 50, 25_000, 1_800_000, rng.int(1, 50_000_000)]),
          accountId: rng.pick([undefined, null, "acct-1", "acct-2"]),
          tokensUnknown: rng.bool(0.1),
        });
      }

      const result = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent,
        accountId: rng.pick([undefined, "acct-1"]),
        accountMismatch: rng.bool(0.08),
        tokenRecordsMissing: rng.bool(0.08),
        hasUnknownTokenRecords: rng.bool(0.08),
        records,
      });

      const display = formatQuotaTokenEfficiencyDisplay(result, "en-US");
      expect(display.tooltip).toBe(QUOTA_TOKEN_EFFICIENCY_TOOLTIP);
      expect(display.tooltip).not.toContain("\u2014");

      if (result.kind === "estimate") {
        expect(Number.isFinite(result.tokensPerPercent)).toBe(true);
        expect(result.tokensPerPercent).toBeGreaterThan(0);
        expect(Number.isFinite(result.tokens)).toBe(true);
        expect(result.tokens).toBeGreaterThan(0);
        expect(Number.isFinite(result.percentUsed)).toBe(true);
        expect(result.percentUsed).toBeGreaterThanOrEqual(QUOTA_MIN_PERCENT_USED);
        expect(result.percentUsed).toBeLessThanOrEqual(100);
        expect(result.tokensPerPercent).toBe(result.tokens / result.percentUsed);

        const startMs = Date.parse(result.windowStart);
        const endMs = Date.parse(result.windowEnd);
        expect(Number.isFinite(startMs)).toBe(true);
        expect(Number.isFinite(endMs)).toBe(true);
        expect(startMs).toBeLessThan(endMs);

        const formatted = formatQuotaTokensPerPercent(result.tokensPerPercent, "en-US");
        expect(formatted).not.toBeNull();
        expect(formatted?.text).not.toContain("NaN");
        expect(formatted?.text).not.toContain("Infinity");
        expect(formatted?.text).not.toContain("-");
        expect(formatted?.text).not.toMatch(/^~0[MK]\b/);

        expect(display.kind).toBe("estimate");
        if (display.kind === "estimate") {
          expect(display.label).toBe(QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL);
          expect(display.text).not.toContain("\u2014");
          expect(display.text).not.toContain("NaN");
          expect(display.text).not.toContain("Infinity");
        }
      } else {
        expect(UNAVAILABLE_REASONS.has(result.reason)).toBe(true);
        expect(display.kind).toBe("unavailable");
        if (display.kind === "unavailable") {
          expect(display.label).toBe(QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL);
          expect(display.reasonText.length).toBeGreaterThan(0);
          expect(display.reasonText).not.toContain("\u2014");
        }
      }
    }
  });

  it(`enforces < 1 pp -> below_min_percent, absent window duration -> window_unknown, incomplete cycle -> incomplete_history, and 0 tokens -> usage_outside_t3 across ${LOW_PERCENT_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 1);
    const resetMs = Date.UTC(2026, 8, 10, 18, 0, 0);

    for (let trial = 0; trial < LOW_PERCENT_TRIALS; trial += 1) {
      const scope = rng.pick(SCOPES);
      const durationMins =
        scope.windowId.includes("seven_day") || scope.windowId.includes("weekly") ? 10_080 : 300;
      const startMs = resetMs - durationMins * 60_000;
      const validSample = sampleModelForScope(rng, scope, true);
      const validRecord: QuotaTokenRecordInput = {
        ...validSample,
        timestampMs: startMs + 60_000,
        tokens: rng.int(10_000, 5_000_000),
        accountId: "acct-primary",
      };

      const subOnePercent = rng.pick([
        null,
        undefined,
        NaN,
        Infinity,
        -5,
        0,
        0.001,
        0.5,
        0.99999,
        rng.float() * 0.999,
      ]);

      const belowMin = computeQuotaTokenEfficiency({
        scope,
        bounds: {
          mode: "current",
          resetsAt: isoFromMs(resetMs),
          windowDurationMins: durationMins,
          nowMs: resetMs - 30_000,
        },
        usedPercent: subOnePercent,
        accountId: "acct-primary",
        records: [validRecord],
      });
      expect(belowMin).toEqual({ kind: "unavailable", reason: "below_min_percent" });

      // Missing/invalid window duration or resetsAt MUST yield window_unknown (never guessed).
      const missingWindow = computeQuotaTokenEfficiency({
        scope,
        bounds: rng.bool(0.5)
          ? {
              mode: "current",
              resetsAt: isoFromMs(resetMs),
              windowDurationMins: rng.pick([null, undefined, 0, -300]),
              nowMs: resetMs - 30_000,
            }
          : {
              mode: "current",
              resetsAt: null,
              windowDurationMins: durationMins,
              nowMs: resetMs - 30_000,
            },
        usedPercent: 25,
        accountId: "acct-primary",
        records: [validRecord],
      });
      expect(missingWindow).toEqual({ kind: "unavailable", reason: "window_unknown" });

      // Incomplete or unclosed cycle history MUST yield incomplete_history.
      const incompleteCycle = computeQuotaTokenEfficiency({
        scope,
        bounds: rng.bool(0.5)
          ? {
              mode: "cycle",
              resetsAt: isoFromMs(resetMs),
              windowDurationMins: durationMins,
              closedAt: isoFromMs(resetMs),
              completeness: "partial",
            }
          : {
              mode: "cycle",
              resetsAt: isoFromMs(resetMs),
              windowDurationMins: durationMins,
              closedAt: null,
              completeness: "complete",
            },
        usedPercent: 40,
        accountId: "acct-primary",
        records: [validRecord],
      });
      expect(incompleteCycle).toEqual({ kind: "unavailable", reason: "incomplete_history" });

      // 0 T3-recorded tokens while usedPercent >= 1 MUST report usage_outside_t3.
      const zeroTokens = computeQuotaTokenEfficiency({
        scope,
        bounds: {
          mode: "current",
          resetsAt: isoFromMs(resetMs),
          windowDurationMins: durationMins,
          nowMs: resetMs - 30_000,
        },
        usedPercent: rng.int(1, 100),
        accountId: "acct-primary",
        records: [{ ...validRecord, tokens: 0 }],
      });
      expect(zeroTokens).toEqual({ kind: "unavailable", reason: "usage_outside_t3" });
      const zeroDisplay = formatQuotaTokenEfficiencyDisplay(zeroTokens, "en-US");
      expect(zeroDisplay.kind).toBe("unavailable");
      if (zeroDisplay.kind === "unavailable") {
        expect(zeroDisplay.reasonText).toBe("Usage outside T3 likely");
      }

      // Unknown token records in-window or missing-records flags MUST yield tokens_missing even alongside known records.
      const unknownTokens = computeQuotaTokenEfficiency({
        scope,
        bounds: {
          mode: "current",
          resetsAt: isoFromMs(resetMs),
          windowDurationMins: durationMins,
          nowMs: resetMs - 30_000,
        },
        usedPercent: 25,
        accountId: "acct-primary",
        hasUnknownTokenRecords: rng.bool(0.35),
        tokenRecordsMissing: false,
        records: [validRecord, { ...validRecord, tokens: 0, tokensUnknown: true }],
      });
      expect(unknownTokens).toEqual({ kind: "unavailable", reason: "tokens_missing" });
    }
  });

  it(`strictly isolates tokens by accountId, provider, and window model scope across ${ISOLATION_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 2);
    const resetMs = Date.UTC(2026, 8, 15, 20, 0, 0);

    for (let trial = 0; trial < ISOLATION_TRIALS; trial += 1) {
      const scope = rng.pick(SCOPES);
      const durationMins = 300;
      const startMs = resetMs - durationMins * 60_000;
      const nowMs = startMs + 2 * 3_600_000;
      const usedPercent = rng.int(1, 100);

      const targetCount = rng.int(1, 5);
      const targetRecords: QuotaTokenRecordInput[] = [];
      for (let i = 0; i < targetCount; i += 1) {
        const sample = sampleModelForScope(rng, scope, true);
        expect(
          doesQuotaWindowMatchModel(scope, sample.provider, sample.model, sample.rateModel),
        ).toBe(true);
        targetRecords.push({
          ...sample,
          timestampMs: startMs + rng.int(0, nowMs - startMs - 1),
          tokens: rng.int(100, 2_000_000),
          accountId: "acct-alpha",
        });
      }

      const noiseRecords: QuotaTokenRecordInput[] = [];
      const noiseCount = rng.int(2, 10);
      for (let i = 0; i < noiseCount; i += 1) {
        const mode = rng.int(0, 3);
        if (mode === 0) {
          // Different account, matching provider & model
          const sample = sampleModelForScope(rng, scope, true);
          noiseRecords.push({
            ...sample,
            timestampMs: startMs + 10_000,
            tokens: rng.int(500_000, 9_000_000),
            accountId: rng.pick(["acct-beta", null]),
            tokensUnknown: rng.bool(0.3),
          });
        } else if (mode === 1) {
          // Different provider
          const otherProvider = rng.pick(PROVIDERS.filter((p) => p !== scope.provider));
          noiseRecords.push({
            provider: otherProvider,
            model: "claude-sonnet-4-6",
            timestampMs: startMs + 10_000,
            tokens: rng.int(500_000, 9_000_000),
            accountId: "acct-alpha",
            tokensUnknown: rng.bool(0.3),
          });
        } else if (mode === 2) {
          // Non-matching model/pool scope for same provider (when scope narrows models)
          const nonMatching = sampleModelForScope(rng, scope, false);
          if (
            !doesQuotaWindowMatchModel(
              scope,
              nonMatching.provider,
              nonMatching.model,
              nonMatching.rateModel,
            )
          ) {
            noiseRecords.push({
              ...nonMatching,
              timestampMs: startMs + 10_000,
              tokens: rng.int(500_000, 9_000_000),
              accountId: "acct-alpha",
              tokensUnknown: rng.bool(0.3),
            });
          }
        } else {
          // Explicit modelIds / providerIds constraint exclusion is tested directly below.
          noiseRecords.push({
            ...sampleModelForScope(rng, scope, true),
            timestampMs: resetMs + 5_000,
            tokens: 9_999_999,
            accountId: "acct-alpha",
            tokensUnknown: true,
          });
        }
      }

      const bounds: ResolveQuotaWindowBoundsInput = {
        mode: "current",
        resetsAt: isoFromMs(resetMs),
        windowDurationMins: durationMins,
        nowMs,
      };
      const clean = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent,
        accountId: "acct-alpha",
        records: targetRecords,
      });
      const mixed = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent,
        accountId: "acct-alpha",
        records: [...noiseRecords, ...targetRecords],
      });
      expect(mixed).toEqual(clean);

      // Account mismatch flag unconditionally prevents cross-account leakage.
      const mismatch = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent,
        accountId: "acct-alpha",
        accountMismatch: true,
        records: targetRecords,
      });
      expect(mismatch).toEqual({ kind: "unavailable", reason: "account_mismatch" });
    }

    // Explicit modelIds/providerIds filtering + selectWindowTokenEfficiencies multi-account isolation.
    const narrowScope: QuotaWindowScope = {
      driver: "openrouter",
      provider: "opencode",
      windowId: "custom_pool",
      modelIds: ["anthropic/claude-opus-4-6"],
      providerIds: ["anthropic"],
    };
    const narrowRes = computeQuotaTokenEfficiency({
      scope: narrowScope,
      bounds: {
        mode: "current",
        resetsAt: isoFromMs(resetMs),
        windowDurationMins: 300,
        nowMs: resetMs - 60_000,
      },
      usedPercent: 10,
      records: [
        {
          provider: "opencode",
          model: "anthropic/claude-opus-4-6",
          timestampMs: resetMs - 120_000,
          tokens: 1_500_000,
        },
        {
          provider: "opencode",
          model: "openai/gpt-5.4",
          timestampMs: resetMs - 120_000,
          tokens: 9_000_000,
        },
      ],
    });
    expect(narrowRes.kind).toBe("estimate");
    if (narrowRes.kind === "estimate") {
      expect(narrowRes.tokens).toBe(1_500_000);
      expect(narrowRes.tokensPerPercent).toBe(150_000);
    }

    const env1 = "env-1" as EnvironmentId;
    const acctAEntry: UsageQuotaWindowEfficiency = {
      sourceKind: "provider",
      scopeTargetKey: "provider:claude-a" as UsageQuotaWindowEfficiency["scopeTargetKey"],
      accountScopeKey: "epoch-a" as UsageQuotaWindowEfficiency["accountScopeKey"],
      driver: "claudeAgent" as UsageQuotaWindowEfficiency["driver"],
      windowId: "five_hour" as UsageQuotaWindowEfficiency["windowId"],
      windowKind: "session",
      windowLabel: "5h Session" as UsageQuotaWindowEfficiency["windowLabel"],
      resetsAt: isoFromMs(resetMs),
      windowDurationMins: 300,
      usedPercent: 20,
      tokenEfficiency: {
        kind: "estimate",
        tokensPerPercent: 1_800_000,
        tokens: 36_000_000,
        percentUsed: 20,
        windowStart: isoFromMs(resetMs - 300 * 60_000),
        windowEnd: isoFromMs(resetMs - 60_000),
      },
    };
    const acctBEntry: UsageQuotaWindowEfficiency = {
      ...acctAEntry,
      scopeTargetKey: "provider:claude-b" as UsageQuotaWindowEfficiency["scopeTargetKey"],
      accountScopeKey: "epoch-b" as UsageQuotaWindowEfficiency["accountScopeKey"],
      tokenEfficiency: { kind: "unavailable", reason: "usage_outside_t3" },
    };
    const history: UsageQuotaHistory = {
      trackingSince: isoFromMs(resetMs - 300 * 60_000),
      capacityStatus: "unavailable",
      generatedAt: isoFromMs(resetMs - 60_000),
      scopes: [],
      cycles: [],
      snapshots: [],
      windowEfficiencies: [acctAEntry, acctBEntry],
    };
    const selected = selectWindowTokenEfficiencies(
      [
        {
          environmentId: env1,
          scopeTargetKey: "provider:claude-a",
          accountLabel: "alice@example.com",
          windowId: "five_hour",
        },
        {
          environmentId: env1,
          scopeTargetKey: "provider:claude-b",
          accountLabel: "bob@example.com",
          windowId: "five_hour",
        },
      ],
      new Map([[env1, { history }]]),
    );
    expect(selected).toHaveLength(2);
    expect(selected[0]?.entry.tokenEfficiency.kind).toBe("estimate");
    expect(selected[1]?.entry.tokenEfficiency).toEqual({
      kind: "unavailable",
      reason: "usage_outside_t3",
    });
  });

  it(`enforces exact half-open [windowStart, windowEnd) boundary inclusivity across ${BOUNDARY_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 3);
    const anchorMs = Date.UTC(2026, 9, 1, 0, 0, 0);

    for (let trial = 0; trial < BOUNDARY_TRIALS; trial += 1) {
      const scope = rng.pick(SCOPES);
      const durationMins = rng.pick([60, 300, 10_080, rng.int(10, 15_000)]);
      const resetMs = anchorMs + rng.int(1, 200) * 60_000;
      const startMs = resetMs - durationMins * 60_000;
      const mode = rng.bool(0.5) ? "current" : "cycle";

      // Cover endMs strictly before resetMs, equal to resetMs, and capped when now/closed > resetMs.
      const candidateEndOffset = rng.int(2, durationMins * 60_000 + 60_000);
      const nowOrClosedMs = startMs + candidateEndOffset;
      const boundsInput: ResolveQuotaWindowBoundsInput =
        mode === "current"
          ? {
              mode: "current",
              resetsAt: isoFromMs(resetMs),
              windowDurationMins: durationMins,
              nowMs: nowOrClosedMs,
            }
          : {
              mode: "cycle",
              resetsAt: isoFromMs(resetMs),
              windowDurationMins: durationMins,
              closedAt: isoFromMs(nowOrClosedMs),
              completeness: "complete",
            };

      const resolvedBounds = resolveQuotaWindowBounds(boundsInput);
      expect(resolvedBounds.ok).toBe(true);
      if (!resolvedBounds.ok) continue;

      const expectedEndMs = Math.min(nowOrClosedMs, resetMs);
      expect(resolvedBounds.windowStartMs).toBe(startMs);
      expect(resolvedBounds.windowEndMs).toBe(expectedEndMs);

      const sample = sampleModelForScope(rng, scope, true);
      const tStart = rng.int(1, 100_000);
      const tMiddle = rng.int(1, 100_000);
      const tBeforeEnd = rng.int(1, 100_000);
      const midOffset = expectedEndMs - startMs > 2 ? rng.int(1, expectedEndMs - startMs - 2) : 0;

      const records: QuotaTokenRecordInput[] = [
        // Just before start: MUST be excluded (even if tokensUnknown).
        { ...sample, timestampMs: startMs - 1, tokens: 777_777, tokensUnknown: true },
        // Exact windowStart: MUST be included.
        { ...sample, timestampMs: startMs, tokens: tStart },
        // Interior timestamp: MUST be included.
        ...(midOffset > 0
          ? [{ ...sample, timestampMs: startMs + midOffset, tokens: tMiddle }]
          : []),
        // Last millisecond inside [start, end): MUST be included.
        { ...sample, timestampMs: expectedEndMs - 1, tokens: tBeforeEnd },
        // Exact windowEnd: MUST be excluded (even if tokensUnknown).
        { ...sample, timestampMs: expectedEndMs, tokens: 888_888, tokensUnknown: true },
        // After windowEnd / resetAt: MUST be excluded.
        { ...sample, timestampMs: Math.max(expectedEndMs, resetMs) + 1, tokens: 999_999 },
      ];

      const expectedTokens = tStart + (midOffset > 0 ? tMiddle : 0) + tBeforeEnd;
      const result = computeQuotaTokenEfficiency({
        scope,
        bounds: boundsInput,
        usedPercent: 20,
        records,
      });
      expect(result.kind).toBe("estimate");
      if (result.kind === "estimate") {
        expect(result.tokens).toBe(expectedTokens);
        expect(result.tokensPerPercent).toBe(expectedTokens / 20);
        expect(result.windowStart).toBe(isoFromMs(startMs));
        expect(result.windowEnd).toBe(isoFromMs(expectedEndMs));
      }
    }
  });

  it(`preserves linear token scaling, joint scale invariance, and chunk/permutation invariance across ${SCALE_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 4);
    const resetMs = Date.UTC(2026, 10, 5, 12, 0, 0);

    for (let trial = 0; trial < SCALE_TRIALS; trial += 1) {
      const scope = rng.pick(SCOPES);
      const durationMins = rng.bool(0.5) ? 300 : 10_080;
      const startMs = resetMs - durationMins * 60_000;
      const nowMs = resetMs - 60_000;
      const bounds: ResolveQuotaWindowBoundsInput = {
        mode: "current",
        resetsAt: isoFromMs(resetMs),
        windowDurationMins: durationMins,
        nowMs,
      };
      const basePercent = rng.int(1, 20);
      const baseScaleFactor = rng.pick([2, 3, 5, 10, 0.5, 0.25]);
      const jointScaleFactor = rng.int(2, Math.max(2, Math.floor(100 / basePercent)));

      const baseCount = rng.int(1, 6);
      const baseRecords: QuotaTokenRecordInput[] = [];
      for (let i = 0; i < baseCount; i += 1) {
        const sample = sampleModelForScope(rng, scope, true);
        baseRecords.push({
          ...sample,
          timestampMs: startMs + rng.int(0, nowMs - startMs - 1),
          tokens: rng.int(1_000, 1_000_000),
          accountId: "acct-scale",
        });
      }

      const baseRes = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent: basePercent,
        accountId: "acct-scale",
        records: baseRecords,
      });
      expect(baseRes.kind).toBe("estimate");
      if (baseRes.kind !== "estimate") continue;

      // 1) Pure token scaling: scaling all qualifying records by k scales tokensPerPercent by k.
      const scaledTokenRes = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent: basePercent,
        accountId: "acct-scale",
        records: baseRecords.map((r) => ({ ...r, tokens: r.tokens * baseScaleFactor })),
      });
      expect(scaledTokenRes.kind).toBe("estimate");
      if (scaledTokenRes.kind === "estimate") {
        expect(scaledTokenRes.tokens).toBeCloseTo(baseRes.tokens * baseScaleFactor, 6);
        expect(scaledTokenRes.tokensPerPercent).toBeCloseTo(
          baseRes.tokensPerPercent * baseScaleFactor,
          6,
        );
      }

      // 2) Joint scaling: scaling both tokens and percentUsed by s keeps tokensPerPercent invariant.
      const jointRes = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent: basePercent * jointScaleFactor,
        accountId: "acct-scale",
        records: baseRecords.map((r) => ({ ...r, tokens: r.tokens * jointScaleFactor })),
      });
      expect(jointRes.kind).toBe("estimate");
      if (jointRes.kind === "estimate") {
        const relErr =
          Math.abs(jointRes.tokensPerPercent - baseRes.tokensPerPercent) / baseRes.tokensPerPercent;
        expect(relErr).toBeLessThan(1e-12);
      }

      // 3) Split + permutation invariance: splitting each record into additive parts & shuffling yields same estimate.
      const splitRecords: QuotaTokenRecordInput[] = [];
      for (const r of baseRecords) {
        const firstPart = Math.floor(r.tokens * 0.4);
        const secondPart = r.tokens - firstPart;
        splitRecords.push({ ...r, tokens: firstPart }, { ...r, tokens: secondPart });
      }
      for (let i = splitRecords.length - 1; i > 0; i -= 1) {
        const j = rng.int(0, i);
        const tmp = splitRecords[i]!;
        splitRecords[i] = splitRecords[j]!;
        splitRecords[j] = tmp;
      }
      const splitRes = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent: basePercent,
        accountId: "acct-scale",
        records: splitRecords,
      });
      expect(splitRes).toEqual(baseRes);
    }

    // Verify M vs K unit crossover around 0.1M (100_000) and sub-0.1K floor.
    expect(formatQuotaTokensPerPercent(1_800_000, "en-US")?.text).toBe("~1.8M tokens / 1%");
    expect(formatQuotaTokensPerPercent(100_000, "en-US")?.text).toBe("~0.1M tokens / 1%");
    expect(formatQuotaTokensPerPercent(99_950, "en-US")?.text).toBe("~0.1M tokens / 1%");
    expect(formatQuotaTokensPerPercent(99_900, "en-US")?.text).toBe("~99.9K tokens / 1%");
    expect(formatQuotaTokensPerPercent(50_000, "en-US")?.text).toBe("~50K tokens / 1%");
    expect(formatQuotaTokensPerPercent(25, "en-US")?.text).toBe("~<0.1K tokens / 1%");
    expect(formatQuotaTokensPerPercent(0, "en-US")).toBeNull();
    expect(formatQuotaTokensPerPercent(NaN, "en-US")).toBeNull();
    expect(formatQuotaTokensPerPercent(Infinity, "en-US")).toBeNull();
  });

  it(`keeps cost tied to priced records and labels per-100 text across ${SCALE_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 9);
    const scope = { driver: "codex", provider: "codex" as const, windowId: "primary" };
    const bounds = {
      mode: "current" as const,
      resetsAt: "2026-12-10T10:00:00Z",
      windowDurationMins: 300,
      nowMs: Date.parse("2026-12-10T09:00:00Z"),
    };

    for (let trial = 0; trial < SCALE_TRIALS; trial += 1) {
      const recordCount = rng.int(1, 6);
      const records: QuotaTokenRecordInput[] = [];
      let expectedCostUsd = 0;
      let pricedRecordCount = 0;
      let unpricedRecordCount = 0;
      for (let i = 0; i < recordCount; i += 1) {
        const priced = rng.bool(0.5);
        const costUsd = priced ? rng.float() * 10 : undefined;
        records.push({
          provider: "codex",
          timestampMs: Date.parse("2026-12-10T06:00:00Z") + i,
          model: "gpt-5.3-codex",
          tokens: rng.int(1, 5_000_000),
          ...(costUsd === undefined ? {} : { costUsd }),
          ...(priced ? {} : { costUnknown: true }),
        });
        if (costUsd === undefined) {
          unpricedRecordCount += 1;
        } else {
          pricedRecordCount += 1;
          expectedCostUsd += costUsd;
        }
      }

      const res = computeQuotaTokenEfficiency({
        scope,
        bounds,
        usedPercent: 10,
        records,
      });
      expect(res.kind).toBe("estimate");
      if (res.kind !== "estimate") continue;
      if (pricedRecordCount === 0) {
        expect(res.costUsd).toBeUndefined();
        expect(res.costUsdPerPercent).toBeUndefined();
        expect(res.costPartial).toBeUndefined();
      } else {
        expect(res.costUsd).toBeCloseTo(expectedCostUsd, 9);
        expect(res.costUsdPerPercent).toBeCloseTo(expectedCostUsd / 10, 9);
        expect(res.costPartial).toBe(unpricedRecordCount > 0 ? true : undefined);
        expect(res.costUsd).toBeGreaterThanOrEqual(0);
      }

      const perHundred = formatQuotaTokensPerPercent(
        res.tokensPerPercent,
        "en-US",
        "per_100_percent",
      );
      expect(perHundred?.text.endsWith("tokens / 100%")).toBe(true);
      expect(perHundred?.text).not.toContain("\u2014");
    }
  });

  it(`proves compareQuotaTokenEfficiency antisymmetry, never NaN/Infinity, zero/unavailable -> not_comparable, and partial flag across ${COMPARE_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 5);
    const startIso = isoFromMs(Date.UTC(2026, 10, 1, 0, 0, 0));
    const endIso = isoFromMs(Date.UTC(2026, 10, 1, 5, 0, 0));

    const makeEstimate = (
      tokensPerPercent: number,
      percentUsed: number,
    ): Extract<QuotaTokenEfficiency, { readonly kind: "estimate" }> => ({
      kind: "estimate",
      tokensPerPercent,
      tokens: tokensPerPercent * percentUsed,
      percentUsed,
      windowStart: startIso,
      windowEnd: endIso,
    });

    for (let trial = 0; trial < COMPARE_TRIALS; trial += 1) {
      const aPct = rng.int(1, 100);
      const bPct = rng.int(1, 100);
      const aRate = rng.pick([
        50,
        99_900,
        100_000,
        1_800_000,
        22_900_000,
        rng.float() * 50_000_000 + 1,
      ]);
      const bRate = rng.bool(0.15)
        ? aRate
        : rng.pick([80, 120_000, 1_400_000, 19_000_000, rng.float() * 50_000_000 + 1]);
      const estA = makeEstimate(aRate, aPct);
      const estB = makeEstimate(bRate, bPct);
      const partial = rng.bool(0.5);

      const ab = compareQuotaTokenEfficiency(estA, estB, {
        partial,
        previousClosed: true,
        previousCompleteness: "complete",
      });
      const ba = compareQuotaTokenEfficiency(estB, estA, {
        partial,
        previousClosed: true,
        previousCompleteness: "complete",
      });

      expect(ab.kind).toBe("comparison");
      expect(ba.kind).toBe("comparison");
      if (ab.kind === "comparison" && ba.kind === "comparison") {
        expect(Number.isFinite(ab.absoluteChange)).toBe(true);
        expect(Number.isFinite(ba.absoluteChange)).toBe(true);
        // Exact IEEE antisymmetry (+0 / -0 safe equality check).
        expect(ab.absoluteChange + ba.absoluteChange).toBe(0);
        if (ab.absoluteChange === 0) {
          expect(ba.absoluteChange).toBe(0);
          expect(ab.direction).toBe("flat");
          expect(ba.direction).toBe("flat");
          expect(ab.percentChange).toBe(0);
          expect(ba.percentChange).toBe(0);
        } else {
          expect(ab.absoluteChange).toBe(-ba.absoluteChange);
          expect(ab.direction).toBe(ab.absoluteChange > 0 ? "up" : "down");
          expect(ba.direction).toBe(ab.direction === "up" ? "down" : "up");
        }
        expect(ab.partial).toBe(partial);
        expect(ba.partial).toBe(partial);

        if (ab.percentChange !== null) {
          expect(Number.isFinite(ab.percentChange)).toBe(true);
        }
        if (ba.percentChange !== null) {
          expect(Number.isFinite(ba.percentChange)).toBe(true);
        }

        const formatted = formatQuotaTokenEfficiencyComparisonDisplay(ab, "en-US");
        expect(formatted.kind).toBe("comparison");
        expect(formatted.tooltip).toBe(QUOTA_TOKEN_EFFICIENCY_COMPARISON_TOOLTIP);
        expect(formatted.tooltip).not.toContain("\u2014");
        if (formatted.kind === "comparison") {
          expect(formatted.partial).toBe(partial);
          expect(formatted.scopeLabel).toBe(
            partial ? QUOTA_TOKEN_EFFICIENCY_PARTIAL_COMPARE_LABEL : null,
          );
          expect(formatted.deltaText).not.toContain("NaN");
          expect(formatted.deltaText).not.toContain("Infinity");
          expect(formatted.deltaText).not.toContain("\u2014");
          if (formatted.percentText !== null) {
            expect(formatted.percentText).not.toContain("NaN");
            expect(formatted.percentText).not.toContain("Infinity");
          }
        }
      }

      // Zero/phantom 0% (<1 pp) or unavailable/missing/incomplete baselines MUST yield not_comparable.
      const unavailableSide: QuotaTokenEfficiency = {
        kind: "unavailable",
        reason: rng.pick([
          "below_min_percent",
          "window_unknown",
          "incomplete_history",
          "tokens_missing",
          "account_mismatch",
          "usage_outside_t3",
        ]),
      };
      const zeroBaselineCompare = compareQuotaTokenEfficiency(
        estA,
        { kind: "unavailable", reason: "below_min_percent" },
        { partial },
      );
      expect(zeroBaselineCompare).toEqual({
        kind: "not_comparable",
        reason: "below_min_percent",
      });

      const unavailBaseCompare = compareQuotaTokenEfficiency(estA, unavailableSide, { partial });
      expect(unavailBaseCompare.kind).toBe("not_comparable");
      if (unavailBaseCompare.kind === "not_comparable") {
        expect(NOT_COMPARABLE_REASONS.has(unavailBaseCompare.reason)).toBe(true);
      }

      const unavailCurrCompare = compareQuotaTokenEfficiency(unavailableSide, estB, { partial });
      expect(unavailCurrCompare).toEqual({
        kind: "not_comparable",
        reason: unavailableSide.reason,
      });

      expect(compareQuotaTokenEfficiency(estA, null, { partial })).toEqual({
        kind: "not_comparable",
        reason: "no_previous_cycle",
      });
      expect(compareQuotaTokenEfficiency(estA, estB, { previousClosed: false, partial })).toEqual({
        kind: "not_comparable",
        reason: "incomplete_previous_cycle",
      });
      expect(
        compareQuotaTokenEfficiency(estA, estB, { previousCompleteness: "partial", partial }),
      ).toEqual({
        kind: "not_comparable",
        reason: "incomplete_previous_cycle",
      });

      // Invalid/non-finite/non-positive raw numbers NEVER emit NaN/Infinity.
      const badNumCompare = compareQuotaTokenEfficiency(
        { ...makeEstimate(1_000_000, 10), tokensPerPercent: rng.pick([0, -5, NaN, Infinity]) },
        estB,
        { partial },
      );
      expect(badNumCompare).toEqual({ kind: "not_comparable", reason: "tokens_missing" });
    }
  });

  it(`enforces cross-account and cross-scope isolation on comparison and view selectors across ${COMPARE_ISOLATION_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 6);
    const startIso = isoFromMs(Date.UTC(2026, 10, 2, 0, 0, 0));
    const endIso = isoFromMs(Date.UTC(2026, 10, 2, 5, 0, 0));
    const estA: QuotaTokenEfficiency = {
      kind: "estimate",
      tokensPerPercent: 1_500_000,
      tokens: 30_000_000,
      percentUsed: 20,
      windowStart: startIso,
      windowEnd: endIso,
    };
    const estB: QuotaTokenEfficiency = {
      kind: "estimate",
      tokensPerPercent: 1_000_000,
      tokens: 15_000_000,
      percentUsed: 15,
      windowStart: startIso,
      windowEnd: endIso,
    };

    for (let trial = 0; trial < COMPARE_ISOLATION_TRIALS; trial += 1) {
      const baseCtx: QuotaEfficiencyComparisonContext = {
        scopeTargetKey: rng.pick(["provider:agy-a", "provider:claude-a"]),
        accountScopeKey: "epoch-1",
        driver: rng.pick(["antigravity", "claudeAgent"]),
        windowId: rng.pick(["gemini-5h", "five_hour"]),
      };

      const mismatchScope = rng.int(0, 2);
      const otherScopeCtx: QuotaEfficiencyComparisonContext =
        mismatchScope === 0
          ? { ...baseCtx, scopeTargetKey: `${baseCtx.scopeTargetKey}-other` }
          : mismatchScope === 1
            ? { ...baseCtx, windowId: "weekly" }
            : { ...baseCtx, driver: baseCtx.driver === "codex" ? "claudeAgent" : "codex" };

      expect(
        compareQuotaTokenEfficiency(estA, estB, {
          currentContext: baseCtx,
          previousContext: otherScopeCtx,
        }),
      ).toEqual({ kind: "not_comparable", reason: "scope_mismatch" });

      expect(
        compareQuotaTokenEfficiency(estA, estB, {
          currentContext: baseCtx,
          previousContext: { ...baseCtx, accountScopeKey: "epoch-2" },
        }),
      ).toEqual({ kind: "not_comparable", reason: "account_mismatch" });

      expect(
        compareQuotaTokenEfficiency(estA, estB, {
          currentContext: baseCtx,
          previousContext: baseCtx,
          partial: true,
        }).kind,
      ).toBe("comparison");
    }

    // selectProviderWindowEfficiencies & selectModelTokenEfficiency isolate providers, pools, and models.
    const env1 = "env-1" as EnvironmentId;
    const env2 = "env-2" as EnvironmentId;
    const agyGemini: UsageQuotaWindowEfficiency = {
      sourceKind: "provider",
      scopeTargetKey: "provider:agy-main" as UsageQuotaWindowEfficiency["scopeTargetKey"],
      accountScopeKey: "epoch-1" as UsageQuotaWindowEfficiency["accountScopeKey"],
      driver: "antigravity" as UsageQuotaWindowEfficiency["driver"],
      windowId: "gemini-pro" as UsageQuotaWindowEfficiency["windowId"],
      windowKind: "session",
      windowLabel: "Gemini 5h" as UsageQuotaWindowEfficiency["windowLabel"],
      resetsAt: endIso,
      windowDurationMins: 300,
      usedPercent: 18,
      tokenEfficiency: estA,
    };
    const agyClaude: UsageQuotaWindowEfficiency = {
      ...agyGemini,
      windowId: "3p-claude" as UsageQuotaWindowEfficiency["windowId"],
      windowLabel: "Claude/GPT" as UsageQuotaWindowEfficiency["windowLabel"],
      tokenEfficiency: estB,
    };
    const codexWin: UsageQuotaWindowEfficiency = {
      ...agyGemini,
      scopeTargetKey: "provider:codex-main" as UsageQuotaWindowEfficiency["scopeTargetKey"],
      driver: "codex" as UsageQuotaWindowEfficiency["driver"],
      windowId: "session" as UsageQuotaWindowEfficiency["windowId"],
    };
    const modelEntry: UsageQuotaModelEfficiency = {
      provider: "antigravity",
      model: "google/gemini-2.5-pro" as UsageQuotaModelEfficiency["model"],
      primary: {
        scopeTargetKey: agyGemini.scopeTargetKey,
        accountScopeKey: agyGemini.accountScopeKey,
        driver: agyGemini.driver,
        windowId: agyGemini.windowId,
        windowKind: "session",
        windowLabel: agyGemini.windowLabel,
        windowDurationMins: 300,
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 2_000_000,
          tokens: 10_000_000,
          percentUsed: 5,
          pureIntervals: 2,
          totalIntervals: 2,
        },
        poolEfficiency: estA,
      },
      otherWindows: [],
    };
    const map = new Map<EnvironmentId, { readonly history: UsageQuotaHistory | null }>([
      [
        env1,
        {
          history: {
            trackingSince: startIso,
            capacityStatus: "unavailable",
            generatedAt: endIso,
            scopes: [],
            cycles: [],
            snapshots: [],
            windowEfficiencies: [agyGemini, agyClaude, codexWin],
            modelEfficiencies: [modelEntry],
          },
        },
      ],
      [env2, { history: null }],
    ]);

    const agyWindows = selectProviderWindowEfficiencies("antigravity", map);
    expect(agyWindows).toHaveLength(2);
    expect(agyWindows.map((w) => w.entry.windowId)).toEqual(["gemini-pro", "3p-claude"]);

    const modelRes = selectModelTokenEfficiency("antigravity", "google/gemini-2.5-pro", map);
    expect(modelRes).toHaveLength(1);
    expect(modelRes[0]?.entry.primary.windowId).toBe("gemini-pro");
    expect(selectModelTokenEfficiency("codex", "google/gemini-2.5-pro", map)).toEqual([]);
  });

  it(`strictly enforces the 90% single-model purity threshold and zero proportional splitting across ${MODEL_ATTRIBUTION_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 7);
    const t0 = Date.UTC(2026, 10, 3, 10, 0, 0);

    const POOL_PAIRS: ReadonlyArray<{
      readonly scope: QuotaWindowScope;
      readonly targetModel: string;
      readonly competitorModel: string;
      readonly rateModelTarget?: string;
      readonly rateModelCompetitor?: string;
    }> = [
      {
        scope: scopeForDriverAndWindow("claudeAgent", "claude", "five_hour"),
        targetModel: "claude-sonnet-4-6",
        competitorModel: "claude-opus-4-6",
      },
      {
        scope: scopeForDriverAndWindow("codex", "codex", "session"),
        targetModel: "gpt-5.4",
        competitorModel: "gpt-5.3-codex",
      },
      {
        scope: scopeForDriverAndWindow("antigravity", "antigravity", "gemini-5h"),
        targetModel: "google/gemini-2.5-pro",
        competitorModel: "google/gemini-2.5-flash",
      },
      {
        scope: scopeForDriverAndWindow("antigravity", "antigravity", "3p-5h"),
        targetModel: "claude-sonnet-4-5",
        competitorModel: "gpt-5.4",
      },
      {
        scope: scopeForDriverAndWindow("cursor", "cursor", "autoPercentUsed"),
        targetModel: "auto",
        competitorModel: "composer-1.5",
      },
      {
        scope: scopeForDriverAndWindow("opencode", "opencode", "go_5h"),
        targetModel: "opencode-go/kimi-k2.5",
        competitorModel: "opencode-go/glm-5",
      },
    ];

    expect(QUOTA_MODEL_PURITY_THRESHOLD).toBe(0.9);

    for (let trial = 0; trial < MODEL_ATTRIBUTION_TRIALS; trial += 1) {
      const pair = rng.pick(POOL_PAIRS);
      expect(doesQuotaWindowMatchModel(pair.scope, pair.scope.provider, pair.targetModel)).toBe(
        true,
      );
      expect(doesQuotaWindowMatchModel(pair.scope, pair.scope.provider, pair.competitorModel)).toBe(
        true,
      );

      // Build mixed intervals strictly below 90% dominance (10%..89% share): MUST NEVER proportionally split!
      const mixedIntervals = rng.int(1, 5);
      const mixedSnapshots: QuotaSnapshotIntervalSample[] = [
        { cycleId: 1, accountScopeKey: "epoch-1", observedAtMs: t0, usedPercent: 0 },
      ];
      const mixedRecords: QuotaTokenRecordInput[] = [];
      let pct = 0;
      for (let i = 0; i < mixedIntervals; i += 1) {
        const delta = rng.int(2, 12);
        pct += delta;
        const start = t0 + i * 300_000;
        const end = start + 300_000;
        mixedSnapshots.push({
          cycleId: 1,
          accountScopeKey: "epoch-1",
          observedAtMs: end,
          usedPercent: pct,
        });
        const totalPool = rng.int(100_000, 2_000_000);
        // Strictly < 90% target share (between 10% and 89.9% inclusive integer floor).
        const maxBelow90 = Math.ceil(totalPool * 0.9) - 1;
        const targetTok = Math.max(
          1,
          rng.int(Math.floor(totalPool * 0.1), Math.max(1, maxBelow90)),
        );
        const otherTok = totalPool - targetTok;
        mixedRecords.push(
          {
            provider: pair.scope.provider,
            model: pair.targetModel,
            timestampMs: start + 1_000,
            tokens: targetTok,
          },
          {
            provider: pair.scope.provider,
            model: pair.competitorModel,
            timestampMs: start + 2_000,
            tokens: otherTok,
          },
        );
      }

      const mixedOnlyRes = computeModelQuotaTokenEfficiency({
        scope: pair.scope,
        model: pair.targetModel,
        snapshots: mixedSnapshots,
        records: mixedRecords,
      });
      expect(mixedOnlyRes).toEqual({ kind: "unavailable", reason: "mixed_usage" });

      // Exact boundary: adding one pure interval at >= 90% (including exact 90% = 9 * base vs 1 * base)
      // MUST attribute ONLY that pure interval's target tokens and deltaPp, ignoring mixedIntervals!
      const pureStart = t0 + mixedIntervals * 300_000;
      const pureEnd = pureStart + 300_000;
      const pureDelta = rng.int(2, 15);
      const unitBase = rng.int(10_000, 100_000);
      const exact90Target = unitBase * 9;
      const exact10Other = unitBase;
      const pureRes = computeModelQuotaTokenEfficiency({
        scope: pair.scope,
        model: pair.targetModel,
        snapshots: [
          ...mixedSnapshots,
          {
            cycleId: 1,
            accountScopeKey: "epoch-1",
            observedAtMs: pureEnd,
            usedPercent: pct + pureDelta,
          },
        ],
        records: [
          ...mixedRecords,
          {
            provider: pair.scope.provider,
            model: pair.targetModel,
            timestampMs: pureStart + 1_000,
            tokens: exact90Target,
          },
          {
            provider: pair.scope.provider,
            model: pair.competitorModel,
            timestampMs: pureStart + 2_000,
            tokens: exact10Other,
          },
        ],
      });
      expect(pureRes.kind).toBe("estimate");
      if (pureRes.kind === "estimate") {
        expect(pureRes.tokens).toBe(exact90Target);
        expect(pureRes.percentUsed).toBe(pureDelta);
        expect(pureRes.tokensPerPercent).toBe(exact90Target / pureDelta);
        expect(pureRes.pureIntervals).toBe(1);
        expect(pureRes.totalIntervals).toBe(mixedIntervals + 1);
      }
    }
  });

  it(`never emits NaN, Infinity, or negative numbers in computeModelQuotaTokenEfficiency across ${MODEL_SAFETY_TRIALS} randomized inputs`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 8);
    const t0 = Date.UTC(2026, 10, 4, 8, 0, 0);

    for (let trial = 0; trial < MODEL_SAFETY_TRIALS; trial += 1) {
      const scope = rng.pick(SCOPES);
      const targetSample = sampleModelForScope(rng, scope, true);
      const snapshotCount = rng.int(0, 8);
      const snapshots: QuotaSnapshotIntervalSample[] = [];
      for (let i = 0; i < snapshotCount; i += 1) {
        snapshots.push({
          cycleId: rng.pick([1, 1, 1, 2]),
          accountScopeKey: rng.pick(["epoch-1", "epoch-1", "epoch-2"]),
          observedAtMs: t0 + rng.int(0, 12) * 300_000,
          usedPercent: rng.pick([-5, 0, 0.4, rng.float() * 100, 100, 120, NaN]),
          resetsAtMs: rng.pick([null, t0 + 18_000_000, t0 + 18_600_000]),
        });
      }

      const recordCount = rng.int(0, 10);
      const records: QuotaTokenRecordInput[] = [];
      for (let i = 0; i < recordCount; i += 1) {
        const sample = sampleModelForScope(rng, scope, rng.bool(0.7));
        records.push({
          provider: sample.provider,
          model: rng.bool(0.7) ? targetSample.model : sample.model,
          ...(sample.rateModel !== undefined ? { rateModel: sample.rateModel } : {}),
          timestampMs: t0 + rng.int(-1, 13) * 300_000,
          tokens: rng.pick([0, -50, NaN, Infinity, rng.int(1, 5_000_000)]),
          tokensUnknown: rng.bool(0.1),
        });
      }

      const res = computeModelQuotaTokenEfficiency({
        scope,
        model: targetSample.model,
        snapshots,
        records,
        hasQuotaPool: rng.bool(0.9),
        accountMismatch: rng.bool(0.08),
        tokenRecordsMissing: rng.bool(0.08),
      });

      const formatted = formatQuotaModelTokenEfficiencyDisplay(res, "en-US");
      expect(formatted.tooltip).toBe(QUOTA_TOKEN_EFFICIENCY_TOOLTIP);
      expect(formatted.tooltip).not.toContain("\u2014");

      if (res.kind === "estimate") {
        expect(Number.isFinite(res.tokensPerPercent)).toBe(true);
        expect(res.tokensPerPercent).toBeGreaterThan(0);
        expect(Number.isFinite(res.tokens)).toBe(true);
        expect(res.tokens).toBeGreaterThan(0);
        expect(Number.isFinite(res.percentUsed)).toBe(true);
        expect(res.percentUsed).toBeGreaterThanOrEqual(QUOTA_MIN_PERCENT_USED);
        expect(res.tokensPerPercent).toBe(res.tokens / res.percentUsed);
        expect(res.pureIntervals).toBeGreaterThanOrEqual(1);
        expect(res.totalIntervals).toBeGreaterThanOrEqual(res.pureIntervals);
        expect(formatted.kind).toBe("estimate");
        if (formatted.kind === "estimate") {
          expect(formatted.text).not.toContain("NaN");
          expect(formatted.text).not.toContain("Infinity");
          expect(formatted.text).not.toContain("\u2014");
        }
      } else {
        expect(formatted.kind).toBe("unavailable");
        if (formatted.kind === "unavailable") {
          expect(formatted.reasonText.length).toBeGreaterThan(0);
          expect(formatted.reasonText).not.toContain("\u2014");
        }
      }
    }
  });

  it(`prorates subscription prices per window and never invents a price across ${SUBSCRIPTION_TRIALS} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED + 13);
    const plansByProvider: Readonly<Record<string, Readonly<Record<string, number>>>> = {
      antigravity: { Ultra: 250, Pro: 20 },
      codex: { Pro: 200, Plus: 20, Team: 30, Business: 30, Go: 8 },
      claude: { "Max 20x": 200, Max: 100, Pro: 20 },
      cursor: { Ultra: 200, "Pro+": 60, Pro: 20 },
    };
    const providerNames = Object.keys(plansByProvider);

    for (let trial = 0; trial < SUBSCRIPTION_TRIALS; trial += 1) {
      const provider = rng.pick(providerNames);
      const plans = plansByProvider[provider]!;
      const plan = rng.pick(Object.keys(plans));
      const overridePrice = rng.bool(0.25) ? rng.pick([0.01, 1, 20, 250, 100_000]) : undefined;
      const overrides = overridePrice === undefined ? {} : { [provider]: overridePrice };
      const resolved = resolveSubscriptionMonthlyPriceUsd({ provider, plan, overrides });
      expect(resolved).not.toBeNull();
      if (resolved === null) continue;
      if (overridePrice === undefined) {
        expect(resolved.source).toBe("auto");
        expect(resolved.monthlyUsd).toBe(plans[plan]);
      } else {
        expect(resolved.source).toBe("override");
        expect(resolved.monthlyUsd).toBe(overridePrice);
      }
      expect(Number.isFinite(resolved.monthlyUsd)).toBe(true);
      expect(resolved.monthlyUsd).toBeGreaterThan(0);

      // Unknown or free plans never fabricate a price.
      expect(resolveSubscriptionMonthlyPriceUsd({ provider, plan: "Free" })).toBeNull();
      expect(resolveSubscriptionMonthlyPriceUsd({ provider, plan: "" })).toBeNull();

      const windowKind = rng.pick(["weekly", "monthly", "session", "other"] as const);
      const windowDurationMins = rng.pick([300, 1_440, 10_080, 20_160, 43_200, null]);
      const percentUsed = rng.pick([0, 1, rng.float() * 100, 100, 120, NaN]);
      const scale = rng.pick(["per_1_percent", "per_100_percent"] as const);
      const usdToIdrRate = rng.pick([1, 16_500, 20_000, 30_000, 1_000_000]);
      const cost = computeSubscriptionWindowCost({
        monthlyUsd: resolved.monthlyUsd,
        windowKind,
        windowDurationMins,
        percentUsed,
        scale,
        usdToIdrRate,
      });
      const duration = windowDurationMins ?? 0;
      const isMonthly = windowKind === "monthly" || duration >= 25 * 24 * 60;
      const isWeekly =
        !isMonthly &&
        (windowKind === "weekly" || (duration >= 5 * 24 * 60 && duration < 25 * 24 * 60));
      if (!isMonthly && !isWeekly) {
        expect(cost).toBeNull();
        continue;
      }
      expect(cost).not.toBeNull();
      if (cost === null) continue;
      const budget = isMonthly ? resolved.monthlyUsd : resolved.monthlyUsd / 4;
      expect(cost.periodKind).toBe(isMonthly ? "monthly" : "weekly");
      expect(cost.windowBudgetUsd).toBeCloseTo(budget, 9);
      expect(cost.costUsdAtScale).toBeCloseTo(
        scale === "per_100_percent" ? budget : budget / 100,
        9,
      );
      expect(cost.costIdrAtScale).toBeCloseTo(cost.costUsdAtScale * usdToIdrRate, 6);
      const clamped = Number.isFinite(percentUsed) ? Math.max(0, Math.min(100, percentUsed)) : 0;
      expect(cost.spentUsd).toBeCloseTo(budget * (clamped / 100), 9);
      expect(cost.spentIdr).toBeCloseTo(cost.spentUsd * usdToIdrRate, 6);
      expect(cost.spentUsd).toBeGreaterThanOrEqual(0);
      expect(cost.spentUsd).toBeLessThanOrEqual(budget);
      for (const value of [
        cost.windowBudgetUsd,
        cost.costUsdAtScale,
        cost.costIdrAtScale,
        cost.spentUsd,
        cost.spentIdr,
      ]) {
        expect(Number.isFinite(value)).toBe(true);
      }
    }
  });
});
