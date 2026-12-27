import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  addClaudeLedgerUsage,
  claudeLedgerDelta,
  claudeModelLedger,
  normalizeClaudeTurnTokenUsage,
  type ClaudeModelLedger,
} from "../provider/ClaudeTurnTokenUsage.ts";
import { makeBudget, turnSpend } from "./UltracodeBudget.ts";

const isResult = Schema.is(
  Schema.Struct({
    type: Schema.Literal("result"),
    subtype: Schema.Literal("success"),
    usage: Schema.Unknown,
    modelUsage: Schema.Unknown,
    total_cost_usd: Schema.Number,
  }),
);

const decodeUsage = Schema.decodeEffect(TurnTokenUsage);

// All three captures start in a new Claude process. Cross-check modelUsage deltas
// with the independent result total without loading a pricing catalog.
it.effect.each([
  { fixture: "claude_auto_mode", tokens: [58698], usd: 0.1106853, hasSubagents: false },
  {
    fixture: "claude_background_monitor_wake",
    tokens: [75018, 37321],
    usd: 0.2554797,
    hasSubagents: false,
  },
  { fixture: "claude_nested_subagent_model", tokens: [162147], usd: 0.3224766, hasSubagents: true },
])(
  "replays SDK usage and charges each turn once in $fixture",
  ({ fixture, tokens, usd, hasSubagents }) =>
    Effect.gen(function* () {
      const transcript = yield* readProviderReplayTranscript(
        new URL(`../../testkit/fixtures/${fixture}/claude_transcript.ndjson`, import.meta.url),
      );
      let previous: ClaudeModelLedger | undefined = new Map();
      let previousUsd = 0;
      const turns: Array<{ turnTokenUsage: TurnTokenUsage }> = [];
      const budget = makeBudget(undefined, usd);
      for (const entry of transcript.entries) {
        if (entry.type !== "emit_inbound" || !isResult(entry.frame)) continue;
        const current = claudeModelLedger(entry.frame.modelUsage);
        const ledger = claudeLedgerDelta(previous, current);
        previous = current;
        const turnTokenUsage = yield* decodeUsage(
          normalizeClaudeTurnTokenUsage(entry.frame, hasSubagents, "completed", [], { ledger }),
        );
        const spend = turnSpend([{ turnTokenUsage }], null, new Map());
        assert.equal(spend?.tokens, tokens[turns.length]);
        assert.closeTo(spend?.costUsd ?? -1, entry.frame.total_cost_usd - previousUsd, 1e-12);
        previousUsd = entry.frame.total_cost_usd;
        turns.push({ turnTokenUsage });
        const stop = budget.charge(spend);
        if (turns.length === tokens.length) assert.include(stop ?? "", "cost budget reached");
        else assert.isUndefined(stop);
      }
      assert.lengthOf(turns, tokens.length);
      assert.closeTo(turnSpend(turns, null, new Map())?.costUsd ?? -1, usd, 1e-12);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("charges steered segments once and preserves tokens if cost is missing or regresses", () => {
  const snapshot = (inputTokens: number, costUSD: unknown) =>
    claudeModelLedger({ test: { inputTokens, outputTokens: 0, costUSD } });
  const first = snapshot(100, 0.2);
  const initial = claudeLedgerDelta(new Map(), first);
  const combined = addClaudeLedgerUsage(initial, claudeLedgerDelta(first, snapshot(117, 0.3)));
  assert.deepEqual(combined, { inputTokens: 117, outputTokens: 0, reportedCostUsd: 0.3 });
  for (const cost of [undefined, 0.1, Number.NaN, Infinity, "unknown"]) {
    const delta = claudeLedgerDelta(first, snapshot(117, cost));
    assert.deepEqual(delta, { inputTokens: 17, outputTokens: 0 });
    assert.isUndefined(addClaudeLedgerUsage(initial, delta)?.reportedCostUsd);
  }
});
