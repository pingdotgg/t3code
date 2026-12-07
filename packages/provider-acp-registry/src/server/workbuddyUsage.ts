import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  EMPTY_TOTALS,
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { isWorkBuddyAcpConfig, type AcpRegistrySettings } from "../settings.ts";

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function credits(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function firstPositiveTokenCount(...values: readonly unknown[]): number {
  for (const value of values) {
    const count = tokenCount(value);
    if (count > 0) return count;
  }
  return 0;
}

function sumTokenDetails(value: unknown, key: string): number {
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += tokenCount(object(item)?.[key]);
    return sum;
  }
  return tokenCount(object(value)?.[key]);
}

function isGenerationEntry(entry: Record<string, unknown>): boolean {
  switch (entry.type) {
    case "message":
      return entry.role === "assistant";
    case "function_call":
    case "model-usage":
    case "reasoning":
      return true;
    default:
      return false;
  }
}

function parseRecord(value: unknown): readonly UsageRecord[] {
  const entry = object(value);
  const data = object(entry?.providerData);
  if (entry === undefined || data === undefined) return [];
  const sessionId = text(entry.sessionId) ?? "";
  const timestampMs =
    typeof entry.timestamp === "number" && Number.isSafeInteger(entry.timestamp)
      ? entry.timestamp
      : parseTimestampMs(entry.timestamp);
  if (timestampMs === null) return [];

  const requestId = text(data.conversationRequestId) ?? text(data.requestId);
  const model = text(data.model) ?? text(data.requestModelId);
  if (entry.type === "credit-usage") {
    const stageId = text(data.stageId) ?? text(entry.id);
    const reportedCredits = credits(data.credit);
    if (stageId === undefined || reportedCredits === undefined) return [];
    // Forwarded sub-agent credits use stageId "team:<messageId>"; share the message key so
    // persisting both the sub-agent transcript and parent credit-usage never double-counts.
    const teamMessageId = stageId.startsWith("team:")
      ? text(stageId.slice("team:".length))
      : undefined;
    return [
      {
        provider: "workbuddy",
        model: model ?? "Tools",
        sessionId,
        timestampMs,
        totals: EMPTY_TOTALS,
        reportedCredits,
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey:
          teamMessageId !== undefined
            ? JSON.stringify(["workbuddy", "message", teamMessageId])
            : JSON.stringify(["workbuddy", "stage", requestId ?? sessionId, stageId]),
      },
    ];
  }
  if (!isGenerationEntry(entry) || model === undefined) return [];
  const messageId = text(data.messageId) ?? text(entry.id);
  if (messageId === undefined) return [];

  const raw = object(data.rawUsage);
  const usage = object(data.usage);
  const messageUsage = object(object(entry.message)?.usage);
  const input = tokenCount(
    usage?.inputTokens ?? raw?.prompt_tokens ?? raw?.input_tokens ?? messageUsage?.input_tokens,
  );
  const output = tokenCount(
    usage?.outputTokens ??
      raw?.completion_tokens ??
      raw?.output_tokens ??
      messageUsage?.output_tokens,
  );
  const readTokens = firstPositiveTokenCount(
    raw?.cache_read_input_tokens,
    raw?.cacheReadInputTokens,
    raw?.prompt_cache_hit_tokens,
    object(raw?.prompt_tokens_details)?.cached_tokens,
    sumTokenDetails(usage?.inputTokensDetails, "cached_tokens"),
    messageUsage?.cache_read_input_tokens,
  );
  const writeTokens = firstPositiveTokenCount(
    raw?.cache_creation_input_tokens,
    raw?.cacheCreationInputTokens,
    raw?.prompt_cache_write_tokens,
    messageUsage?.cache_creation_input_tokens,
  );
  const hasOpenAiInputFields =
    (raw !== undefined &&
      ("prompt_tokens" in raw ||
        "prompt_tokens_details" in raw ||
        "prompt_cache_hit_tokens" in raw ||
        "prompt_cache_miss_tokens" in raw ||
        "inputTokensDetails" in raw)) ||
    (usage !== undefined && "inputTokensDetails" in usage);
  const totalMatches =
    (usage?.totalTokens === input + output || messageUsage?.total_tokens === input + output) &&
    input >= readTokens + writeTokens;
  const includesCache = hasOpenAiInputFields || totalMatches;
  const totalInput = includesCache ? input : input + readTokens + writeTokens;
  const cacheRead = Math.min(totalInput, readTokens);
  const cacheWrite = Math.min(totalInput - cacheRead, writeTokens);
  const totals = {
    uncachedInputTokens: totalInput - cacheRead - cacheWrite,
    cachedInputTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: Math.min(
      output,
      firstPositiveTokenCount(
        object(raw?.completion_tokens_details)?.reasoning_tokens,
        raw?.completion_thinking_tokens,
        sumTokenDetails(usage?.outputTokensDetails, "reasoning_tokens"),
      ),
    ),
  };
  const reportedCredits = credits(raw?.credit ?? usage?.credit);
  if (totalTokens(totals) === 0 && reportedCredits === undefined) return [];
  return [
    {
      provider: "workbuddy",
      model,
      sessionId,
      timestampMs,
      totals,
      ...(reportedCredits === undefined ? {} : { reportedCredits }),
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: JSON.stringify(["workbuddy", "message", messageId]),
    },
  ];
}

export const workBuddyUsageFormat: TranscriptUsageFormat<void> = {
  selectFields: {
    type: true,
    role: true,
    id: true,
    sessionId: true,
    timestamp: true,
    message: { usage: true },
    providerData: {
      stageId: true,
      credit: true,
      conversationRequestId: true,
      requestId: true,
      messageId: true,
      model: true,
      requestModelId: true,
      usage: true,
      rawUsage: true,
    },
  },
  usageMarkers: ['"usage"', '"rawUsage"', '"credit-usage"'],
  sharedSessionsAcrossFiles: true,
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

export const workBuddyUsageReader: ProviderUsageReader<AcpRegistrySettings, Path.Path> = {
  kind: "transcripts",
  provider: "workbuddy",
  format: workBuddyUsageFormat,
  supportsInstance: ({ config }) => isWorkBuddyAcpConfig(config),
  directories: Effect.fn("workBuddyUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const hostHome = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const home = (platform === "win32" ? environment.USERPROFILE : environment.HOME) || hostHome;
    const configDir = environment.CODEBUDDY_CONFIG_DIR?.trim();
    if (configDir && !path.isAbsolute(expandHomePath(configDir, home))) return [];
    return [
      {
        dir: path.join(
          configDir ? expandHomePath(configDir, home) : path.join(home, ".codebuddy"),
          "projects",
        ),
      },
    ];
  }),
};
