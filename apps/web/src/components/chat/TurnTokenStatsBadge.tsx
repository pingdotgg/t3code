import { createContext } from "react";
import { msg, useGT, useMessages } from "gt-react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  compactTokens,
  hasNoTurnUsage,
  type TurnTokenSegmentTone,
  type TurnTokenStats,
  turnTokenSegments,
  turnTokenTotal,
} from "../../lib/turnTokenStats";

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

const SEGMENT_LABELS: Record<TurnTokenSegmentTone, string> = {
  cached: msg("Cached"),
  cacheWrite: msg("Cache write"),
  input: msg("Input", { $context: "token usage segment label" }),
  reasoning: msg("Reasoning"),
  output: msg("Output"),
  subagent: msg("Subagents"),
};

const STATUS_LABELS = {
  complete: msg("Complete"),
  partial: msg("Partial"),
  unavailable: msg("Unavailable"),
} as const;

/** The per-turn footer shown at the end of an assistant response. */
export function TurnTokenStatsBadge({ stats }: { readonly stats: TurnTokenStats }) {
  const gt = useGT();
  if (hasNoTurnUsage(stats)) return null;
  return (
    <SharedTooltipTrigger
      render={
        <span
          data-testid="turn-token-stats"
          data-usage-status={stats.usageStatus}
          aria-label={gt("{count} output tokens", { count: compactTokens(stats.outputTokens) })}
          className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground outline-none hover:bg-foreground/5 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={<TurnTokenStatsTooltip stats={stats} />}
      side="top"
      className="max-w-none"
    >
      {stats.usageStatus === "partial" ? (
        <span
          className="size-1 shrink-0 rounded-full bg-warning"
          aria-label={gt("Partial usage report")}
        />
      ) : null}
      <span>{gt("{count} out", { count: compactTokens(stats.outputTokens) })}</span>
    </SharedTooltipTrigger>
  );
}

/** Inline width: the popup caps its viewport and sets wrap-anywhere by default. */
function TurnTokenStatsTooltip({ stats }: { readonly stats: TurnTokenStats }) {
  const gt = useGT();
  const m = useMessages();
  const segments = turnTokenSegments(stats);
  const total = turnTokenTotal(stats);
  return (
    <div
      style={{ width: 320, maxWidth: "100%" }}
      className="flex flex-col gap-2.5 p-1 font-sans text-xs"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="shrink-0 text-xs font-medium text-foreground">{gt("Turn usage")}</span>
        <span className="shrink-0 rounded-full bg-foreground/10 px-1.5 py-0.5 text-2xs text-muted-foreground">
          {m(STATUS_LABELS[stats.usageStatus])}
        </span>
      </div>

      <div className="flex items-baseline gap-1.5">
        <span className="shrink-0 font-mono text-xl font-semibold tabular-nums text-foreground">
          {compactTokens(total)}
        </span>
        <span className="whitespace-nowrap text-2xs text-muted-foreground">
          {gt("tokens this turn")}
        </span>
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
        <div className="grid grid-cols-2 gap-2">
          {segments.map((segment) => (
            <div
              key={segment.label}
              className="min-w-0 rounded-md bg-muted-foreground/10 px-2 py-1.5"
            >
              <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
                <span className={`size-1.5 shrink-0 rounded-full ${TONE_CLASS[segment.tone]}`} />
                <span className="truncate">{m(SEGMENT_LABELS[segment.tone])}</span>
              </div>
              <div className="mt-0.5 whitespace-nowrap font-mono text-xs tabular-nums text-foreground">
                {segment.value.toLocaleString("en-US")}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {stats.model ? (
        <div className="flex min-w-0 items-center justify-between gap-3 text-2xs text-muted-foreground">
          <span className="shrink-0">{gt("Model")}</span>
          <span className="min-w-0 truncate font-mono text-foreground">{stats.model}</span>
        </div>
      ) : null}
    </div>
  );
}
