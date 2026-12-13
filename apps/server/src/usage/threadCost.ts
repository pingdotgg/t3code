import type { ThreadUsageCost, UsageCategoryCost, UsageTokenTotals } from "@t3tools/contracts";
import { EMPTY_TOTALS, type ProviderUsageReader } from "@t3tools/provider-core/server/usage";
import type { Mutable } from "effect/Types";

import type { ProjectionTurnUsage } from "../orchestration-v2/ProjectionStore.ts";
import { applyModelAlias } from "./usageAggregation.ts";
import {
  addCategoryCost,
  costByCategory,
  recordRate,
  sumCategories,
  type RateTable,
} from "./usagePricing.ts";

interface ThreadCostPricing {
  readonly rates: RateTable;
  readonly priceOverrides: RateTable;
  readonly modelAliases: ReadonlyMap<string, string>;
  readonly usageByDriver: ReadonlyMap<
    string,
    Pick<ProviderUsageReader<unknown, never>, "provider" | "turnModel" | "rateModel">
  >;
  readonly rateModelFor?: (provider: string, model: string) => string | undefined;
}

/**
 * Sums a thread's recorded turn usage and prices each turn as one usage record at its model's base
 * rate, with the rate table, overrides and aliases of the usage summary. Turns that only ran a
 * local command are skipped.
 */
export function priceThreadTurns(
  pricing: ThreadCostPricing,
  turns: ReadonlyArray<ProjectionTurnUsage>,
): ThreadUsageCost {
  const totals: Mutable<UsageTokenTotals> = { ...EMPTY_TOTALS };
  let categoryCostUsd: UsageCategoryCost | null = null;
  let estimated = false;
  let turnsWithoutUsage = 0;
  let unpricedTokens = 0;
  const unpricedModels = new Set<string>();

  for (const turn of turns) {
    const usage = turn.turnTokenUsage;
    if (usage?.localCommand === true) continue;
    if (
      usage === null ||
      usage.usageStatus === "unavailable" ||
      (usage.inputTokens === undefined &&
        usage.outputTokens === undefined &&
        usage.cachedInputTokens === undefined &&
        usage.cacheCreationTokens === undefined &&
        usage.reasoningTokens === undefined)
    ) {
      if (turn.status !== "running" && turn.status !== "pending") turnsWithoutUsage += 1;
      continue;
    }
    // Partial reports can retain the subsets even when the parent counters are missing.
    const inputTokens =
      usage.inputTokens ?? (usage.cachedInputTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
    const outputTokens = usage.outputTokens ?? usage.reasoningTokens ?? 0;
    if (usage.usageStatus === "partial") estimated = true;
    if (inputTokens === 0 && outputTokens === 0) continue;
    // Input already includes cache reads and writes; output includes reasoning.
    const cachedInputTokens = Math.min(usage.cachedInputTokens ?? 0, inputTokens);
    const cacheCreationTokens = Math.min(
      usage.cacheCreationTokens ?? 0,
      inputTokens - cachedInputTokens,
    );
    const turnTotals: UsageTokenTotals = {
      uncachedInputTokens: inputTokens - cachedInputTokens - cacheCreationTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens: Math.min(usage.reasoningTokens ?? 0, outputTokens),
    };
    totals.uncachedInputTokens += turnTotals.uncachedInputTokens;
    totals.cachedInputTokens += turnTotals.cachedInputTokens;
    totals.cacheCreationTokens += turnTotals.cacheCreationTokens;
    totals.outputTokens += turnTotals.outputTokens;
    totals.reasoningTokens += turnTotals.reasoningTokens;

    const reported = usage.models ?? [];
    // Tokens of a turn that ran several models are not split by model, so its price is a guess.
    if (reported.length > 1) estimated = true;
    const named =
      turn.model !== null && reported.includes(turn.model)
        ? turn.model
        : (reported[0] ?? turn.model);
    if (named === null) estimated = true;
    const model = named ?? turn.fallbackModel;
    if (model === null) {
      unpricedTokens += inputTokens + outputTokens;
      continue;
    }
    const reader = turn.driver === null ? undefined : pricing.usageByDriver.get(turn.driver);
    const identity = reader?.turnModel?.(model) ?? { model };
    const rateModel = identity.rateModel ?? reader?.rateModel?.(identity.model);
    const record = applyModelAlias(
      {
        provider: reader?.provider ?? "unknown",
        model: identity.model,
        ...(rateModel === undefined ? {} : { rateModel }),
      },
      pricing.modelAliases,
      pricing.rates,
      pricing.rateModelFor,
    );
    const rate =
      pricing.priceOverrides.get(record.model.trim()) ?? recordRate(pricing.rates, record);
    if (rate === null) {
      unpricedTokens += inputTokens + outputTokens;
      unpricedModels.add(record.model);
      continue;
    }
    // Usage is summed per turn, so a context tier would price every request in it at the tier's
    // rate; and the 1-hour cache split is not recorded. Both leave the price a little low.
    if (
      rate.contextTiers.some((tier) => inputTokens > tier.thresholdTokens) ||
      (cacheCreationTokens > 0 &&
        rate.cacheCreation1hCostPerToken !== rate.cacheCreationCostPerToken)
    ) {
      estimated = true;
    }
    categoryCostUsd = addCategoryCost(
      categoryCostUsd,
      costByCategory({ totals: turnTotals }, rate),
    );
  }

  return {
    totals,
    costUsd: categoryCostUsd === null ? null : sumCategories(categoryCostUsd),
    categoryCostUsd: unpricedTokens > 0 ? null : categoryCostUsd,
    estimated: estimated || turnsWithoutUsage > 0 || unpricedTokens > 0,
    unpricedTokens,
    unpricedModels: [...unpricedModels],
    turnsWithoutUsage,
  };
}
