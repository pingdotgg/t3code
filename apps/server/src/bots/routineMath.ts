import type { RoutineHealth } from "@t3tools/contracts/bots";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

import { lookupRate, priceUsageWithCacheSavings, type RateTable } from "../usage/usagePricing.ts";

/**
 * List prices per million tokens by family, for models the rate table does not know yet, so a
 * run is never left without a cost. A cost from these is marked unpriced. Cache reads are a tenth.
 */
const FALLBACK_RATES = {
  opus: { input: 15, output: 75 },
  sonnet: { input: 3, output: 15 },
  haiku: { input: 1, output: 5 },
  other: { input: 3, output: 15 },
} as const;

const fallbackRate = (model: string) =>
  FALLBACK_RATES[
    (["opus", "sonnet", "haiku"] as const).find((family) => model.toLowerCase().includes(family)) ??
      "other"
  ];

export interface RunCost {
  readonly costUsd: number;
  /** False when any part of the run was priced from fallback rates. */
  readonly priced: boolean;
}

/** The estimated cost of a run's provider turns, from the tokens the provider reported. */
export function estimateRunCost(
  turns: ReadonlyArray<{ readonly model: string; readonly usage: TurnTokenUsage }>,
  table: RateTable,
): RunCost {
  let costUsd = 0;
  let priced = true;
  for (const { model, usage } of turns) {
    const input = usage.inputTokens ?? 0;
    const cached = usage.cachedInputTokens ?? 0;
    const cacheCreation = usage.cacheCreationTokens ?? 0;
    const known = lookupRate(table, model) !== null;
    if (!known || usage.usageStatus !== "complete") priced = false;
    const fallback = fallbackRate(model);
    const price = (totals: {
      uncachedInputTokens: number;
      cachedInputTokens: number;
      cacheCreationTokens: number;
      outputTokens: number;
    }) =>
      known
        ? priceUsageWithCacheSavings(table, {
            model,
            totals: { ...totals, reasoningTokens: 0 },
            reportedCostUsd: null,
            speed: "standard",
          }).costUsd
        : ((totals.uncachedInputTokens +
            totals.cacheCreationTokens +
            totals.cachedInputTokens / 10) *
            fallback.input +
            totals.outputTokens * fallback.output) /
          1_000_000;
    costUsd += price({
      uncachedInputTokens: Math.max(0, input - cached - cacheCreation),
      cachedInputTokens: cached,
      cacheCreationTokens: cacheCreation,
      outputTokens: usage.outputTokens ?? 0,
    });
    if (usage.otherUsage !== undefined) {
      costUsd += price({
        uncachedInputTokens: usage.otherUsage.inputTokens,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: usage.otherUsage.outputTokens,
      });
    }
  }
  return { costUsd, priced };
}

/** Runs needed before a median is worth alerting on. */
const MIN_RUNS_FOR_ALERT = 3;

/** A run costing this much or more is unusual for the bot: twice its median run. */
export function costAlertThreshold(earlierRunCosts: ReadonlyArray<number>): number | null {
  if (earlierRunCosts.length < MIN_RUNS_FOR_ALERT) return null;
  const sorted = earlierRunCosts.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  return median * 2;
}

export interface RecentRun {
  readonly status: string;
  /** `auth` when a connector refused the bot's credentials. */
  readonly failureKind?: string | null;
}

const FAILURES_BEFORE_PAUSE = 3;

const failed = (run: RecentRun) => run.status === "failed" || run.status === "stopped_cost_cap";

/** Health from recent runs, newest first. */
export function routineHealth(recent: ReadonlyArray<RecentRun>): RoutineHealth {
  const latest = recent[0];
  if (latest === undefined) return "ok";
  if (failed(latest) && latest.failureKind === "auth") return "auth_failed";
  if (startsFailureStreak(recent)) return "failing";
  return recent.slice(0, 5).some(failed) ? "degraded" : "ok";
}

/** The newest runs are a run of failures long enough to pause the routine. */
export function startsFailureStreak(recent: ReadonlyArray<RecentRun>): boolean {
  return (
    recent.length >= FAILURES_BEFORE_PAUSE && recent.slice(0, FAILURES_BEFORE_PAUSE).every(failed)
  );
}

/** The worse of several healths, for a bot over its routines. */
export function worstHealth(healths: ReadonlyArray<RoutineHealth>): RoutineHealth {
  const order: ReadonlyArray<RoutineHealth> = ["ok", "degraded", "failing", "auth_failed"];
  return healths.reduce<RoutineHealth>(
    (worst, health) => (order.indexOf(health) > order.indexOf(worst) ? health : worst),
    "ok",
  );
}
