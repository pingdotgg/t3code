import type {
  OrchestrationV2ModelRate,
  OrchestrationV2ThreadSpendThread,
} from "@t3tools/contracts";
import type { ModelTokens, ThreadTotals } from "@t3tools/shared/threadSpend";

export interface ModelPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
}

export type PriceTable = ReadonlyMap<string, ModelPrice>;

/** Adds two threads' totals, so a thread and its subagent threads read as one spend. */
export function mergeTotals(a: ThreadTotals, b: ThreadTotals): ThreadTotals {
  const byModel = new Map<string, ModelTokens>();
  for (const source of [a.byModel, b.byModel]) {
    for (const [model, tokens] of source) {
      const entry = byModel.get(model) ?? {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
      };
      entry.inputTokens += tokens.inputTokens;
      entry.cachedInputTokens += tokens.cachedInputTokens;
      entry.cacheCreationTokens += tokens.cacheCreationTokens;
      entry.outputTokens += tokens.outputTokens;
      byModel.set(model, entry);
    }
  }
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    turns: a.turns + b.turns,
    byModel,
    partial: a.partial || b.partial,
    otherInputTokens: a.otherInputTokens + b.otherInputTokens,
    otherOutputTokens: a.otherOutputTokens + b.otherOutputTokens,
    cacheExpiresAt: a.cacheExpiresAt,
  };
}

/** A subagent thread's server-summed totals, in the shape the card prices and merges. */
export function totalsFromSpend(thread: OrchestrationV2ThreadSpendThread): ThreadTotals {
  const byModel = new Map<string, ModelTokens>();
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  for (const { model, ...tokens } of thread.models) {
    byModel.set(model, { ...tokens });
    inputTokens += tokens.inputTokens;
    cachedInputTokens += tokens.cachedInputTokens;
    cacheCreationTokens += tokens.cacheCreationTokens;
    outputTokens += tokens.outputTokens;
  }
  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    turns: thread.turns,
    byModel,
    partial: thread.partial,
    otherInputTokens: thread.otherInputTokens,
    otherOutputTokens: thread.otherOutputTokens,
    cacheExpiresAt: null,
  };
}

/** Server-resolved rates, keyed by the model name the server was asked about. */
export function priceTableFromRates(rates: ReadonlyArray<OrchestrationV2ModelRate>): PriceTable {
  return new Map(
    rates.map((rate) => [
      rate.model,
      {
        input: rate.inputCostPerToken,
        output: rate.outputCostPerToken,
        cacheRead: rate.cacheReadCostPerToken,
        cacheWrite: rate.cacheCreationCostPerToken,
      },
    ]),
  );
}

export interface CostParts {
  readonly fresh: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export interface ModelCost {
  readonly model: string;
  readonly usd: number;
  readonly tokens: number;
}

export interface ThreadCost {
  readonly usd: number;
  readonly parts: CostParts;
  readonly models: readonly ModelCost[];
  /** Models with no known price; their tokens are not in `usd`. */
  readonly unpriced: readonly string[];
  /** Share of the priced cost that belongs to subagents and compaction. */
  readonly otherUsd: number;
}

export function priceThread(totals: ThreadTotals, table: PriceTable): ThreadCost {
  let fresh = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  const unpriced: string[] = [];
  const models: ModelCost[] = [];
  let pricedInput = 0;
  let pricedOutput = 0;
  let weightedInput = 0;
  let weightedOutput = 0;
  for (const [model, tokens] of totals.byModel) {
    const price = table.get(model) ?? null;
    if (price === null) {
      // Unpriced models still list with their tokens, at $0.
      unpriced.push(model);
      models.push({
        model,
        usd: 0,
        tokens: tokens.inputTokens + tokens.outputTokens,
      });
      continue;
    }
    const freshTokens = Math.max(
      0,
      tokens.inputTokens - tokens.cachedInputTokens - tokens.cacheCreationTokens,
    );
    const parts = {
      fresh: freshTokens * price.input,
      cacheRead: tokens.cachedInputTokens * (price.cacheRead ?? price.input),
      cacheWrite: tokens.cacheCreationTokens * (price.cacheWrite ?? price.input),
      output: tokens.outputTokens * price.output,
    };
    fresh += parts.fresh;
    cacheRead += parts.cacheRead;
    cacheWrite += parts.cacheWrite;
    output += parts.output;
    pricedInput += tokens.inputTokens;
    pricedOutput += tokens.outputTokens;
    weightedInput += tokens.inputTokens * price.input;
    weightedOutput += tokens.outputTokens * price.output;
    models.push({
      model,
      usd: parts.fresh + parts.cacheRead + parts.cacheWrite + parts.output,
      tokens: tokens.inputTokens + tokens.outputTokens,
    });
  }
  models.sort((a, b) => b.usd - a.usd);
  const usd = fresh + cacheRead + cacheWrite + output;
  // Subagent and compaction usage has no model of its own, so it is priced at the thread's
  // blended rate: an estimate, flagged as such in the UI.
  const blendedInput = pricedInput > 0 ? weightedInput / pricedInput : 0;
  const blendedOutput = pricedOutput > 0 ? weightedOutput / pricedOutput : 0;
  const otherUsd =
    totals.otherInputTokens * blendedInput + totals.otherOutputTokens * blendedOutput;
  return {
    usd,
    parts: { fresh, cacheRead, cacheWrite, output },
    models,
    unpriced,
    otherUsd: Math.min(usd, otherUsd),
  };
}

export function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return "<$0.01";
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: value >= 100 ? 0 : 2,
    maximumFractionDigits: value >= 100 ? 0 : 2,
  }).format(value);
}
