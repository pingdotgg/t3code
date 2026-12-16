import { describe, expect, it } from "@effect/vitest";
import { OpenCodeDriver } from "@t3tools/provider-opencode/server/driver";
import type { TurnTokenUsage } from "@t3tools/contracts";

import type { ProjectionTurnUsage } from "../orchestration-v2/ProjectionStore.ts";
import { priceThreadTurns } from "./threadCost.ts";
import { resolveModelAliases } from "./usageAggregation.ts";
import { createOverrideRateTable, parseRateTable } from "./usagePricing.ts";

const pricing = {
  rates: parseRateTable({
    "model-a": {
      input_cost_per_token: 1e-6,
      output_cost_per_token: 5e-6,
      cache_read_input_token_cost: 1e-7,
      cache_creation_input_token_cost: 1.25e-6,
    },
    "model-tiered": {
      input_cost_per_token: 1e-6,
      output_cost_per_token: 5e-6,
      input_cost_per_token_above_200k_tokens: 2e-6,
    },
    "model-1h": {
      input_cost_per_token: 1e-6,
      output_cost_per_token: 5e-6,
      cache_creation_input_token_cost: 1.25e-6,
      cache_creation_input_token_cost_above_1hr: 2e-6,
    },
  }),
  priceOverrides: createOverrideRateTable({}),
  modelAliases: resolveModelAliases({}),
  usageByDriver: new Map([[String(OpenCodeDriver.driverKind), OpenCodeDriver.usage!]]),
};

const turn = (
  turnTokenUsage: TurnTokenUsage | null,
  overrides: Partial<ProjectionTurnUsage> = {},
): ProjectionTurnUsage => ({
  status: "completed",
  driver: "claudeAgent",
  model: "model-a",
  fallbackModel: null,
  turnTokenUsage,
  ...overrides,
});

const usage = (
  inputTokens: number,
  outputTokens: number,
  fields: Partial<Omit<Extract<TurnTokenUsage, { usageStatus: "complete" }>, "usageStatus">> = {},
): TurnTokenUsage => ({
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: false,
  inputTokens,
  outputTokens,
  ...fields,
});

describe("priceThreadTurns", () => {
  it("prices a single-model thread exactly, split by token type", () => {
    const result = priceThreadTurns(pricing, [
      turn(usage(1_000, 100, { cachedInputTokens: 600, cacheCreationTokens: 200 })),
    ]);

    expect(result.totals).toEqual({
      uncachedInputTokens: 200,
      cachedInputTokens: 600,
      cacheCreationTokens: 200,
      outputTokens: 100,
      reasoningTokens: 0,
    });
    expect(result.categoryCostUsd?.input).toBeCloseTo(200e-6, 12);
    expect(result.categoryCostUsd?.cacheRead).toBeCloseTo(60e-6, 12);
    expect(result.categoryCostUsd?.cacheWrite).toBeCloseTo(250e-6, 12);
    expect(result.categoryCostUsd?.output).toBeCloseTo(500e-6, 12);
    expect(result.costUsd).toBeCloseTo(1010e-6, 12);
    expect(result.estimated).toBe(false);
  });

  it("counts every token but prices only known models, and flags guesses", () => {
    const result = priceThreadTurns(pricing, [
      turn(usage(1_000, 0)),
      // Several models in one turn: its tokens are priced under one of them.
      turn(usage(1_000, 0, { models: ["model-a", "model-b"] }), { model: "not-executed" }),
      turn(usage(500, 50), { model: "unlisted-model" }),
      turn(usage(20, 0), { model: null }),
      turn(null),
      turn(null, { status: "running" }),
      turn(usage(9_999, 9_999, { localCommand: true })),
    ]);

    expect(result.totals.uncachedInputTokens).toBe(2_520);
    expect(result.totals.outputTokens).toBe(50);
    expect(result.costUsd).toBeCloseTo(2_000e-6, 12);
    expect(result.unpricedModels).toEqual(["unlisted-model"]);
    expect(result.unpricedTokens).toBe(570);
    expect(result.categoryCostUsd).toBeNull();
    expect(result.turnsWithoutUsage).toBe(1);
    expect(result.estimated).toBe(true);
  });

  it("uses OpenCode's usage IDs for gateway rates, overrides and aliases", () => {
    const turns = [
      turn(usage(1_000_000, 0, { models: ["opencode-go/example"] }), {
        driver: OpenCodeDriver.driverKind,
      }),
    ];
    const rates = parseRateTable({
      "opencode_go/example": { input_cost_per_token: 2e-6, output_cost_per_token: 6e-6 },
      example: { input_cost_per_token: 1e-6, output_cost_per_token: 3e-6 },
    });
    const priceOverrides = createOverrideRateTable({
      example: { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
    });
    expect(priceThreadTurns({ ...pricing, rates }, turns).costUsd).toBe(2);
    expect(priceThreadTurns({ ...pricing, rates, priceOverrides }, turns).costUsd).toBe(5);
    const modelAliases = resolveModelAliases({ example: "model-a" });
    expect(priceThreadTurns({ ...pricing, modelAliases }, turns).costUsd).toBe(1);
  });

  it("preserves known subsets and marks totals missing a finished turn as estimates", () => {
    const missing = priceThreadTurns(pricing, [turn(usage(100, 1)), turn(null)]);
    expect(missing.estimated).toBe(true);
    const partial = priceThreadTurns(pricing, [
      turn({
        usageScope: "main_agent",
        usageStatus: "partial",
        hasSubagents: false,
        cachedInputTokens: 600,
        cacheCreationTokens: 200,
        reasoningTokens: 50,
      }),
    ]);
    expect(partial.totals).toEqual({
      uncachedInputTokens: 0,
      cachedInputTokens: 600,
      cacheCreationTokens: 200,
      outputTokens: 50,
      reasoningTokens: 50,
    });
    expect(partial.costUsd).toBeCloseTo(560e-6, 12);
    expect(partial.turnsWithoutUsage).toBe(0);
  });

  it("prices at the base rate and flags what a turn's sums cannot tell", () => {
    // Requests are summed per turn, so a tier would price every one of them at its rate.
    const tiered = priceThreadTurns(pricing, [turn(usage(300_000, 0), { model: "model-tiered" })]);
    expect(tiered.costUsd).toBeCloseTo(300_000e-6, 12);
    expect(tiered.estimated).toBe(true);

    // The 1-hour share of cache writes is not recorded.
    const oneHour = priceThreadTurns(pricing, [
      turn(usage(1_000, 0, { cacheCreationTokens: 500 }), { model: "model-1h" }),
    ]);
    expect(oneHour.costUsd).toBeCloseTo(500e-6 + 500 * 1.25e-6, 12);
    expect(oneHour.estimated).toBe(true);

    // A turn naming no model is priced as its run's model.
    const guessed = priceThreadTurns(pricing, [
      turn(usage(1_000, 0), { model: null, fallbackModel: "model-a" }),
    ]);
    expect(guessed.costUsd).toBeCloseTo(1_000e-6, 12);
    expect(guessed.estimated).toBe(true);

    // An interrupted turn reports both counters but may have missed part of its usage.
    const partial = priceThreadTurns(pricing, [
      turn({ ...usage(1_000, 50), usageStatus: "partial" }),
    ]);
    expect(partial.costUsd).toBeCloseTo(1_000e-6 + 50 * 5e-6, 12);
    expect(partial.estimated).toBe(true);

    const unpricedOnly = priceThreadTurns(pricing, [
      turn(usage(0, 0)),
      turn(usage(10, 1), { model: "unlisted" }),
    ]);
    expect(unpricedOnly.unpricedTokens).toBe(11);
    expect(unpricedOnly.costUsd).toBeNull();
    expect(unpricedOnly.categoryCostUsd).toBeNull();
  });
});
