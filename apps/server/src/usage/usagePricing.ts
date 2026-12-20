import type {
  UsageCategoryCost,
  UsageCostSource,
  UsageModelPriceOverride,
  UsageTokenTotals,
} from "@t3tools/contracts";

import type { UsageRecord, UsageSpeed } from "@t3tools/provider-core/server/usage";

export interface TokenRates {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  /** Null when unpublished; cost estimation falls back to input pricing while savings stay unknown. */
  readonly cacheReadCostPerToken: number | null;
  readonly cacheCreationCostPerToken: number;
  /** Cache writes with a 1-hour TTL; the 5-minute rate when unpublished. */
  readonly cacheCreation1hCostPerToken: number;
}

interface SpeedRates extends TokenRates {
  readonly fast: TokenRates | null;
  readonly ultrafast: TokenRates | null;
}

/** A request whose prompt exceeds `thresholdTokens` bills every token at this tier. */
interface ContextTier {
  readonly thresholdTokens: number;
  readonly rate: SpeedRates;
}

/** Omits LiteLLM's flex and batches variants, which transcripts do not record. */
export interface ModelRate extends SpeedRates {
  /** Sorted by descending threshold. */
  readonly contextTiers: readonly ContextTier[];
}

export type RateTable = ReadonlyMap<string, ModelRate>;

export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>,
): RateTable {
  return new Map(
    Object.entries(overrides).map(([model, prices]) => {
      const cacheCreationCostPerToken =
        (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000;
      return [
        model.trim(),
        {
          inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
          outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
          cacheReadCostPerToken:
            (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
          cacheCreationCostPerToken,
          cacheCreation1hCostPerToken: cacheCreationCostPerToken,
          fast: null,
          ultrafast: null,
          contextTiers: [],
        },
      ];
    }),
  );
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown, min = -Infinity): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= min ? value : null;
}

// Missing cache write rates fall back to input pricing (1-hour to 5-minute); an unpublished cache read rate stays null.
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
  outputFallback?: number,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheWriteRate = (
    name: string,
    field: "cacheCreationCostPerToken" | "cacheCreation1hCostPerToken",
    fallback = input,
  ) =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.inputCostPerToken > 0
      ? (standard[field] / standard.inputCostPerToken) * input
      : fallback);
  const cacheReadCostPerToken =
    finiteNumber(entry[`cache_read_input_token_cost${suffix}`]) ??
    (standard !== undefined &&
    standard.cacheReadCostPerToken !== null &&
    standard.inputCostPerToken > 0
      ? (standard.cacheReadCostPerToken / standard.inputCostPerToken) * input
      : null);
  const cacheCreationCostPerToken = cacheWriteRate(
    "cache_creation_input_token_cost",
    "cacheCreationCostPerToken",
  );
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken,
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken: cacheWriteRate(
      "cache_creation_input_token_cost_above_1hr",
      "cacheCreation1hCostPerToken",
      cacheCreationCostPerToken,
    ),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken:
      rates.cacheReadCostPerToken === null ? null : rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
    cacheCreation1hCostPerToken: rates.cacheCreation1hCostPerToken * multiple,
  };
}

function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, standard: TokenRates, suffix = ""): SpeedRates {
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast:
      multiple === null
        ? readTokenRates(entry, `${suffix}_priority`, standard)
        : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  };
}

const CONTEXT_TIER_INPUT_KEY =
  /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

// Fields a tier omits fall back to base rates, so a priority-only tier still prices standard requests at base.
function readContextTiers(entry: LiteLlmEntry, base: TokenRates): ContextTier[] {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match !== null) thresholds.add(match[1]!);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = `_above_${threshold}k_tokens`;
      const standard = readTokenRates(entry, suffix, base, base.outputCostPerToken) ?? base;
      return {
        thresholdTokens: Number(threshold) * 1_000,
        rate: readSpeedRates(entry, standard, suffix),
      };
    })
    .toSorted((a, b) => b.thresholdTokens - a.thresholdTokens);
}

const TIER_PRICE_FIELDS = [
  "input_cost_per_token",
  "output_cost_per_token",
  "cache_read_input_token_cost",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
];

// LiteLLM's tiered_pricing lists contiguous prompt ranges; any malformed tier voids the whole block.
function readTieredPricing(entry: LiteLlmEntry, match?: TokenRates): ModelRate | null {
  const raw = entry["tiered_pricing"];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const multiple = fastMultiplier(entry);
  const tiers: { start: number; end: number; rate: SpeedRates }[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const tier = item as LiteLlmEntry;
    const range = tier["range"];
    if (!Array.isArray(range) || range.length !== 2) return null;
    const start = finiteNumber(range[0], 0);
    const end = finiteNumber(range[1], 0);
    const rates = readTokenRates(tier, "");
    const invalidPrice = TIER_PRICE_FIELDS.some(
      (field) => tier[field] != null && finiteNumber(tier[field], 0) === null,
    );
    if (start === null || end === null || start >= end || rates === null || invalidPrice) {
      return null;
    }
    tiers.push({
      start,
      end,
      rate: {
        ...rates,
        fast: multiple === null ? null : scaleTokenRates(rates, multiple),
        ultrafast: null,
      },
    });
  }
  tiers.sort((a, b) => a.start - b.start);
  const first = tiers[0]!;
  if (first.start !== 0) return null;
  if (match && first.rate.inputCostPerToken !== match.inputCostPerToken) return null;
  if (match && first.rate.outputCostPerToken !== match.outputCostPerToken) return null;
  const contextTiers: ContextTier[] = [];
  for (let i = tiers.length - 1; i > 0; i--) {
    if (tiers[i - 1]!.end !== tiers[i]!.start) return null;
    contextTiers.push({ thresholdTokens: tiers[i]!.start, rate: tiers[i]!.rate });
  }
  return { ...first.rate, contextTiers };
}

// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "meta",
  "minimax",
  "mistral",
  "moonshot",
  "openai",
  "xai",
  "zai",
]);

/** Drops models missing input or output rates to avoid understating cost. */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  const aliasTargets = new Map<string, string>();
  const tieredOnly = new Map<string, ModelRate>();
  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    const standard = readTokenRates(entry, "");
    if (standard === null) {
      const tiered = readTieredPricing(entry);
      const target = entry["alias_of"];
      if (tiered !== null) tieredOnly.set(key, tiered);
      else if (typeof target === "string") aliasTargets.set(key, normalizeRateKey(target));
      continue;
    }
    const flat = readContextTiers(entry, standard);
    const contextTiers =
      flat.length > 0 ? flat : (readTieredPricing(entry, standard)?.contextTiers ?? []);
    table.set(key, { ...readSpeedRates(entry, standard), contextTiers });
  }
  addBareNames(table);

  // Aliases come after priced entries so they cannot void or replace a bare name a priced entry already supplies.
  addAliases(table, aliasTargets);
  // Tiered-only entries fill only names no flat entry claims, so they cannot void or revive a flat bare name.
  const reserved = new Set(table.keys());
  for (const key of table.keys())
    reserved.add(key.includes("/") ? bareModelName(key) : bedrockBaseModelName(key));
  for (const key of tieredOnly.keys())
    if (!key.includes("/") && reserved.has(key)) tieredOnly.delete(key);
  addBareNames(tieredOnly, reserved);
  addAliases(tieredOnly, aliasTargets, reserved);
  for (const [key, rate] of tieredOnly) if (!table.has(key)) table.set(key, rate);

  return table;
}

function addAliases(
  table: Map<string, ModelRate>,
  aliasTargets: ReadonlyMap<string, string>,
  reserved?: ReadonlySet<string>,
) {
  const aliases = new Map<string, ModelRate>();
  for (const [key, target] of aliasTargets) {
    if (table.has(key) || reserved?.has(key)) continue;
    let next: string | undefined = target;
    // Bounded so a cyclic alias_of chain cannot loop forever.
    for (let hops = 0; next !== undefined && hops <= aliasTargets.size; hops++) {
      const rate = table.get(next);
      if (rate !== undefined) {
        aliases.set(key, rate);
        break;
      }
      next = aliasTargets.get(next);
    }
  }
  for (const [key, rate] of aliases) table.set(key, rate);
  addBareNames(table, reserved);
}

function addBareNames(table: Map<string, ModelRate>, reserved?: ReadonlySet<string>) {
  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias) || reserved?.has(alias)) continue;
    const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  for (const [alias, { rate }] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
  );
}

function sameSpeedRates(a: SpeedRates, b: SpeedRates): boolean {
  return (
    sameTokenRates(a, b) &&
    sameTokenRates(a.fast, b.fast) &&
    sameTokenRates(a.ultrafast, b.ultrafast)
  );
}

function sameModelRate(a: ModelRate, b: ModelRate): boolean {
  return (
    sameSpeedRates(a, b) &&
    a.contextTiers.length === b.contextTiers.length &&
    a.contextTiers.every((tier, index) => {
      const other = b.contextTiers[index]!;
      return (
        tier.thresholdTokens === other.thresholdTokens && sameSpeedRates(tier.rate, other.rate)
      );
    })
  );
}

/** Whether two tables price every model, alias and speed identically, regardless of key order. */
export function sameRateTable(a: RateTable, b: RateTable): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, rate] of a) {
    const other = b.get(key);
    if (other === undefined || !sameModelRate(rate, other)) return false;
  }
  return true;
}

// Alias merging compares effective cache read prices so an omitted rate matches an explicit input-rate entry while keeping savings unknown.
function mergeTokenRates(a: TokenRates, b: TokenRates): TokenRates | null {
  if (
    a.inputCostPerToken !== b.inputCostPerToken ||
    a.outputCostPerToken !== b.outputCostPerToken ||
    (a.cacheReadCostPerToken ?? a.inputCostPerToken) !==
      (b.cacheReadCostPerToken ?? b.inputCostPerToken) ||
    a.cacheCreationCostPerToken !== b.cacheCreationCostPerToken ||
    a.cacheCreation1hCostPerToken !== b.cacheCreation1hCostPerToken
  ) {
    return null;
  }
  return {
    inputCostPerToken: a.inputCostPerToken,
    outputCostPerToken: a.outputCostPerToken,
    cacheReadCostPerToken:
      a.cacheReadCostPerToken === null || b.cacheReadCostPerToken === null
        ? null
        : a.cacheReadCostPerToken,
    cacheCreationCostPerToken: a.cacheCreationCostPerToken,
    cacheCreation1hCostPerToken: a.cacheCreation1hCostPerToken,
  };
}

// Resellers often omit speed and context tiers, so a missing tier fills from the other entry instead of conflicting.
function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const base = mergeTokenRates(a, b);
  if (base === null) return null;
  const fast =
    a.fast === null ? b.fast : b.fast === null ? a.fast : mergeTokenRates(a.fast, b.fast);
  if (a.fast !== null && b.fast !== null && fast === null) return null;
  const ultrafast =
    a.ultrafast === null
      ? b.ultrafast
      : b.ultrafast === null
        ? a.ultrafast
        : mergeTokenRates(a.ultrafast, b.ultrafast);
  if (a.ultrafast !== null && b.ultrafast !== null && ultrafast === null) return null;
  return { ...base, fast, ultrafast };
}

function mergeContextTiers(
  a: readonly ContextTier[],
  b: readonly ContextTier[],
): readonly ContextTier[] | null {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  if (a.length !== b.length) return null;
  const merged: ContextTier[] = [];
  for (const [index, tier] of a.entries()) {
    const other = b[index]!;
    const rate = mergeSpeedRates(tier.rate, other.rate);
    if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null;
    merged.push({ thresholdTokens: tier.thresholdTokens, rate });
  }
  return merged;
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const speeds = mergeSpeedRates(a, b);
  const contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers);
  return speeds === null || contextTiers === null ? null : { ...speeds, contextTiers };
}

function promptTokens(totals: UsageTokenTotals): number {
  return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
}

// A tier without the requested speed keeps the base tier's rate for that speed.
function ratesAt(
  rate: ModelRate,
  speed: UsageSpeed,
  totals: UsageTokenTotals,
  modelCalls?: number,
): TokenRates {
  // Tiers apply per request; a multi-call turn sums its calls, so compare the average.
  const prompt = promptTokens(totals) / Math.max(1, modelCalls ?? 1);
  const tier = rate.contextTiers.find((tier) => prompt > tier.thresholdTokens)?.rate;
  if (speed === "standard") return tier ?? rate;
  return tier?.[speed] ?? rate[speed] ?? tier ?? rate;
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

// Only Bedrock's base ID gives a bare alias; its regional (us., eu.) and GovCloud IDs carry markups.
function bedrockBaseModelName(key: string): string {
  return key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key;
}

// Price Claude's bracketed context variants at the base tier, the only name the rate table knows.
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

// Synthetic messages are unbilled; bare family names are generation-ambiguous and remain unpriced.
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

// Immutable tables permit caching rates across twice-per-record pricing lookups.
const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  let resolved = resolvedRates.get(table);
  if (resolved === undefined) {
    resolved = new Map();
    resolvedRates.set(table, resolved);
  }
  let rate = resolved.get(model);
  if (rate === undefined) {
    rate = resolveRate(table, model);
    resolved.set(model, rate);
  }
  return rate;
}

/** A priceable model the table has no rate for; a newer table may list it. */
export function isUnlistedModel(table: RateTable, model: string): boolean {
  const bareName = bareModelName(stripVariantSuffix(normalizeRateKey(model)));
  return (
    bareName.length > 0 && !UNPRICEABLE_MODELS.has(bareName) && lookupRate(table, model) === null
  );
}

function resolveRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
  return table.get(key) ?? null;
}

export type PricedRecord = Pick<
  UsageRecord,
  | "model"
  | "rateModel"
  | "totals"
  | "cacheCreation1hTokens"
  | "speed"
  | "modelCalls"
  | "reportedCostUsd"
>;

function recordRate(table: RateTable, record: PricedRecord): ModelRate | null {
  const rate = record.rateModel === undefined ? null : lookupRate(table, record.rateModel);
  return rate ?? lookupRate(table, record.model);
}

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
  readonly categoryCostUsd: UsageCategoryCost | null;
  readonly speedPremiumUsd: number;
}

export interface PricedUsageWithSavings extends PricedUsage {
  readonly cacheSavingsUsd: number | null;
}

function costByCategory(record: PricedRecord, rates: TokenRates): UsageCategoryCost {
  const { totals } = record;
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, totals.cacheCreationTokens);
  return {
    input: totals.uncachedInputTokens * rates.inputCostPerToken,
    cacheRead: totals.cachedInputTokens * (rates.cacheReadCostPerToken ?? rates.inputCostPerToken),
    cacheWrite:
      (totals.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken +
      oneHour * rates.cacheCreation1hCostPerToken,
    output: totals.outputTokens * rates.outputCostPerToken,
  };
}

function sumCategories(cost: UsageCategoryCost): number {
  return cost.input + cost.cacheRead + cost.cacheWrite + cost.output;
}

function recordCacheSavingsUsd(record: PricedRecord, rates: TokenRates): number | null {
  return rates.cacheReadCostPerToken === null
    ? null
    : record.totals.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken);
}

/** Single-pass pricing and cache-savings calculation to avoid repeating rate resolution per record. */
export function priceUsageWithCacheSavings(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): PricedUsageWithSavings {
  const { model, totals, reportedCostUsd } = record;
  const override = overrides?.get(model.trim());
  const reported =
    override === undefined &&
    reportedCostUsd !== null &&
    reportedCostUsd >= 0 &&
    Number.isFinite(reportedCostUsd)
      ? reportedCostUsd
      : null;
  const unsplit = (
    costUsd: number,
    costSource: UsageCostSource,
    savings: number | null,
  ): PricedUsageWithSavings => ({
    costUsd,
    costSource,
    categoryCostUsd: null,
    speedPremiumUsd: 0,
    cacheSavingsUsd: savings,
  });
  const rate = override ?? recordRate(table, record);
  if (rate === null) {
    return reported === null
      ? unsplit(0, "unpriced", null)
      : unsplit(reported, "providerReported", null);
  }

  const effectiveRates = ratesAt(rate, record.speed, totals, record.modelCalls);
  const savings = recordCacheSavingsUsd(record, effectiveRates);
  const listCost = costByCategory(record, effectiveRates);
  const listCostUsd = sumCategories(listCost);
  if (reported !== null && listCostUsd <= 0) return unsplit(reported, "providerReported", savings);
  const premiumUsd =
    record.speed === "standard"
      ? 0
      : listCostUsd -
        sumCategories(costByCategory(record, ratesAt(rate, "standard", totals, record.modelCalls)));
  const scale = reported === null ? 1 : reported / listCostUsd;
  return {
    costUsd: reported ?? listCostUsd,
    costSource: reported === null ? "modelPriced" : "providerReported",
    categoryCostUsd: {
      input: listCost.input * scale,
      cacheRead: listCost.cacheRead * scale,
      cacheWrite: listCost.cacheWrite * scale,
      output: listCost.output * scale,
    },
    speedPremiumUsd: premiumUsd * scale,
    cacheSavingsUsd: savings,
  };
}

/** Reasoning tokens are already included in outputTokens; do not charge twice. */
export function priceUsage(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): PricedUsage {
  const { cacheSavingsUsd: _savings, ...priced } = priceUsageWithCacheSavings(
    table,
    record,
    overrides,
  );
  return priced;
}

export function cacheSavingsUsd(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): number {
  const rate = overrides?.get(record.model.trim()) ?? recordRate(table, record);
  if (rate === null) return 0;
  return (
    recordCacheSavingsUsd(record, ratesAt(rate, record.speed, record.totals, record.modelCalls)) ??
    0
  );
}
