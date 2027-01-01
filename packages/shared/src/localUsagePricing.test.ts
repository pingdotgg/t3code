import { expect, it } from "vite-plus/test";
import type { LocalUsageRecord } from "@t3tools/contracts";
import { parseRateTable, estimateLocalUsage } from "./localUsagePricing.ts";

const record: LocalUsageRecord = {
  id: "id",
  timestampMs: 0,
  model: "test-model",
  speed: "standard",
  totals: {
    uncachedInputTokens: 10,
    cachedInputTokens: 20,
    cacheCreationTokens: 30,
    outputTokens: 40,
    reasoningTokens: 5,
  },
};

it("prices disjoint token channels and never charges reasoning a second time", () => {
  const rates = parseRateTable({
    "test-model": {
      input_cost_per_token: 1,
      output_cost_per_token: 2,
      cache_read_input_token_cost: 0.1,
      cache_creation_input_token_cost: 3,
    },
  });
  expect(estimateLocalUsage(rates, record)).toBe(182);
  expect(estimateLocalUsage(rates, { ...record, model: "unknown" })).toBeNull();
});

it("keeps missing cache or speed prices unpriced instead of assuming zero or standard prices", () => {
  const rates = parseRateTable({
    "test-model": { input_cost_per_token: 1, output_cost_per_token: 2 },
  });
  expect(estimateLocalUsage(rates, record)).toBeNull();
  const plain = {
    ...record,
    totals: { ...record.totals, cachedInputTokens: 0, cacheCreationTokens: 0 },
  };
  expect(estimateLocalUsage(rates, plain)).toBe(90);
  expect(estimateLocalUsage(rates, { ...plain, speed: "fast" })).toBeNull();
});

it("prices one-hour cache writes at the five-minute rate when no one-hour rate is listed", () => {
  const entry = {
    input_cost_per_token: 1,
    output_cost_per_token: 2,
    cache_read_input_token_cost: 0.1,
    cache_creation_input_token_cost: 3,
  };
  const oneHour = { ...record, cacheCreation1hTokens: 10 };
  expect(estimateLocalUsage(parseRateTable({ "test-model": entry }), oneHour)).toBe(182);
  const listed = { ...entry, cache_creation_input_token_cost_above_1hr: 6 };
  expect(estimateLocalUsage(parseRateTable({ "test-model": listed }), oneHour)).toBe(212);
});

it("uses explicit long-context and priority prices and refuses ambiguous reseller aliases", () => {
  const rates = parseRateTable({
    "openai/test-model": {
      input_cost_per_token: 1,
      output_cost_per_token: 2,
      input_cost_per_token_above_200k_tokens: 3,
      output_cost_per_token_above_200k_tokens: 4,
    },
    "vendor-a/ambiguous": { input_cost_per_token: 1, output_cost_per_token: 2 },
    "vendor-b/ambiguous": { input_cost_per_token: 3, output_cost_per_token: 4 },
  });
  const long = {
    ...record,
    totals: {
      ...record.totals,
      uncachedInputTokens: 200_001,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    },
  };
  expect(estimateLocalUsage(rates, long)).toBe(600_163);
  expect(estimateLocalUsage(rates, { ...long, model: "ambiguous" })).toBeNull();
});

it("does not price long-context priority requests at the short-context priority rate", () => {
  const rates = parseRateTable({
    "test-model": {
      input_cost_per_token: 1,
      output_cost_per_token: 2,
      input_cost_per_token_priority: 2,
      output_cost_per_token_priority: 4,
      input_cost_per_token_above_200k_tokens: 3,
      output_cost_per_token_above_200k_tokens: 6,
    },
  });
  const long = {
    ...record,
    speed: "fast" as const,
    totals: {
      ...record.totals,
      uncachedInputTokens: 200_001,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    },
  };
  expect(estimateLocalUsage(rates, long)).toBeNull();
});

it("does not infer individual context tiers from an aggregate call count", () => {
  const rates = parseRateTable({
    "test-model": {
      input_cost_per_token: 1,
      output_cost_per_token: 2,
      input_cost_per_token_above_200k_tokens: 3,
      output_cost_per_token_above_200k_tokens: 4,
    },
  });
  const combined = {
    ...record,
    modelCalls: 2,
    totals: {
      ...record.totals,
      uncachedInputTokens: 400_000,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    },
  };
  expect(estimateLocalUsage(rates, combined)).toBeNull();
  expect(
    estimateLocalUsage(rates, {
      ...combined,
      totals: { ...combined.totals, uncachedInputTokens: 10 },
    }),
  ).toBe(90);
});

const perToken = (cost: number) => ({
  input_cost_per_token: cost,
  output_cost_per_token: cost,
  cache_read_input_token_cost: cost,
  cache_creation_input_token_cost: cost,
});
const priceOf = (rates: ReturnType<typeof parseRateTable>, model: string) =>
  estimateLocalUsage(rates, { ...record, model });

it("prices a name listed only as alias_of at its target's rate", () => {
  const rates = parseRateTable({
    "gemini/gemini-4-helium": { alias_of: "gemini/gemini-helium" },
    "gemini/gemini-helium": perToken(1),
  });
  expect(priceOf(rates, "gemini/gemini-4-helium")).toBe(100);
  expect(priceOf(rates, "gemini-4-helium")).toBe(100);
});

it("leaves a bare name unpriced when an alias points at one of its conflicting entries", () => {
  const rates = parseRateTable({
    "provider-a/example-model": perToken(1),
    "provider-b/example-model": perToken(2),
    "provider-c/example-model": { alias_of: "provider-a/example-model" },
  });
  expect(priceOf(rates, "provider-c/example-model")).toBe(100);
  expect(priceOf(rates, "example-model")).toBeNull();
});

it("keeps a priced entry's bare name when aliases of it point at other prices", () => {
  const rates = parseRateTable({
    "fireworks_ai/routers/kimi-latest": perToken(2),
    "azure_ai/kimi-latest": { alias_of: "azure_ai/kimi-k3" },
    "azure_ai/kimi-k3": perToken(3),
  });
  expect(priceOf(rates, "kimi-latest")).toBe(200);
  expect(priceOf(rates, "azure_ai/kimi-latest")).toBe(300);
});

it("prices a bare name at the maker's alias_of rate over a reseller's price", () => {
  const resellers = { "fireworks_ai/routers/kimi-latest": perToken(2) };
  const makers = {
    "moonshot/kimi-latest": { alias_of: "moonshot/kimi-k3" },
    "moonshot/kimi-k3": perToken(3),
    short: { alias_of: "kimi-latest" },
    "moonshot/direct-model": perToken(5),
    "zai/direct-model": { alias_of: "moonshot/kimi-k3" },
  };
  for (const document of [
    { ...resellers, ...makers },
    { ...makers, ...resellers },
  ]) {
    const rates = parseRateTable(document);
    expect(priceOf(rates, "kimi-latest")).toBe(300);
    expect(priceOf(rates, "short")).toBe(300);
    expect(priceOf(rates, "direct-model")).toBe(500);
  }
});

it("keeps a reseller's price where the makers' aliases disagree", () => {
  const rates = parseRateTable({
    "fireworks_ai/kimi-latest": perToken(5),
    "fireworks_ai/kimi-k3": perToken(2),
    "moonshot/kimi-v3": perToken(3),
    "moonshot/kimi-k3": { alias_of: "moonshot/kimi-v3" },
    "moonshot/kimi-latest": { alias_of: "kimi-k3" },
    "zai/kimi-latest": { alias_of: "fireworks_ai/kimi-k3" },
    short: { alias_of: "kimi-latest" },
  });
  expect(priceOf(rates, "kimi-k3")).toBe(300);
  expect(priceOf(rates, "kimi-latest")).toBe(500);
  expect(priceOf(rates, "short")).toBe(500);
});

it("keeps resellers' prices where the makers' aliases depend on each other", () => {
  const circular = {
    "fireworks_ai/kimi-latest": perToken(5),
    "fireworks_ai/kimi-k3": perToken(2),
    "moonshot/kimi-k3": { alias_of: "kimi-latest" },
    "moonshot/kimi-latest": { alias_of: "kimi-k3" },
    "zai/kimi-latest": { alias_of: "fireworks_ai/kimi-k3" },
    short: { alias_of: "kimi-latest" },
  };
  for (const document of [circular, { ...circular, "reseller/unrelated": perToken(7) }]) {
    const rates = parseRateTable(document);
    expect(priceOf(rates, "kimi-latest")).toBe(500);
    expect(priceOf(rates, "kimi-k3")).toBe(200);
    expect(priceOf(rates, "short")).toBe(500);
  }
});
