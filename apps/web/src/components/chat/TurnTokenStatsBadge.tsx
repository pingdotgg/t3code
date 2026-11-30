import { createContext } from "react";
import { ClockIcon, GaugeIcon, InfoIcon } from "lucide-react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  compactDuration,
  compactTokens,
  formatTurnTokenStats,
  hasNoTurnUsage,
  type TurnTokenSegmentTone,
  type TurnTokenStats,
  turnTokenSegments,
  turnTokenTotal,
} from "../../lib/turnTokenStats";

// oxlint-disable t3code/no-untranslated-copy -- technical metric labels, not localized UI copy
/** Provided by ChatView; keyed by OrchestrationV2ProviderTurn.id. */
export const TurnTokenStatsByIdContext = createContext<ReadonlyMap<string, TurnTokenStats>>(
  new Map<string, TurnTokenStats>(),
);

const TONE_CLASS: Record<TurnTokenSegmentTone, string> = {
  cached: "bg-muted-foreground/30",
  cacheWrite: "bg-muted-foreground/20",
  input: "bg-primary/45",
  reasoning: "bg-warning/80",
  output: "bg-primary",
  subagent: "bg-foreground/40",
};

/** The per-turn footer shown at the end of an assistant response. */
export function TurnTokenStatsBadge({ stats }: { readonly stats: TurnTokenStats }) {
  if (hasNoTurnUsage(stats)) return null;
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
      <span>{compactTokens(stats.outputTokens)} out</span>
    </SharedTooltipTrigger>
  );
}

function TurnTokenStatsTooltip({ stats }: { readonly stats: TurnTokenStats }) {
  const segments = turnTokenSegments(stats);
  const total = turnTokenTotal(stats);
  return (
    <div className="flex w-80 flex-col gap-2.5 p-1 font-sans text-xs">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-medium text-foreground">Turn usage</span>
        <span className="rounded-full bg-foreground/10 px-1.5 py-0.5 text-2xs text-muted-foreground">
          {stats.usageStatus}
        </span>
      </div>

      <div className="flex items-baseline gap-1.5">
        <span className="font-mono text-xl font-semibold tabular-nums text-foreground">
          {compactTokens(total)}
        </span>
        <span className="text-2xs text-muted-foreground">tokens this turn</span>
      </div>

      {total > 0 ? (
        <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted-foreground/15">
          {segments.map((segment) => (
            <div
              key={segment.label}
              className={TONE_CLASS[segment.tone]}
              style={{ flex: segment.value, minWidth: "2px" }}
            />
          ))}
        </div>
      ) : null}

      {segments.length > 0 ? (
        <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
          {segments.map((segment) => (
            <div key={segment.label} className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <span className={`size-1.5 shrink-0 rounded-full ${TONE_CLASS[segment.tone]}`} />
                <span className="truncate">{segment.label}</span>
              </span>
              <span className="font-mono text-2xs tabular-nums text-foreground">
                {segment.value.toLocaleString("en-US")}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-md border border-border/60 px-2 py-1.5">
          <div className="mb-0.5 flex items-center gap-1 text-2xs text-muted-foreground">
            <ClockIcon className="size-3" />
            <span>Duration</span>
          </div>
          <div className="font-mono text-xs tabular-nums text-foreground">
            {compactDuration(stats.durationMs)}
          </div>
        </div>
        <div className="rounded-md border border-border/60 px-2 py-1.5">
          <div className="mb-0.5 flex items-center gap-1 text-2xs text-muted-foreground">
            <GaugeIcon className="size-3" />
            <span>Throughput</span>
          </div>
          <div className="font-mono text-xs tabular-nums text-foreground">
            {stats.tps === null ? "-" : `${stats.tps.toFixed(1)} tok/s`}
          </div>
        </div>
      </div>

      {stats.model ? (
        <div className="flex items-center justify-between gap-3 text-2xs text-muted-foreground">
          <span>Model</span>
          <span className="truncate font-mono text-foreground">{stats.model}</span>
        </div>
      ) : null}

      <div className="flex items-start gap-1.5 border-t border-border/60 pt-2 text-2xs leading-relaxed text-muted-foreground">
        <InfoIcon className="mt-0.5 size-3 shrink-0" />
        <span>
          Output tokens / wall time. Includes tool runs, approval waits and network latency, so it
          reads below the model's raw decode speed.
        </span>
      </div>
    </div>
  );
}
// oxlint-enable t3code/no-untranslated-copy
