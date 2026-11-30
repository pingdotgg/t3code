/**
 * Standalone verification for lib/turnTokenStats.ts.
 * Run with: node --experimental-strip-types --test scripts/verify-turn-token-stats.mjs
 * (No pnpm install / vite-plus needed: the module has type-only imports.)
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  computeTurnTokenStats,
  buildTurnTokenStatsById,
  formatTurnTokenStats,
} from "../apps/web/src/lib/turnTokenStats.ts";

const turn = (overrides = {}) => ({
  id: "turn-1",
  startedAt: "2026-11-30T10:00:00.000Z",
  completedAt: "2026-11-30T10:00:05.000Z",
  model: "tokenlink/hy4",
  turnTokenUsage: {
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: false,
    inputTokens: 1000,
    outputTokens: 250,
    cachedInputTokens: 300,
    reasoningTokens: 50,
  },
  ...overrides,
});

test("complete turn: tokens, duration and tps", () => {
  const s = computeTurnTokenStats(turn());
  assert.equal(s.usageStatus, "complete");
  assert.equal(s.inputTokens, 1000);
  assert.equal(s.outputTokens, 250);
  assert.equal(s.cachedInputTokens, 300);
  assert.equal(s.reasoningTokens, 50);
  assert.equal(s.durationMs, 5000);
  assert.equal(s.tps, 50);
  assert.match(formatTurnTokenStats(s), /1,000 in · 250 out/);
  assert.match(formatTurnTokenStats(s), /50\.0 tok\/s · 5\.0s/);
  assert.match(formatTurnTokenStats(s), /complete/);
});

test("partial turn keeps its status and available counters", () => {
  const s = computeTurnTokenStats(
    turn({ turnTokenUsage: { usageStatus: "partial", hasSubagents: true, outputTokens: 90 } }),
  );
  assert.equal(s.usageStatus, "partial");
  assert.equal(s.inputTokens, null);
  assert.equal(s.tps, 18);
  assert.match(formatTurnTokenStats(s), /partial/);
});

test("unavailable turn has no tps", () => {
  const s = computeTurnTokenStats(
    turn({ turnTokenUsage: { usageStatus: "unavailable", hasSubagents: false } }),
  );
  assert.equal(s.tps, null);
  assert.equal(formatTurnTokenStats(s), "usage unavailable");
});

test("missing turnTokenUsage yields null, not a fake zero row", () => {
  assert.equal(computeTurnTokenStats(turn({ turnTokenUsage: undefined })), null);
});

test("zero, reversed and missing durations never produce NaN/Infinity", () => {
  assert.equal(
    computeTurnTokenStats(turn({ completedAt: "2026-11-30T10:00:00.000Z" })).tps,
    null,
  );
  assert.equal(
    computeTurnTokenStats(
      turn({ startedAt: "2026-11-30T10:00:09.000Z", completedAt: "2026-11-30T10:00:00.000Z" }),
    ).tps,
    null,
  );
  assert.equal(computeTurnTokenStats(turn({ startedAt: null, completedAt: null })).tps, null);
});

test("non-numeric / negative counters are discarded", () => {
  const s = computeTurnTokenStats(
    turn({
      turnTokenUsage: {
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: -1,
        outputTokens: "oops",
      },
    }),
  );
  assert.equal(s.inputTokens, null);
  assert.equal(s.outputTokens, null);
  assert.equal(s.tps, null);
});

test("otherUsage (subagents) is surfaced", () => {
  const s = computeTurnTokenStats(
    turn({
      turnTokenUsage: {
        usageStatus: "complete",
        hasSubagents: true,
        inputTokens: 10,
        outputTokens: 20,
        otherUsage: { inputTokens: 400, outputTokens: 80 },
      },
    }),
  );
  assert.equal(s.hasSubagents, true);
  assert.match(formatTurnTokenStats(s), /sub 400\/80/);
});

test("buildTurnTokenStatsById skips turns without a report and is keyed by id", () => {
  const withUsage = turn({ id: "t1" });
  const withoutUsage = turn({ id: "t2", turnTokenUsage: undefined });
  const map = buildTurnTokenStatsById([withUsage, withoutUsage]);
  assert.equal(map.size, 1);
  assert.equal(map.get("t1").outputTokens, 250);
  assert.equal(map.has("t2"), false);
});
