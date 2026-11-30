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
  value === null ? "-" : value.toLocaleString("en-US");

/** Abbreviated count for the inline badge: 12466599 -> "12.5M". */
export function compactTokens(value: number | null): string {
  if (value === null) return "-";
  if (value < 1000) return String(Math.round(value));
  if (value < 999_500) {
    const k = value / 1000;
    return `${k < 100 ? k.toFixed(1).replace(/\.0$/, "") : Math.round(k)}k`;
  }
  const m = value / 1_000_000;
  return `${m < 100 ? m.toFixed(1).replace(/\.0$/, "") : Math.round(m)}M`;
}

/** Human-readable turn duration: 678500 -> "11m 19s". */
export function compactDuration(durationMs: number | null): string {
  if (durationMs === null) return "-";
  const seconds = durationMs / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** Inline badge text: only the three numbers worth glancing at. */
export function formatTurnTokenStats(stats: TurnTokenStats): string {
  if (stats.usageStatus === "unavailable" || stats.outputTokens === null) return "no usage";
  const parts = [`${compactTokens(stats.outputTokens)} out`];
  if (stats.tps !== null) parts.push(`${stats.tps.toFixed(1)} tok/s`);
  if (stats.durationMs !== null) parts.push(compactDuration(stats.durationMs));
  return parts.join(" · ");
}

export interface TurnTokenStatRow {
  readonly label: string;
  readonly value: string;
}

// oxlint-disable t3code/no-untranslated-copy -- technical metric labels, not localized UI copy
/** Full-precision breakdown for the hover tooltip. */
export function turnTokenStatsRows(stats: TurnTokenStats): readonly TurnTokenStatRow[] {
  const rows: TurnTokenStatRow[] = [];
  const push = (label: string, value: number | null, skipZero = false) => {
    if (value !== null && !(skipZero && value === 0)) {
      rows.push({ label, value: group(value) });
    }
  };
  push("Input", stats.inputTokens);
  push("Output", stats.outputTokens);
  push("Cached input", stats.cachedInputTokens, true);
  push("Cache write", stats.cacheCreationTokens, true);
  push("Reasoning", stats.reasoningTokens, true);
  if (stats.otherInputTokens || stats.otherOutputTokens) {
    rows.push({
      label: "Subagents",
      value: `${group(stats.otherInputTokens)} / ${group(stats.otherOutputTokens)}`,
    });
  }
  if (stats.durationMs !== null) {
    rows.push({ label: "Duration", value: compactDuration(stats.durationMs) });
  }
  if (stats.tps !== null) {
    rows.push({ label: "Throughput", value: `${stats.tps.toFixed(1)} tok/s` });
  }
  if (stats.model) rows.push({ label: "Model", value: stats.model });
  rows.push({ label: "Report", value: stats.usageStatus });
  return rows;
}
// oxlint-enable t3code/no-untranslated-copy
