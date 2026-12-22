import { ProviderInstanceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { assert, it } from "vite-plus/test";

import { type AccountRun, estimateLimitShares } from "./ThreadLimitShares.ts";
import { parseRateTable } from "./usagePricing.ts";

const minute = (value: number) => Date.UTC(2026, 11, 21, 12, value);
const iso = (value: number) => DateTime.formatIso(DateTime.makeUnsafe(minute(value)));
const reading = (at: number, usedPercent: number, resetAt = iso(300)) => ({
  checkedAt: iso(at),
  windows: [
    {
      id: "five_hour",
      label: "Session",
      kind: "session" as const,
      status: "available" as const,
      usedPercent,
      resetAt,
    },
  ],
});
const run = (
  id: string,
  threadId: string,
  [from, to]: readonly [number, number | null],
  output: number,
  limits: AccountRun["limits"] = [],
): AccountRun => ({
  id,
  threadId,
  instanceId: "claude",
  ordinal: 1,
  messageId: `message-${id}`,
  startedAt: minute(from),
  completedAt: to === null ? null : minute(to),
  model: "model",
  tokens:
    to === null
      ? null
      : {
          status: "complete",
          inputTokens: 1_000_000,
          cachedInputTokens: 900_000,
          cacheCreationTokens: 0,
          outputTokens: output,
          reasoningTokens: 0,
          totalTokens: 1_000_000 + output,
        },
  limits,
});
const rates = parseRateTable({
  model: {
    input_cost_per_token: 1,
    output_cost_per_token: 5,
    cache_read_input_token_cost: 0.1,
  },
});
const estimate = (runs: readonly AccountRun[]) =>
  estimateLimitShares({
    threadId: "mine",
    runs,
    accounts: [
      { instanceIds: [ProviderInstanceId.make("claude")], plan: "Plan", limits: undefined },
    ],
    rates,
  });

// Each turn costs 190,000 plus five times its output, so 10,000 output tokens make 240,000.
it("splits the account's movement between threads by what their tokens cost", () => {
  const shares = estimate([
    run("a", "mine", [0, 20], 10_000, [reading(0, 10)]),
    run("b", "mine", [20, 40], 10_000),
    run("c", "other", [0, 40], 58_000, [reading(40, 22)]),
  ]);
  const [window] = shares.accounts[0]!.windows;
  assert.equal(window!.observedPercentagePoints, 12);
  assert.closeTo(window!.share!.threadPercent, 6, 1e-6);
  assert.closeTo(window!.share!.averageTurnPercent, 3, 1e-6);
  assert.closeTo(window!.share!.tokensPerPercent!.output, 16_000, 1e-6);
  assert.closeTo(window!.share!.tokensPerPercent!.cached, 800_000, 1e-6);
  assert.closeTo(window!.share!.tokensPerPercent!.mixed, 1_010_000 / 3, 1e-6);
  assert.deepEqual(
    shares.accounts[0]!.turns.map((turn) => [turn.runId, turn.shares.length]),
    [
      ["b", 1],
      ["a", 1],
    ],
  );
});

it("learns only while every running turn has a token count and the window stays the same", () => {
  const measured = [
    run("a", "mine", [0, 20], 10_000, [reading(0, 10), reading(20, 14)]),
    run("b", "mine", [40, 60], 10_000, [reading(40, 30), reading(60, 2, iso(600))]),
  ];
  const [window] = estimate([...measured, run("c", "other", [25, null], 0)]).accounts[0]!.windows;
  // 14% to 30% passed while another turn was still uncounted, and 30% to 2% was a reset.
  assert.equal(window!.observedPercentagePoints, 4);
  assert.closeTo(window!.share!.threadPercent, 8, 1e-6);

  const [early] = estimate([run("a", "mine", [0, 20], 10_000, [reading(0, 10), reading(20, 12)])])
    .accounts[0]!.windows;
  assert.equal(early!.observedPercentagePoints, 2);
  assert.isNull(early!.share);
});
