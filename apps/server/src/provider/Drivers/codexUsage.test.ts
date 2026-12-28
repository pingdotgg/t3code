import { describe, expect, it } from "@effect/vitest";
import { totalTokens } from "@t3tools/provider-core/server/usage";

import {
  type CodexScanState,
  codexUsageFormat,
  initialCodexScanState,
  parseCodexLine as parseCodexRecords,
} from "./codexUsage.ts";

function parseCodexLine(line: string, state: CodexScanState) {
  const records = parseCodexRecords(line, state);
  expect(records.length).toBeLessThanOrEqual(1);
  return records[0] ?? null;
}

describe("parseCodexLine", () => {
  const sessionMeta = JSON.stringify({
    type: "session_meta",
    timestamp: "2026-08-01T05:17:41.289Z",
    payload: { type: "session_meta", id: "019fbbc1-b12c-7360-a685-28c181f0025f" },
  });
  const turnContext = JSON.stringify({
    type: "turn_context",
    timestamp: "2026-08-01T05:17:42.694Z",
    payload: { type: "turn_context", model: "gpt-5.6-sol" },
  });
  const tokenCount = (inputTokens: number, cached: number, output: number, reasoning: number) =>
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-08-01T05:17:49.919Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: inputTokens,
            cached_input_tokens: cached,
            cache_write_input_tokens: 0,
            output_tokens: output,
            reasoning_output_tokens: reasoning,
          },
        },
      },
    });
  const counters = (input: number, output: number) => ({
    input_tokens: input,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: input + output,
  });
  const counted = (last: unknown, total?: unknown, extra = {}) =>
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-08-01T05:17:49.919Z",
      payload: {
        type: "token_count",
        info: { last_token_usage: last, total_token_usage: total, ...extra },
      },
    });

  it("attributes usage to the model from the preceding turn context", () => {
    const state = initialCodexScanState();
    parseCodexLine(sessionMeta, state);
    parseCodexLine(turnContext, state);
    const record = parseCodexLine(tokenCount(19239, 11008, 299, 116), state);

    expect(record?.provider).toBe("codex");
    expect(record?.model).toBe("gpt-5.6-sol");
    expect(record?.sessionId).toBe("019fbbc1-b12c-7360-a685-28c181f0025f");
    expect(record?.totals.uncachedInputTokens).toBe(19239 - 11008);
    expect(record?.totals.cachedInputTokens).toBe(11008);
    expect(record?.totals.reasoningTokens).toBe(116);
  });

  it("skips a repeated token_count so deltas are not double counted", () => {
    const state = initialCodexScanState();
    parseCodexLine(turnContext, state);
    const first = parseCodexLine(tokenCount(100, 0, 10, 0), state);
    const repeat = parseCodexLine(tokenCount(100, 0, 10, 0), state);

    expect(first).not.toBeNull();
    expect(repeat).toBeNull();
  });

  it("bills only the latest request when a continuation has no initial counter baseline", () => {
    const state = initialCodexScanState();
    parseCodexLine(
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-08-01T05:17:41.000Z",
        payload: {
          id: "child",
          model_provider: "openai",
          source: "vscode",
        },
      }),
      state,
    );
    parseCodexLine(turnContext, state);
    const request = {
      ...counters(100, 20),
      cached_input_tokens: 30,
      cache_write_input_tokens: 10,
      reasoning_output_tokens: 5,
    };
    const cumulative = {
      ...counters(500, 60),
      cached_input_tokens: 200,
      cache_write_input_tokens: 20,
      reasoning_output_tokens: 15,
    };
    const first = counted(request, cumulative);
    expect(parseCodexLine(first, state)).toMatchObject({
      sessionId: "child",
      totals: {
        uncachedInputTokens: 60,
        cachedInputTokens: 30,
        cacheCreationTokens: 10,
        outputTokens: 20,
        reasoningTokens: 5,
      },
    });
    expect(parseCodexLine(first, state)).toBeNull();
    expect(parseCodexLine(counted(counters(10, 2), cumulative), state)).toBeNull();
    expect(
      parseCodexLine(
        counted(counters(10, 2), {
          ...cumulative,
          input_tokens: 510,
          output_tokens: 62,
          total_tokens: 572,
        }),
        state,
      )?.totals.outputTokens,
    ).toBe(2);
    expect(codexUsageFormat.readMalformedRecords?.(state).length).toBe(0);
  });

  it("bills each interrupted turn's request with the model, tier and time it was read under", () => {
    const state = initialCodexScanState();
    const line = (type: string, time: string, payload: Record<string, unknown>) =>
      JSON.stringify({ type, timestamp: `2026-11-0${time}Z`, payload });
    const context = (time: string, turn_id: string, model: string) =>
      line("turn_context", time, { turn_id, model });
    const tier = (time: string, service_tier: string) =>
      line("event_msg", time, {
        type: "thread_settings_applied",
        thread_settings: { service_tier },
      });
    const request = (time: string, usage: unknown) => line("token_usage_record", time, { usage });
    const snapshot = (time: string, last: unknown, total: unknown) =>
      line("event_msg", time, {
        type: "token_count",
        info: { last_token_usage: last, total_token_usage: total },
      });
    const parsed = [
      line("session_meta", "1T23:59:50", { id: "session-a", model_provider: "openai" }),
      context("1T23:59:50", "turn-1", "gpt-6-sol"),
      request("1T23:59:51", counters(100, 20)),
      snapshot("1T23:59:52", counters(100, 20), counters(100, 20)),
      // One interrupted turn whose requests straddle midnight.
      request("1T23:59:59", counters(150, 10)),
      request("2T00:00:01", counters(50, 5)),
      tier("2T00:00:02", "priority"),
      context("2T00:00:02", "turn-2", "gpt-6-astra"),
      request("2T00:00:03", counters(50, 5)),
      request("2T00:00:04", counters(30, 5)),
      tier("2T00:00:05", "default"),
      context("2T00:00:05", "turn-3", "gpt-6-sol"),
      request("2T00:00:06", counters(200, 30)),
      snapshot("2T00:00:07", counters(200, 30), counters(580, 75)),
    ].flatMap((value) => parseCodexRecords(value, state));

    const at = (time: string) => Date.parse(`2026-11-0${time}Z`);
    expect(
      parsed.map((record) => ({
        tokens: totalTokens(record.totals),
        model: record.model,
        speed: record.speed,
        timestampMs: record.timestampMs,
        unresolvedServiceTierTurnId: record.unresolvedServiceTierTurnId,
      })),
    ).toEqual([
      {
        tokens: 120,
        model: "gpt-6-sol",
        speed: "standard",
        timestampMs: at("1T23:59:52"),
        unresolvedServiceTierTurnId: "turn-1",
      },
      {
        tokens: 160,
        model: "gpt-6-sol",
        speed: "standard",
        timestampMs: at("1T23:59:59"),
        unresolvedServiceTierTurnId: "turn-1",
      },
      {
        tokens: 55,
        model: "gpt-6-sol",
        speed: "standard",
        timestampMs: at("2T00:00:01"),
        unresolvedServiceTierTurnId: "turn-1",
      },
      {
        tokens: 55,
        model: "gpt-6-astra",
        speed: "fast",
        timestampMs: at("2T00:00:03"),
        unresolvedServiceTierTurnId: undefined,
      },
      {
        tokens: 35,
        model: "gpt-6-astra",
        speed: "fast",
        timestampMs: at("2T00:00:04"),
        unresolvedServiceTierTurnId: undefined,
      },
      {
        tokens: 230,
        model: "gpt-6-sol",
        speed: "standard",
        timestampMs: at("2T00:00:07"),
        unresolvedServiceTierTurnId: undefined,
      },
    ]);
    expect(state.malformedRecords).toBe(0);
  });

  it("bills request-ledger usage through resumed context counters and compaction", () => {
    const state = initialCodexScanState();
    const request = (response_id: string, usage: unknown) =>
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-08-01T05:17:45.000Z",
        payload: { response_id, usage },
      });
    parseCodexLine(sessionMeta, state);
    parseCodexLine(turnContext, state);
    parseCodexLine(counted(counters(100, 20), counters(1000, 200)), state);
    // Resume restores older context counters, while the request ledger continues.
    expect(
      parseCodexLine(request("response-1", counters(80, 10)), state)?.totals.outputTokens,
    ).toBe(10);
    expect(parseCodexLine(counted(counters(80, 10), counters(580, 110)), state)).toBeNull();
    // Rate-limit refreshes repeat the snapshot without another request.
    expect(parseCodexLine(counted(counters(80, 10), counters(580, 110)), state)).toBeNull();
    expect(
      parseCodexLine(request("compaction", counters(90, 15)), state)?.totals.outputTokens,
    ).toBe(15);
    parseCodexLine(turnContext, state);
    expect(
      parseCodexLine(counted({ ...counters(0, 0), total_tokens: 40 }, counters(580, 110)), state),
    ).toBeNull();
    expect(parseCodexLine(request("response-2", counters(30, 5)), state)?.totals.outputTokens).toBe(
      5,
    );
    expect(parseCodexLine(counted(counters(30, 5), counters(610, 115)), state)).toBeNull();
    expect(state.malformedRecords).toBe(0);
    // A later turn from an older CLI can still report usage through snapshots alone.
    parseCodexLine(turnContext, state);
    expect(
      parseCodexLine(counted(counters(20, 2), counters(630, 117)), state)?.totals.outputTokens,
    ).toBe(2);
    expect(
      parseCodexLine(request("interrupted", counters(40, 4)), state)?.totals.outputTokens,
    ).toBe(4);
    parseCodexLine(turnContext, state);
    expect(
      parseCodexLine(counted(counters(10, 1), counters(680, 122)), state)?.totals.outputTokens,
    ).toBe(1);
    expect(parseCodexLine(request("", counters(15, 3)), state)).toBeNull();
    parseCodexLine(turnContext, state);
    const transition = parseCodexRecords(request("upgraded", counters(25, 5)), state);
    expect(transition.map((record) => record.totals.outputTokens)).toEqual([3, 5]);
    expect(parseCodexLine(counted(counters(25, 5), counters(720, 130)), state)).toBeNull();
    expect(parseCodexLine(request("", counters(10, 1)), state)).toBeNull();
    expect(
      parseCodexLine(counted(counters(10, 1), counters(730, 131)), state)?.totals.outputTokens,
    ).toBe(1);
    expect(parseCodexLine(counted(counters(10, 1), counters(730, 131)), state)).toBeNull();
    expect(state.malformedRecords).toBe(0);
  });

  it("bills the first request after a resume restarts the cumulative counters", () => {
    const state = initialCodexScanState();
    parseCodexLine(turnContext, state);
    parseCodexLine(counted(counters(100, 20), counters(100, 20)), state);
    expect(
      parseCodexLine(counted(counters(30, 5), counters(30, 5)), state)?.totals.outputTokens,
    ).toBe(5);
    expect(
      parseCodexLine(counted(counters(10, 2), counters(40, 7)), state)?.totals.outputTokens,
    ).toBe(2);
    // The restarted counters can land exactly on the total the old ones stopped at.
    expect(
      parseCodexLine(counted(counters(60, 13), counters(100, 20)), state)?.totals.outputTokens,
    ).toBe(13);
    expect(
      parseCodexLine(counted(counters(10, 2), counters(110, 22)), state)?.totals.outputTokens,
    ).toBe(2);
    // So can requests an interrupted turn left unreported.
    const request = (usage: unknown) =>
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-08-01T05:17:49.919Z",
        payload: { usage },
      });
    const bridged = [
      counted(counters(35, 5), counters(35, 5)),
      request(counters(45, 10)),
      request(counters(30, 7)),
      counted(counters(30, 7), counters(110, 22)),
    ].flatMap((line) => parseCodexRecords(line, state));
    expect(bridged.map((record) => record.totals.outputTokens)).toEqual([5, 10, 7]);
    expect(codexUsageFormat.readMalformedRecords?.(state).length).toBe(0);
  });

  it("bills every request when two Codex processes resume one session and interleave", () => {
    const state = initialCodexScanState();
    const at = (time: string, last: unknown, total: unknown) =>
      JSON.stringify({
        type: "event_msg",
        timestamp: `2026-12-28T09:16:${time}Z`,
        payload: {
          type: "token_count",
          info: { last_token_usage: last, total_token_usage: total },
        },
      });
    parseCodexLine(turnContext, state);
    // Counters from a Codex 0.145 rollout; each process counts on from the shared 18570/111.
    const parsed = [
      at("31.182", counters(18570, 111), counters(18570, 111)),
      at("35.472", counters(9397, 95), counters(27967, 206)),
      at("35.679", counters(9401, 116), counters(27971, 227)),
      at("38.078", counters(16340, 56), counters(44311, 283)),
      at("40.163", counters(9531, 58), counters(37498, 264)),
      at("40.473", counters(16435, 60), counters(60746, 343)),
    ].flatMap((line) => parseCodexRecords(line, state));

    expect(parsed.map((record) => record.totals.outputTokens)).toEqual([111, 95, 116, 56, 58, 60]);
    expect(state.malformedRecords).toBe(0);

    // A process repeating its latest snapshot after the other one wrote is not a new request.
    const repeats = [
      at("41.000", counters(9531, 58), counters(37498, 264)),
      at("41.100", counters(16435, 60), counters(60746, 343)),
      at("42.000", counters(100, 7), counters(37598, 271)),
      at("42.100", counters(16435, 60), counters(60746, 343)),
      at("43.000", counters(200, 9), counters(60946, 352)),
    ].flatMap((line) => parseCodexRecords(line, state));
    expect(repeats.map((record) => record.totals.outputTokens)).toEqual([7, 9]);
    expect(state.malformedRecords).toBe(0);

    // A different request from an earlier checkpoint can reach the total another sequence stopped at.
    const collided = initialCodexScanState();
    parseCodexLine(turnContext, collided);
    const requests = [
      at("50.000", counters(40, 8), counters(40, 8)),
      at("51.000", counters(30, 5), counters(70, 13)),
      at("52.000", counters(30, 7), counters(100, 20)),
      at("53.000", counters(150, 30), counters(150, 30)),
      at("54.000", counters(60, 12), counters(100, 20)),
    ].flatMap((line) => parseCodexRecords(line, collided));
    expect(requests.map((record) => record.totals.outputTokens)).toEqual([8, 5, 7, 30, 12]);
    expect(collided.malformedRecords).toBe(0);

    // A repeat makes its sequence current again, so a rewind within that sequence still counts.
    const repeated = initialCodexScanState();
    parseCodexLine(turnContext, repeated);
    const rewinds = [
      at("55.000", counters(30, 2), counters(30, 2)),
      at("56.000", counters(30, 3), counters(60, 5)),
      at("57.000", counters(10, 1), counters(10, 1)),
      at("58.000", counters(30, 3), counters(60, 5)),
      at("59.000", counters(20, 4), counters(50, 6)),
    ].flatMap((line) => parseCodexRecords(line, repeated));
    expect(rewinds.map((record) => record.totals.outputTokens)).toEqual([2, 3, 1, 4]);
    expect(repeated.malformedRecords).toBe(0);
  });

  // A forked/subagent rollout opens with the parent's history copied in and
  // every line re-stamped to the fork instant, then the ancestors' session
  // metas. Counting those again multiplied usage ~1.85x on real data.
  describe("forked rollouts", () => {
    const meta = (overrides: {
      id: string;
      timestamp: string;
      forkedFromId?: string;
      spawnParentId?: string;
    }) =>
      JSON.stringify({
        type: "session_meta",
        timestamp: overrides.timestamp,
        payload: {
          type: "session_meta",
          id: overrides.id,
          ...(overrides.forkedFromId === undefined
            ? {}
            : { forked_from_id: overrides.forkedFromId }),
          ...(overrides.spawnParentId === undefined
            ? {}
            : {
                source: {
                  subagent: { thread_spawn: { parent_thread_id: overrides.spawnParentId } },
                },
              }),
        },
      });
    const stamped = (timestamp: string, line: string) => {
      const parsed = JSON.parse(line) as { timestamp: string };
      parsed.timestamp = timestamp;
      return JSON.stringify(parsed);
    };

    it("drops the re-stamped copied burst and keeps the first real event", () => {
      const state = initialCodexScanState();
      const forkInstant = "2026-08-01T05:00:00.000Z";
      parseCodexLine(meta({ id: "child", timestamp: forkInstant, forkedFromId: "parent" }), state);
      parseCodexLine(meta({ id: "parent", timestamp: forkInstant }), state);
      parseCodexLine(stamped(forkInstant, turnContext), state);

      expect(
        parseCodexLine(
          stamped("2026-08-01T05:00:00.001Z", counted(counters(100, 10), counters(100, 10))),
          state,
        ),
      ).toBeNull();
      expect(
        parseCodexLine(
          stamped("2026-08-01T05:00:00.002Z", counted(counters(200, 20), counters(300, 30))),
          state,
        ),
      ).toBeNull();

      const real = parseCodexLine(
        stamped("2026-08-01T05:00:06.000Z", counted(counters(200, 20), counters(500, 50))),
        state,
      );
      expect(real).not.toBeNull();
      expect(real?.sessionId).toBe("child");
      expect(real?.totals.outputTokens).toBe(20);

      const next = parseCodexLine(
        stamped("2026-08-01T05:00:06.100Z", counted(counters(400, 40), counters(900, 90))),
        state,
      );
      expect(next).not.toBeNull();
      expect(codexUsageFormat.readMalformedRecords?.(state).length).toBe(0);
    });

    it("recognizes subagent spawns without forked_from_id", () => {
      const state = initialCodexScanState();
      const spawnInstant = "2026-08-01T05:00:00.000Z";
      parseCodexLine(
        meta({ id: "child", timestamp: spawnInstant, spawnParentId: "parent" }),
        state,
      );
      parseCodexLine(stamped(spawnInstant, turnContext), state);
      expect(
        parseCodexLine(stamped("2026-08-01T05:00:00.001Z", tokenCount(100, 0, 10, 0)), state),
      ).toBeNull();
    });
  });
});
