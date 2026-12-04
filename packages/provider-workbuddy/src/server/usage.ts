// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import type { WorkBuddySettings } from "../settings.ts";
import { resolveWorkBuddyHomeDir } from "./memory.ts";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseWorkBuddyRecord(parsed: unknown): readonly UsageRecord[] {
  const record = asRecord(parsed);
  if (!record) return [];

  const providerData = asRecord(record.providerData);
  const message = asRecord(record.message);
  const rawUsage =
    asRecord(record.usage) ?? asRecord(providerData?.usage) ?? asRecord(message?.usage);
  if (!rawUsage) return [];

  const timestampMs =
    parseTimestampMs(record.timestamp) ??
    (typeof record.timestamp === "number" && Number.isFinite(record.timestamp)
      ? Math.trunc(record.timestamp)
      : null);
  if (timestampMs === null) return [];

  const totals = {
    uncachedInputTokens: tokenCount(rawUsage.input_tokens ?? rawUsage.inputTokens),
    cachedInputTokens: tokenCount(
      rawUsage.cache_read_input_tokens ?? rawUsage.cacheReadInputTokens,
    ),
    cacheCreationTokens: tokenCount(
      rawUsage.cache_creation_input_tokens ?? rawUsage.cacheCreationInputTokens,
    ),
    outputTokens: tokenCount(rawUsage.output_tokens ?? rawUsage.outputTokens),
    reasoningTokens: tokenCount(rawUsage.reasoning_tokens ?? rawUsage.reasoningTokens),
  };

  const costUsd =
    typeof record.total_cost_usd === "number"
      ? record.total_cost_usd
      : typeof record.costUSD === "number"
        ? record.costUSD
        : typeof providerData?.costUSD === "number"
          ? providerData.costUSD
          : undefined;
  const reportedCostUsd = costUsd !== undefined && Number.isFinite(costUsd) ? costUsd : null;

  if (totalTokens(totals) === 0 && reportedCostUsd === null) return [];

  const model =
    asString(record.model) ??
    asString(providerData?.model) ??
    asString(message?.model) ??
    "unknown";
  const sessionId = asString(record.sessionId) ?? asString(record.session_id) ?? "";
  const messageId =
    asString(message?.id) ?? asString(record.id) ?? asString(record.uuid) ?? undefined;

  return [
    {
      provider: "workbuddy",
      timestampMs,
      model,
      sessionId,
      totals,
      reportedCostUsd,
      speed: "standard",
      dedupeKey: messageId ? JSON.stringify(["workbuddy", messageId, timestampMs, model]) : null,
    },
  ];
}

export const workBuddyUsageFormat: TranscriptUsageFormat<void> = {
  selectFields: {
    type: true,
    id: true,
    uuid: true,
    sessionId: true,
    session_id: true,
    timestamp: true,
    model: true,
    total_cost_usd: true,
    costUSD: true,
    usage: true,
    providerData: { model: true, costUSD: true, usage: true },
    message: { id: true, role: true, model: true, usage: true },
  },
  usageMarkers: ['"usage"'],
  parseLine: (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    return parseWorkBuddyRecord(parsed);
  },
  parseProjected: parseWorkBuddyRecord,
};

export const workBuddyUsageReader: ProviderUsageReader<WorkBuddySettings, FileSystem.FileSystem> = {
  kind: "transcripts",
  provider: "workbuddy",
  format: workBuddyUsageFormat,
  directories: Effect.fn("workBuddyUsageReader.directories")(function* ({ config, environment }) {
    const configDir = yield* resolveWorkBuddyHomeDir(config?.homePath, environment);
    return [{ dir: NodePath.resolve(configDir, "projects") }];
  }),
};
