// oxlint-disable effecttsgo/global-date -- Property tests verify deterministic UTC/IANA calendar instants across DST boundaries.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  USAGE_MERGE_COMPATIBLE_SINCE,
  type UsageBucket,
  type UsageDay,
  type UsageProviderKind,
  type UsageSource,
  type UsageSummary,
} from "@t3tools/contracts/usage";
import { describe, expect, it } from "vite-plus/test";

import {
  buildUsageComparisonSummary,
  cacheHitPercentFromTotals,
  computeComparisonWindows,
  computeMetricDelta,
  diffUsageDays,
  formatUsageDayInTimeZone,
  intersectHealthyEnvironments,
  localDayEndMs,
  localDayStartMs,
  shiftUsageDay,
  type ComparableEnvironmentInput,
  type UsageComparisonBaselineMode,
  type UsageComparisonPreset,
  type UsageComparisonTodayMode,
} from "./usageCompare.ts";
import { formatDeltaPercent, formatDeltaPoints, makeWindow } from "./usageFormat.ts";
import { mergeUsage, type EnvironmentUsage } from "./usageMerge.ts";

const PROPERTY_SEED = 0x5eed2026;
const WINDOW_TRIAL_COUNT = 500;
const DELTA_TRIAL_COUNT = 500;
const ENV_TRIAL_COUNT = 300;

const TEST_TIMEZONES = [
  "Asia/Jakarta",
  "America/New_York",
  "Europe/London",
  "Australia/Lord_Howe",
  "UTC",
] as const;

const PRESETS: readonly UsageComparisonPreset[] = ["today", "3d", "7d", "30d", "90d", "custom"];
const TODAY_MODES: readonly UsageComparisonTodayMode[] = ["elapsed", "full"];
const BASELINE_MODES: readonly UsageComparisonBaselineMode[] = [
  "previous",
  "sameWeekdays",
  "custom",
];

/** Deterministic 32-bit PRNG (Mulberry32) so failures reproduce cleanly from seed + trial index. */
function createSeededRng(seed: number) {
  let state = seed >>> 0;
  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextFloat: (): number => nextUint32() / 4_294_967_296,
    int: (min: number, maxInclusive: number): number =>
      min + (nextUint32() % (maxInclusive - min + 1)),
    pick: <T>(items: readonly T[]): T => items[nextUint32() % items.length]!,
    bool: (trueProbability = 0.5): boolean => nextUint32() / 4_294_967_296 < trueProbability,
  };
}

function makeTestBucket(overrides: Partial<UsageBucket> = {}): UsageBucket {
  return {
    day: "2026-08-07" as UsageDay,
    provider: "claude",
    model: "claude-sonnet-4-5",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 900,
      cacheCreationTokens: 0,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    costUsd: 5,
    cacheSavingsUsd: 1,
    costSource: "modelPriced",
    records: 2,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  };
}

function makeTestSource(overrides: {
  provider: UsageProviderKind;
  hostId: string;
  homePath: string;
  volumeId?: string;
  physicalSourceId?: string;
  status?: UsageSource["status"];
  distinctSessions?: number;
}): UsageSource {
  return {
    fingerprint: {
      hostId: overrides.hostId,
      provider: overrides.provider,
      resolvedHomePath: overrides.homePath,
      volumeId: overrides.volumeId ?? `vol-${overrides.hostId}`,
      ...(overrides.physicalSourceId === undefined
        ? {}
        : { physicalSourceId: overrides.physicalSourceId }),
    },
    status: overrides.status ?? "ok",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: 0,
    distinctSessions: overrides.distinctSessions ?? 1,
    message: null,
  };
}

function makeTestSummary(
  buckets: readonly UsageBucket[],
  sources: readonly UsageSource[],
  contractVersion: UsageSummary["contractVersion"] = USAGE_CONTRACT_VERSION,
  readAt = "2026-08-07T12:00:00.000Z",
): UsageSummary {
  return {
    contractVersion,
    readAt,
    timeZone: "UTC",
    sinceDay: "2026-08-01" as UsageDay,
    untilDay: "2026-08-31" as UsageDay,
    buckets,
    sources,
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 10 },
    scanDurationMs: 1,
  };
}

describe(`usageCompare generative properties (seed=0x${PROPERTY_SEED.toString(16)})`, () => {
  it(`proves sinceDay <= untilDay and 26h hourly bounds across ${WINDOW_TRIAL_COUNT} randomized TZ/date/preset cases`, () => {
    const rng = createSeededRng(PROPERTY_SEED);
    const baseMs = Date.UTC(2025, 0, 1, 0, 0, 0);
    const spanMs = 3 * 365 * 86_400_000;

    for (let trial = 0; trial < WINDOW_TRIAL_COUNT; trial += 1) {
      const timeZone = rng.pick(TEST_TIMEZONES);
      const nowMs = baseMs + Math.floor(rng.nextFloat() * spanMs);
      const preset = rng.pick(PRESETS);
      const todayMode = rng.pick(TODAY_MODES);
      const completedDaysOnly = rng.bool();
      const baselineMode = rng.pick(BASELINE_MODES);

      const anchorDay = formatUsageDayInTimeZone(nowMs, timeZone);
      const offsetA1 = -rng.int(0, 120);
      const offsetA2 = -rng.int(0, 120);
      const offsetB1 = -rng.int(1, 240);
      const offsetB2 = -rng.int(1, 240);
      const customRange = {
        sinceDay: shiftUsageDay(anchorDay, offsetA1),
        untilDay: shiftUsageDay(anchorDay, offsetA2),
      };
      const customBaseline = {
        sinceDay: shiftUsageDay(anchorDay, offsetB1),
        untilDay: shiftUsageDay(anchorDay, offsetB2),
      };

      const result = computeComparisonWindows(
        {
          preset,
          todayMode,
          completedDaysOnly,
          customRange,
          baselineMode,
          customBaseline,
        },
        nowMs,
        timeZone,
      );

      const ctx = `trial=${trial} tz=${timeZone} now=${new Date(nowMs).toISOString()} preset=${preset}`;
      expect(result.current.sinceDay <= result.current.untilDay, ctx).toBe(true);
      expect(result.baseline.sinceDay <= result.baseline.untilDay, ctx).toBe(true);
      expect(result.current.input.sinceDay <= result.current.input.untilDay, ctx).toBe(true);
      expect(result.baseline.input.sinceDay <= result.baseline.input.untilDay, ctx).toBe(true);
      expect(result.isUnequalSpan, ctx).toBe(result.spanDaysA !== result.spanDaysB);

      if (preset === "today" && !result.tooEarly) {
        const diffA = result.current.untilTimeMs - result.current.sinceTimeMs;
        const diffB = result.baseline.untilTimeMs - result.baseline.sinceTimeMs;
        expect(diffA, `current diff (${ctx})`).toBeGreaterThan(0);
        expect(diffA, `current cap (${ctx})`).toBeLessThanOrEqual(26 * 3_600_000);
        expect(diffB, `baseline diff (${ctx})`).toBeGreaterThan(0);
        expect(diffB, `baseline cap (${ctx})`).toBeLessThanOrEqual(26 * 3_600_000);
      }

      if (preset === "custom" && baselineMode === "custom") {
        const expectedSpanA = diffUsageDays(result.current.sinceDay, result.current.untilDay) + 1;
        const expectedSpanB = diffUsageDays(result.baseline.sinceDay, result.baseline.untilDay) + 1;
        expect(result.spanDaysA, ctx).toBe(expectedSpanA);
        expect(result.spanDaysB, ctx).toBe(expectedSpanB);
        expect(result.isUnequalSpan, ctx).toBe(expectedSpanA !== expectedSpanB);
      }
    }
  });

  it("satisfies exact DST transition and sub-minute boundaries in America/New_York, Europe/London, and Australia/Lord_Howe", () => {
    const ny = "America/New_York";

    // Exact day lengths across 2026 NY DST transitions.
    expect(
      localDayEndMs("2026-03-08" as UsageDay, ny) - localDayStartMs("2026-03-08" as UsageDay, ny),
    ).toBe(23 * 3_600_000);
    expect(
      localDayEndMs("2026-03-09" as UsageDay, ny) - localDayStartMs("2026-03-09" as UsageDay, ny),
    ).toBe(24 * 3_600_000);
    expect(
      localDayEndMs("2026-11-01" as UsageDay, ny) - localDayStartMs("2026-11-01" as UsageDay, ny),
    ).toBe(25 * 3_600_000);
    expect(
      localDayEndMs("2026-11-02" as UsageDay, ny) - localDayStartMs("2026-11-02" as UsageDay, ny),
    ).toBe(24 * 3_600_000);

    // Sub-minute boundaries: 00:00:00.500 -> tooEarly=true; 00:00:20 -> tooEarly=false and valid 20s window.
    const dayStart = localDayStartMs("2026-03-09" as UsageDay, ny);
    const tooEarlyResult = computeComparisonWindows({ preset: "today" }, dayStart + 500, ny);
    expect(tooEarlyResult.tooEarly).toBe(true);
    expect(tooEarlyResult.current.sinceDay).toBe("2026-03-09");
    expect(tooEarlyResult.current.untilDay).toBe("2026-03-09");
    expect(tooEarlyResult.baseline.sinceDay).toBe("2026-03-08");
    expect(tooEarlyResult.baseline.untilDay).toBe("2026-03-08");

    const twentySecResult = computeComparisonWindows({ preset: "today" }, dayStart + 20_000, ny);
    expect(twentySecResult.tooEarly).toBe(false);
    expect(twentySecResult.current.untilTimeMs - twentySecResult.current.sinceTimeMs).toBe(20_000);
    expect(twentySecResult.baseline.untilTimeMs - twentySecResult.baseline.sinceTimeMs).toBe(
      20_000,
    );
    expect(twentySecResult.current.sinceDay <= twentySecResult.current.untilDay).toBe(true);
    expect(twentySecResult.baseline.sinceDay <= twentySecResult.baseline.untilDay).toBe(true);

    // Spring-forward day (2026-03-08, 23h) in full and elapsed modes.
    const springForwardMidday = Date.parse("2026-03-08T17:00:00.000Z"); // 13:00 EDT (12h elapsed since 05:00Z)
    const springElapsed = computeComparisonWindows({ preset: "today" }, springForwardMidday, ny);
    expect(springElapsed.tooEarly).toBe(false);
    expect(springElapsed.current.durationMs).toBe(12 * 3_600_000);
    expect(springElapsed.baseline.durationMs).toBe(12 * 3_600_000);
    expect(springElapsed.dstNote).not.toBeNull();

    const springFull = computeComparisonWindows(
      { preset: "today", todayMode: "full" },
      springForwardMidday,
      ny,
    );
    expect(springFull.current.durationMs).toBe(23 * 3_600_000);
    expect(springFull.baseline.durationMs).toBe(24 * 3_600_000);

    // Day after spring-forward (2026-03-09 at 23:30 EDT): yesterday was 23h so baseline clamps cleanly to midnight without sinceDay > untilDay.
    const dayAfterSpring = Date.parse("2026-03-10T03:30:00.000Z"); // 2026-03-09 23:30 EDT (23.5h elapsed)
    const clampedDayAfterSpring = computeComparisonWindows({ preset: "today" }, dayAfterSpring, ny);
    expect(clampedDayAfterSpring.tooEarly).toBe(false);
    expect(clampedDayAfterSpring.current.durationMs).toBe(23.5 * 3_600_000);
    expect(clampedDayAfterSpring.baseline.durationMs).toBe(23 * 3_600_000);
    expect(clampedDayAfterSpring.baseline.sinceDay).toBe("2026-03-08");
    expect(clampedDayAfterSpring.baseline.untilDay).toBe("2026-03-08");
    expect(clampedDayAfterSpring.baseline.sinceDay <= clampedDayAfterSpring.baseline.untilDay).toBe(
      true,
    );
    expect(clampedDayAfterSpring.dstNote).toContain("stops at midnight");

    // Fall-back day (2026-11-01, 25h): at 01:30 EDT (1.5h), 01:30 EST (2.5h), and 23:30 EST (24.5h <= 26h).
    const fallBack0130Edt = Date.parse("2026-11-01T05:30:00.000Z"); // 01:30 EDT
    const res0130Edt = computeComparisonWindows({ preset: "today" }, fallBack0130Edt, ny);
    expect(res0130Edt.current.durationMs).toBe(1.5 * 3_600_000);
    expect(res0130Edt.baseline.durationMs).toBe(1.5 * 3_600_000);

    const fallBack0130Est = Date.parse("2026-11-01T06:30:00.000Z"); // repeated 01:30 EST
    const res0130Est = computeComparisonWindows({ preset: "today" }, fallBack0130Est, ny);
    expect(res0130Est.current.durationMs).toBe(2.5 * 3_600_000);
    expect(res0130Est.baseline.durationMs).toBe(2.5 * 3_600_000);

    const fallBack2330Est = Date.parse("2026-11-02T04:30:00.000Z"); // 23:30 EST (24.5h elapsed)
    const res2330Est = computeComparisonWindows({ preset: "today" }, fallBack2330Est, ny);
    expect(res2330Est.tooEarly).toBe(false);
    expect(res2330Est.current.sinceDay).toBe("2026-11-01");
    expect(res2330Est.current.untilDay).toBe("2026-11-01");
    expect(res2330Est.current.durationMs).toBe(24.5 * 3_600_000);
    expect(res2330Est.current.durationMs).toBeLessThanOrEqual(26 * 3_600_000);
    expect(res2330Est.baseline.durationMs).toBe(24 * 3_600_000);
    expect(res2330Est.baseline.untilDay).toBe("2026-10-31");
    expect(res2330Est.dstNote).not.toBeNull();

    // Day after fall-back (2026-11-02): at 01:30 EST (1.5h) and 23:30 EST (23.5h vs first 23.5h of 25h 11-01).
    const dayAfterFall0130 = Date.parse("2026-11-02T06:30:00.000Z");
    const resAfterFall0130 = computeComparisonWindows({ preset: "today" }, dayAfterFall0130, ny);
    expect(resAfterFall0130.current.durationMs).toBe(1.5 * 3_600_000);
    expect(resAfterFall0130.baseline.durationMs).toBe(1.5 * 3_600_000);
    expect(resAfterFall0130.baseline.untilTimeMs).toBe(Date.parse("2026-11-01T05:30:00.000Z"));
    expect(resAfterFall0130.dstNote).not.toBeNull();

    const dayAfterFall2330 = Date.parse("2026-11-03T04:30:00.000Z");
    const resAfterFall2330 = computeComparisonWindows({ preset: "today" }, dayAfterFall2330, ny);
    expect(resAfterFall2330.current.durationMs).toBe(23.5 * 3_600_000);
    expect(resAfterFall2330.baseline.durationMs).toBe(23.5 * 3_600_000);
    // Stops at 22:30 EST on 2026-11-01 (omitting the 25th hour up to 05:00Z).
    expect(resAfterFall2330.baseline.untilTimeMs).toBe(Date.parse("2026-11-02T03:30:00.000Z"));
    expect(resAfterFall2330.baseline.sinceDay).toBe("2026-11-01");
    expect(resAfterFall2330.baseline.untilDay).toBe("2026-11-01");
    expect(resAfterFall2330.dstNote).not.toBeNull();

    // Australia/Lord_Howe 30-minute DST jumps and Europe/London 23h/25h transitions.
    expect(
      localDayEndMs("2026-04-05" as UsageDay, "Australia/Lord_Howe") -
        localDayStartMs("2026-04-05" as UsageDay, "Australia/Lord_Howe"),
    ).toBe(24.5 * 3_600_000);
    expect(
      localDayEndMs("2026-10-04" as UsageDay, "Australia/Lord_Howe") -
        localDayStartMs("2026-10-04" as UsageDay, "Australia/Lord_Howe"),
    ).toBe(23.5 * 3_600_000);
    expect(
      localDayEndMs("2026-03-29" as UsageDay, "Europe/London") -
        localDayStartMs("2026-03-29" as UsageDay, "Europe/London"),
    ).toBe(23 * 3_600_000);
    expect(
      localDayEndMs("2026-10-25" as UsageDay, "Europe/London") -
        localDayStartMs("2026-10-25" as UsageDay, "Europe/London"),
    ).toBe(25 * 3_600_000);

    // Invalid timezone degrades cleanly to UTC without throwing.
    const invalidTzResult = computeComparisonWindows(
      { preset: "7d" },
      Date.parse("2026-08-15T10:15:30.000Z"),
      "Invalid/Nonexistent_Zone",
    );
    expect(invalidTzResult.timeZone).toBe("UTC");
    expect(invalidTzResult.current.sinceDay <= invalidTzResult.current.untilDay).toBe(true);

    // makeWindow floorToMinute: false preserves sub-minute precision.
    const unfloored = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour", {
      floorToMinute: false,
    });
    expect(unfloored.untilTime).toBe("2026-08-11T12:37:42.123Z");
  });

  it(`proves zero-baseline, missing/unpriced, pp, and unequal-span invariants across ${DELTA_TRIAL_COUNT} randomized metric trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED ^ 0x12345);
    const kinds = ["currency", "tokens", "count", "percent"] as const;

    for (let trial = 0; trial < DELTA_TRIAL_COUNT; trial += 1) {
      const spanDaysA = rng.int(1, 30);
      const spanDaysB = rng.bool(0.5) ? spanDaysA : rng.int(1, 30);
      const unequal = spanDaysA !== spanDaysB;
      const kind = rng.pick(kinds);
      const ctx = `trial=${trial} kind=${kind} spans=${spanDaysA}v${spanDaysB}`;

      // 1) 0 -> +X never produces NaN, Infinity, or 100%.
      if (kind !== "percent") {
        const positiveCurrent = Math.max(0.01, rng.nextFloat() * 10_000);
        const zeroToPos = computeMetricDelta(positiveCurrent, 0, kind, { spanDaysA, spanDaysB });
        expect(zeroToPos.state, ctx).toBe("new");
        expect(zeroToPos.pct, ctx).toBeNull();
        expect(zeroToPos.dailyAvgPct, ctx).toBeNull();
        expect(Number.isFinite(zeroToPos.delta), ctx).toBe(true);
        expect(formatDeltaPercent(zeroToPos.pct, { state: zeroToPos.state }), ctx).toBe("New");

        // 2) 0 -> 0 never produces NaN.
        const zeroToZero = computeMetricDelta(0, 0, kind, { spanDaysA, spanDaysB });
        expect(zeroToZero.state, ctx).toBe("zero");
        expect(zeroToZero.delta, ctx).toBe(0);
        expect(
          formatDeltaPercent(unequal ? zeroToZero.dailyAvgPct : zeroToZero.pct, {
            state: zeroToZero.state,
          }),
        ).toBe("0%");
        if (unequal) {
          expect(zeroToZero.pct, ctx).toBeNull();
          expect(zeroToZero.dailyAvgPct, ctx).toBe(0);
        } else {
          expect(zeroToZero.pct, ctx).toBe(0);
          expect(zeroToZero.dailyAvgPct, ctx).toBeNull();
        }
      } else {
        // 3) Percent metrics always compute pp, never relative pct.
        const curPct = rng.nextFloat() * 100;
        const basePct = rng.nextFloat() * 100;
        const pctDelta = computeMetricDelta(curPct, basePct, "percent", { spanDaysA, spanDaysB });
        expect(pctDelta.pct, ctx).toBeNull();
        expect(pctDelta.dailyAvgPct, ctx).toBeNull();
        expect(pctDelta.suppressRawTotalPct, ctx).toBe(false);
        expect(pctDelta.pp, ctx).toBeCloseTo(curPct - basePct, 10);
        const formatted = formatDeltaPoints(pctDelta.pp, { state: pctDelta.state });
        expect(formatted.endsWith(" pp"), ctx).toBe(true);
        expect(formatted, ctx).not.toContain("NaN");
      }

      // 4) Missing / unavailable / unpriced never coerce to 0.
      const sampleVal = Math.max(1, rng.nextFloat() * 500);
      for (const missingDelta of [
        computeMetricDelta(sampleVal, null, kind, { spanDaysA, spanDaysB }),
        computeMetricDelta(sampleVal, undefined, kind, { spanDaysA, spanDaysB }),
        computeMetricDelta(null, sampleVal, kind, { spanDaysA, spanDaysB }),
        computeMetricDelta(sampleVal, Number.NaN, kind, { spanDaysA, spanDaysB }),
        computeMetricDelta(sampleVal, 0, kind, { spanDaysA, spanDaysB, unavailable: true }),
      ]) {
        expect(missingDelta.state, ctx).toBe("unavailable");
        expect(missingDelta.pct, ctx).toBeNull();
        expect(missingDelta.pp, ctx).toBeNull();
        expect(missingDelta.delta, ctx).toBeNull();
        expect(missingDelta.dailyAvgPct, ctx).toBeNull();
        expect(formatDeltaPercent(missingDelta.pct, { state: missingDelta.state }), ctx).toBe("—");
      }

      const unpricedDelta = computeMetricDelta(sampleVal, 0, "currency", {
        spanDaysA,
        spanDaysB,
        baselineUnpriced: true,
      });
      expect(unpricedDelta.state, ctx).toBe("unpriced");
      expect(unpricedDelta.baseline, ctx).toBeNull();
      expect(unpricedDelta.delta, ctx).toBeNull();
      expect(unpricedDelta.pct, ctx).toBeNull();
      expect(unpricedDelta.mixedUnpricedWarning, ctx).toBe(true);

      // 5) Unequal spans suppress raw-total % and normalize daily averages.
      if (kind !== "percent") {
        const curVal = Math.max(1, rng.nextFloat() * 1_000);
        const baseVal = Math.max(1, rng.nextFloat() * 1_000);
        const metricDelta = computeMetricDelta(curVal, baseVal, kind, { spanDaysA, spanDaysB });
        expect(metricDelta.suppressRawTotalPct, ctx).toBe(unequal);
        expect(metricDelta.dailyAvgCurrent, ctx).toBeCloseTo(curVal / spanDaysA, 10);
        expect(metricDelta.dailyAvgBaseline, ctx).toBeCloseTo(baseVal / spanDaysB, 10);
        if (unequal) {
          expect(metricDelta.pct, ctx).toBeNull();
          const expectedDailyPct =
            ((curVal / spanDaysA - baseVal / spanDaysB) / (baseVal / spanDaysB)) * 100;
          expect(metricDelta.dailyAvgPct, ctx).toBeCloseTo(expectedDailyPct, 8);
        } else {
          expect(metricDelta.dailyAvgPct, ctx).toBeNull();
          expect(metricDelta.pct, ctx).toBeCloseTo(((curVal - baseVal) / baseVal) * 100, 8);
        }
      }
    }
  });

  it(`proves intersectHealthyEnvironments symmetry and sourceIdentity preservation across ${ENV_TRIAL_COUNT} trials`, () => {
    const rng = createSeededRng(PROPERTY_SEED ^ 0xabcdef);
    const pool = ["env-1", "env-2", "env-3", "env-4", "env-5", "env-6"] as const;

    const buildRandomEnvList = (): ComparableEnvironmentInput[] => {
      const list: ComparableEnvironmentInput[] = [];
      for (const rawId of pool) {
        if (!rng.bool(0.75)) continue;
        const environmentId = rawId as EnvironmentId;
        const mode = rng.int(0, 6);
        switch (mode) {
          case 0:
          case 1:
          case 2:
            list.push({
              environmentId,
              healthy: true,
              loading: false,
              error: null,
              summary: makeTestSummary(
                [makeTestBucket()],
                [
                  makeTestSource({
                    provider: "claude",
                    hostId: rawId,
                    homePath: `/home/${rawId}/.claude`,
                  }),
                ],
              ),
            });
            break;
          case 3:
            list.push({
              environmentId,
              healthy: false,
              summary: makeTestSummary([], []),
            });
            break;
          case 4:
            list.push({
              environmentId,
              healthy: true,
              error: "connection refused",
              summary: null,
            });
            break;
          case 5:
            list.push({
              environmentId,
              healthy: true,
              summary: makeTestSummary(
                [],
                [],
                (USAGE_MERGE_COMPATIBLE_SINCE - 1) as UsageSummary["contractVersion"],
              ),
            });
            break;
          default:
            list.push({
              environmentId,
              healthy: true,
              summary: makeTestSummary(
                [],
                [
                  makeTestSource({
                    provider: "codex",
                    hostId: rawId,
                    homePath: `/home/${rawId}/.codex`,
                    status: "failed",
                  }),
                ],
              ),
            });
            break;
        }
      }
      // Shuffle deterministically.
      for (let i = list.length - 1; i > 0; i -= 1) {
        const j = rng.int(0, i);
        const tmp = list[i]!;
        list[i] = list[j]!;
        list[j] = tmp;
      }
      return list;
    };

    for (let trial = 0; trial < ENV_TRIAL_COUNT; trial += 1) {
      const envsA = buildRandomEnvList();
      const envsB = buildRandomEnvList();

      const ab = intersectHealthyEnvironments(envsA, envsB);
      const ba = intersectHealthyEnvironments(envsB, envsA);

      const ctx = `trial=${trial}`;
      expect(new Set(ab.comparableIds), ctx).toEqual(new Set(ba.comparableIds));
      expect(ab.comparableIdSet, ctx).toEqual(ba.comparableIdSet);
      expect(new Set(ab.excludedIds), ctx).toEqual(new Set(ba.excludedIds));
      expect(new Set(ab.excludedFromA), ctx).toEqual(new Set(ba.excludedFromB));
      expect(new Set(ab.excludedFromB), ctx).toEqual(new Set(ba.excludedFromA));
      expect(ab.hasExcluded, ctx).toBe(ba.hasExcluded);
      expect(ab.hasExcluded, ctx).toBe(ab.excludedIds.length > 0);
      for (const id of ab.comparableIds) {
        expect(ab.excludedIds, ctx).not.toContain(id);
      }
      expect(ab.comparableA.map((e) => e.environmentId)).toEqual(ab.comparableIds);
      expect(new Set(ab.comparableB.map((e) => e.environmentId))).toEqual(ab.comparableIdSet);
    }

    // Verify sourceIdentity deduplication across Windows + WSL physicalSourceId after intersection.
    const sharedPhysical = "phys-ntfs-shared-1";
    const winSourceA = makeTestSource({
      provider: "claude",
      hostId: "win-host",
      homePath: "C:\\Users\\user\\.claude",
      volumeId: "vol-win",
      physicalSourceId: sharedPhysical,
    });
    const wslSourceA = makeTestSource({
      provider: "claude",
      hostId: "wsl-host",
      homePath: "/mnt/c/Users/user/.claude",
      volumeId: "vol-wsl",
      physicalSourceId: sharedPhysical,
    });

    const envWinA: EnvironmentUsage = {
      environmentId: "win" as EnvironmentId,
      label: "Windows",
      summary: makeTestSummary([makeTestBucket({ costUsd: 12 })], [winSourceA]),
    };
    const envWslA: EnvironmentUsage = {
      environmentId: "wsl" as EnvironmentId,
      label: "WSL",
      summary: makeTestSummary([makeTestBucket({ costUsd: 12 })], [wslSourceA]),
    };
    const envWinB: EnvironmentUsage = {
      environmentId: "win" as EnvironmentId,
      label: "Windows",
      summary: makeTestSummary([makeTestBucket({ costUsd: 8 })], [winSourceA]),
    };
    const envWslB: EnvironmentUsage = {
      environmentId: "wsl" as EnvironmentId,
      label: "WSL",
      summary: makeTestSummary([makeTestBucket({ costUsd: 8 })], [wslSourceA]),
    };

    const bothHealthy = intersectHealthyEnvironments([envWinA, envWslA], [envWinB, envWslB]);
    expect(bothHealthy.comparableIds).toEqual(["win", "wsl"]);
    const mergedA = mergeUsage(bothHealthy.comparableA, USAGE_CONTRACT_VERSION);
    const mergedB = mergeUsage(bothHealthy.comparableB, USAGE_CONTRACT_VERSION);
    expect(mergedA.costUsd).toBe(12);
    expect(mergedB.costUsd).toBe(8);
    expect(mergedA.duplicateSources).toHaveLength(1);
    expect(mergedB.duplicateSources).toHaveLength(1);

    // When WSL goes offline in B, intersection excludes WSL from both sides while keeping Windows intact.
    const wslOfflineB = intersectHealthyEnvironments(
      [envWinA, envWslA],
      [
        envWinB,
        {
          environmentId: "wsl" as EnvironmentId,
          label: "WSL",
          healthy: false,
          error: "offline",
          summary: null,
        },
      ],
    );
    expect(wslOfflineB.comparableIds).toEqual(["win"]);
    expect(wslOfflineB.excludedIds).toEqual(["wsl"]);
    const narrowedComparableB = wslOfflineB.comparableB.filter(
      (entry): entry is EnvironmentUsage => entry.summary !== null,
    );
    expect(narrowedComparableB).toHaveLength(1);
    expect(mergeUsage(wslOfflineB.comparableA, USAGE_CONTRACT_VERSION).costUsd).toBe(12);
    expect(mergeUsage(narrowedComparableB, USAGE_CONTRACT_VERSION).costUsd).toBe(8);
  });

  it("buildUsageComparisonSummary keeps missing-baseline providers as New and unpriced providers as unpriced", () => {
    const windows = computeComparisonWindows(
      { preset: "7d" },
      Date.parse("2026-08-20T12:00:00.000Z"),
      "UTC",
    );
    const current = mergeUsage(
      [
        {
          environmentId: "local" as EnvironmentId,
          label: "Local",
          summary: makeTestSummary(
            [
              makeTestBucket({ provider: "claude", model: "claude-sonnet-4-5", costUsd: 20 }),
              makeTestBucket({
                provider: "codex",
                model: "gpt-5.6-unpriced",
                costUsd: 0,
                costSource: "unpriced",
                records: 3,
                unpricedRecords: 3,
              }),
            ],
            [
              makeTestSource({ provider: "claude", hostId: "local", homePath: "/a" }),
              makeTestSource({ provider: "codex", hostId: "local", homePath: "/b" }),
            ],
          ),
        },
      ],
      USAGE_CONTRACT_VERSION,
    );
    const baseline = mergeUsage(
      [
        {
          environmentId: "local" as EnvironmentId,
          label: "Local",
          summary: makeTestSummary([], []),
        },
      ],
      USAGE_CONTRACT_VERSION,
    );

    const summary = buildUsageComparisonSummary(current, baseline, windows);
    expect(summary.costUsd.state).toBe("new");
    expect(summary.costUsd.pct).toBeNull();
    expect(summary.cacheHitRatePercent.state).toBe("unavailable");
    expect(summary.cacheHitRatePercent.pp).toBeNull();
    expect(cacheHitPercentFromTotals(baseline)).toBeNull();

    const claude = summary.providers.find((p) => p.provider === "claude");
    const codex = summary.providers.find((p) => p.provider === "codex");
    expect(claude?.cost.state).toBe("new");
    expect(codex?.cost.state).toBe("unpriced");
    expect(summary.mixedUnpricedWarning).toBe(true);
  });
});
