import { assert, it } from "@effect/vitest";
import {
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type TurnTokenUsage,
  type UsageCostSource,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { taskUsage } from "./taskUsage.ts";

const start = RunId.make("initial-run");
const continuation = RunId.make("continuation-run");
const unrelated = RunId.make("unrelated-run");
const originalAttempt = RunAttemptId.make("original-attempt");
const retry = RunAttemptId.make("retry");
const resumed = RunAttemptId.make("resumed");
const otherAttempt = RunAttemptId.make("other-attempt");
const runs = [
  { id: start, modelSelection: { model: "requested-model" } },
  { id: continuation, modelSelection: { model: "continuation-model" } },
];
const attempts = [
  { id: resumed, runId: continuation },
  { id: otherAttempt, runId: unrelated },
  { id: retry, runId: start },
  { id: originalAttempt, runId: start },
];

const complete = {
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: false,
  inputTokens: 100,
  outputTokens: 20,
  cachedInputTokens: 30,
  cacheCreationTokens: 10,
  reasoningTokens: 5,
} satisfies TurnTokenUsage;

const unavailable = {
  usageScope: "main_agent",
  usageStatus: "unavailable",
  hasSubagents: false,
} satisfies TurnTokenUsage;

const turn = (
  id: string,
  attemptId: RunAttemptId | null,
  usage?: TurnTokenUsage,
  model?: string,
) => ({
  id: ProviderTurnId.make(id),
  runAttemptId: attemptId,
  turnTokenUsage: usage,
  model,
  tokenUsage: { usedTokens: 10_000, inputTokens: 8_000, outputTokens: 2_000 },
});

const price = (costUsd: number, costSource: UsageCostSource = "modelPriced") =>
  Effect.succeed({ costUsd, costSource });

it.effect("sums every measured turn across attempts and runs, including earlier attempts", () =>
  Effect.gen(function* () {
    const result = yield* taskUsage(
      {
        runs,
        attempts,
        providerTurns: [
          turn("resume", resumed, { ...complete, inputTokens: 70, outputTokens: 15 }),
          turn("other", otherAttempt, complete),
          turn("no-attempt", null, complete),
          turn("retry", retry, { ...complete, inputTokens: 200, models: [] }, "turn-model"),
          turn("original", originalAttempt, { ...complete, models: ["reported-model"] }, "ignored"),
          turn("goal", originalAttempt, { ...complete, inputTokens: 50 }, "reported-model"),
          turn("unrelated-no-usage", otherAttempt),
        ],
      },
      ({ model, totals }) => {
        switch (model) {
          case "continuation-model":
            assert.deepEqual(totals, {
              uncachedInputTokens: 30,
              cachedInputTokens: 30,
              cacheCreationTokens: 10,
              outputTokens: 15,
              reasoningTokens: 5,
            });
            return price(0.7);
          case "turn-model":
            assert.equal(totals.uncachedInputTokens, 160);
            return price(0.5);
          case "reported-model":
            assert.oneOf(totals.uncachedInputTokens, [60, 10]);
            return price(0.4);
          default:
            assert.fail(`Unexpected pricing model ${model}`);
        }
      },
    );
    assert.deepEqual(result, {
      status: "complete",
      inputTokens: 420,
      cachedInputTokens: 120,
      cacheCreationTokens: 40,
      outputTokens: 75,
      reasoningTokens: 20,
      costUsd: 2,
      costSource: "modelPriced",
      models: ["continuation-model", "turn-model", "reported-model"],
      turns: 4,
    });
  }),
);

it.effect.each([
  { first: "modelPriced", second: "unpriced", costUsd: null, source: "unpriced" },
  { first: "unpriced", second: "providerReported", costUsd: null, source: "unpriced" },
  { first: "unpriced", second: "unpriced", costUsd: null, source: "unpriced" },
  {
    first: "providerReported",
    second: "providerReported",
    costUsd: 0.75,
    source: "providerReported",
  },
  { first: "modelPriced", second: "providerReported", costUsd: 0.75, source: "mixed" },
  { first: "providerReported", second: "modelPriced", costUsd: 0.75, source: "mixed" },
] as const)("combines cost sources $first and $second", ({ first, second, costUsd, source }) =>
  Effect.gen(function* () {
    const result = yield* taskUsage(
      {
        runs,
        attempts,
        providerTurns: [
          turn("original", originalAttempt, complete, "first"),
          turn("continuation", resumed, complete, "second"),
        ],
      },
      ({ model }) => (model === "first" ? price(0.5, first) : price(0.25, second)),
    );
    assert.equal(result.costUsd, costUsd);
    assert.equal(result.costSource, source);
  }),
);

it.effect.each([
  { label: "no turns", providerTurns: [] },
  { label: "no billed usage", providerTurns: [turn("snapshot-only", retry)] },
  {
    label: "only unavailable turns",
    providerTurns: [
      turn("first", originalAttempt, unavailable),
      turn("second", resumed, unavailable),
    ],
  },
] as const)("reports unavailable usage for $label", ({ providerTurns }) =>
  Effect.gen(function* () {
    const result = yield* taskUsage({ runs, attempts, providerTurns }, () =>
      Effect.die("A turn without billed usage must not be priced"),
    );
    assert.deepEqual(result, {
      status: "unavailable",
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
      costSource: "unpriced",
      models: [],
      turns: 0,
    });
  }),
);

it.effect.each([
  { label: "missing", usage: undefined, inputTokens: 100, turns: 1, costUsd: 0.25 },
  {
    label: "partial",
    usage: {
      usageScope: "main_agent",
      usageStatus: "partial",
      hasSubagents: false,
      inputTokens: 21,
    },
    inputTokens: 121,
    turns: 2,
    costUsd: 0.5,
  },
  { label: "unavailable", usage: unavailable, inputTokens: 100, turns: 1, costUsd: 0.25 },
] as const)("reports partial usage with a $label turn", ({ usage, inputTokens, turns, costUsd }) =>
  Effect.gen(function* () {
    const result = yield* taskUsage(
      {
        runs,
        attempts,
        providerTurns: [
          turn("measured", originalAttempt, complete),
          turn("incomplete", retry, usage),
        ],
      },
      () => price(0.25),
    );
    assert.deepEqual(result, {
      status: "partial",
      inputTokens,
      cachedInputTokens: 30,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 5,
      costUsd,
      costSource: "modelPriced",
      models: ["requested-model"],
      turns,
    });
  }),
);

it.effect("sums only the turns that reported usage when others are unavailable", () =>
  Effect.gen(function* () {
    const priced: Array<string> = [];
    const result = yield* taskUsage(
      {
        runs,
        attempts,
        providerTurns: [
          turn("unavailable-first", originalAttempt, unavailable, "silent-model"),
          turn("reported", resumed, { ...complete, inputTokens: 70, outputTokens: 15 }),
          turn("unavailable-last", retry, unavailable, "silent-model"),
        ],
      },
      ({ model }) => {
        priced.push(model);
        return price(0.25);
      },
    );
    assert.deepEqual(priced, ["continuation-model"]);
    assert.deepEqual(result, {
      status: "partial",
      inputTokens: 70,
      cachedInputTokens: 30,
      cacheCreationTokens: 10,
      outputTokens: 15,
      reasoningTokens: 5,
      costUsd: 0.25,
      costSource: "modelPriced",
      models: ["continuation-model"],
      turns: 1,
    });
  }),
);

it.effect.each([0, Number.MAX_SAFE_INTEGER])("preserves %s input tokens", (inputTokens) =>
  Effect.gen(function* () {
    const result = yield* taskUsage(
      {
        runs,
        attempts,
        providerTurns: [
          turn("measured", originalAttempt, {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens,
            outputTokens: 0,
          }),
        ],
      },
      ({ totals }) => {
        assert.deepEqual(totals, {
          uncachedInputTokens: inputTokens,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        });
        return price(0);
      },
    );
    assert.deepEqual(result, {
      status: "complete",
      inputTokens,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
      costSource: "modelPriced",
      models: ["requested-model"],
      turns: 1,
    });
  }),
);

it.effect("keeps reported cache tokens when the total input count is missing", () =>
  Effect.gen(function* () {
    const result = yield* taskUsage(
      {
        runs,
        attempts,
        providerTurns: [
          turn("cache-only", retry, {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            cachedInputTokens: 15,
          }),
        ],
      },
      ({ totals }) => {
        assert.equal(totals.uncachedInputTokens, 0);
        assert.equal(totals.cachedInputTokens, 15);
        return price(0.25);
      },
    );
    assert.equal(result.inputTokens, 0);
    assert.equal(result.cachedInputTokens, 15);
    assert.equal(result.status, "partial");
  }),
);

it.effect("lists all observed models without attributing a shared token count to one model", () =>
  Effect.gen(function* () {
    const result = yield* taskUsage(
      {
        runs,
        attempts,
        providerTurns: [
          turn("mixed-models", originalAttempt, { ...complete, models: ["first", "second"] }),
        ],
      },
      () => price(0.25),
    );
    assert.deepEqual(result.models, ["first", "second"]);
    assert.equal(result.costUsd, null);
    assert.equal(result.costSource, "unpriced");
    assert.equal(result.turns, 1);
  }),
);
