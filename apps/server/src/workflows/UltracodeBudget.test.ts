import { assert, it } from "@effect/vitest";
import { createOverrideRateTable } from "../usage/usagePricing.ts";
import { makeBudget, turnSpend } from "./UltracodeBudget.ts";

const usage = {
  usageStatus: "complete",
  usageScope: "main_agent",
  inputTokens: 100,
  outputTokens: 20,
  cachedInputTokens: 40,
  cacheCreationTokens: 10,
  reasoningTokens: 15,
  hasSubagents: false,
} as const;
const turn = { model: "test", turnTokenUsage: usage };
const overrides = createOverrideRateTable({
  test: {
    inputCostPerMillionTokens: 1,
    outputCostPerMillionTokens: 3,
    cacheReadCostPerMillionTokens: 0.5,
    cacheWriteCostPerMillionTokens: 2,
  },
});

it("accounts for each complete turn and counts cache and reasoning subsets once", () => {
  const spend = turnSpend([turn, turn], null, overrides);
  assert.equal(spend?.tokens, 240);
  assert.closeTo(spend?.costUsd ?? -1, 0.0003, 1e-12);
  const capped = makeBudget(480, undefined);
  assert.isUndefined(capped.charge(spend));
  assert.include(capped.charge(spend) ?? "", "480/480");
  assert.include(makeBudget(undefined, 0.0002).charge(spend) ?? "", "cost budget reached");
});

it("stops when accounting is incomplete and never treats unpriced work as free", () => {
  assert.isNull(turnSpend([], null, overrides));
  assert.isNull(
    turnSpend([{ turnTokenUsage: { ...usage, usageStatus: "partial" } }], null, overrides),
  );
  assert.isNull(turnSpend([{ turnTokenUsage: { ...usage, hasSubagents: true } }], null, overrides));
  const unpriced = turnSpend([turn], null, new Map());
  assert.deepEqual(unpriced, { tokens: 120, costUsd: null });
  assert.isUndefined(makeBudget(121, undefined).charge(unpriced));
  assert.include(makeBudget(undefined, 1).charge(unpriced) ?? "", "cost unavailable");
  assert.include(makeBudget(1, 1).charge(null) ?? "", "usage unavailable");
});

it("includes reported subagent usage and refuses to guess a price for mixed models", () => {
  const usageWithChildren = {
    ...usage,
    hasSubagents: true,
    otherUsage: { inputTokens: 25, outputTokens: 5 },
  };
  assert.deepEqual(turnSpend([{ ...turn, turnTokenUsage: usageWithChildren }], null, overrides), {
    tokens: 150,
    costUsd: null,
  });
  assert.deepEqual(
    turnSpend(
      [{ ...turn, turnTokenUsage: { ...usage, models: ["first", "second"] } }],
      null,
      overrides,
    ),
    { tokens: 120, costUsd: null },
  );
});
