import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface LatestContextUsage {
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
  readonly autoCompactThreshold: number | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly promptCacheExpiresAt: string | null;
  readonly promptCacheTtlMs: number | null;
}

/**
 * Resolves the latest context usage across providers that report per-turn `tokenUsage`
 * (Claude, Codex) and ACP providers that report session snapshots on `providerThread.contextUsage`
 * plus per-turn `turnTokenUsage` (Antigravity).
 */
export function latestContextUsage(
  providerThread: OrchestrationV2ProviderThread | undefined,
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
): LatestContextUsage {
  const threadTurns =
    providerThread === undefined
      ? []
      : providerTurns.filter((turn) => turn.providerThreadId === providerThread.id);
  const latestTokenUsage = threadTurns
    .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  const latestTurnUsage = threadTurns
    .filter(
      (turn) =>
        turn.turnTokenUsage !== undefined && turn.turnTokenUsage.usageStatus !== "unavailable",
    )
    .toSorted((left, right) => {
      const rightAt = right.completedAt ?? right.startedAt;
      const leftAt = left.completedAt ?? left.startedAt;
      return (
        (rightAt === null ? 0 : DateTime.toEpochMillis(rightAt)) -
        (leftAt === null ? 0 : DateTime.toEpochMillis(leftAt))
      );
    })[0]?.turnTokenUsage;

  const usedTokens =
    latestTokenUsage?.usedTokens ?? providerThread?.contextUsage?.usedTokens ?? null;
  const maxTokens = latestTokenUsage?.maxTokens ?? providerThread?.contextUsage?.maxTokens ?? null;
  const autoCompactThreshold =
    latestTokenUsage?.autoCompactThreshold ??
    providerThread?.contextUsage?.autoCompactThreshold ??
    null;
  const inputTokens =
    latestTokenUsage?.inputTokens ??
    latestTurnUsage?.inputTokens ??
    providerThread?.contextUsage?.inputTokens ??
    null;
  const cachedInputTokens =
    latestTokenUsage?.cachedInputTokens ??
    latestTurnUsage?.cachedInputTokens ??
    providerThread?.contextUsage?.cachedInputTokens ??
    null;

  return {
    usedTokens:
      usedTokens !== null && Number.isFinite(usedTokens)
        ? Math.max(0, Math.round(usedTokens))
        : null,
    maxTokens:
      maxTokens !== null && Number.isFinite(maxTokens) && maxTokens > 0
        ? Math.round(maxTokens)
        : null,
    autoCompactThreshold:
      autoCompactThreshold !== null &&
      Number.isFinite(autoCompactThreshold) &&
      autoCompactThreshold > 0
        ? Math.round(autoCompactThreshold)
        : null,
    inputTokens:
      inputTokens !== null && Number.isFinite(inputTokens)
        ? Math.max(0, Math.round(inputTokens))
        : null,
    cachedInputTokens:
      cachedInputTokens !== null && Number.isFinite(cachedInputTokens)
        ? Math.max(0, Math.round(cachedInputTokens))
        : null,
    promptCacheExpiresAt: latestTokenUsage?.promptCacheExpiresAt ?? null,
    promptCacheTtlMs:
      latestTokenUsage?.promptCacheTtlMs !== undefined &&
      Number.isFinite(latestTokenUsage.promptCacheTtlMs)
        ? Math.max(0, Math.round(latestTokenUsage.promptCacheTtlMs))
        : null,
  };
}
