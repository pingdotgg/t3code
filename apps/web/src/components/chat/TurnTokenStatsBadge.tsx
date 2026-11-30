import { createContext } from "react";

import { type TurnTokenStats, formatTurnTokenStats } from "../../lib/turnTokenStats";

/**
 * Provided by ChatView and keyed by `OrchestrationV2ProviderTurn.id`.
 * Each timeline turn item carries `providerTurnId`, so assistant rows can look
 * up exactly their own token report.
 */
export const TurnTokenStatsByIdContext = createContext<ReadonlyMap<string, TurnTokenStats>>(
  new Map<string, TurnTokenStats>(),
);

/** The per-turn footer shown at the end of an assistant response. */
export function TurnTokenStatsBadge({ stats }: { readonly stats: TurnTokenStats }) {
  const label = formatTurnTokenStats(stats);
  return (
    <span
      data-testid="turn-token-stats"
      data-usage-status={stats.usageStatus}
      className="rounded-md border border-border/60 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground tabular-nums"
      title={stats.model ? `${label} · ${stats.model}` : label}
    >
      {label}
    </span>
  );
}
