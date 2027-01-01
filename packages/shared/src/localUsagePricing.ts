import type {
  LocalUsageModelRate as ModelRate,
  LocalUsageTokenRates as TokenRates,
  LocalUsageTokens as UsageTokenTotals,
  LocalUsageRecord,
} from "@t3tools/contracts";
type SpeedRates = Omit<ModelRate, "contextTiers">;
type ContextTier = ModelRate["contextTiers"][number];
type UsageSpeed = LocalUsageRecord["speed"];
export type RateTable = ReadonlyMap<string, ModelRate>;
type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  outputFallback?: number,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheRate = (name: string) => finiteNumber(entry[`${name}${suffix}`]);
  const cacheCreationCostPerToken = cacheRate("cache_creation_input_token_cost");
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: cacheRate("cache_read_input_token_cost"),
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken: cacheRate("cache_creation_input_token_cost_above_1hr"),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken:
      rates.cacheReadCostPerToken === null ? null : rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken:
      rates.cacheCreationCostPerToken === null ? null : rates.cacheCreationCostPerToken * multiple,
    cacheCreation1hCostPerToken:
      rates.cacheCreation1hCostPerToken === null
        ? null
        : rates.cacheCreation1hCostPerToken * multiple,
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
        ? readTokenRates(entry, `${suffix}_priority`)
        : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`),
  };
}

const CONTEXT_TIER_INPUT_KEY =
  /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;
function readContextTiers(entry: LiteLlmEntry, base: TokenRates): ContextTier[] {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match !== null) thresholds.add(match[1]!);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = `_above_${threshold}k_tokens`;
      const standard = readTokenRates(entry, suffix, base.outputCostPerToken) ?? base;
      return {
        thresholdTokens: Number(threshold) * 1_000,
        rate: readSpeedRates(entry, standard, suffix),
      };
    })
    .sort((a, b) => b.thresholdTokens - a.thresholdTokens);
}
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

export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  const aliasTargets = new Map<string, string>();
  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    const standard = readTokenRates(entry, "");
    if (standard === null) {
      const target = entry["alias_of"];
      if (typeof target === "string") aliasTargets.set(key, normalizeRateKey(target));
      continue;
    }
    table.set(key, {
      ...readSpeedRates(entry, standard),
      contextTiers: readContextTiers(entry, standard),
    });
  }
  const resellerNames = addBareNames(table);
  const corrections = correctResellerNames(table, aliasTargets, resellerNames);
  for (const [name, rate] of corrections) table.set(name, rate);

  // Aliases come after priced entries so they cannot void or replace a bare name a priced entry already supplies.
  const aliases = new Map<string, ModelRate>();
  for (const key of aliasTargets.keys()) {
    if (table.has(key)) continue;
    const end = aliasChainEnd(table, aliasTargets, key);
    if (end !== undefined) aliases.set(key, table.get(end)!);
  }
  for (const [key, rate] of aliases) table.set(key, rate);
  addBareNames(table);

  return table;
}

function isFirstParty(key: string): boolean {
  const slash = key.indexOf("/");
  return slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
}

function aliasChainEnd(
  table: RateTable,
  aliasTargets: ReadonlyMap<string, string>,
  key: string,
): string | undefined {
  let next = aliasTargets.get(key);
  // Bounded so a cyclic alias_of chain cannot loop forever.
  for (let hops = 0; next !== undefined && hops <= aliasTargets.size; hops++) {
    if (table.has(next)) return next;
    next = aliasTargets.get(next);
  }
  return undefined;
}

/**
 * A maker's own alias_of beats the bare name a reseller's price supplied. Names whose corrections
 * depend on each other in a circle keep the reseller's price, as do names the makers disagree on,
 * so the result never depends on entry order or on unrelated entries.
 */
function correctResellerNames(
  table: RateTable,
  aliasTargets: ReadonlyMap<string, string>,
  resellerNames: ReadonlySet<string>,
): Map<string, ModelRate> {
  const makerTargets = new Map<string, Set<string>>();
  for (const key of aliasTargets.keys()) {
    const name = bareModelName(key);
    if (table.has(key) || !isFirstParty(key) || !resellerNames.has(name)) continue;
    const end = aliasChainEnd(table, aliasTargets, key);
    if (end === undefined) continue;
    const held = makerTargets.get(name);
    if (held === undefined) makerTargets.set(name, new Set([end]));
    else held.add(end);
  }

  const reaches = (from: string, to: string, seen: Set<string>): boolean => {
    for (const target of makerTargets.get(from) ?? []) {
      if (target === to) return true;
      if (seen.has(target)) continue;
      seen.add(target);
      if (reaches(target, to, seen)) return true;
    }
    return false;
  };
  const corrections = new Map<string, ModelRate>();
  for (const name of makerTargets.keys()) {
    if (reaches(name, name, new Set())) corrections.set(name, table.get(name)!);
  }

  const correct = (name: string): ModelRate => {
    const targets = makerTargets.get(name);
    const settled = targets === undefined ? table.get(name)! : corrections.get(name);
    if (settled !== undefined) return settled;
    let merged: ModelRate | null | undefined;
    for (const target of targets!) {
      const rate = correct(target);
      merged = merged === undefined ? rate : merged && mergeAliasRate(merged, rate);
    }
    const rate = merged ?? table.get(name)!;
    corrections.set(name, rate);
    return rate;
  };
  for (const name of makerTargets.keys()) correct(name);
  return corrections;
}

/** Returns the bare names it took from a reseller's price rather than a model maker's. */
function addBareNames(table: Map<string, ModelRate>): Set<string> {
  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const firstParty = isFirstParty(key);
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  const resellerNames = new Set<string>();
  for (const [alias, { rate, firstParty }] of aliasCandidates) {
    if (rate === null) continue;
    table.set(alias, rate);
    if (!firstParty) resellerNames.add(alias);
  }
  return resellerNames;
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
function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast;
  const ultrafast = a.ultrafast ?? b.ultrafast;
  if (
    !sameTokenRates(a, b) ||
    !sameTokenRates(fast, b.fast ?? fast) ||
    !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)
  ) {
    return null;
  }
  return { ...a, fast, ultrafast };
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
function ratesAt(
  rate: ModelRate,
  speed: UsageSpeed,
  totals: UsageTokenTotals,
  modelCalls?: number,
): TokenRates | null {
  const prompt = promptTokens(totals);
  if ((modelCalls ?? 1) > 1 && rate.contextTiers.some((tier) => prompt > tier.thresholdTokens))
    return null;
  const tier = rate.contextTiers.find((tier) => prompt > tier.thresholdTokens)?.rate;
  if (speed === "standard") return tier ?? rate;
  return tier === undefined ? rate[speed] : tier[speed];
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}
function bedrockBaseModelName(key: string): string {
  return key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key;
}
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);
const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();

function lookupRate(table: RateTable, model: string): ModelRate | null {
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

function resolveRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
  return table.get(key) ?? null;
}

export function estimateLocalUsage(table: RateTable, record: LocalUsageRecord): number | null {
  const model =
    (record.rateModel ? lookupRate(table, record.rateModel) : null) ??
    lookupRate(table, record.model);
  if (model === null) return null;
  const rate = ratesAt(model, record.speed, record.totals, record.modelCalls);
  if (rate === null) return null;
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, record.totals.cacheCreationTokens);
  const channels = [
    [record.totals.uncachedInputTokens, rate.inputCostPerToken],
    [record.totals.outputTokens, rate.outputCostPerToken],
    [record.totals.cachedInputTokens, rate.cacheReadCostPerToken],
    [record.totals.cacheCreationTokens - oneHour, rate.cacheCreationCostPerToken],
    [oneHour, rate.cacheCreation1hCostPerToken ?? rate.cacheCreationCostPerToken],
  ] as const;
  let cost = 0;
  for (const [tokens, price] of channels) {
    if (tokens > 0 && price === null) return null;
    cost += tokens * (price ?? 0);
  }
  return Number.isFinite(cost) ? cost : null;
}
