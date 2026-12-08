import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { FxSettings } from "../settings.ts";

const TokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Counters = Schema.Struct({
  input_tokens: TokenCount,
  output_tokens: TokenCount,
  cache_read_tokens: TokenCount,
  cache_write_tokens: TokenCount,
  reasoning_tokens: TokenCount,
}).check(
  Schema.makeFilter(
    (usage) =>
      usage.cache_read_tokens + usage.cache_write_tokens <= usage.input_tokens &&
      usage.reasoning_tokens <= usage.output_tokens,
  ),
);
type Counters = typeof Counters.Type;
const CounterFields = Object.keys(Counters.fields) as (keyof Counters)[];
const decodeCounters = Schema.decodeUnknownOption(Counters);
const RawCounters = Schema.Struct({
  input_tokens: TokenCount,
  output_tokens: TokenCount,
  cache_read_tokens: Schema.optional(Schema.NullOr(TokenCount)),
  cache_write_tokens: Schema.optional(Schema.NullOr(TokenCount)),
  reasoning_tokens: Schema.optional(Schema.NullOr(TokenCount)),
});
const decodeRawCounters = Schema.decodeUnknownOption(RawCounters);
const decodeSnapshot = Schema.decodeUnknownOption(Schema.Struct({ usage: Schema.Unknown }));
const PendingUsage = Schema.Struct({ timestampMs: TokenCount, counters: Counters });
export const FxScanState = Schema.Struct({
  sessionId: Schema.mutableKey(Schema.String),
  cumulative: Schema.mutableKey(Schema.NullOr(Counters)),
  pending: Schema.mutableKey(Schema.NullOr(PendingUsage)),
  malformedRecords: Schema.mutableKey(Schema.mutable(Schema.Array(TokenCount))),
});
type FxScanState = typeof FxScanState.Type;
const Entry = Schema.Struct({
  v: Schema.Literal(1),
  seq: TokenCount,
  ts: TokenCount,
  kind: Schema.String,
  id: Schema.optional(Schema.NonEmptyString),
  key: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  value: Schema.optional(Schema.Unknown),
  data: Schema.optional(Schema.Unknown),
  state: Schema.optional(Schema.Unknown),
});
const decodeEntry = Schema.decodeUnknownOption(Entry);
const ModelCall = Schema.Struct({
  outcome: Schema.Literals(["completed", "failed", "cancelled"]),
  provider: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  generation_id: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
  at_ms: TokenCount,
  input_tokens: Schema.optional(Schema.NullOr(TokenCount)),
  output_tokens: Schema.optional(Schema.NullOr(TokenCount)),
});
const decodeModelCall = Schema.decodeUnknownOption(ModelCall);

function fxRateModel(model: string): string {
  // FX uses gateway maker prefixes; estimates use the canonical model's API rates.
  return model.slice(model.indexOf("/") + 1);
}

function normalizedCounters(value: unknown): Counters | null {
  const raw = decodeRawCounters(value);
  if (Option.isNone(raw)) return null;
  const counters = decodeCounters({
    ...raw.value,
    cache_read_tokens: raw.value.cache_read_tokens ?? 0,
    cache_write_tokens: raw.value.cache_write_tokens ?? 0,
    reasoning_tokens: raw.value.reasoning_tokens ?? 0,
  });
  return Option.isNone(counters) ? null : counters.value;
}

export function initialFxScanState(): FxScanState {
  return { sessionId: "", cumulative: null, pending: null, malformedRecords: [] };
}

function parseRecord(parsed: unknown, state: FxScanState): readonly UsageRecord[] {
  const decoded = decodeEntry(parsed);
  if (Option.isNone(decoded)) return [];
  const entry = decoded.value;
  if (entry.kind === "session_created" && entry.id !== undefined) {
    state.sessionId = entry.id;
    state.cumulative = null;
    state.pending = null;
    return [];
  }
  if (entry.kind === "set" && entry.key === "usage") {
    if (state.pending !== null) state.malformedRecords.push(state.pending.timestampMs);
    state.pending = null;
    const cumulative = normalizedCounters(entry.value);
    if (cumulative === null) {
      state.malformedRecords.push(entry.ts);
      return [];
    }
    const delta = decodeCounters(
      Object.fromEntries(
        CounterFields.map((key) => [key, cumulative[key] - (state.cumulative?.[key] ?? 0)]),
      ),
    );
    state.cumulative = cumulative;
    if (Option.isNone(delta)) state.malformedRecords.push(entry.ts);
    else state.pending = { timestampMs: entry.ts, counters: delta.value };
    return [];
  }
  if (entry.kind === "snapshot") {
    const snapshot = decodeSnapshot(entry.state);
    if (Option.isNone(snapshot)) return [];
    const cumulative = normalizedCounters(snapshot.value.usage);
    if (cumulative !== null) {
      if (CounterFields.some((key) => cumulative[key] !== state.cumulative?.[key])) {
        state.pending = null;
      }
      // A valid snapshot repairs the baseline after an invalid set; it is never billed.
      state.cumulative = cumulative;
    }
    return [];
  }
  if (entry.kind !== "item" || entry.type !== "model_call") return [];
  const pending = state.pending;
  state.pending = null;
  const decodedCall = decodeModelCall(entry.data);
  if (Option.isNone(decodedCall)) {
    state.malformedRecords.push(entry.ts);
    return [];
  }
  const call = decodedCall.value;
  if (call.outcome !== "completed") return [];
  if (
    pending === null ||
    state.sessionId.length === 0 ||
    pending.counters.input_tokens !== call.input_tokens ||
    pending.counters.output_tokens !== call.output_tokens
  ) {
    state.malformedRecords.push(entry.ts);
    return [];
  }
  const usage = pending.counters;
  const totals = {
    // FX prompt totals include cached input; output already includes reasoning.
    uncachedInputTokens: usage.input_tokens - usage.cache_read_tokens - usage.cache_write_tokens,
    cachedInputTokens: usage.cache_read_tokens,
    cacheCreationTokens: usage.cache_write_tokens,
    outputTokens: usage.output_tokens,
    reasoningTokens: usage.reasoning_tokens,
  };
  if (totalTokens(totals) === 0) return [];
  return [
    {
      provider: "fx",
      timestampMs: call.at_ms,
      model: call.model,
      rateModel: fxRateModel(call.model),
      sessionId: state.sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: JSON.stringify([
        "fx",
        call.provider,
        call.generation_id ?? [state.sessionId, entry.seq],
      ]),
    },
  ];
}

export const fxUsageFormat: TranscriptUsageFormat<FxScanState> = {
  selectFields: {
    v: true,
    seq: true,
    ts: true,
    kind: true,
    id: true,
    key: true,
    type: true,
    value: {
      input_tokens: true,
      output_tokens: true,
      cache_read_tokens: true,
      cache_write_tokens: true,
      reasoning_tokens: true,
    },
    data: {
      outcome: true,
      provider: true,
      model: true,
      generation_id: true,
      at_ms: true,
      input_tokens: true,
      output_tokens: true,
    },
    state: { usage: true },
  },
  usageMarkers: ['"session_created"', '"usage"', '"model_call"'],
  parseLine: (line, state) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    return parseRecord(parsed, state);
  },
  parseProjected: parseRecord,
  readMalformedRecords: (state) => state.malformedRecords,
  state: { initial: initialFxScanState, schema: FxScanState },
};

export const fxUsageReader: ProviderUsageReader<FxSettings, Path.Path> = {
  kind: "transcripts",
  provider: "fx",
  format: fxUsageFormat,
  rateModel: fxRateModel,
  directories: Effect.fn("fxUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const hostHome = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const home = (platform === "win32" ? environment.USERPROFILE : environment.HOME) || hostHome;
    const profile = environment.FX_HOME?.trim() || path.join(home, ".fx");
    return [
      { dir: path.resolve(expandHomePath(profile, home), "sessions"), fileName: "log.jsonl" },
    ];
  }),
};
