// oxlint-disable effecttsgo/global-date -- Calendar comparison boundaries require explicit Intl wall-clock resolution.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  USAGE_MERGE_COMPATIBLE_SINCE,
  UsageDay,
  type UsageProviderKind,
  type UsageReportingKind,
  type UsageResolution,
  type UsageReportingSource,
  type UsageSummaryInput,
  type UsageTokenTotals,
} from "@t3tools/contracts/usage";

import type { UsageDeltaState } from "./usageFormat.ts";
import type { ModelTotals, ProviderTotals, MergedUsage } from "./usageMerge.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_SUBSECOND_WINDOW_MS = 1_000;
const PARTS_CACHE_LIMIT = 4_096;

export type UsageComparisonPreset = "today" | "3d" | "7d" | "30d" | "90d" | "custom";
export type UsageComparisonTodayMode = "elapsed" | "full";
export type UsageComparisonBaselineMode = "previous" | "sameWeekdays" | "custom";
export type UsageComparisonMetricKind = "currency" | "tokens" | "count" | "percent";

export interface UsageDayRange {
  readonly sinceDay: UsageDay;
  readonly untilDay: UsageDay;
}

export interface UsageComparisonSpec {
  readonly preset: UsageComparisonPreset;
  readonly todayMode?: UsageComparisonTodayMode;
  readonly completedDaysOnly?: boolean;
  readonly customRange?: UsageDayRange;
  readonly baselineMode?: UsageComparisonBaselineMode;
  readonly customBaseline?: UsageDayRange;
}

export interface UsageComparisonWindow {
  readonly sinceDay: UsageDay;
  readonly untilDay: UsageDay;
  readonly timeZone: string;
  readonly resolution: UsageResolution;
  readonly sinceTimeMs: number;
  readonly untilTimeMs: number;
  readonly durationMs: number;
  readonly spanDays: number;
  readonly input: UsageSummaryInput;
}

export interface UsageComparisonWindowsResult {
  readonly timeZone: string;
  readonly preset: UsageComparisonPreset;
  readonly todayMode: UsageComparisonTodayMode;
  readonly completedDaysOnly: boolean;
  readonly baselineMode: UsageComparisonBaselineMode;
  readonly current: UsageComparisonWindow;
  readonly baseline: UsageComparisonWindow;
  readonly spanDaysA: number;
  readonly spanDaysB: number;
  readonly isUnequalSpan: boolean;
  readonly tooEarly: boolean;
  readonly earlyWindowLabel: string | null;
  readonly todayInProgress: boolean;
  readonly dstNote: string | null;
}

export interface UsageMetricDeltaOptions {
  readonly spanDaysA?: number;
  readonly spanDaysB?: number;
  readonly isUnequalSpan?: boolean;
  readonly currentUnpriced?: boolean;
  readonly baselineUnpriced?: boolean;
  readonly unpricedShareA?: number;
  readonly unpricedShareB?: number;
  readonly unavailable?: boolean;
}

export interface UsageMetricDelta {
  readonly kind: UsageComparisonMetricKind;
  readonly state: UsageDeltaState;
  readonly current: number | null;
  readonly baseline: number | null;
  readonly delta: number | null;
  readonly pct: number | null;
  readonly pp: number | null;
  readonly dailyAvgCurrent: number | null;
  readonly dailyAvgBaseline: number | null;
  readonly dailyAvgDelta: number | null;
  readonly dailyAvgPct: number | null;
  readonly suppressRawTotalPct: boolean;
  readonly mixedUnpricedWarning: boolean;
  readonly unpricedShareA: number;
  readonly unpricedShareB: number;
}

export interface ComparableEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly healthy?: boolean;
  readonly loading?: boolean;
  readonly error?: unknown;
  readonly summary?: {
    readonly contractVersion: number;
    readonly sources: readonly UsageReportingSource[];
  } | null;
}

export interface EnvironmentIntersectionResult<
  A extends ComparableEnvironmentInput = ComparableEnvironmentInput,
  B extends ComparableEnvironmentInput = ComparableEnvironmentInput,
> {
  readonly comparableIds: readonly EnvironmentId[];
  readonly comparableIdSet: ReadonlySet<EnvironmentId>;
  readonly excludedIds: readonly EnvironmentId[];
  readonly excludedFromA: readonly EnvironmentId[];
  readonly excludedFromB: readonly EnvironmentId[];
  readonly comparableA: readonly A[];
  readonly comparableB: readonly B[];
  readonly hasExcluded: boolean;
}

export interface UsageProviderDelta<K extends UsageReportingKind = UsageProviderKind> {
  readonly provider: K;
  readonly cost: UsageMetricDelta;
  readonly tokens: UsageMetricDelta;
  readonly records: UsageMetricDelta;
  readonly sessions: UsageMetricDelta;
  readonly current: ProviderTotals<K> | null;
  readonly baseline: ProviderTotals<K> | null;
}

export interface UsageModelDelta<K extends UsageReportingKind = UsageProviderKind> {
  readonly key: string;
  readonly provider: K;
  readonly model: string;
  readonly cost: UsageMetricDelta;
  readonly tokens: UsageMetricDelta;
  readonly records: UsageMetricDelta;
  readonly current: ModelTotals<K> | null;
  readonly baseline: ModelTotals<K> | null;
}

export interface UsageComparisonSummary<K extends UsageReportingKind = UsageProviderKind> {
  readonly windows: UsageComparisonWindowsResult;
  readonly costUsd: UsageMetricDelta;
  readonly totalTokens: UsageMetricDelta;
  readonly uncachedInputTokens: UsageMetricDelta;
  readonly cachedInputTokens: UsageMetricDelta;
  readonly cacheCreationTokens: UsageMetricDelta;
  readonly outputTokens: UsageMetricDelta;
  readonly reasoningTokens: UsageMetricDelta;
  readonly records: UsageMetricDelta;
  readonly sessions: UsageMetricDelta;
  readonly cacheHitRatePercent: UsageMetricDelta;
  readonly cacheSavingsUsd: UsageMetricDelta;
  readonly mixedUnpricedWarning: boolean;
  readonly providers: readonly UsageProviderDelta<K>[];
  readonly models: readonly UsageModelDelta<K>[];
}

const dayFormatterCache = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();
const dayStartCache = new Map<string, number>();

function resolveValidTimeZone(timeZone: string): string {
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(["en-CA"]).length >= 0 &&
      new Intl.DateTimeFormat("en-CA", { timeZone }).resolvedOptions().timeZone !== undefined
      ? timeZone
      : "UTC";
  } catch {
    return "UTC";
  }
}

function getDayFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dayFormatterCache.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function getDateTimePartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dateTimeFormatterCache.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    dateTimeFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function zonedWallUtcSeconds(
  epochMs: number,
  formatter: Intl.DateTimeFormat,
): {
  readonly day: string;
  readonly wallUtcMs: number;
} {
  const parts = formatter.formatToParts(new Date(epochMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number.parseInt(part.value, 10);
        break;
      case "month":
        month = Number.parseInt(part.value, 10);
        break;
      case "day":
        day = Number.parseInt(part.value, 10);
        break;
      case "hour":
        hour = Number.parseInt(part.value, 10) % 24;
        break;
      case "minute":
        minute = Number.parseInt(part.value, 10);
        break;
      case "second":
        second = Number.parseInt(part.value, 10);
        break;
    }
  }
  const isoDay = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return {
    day: isoDay,
    wallUtcMs: Date.UTC(year, month - 1, day, hour, minute, second),
  };
}

/** Formats an epoch instant as YYYY-MM-DD in the given IANA time zone. */
export function formatUsageDayInTimeZone(epochMs: number, timeZone: string): UsageDay {
  const zone = resolveValidTimeZone(timeZone);
  return UsageDay.make(getDayFormatter(zone).format(new Date(epochMs)));
}

/** Calendar shift by deltaDays without millisecond drift across DST transitions. */
export function shiftUsageDay(day: UsageDay, deltaDays: number): UsageDay {
  const [year = 1970, month = 1, date = 1] = day
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  return UsageDay.make(
    new Date(Date.UTC(year, month - 1, date + deltaDays)).toISOString().slice(0, 10),
  );
}

/** Whole calendar days difference (`endDay - startDay`). */
export function diffUsageDays(startDay: UsageDay, endDay: UsageDay): number {
  const [sy = 1970, sm = 1, sd = 1] = startDay.split("-").map((part) => Number.parseInt(part, 10));
  const [ey = 1970, em = 1, ed = 1] = endDay.split("-").map((part) => Number.parseInt(part, 10));
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / DAY_MS);
}

function setBoundedDayStart(key: string, value: number): void {
  if (dayStartCache.size >= PARTS_CACHE_LIMIT) {
    const oldest = dayStartCache.keys().next().value;
    if (oldest !== undefined) dayStartCache.delete(oldest);
  }
  dayStartCache.set(key, value);
}

/** Exact UTC epoch millisecond at which local calendar date `day` begins in `timeZone`. */
export function localDayStartMs(day: UsageDay, timeZone: string): number {
  const zone = resolveValidTimeZone(timeZone);
  const cacheKey = `${zone}\0${day}`;
  const cached = dayStartCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const [year = 1970, month = 1, date = 1] = day
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  const targetUtcMs = Date.UTC(year, month - 1, date, 0, 0, 0);
  const formatter = getDateTimePartsFormatter(zone);
  const dayFmt = getDayFormatter(zone);

  // Fixed-point offset convergence resolves ordinary and standard DST days in ~2 evaluations.
  let estimate = targetUtcMs;
  for (let i = 0; i < 4; i++) {
    const snapped = Math.trunc(estimate / 1_000) * 1_000;
    const { wallUtcMs } = zonedWallUtcSeconds(snapped, formatter);
    const next = targetUtcMs - (wallUtcMs - snapped);
    if (next === estimate) break;
    estimate = next;
  }

  const candidateSecMs = Math.trunc(estimate / 1_000) * 1_000;
  if (
    dayFmt.format(new Date(candidateSecMs)) === day &&
    dayFmt.format(new Date(candidateSecMs - 1)) < day
  ) {
    setBoundedDayStart(cacheKey, candidateSecMs);
    return candidateSecMs;
  }

  // Fallback for midnight spring-forward gaps (e.g. America/Sao_Paulo 00:00->01:00) or midnight fall-backs:
  // binary search the exact first second belonging to `day` over +/- 18h around UTC midnight.
  let lowSec = Math.floor((targetUtcMs - 18 * HOUR_MS) / 1_000);
  let highSec = Math.ceil((targetUtcMs + 18 * HOUR_MS) / 1_000);
  while (lowSec < highSec) {
    const midSec = lowSec + Math.floor((highSec - lowSec) / 2);
    if (dayFmt.format(new Date(midSec * 1_000)) >= day) {
      highSec = midSec;
    } else {
      lowSec = midSec + 1;
    }
  }
  const exactStartMs = lowSec * 1_000;
  setBoundedDayStart(cacheKey, exactStartMs);
  return exactStartMs;
}

/** Exact exclusive UTC epoch millisecond at which local calendar date `day` ends in `timeZone`. */
export function localDayEndMs(day: UsageDay, timeZone: string): number {
  return localDayStartMs(shiftUsageDay(day, 1), timeZone);
}

function buildDailyWindow(
  sinceDay: UsageDay,
  untilDay: UsageDay,
  timeZone: string,
): UsageComparisonWindow {
  const [start, end] = sinceDay <= untilDay ? [sinceDay, untilDay] : [untilDay, sinceDay];
  const sinceTimeMs = localDayStartMs(start, timeZone);
  const untilTimeMs = localDayEndMs(end, timeZone);
  const spanDays = Math.max(1, diffUsageDays(start, end) + 1);
  return {
    sinceDay: start,
    untilDay: end,
    timeZone,
    resolution: "day",
    sinceTimeMs,
    untilTimeMs,
    durationMs: Math.max(0, untilTimeMs - sinceTimeMs),
    spanDays,
    input: {
      sinceDay: start,
      untilDay: end,
      timeZone,
      resolution: "day",
    },
  };
}

function buildHourlyWindow(
  sinceTimeMs: number,
  untilTimeMs: number,
  timeZone: string,
): UsageComparisonWindow {
  const clampedUntilMs = Math.max(sinceTimeMs, untilTimeMs);
  const sinceDay = formatUsageDayInTimeZone(sinceTimeMs, timeZone);
  const untilDay = formatUsageDayInTimeZone(Math.max(sinceTimeMs, clampedUntilMs - 1), timeZone);
  const durationMs = clampedUntilMs - sinceTimeMs;
  const effectiveSince = new Date(sinceTimeMs).toISOString();
  const effectiveUntil = new Date(clampedUntilMs).toISOString();
  return {
    sinceDay,
    untilDay,
    timeZone,
    resolution: "hour",
    sinceTimeMs,
    untilTimeMs: clampedUntilMs,
    durationMs,
    spanDays: 1,
    input: {
      sinceDay,
      untilDay,
      timeZone,
      resolution: "hour",
      sinceTime: effectiveSince,
      untilTime: effectiveUntil,
    },
  };
}

function detectDstNote(input: {
  readonly timeZone: string;
  readonly current: UsageComparisonWindow;
  readonly baseline: UsageComparisonWindow;
  readonly elapsedClampedOnYesterday: boolean;
}): string | null {
  if (input.elapsedClampedOnYesterday) {
    return "Yesterday had fewer hours due to a daylight saving transition, so the baseline stops at midnight.";
  }
  const hasNonStandardDayLength = (window: UsageComparisonWindow): boolean => {
    const startMs = localDayStartMs(window.sinceDay, input.timeZone);
    const endMs = localDayEndMs(window.untilDay, input.timeZone);
    return endMs - startMs !== window.spanDays * DAY_MS;
  };
  if (hasNonStandardDayLength(input.current) || hasNonStandardDayLength(input.baseline)) {
    return "Window spans a daylight saving clock transition (23-hour or 25-hour day).";
  }
  return null;
}

const PRESET_DAYS: Readonly<Record<Exclude<UsageComparisonPreset, "today" | "custom">, number>> = {
  "3d": 3,
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

/** Computes apples-to-apples comparison windows across DST boundaries and partial days. */
export function computeComparisonWindows(
  spec: UsageComparisonSpec,
  nowMs: number,
  timeZone: string,
): UsageComparisonWindowsResult {
  const zone = resolveValidTimeZone(timeZone);
  const todayMode: UsageComparisonTodayMode = spec.todayMode ?? "elapsed";
  const completedDaysOnly = spec.completedDaysOnly === true;
  const baselineMode: UsageComparisonBaselineMode = spec.baselineMode ?? "previous";

  const todayDay = formatUsageDayInTimeZone(nowMs, zone);
  const yesterdayDay = shiftUsageDay(todayDay, -1);
  const todayStartMs = localDayStartMs(todayDay, zone);
  const todayEndMs = localDayEndMs(todayDay, zone);

  if (spec.preset === "today") {
    const elapsedMs = Math.max(0, nowMs - todayStartMs);
    const tooEarly = elapsedMs < MAX_SUBSECOND_WINDOW_MS;
    const earlyWindowLabel = tooEarly ? "Less than 1 second elapsed today" : null;
    const yesterdayStartMs = localDayStartMs(yesterdayDay, zone);
    const yesterdayEndMs = localDayEndMs(yesterdayDay, zone);

    if (todayMode === "full") {
      const current = buildDailyWindow(todayDay, todayDay, zone);
      const baseline = buildDailyWindow(yesterdayDay, yesterdayDay, zone);
      return {
        timeZone: zone,
        preset: "today",
        todayMode,
        completedDaysOnly: false,
        baselineMode: "previous",
        current,
        baseline,
        spanDaysA: current.spanDays,
        spanDaysB: baseline.spanDays,
        isUnequalSpan: current.spanDays !== baseline.spanDays,
        tooEarly,
        earlyWindowLabel,
        todayInProgress: nowMs < todayEndMs,
        dstNote: detectDstNote({
          timeZone: zone,
          current,
          baseline,
          elapsedClampedOnYesterday: false,
        }),
      };
    }

    const effectiveUntilA = Math.min(todayEndMs, Math.max(todayStartMs, nowMs));
    const unclampedUntilB = yesterdayStartMs + elapsedMs;
    const elapsedClampedOnYesterday = unclampedUntilB > yesterdayEndMs;
    const effectiveUntilB = Math.min(yesterdayEndMs, unclampedUntilB);
    const current = buildHourlyWindow(todayStartMs, effectiveUntilA, zone);
    const baseline = buildHourlyWindow(yesterdayStartMs, effectiveUntilB, zone);
    return {
      timeZone: zone,
      preset: "today",
      todayMode,
      completedDaysOnly: false,
      baselineMode: "previous",
      current,
      baseline,
      spanDaysA: current.spanDays,
      spanDaysB: baseline.spanDays,
      isUnequalSpan: false,
      tooEarly,
      earlyWindowLabel,
      todayInProgress: nowMs < todayEndMs,
      dstNote: detectDstNote({
        timeZone: zone,
        current,
        baseline,
        elapsedClampedOnYesterday,
      }),
    };
  }

  let currentRange: UsageDayRange;
  let baselineRange: UsageDayRange;
  let effectiveBaselineMode: UsageComparisonBaselineMode = baselineMode;

  if (spec.preset === "custom") {
    const rawCurrent = spec.customRange ?? { sinceDay: yesterdayDay, untilDay: todayDay };
    const [aStart, aEnd] =
      rawCurrent.sinceDay <= rawCurrent.untilDay
        ? [rawCurrent.sinceDay, rawCurrent.untilDay]
        : [rawCurrent.untilDay, rawCurrent.sinceDay];
    currentRange = { sinceDay: aStart, untilDay: aEnd };
    const spanA = Math.max(1, diffUsageDays(aStart, aEnd) + 1);

    if (baselineMode === "sameWeekdays") {
      const shiftDays = Math.max(1, Math.ceil(spanA / 7)) * 7;
      baselineRange = {
        sinceDay: shiftUsageDay(aStart, -shiftDays),
        untilDay: shiftUsageDay(aEnd, -shiftDays),
      };
    } else if (baselineMode === "custom" && spec.customBaseline !== undefined) {
      const [bStart, bEnd] =
        spec.customBaseline.sinceDay <= spec.customBaseline.untilDay
          ? [spec.customBaseline.sinceDay, spec.customBaseline.untilDay]
          : [spec.customBaseline.untilDay, spec.customBaseline.sinceDay];
      baselineRange = { sinceDay: bStart, untilDay: bEnd };
    } else {
      effectiveBaselineMode = "previous";
      const bEnd = shiftUsageDay(aStart, -1);
      baselineRange = {
        sinceDay: shiftUsageDay(bEnd, -(spanA - 1)),
        untilDay: bEnd,
      };
    }
  } else {
    const days = PRESET_DAYS[spec.preset];
    const endA = completedDaysOnly ? yesterdayDay : todayDay;
    const startA = shiftUsageDay(endA, -(days - 1));
    const endB = shiftUsageDay(startA, -1);
    const startB = shiftUsageDay(endB, -(days - 1));
    currentRange = { sinceDay: startA, untilDay: endA };
    baselineRange = { sinceDay: startB, untilDay: endB };
    effectiveBaselineMode = "previous";
  }

  const current = buildDailyWindow(currentRange.sinceDay, currentRange.untilDay, zone);
  const baseline = buildDailyWindow(baselineRange.sinceDay, baselineRange.untilDay, zone);
  const todayInProgress =
    current.sinceDay <= todayDay && current.untilDay >= todayDay && nowMs < todayEndMs;

  return {
    timeZone: zone,
    preset: spec.preset,
    todayMode,
    completedDaysOnly,
    baselineMode: effectiveBaselineMode,
    current,
    baseline,
    spanDaysA: current.spanDays,
    spanDaysB: baseline.spanDays,
    isUnequalSpan: current.spanDays !== baseline.spanDays,
    tooEarly: false,
    earlyWindowLabel: null,
    todayInProgress,
    dstNote: detectDstNote({
      timeZone: zone,
      current,
      baseline,
      elapsedClampedOnYesterday: false,
    }),
  };
}

/**
 * Computes deltas for usage comparison cards and tables.
 * Preserves unavailable/unpriced signals as non-zero, computes `pp` for percent metrics, and
 * suppresses raw-total `%` in favor of daily-average normalization when spans are unequal.
 */
export function computeMetricDelta(
  current: number | null | undefined,
  baseline: number | null | undefined,
  kind: UsageComparisonMetricKind,
  options?: UsageMetricDeltaOptions,
): UsageMetricDelta {
  const spanDaysA = Math.max(1, options?.spanDaysA ?? 1);
  const spanDaysB = Math.max(1, options?.spanDaysB ?? 1);
  const isUnequalSpan = options?.isUnequalSpan ?? spanDaysA !== spanDaysB;
  const unpricedShareA = options?.unpricedShareA ?? 0;
  const unpricedShareB = options?.unpricedShareB ?? 0;
  const mixedUnpricedWarning =
    unpricedShareA > 0 !== unpricedShareB > 0 || Math.abs(unpricedShareA - unpricedShareB) > 0.01;

  if (options?.unavailable === true) {
    return {
      kind,
      state: "unavailable",
      current:
        current !== undefined && current !== null && Number.isFinite(current) ? current : null,
      baseline:
        baseline !== undefined && baseline !== null && Number.isFinite(baseline) ? baseline : null,
      delta: null,
      pct: null,
      pp: null,
      dailyAvgCurrent: null,
      dailyAvgBaseline: null,
      dailyAvgDelta: null,
      dailyAvgPct: null,
      suppressRawTotalPct: isUnequalSpan,
      mixedUnpricedWarning,
      unpricedShareA,
      unpricedShareB,
    };
  }

  if (
    kind === "currency" &&
    (options?.currentUnpriced === true || options?.baselineUnpriced === true)
  ) {
    return {
      kind,
      state: "unpriced",
      current:
        options?.currentUnpriced || current == null || !Number.isFinite(current) ? null : current,
      baseline:
        options?.baselineUnpriced || baseline == null || !Number.isFinite(baseline)
          ? null
          : baseline,
      delta: null,
      pct: null,
      pp: null,
      dailyAvgCurrent: null,
      dailyAvgBaseline: null,
      dailyAvgDelta: null,
      dailyAvgPct: null,
      suppressRawTotalPct: isUnequalSpan,
      mixedUnpricedWarning: true,
      unpricedShareA,
      unpricedShareB,
    };
  }

  if (
    current === null ||
    current === undefined ||
    !Number.isFinite(current) ||
    baseline === null ||
    baseline === undefined ||
    !Number.isFinite(baseline)
  ) {
    return {
      kind,
      state: "unavailable",
      current:
        current !== undefined && current !== null && Number.isFinite(current) ? current : null,
      baseline:
        baseline !== undefined && baseline !== null && Number.isFinite(baseline) ? baseline : null,
      delta: null,
      pct: null,
      pp: null,
      dailyAvgCurrent: null,
      dailyAvgBaseline: null,
      dailyAvgDelta: null,
      dailyAvgPct: null,
      suppressRawTotalPct: isUnequalSpan,
      mixedUnpricedWarning,
      unpricedShareA,
      unpricedShareB,
    };
  }

  if (kind === "percent") {
    const pp = current - baseline;
    const state: UsageDeltaState = pp > 0 ? "up" : pp < 0 ? "down" : "flat";
    return {
      kind,
      state,
      current,
      baseline,
      delta: pp,
      pct: null,
      pp,
      dailyAvgCurrent: null,
      dailyAvgBaseline: null,
      dailyAvgDelta: null,
      dailyAvgPct: null,
      suppressRawTotalPct: false,
      mixedUnpricedWarning,
      unpricedShareA,
      unpricedShareB,
    };
  }

  const dailyAvgCurrent = current / spanDaysA;
  const dailyAvgBaseline = baseline / spanDaysB;
  const dailyAvgDelta = dailyAvgCurrent - dailyAvgBaseline;
  const rawDelta = current - baseline;

  const effectiveCurrent = isUnequalSpan ? dailyAvgCurrent : current;
  const effectiveBaseline = isUnequalSpan ? dailyAvgBaseline : baseline;

  let state: UsageDeltaState;
  let relativePct: number | null;
  if (effectiveBaseline === 0 && effectiveCurrent === 0) {
    state = "zero";
    relativePct = 0;
  } else if (effectiveBaseline === 0 && effectiveCurrent > 0) {
    state = "new";
    relativePct = null;
  } else if (effectiveBaseline > 0 && effectiveCurrent === 0) {
    state = "down";
    relativePct = -100;
  } else {
    const diff = effectiveCurrent - effectiveBaseline;
    relativePct = (diff / effectiveBaseline) * 100;
    state = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
  }

  return {
    kind,
    state,
    current,
    baseline,
    delta: rawDelta,
    pct: isUnequalSpan ? null : relativePct,
    pp: null,
    dailyAvgCurrent,
    dailyAvgBaseline,
    dailyAvgDelta,
    dailyAvgPct: isUnequalSpan ? relativePct : null,
    suppressRawTotalPct: isUnequalSpan,
    mixedUnpricedWarning,
    unpricedShareA,
    unpricedShareB,
  };
}

export function isComparableEnvironmentHealthy(entry: ComparableEnvironmentInput): boolean {
  if (entry.healthy === false || entry.loading === true) return false;
  if (entry.error !== undefined && entry.error !== null) return false;
  if ("summary" in entry) {
    if (entry.summary === undefined || entry.summary === null) return false;
    if (
      entry.summary.contractVersion < USAGE_MERGE_COMPATIBLE_SINCE ||
      entry.summary.contractVersion > USAGE_CONTRACT_VERSION
    ) {
      return false;
    }
    if (
      entry.summary.sources.length > 0 &&
      entry.summary.sources.every((source) => source.status === "failed")
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Intersects environments healthy in both periods (`healthy(A) ∩ healthy(B)`), keeping order
 * deterministic and exposing excluded IDs so multi-machine comparisons never shift silently.
 */
export function intersectHealthyEnvironments<
  A extends ComparableEnvironmentInput,
  B extends ComparableEnvironmentInput,
>(envsA: readonly A[], envsB: readonly B[]): EnvironmentIntersectionResult<A, B> {
  const healthyA = new Map<EnvironmentId, A>();
  const healthyB = new Map<EnvironmentId, B>();
  const excludedFromA: EnvironmentId[] = [];
  const excludedFromB: EnvironmentId[] = [];

  for (const env of envsA) {
    if (isComparableEnvironmentHealthy(env)) {
      healthyA.set(env.environmentId, env);
    } else {
      excludedFromA.push(env.environmentId);
    }
  }
  for (const env of envsB) {
    if (isComparableEnvironmentHealthy(env)) {
      healthyB.set(env.environmentId, env);
    } else {
      excludedFromB.push(env.environmentId);
    }
  }

  const comparableIds: EnvironmentId[] = [];
  const comparableIdSet = new Set<EnvironmentId>();
  const excludedSet = new Set<EnvironmentId>([...excludedFromA, ...excludedFromB]);

  for (const env of envsA) {
    if (healthyA.has(env.environmentId) && healthyB.has(env.environmentId)) {
      if (!comparableIdSet.has(env.environmentId)) {
        comparableIdSet.add(env.environmentId);
        comparableIds.push(env.environmentId);
      }
    } else if (!excludedSet.has(env.environmentId)) {
      excludedSet.add(env.environmentId);
      excludedFromB.push(env.environmentId);
    }
  }
  for (const env of envsB) {
    if (!comparableIdSet.has(env.environmentId) && !excludedSet.has(env.environmentId)) {
      excludedSet.add(env.environmentId);
      excludedFromA.push(env.environmentId);
    }
  }

  return {
    comparableIds,
    comparableIdSet,
    excludedIds: [...excludedSet],
    excludedFromA,
    excludedFromB,
    comparableA: envsA.filter((env) => comparableIdSet.has(env.environmentId)),
    comparableB: envsB.filter((env) => comparableIdSet.has(env.environmentId)),
    hasExcluded: excludedSet.size > 0,
  };
}

export function cacheHitPercentFromTotals(
  tokens: Pick<
    UsageTokenTotals,
    "uncachedInputTokens" | "cachedInputTokens" | "cacheCreationTokens"
  >,
): number | null {
  const input = tokens.uncachedInputTokens + tokens.cachedInputTokens + tokens.cacheCreationTokens;
  return input === 0 ? null : (tokens.cachedInputTokens / input) * 100;
}

/** Builds complete metric, provider, and model comparison deltas from two merged periods. */
export function buildUsageComparisonSummary<K extends UsageReportingKind = UsageProviderKind>(
  current: MergedUsage<K>,
  baseline: MergedUsage<K>,
  windows: UsageComparisonWindowsResult,
): UsageComparisonSummary<K> {
  const unpricedShareA = current.costQuality.unpricedShare;
  const unpricedShareB = baseline.costQuality.unpricedShare;
  const currentUnpriced = current.records > 0 && unpricedShareA >= 1;
  const baselineUnpriced = baseline.records > 0 && unpricedShareB >= 1;
  const spanOptions: UsageMetricDeltaOptions = {
    spanDaysA: windows.spanDaysA,
    spanDaysB: windows.spanDaysB,
    isUnequalSpan: windows.isUnequalSpan,
    unpricedShareA,
    unpricedShareB,
  };
  const currencyOptions: UsageMetricDeltaOptions = {
    ...spanOptions,
    currentUnpriced,
    baselineUnpriced,
  };

  const currentProviders = new Map(
    current.providers.map((entry) => [entry.provider, entry] as const),
  );
  const baselineProviders = new Map(
    baseline.providers.map((entry) => [entry.provider, entry] as const),
  );
  const allProviderKeys = new Set([...currentProviders.keys(), ...baselineProviders.keys()]);
  const providerAllUnpriced = (modelsList: readonly ModelTotals<K>[], provider: K): boolean => {
    const owned = modelsList.filter((m) => m.provider === provider);
    return owned.length > 0 && owned.every((m) => m.records > 0 && m.unpricedRecords >= m.records);
  };
  const providers: UsageProviderDelta<K>[] = [...allProviderKeys]
    .map((provider) => {
      const a = currentProviders.get(provider) ?? null;
      const b = baselineProviders.get(provider) ?? null;
      return {
        provider,
        cost: computeMetricDelta(a?.costUsd ?? 0, b?.costUsd ?? 0, "currency", {
          ...spanOptions,
          currentUnpriced: a !== null && providerAllUnpriced(current.models, provider),
          baselineUnpriced: b !== null && providerAllUnpriced(baseline.models, provider),
        }),
        tokens: computeMetricDelta(a?.totalTokens ?? 0, b?.totalTokens ?? 0, "tokens", spanOptions),
        records: computeMetricDelta(a?.records ?? 0, b?.records ?? 0, "count", spanOptions),
        sessions: computeMetricDelta(a?.sessions ?? 0, b?.sessions ?? 0, "count", spanOptions),
        current: a,
        baseline: b,
      };
    })
    .sort((a, b) => (b.current?.costUsd ?? 0) - (a.current?.costUsd ?? 0));

  const modelKey = (provider: K, model: string) => `${provider}\0${model}`;
  const currentModels = new Map(
    current.models.map((entry) => [modelKey(entry.provider, entry.model), entry] as const),
  );
  const baselineModels = new Map(
    baseline.models.map((entry) => [modelKey(entry.provider, entry.model), entry] as const),
  );
  const allModelKeys = new Set([...currentModels.keys(), ...baselineModels.keys()]);
  const models: UsageModelDelta<K>[] = [...allModelKeys]
    .map((key) => {
      const a = currentModels.get(key) ?? null;
      const b = baselineModels.get(key) ?? null;
      const sample = (a ?? b)!;
      const aUnpriced = a !== null && a.records > 0 && a.unpricedRecords >= a.records;
      const bUnpriced = b !== null && b.records > 0 && b.unpricedRecords >= b.records;
      const modelUnpricedShareA = a && a.records > 0 ? a.unpricedRecords / a.records : 0;
      const modelUnpricedShareB = b && b.records > 0 ? b.unpricedRecords / b.records : 0;
      return {
        key,
        provider: sample.provider,
        model: sample.model,
        cost: computeMetricDelta(a?.costUsd ?? 0, b?.costUsd ?? 0, "currency", {
          ...spanOptions,
          currentUnpriced: aUnpriced,
          baselineUnpriced: bUnpriced,
          unpricedShareA: modelUnpricedShareA,
          unpricedShareB: modelUnpricedShareB,
        }),
        tokens: computeMetricDelta(a?.totalTokens ?? 0, b?.totalTokens ?? 0, "tokens", spanOptions),
        records: computeMetricDelta(a?.records ?? 0, b?.records ?? 0, "count", spanOptions),
        current: a,
        baseline: b,
      };
    })
    .sort((a, b) => (b.current?.costUsd ?? 0) - (a.current?.costUsd ?? 0));

  const costUsd = computeMetricDelta(
    current.costUsd,
    baseline.costUsd,
    "currency",
    currencyOptions,
  );

  return {
    windows,
    costUsd,
    totalTokens: computeMetricDelta(
      current.totalTokens,
      baseline.totalTokens,
      "tokens",
      spanOptions,
    ),
    uncachedInputTokens: computeMetricDelta(
      current.uncachedInputTokens,
      baseline.uncachedInputTokens,
      "tokens",
      spanOptions,
    ),
    cachedInputTokens: computeMetricDelta(
      current.cachedInputTokens,
      baseline.cachedInputTokens,
      "tokens",
      spanOptions,
    ),
    cacheCreationTokens: computeMetricDelta(
      current.cacheCreationTokens,
      baseline.cacheCreationTokens,
      "tokens",
      spanOptions,
    ),
    outputTokens: computeMetricDelta(
      current.outputTokens,
      baseline.outputTokens,
      "tokens",
      spanOptions,
    ),
    reasoningTokens: computeMetricDelta(
      current.reasoningTokens,
      baseline.reasoningTokens,
      "tokens",
      spanOptions,
    ),
    records: computeMetricDelta(current.records, baseline.records, "count", spanOptions),
    sessions: computeMetricDelta(current.sessions, baseline.sessions, "count", spanOptions),
    cacheHitRatePercent: computeMetricDelta(
      cacheHitPercentFromTotals(current),
      cacheHitPercentFromTotals(baseline),
      "percent",
      spanOptions,
    ),
    cacheSavingsUsd: computeMetricDelta(
      current.costQuality.cacheSavingsUsd,
      baseline.costQuality.cacheSavingsUsd,
      "currency",
      currencyOptions,
    ),
    mixedUnpricedWarning: costUsd.mixedUnpricedWarning,
    providers,
    models,
  };
}
