import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import { priceUsageWithCacheSavings, type RateTable } from "../usage/usagePricing.ts";

export const TurnSpend = Schema.NullOr(
  Schema.Struct({
    tokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    costUsd: Schema.NullOr(
      Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
    ),
  }),
);
export type TurnSpend = typeof TurnSpend.Type;

// The context meter describes the last request. Only complete turn counters are additive.
export function turnSpend(
  turns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "model" | "turnTokenUsage">>,
  rates: RateTable | null,
  overrides: RateTable,
): TurnSpend {
  if (turns.length === 0) return null;
  let tokens = 0;
  let costUsd: number | null = 0;
  for (const turn of turns) {
    const usage = turn.turnTokenUsage;
    if (usage?.usageStatus !== "complete" || (usage.hasSubagents && !usage.otherUsage)) return null;
    const other = (usage.otherUsage?.inputTokens ?? 0) + (usage.otherUsage?.outputTokens ?? 0);
    const cached = usage.cachedInputTokens ?? 0;
    const written = usage.cacheCreationTokens ?? 0;
    const uncached = usage.inputTokens - cached - written;
    if (uncached < 0) return null;
    tokens += usage.inputTokens + usage.outputTokens + other;
    if (!Number.isSafeInteger(tokens)) return null;
    if (usage.reportedCostUsd !== undefined && costUsd !== null) {
      costUsd += usage.reportedCostUsd;
      continue;
    }
    const model = usage.models?.[0] ?? turn.model;
    if (costUsd === null || other > 0 || !model || (usage.models?.length ?? 0) > 1) {
      costUsd = null;
      continue;
    }
    const price = priceUsageWithCacheSavings(
      rates ?? new Map(),
      {
        model,
        speed: "standard",
        reportedCostUsd: null,
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: written,
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.reasoningTokens ?? 0,
        },
      },
      overrides,
    );
    costUsd = price.costSource === "unpriced" ? null : costUsd + price.costUsd;
  }
  return { tokens, costUsd };
}

// Recreated on each workflow replay. Each journaled turn is charged once in that pass.
export function makeBudget(tokenBudget: number | undefined, costBudgetUsd: number | undefined) {
  let tokens = 0;
  let costUsd = 0;
  return {
    price: costBudgetUsd !== undefined,
    charge(spend: TurnSpend) {
      if (!spend) return "Ultracode usage unavailable. Stopped before launching another turn.";
      tokens += spend.tokens;
      if (tokenBudget !== undefined && tokens >= tokenBudget)
        return `Ultracode token budget reached (${tokens}/${tokenBudget}).`;
      if (costBudgetUsd !== undefined) {
        if (spend.costUsd === null)
          return "Ultracode cost unavailable. Stopped before launching another turn.";
        costUsd += spend.costUsd;
        if (costUsd >= costBudgetUsd - 4 * Number.EPSILON * costBudgetUsd)
          return `Ultracode estimated cost budget reached ($${costUsd.toFixed(6)} / $${costBudgetUsd}).`;
      }
      return undefined;
    },
  };
}
export type UltracodeBudget = ReturnType<typeof makeBudget>;
