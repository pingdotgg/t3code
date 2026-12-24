import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { CopilotSettings } from "../settings.ts";

const Entry = Schema.Struct({
  type: Schema.Literal("session.usage_record"),
  id: Schema.NonEmptyString,
  timestamp: Schema.String,
  data: Schema.Struct({
    usage: Schema.Struct({
      accounting: Schema.Struct({ sourceSessionId: Schema.NonEmptyString }),
      model: TrimmedNonEmptyString,
      inputTokens: Schema.optional(Schema.Unknown),
      outputTokens: Schema.optional(Schema.Unknown),
      cacheReadTokens: Schema.optional(Schema.Unknown),
      cacheWriteTokens: Schema.optional(Schema.Unknown),
      reasoningTokens: Schema.optional(Schema.Unknown),
    }),
  }),
});
const decodeEntry = Schema.decodeUnknownOption(Entry);

// Copilot uses dotted Claude versions where the API rate table uses dashes.
const rateModel = (model: string) => model.replace(/^(claude-[a-z]+-\d+)\.(\d+)(?=-|$)/u, "$1-$2");

function parseRecord(value: unknown): readonly UsageRecord[] {
  const decoded = decodeEntry(value);
  if (Option.isNone(decoded)) return [];
  const {
    timestamp,
    id,
    data: { usage },
  } = decoded.value;
  const timestampMs = parseTimestampMs(timestamp);
  if (timestampMs === null) return [];

  // Copilot includes both cache counters in input and reasoning in output.
  const input = tokenCount(usage.inputTokens);
  const cachedInputTokens = Math.min(input, tokenCount(usage.cacheReadTokens));
  const cacheCreationTokens = Math.min(
    input - cachedInputTokens,
    tokenCount(usage.cacheWriteTokens),
  );
  const outputTokens = tokenCount(usage.outputTokens);
  const totals = {
    uncachedInputTokens: input - cachedInputTokens - cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(usage.reasoningTokens)),
  };
  if (totalTokens(totals) === 0) return [];
  const model = usage.model;
  const rate = rateModel(model);
  return [
    {
      provider: "githubCopilot",
      timestampMs,
      model,
      ...(rate === model ? {} : { rateModel: rate }),
      sessionId: usage.accounting.sourceSessionId,
      totals,
      // Copilot's cost is in premium requests. Usage prices the tokens at API rates.
      reportedCostUsd: null,
      speed: "standard",
      // Forks copy events, including subagent calls, with their original IDs.
      dedupeKey: `githubCopilot:${id}`,
    },
  ];
}

const format: TranscriptUsageFormat<unknown> = {
  selectFields: {
    type: true,
    id: true,
    timestamp: true,
    data: {
      usage: {
        accounting: { sourceSessionId: true },
        model: true,
        inputTokens: true,
        outputTokens: true,
        cacheReadTokens: true,
        cacheWriteTokens: true,
        reasoningTokens: true,
      },
    },
  },
  usageMarkers: ['"session.usage_record"'],
  parseLine: (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    return parseRecord(parsed);
  },
  parseProjected: parseRecord,
};

export const copilotUsageReader: ProviderUsageReader<CopilotSettings, Path.Path> = {
  kind: "transcripts",
  provider: "githubCopilot",
  format,
  rateModel,
  directories: Effect.fn("copilotUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const home =
      ((yield* HostProcess.Platform) === "win32" ? environment.USERPROFILE : environment.HOME) ||
      (yield* HostProcess.HomeDirectory);
    const root = environment.COPILOT_HOME?.trim() || path.join(home, ".copilot");
    return [
      { dir: path.resolve(expandHomePath(root, home), "session-state"), fileName: "events.jsonl" },
    ];
  }),
};
