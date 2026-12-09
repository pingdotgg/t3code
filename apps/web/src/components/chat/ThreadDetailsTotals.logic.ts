import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts";

/** Lifetime token and cost totals for a thread, summed over every kept provider turn. */
export interface ThreadTotals {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly turns: number;
  /** Tokens per model, so cost can be priced model by model. */
  readonly byModel: ReadonlyMap<string, ModelTokens>;
  /** True when some turns reported no usage, so the totals undercount. */
  readonly partial: boolean;
  /** Input/output counted from subagents and compaction, already included in the totals above. */
  readonly otherInputTokens: number;
  readonly otherOutputTokens: number;
  /** When the provider's prompt cache stops serving this thread, from the newest report. */
  readonly cacheExpiresAt: number | null;
}

export interface ModelTokens {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
}

export interface ModelPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
}

export type PriceTable = ReadonlyMap<string, ModelPrice>;

type TurnLike = Pick<OrchestrationV2ProviderTurn, "turnTokenUsage" | "model" | "tokenUsage">;

// turnTokenUsage input counts include cache reads and writes, so uncached input is derived.
export function sumThreadTotals(turns: ReadonlyArray<TurnLike>, fallbackModel: string | null) {
  const byModel = new Map<string, ModelTokens>();
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let counted = 0;
  let partial = false;
  let otherInputTokens = 0;
  let otherOutputTokens = 0;
  let cacheExpiresAt: number | null = null;
  let cacheReportedAt = -1;
  for (const turn of turns) {
    const live = turn.tokenUsage;
    if (live?.promptCacheExpiresAt !== undefined) {
      const reportedAt = Date.parse(live.updatedAt);
      const expires = Date.parse(live.promptCacheExpiresAt);
      if (Number.isFinite(expires) && reportedAt >= cacheReportedAt) {
        cacheReportedAt = reportedAt;
        cacheExpiresAt = expires;
      }
    }
    const usage = turn.turnTokenUsage;
    if (usage === undefined || usage.localCommand === true || usage.usageStatus === "unavailable") {
      if (usage?.localCommand !== true) partial = true;
      continue;
    }
    if (usage.usageStatus === "partial") partial = true;
    otherInputTokens += usage.otherUsage?.inputTokens ?? 0;
    otherOutputTokens += usage.otherUsage?.outputTokens ?? 0;
    const input = (usage.inputTokens ?? 0) + (usage.otherUsage?.inputTokens ?? 0);
    const output = (usage.outputTokens ?? 0) + (usage.otherUsage?.outputTokens ?? 0);
    const cached = usage.cachedInputTokens ?? 0;
    const created = usage.cacheCreationTokens ?? 0;
    inputTokens += input;
    cachedInputTokens += cached;
    cacheCreationTokens += created;
    outputTokens += output;
    counted += 1;
    const model = turn.model ?? usage.models?.[0] ?? fallbackModel ?? "unknown";
    const entry = byModel.get(model) ?? {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
    };
    entry.inputTokens += input;
    entry.cachedInputTokens += cached;
    entry.cacheCreationTokens += created;
    entry.outputTokens += output;
    byModel.set(model, entry);
  }
  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    turns: counted,
    byModel,
    partial,
    otherInputTokens,
    otherOutputTokens,
    cacheExpiresAt,
  } satisfies ThreadTotals;
}

/** Reads LiteLLM's public price document, the same shape T3's server prices usage from. */
export function parsePriceTable(document: unknown): PriceTable {
  const table = new Map<string, ModelPrice>();
  if (typeof document !== "object" || document === null) return table;
  for (const [key, raw] of Object.entries(document)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const input = entry.input_cost_per_token;
    const output = entry.output_cost_per_token;
    if (typeof input !== "number" || typeof output !== "number") continue;
    const read = entry.cache_read_input_token_cost;
    const write = entry.cache_creation_input_token_cost;
    table.set(key.toLowerCase(), {
      input,
      output,
      cacheRead: typeof read === "number" ? read : null,
      cacheWrite: typeof write === "number" ? write : null,
    });
  }
  return table;
}

export function lookupPrice(table: PriceTable, model: string): ModelPrice | null {
  const id = model.toLowerCase();
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  const withoutDate = bare.replace(/-\d{8}$/u, "");
  return (
    table.get(id) ??
    table.get(bare) ??
    table.get(withoutDate) ??
    table.get(`anthropic/${bare}`) ??
    table.get(`openai/${bare}`) ??
    null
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
    const price = lookupPrice(table, model);
    if (price === null) {
      unpriced.push(model);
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
    maximumFractionDigits: value >= 100 ? 0 : 2,
  }).format(value);
}
