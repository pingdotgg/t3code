import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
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

import type { GitHubCopilotSettings } from "../settings.ts";

const CumulativeModelTotals = Schema.Struct({
  uncachedInputTokens: Schema.Number,
  cachedInputTokens: Schema.Number,
  cacheCreationTokens: Schema.Number,
  outputTokens: Schema.Number,
  reasoningTokens: Schema.Number,
  calls: Schema.Number,
});

const CopilotScanState = Schema.Struct({
  sessionId: Schema.mutableKey(Schema.String),
  hasPerCallRecords: Schema.mutableKey(Schema.Boolean),
  shutdownTotals: Schema.mutableKey(Schema.Record(Schema.String, CumulativeModelTotals)),
});

type CopilotScanStateType = typeof CopilotScanState.Type;

const nonEmptyString = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

function totalsFromCopilotUsage(usage: Record<string, unknown>) {
  // Copilot's `inputTokens` includes cached reads and cache writes.
  const cachedInputTokens = tokenCount(usage.cacheReadTokens);
  const cacheCreationTokens = tokenCount(usage.cacheWriteTokens);
  const totalInput = tokenCount(usage.inputTokens);
  const uncachedInputTokens = Math.max(0, totalInput - cachedInputTokens - cacheCreationTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  const reasoningTokens = Math.min(outputTokens, tokenCount(usage.reasoningTokens));
  return {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
  };
}

function parsePerCallRecord(
  entry: Record<string, unknown>,
  data: Record<string, unknown>,
  state: CopilotScanStateType,
  timestampMs: number,
  usage: Record<string, unknown>,
): readonly UsageRecord[] {
  const model = nonEmptyString(usage.responseModel) ?? nonEmptyString(usage.model);
  if (model === undefined) return [];
  const totals = totalsFromCopilotUsage(usage);
  if (totalTokens(totals) === 0) return [];
  state.hasPerCallRecords = true;
  const entryId = nonEmptyString(entry.id) ?? nonEmptyString(data.interactionId) ?? "";
  return [
    {
      provider: "githubCopilot",
      timestampMs,
      model,
      sessionId: state.sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: JSON.stringify(["githubCopilot", entryId, entry.timestamp, model]),
    },
  ];
}

function parseShutdownRecord(
  entry: Record<string, unknown>,
  data: Record<string, unknown>,
  state: CopilotScanStateType,
  timestampMs: number,
): readonly UsageRecord[] {
  // Sessions that already wrote per-call usage records do not need cumulative shutdown summaries.
  if (state.hasPerCallRecords) return [];
  const metrics =
    unknownRecord(data.modelMetrics) ??
    unknownRecord(unknownRecord(data.accountingSnapshot)?.modelMetrics);
  if (metrics === undefined) return [];
  const records: Array<UsageRecord> = [];
  const entryId = nonEmptyString(entry.id) ?? "";
  const nextShutdownTotals = { ...state.shutdownTotals };
  for (const [model, rawMetric] of Object.entries(metrics)) {
    const metric = unknownRecord(rawMetric);
    const usage = unknownRecord(metric?.usage);
    if (usage === undefined) continue;
    const cumulative = totalsFromCopilotUsage(usage);
    const calls = tokenCount(unknownRecord(metric?.requests)?.count);
    const previous = state.shutdownTotals[model];
    nextShutdownTotals[model] = { ...cumulative, calls };
    // A resumed session's shutdown totals grow monotonically across restarts; emit only the delta.
    const delta = {
      uncachedInputTokens: Math.max(
        0,
        cumulative.uncachedInputTokens - (previous?.uncachedInputTokens ?? 0),
      ),
      cachedInputTokens: Math.max(
        0,
        cumulative.cachedInputTokens - (previous?.cachedInputTokens ?? 0),
      ),
      cacheCreationTokens: Math.max(
        0,
        cumulative.cacheCreationTokens - (previous?.cacheCreationTokens ?? 0),
      ),
      outputTokens: Math.max(0, cumulative.outputTokens - (previous?.outputTokens ?? 0)),
      reasoningTokens: Math.max(0, cumulative.reasoningTokens - (previous?.reasoningTokens ?? 0)),
    };
    const deltaCalls = Math.max(0, calls - (previous?.calls ?? 0));
    if (totalTokens(delta) === 0) continue;
    records.push({
      provider: "githubCopilot",
      timestampMs,
      model,
      sessionId: state.sessionId,
      totals: delta,
      reportedCostUsd: null,
      speed: "standard",
      ...(deltaCalls > 1 ? { modelCalls: deltaCalls } : {}),
      dedupeKey: JSON.stringify(["githubCopilot", "shutdown", entryId, entry.timestamp, model]),
    });
  }
  state.shutdownTotals = nextShutdownTotals;
  return records;
}

function parseRecord(parsed: unknown, state: CopilotScanStateType): readonly UsageRecord[] {
  const entry = unknownRecord(parsed);
  if (entry === undefined) return [];
  const type = entry.type;
  const data = unknownRecord(entry.data);
  if (data === undefined) return [];
  if (type === "session.start") {
    const sessionId = nonEmptyString(data.sessionId);
    if (sessionId !== undefined) state.sessionId = sessionId;
    return [];
  }
  const timestampMs = parseTimestampMs(entry.timestamp);
  if (timestampMs === null) return [];
  if (type === "session.usage_record") {
    const usage = unknownRecord(data.usage);
    return usage === undefined ? [] : parsePerCallRecord(entry, data, state, timestampMs, usage);
  }
  if (type === "assistant.usage") {
    return parsePerCallRecord(entry, data, state, timestampMs, data);
  }
  if (type === "session.shutdown") {
    return parseShutdownRecord(entry, data, state, timestampMs);
  }
  return [];
}

export const gitHubCopilotUsageFormat: TranscriptUsageFormat<CopilotScanStateType> = {
  selectFields: {
    type: true,
    id: true,
    timestamp: true,
    data: {
      sessionId: true,
      interactionId: true,
      model: true,
      responseModel: true,
      inputTokens: true,
      outputTokens: true,
      cacheReadTokens: true,
      cacheWriteTokens: true,
      reasoningTokens: true,
      usage: true,
      modelMetrics: true,
      accountingSnapshot: { modelMetrics: true },
    },
  },
  usageMarkers: [
    '"session.start"',
    '"session.usage_record"',
    '"assistant.usage"',
    '"session.shutdown"',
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
  state: {
    initial: () => ({ sessionId: "", hasPerCallRecords: false, shutdownTotals: {} }),
    schema: CopilotScanState,
  },
};

export function resolveCopilotSessionStateDir(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
  platform: NodeJS.Platform,
  path: Path.Path,
): string {
  const envHome =
    (platform === "win32" ? environment.USERPROFILE : undefined)?.trim() ||
    environment.HOME?.trim() ||
    hostHome;
  // Copilot takes this path literally, without expanding `~`.
  if (environment.COPILOT_HOME) return path.resolve(environment.COPILOT_HOME, "session-state");
  const xdgStateHome = environment.XDG_STATE_HOME?.trim();
  const baseDir = xdgStateHome
    ? path.join(expandHomePath(xdgStateHome, envHome), ".copilot")
    : path.join(envHome, ".copilot");
  return path.resolve(baseDir, "session-state");
}

export const gitHubCopilotUsageReader: ProviderUsageReader<GitHubCopilotSettings, Path.Path> = {
  kind: "transcripts",
  provider: "githubCopilot",
  format: gitHubCopilotUsageFormat,
  directories: Effect.fn("gitHubCopilotUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    return [
      {
        dir: resolveCopilotSessionStateDir(environment, home, platform, path),
        fileName: "events.jsonl",
      },
    ];
  }),
};
