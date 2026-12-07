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
import type { AcpRegistrySettings } from "../settings.ts";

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
        dedupeKey: JSON.stringify([
          "workbuddy",
          "stage",
          stageId.startsWith("team:") ? null : (requestId ?? sessionId),
          stageId,
        ]),
      },
    ];
  }
  if (
    entry.type !== "message" ||
    entry.role !== "assistant" ||
    model === undefined ||
    sessionId === ""
  )
    return [];
  const messageId = text(data.messageId) ?? text(entry.id);
  if (messageId === undefined) return [];

  const raw = object(data.rawUsage);
  const usage = object(data.usage);
  const messageUsage = object(object(entry.message)?.usage);
  const knownInput = usage?.inputTokens ?? raw?.prompt_tokens;
  const input = tokenCount(knownInput ?? messageUsage?.input_tokens);
  const output = tokenCount(
    usage?.outputTokens ?? raw?.completion_tokens ?? messageUsage?.output_tokens,
  );
  const readTokens = tokenCount(
    raw?.prompt_cache_hit_tokens ??
      object(raw?.prompt_tokens_details)?.cached_tokens ??
      raw?.cache_read_input_tokens ??
      messageUsage?.cache_read_input_tokens,
  );
  const writeTokens = tokenCount(
    raw?.prompt_cache_write_tokens ??
      raw?.cache_creation_input_tokens ??
      messageUsage?.cache_creation_input_tokens,
  );
  const includesCache = knownInput !== undefined || messageUsage?.total_tokens === input + output;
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
      tokenCount(
        object(raw?.completion_tokens_details)?.reasoning_tokens ?? raw?.completion_thinking_tokens,
      ),
    ),
  };
  const reportedCredits = credits(raw?.credit);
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
      dedupeKey: JSON.stringify(["workbuddy", "message", requestId ?? sessionId, messageId]),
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
  supportsInstance: ({ config }) =>
    config !== undefined &&
    (config.source === "registry"
      ? config.agentId === "codebuddy-code"
      : /(?:^|[\\/])(?:codebuddy|cbc)(?:\.(?:cmd|bat|exe))?$/i.test(config.commandPath) &&
        config.commandArgs.includes("--acp")),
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
