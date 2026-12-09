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

// First-party entries win when several providers list the same bare model name.
const FIRST_PARTY_PREFIXES = ["anthropic/", "openai/", "gemini/", "xai/", "vertex_ai/"];

function prefixRank(key: string): number {
  const rank = FIRST_PARTY_PREFIXES.findIndex((prefix) => key.startsWith(prefix));
  return rank === -1 ? FIRST_PARTY_PREFIXES.length : rank;
}

/** Token counts for work a turn has not finished reporting yet. */
export interface LiveTokens {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

export interface LiveTurn {
  readonly id: string;
  readonly model: string | null;
  readonly usage: LiveTokens & { readonly updatedAt: string };
}

/** Turns with a live usage snapshot but no final totals: running, interrupted or cancelled. */
export function liveTurnsOf(
  turns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "id" | "model" | "tokenUsage" | "turnTokenUsage">
  >,
): LiveTurn[] {
  return turns.flatMap((turn) => {
    const usage = turn.tokenUsage;
    if (turn.turnTokenUsage !== undefined || usage === undefined) return [];
    return [
      {
        id: turn.id,
        model: turn.model ?? null,
        usage: {
          inputTokens: usage.inputTokens ?? 0,
          cachedInputTokens: usage.cachedInputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          updatedAt: usage.updatedAt,
        },
      },
    ];
  });
}

/**
 * Adds in-flight turns to settled totals. A live snapshot describes only the latest model request,
 * so `estimates` carries the sum over the requests seen so far; without one, the snapshot alone is
 * the lower bound.
 */
export function addLiveTurns(
  totals: ThreadTotals,
  live: ReadonlyArray<LiveTurn>,
  estimates: ReadonlyMap<string, LiveTokens>,
  fallbackModel: string | null,
): ThreadTotals {
  if (live.length === 0) return totals;
  const byModel = new Map<string, ModelTokens>();
  for (const [model, tokens] of totals.byModel) byModel.set(model, { ...tokens });
  let inputTokens = totals.inputTokens;
  let cachedInputTokens = totals.cachedInputTokens;
  let outputTokens = totals.outputTokens;
  for (const turn of live) {
    const tokens = estimates.get(turn.id) ?? turn.usage;
    inputTokens += tokens.inputTokens;
    cachedInputTokens += tokens.cachedInputTokens;
    outputTokens += tokens.outputTokens;
    const model = turn.model ?? fallbackModel ?? "unknown";
    const entry = byModel.get(model) ?? {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
    };
    entry.inputTokens += tokens.inputTokens;
    entry.cachedInputTokens += tokens.cachedInputTokens;
    entry.outputTokens += tokens.outputTokens;
    byModel.set(model, entry);
  }
  return {
    ...totals,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    turns: totals.turns + live.length,
    byModel,
  };
}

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

/** Reads LiteLLM's public price document, the same shape T3's server prices usage from. */
export function parsePriceTable(document: unknown): PriceTable {
  const table = new Map<string, ModelPrice>();
  const aliases = new Map<string, { readonly rank: number; readonly price: ModelPrice }>();
  if (typeof document !== "object" || document === null) return table;
  for (const [rawKey, raw] of Object.entries(document)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const input = entry.input_cost_per_token;
    const output = entry.output_cost_per_token;
    if (typeof input !== "number" || typeof output !== "number") continue;
    const read = entry.cache_read_input_token_cost;
    const write = entry.cache_creation_input_token_cost;
    const price: ModelPrice = {
      input,
      output,
      cacheRead: typeof read === "number" ? read : null,
      cacheWrite: typeof write === "number" ? write : null,
    };
    const key = rawKey.toLowerCase();
    table.set(key, price);
    // Many models are only listed under a provider prefix, so also index the bare name.
    const slash = key.lastIndexOf("/");
    if (slash === -1) continue;
    const bare = key.slice(slash + 1);
    const rank = prefixRank(key);
    if ((aliases.get(bare)?.rank ?? Infinity) > rank) aliases.set(bare, { rank, price });
  }
  for (const [bare, { price }] of aliases) {
    if (!table.has(bare)) table.set(bare, price);
  }
  return table;
}

// Cursor names carry thinking, effort and speed suffixes the price table does not list.
const CURSOR_VARIANT_SUFFIX =
  /(?:-thinking)?(?:-(?:none|minimal|low|medium|high|xhigh|max))?(?:-fast)?$/u;

export function lookupPrice(table: PriceTable, model: string): ModelPrice | null {
  const id = model.toLowerCase().trim();
  const bracket = id.indexOf("[");
  const unbracketed = bracket === -1 ? id : id.slice(0, bracket);
  const bare = unbracketed.includes("/")
    ? unbracketed.slice(unbracketed.lastIndexOf("/") + 1)
    : unbracketed;
  const withoutDate = bare.replace(/-\d{8}$/u, "");
  const withoutVariant = withoutDate.replace(/^cursor-/u, "").replace(CURSOR_VARIANT_SUFFIX, "");
  return (
    table.get(unbracketed) ??
    table.get(bare) ??
    table.get(withoutDate) ??
    table.get(withoutVariant) ??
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
    maximumFractionDigits: value >= 100 ? 0 : 2,
  }).format(value);
}
