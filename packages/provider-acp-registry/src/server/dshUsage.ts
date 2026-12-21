import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  FIRST_PARTY_RATE_PROVIDERS,
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isDshAcpRegistryConfig, type AcpRegistrySettings } from "../settings.ts";

/** DSH's current (v4) transcript generations; older files in sessions are archives or backups. */
const DSH_TRANSCRIPT_FILE_NAMES = ["session.v4.jsonl", "session.v4.jsonl.zstd"] as const;

const DshScanState = Schema.Struct({
  sessionId: Schema.mutableKey(Schema.String),
  routeProvider: Schema.mutableKey(Schema.String),
  routeModel: Schema.mutableKey(Schema.String),
});

const Usage = Schema.Struct({
  inputTokens: Schema.optional(Schema.Unknown),
  outputTokens: Schema.optional(Schema.Unknown),
  cacheReadTokens: Schema.optional(Schema.Unknown),
  cacheWriteTokens: Schema.optional(Schema.Unknown),
  reasoningTokens: Schema.optional(Schema.Unknown),
});
const ModelSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  model: Schema.optional(Schema.Unknown),
});
const Entry = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("session"),
    id: Schema.NonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("request/header"),
    data: Schema.Struct({
      header: Schema.Struct({
        config: Schema.Struct({
          provider: Schema.optional(Schema.Unknown),
          model: Schema.optional(Schema.Unknown),
        }),
      }),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("assistant/message"),
    seq: Schema.optional(Schema.Number),
    time: Schema.Unknown,
    data: Schema.Struct({
      message: Schema.Struct({
        id: Schema.optional(Schema.Unknown),
        source: Schema.optional(Schema.NullOr(ModelSource)),
      }),
      usage: Schema.optional(Schema.NullOr(Usage)),
      stream: Schema.optional(Schema.Unknown),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("assistant/attempt"),
    seq: Schema.optional(Schema.Number),
    time: Schema.Unknown,
    data: Schema.Struct({
      stream: Schema.optional(Schema.Unknown),
    }),
  }),
]);
const decodeEntry = Schema.decodeUnknownOption(Entry);
const decodeUsage = Schema.decodeUnknownOption(Usage);

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function timestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  return parseTimestampMs(value);
}

/** The last usage sample in a durable assistant stream, matching DSH's token meter. */
function streamUsage(stream: unknown): typeof Usage.Type | undefined {
  if (!Array.isArray(stream)) return undefined;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (typeof record !== "object" || record === null) continue;
    if ((record as { readonly type?: unknown }).type !== "chunk") continue;
    const chunk = (record as { readonly chunk?: unknown }).chunk;
    if (typeof chunk !== "object" || chunk === null) continue;
    const candidate = chunk as { readonly type?: unknown; readonly usage?: unknown };
    if (candidate.type !== "usage") continue;
    const decoded = decodeUsage(candidate.usage);
    if (Option.isSome(decoded)) return decoded.value;
  }
  return undefined;
}

function parseRecord(parsed: unknown, state: typeof DshScanState.Type): readonly UsageRecord[] {
  const decoded = decodeEntry(parsed);
  if (Option.isNone(decoded)) return [];
  const entry = decoded.value;
  if (entry.type === "session") {
    state.sessionId = entry.id;
    // A new session starts without the previous session's routing.
    state.routeProvider = "";
    state.routeModel = "";
    return [];
  }
  if (entry.type === "request/header") {
    const provider = nonEmptyText(entry.data.header.config.provider);
    const model = nonEmptyText(entry.data.header.config.model);
    if (model !== undefined) {
      state.routeProvider = provider ?? "";
      state.routeModel = model;
    }
    return [];
  }
  const timestamp = timestampMs(entry.time);
  if (timestamp === null) return [];

  let provider: string | undefined;
  let sourceModel: string | undefined;
  let rawUsage: typeof Usage.Type | undefined;
  let messageId: string | undefined;
  if (entry.type === "assistant/message") {
    const source = entry.data.message.source ?? undefined;
    const sourceProvider = nonEmptyText(source?.provider);
    const sourceModelValue = nonEmptyText(source?.model);
    if (sourceModelValue === undefined) return [];
    provider = sourceProvider;
    sourceModel = sourceModelValue;
    state.routeProvider = sourceProvider ?? "";
    state.routeModel = sourceModelValue;
    // A settled message's explicit usage is authoritative; stream samples cover adapters
    // that only report usage on the final chunk.
    rawUsage = entry.data.usage ?? streamUsage(entry.data.stream);
    messageId = nonEmptyText(entry.data.message.id);
  } else {
    // Failed attempts have no message source; DSH logs the request header before dispatch.
    provider = nonEmptyText(state.routeProvider);
    sourceModel = nonEmptyText(state.routeModel);
    rawUsage = streamUsage(entry.data.stream);
  }
  if (sourceModel === undefined || rawUsage === undefined) return [];
  // Match Pi: keep the routing provider in the displayed model and its original ID for rates.
  const model = provider === undefined ? sourceModel : `${provider}/${sourceModel}`;
  const outputTokens = tokenCount(rawUsage.outputTokens);
  const totals = {
    // DSH's input, cache read, and cache write counters are already disjoint.
    uncachedInputTokens: tokenCount(rawUsage.inputTokens),
    cachedInputTokens: tokenCount(rawUsage.cacheReadTokens),
    cacheCreationTokens: tokenCount(rawUsage.cacheWriteTokens),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(rawUsage.reasoningTokens)),
  };
  if (totalTokens(totals) === 0) return [];
  // Each settled attempt event is one billed request; event sequence keeps retries distinct.
  const identity =
    messageId ??
    (state.sessionId.length > 0 && entry.seq !== undefined
      ? `${state.sessionId}:${entry.seq}`
      : undefined);
  return [
    {
      provider: "dsh",
      timestampMs: timestamp,
      model,
      rateModel: sourceModel,
      sessionId: state.sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey:
        identity === undefined ? null : JSON.stringify(["dsh", identity, timestamp, model]),
    },
  ];
}

export const dshUsageFormat: TranscriptUsageFormat<typeof DshScanState.Type> = {
  selectFields: {
    type: true,
    id: true,
    seq: true,
    time: true,
    data: {
      message: { id: true, source: { provider: true, model: true } },
      usage: {
        inputTokens: true,
        outputTokens: true,
        cacheReadTokens: true,
        cacheWriteTokens: true,
        reasoningTokens: true,
      },
      stream: {
        "*": {
          type: true,
          chunk: {
            type: true,
            usage: {
              inputTokens: true,
              outputTokens: true,
              cacheReadTokens: true,
              cacheWriteTokens: true,
              reasoningTokens: true,
            },
          },
        },
      },
      header: { config: { provider: true, model: true } },
    },
  },
  usageMarkers: ['"usage"', '"session"', '"request/header"'],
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
  state: {
    initial: () => ({ sessionId: "", routeProvider: "", routeModel: "" }),
    schema: DshScanState,
  },
};

export type DshUsageReaderEnv = Path.Path;

export const dshUsageReader: ProviderUsageReader<AcpRegistrySettings, DshUsageReaderEnv> = {
  kind: "transcripts",
  provider: "dsh",
  format: dshUsageFormat,
  // Routed `<provider>/<model>` strips to the source model; a first-party vendor
  // prefix on a provider-less ID (`deepseek/...`) is part of the model name.
  rateModel: (model) => {
    const slash = model.indexOf("/");
    if (slash === -1) return model;
    return FIRST_PARTY_RATE_PROVIDERS.has(model.slice(0, slash).toLowerCase())
      ? model
      : model.slice(slash + 1);
  },
  directories: Effect.fn("dshUsageReader.directories")(function* ({ config, environment }) {
    if (!isDshAcpRegistryConfig(config)) return [];
    const path = yield* Path.Path;
    const hostHome = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const configuredHome = (
      platform === "win32" ? environment.USERPROFILE : environment.HOME
    )?.trim();
    const home =
      configuredHome !== undefined && configuredHome.length > 0 ? configuredHome : hostHome;
    const configured = environment.DSH_HOME?.trim();
    const dshHome = configured ? expandHomePath(configured, home) : path.join(home, ".dsh");
    return [{ dir: path.resolve(dshHome, "sessions"), fileName: DSH_TRANSCRIPT_FILE_NAMES }];
  }),
};
