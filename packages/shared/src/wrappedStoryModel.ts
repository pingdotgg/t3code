import * as DateTime from "effect/DateTime";
import {
  compareWrappedModelUsage,
  type UsageProviderKind,
  type WrappedDeepestThread,
  type WrappedMonthlyModelUsage,
  type WrappedNotablePullRequest,
  type WrappedProjectStat,
  type WrappedProviderRelay,
} from "@t3tools/contracts";

import { codexModelFamily, formatModelSlugName } from "./model.ts";
import { readableThemeColorOn } from "./themeColors.ts";
import type { WrappedMergedSummary } from "./wrappedMerge.ts";

const DAY_MS = 86_400_000;
const ALPHA_START_DAY = "2026-03-02";
const BETA_START_DAY = "2026-10-15";

export type WrappedEraVariant = "before-alpha" | "alpha" | "beta";

export type WrappedTimingVariant =
  | "early-bird"
  | "morning-person"
  | "afternoon-ace"
  | "sunset-coder"
  | "night-owl"
  | "free-spirit";

export type WrappedModelHabitVariant = "solo-act" | "on-repeat" | "duet" | "shuffle";

export type WrappedBehaviorArchetype =
  | "orchestrator"
  | "mobile-commander"
  | "polyglot"
  | "solo-shipper"
  | "night-owl"
  | "early-bird"
  | "sunset-shipper"
  | "builder";

export interface WrappedMonthlyOutput {
  /** 0..11 (Jan..Dec) */
  readonly monthIndex: number;
  readonly runs: number;
  readonly threads: number;
  readonly mergedPullRequests: number;
  readonly subagentThreads: number;
  readonly activeDays: number;
}

export interface WrappedYearEvolution {
  readonly earlyMonthIndex: number;
  readonly lateMonthIndex: number;
  readonly earlyRunsPerDay: number;
  readonly lateRunsPerDay: number;
  readonly earlySubagentsPerThread: number;
  readonly lateSubagentsPerThread: number;
  readonly earlyRuns: number;
  readonly lateRuns: number;
}

export type WrappedSlideId =
  | "cover"
  | "origin"
  | "leverage"
  | "fleet"
  | "time"
  | "models"
  | "value"
  | "rhythm"
  | "finale";

export interface WrappedDailyBar {
  readonly day: string;
  readonly count: number;
  readonly inStreak: boolean;
}

export interface WrappedModelRow {
  readonly key: string;
  readonly provider: UsageProviderKind | null;
  readonly label: string | null;
  readonly value: number;
  readonly share: number;
  readonly barTone: "primary" | "secondary" | "muted";
}

export interface WrappedHorizonModelEntry {
  readonly name: string;
  readonly provider: UsageProviderKind | null;
  readonly pct: number;
  readonly color: string;
  readonly to?: string;
}

export interface WrappedStoryModel {
  readonly year: number;
  readonly timeZone: string;
  readonly machines: number;
  readonly environmentLabels: readonly string[];
  readonly firstDay: string | null;
  readonly lastDay: string | null;
  readonly era: WrappedEraVariant | null;
  readonly prompts: number;
  readonly runs: number;
  readonly threads: number;
  readonly subagentThreads: number;
  readonly toolCalls: number;
  readonly commandExecutions: number;
  readonly fileChanges: number;
  readonly searches: number;
  readonly dynamicTools: number;
  readonly linkedPullRequests: number;
  readonly mergedPullRequests: number;
  readonly netDeletingPullRequests: number;
  readonly linesAdded: number;
  readonly linesDeleted: number;
  readonly filesEdited: number;
  readonly topProjects: readonly WrappedProjectStat[];
  readonly totalProjects: number;
  readonly deepestThread: WrappedDeepestThread | null;
  readonly notablePullRequests: readonly WrappedNotablePullRequest[];
  readonly monthlyOutput: readonly WrappedMonthlyOutput[];
  readonly mostProductiveMonthIndex: number | null;
  readonly evolution: WrappedYearEvolution | null;
  readonly behaviorArchetype: WrappedBehaviorArchetype;
  readonly humanPrompts: number;
  readonly agentPrompts: number;
  readonly mobilePrompts: number;
  readonly liveSteers: number;
  readonly maxSubagentFanOut: number;
  readonly failedCommands: number;
  readonly rollbacks: number;
  readonly usageLimitHits: number;
  readonly worktreeThreads: number;
  readonly forkThreads: number;
  readonly wallClockActiveSeconds: number;
  readonly busiestHourAgentSeconds: number;
  readonly busiestHourAt: string | null;
  readonly providerRelays: readonly WrappedProviderRelay[];
  readonly subagentsSpawned: number;
  readonly activeAgentHours: number;
  readonly activeAgentSeconds: number;
  readonly longestTurnSeconds: number;
  readonly interruptedRuns: number;
  readonly peakConcurrentAgents: number;
  readonly peakConcurrentThreads: number;
  readonly peakConcurrentSubagents: number;
  readonly peakConcurrentAt: string | null;
  readonly medianPromptMinute: number | null;
  readonly providerHandoffs: number;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number;
  readonly usageStatus: WrappedMergedSummary["usage"]["status"];
  readonly activeDays: number;
  readonly dailyBars: readonly WrappedDailyBar[];
  readonly streak: {
    readonly length: number;
    readonly start: string;
    readonly end: string;
  } | null;
  readonly busiestDays: readonly string[];
  readonly busiestCount: number;
  readonly hourly: readonly number[];
  readonly peakHour: number;
  readonly timing: WrappedTimingVariant;
  readonly timingWindowCount: number;
  readonly modelHabit: WrappedModelHabitVariant | null;
  readonly modelCount: number;
  readonly modelRows: readonly WrappedModelRow[];
  readonly horizonModels: readonly WrappedHorizonModelEntry[];
  readonly modelTimeline: readonly {
    readonly monthIndex: number;
    readonly key: string;
    readonly name: string;
    readonly share: number;
    readonly color: string;
    readonly runnerUp: {
      readonly key: string;
      readonly name: string;
      readonly share: number;
      readonly color: string;
    } | null;
    readonly shares: Readonly<Record<string, number>>;
    readonly models: readonly {
      readonly name: string;
      readonly provider: UsageProviderKind | null;
      readonly pct: number;
    }[];
  }[];
  readonly modelUsesTokens: boolean;
  readonly topModelShort: string | null;
  readonly isEmpty: boolean;
  /** Usage exists but no thread or run data, so only the usage slides can be shown. */
  readonly isUsageOnly: boolean;
  readonly isShortHistory: boolean;
  readonly slideIds: readonly WrappedSlideId[];
}

function dayKeyToEpochDay(day: string): number {
  return Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
}

function epochDayToKey(epochDay: number): string {
  return DateTime.formatIsoDateUtc(DateTime.makeUnsafe(epochDay * DAY_MS));
}

function timestampDayKey(iso: string | null, timeZone: string): string | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(parsed);
}

function resolveEra(firstDay: string | null): WrappedEraVariant | null {
  if (!firstDay) return null;
  if (firstDay < ALPHA_START_DAY) return "before-alpha";
  if (firstDay < BETA_START_DAY) return "alpha";
  return "beta";
}

function windowHoursForTiming(timing: WrappedTimingVariant): readonly number[] {
  switch (timing) {
    case "early-bird":
      return [4, 5, 6, 7, 8];
    case "morning-person":
      return [9, 10, 11];
    case "afternoon-ace":
      return [12, 13, 14, 15, 16];
    case "sunset-coder":
      return [17, 18, 19];
    case "night-owl":
      return [20, 21, 22, 23, 0, 1, 2, 3];
    case "free-spirit":
      return [];
  }
}

function resolveTiming(hourly: readonly number[]): {
  readonly timing: WrappedTimingVariant;
  readonly peakHour: number;
  readonly windowCount: number;
} {
  let maxVal = 0;
  let total = 0;
  const maxHours: number[] = [];
  for (let hour = 0; hour < 24; hour += 1) {
    const val = hourly[hour] ?? 0;
    total += val;
    if (val > maxVal) {
      maxVal = val;
      maxHours.length = 0;
      maxHours.push(hour);
    } else if (val === maxVal && val > 0) {
      maxHours.push(hour);
    }
  }
  const avg = total / 24;
  const peakHour = maxHours[0] ?? 17;
  // T6 wins ties and peaks below 1.5x the average over all 24 hours.
  if (maxVal === 0 || maxHours.length > 1 || maxVal < avg * 1.5) {
    return { timing: "free-spirit", peakHour, windowCount: total };
  }
  let timing: WrappedTimingVariant;
  if (peakHour >= 4 && peakHour <= 8) timing = "early-bird";
  else if (peakHour >= 9 && peakHour <= 11) timing = "morning-person";
  else if (peakHour >= 12 && peakHour <= 16) timing = "afternoon-ace";
  else if (peakHour >= 17 && peakHour <= 19) timing = "sunset-coder";
  else timing = "night-owl";

  const windowCount = windowHoursForTiming(timing).reduce(
    (sum, hour) => sum + (hourly[hour] ?? 0),
    0,
  );
  return { timing, peakHour, windowCount };
}

function providerModelColor(
  provider: UsageProviderKind | null,
  rank: number,
): { readonly color: string; readonly to?: string } {
  if (provider === "claude") {
    return rank === 0 ? { color: "#D97757" } : { color: "#E7A186" };
  }
  if (provider === "antigravity") {
    return { color: "#4F46E5", to: "#38BDF8" };
  }
  if (provider === "codex") {
    return { color: "#10B981" };
  }
  if (provider === "cursor") {
    return { color: "#8B5CF6" };
  }
  if (provider === "grok") {
    return { color: "#F59E0B" };
  }
  if (provider === "opencode" || provider === "pi" || provider === "muse") {
    return { color: "#38BDF8" };
  }
  return { color: "#71717A" };
}

function buildHorizonModels(
  ranked: readonly {
    readonly provider: UsageProviderKind;
    readonly label: string;
    readonly value: number;
  }[],
  totalValue: number,
): readonly WrappedHorizonModelEntry[] {
  if (ranked.length === 0 || totalValue <= 0) return [];
  const topFour = ranked.slice(0, 4);
  const restValue = Math.max(0, totalValue - topFour.reduce((sum, item) => sum + item.value, 0));
  const rawEntries: Array<{
    readonly name: string;
    readonly provider: UsageProviderKind | null;
    readonly value: number;
  }> = topFour.map((item) => ({
    name: shortenModelName(item.label),
    provider: item.provider,
    value: item.value,
  }));
  if (restValue > 0) {
    rawEntries.push({ name: "Others", provider: null, value: restValue });
  }
  // Allocate integer percentages that sum cleanly to 100.
  const exact = rawEntries.map((entry) => (entry.value / totalValue) * 100);
  const floors = exact.map((val) => Math.max(1, Math.floor(val)));
  let diff = 100 - floors.reduce((sum, v) => sum + v, 0);
  const order = exact
    .map((val, idx) => ({ idx, rem: val - Math.floor(val) }))
    .sort((a, b) => b.rem - a.rem);
  for (let i = 0; diff > 0 && i < order.length; i += 1) {
    const idx = order[i]!.idx;
    floors[idx] = (floors[idx] ?? 0) + 1;
    diff -= 1;
  }
  while (diff < 0) {
    let maxIdx = 0;
    for (let i = 1; i < floors.length; i += 1) {
      if ((floors[i] ?? 0) > (floors[maxIdx] ?? 0)) maxIdx = i;
    }
    floors[maxIdx] = Math.max(1, (floors[maxIdx] ?? 1) - 1);
    diff += 1;
  }
  return rawEntries.map((entry, idx) => {
    const palette = providerModelColor(entry.provider, idx);
    return {
      name: entry.name,
      provider: entry.provider,
      pct: floors[idx] ?? 0,
      color: palette.color,
      ...(palette.to ? { to: palette.to } : {}),
    };
  });
}

const MODEL_BRANDS = new Map([
  ["deepseek", "DeepSeek"],
  ["glm", "GLM"],
  ["gpt", "GPT"],
  ["longcat", "LongCat"],
  ["mimo", "MiMo"],
  ["minimax", "MiniMax"],
  ["openai", "OpenAI"],
  ["oss", "OSS"],
]);

function wrappedModelName(model: string): string {
  const slug = codexModelFamily(model.slice(model.lastIndexOf("/") + 1).trim());
  if (slug === "x-preview-f-free") return "Ox Alpha";

  const formatted = formatModelSlugName(slug);
  if (formatted.startsWith("GPT-")) return `GPT-${formatted.slice(4).replaceAll("-", " ")}`;
  if (formatted !== slug || /\s/.test(slug) || /^[A-Z]/.test(slug)) return formatted;
  return slug
    .split(/[-_]+/)
    .map((word) => {
      if (/^o\d/.test(word)) return word;
      return MODEL_BRANDS.get(word) ?? word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

function shortenModelName(formatted: string): string {
  return formatted.replace(/^Claude\s+/i, "");
}

function buildModelTimeline(
  rows: readonly WrappedMonthlyModelUsage[],
  topKey: string | undefined,
): WrappedStoryModel["modelTimeline"] {
  const months = Array.from({ length: 12 }, (): WrappedMonthlyModelUsage[] => []);
  for (const row of rows) months[row.monthIndex]?.push(row);
  return months.flatMap((models, monthIndex) => {
    const sorted = [...models].sort(compareWrappedModelUsage);
    const best = sorted[0];
    if (!best || (!best.records && !best.tokens)) return [];
    const metric = best.records > 0 ? "records" : "tokens";
    const total = sorted.reduce((sum, model) => sum + model[metric], 0);
    if (total <= 0) return [];
    const key = `${best.provider}:${best.model}`;
    const { color } = providerModelColor(best.provider, key === topKey ? 0 : 1);

    // Aggregate monthly shares by display name so slug/provider aliases of the same model merge cleanly.
    const byName = new Map<
      string,
      { readonly name: string; readonly provider: UsageProviderKind; value: number }
    >();
    const shares: Record<string, number> = {};
    for (const model of sorted) {
      const val = model[metric];
      if (val <= 0) continue;
      const displayName = shortenModelName(wrappedModelName(model.model));
      const existing = byName.get(displayName);
      if (existing) {
        existing.value += val;
      } else {
        byName.set(displayName, { name: displayName, provider: model.provider, value: val });
      }
      shares[`${model.provider}:${model.model}`] =
        (shares[`${model.provider}:${model.model}`] ?? 0) + val / total;
    }
    const rankedByName = [...byName.values()].sort((a, b) => b.value - a.value);
    for (const item of rankedByName) {
      shares[item.name] = item.value / total;
    }
    const monthModels = buildHorizonModels(
      rankedByName.map((item) => ({
        provider: item.provider,
        label: item.name,
        value: item.value,
      })),
      total,
    ).map((entry) => ({
      name: entry.name,
      provider: entry.provider,
      pct: entry.pct,
    }));

    const second = sorted[1];
    const runnerUp =
      second && second[metric] > 0
        ? (() => {
            const secondKey = `${second.provider}:${second.model}`;
            const { color: secondColor } = providerModelColor(
              second.provider,
              secondKey === topKey ? 0 : 1,
            );
            return {
              key: secondKey,
              name: shortenModelName(wrappedModelName(second.model)),
              share: second[metric] / total,
              color: readableThemeColorOn(secondColor, "#F4F2EC", 5.5),
            };
          })()
        : null;
    return [
      {
        monthIndex,
        key,
        name: shortenModelName(wrappedModelName(best.model)),
        share: best[metric] / total,
        // Leave enough contrast for the shaded selection on both pickers.
        color: readableThemeColorOn(color, "#F4F2EC", 5.5),
        runnerUp,
        shares,
        models: monthModels,
      },
    ];
  });
}

export function formatWrappedHour(hour: number): string {
  const normalized = ((hour % 24) + 24) % 24;
  if (normalized === 0) return "12 AM";
  if (normalized < 12) return `${normalized} AM`;
  if (normalized === 12) return "12 PM";
  return `${normalized - 12} PM`;
}

export function formatWrappedShortDate(day: string | null): string {
  if (!day) return "";
  const parsed = Date.parse(`${day}T12:00:00Z`);
  if (!Number.isFinite(parsed)) return day;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}

export function formatWrappedStreakSpan(start: string, end: string): string {
  if (start.slice(0, 7) === end.slice(0, 7)) {
    const endDay = Number.parseInt(end.slice(8, 10), 10);
    if (Number.isFinite(endDay)) {
      return `${formatWrappedShortDate(start)}–${endDay}`;
    }
  }
  return `${formatWrappedShortDate(start)} – ${formatWrappedShortDate(end)}`;
}

function resolveBehaviorArchetype(input: {
  readonly isShortHistory: boolean;
  readonly peakConcurrentAgents: number;
  readonly subagentsSpawned: number;
  readonly maxSubagentFanOut: number;
  readonly mobilePrompts: number;
  readonly humanPrompts: number;
  readonly providerHandoffs: number;
  readonly modelHabit: WrappedModelHabitVariant | null;
  readonly mergedPullRequests: number;
  readonly timing: WrappedTimingVariant;
}): WrappedBehaviorArchetype {
  if (input.isShortHistory) return "builder";
  const mobileShare = input.humanPrompts > 0 ? input.mobilePrompts / input.humanPrompts : 0;
  if (input.mobilePrompts >= 40 && mobileShare >= 0.12) {
    return "mobile-commander";
  }
  if (
    input.providerHandoffs >= 25 &&
    (input.modelHabit === "duet" || input.modelHabit === "shuffle")
  ) {
    return "polyglot";
  }
  const subagentRatio = input.subagentsSpawned / Math.max(1, input.humanPrompts);
  if (
    (input.subagentsSpawned >= 120 && subagentRatio >= 0.15) ||
    input.peakConcurrentAgents >= 10 ||
    input.maxSubagentFanOut >= 8
  ) {
    return "orchestrator";
  }
  if (input.mergedPullRequests >= 15 && input.subagentsSpawned < 25) {
    return "solo-shipper";
  }
  if (input.timing === "night-owl") return "night-owl";
  if (input.timing === "early-bird") return "early-bird";
  if (input.timing === "sunset-coder") return "sunset-shipper";
  return "builder";
}

function buildMonthlyOutput(
  dailyActivity: readonly {
    readonly day: string;
    readonly runs: number;
    readonly threads: number;
  }[],
  monthlyMergedPullRequests: readonly number[] | undefined,
  monthlySubagentThreads: readonly number[] | undefined,
): {
  readonly monthlyOutput: readonly WrappedMonthlyOutput[];
  readonly mostProductiveMonthIndex: number | null;
  readonly evolution: WrappedYearEvolution | null;
} {
  const buckets = Array.from({ length: 12 }, (_, monthIndex) => ({
    monthIndex,
    runs: 0,
    threads: 0,
    mergedPullRequests: monthlyMergedPullRequests?.[monthIndex] ?? 0,
    subagentThreads: monthlySubagentThreads?.[monthIndex] ?? 0,
    activeDays: 0,
  }));

  for (const d of dailyActivity) {
    const monthIndex = Number(d.day.slice(5, 7)) - 1;
    if (monthIndex < 0 || monthIndex >= 12) continue;
    const b = buckets[monthIndex]!;
    b.runs += d.runs;
    b.threads += d.threads;
    if (d.runs > 0 || d.threads > 0) b.activeDays += 1;
  }

  const useMonthlyPrs = buckets.some((b) => b.mergedPullRequests > 0);
  let mostProductiveMonthIndex: number | null = null;
  let bestScore = 0;
  for (const b of buckets) {
    const score = useMonthlyPrs ? b.mergedPullRequests : b.runs;
    if (score > bestScore) {
      bestScore = score;
      mostProductiveMonthIndex = b.monthIndex;
    }
  }

  const activeMonths = buckets.filter((b) => b.activeDays >= 2 && b.runs > 0);
  let evolution: WrappedYearEvolution | null = null;
  if (activeMonths.length >= 2) {
    const early = activeMonths[0]!;
    const late = activeMonths[activeMonths.length - 1]!;
    evolution = {
      earlyMonthIndex: early.monthIndex,
      lateMonthIndex: late.monthIndex,
      earlyRunsPerDay: Math.round((early.runs / Math.max(1, early.activeDays)) * 10) / 10,
      lateRunsPerDay: Math.round((late.runs / Math.max(1, late.activeDays)) * 10) / 10,
      earlySubagentsPerThread:
        early.threads > 0 ? Math.round((early.subagentThreads / early.threads) * 10) / 10 : 0,
      lateSubagentsPerThread:
        late.threads > 0 ? Math.round((late.subagentThreads / late.threads) * 10) / 10 : 0,
      earlyRuns: early.runs,
      lateRuns: late.runs,
    };
  }

  return { monthlyOutput: buckets, mostProductiveMonthIndex, evolution };
}

export function buildWrappedStoryModel(summary: WrappedMergedSummary): WrappedStoryModel {
  const o = summary.orchestration;
  const u = summary.usage;

  const active = o.dailyActivity
    .filter((entry) => entry.runs > 0)
    .map((entry) => ({
      day: entry.day,
      epochDay: dayKeyToEpochDay(entry.day),
      runs: entry.runs,
    }))
    .filter((entry) => Number.isFinite(entry.epochDay))
    .sort((a, b) => a.epochDay - b.epochDay);

  let streakStart = 0;
  let streakLength = 0;
  let runStart = 0;
  active.forEach((entry, index) => {
    const previous = active[index - 1];
    if (previous === undefined || entry.epochDay !== previous.epochDay + 1) runStart = index;
    const length = index - runStart + 1;
    if (length > streakLength) {
      streakLength = length;
      streakStart = runStart;
    }
  });
  const streakFirst = active[streakStart];
  const streakLast = active[streakStart + streakLength - 1];
  const streak =
    streakFirst && streakLast
      ? {
          length: streakLength,
          start: epochDayToKey(streakFirst.epochDay),
          end: epochDayToKey(streakLast.epochDay),
        }
      : null;

  const runsByEpoch = new Map(active.map((entry) => [entry.epochDay, entry.runs]));
  const firstActive = active[0];
  const lastActive = active.at(-1);
  const dailyBars: WrappedDailyBar[] = [];
  if (firstActive && lastActive) {
    for (let epochDay = firstActive.epochDay; epochDay <= lastActive.epochDay; epochDay += 1) {
      dailyBars.push({
        day: epochDayToKey(epochDay),
        count: runsByEpoch.get(epochDay) ?? 0,
        inStreak:
          streakFirst !== undefined &&
          streakLast !== undefined &&
          epochDay >= streakFirst.epochDay &&
          epochDay <= streakLast.epochDay,
      });
    }
  }

  let busiestCount = 0;
  const busiestDays: string[] = [];
  for (const entry of active) {
    if (entry.runs > busiestCount) {
      busiestCount = entry.runs;
      busiestDays.length = 0;
      busiestDays.push(entry.day);
    } else if (entry.runs === busiestCount && entry.runs > 0) {
      busiestDays.push(entry.day);
    }
  }

  const hourly = Array.from({ length: 24 }, (_, hour) => o.hourlyRuns[hour] ?? 0);
  const { timing, peakHour, windowCount } = resolveTiming(hourly);

  const firstDay =
    timestampDayKey(o.firstThreadAt, summary.timeZone) ??
    (firstActive ? epochDayToKey(firstActive.epochDay) : null);
  const lastDay =
    timestampDayKey(o.lastActivityAt, summary.timeZone) ??
    (lastActive ? epochDayToKey(lastActive.epochDay) : null);
  const era = resolveEra(firstDay);

  const rawModels = u.models.filter((item) => item.records > 0 || item.tokens > 0);
  const totalRecords = rawModels.reduce((acc, item) => acc + item.records, 0);
  const modelUsesTokens = totalRecords === 0;
  const rankedModels = rawModels
    .map((item) => ({
      key: `${item.provider}:${item.model}`,
      provider: item.provider,
      label: wrappedModelName(item.model),
      value: modelUsesTokens ? item.tokens : item.records,
    }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value);

  /* The summary keeps only the top models, so shares are taken over all usage, not the kept rows. */
  const totalModelValue = Math.max(
    rankedModels.reduce((acc, item) => acc + item.value, 0),
    modelUsesTokens ? summary.totalTokens : u.records,
  );
  let modelHabit: WrappedModelHabitVariant | null = null;
  const modelRows: WrappedModelRow[] = [];

  if (rankedModels.length > 0 && totalModelValue > 0) {
    const first = rankedModels[0]!;
    const second = rankedModels[1];
    const firstShare = first.value / totalModelValue;
    const topTwoShare = (first.value + (second?.value ?? 0)) / totalModelValue;

    if (rankedModels.length === 1 || firstShare >= 0.995) {
      modelHabit = "solo-act";
    } else if (firstShare >= 0.7) {
      modelHabit = "on-repeat";
    } else if (topTwoShare >= 0.85) {
      modelHabit = "duet";
    } else {
      modelHabit = "shuffle";
    }

    const topThree = rankedModels.slice(0, modelHabit === "duet" ? 2 : 3);
    const restValue = Math.max(
      0,
      totalModelValue - topThree.reduce((acc, item) => acc + item.value, 0),
    );

    topThree.forEach((entry, idx) => {
      modelRows.push({
        key: entry.key,
        provider: entry.provider,
        label: entry.label,
        value: entry.value,
        share: entry.value / totalModelValue,
        barTone: idx === 0 ? "primary" : idx === 1 ? "secondary" : "muted",
      });
    });

    if (restValue > 0 && modelHabit !== "solo-act" && modelHabit !== "duet") {
      modelRows.push({
        key: "other",
        provider: null,
        label: null,
        value: restValue,
        share: restValue / totalModelValue,
        barTone: "muted",
      });
    }
  }

  const humanPrompts = o.humanPrompts ?? 0;
  const prompts =
    humanPrompts > 0 ? humanPrompts : o.userMessages > 0 ? o.userMessages : o.totalRuns;
  const activeDays = active.length;
  const hasActivity = prompts > 0 || o.totalRuns > 0 || o.userThreads > 0;
  const hasValue = summary.totalTokens > 0 || u.costUsd > 0;
  const hasModels = rankedModels.length > 0;
  const isUsageOnly = !hasActivity && (hasValue || hasModels);
  const isEmpty = !hasActivity && !isUsageOnly;
  const isShortHistory = hasActivity && (prompts < 30 || activeDays < 5);

  const topModelShort = rankedModels[0] ? shortenModelName(rankedModels[0].label) : null;
  const horizonModels = buildHorizonModels(rankedModels, totalModelValue);

  const toolCalls =
    o.tools.commandExecutions +
    o.tools.dynamicTools +
    o.tools.fileChanges +
    o.tools.webSearches +
    o.tools.fileSearches;
  const activeAgentHours = Math.round(o.activeAgentSeconds / 360) / 10;
  const peakConcurrentAgents = o.peakConcurrentAgents ?? 0;
  const slideIds: WrappedSlideId[] = [];
  if (isUsageOnly) {
    if (hasValue) slideIds.push("value");
    if (hasModels) slideIds.push("models");
  } else if (hasActivity) {
    slideIds.push("cover");
    if (era || o.topProjects.length > 0) slideIds.push("origin");
    if (
      o.totalRuns > 0 ||
      toolCalls > 0 ||
      (o.shipping.mergedPullRequests ?? 0) > 0 ||
      (o.shipping.linesAdded ?? 0) > 0 ||
      (o.shipping.linesDeleted ?? 0) > 0
    )
      slideIds.push("leverage");
    if (peakConcurrentAgents > 0) slideIds.push("fleet");
    if (o.activeAgentSeconds > 0) slideIds.push("time");
    if (hasModels) slideIds.push("models");
    if (hasValue) slideIds.push("value");
    if (!isShortHistory && hourly.some((runs) => runs > 0)) slideIds.push("rhythm");
    slideIds.push("finale");
  }
  const { monthlyOutput, mostProductiveMonthIndex, evolution } = buildMonthlyOutput(
    o.dailyActivity,
    o.shipping.monthlyMergedPullRequests,
    o.monthlySubagentThreads,
  );
  const behaviorArchetype = resolveBehaviorArchetype({
    isShortHistory,
    peakConcurrentAgents,
    subagentsSpawned: o.tools.subagentsSpawned,
    maxSubagentFanOut: o.maxSubagentFanOut ?? 0,
    mobilePrompts: o.mobilePrompts ?? 0,
    humanPrompts,
    providerHandoffs: o.tools.providerHandoffs,
    modelHabit,
    mergedPullRequests: o.shipping.mergedPullRequests ?? 0,
    timing,
  });

  return {
    year: summary.year,
    timeZone: summary.timeZone,
    machines: Math.max(1, summary.environmentCount),
    environmentLabels: summary.environmentLabels,
    firstDay,
    lastDay,
    era,
    prompts,
    runs: o.totalRuns,
    threads: o.userThreads,
    subagentThreads: o.subagentThreads,
    toolCalls,
    commandExecutions: o.tools.commandExecutions,
    fileChanges: o.tools.fileChanges,
    searches: o.tools.fileSearches + o.tools.webSearches,
    dynamicTools: o.tools.dynamicTools,
    linkedPullRequests: o.shipping.linkedPullRequests,
    mergedPullRequests: o.shipping.mergedPullRequests ?? 0,
    netDeletingPullRequests: o.shipping.netDeletingPullRequests ?? 0,
    linesAdded: o.shipping.linesAdded ?? 0,
    linesDeleted: o.shipping.linesDeleted ?? 0,
    filesEdited: o.shipping.filesEdited ?? 0,
    topProjects: o.topProjects,
    totalProjects: Math.max(summary.totalProjects, o.topProjects.length),
    deepestThread: o.deepestThread,
    notablePullRequests: o.shipping.notablePullRequests ?? [],
    monthlyOutput,
    mostProductiveMonthIndex,
    evolution,
    behaviorArchetype,
    humanPrompts,
    agentPrompts: o.agentPrompts ?? 0,
    mobilePrompts: o.mobilePrompts ?? 0,
    liveSteers: o.liveSteers ?? 0,
    maxSubagentFanOut: o.maxSubagentFanOut ?? 0,
    failedCommands: o.failedCommands ?? 0,
    rollbacks: o.rollbacks ?? 0,
    usageLimitHits: o.usageLimitHits ?? 0,
    worktreeThreads: o.worktreeThreads,
    forkThreads: o.forkThreads,
    wallClockActiveSeconds: o.wallClockActiveSeconds ?? 0,
    busiestHourAgentSeconds: o.busiestHourAgentSeconds ?? 0,
    busiestHourAt: o.busiestHourAt ?? null,
    providerRelays: o.providerRelays ?? [],
    subagentsSpawned: o.tools.subagentsSpawned,
    activeAgentHours,
    activeAgentSeconds: o.activeAgentSeconds,
    longestTurnSeconds: o.longestTurnSeconds,
    interruptedRuns: o.interruptedRuns ?? 0,
    peakConcurrentAgents,
    peakConcurrentThreads: Math.max(o.peakConcurrentThreads ?? 0, o.userThreads > 0 ? 1 : 0),
    peakConcurrentSubagents: o.peakConcurrentSubagents ?? 0,
    peakConcurrentAt: o.peakConcurrentAt ?? null,
    medianPromptMinute: o.medianPromptMinute ?? null,
    providerHandoffs: o.tools.providerHandoffs,
    costUsd: u.costUsd,
    cacheSavingsUsd: u.cacheSavingsUsd,
    totalTokens: summary.totalTokens,
    cacheHitRate: summary.cacheHitRate,
    usageStatus: u.status,
    activeDays,
    dailyBars,
    streak,
    busiestDays: busiestDays.slice(0, 2),
    busiestCount,
    hourly,
    peakHour,
    timing,
    timingWindowCount: windowCount,
    modelHabit,
    modelCount: rankedModels.length,
    modelRows,
    horizonModels,
    modelTimeline: buildModelTimeline(u.monthlyModels ?? [], rankedModels[0]?.key),
    modelUsesTokens,
    topModelShort,
    isEmpty,
    isUsageOnly,
    isShortHistory,
    slideIds,
  };
}
