import { describe, expect, it } from "@effect/vitest";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";
import {
  cacheSavingsUsd,
  createOverrideRateTable,
  lookupRate,
  parseRateTable,
  priceUsageWithCacheSavings,
  priceUsage,
  sameRateTable,
} from "./usagePricing.ts";

const rate = (input: number, cacheRead?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

describe("usage pricing", () => {
  const totals = {
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
    cacheCreationTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
  };
  const record = (
    model: string,
    reportedCostUsd: number | null = null,
    speed: UsageSpeed = "standard",
  ) => ({
    model,
    totals,
    reportedCostUsd,
    speed,
  });

  it("keeps cache savings unknown when the cache read price is unpublished", () => {
    const unpublished = parseRateTable({ "example-model": rate(1e-6) });
    const fullPrice = parseRateTable({ "example-model": rate(1e-6, 1e-6) });
    expect(priceUsageWithCacheSavings(unpublished, record("example-model", 2))).toMatchObject({
      costUsd: 2,
      cacheSavingsUsd: null,
    });
    expect(priceUsageWithCacheSavings(unpublished, record("example-model"))).toMatchObject({
      costUsd: 8,
      cacheSavingsUsd: null,
    });
    expect(priceUsageWithCacheSavings(fullPrice, record("example-model")).cacheSavingsUsd).toBe(0);
    expect(sameRateTable(unpublished, fullPrice)).toBe(false);
  });

  it("merges aliases that differ only in whether the cache read price is published", () => {
    for (const document of [
      { "provider-a/mixed": rate(1e-6), "provider-b/mixed": rate(1e-6, 1e-6) },
      { "provider-b/mixed": rate(1e-6, 1e-6), "provider-a/mixed": rate(1e-6) },
    ]) {
      expect(priceUsageWithCacheSavings(parseRateTable(document), record("mixed"))).toMatchObject({
        costUsd: 8,
        costSource: "modelPriced",
        cacheSavingsUsd: null,
      });
    }
  });

  it("uses custom token rates ahead of public and provider-reported costs", () => {
    const table = parseRateTable({ "example-model": rate(1) });
    const overrides = createOverrideRateTable({
      "example-model": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 8,
        cacheReadCostPerMillionTokens: 0.5,
        cacheWriteCostPerMillionTokens: 3,
      },
    });

    for (const reportedCostUsd of [null, 99]) {
      expect(priceUsage(table, record("example-model", reportedCostUsd), overrides)).toMatchObject({
        costUsd: 13.5,
        costSource: "modelPriced",
      });
    }
    expect(cacheSavingsUsd(table, record("example-model"), overrides)).toBe(1.5);
  });

  it("falls back to estimates for negative costs but respects a reported zero", () => {
    const table = parseRateTable({ "example-model": rate(1e-6) });
    expect(priceUsage(table, record("example-model", -1))).toEqual(
      priceUsage(table, record("example-model")),
    );
    expect(priceUsage(table, record("unknown-model", -1))).toMatchObject({
      costUsd: 0,
      costSource: "unpriced",
    });
    expect(priceUsage(table, record("example-model", 0))).toMatchObject({
      costUsd: 0,
      costSource: "providerReported",
    });
  });

  it("splits cost by category and prices the speed premium", () => {
    const table = parseRateTable({
      "claude-opus-5-5": {
        ...rate(4e-6, 4e-7),
        cache_creation_input_token_cost: 5e-6,
        provider_specific_entry: { fast: 2 },
      },
    });
    const split = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
      input: expect.closeTo(input),
      cacheRead: expect.closeTo(cacheRead),
      cacheWrite: expect.closeTo(cacheWrite),
      output: expect.closeTo(output),
    });

    expect(priceUsage(table, record("claude-opus-5-5", null, "fast"))).toEqual({
      costUsd: expect.closeTo(58.8),
      costSource: "modelPriced",
      categoryCostUsd: split(8, 0.8, 10, 40),
      speedPremiumUsd: expect.closeTo(29.4),
    });
    expect(priceUsage(table, record("claude-opus-5-5", 29.4, "fast"))).toEqual({
      costUsd: 29.4,
      costSource: "providerReported",
      categoryCostUsd: split(4, 0.4, 5, 20),
      speedPremiumUsd: expect.closeTo(14.7),
    });
    expect(priceUsage(table, record("unknown-model", 29.4, "fast"))).toMatchObject({
      costUsd: 29.4,
      categoryCostUsd: null,
      speedPremiumUsd: 0,
    });
  });

  it("prices Codex priority and ultrafast requests at their published tier rates", () => {
    const table = parseRateTable({
      "gpt-6-astra": {
        ...rate(1e-5, 1e-6),
        input_cost_per_token_priority: 2e-5,
        output_cost_per_token_priority: 1e-4,
        cache_read_input_token_cost_priority: 2e-6,
        input_cost_per_token_ultrafast: 6e-5,
        output_cost_per_token_ultrafast: 3e-4,
      },
      "gpt-6-sol": rate(2e-6, 2e-7),
    });
    const cost = (model: string, speed: UsageSpeed) =>
      priceUsage(table, record(model, null, speed)).costUsd;
    const standard = cost("gpt-6-astra", "standard");

    expect(cost("gpt-6-astra", "fast")).toBeCloseTo(2 * standard);
    expect(cost("gpt-6-astra", "ultrafast")).toBeCloseTo(6 * standard);
    expect(cacheSavingsUsd(table, record("gpt-6-astra", null, "ultrafast"))).toBeCloseTo(
      6 * cacheSavingsUsd(table, record("gpt-6-astra")),
    );
    expect(cost("gpt-6-sol", "ultrafast")).toBe(cost("gpt-6-sol", "standard"));
  });

  it("prices a request above the model's long-context threshold at its above-tier rates", () => {
    const table = parseRateTable({
      "claude-haiku-5-5": {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_read_input_token_cost: 1e-7,
        cache_creation_input_token_cost: 1.25e-6,
        input_cost_per_token_above_100k_tokens: 2e-6,
        output_cost_per_token_above_100k_tokens: 7.5e-6,
        cache_read_input_token_cost_above_100k_tokens: 2e-7,
        cache_creation_input_token_cost_above_100k_tokens: 2.5e-6,
      },
      "gpt-6-sol": {
        ...rate(2e-6, 2e-7),
        input_cost_per_token_priority: 4e-6,
        output_cost_per_token_priority: 2e-5,
        cache_read_input_token_cost_priority: 4e-7,
        input_cost_per_token_above_272k_tokens_priority: 8e-6,
        output_cost_per_token_above_272k_tokens_priority: 3e-5,
        cache_read_input_token_cost_above_272k_tokens_priority: 8e-7,
      },
    });
    const longRequest = (
      model: string,
      speed: UsageSpeed,
      totals: { uncached: number; cacheRead: number; cacheWrite: number; output: number },
    ) => ({
      model,
      speed,
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: totals.uncached,
        cachedInputTokens: totals.cacheRead,
        cacheCreationTokens: totals.cacheWrite,
        outputTokens: totals.output,
        reasoningTokens: 0,
      },
    });

    // The Claude prompt is input + cache read + cache write: 120K, above the 100K tier.
    expect
      .soft(
        priceUsage(
          table,
          longRequest("claude-haiku-5-5", "standard", {
            uncached: 10_000,
            cacheRead: 100_000,
            cacheWrite: 10_000,
            output: 1_000,
          }),
        ).costUsd,
      )
      .toBeCloseTo(10_000 * 2e-6 + 100_000 * 2e-7 + 10_000 * 2.5e-6 + 1_000 * 7.5e-6, 12);
    expect(
      priceUsage(
        table,
        longRequest("gpt-6-sol", "fast", {
          uncached: 20_000,
          cacheRead: 280_000,
          cacheWrite: 0,
          output: 1_000,
        }),
      ).costUsd,
    ).toBeCloseTo(20_000 * 8e-6 + 280_000 * 8e-7 + 1_000 * 3e-5, 12);
  });

  it("treats tables as equal only when every key, alias, speed, cache rate and tier matches", () => {
    const opus = {
      ...rate(5e-6, 5e-7),
      cache_creation_input_token_cost: 6.25e-6,
      cache_creation_input_token_cost_above_1hr: 1e-5,
      input_cost_per_token_priority: 1e-5,
      output_cost_per_token_priority: 5e-5,
      input_cost_per_token_above_200k_tokens: 1e-5,
      output_cost_per_token_above_200k_tokens: 3.75e-5,
      input_cost_per_token_above_200k_tokens_priority: 2e-5,
      output_cost_per_token_above_200k_tokens_priority: 7.5e-5,
    };
    const shared = rate(2e-6, 2e-7);
    const base = {
      "anthropic/claude-opus-5-5": opus,
      "vertex_ai/claude-opus-5-5": opus,
      "vertex_ai/shared-model": shared,
      "bedrock/shared-model": shared,
      "gpt-6-sol": rate(2e-6),
    };
    const {
      input_cost_per_token_above_200k_tokens: _input,
      output_cost_per_token_above_200k_tokens: _output,
      input_cost_per_token_above_200k_tokens_priority: _priorityInput,
      output_cost_per_token_above_200k_tokens_priority: _priorityOutput,
      ...untiered
    } = opus;
    const { "vertex_ai/claude-opus-5-5": _vertex, ...withoutVertex } = base;
    const table = parseRateTable(base);

    expect(
      sameRateTable(table, parseRateTable(Object.fromEntries(Object.entries(base).toReversed()))),
    ).toBe(true);
    for (const changed of [
      withoutVertex,
      { ...base, "bedrock/shared-model": rate(2.5e-6, 2e-7) },
      {
        ...base,
        "anthropic/claude-opus-5-5": { ...opus, cache_creation_input_token_cost_above_1hr: 1.2e-5 },
      },
      { ...base, "gpt-6-sol": { ...rate(2e-6), cache_read_input_token_cost: 2e-7 } },
      { ...base, "anthropic/claude-opus-5-5": { ...opus, output_cost_per_token_priority: 6e-5 } },
      {
        ...base,
        "anthropic/claude-opus-5-5": {
          ...opus,
          input_cost_per_token_ultrafast: 3e-5,
          output_cost_per_token_ultrafast: 1.5e-4,
        },
      },
      {
        ...base,
        "anthropic/claude-opus-5-5": {
          ...opus,
          output_cost_per_token_above_200k_tokens_priority: 8e-5,
        },
      },
      {
        ...base,
        "anthropic/claude-opus-5-5": {
          ...untiered,
          input_cost_per_token_above_272k_tokens: 1e-5,
          output_cost_per_token_above_272k_tokens: 3.75e-5,
        },
      },
    ]) {
      expect(sameRateTable(table, parseRateTable(changed))).toBe(false);
    }
  });

  it("prices a bracketed context-tier variant at the base model's rate", () => {
    const table = parseRateTable({ "claude-fable-5-1": rate(1e-5, 2.5e-7) });

    expect(lookupRate(table, "claude-fable-5-1[1m]")).toEqual(
      lookupRate(table, "claude-fable-5-1"),
    );
    expect(lookupRate(table, "anthropic/Claude-Fable-5-1[1m]")).toBeNull();
  });

  it("adds a bare alias when every qualified entry has the same rate", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("prices a name LiteLLM lists only as alias_of at its target's rate", () => {
    const table = parseRateTable({
      "gemini/gemini-4-helium": { alias_of: "gemini/gemini-helium" },
      "gemini/gemini-helium": rate(1.5e-6, 1.5e-7),
    });

    const target = lookupRate(table, "gemini/gemini-helium");
    expect(target).not.toBeNull();
    expect(lookupRate(table, "gemini/gemini-4-helium")).toEqual(target);
    expect(lookupRate(table, "gemini-4-helium")).toEqual(target);
  });

  it("leaves a bare name unpriced when an alias points at one of its conflicting entries", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(2),
      "provider-c/example-model": { alias_of: "provider-a/example-model" },
    });

    expect(lookupRate(table, "provider-c/example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
    expect(lookupRate(table, "example-model")).toBeNull();
  });

  it("keeps a priced entry's bare name when aliases of it point at other prices", () => {
    const table = parseRateTable({
      "fireworks_ai/routers/kimi-latest": rate(2e-6),
      "azure_ai/kimi-latest": { alias_of: "azure_ai/kimi-k3" },
      "azure_ai/kimi-k3": rate(3e-6),
      "together_ai/kimi-latest": { alias_of: "together_ai/kimi-k3" },
      "together_ai/kimi-k3": rate(4e-6),
    });

    expect(lookupRate(table, "kimi-latest")).toEqual(
      lookupRate(table, "fireworks_ai/routers/kimi-latest"),
    );
    expect(lookupRate(table, "azure_ai/kimi-latest")).toEqual(
      lookupRate(table, "azure_ai/kimi-k3"),
    );
  });

  it("prices a bare name at the model maker's rate when a reseller marks it up", () => {
    const reseller = { "kyma/gemini-4-argon": rate(5.4e-6) };
    const makers = {
      "gemini/gemini-4-argon": rate(2e-6, 1e-7),
      "vertex_ai/gemini-4-argon": rate(2e-6, 1e-7),
    };

    for (const document of [
      { ...reseller, ...makers },
      { ...makers, ...reseller },
    ]) {
      const table = parseRateTable(document);
      expect(lookupRate(table, "gemini-4-argon")).toEqual(
        lookupRate(table, "gemini/gemini-4-argon"),
      );
    }
  });

  it("prices Z.AI, Moonshot and MiniMax bare names at the maker's rate when resellers disagree", () => {
    const resellers = {
      "kyma/glm-5.3": rate(1.178e-6),
      "together_ai/zai-org/GLM-5.3": rate(1.26e-6),
      "kyma/kimi-k3.1-pro": rate(2.7e-6),
      "azure_ai/kimi-k3.1-pro": rate(2.3e-6),
      "kyma/minimax-m3.1-flash": rate(2.025e-7),
      "refuseless/minimax-m3.1-flash": rate(5e-8),
    };
    const makers = {
      "zai/glm-5.3": rate(1.4e-6),
      "moonshot/kimi-k3.1-pro": rate(2e-6),
      "minimax/MiniMax-M3.1-Flash": rate(1.5e-7),
    };

    for (const document of [
      { ...resellers, ...makers },
      { ...makers, ...resellers },
    ]) {
      const table = parseRateTable(document);
      expect(lookupRate(table, "glm-5.3")).toEqual(lookupRate(table, "zai/glm-5.3"));
      expect(lookupRate(table, "kimi-k3.1-pro")).toEqual(
        lookupRate(table, "moonshot/kimi-k3.1-pro"),
      );
      expect(lookupRate(table, "minimax-m3.1-flash")).toEqual(
        lookupRate(table, "minimax/MiniMax-M3.1-Flash"),
      );
    }
  });

  it("prices tiered-only entries across exact boundaries and ignores explicit cache read cost", () => {
    const tiered = [
      {
        range: [128_000, 256_000],
        input_cost_per_token: 3e-6,
        output_cost_per_token: 1.5e-5,
      },
      {
        range: [0, 32_000],
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_read_input_token_cost: 1e-7,
        explicit_cache_read_input_token_cost: 5e-8,
      },
      {
        range: [32_000, 128_000],
        input_cost_per_token: 1.8e-6,
        output_cost_per_token: 9e-6,
        explicit_cache_read_input_token_cost: 9e-8,
      },
    ];
    const table = parseRateTable({ "dashscope/qwen3-coder-plus": { tiered_pricing: tiered } });
    const req = (input: number, cached = 0) => ({
      model: "qwen3-coder-plus",
      reportedCostUsd: null,
      speed: "standard" as const,
      totals: {
        uncachedInputTokens: input,
        cachedInputTokens: cached,
        cacheCreationTokens: 0,
        outputTokens: 1_000,
        reasoningTokens: 0,
      },
    });

    expect(priceUsage(table, req(32_000)).costUsd).toBeCloseTo(0.037, 12);
    expect(priceUsage(table, req(32_001)).costUsd).toBeCloseTo(32_001 * 1.8e-6 + 0.009, 12);
    expect(priceUsage(table, req(300_000)).costUsd).toBeCloseTo(0.915, 12);
    expect(priceUsageWithCacheSavings(table, req(10_000, 10_000))).toMatchObject({
      costUsd: expect.closeTo(0.016),
      cacheSavingsUsd: expect.closeTo(0.009),
    });
    expect(priceUsageWithCacheSavings(table, req(30_000, 10_000))).toMatchObject({
      costUsd: expect.closeTo(40_000 * 1.8e-6 + 0.009),
      cacheSavingsUsd: null,
    });
  });

  it("rejects malformed tiered_pricing blocks as a whole", () => {
    const t0 = { range: [0, 32_000], input_cost_per_token: 1e-6, output_cost_per_token: 5e-6 };
    const t1 = {
      range: [32_000, 128_000],
      input_cost_per_token: 2e-6,
      output_cost_per_token: 1e-5,
    };
    const badBlocks = [
      [{ ...t1 }],
      [t0, { ...t1, range: [32_001, 128_000] }],
      [t0, { ...t1, range: [31_999, 128_000] }],
      [t0, { ...t1, input_cost_per_token: -1e-6 }],
      [t0, { ...t1, cache_read_input_token_cost: -1e-7 }],
      [t0, { ...t1, range: [32_000, Number.POSITIVE_INFINITY] }],
      [t0, { ...t1, range: [32_000, 32_000] }],
      [t0, null],
      [],
    ];
    for (const [index, tiered_pricing] of badBlocks.entries()) {
      const table = parseRateTable({
        [`only-${index}`]: { tiered_pricing },
        [`mixed-${index}`]: { ...rate(1e-6), tiered_pricing },
      });
      expect(lookupRate(table, `only-${index}`)).toBeNull();
      expect(lookupRate(table, `mixed-${index}`)?.contextTiers).toEqual([]);
    }
    const mismatch = parseRateTable({
      mixed: { ...rate(9e-7), tiered_pricing: [t0, t1] },
    });
    expect(lookupRate(mismatch, "mixed")?.contextTiers).toEqual([]);
    expect(lookupRate(mismatch, "mixed")?.inputCostPerToken).toBe(9e-7);
  });

  it("attaches tiered_pricing higher tiers to mixed entries unless above_Nk_tokens exists", () => {
    const tiered_pricing = [
      {
        range: [0, 100_000],
        input_cost_per_token: 1e-7,
        output_cost_per_token: 5e-7,
        cache_read_input_token_cost: 1e-8,
      },
      {
        range: [100_000, 1_000_000],
        input_cost_per_token: 5e-7,
        output_cost_per_token: 2.5e-6,
        cache_read_input_token_cost: 5e-8,
      },
    ];
    const table = parseRateTable({
      "opencode_go/claude-haiku-5-5": {
        ...rate(1e-7, 1e-8),
        cache_creation_input_token_cost: 1.25e-7,
        provider_specific_entry: { fast: 2 },
        tiered_pricing,
      },
      "opencode_go/with-flat-tier": {
        ...rate(1e-7, 1e-8),
        input_cost_per_token_above_200k_tokens: 3e-7,
        output_cost_per_token_above_200k_tokens: 1.5e-6,
        tiered_pricing,
      },
    });
    const mixed = lookupRate(table, "opencode_go/claude-haiku-5-5");
    expect(mixed?.cacheCreationCostPerToken).toBe(1.25e-7);
    expect(mixed?.fast?.inputCostPerToken).toBe(2e-7);
    expect(mixed?.contextTiers).toHaveLength(1);
    expect(mixed?.contextTiers[0]?.thresholdTokens).toBe(100_000);
    expect(mixed?.contextTiers[0]?.rate.inputCostPerToken).toBe(5e-7);
    expect(lookupRate(table, "opencode_go/with-flat-tier")?.contextTiers[0]?.thresholdTokens).toBe(
      200_000,
    );
    const req = (input: number) => ({
      model: "opencode_go/claude-haiku-5-5",
      reportedCostUsd: null,
      speed: "fast" as const,
      totals: {
        uncachedInputTokens: input,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_000,
        reasoningTokens: 0,
      },
    });
    expect(priceUsage(table, req(50_000))).toMatchObject({
      costUsd: expect.closeTo(50_000 * 2e-7 + 1_000 * 1e-6),
      speedPremiumUsd: expect.closeTo(50_000 * 1e-7 + 1_000 * 5e-7),
    });
    expect(priceUsage(table, req(120_000))).toMatchObject({
      costUsd: expect.closeTo(120_000 * 1e-6 + 1_000 * 5e-6),
      speedPremiumUsd: expect.closeTo(120_000 * 5e-7 + 1_000 * 2.5e-6),
    });
  });

  it("adds unambiguous tiered-only bare names without voiding or resurrecting flat bare names", () => {
    const tiered = [
      { range: [0, 256_000], input_cost_per_token: 2.76e-7, output_cost_per_token: 1.651e-6 },
    ];
    const table = parseRateTable({
      "gmi/qwen3.6-plus": rate(5e-7),
      "GMI/qwen3.6-plus": { tiered_pricing: tiered },
      "together_ai/qwen3.6-plus": rate(5e-7),
      "qwen_ai_platform/qwen3.6-plus": { tiered_pricing: tiered },
      "other/qwen3.6-plus": { alias_of: "qwen_ai_platform/qwen3.6-plus" },
      "provider-a/conflict": rate(1e-6),
      "provider-b/conflict": rate(2e-6),
      "provider-c/conflict": { tiered_pricing: tiered },
      conflict: { alias_of: "dashscope/tiered-only-model" },
      "provider-a/conflict2": rate(1e-6),
      "provider-b/conflict2": rate(2e-6),
      conflict2: { tiered_pricing: tiered },
      "other/conflict2-alias": { alias_of: "conflict2" },
      "dashscope/tiered-only-model": { tiered_pricing: tiered },
      "qwencloud/tiered-only-model": { tiered_pricing: tiered },
      "dashscope/tiered-alias": { alias_of: "dashscope/tiered-only-model" },
      "dashscope/tiered-alias-chain": { alias_of: "dashscope/tiered-alias" },
      "dashscope/tiered-bare-alias": { alias_of: "tiered-only-model" },
    });

    const flatQwen = lookupRate(table, "gmi/qwen3.6-plus");
    const tieredRate = lookupRate(table, "dashscope/tiered-only-model");
    expect(flatQwen?.inputCostPerToken).toBe(5e-7);
    expect(lookupRate(table, "qwen3.6-plus")).toEqual(flatQwen);
    expect(lookupRate(table, "conflict")).toBeNull();
    expect(lookupRate(table, "conflict2")).toBeNull();
    expect(lookupRate(table, "other/conflict2-alias")).toBeNull();
    expect(tieredRate).not.toBeNull();
    expect(lookupRate(table, "tiered-only-model")).toEqual(tieredRate);
    expect(lookupRate(table, "dashscope/tiered-alias")).toEqual(tieredRate);
    expect(lookupRate(table, "tiered-alias")).toEqual(tieredRate);
    expect(lookupRate(table, "dashscope/tiered-alias-chain")).toEqual(tieredRate);
    expect(lookupRate(table, "dashscope/tiered-bare-alias")).toEqual(tieredRate);
    expect(lookupRate(table, "other/qwen3.6-plus")).toEqual(tieredRate);
  });
});
