import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "@t3tools/contracts";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import type { FxSettings } from "../settings.ts";
import { fxProfileDir } from "./profile.ts";

const Counters = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  reasoning: Schema.Number,
});
type Counters = typeof Counters.Type;

const FxScanState = Schema.Struct({
  sessionId: Schema.mutableKey(Schema.String),
  model: Schema.mutableKey(Schema.NullOr(Schema.String)),
  turnOpen: Schema.mutableKey(Schema.Boolean),
  /** The highest session totals already turned into records. */
  recorded: Schema.mutableKey(Counters),
  /** Newer totals whose `model_call`, which names the model, may still follow. */
  pending: Schema.mutableKey(
    Schema.NullOr(Schema.Struct({ seq: Schema.Number, ts: Schema.Number, totals: Counters })),
  ),
});
type FxScanState = typeof FxScanState.Type;

const Line = { v: Schema.Literal(1), seq: Schema.Number, ts: Schema.Number };
const Entry = Schema.Union([
  Schema.Struct({ ...Line, kind: Schema.Literal("session_created"), id: Schema.NonEmptyString }),
  Schema.Struct({
    ...Line,
    kind: Schema.Literals(["turn_started", "turn_committed", "turn_interrupted"]),
  }),
  Schema.Struct({
    ...Line,
    kind: Schema.Literal("set"),
    key: Schema.Literal("prefs"),
    value: Schema.Struct({ model: TrimmedNonEmptyString }),
  }),
  Schema.Struct({
    ...Line,
    kind: Schema.Literal("set"),
    key: Schema.Literal("usage"),
    value: Schema.Struct({
      input_tokens: Schema.optional(Schema.Unknown),
      output_tokens: Schema.optional(Schema.Unknown),
      cache_read_tokens: Schema.optional(Schema.Unknown),
      cache_write_tokens: Schema.optional(Schema.Unknown),
      reasoning_tokens: Schema.optional(Schema.Unknown),
    }),
  }),
  Schema.Struct({
    ...Line,
    kind: Schema.Literal("item"),
    type: Schema.Literal("model_call"),
    data: Schema.Struct({
      model: TrimmedNonEmptyString,
      /** The model that answered when `model` is a router alias. */
      routed_model: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
]);
const decodeEntry = Schema.decodeUnknownOption(Entry);

function fxRateModel(model: string): string {
  const name = model.slice(model.lastIndexOf("/") + 1);
  // The gateway writes Claude versions with dots; the rate table lists several only with dashes.
  return name.startsWith("claude-") ? name.replaceAll(".", "-") : name;
}

function recordPending(state: FxScanState): readonly UsageRecord[] {
  const { model, pending, recorded } = state;
  if (pending === null || model === null) return [];
  state.pending = null;
  // A provider's final count for a reply can lower the totals; tokens counted before stay counted.
  const highest = {
    input: Math.max(recorded.input, pending.totals.input),
    output: Math.max(recorded.output, pending.totals.output),
    cacheRead: Math.max(recorded.cacheRead, pending.totals.cacheRead),
    cacheWrite: Math.max(recorded.cacheWrite, pending.totals.cacheWrite),
    reasoning: Math.max(recorded.reasoning, pending.totals.reasoning),
  };
  state.recorded = highest;
  const added = (key: keyof Counters) => highest[key] - recorded[key];
  // Cache counters are part of input, and reasoning is part of output.
  const input = added("input");
  const cachedInputTokens = Math.min(input, added("cacheRead"));
  const cacheCreationTokens = Math.min(input - cachedInputTokens, added("cacheWrite"));
  const outputTokens = added("output");
  const totals = {
    uncachedInputTokens: input - cachedInputTokens - cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: Math.min(outputTokens, added("reasoning")),
  };
  if (totalTokens(totals) === 0) return [];
  return [
    {
      provider: "fx",
      timestampMs: pending.ts,
      model,
      rateModel: fxRateModel(model),
      sessionId: state.sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      // Forked and recovered sessions copy log lines as written, under a new session ID.
      dedupeKey: JSON.stringify([
        "fx",
        pending.seq,
        pending.ts,
        pending.totals.input,
        pending.totals.output,
      ]),
    },
  ];
}

/**
 * fx logs running session totals after every reply. The `model_call` after them names the model,
 * except for compactions, cache warming, and fx 0.0.16, which log totals alone. Counting each
 * rise of the totals once covers all of these.
 */
function parseRecord(parsed: unknown, state: FxScanState): readonly UsageRecord[] {
  const decoded = decodeEntry(parsed);
  if (Option.isNone(decoded)) return [];
  const entry = decoded.value;
  if (entry.kind === "session_created") {
    state.sessionId = entry.id;
    return [];
  }
  if (entry.kind === "item") {
    state.model = entry.data.routed_model?.trim() || entry.data.model;
    return recordPending(state);
  }
  if (entry.kind !== "set") {
    state.turnOpen = entry.kind === "turn_started";
    return recordPending(state);
  }
  if (entry.key === "prefs") {
    const records = recordPending(state);
    state.model = entry.value.model;
    return records;
  }
  if (!Number.isSafeInteger(entry.ts) || entry.ts < 0) return [];
  const records = recordPending(state);
  state.pending = {
    seq: entry.seq,
    ts: entry.ts,
    totals: {
      input: tokenCount(entry.value.input_tokens),
      output: tokenCount(entry.value.output_tokens),
      cacheRead: tokenCount(entry.value.cache_read_tokens),
      cacheWrite: tokenCount(entry.value.cache_write_tokens),
      reasoning: tokenCount(entry.value.reasoning_tokens),
    },
  };
  return state.turnOpen ? records : [...records, ...recordPending(state)];
}

const fxUsageFormat: TranscriptUsageFormat<FxScanState> = {
  selectFields: {
    v: true,
    seq: true,
    ts: true,
    kind: true,
    id: true,
    key: true,
    type: true,
    value: {
      model: true,
      input_tokens: true,
      output_tokens: true,
      cache_read_tokens: true,
      cache_write_tokens: true,
      reasoning_tokens: true,
    },
    data: { model: true, routed_model: true },
  },
  // `fast_mode` and `input_tokens` mark the `prefs` and `usage` settings, which always have them:
  // the line gate is only fast when every marker has an inner underscore.
  usageMarkers: [
    '"session_created"',
    '"turn_started"',
    '"turn_committed"',
    '"turn_interrupted"',
    '"model_call"',
    '"fast_mode"',
    '"input_tokens"',
  ],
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
  // A log that ends inside a turn, because fx was killed or is still running, counts its last
  // totals for the latest model until a `model_call` names one.
  flushPending: recordPending,
  state: {
    initial: () => ({
      sessionId: "",
      model: null,
      turnOpen: false,
      recorded: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      pending: null,
    }),
    schema: FxScanState,
  },
};

export const fxUsageReader: ProviderUsageReader<FxSettings, Path.Path> = {
  kind: "transcripts",
  provider: "fx",
  format: fxUsageFormat,
  rateModel: fxRateModel,
  directories: Effect.fn("fxUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const profile = fxProfileDir(environment, path);
    // fx refuses to start with a relative FX_HOME, so one names no history.
    return profile === undefined || !path.isAbsolute(profile)
      ? []
      : [{ dir: path.join(profile, "sessions", "v2"), fileName: "log.jsonl" }];
  }),
};
