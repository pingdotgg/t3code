import type {
  OrchestrationV2ProviderTurn,
  TurnTokenUsage,
} from "@t3tools/contracts";

/**
 * Per-turn token accounting for the chat timeline footer.
 *
 * The server already persists `turnTokenUsage` (input/output/cached/reasoning
 * tokens) plus `startedAt` / `completedAt` on every `OrchestrationV2ProviderTurn`.
 * The stock UI only surfaces a session-wide "Context: N tokens used". This module
 * derives a per-turn summary, including output tokens per second, so each
 * assistant response can show what that turn cost.
 *
 * Runtime-dependency free (type-only imports), so it can be unit tested directly.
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

export function computeTurnTokenStats(
  turn: Pick<
    OrchestrationV2ProviderTurn,
    "id" | "startedAt" | "completedAt" | "turnTokenUsage" | "model"
  >,
): TurnTokenStats | null {
  const usage: TurnTokenUsage | undefined = turn.turnTokenUsage;
  // No report at all: never render a misleading row of zeroes.
  if (usage === undefined) return null;

  const startedAt = Date.parse(turn.startedAt ?? "");
  const completedAt = Date.parse(turn.completedAt ?? "");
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
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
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
