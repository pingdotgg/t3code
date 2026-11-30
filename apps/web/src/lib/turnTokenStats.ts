import type { Utc } from "effect/DateTime";
import type { OrchestrationV2ProviderTurn, TurnTokenUsage } from "@t3tools/contracts";

/**
 * Per-turn token accounting for the chat timeline footer. Derives input/output/
 * cached/reasoning tokens and output tokens per second from the server's
 * `OrchestrationV2ProviderTurn.turnTokenUsage` and turn timestamps.
 */

export interface TurnTokenStats {
  readonly providerTurnId: string;
  readonly usageStatus: "complete" | "partial" | "unavailable";
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly otherInputTokens: number | null;
  readonly otherOutputTokens: number | null;
  readonly hasSubagents: boolean;
  readonly model: string | null;
  readonly durationMs: number | null;
  /** Output tokens per wall-clock second. Null when either input is missing. */
  readonly tps: number | null;
}

function finiteNonNegative(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * `Schema.DateTimeUtc` decodes to `DateTime.Utc` in the client projection;
 * the wire format (and unit-test fixtures) uses ISO strings. Accept both.
 */
type WireOrDecodedTime = Utc | string | null;

type TurnForStats = Pick<OrchestrationV2ProviderTurn, "id" | "turnTokenUsage" | "model"> & {
  readonly startedAt: WireOrDecodedTime;
  readonly completedAt: WireOrDecodedTime;
};

function epochMillis(value: WireOrDecodedTime): number {
  if (value === null) return Number.NaN;
  if (typeof value === "string") return Date.parse(value);
  return value.epochMilliseconds;
}

export function computeTurnTokenStats(turn: TurnForStats): TurnTokenStats | null {
  const usage: TurnTokenUsage | undefined = turn.turnTokenUsage;
  // No report at all: never render a misleading row of zeroes.
  if (usage === undefined) return null;

  const startedAt = epochMillis(turn.startedAt);
  const completedAt = epochMillis(turn.completedAt);
  const durationMs =
    Number.isFinite(startedAt) && Number.isFinite(completedAt) && completedAt > startedAt
      ? completedAt - startedAt
      : null;

  const outputTokens = finiteNonNegative(usage.outputTokens);
  // durationMs covers the whole turn (including tool waits), so this is an
  // effective rate. Guard against division by zero / non-finite values.
  const tps =
    durationMs !== null && outputTokens !== null && durationMs > 0
      ? outputTokens / (durationMs / 1000)
      : null;

  return {
    providerTurnId: String(turn.id),
    usageStatus: usage.usageStatus,
    inputTokens: finiteNonNegative(usage.inputTokens),
    outputTokens,
    cachedInputTokens: finiteNonNegative(usage.cachedInputTokens),
    cacheCreationTokens: finiteNonNegative(usage.cacheCreationTokens),
    reasoningTokens: finiteNonNegative(usage.reasoningTokens),
    otherInputTokens: finiteNonNegative(usage.otherUsage?.inputTokens),
    otherOutputTokens: finiteNonNegative(usage.otherUsage?.outputTokens),
    hasSubagents: usage.hasSubagents,
    model: turn.model ?? null,
    durationMs,
    tps,
  };
}

/** Keyed by provider turn id, matching `OrchestrationV2TurnItem.providerTurnId`. */
export function buildTurnTokenStatsById(
  turns: ReadonlyArray<TurnForStats>,
): ReadonlyMap<string, TurnTokenStats> {
  const result = new Map<string, TurnTokenStats>();
  for (const turn of turns) {
    const stats = computeTurnTokenStats(turn);
    if (stats !== null) result.set(String(turn.id), stats);
  }
  return result;
}

const group = (value: number | null): string =>
  value === null ? "?" : value.toLocaleString("en-US");

/** Compact, locale-independent technical label (no translation keys needed). */
export function formatTurnTokenStats(stats: TurnTokenStats): string {
  if (stats.usageStatus === "unavailable") return "usage unavailable";
  const parts: string[] = [];
  if (stats.inputTokens !== null) parts.push(`${group(stats.inputTokens)} in`);
  if (stats.outputTokens !== null) parts.push(`${group(stats.outputTokens)} out`);
  if (stats.cachedInputTokens) parts.push(`${group(stats.cachedInputTokens)} cached`);
  if (stats.cacheCreationTokens) parts.push(`${group(stats.cacheCreationTokens)} cache-write`);
  if (stats.reasoningTokens) parts.push(`${group(stats.reasoningTokens)} reasoning`);
  if (stats.otherInputTokens || stats.otherOutputTokens) {
    parts.push(`sub ${group(stats.otherInputTokens)}/${group(stats.otherOutputTokens)}`);
  }
  if (stats.tps !== null) parts.push(`${stats.tps.toFixed(1)} tok/s`);
  if (stats.durationMs !== null) parts.push(`${(stats.durationMs / 1000).toFixed(1)}s`);
  parts.push(stats.usageStatus);
  return parts.join(" · ");
}
