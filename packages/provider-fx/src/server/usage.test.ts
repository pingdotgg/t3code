import { describe, expect, it } from "@effect/vitest";
import { totalTokens } from "@t3tools/provider-core/server/usage";
import * as Schema from "effect/Schema";

import { FxScanState, fxUsageFormat, initialFxScanState } from "./usage.ts";

const decodeState = Schema.decodeSync(FxScanState);
const encodeState = Schema.encodeSync(FxScanState);
const at = 1_796_750_000_000;
const header = (id: string) => ({ v: 1, seq: 1, ts: at, kind: "session_created", id });
const counters = (input: number, output: number, cached: number | null, reasoning: number) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_tokens: cached,
  cache_write_tokens: null,
  reasoning_tokens: reasoning,
});
const usage = (seq: number, value: ReturnType<typeof counters>) => ({
  v: 1,
  seq,
  ts: at + seq,
  kind: "set",
  key: "usage",
  value,
});
const call = (
  seq: number,
  generation: string,
  input: number | null,
  output: number | null,
  outcome = "completed",
  model = "google/gemini-test",
) => ({
  v: 1,
  seq,
  ts: at + seq,
  kind: "item",
  type: "model_call",
  data: {
    outcome,
    provider: "vertex-test",
    model,
    generation_id: generation,
    at_ms: at + seq - 5,
    input_tokens: input,
    output_tokens: output,
  },
});

describe("FX usage accounting", () => {
  it("counts each generation once across cumulative counters, snapshots and incremental scans", () => {
    const state = initialFxScanState();
    const initial = [
      header("session-a"),
      usage(2, counters(1_000, 40, null, 20)),
      call(6, "generation-a", 1_000, 40),
      {
        v: 1,
        seq: 7,
        ts: at + 7,
        kind: "snapshot",
        state: { usage: counters(1_000, 40, null, 20) },
      },
      usage(8, counters(2_200, 100, 800, 45)),
    ].flatMap((entry) => fxUsageFormat.parseLine(JSON.stringify(entry), state));
    expect(initial).toHaveLength(1);
    expect(initial[0]?.totals).toEqual({
      uncachedInputTokens: 1_000,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 40,
      reasoningTokens: 20,
    });

    const resumed = decodeState(JSON.parse(JSON.stringify(encodeState(state))));
    const later = [
      call(12, "generation-b", 1_200, 60),
      call(13, "failed-generation", null, null, "failed"),
      call(14, "cancelled-generation", null, null, "cancelled"),
      usage(15, counters(2_900, 125, 1_300, 55)),
      call(19, "generation-c", 700, 25, "completed", "google/other-test"),
    ].flatMap((entry) => fxUsageFormat.parseProjected(entry, resumed));
    expect(later).toHaveLength(2);
    expect(later[0]).toMatchObject({
      provider: "fx",
      timestampMs: at + 7,
      model: "google/gemini-test",
      rateModel: "gemini-test",
      sessionId: "session-a",
      totals: {
        uncachedInputTokens: 400,
        cachedInputTokens: 800,
        cacheCreationTokens: 0,
        outputTokens: 60,
        reasoningTokens: 25,
      },
      reportedCostUsd: null,
    });
    expect(later[1]?.model).toBe("google/other-test");
    expect(
      [...initial, ...later].reduce((sum, record) => sum + totalTokens(record.totals), 0),
    ).toBe(3_025);
    expect(fxUsageFormat.readMalformedRecords?.(resumed)).toEqual([]);

    const copied = initialFxScanState();
    const copies = [
      header("copied-session"),
      usage(2, counters(1_000, 40, null, 20)),
      call(6, "generation-a", 1_000, 40),
    ].flatMap((entry) => fxUsageFormat.parseProjected(entry, copied));
    expect(copies[0]?.dedupeKey).toBe(initial[0]?.dedupeKey);
  });

  it("does not bill a mismatched cumulative update against another request", () => {
    const state = initialFxScanState();
    const records = [
      header("session-a"),
      usage(2, counters(1_000, 40, 600, 20)),
      call(6, "generation-a", 900, 40),
      usage(7, counters(2_200, 100, 1_400, 45)),
      call(11, "generation-b", 1_200, 60),
      usage(12, counters(3_200, 140, 4_200, 65)),
      call(13, "invalid-generation", 1_000, 40),
      {
        v: 1,
        seq: 14,
        ts: at + 14,
        kind: "snapshot",
        state: { usage: counters(3_200, 140, 2_000, 65) },
      },
      usage(15, counters(4_200, 180, 2_600, 85)),
      call(16, "generation-c", 1_000, 40),
    ].flatMap((entry) => fxUsageFormat.parseProjected(entry, state));
    expect(records).toHaveLength(2);
    expect(records[0]?.totals).toEqual({
      uncachedInputTokens: 400,
      cachedInputTokens: 800,
      cacheCreationTokens: 0,
      outputTokens: 60,
      reasoningTokens: 25,
    });
    expect(records[1]?.totals).toEqual({
      uncachedInputTokens: 400,
      cachedInputTokens: 600,
      cacheCreationTokens: 0,
      outputTokens: 40,
      reasoningTokens: 20,
    });
    expect(fxUsageFormat.readMalformedRecords?.(state)).toEqual([at + 6, at + 12, at + 13]);
  });
});
