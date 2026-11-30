import { createContext } from "react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  compactDuration,
  compactTokens,
  type TurnTokenStats,
  formatTurnTokenStats,
  turnTokenStatsRows,
} from "../../lib/turnTokenStats";

// oxlint-disable t3code/no-untranslated-copy -- technical metric labels, not localized UI copy
/** Provided by ChatView; keyed by OrchestrationV2ProviderTurn.id. */
export const TurnTokenStatsByIdContext = createContext<ReadonlyMap<string, TurnTokenStats>>(
  new Map<string, TurnTokenStats>(),
);

// oxlint-disable t3code/no-untranslated-copy -- compact technical labels, not localized UI copy
/** The per-turn footer shown at the end of an assistant response. */
export function TurnTokenStatsBadge({ stats }: { readonly stats: TurnTokenStats }) {
  const unavailable = stats.usageStatus === "unavailable" || stats.outputTokens === null;
  return (
    <SharedTooltipTrigger
      render={
        <span
          data-testid="turn-token-stats"
          data-usage-status={stats.usageStatus}
          aria-label={formatTurnTokenStats(stats)}
          className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground outline-none hover:bg-foreground/5 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={<TurnTokenStatsTooltip stats={stats} />}
      side="top"
    >
      {stats.usageStatus === "partial" ? (
        <span className="size-1 shrink-0 rounded-full bg-warning" aria-label="partial usage" />
      ) : null}
      {unavailable ? (
        <span className="opacity-70">no usage</span>
      ) : (
        <TurnTokenStatsMain stats={stats} />
      )}
    </SharedTooltipTrigger>
  );
}

function TurnTokenStatsMain({ stats }: { readonly stats: TurnTokenStats }) {
  const separator = <span className="text-muted-foreground/40">·</span>;
  return (
    <>
      <span>{compactTokens(stats.outputTokens)} out</span>
      {stats.tps !== null ? (
        <>
          {separator}
          <span className="font-medium text-foreground/80">{stats.tps.toFixed(1)} tok/s</span>
        </>
      ) : null}
      {stats.durationMs !== null ? (
        <>
          {separator}
          <span>{compactDuration(stats.durationMs)}</span>
        </>
      ) : null}
    </>
  );
}

function TurnTokenStatsTooltip({ stats }: { readonly stats: TurnTokenStats }) {
  return (
    <div className="flex min-w-52 flex-col gap-0.5 font-mono text-2xs">
      <div className="mb-1 font-sans text-xs font-medium text-foreground">Turn usage</div>
      {turnTokenStatsRows(stats).map((row) => (
        <div key={row.label} className="flex items-baseline justify-between gap-6">
          <span className="text-muted-foreground">{row.label}</span>
          <span className="tabular-nums text-foreground">{row.value}</span>
        </div>
      ))}
      <div className="mt-1 border-t border-border/60 pt-1 text-muted-foreground">
        Effective rate counts tool waits.
      </div>
    </div>
  );
}
// oxlint-enable t3code/no-untranslated-copy
