import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { type AccountRun, estimateLimitShares, make } from "./ThreadLimitShares.ts";
import { parseRateTable } from "./usagePricing.ts";
import { UsageService } from "./UsageService.ts";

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

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

it.effect("counts turns that were cut off from the provider's own session", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(minute(120));
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
      VALUES ('provider-thread', 'mine', 'claudeAgent', 'idle', ${iso(0)},
        ${encodeJson({ nativeThreadRef: { nativeId: "session" } })})
    `;
    const turn = Effect.fn(function* (ordinal: number, usedAtStart: number) {
      const [from, to] = [(ordinal - 1) * 20, ordinal * 20];
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id, status,
            requested_at, completed_at, payload_json)
        VALUES (${`run-${ordinal}`}, 'mine', ${ordinal}, 'claudeAgent', 'claude', 'provider-thread',
          'cancelled', ${iso(from)}, ${iso(to)}, ${encodeJson({
            userMessageId: `message-${ordinal}`,
            startedAt: iso(from),
            modelSelection: { model: "model" },
            usageLimitsAtStart: reading(from, usedAtStart),
          })})
      `;
    });
    yield* turn(1, 10);
    yield* turn(2, 14);
    yield* turn(3, 22);
    const said = (at: number): UsageRecord => ({
      provider: "claude",
      timestampMs: minute(at),
      model: "model",
      sessionId: "session",
      totals: {
        uncachedInputTokens: 100_000,
        cachedInputTokens: 900_000,
        cacheCreationTokens: 0,
        outputTokens: 10_000,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: null,
    });
    const read = yield* make.pipe(
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed([]),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(UsageService, {
        readRates: Effect.succeed(rates),
        readSessions: () => Effect.succeed([said(5), said(25), said(35), said(90)]),
      } as unknown as UsageService["Service"]),
    );
    const [account] = (yield* read({ threadId: ThreadId.make("mine") })).accounts;

    // Newest first. The last turn has no message, and the one at minute 90 came after it.
    assert.deepEqual(
      account!.turns.map(({ tokens }) => tokens?.totalTokens),
      [undefined, 2_020_000, 1_010_000],
    );
    assert.equal(account!.windows[0]!.observedPercentagePoints, 12);
    assert.closeTo(account!.windows[0]!.share!.threadPercent, 12, 1e-6);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
