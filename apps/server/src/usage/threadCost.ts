import type {
  OrchestrationV2ProviderTurn,
  ThreadUsageCost,
  UsageCategoryCost,
  UsageTokenTotals,
} from "@t3tools/contracts";
import { EMPTY_TOTALS } from "@t3tools/provider-core/server/usage";
import type { Mutable } from "effect/Types";

import type { ProjectionTurnUsage } from "../orchestration-v2/ProjectionStore.ts";
import { applyModelAlias } from "./usageAggregation.ts";
import {
  addCategoryCost,
  priceUsageWithCacheSavings,
  recordRate,
  type PricedRecord,
  type RateTable,
} from "./usagePricing.ts";

export interface ThreadCostPricing {
  readonly rates: RateTable;
  readonly priceOverrides: RateTable;
  readonly modelAliases: ReadonlyMap<string, string>;
  /** The usage provider a driver's turns belong to. */
  readonly providerFor: (driver: string | null) => string | undefined;
  readonly rateModelFor?: (provider: string, model: string) => string | undefined;
}

const FINISHED: ReadonlySet<OrchestrationV2ProviderTurn["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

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
  let costUsd: number | null = null;
  let categoryCostUsd: UsageCategoryCost | null = null;
  let estimated = false;
  let turnsWithoutUsage = 0;
  const unpricedModels = new Set<string>();

  for (const turn of turns) {
    const usage = turn.turnTokenUsage;
    if (usage?.localCommand === true) continue;
    if (
      usage === null ||
      usage.usageStatus === "unavailable" ||
      (usage.inputTokens === undefined && usage.outputTokens === undefined)
    ) {
      if (FINISHED.has(turn.status)) turnsWithoutUsage += 1;
      continue;
    }
    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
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
    if (
      usage.usageStatus === "partial" ||
      usage.inputTokens === undefined ||
      usage.outputTokens === undefined
    ) {
      estimated = true;
    }
    const named = reported.length === 1 ? reported[0] : (turn.model ?? reported[0]);
    // A turn that names no model is priced as its run's model, which may not be the one that ran.
    if (named === undefined || named === null) estimated = true;
    const model = named ?? turn.fallbackModel;
    if (model === undefined || model === null) continue;
    const provider = pricing.providerFor(turn.driver) ?? turn.driver ?? "unknown";
    const rateModel = pricing.rateModelFor?.(provider, model);
    const record = applyModelAlias(
      { provider, model, ...(rateModel === undefined || rateModel === model ? {} : { rateModel }) },
      pricing.modelAliases,
      pricing.rates,
      pricing.rateModelFor,
    );
    const priceable: PricedRecord = {
      model: record.model,
      ...(record.rateModel === undefined ? {} : { rateModel: record.rateModel }),
      totals: turnTotals,
      speed: "standard",
      reportedCostUsd: null,
    };
    const rate =
      pricing.priceOverrides.get(record.model.trim()) ?? recordRate(pricing.rates, priceable);
    if (rate === null) {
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
    const priced = priceUsageWithCacheSavings(
      pricing.rates,
      priceable,
      new Map([[record.model.trim(), { ...rate, contextTiers: [] }]]),
    );
    costUsd = (costUsd ?? 0) + priced.costUsd;
    categoryCostUsd = addCategoryCost(categoryCostUsd, priced.categoryCostUsd);
  }

  return {
    totals,
    costUsd,
    categoryCostUsd,
    estimated,
    unpricedModels: [...unpricedModels],
    turnsWithoutUsage,
  };
}
