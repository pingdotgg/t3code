import {
  formatCompactDuration,
  formatCompactGap,
  type ThreadTraceSummary,
} from "@t3tools/client-runtime/state/thread-trace";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { part, plural, T, useGT, Var } from "gt-react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

function sharePercent(partMs: number, totalMs: number): number {
  if (totalMs <= 0 || partMs <= 0) return 0;
  return Math.round((partMs / totalMs) * 100);
}

export function TraceHeaderTiles({ summary }: { readonly summary: ThreadTraceSummary }) {
  const gt = useGT();
  const { timeBreakdown, counts, tokens, allAgentCount, activeAgentCount, failedAgentCount } =
    summary;
  const totalWall = timeBreakdown.activeWallMs;

  const segments = [
    {
      key: "model",
      label: gt({ context: "trace wall-time bucket" })`Model`,
      ms: timeBreakdown.modelMs,
      pct: sharePercent(timeBreakdown.modelMs, totalWall),
      barClass: "bg-info/85",
      dotClass: "bg-info",
    },
    {
      key: "tools",
      label: gt({ context: "trace wall-time bucket" })`Tools`,
      ms: timeBreakdown.toolsMs,
      pct: sharePercent(timeBreakdown.toolsMs, totalWall),
      barClass: "bg-success/85",
      dotClass: "bg-success",
    },
    {
      key: "delegated",
      label: gt({ context: "trace wall-time bucket" })`Delegated`,
      ms: timeBreakdown.delegatedMs,
      pct: sharePercent(timeBreakdown.delegatedMs, totalWall),
      barClass: "bg-trace-mcp/85",
      dotClass: "bg-trace-mcp",
    },
    {
      key: "waiting",
      label: gt({ context: "trace wall-time bucket" })`Waiting`,
      ms: timeBreakdown.waitingMs,
      pct: sharePercent(timeBreakdown.waitingMs, totalWall),
      barClass: "bg-warning/85",
      dotClass: "bg-warning",
    },
  ] as const;

  const visibleSegments = segments.filter((segment) => segment.ms > 0);
  const contextPercent =
    tokens.peakContextTokens !== null &&
    tokens.maxContextTokens !== null &&
    tokens.maxContextTokens > 0
      ? Math.min(100, Math.round((tokens.peakContextTokens / tokens.maxContextTokens) * 100))
      : null;

  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-border/60 px-3 py-2.5">
      {/* Wall-time breakdown bar */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="font-semibold text-foreground tabular-nums">
              {formatCompactDuration(totalWall)}
            </span>
            <span className="text-2xs text-muted-foreground">
              <T>active wall time</T>
            </span>
            {timeBreakdown.idleGapMs > 0 ? (
              <span className="truncate text-3xs text-muted-foreground/80 tabular-nums">
                <T>
                  +<Var>{formatCompactGap(timeBreakdown.idleGapMs)}</Var> idle
                </T>
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {timeBreakdown.parallelismRatio >= 1.2 ? (
              <SharedTooltipTrigger
                render={
                  <span className="rounded-sm bg-trace-mcp/12 px-1.5 py-0.5 font-mono text-3xs font-medium text-trace-mcp-foreground tabular-nums">
                    {timeBreakdown.parallelismRatio.toFixed(1)}×
                  </span>
                }
                label={gt`Effective parallelism across root and subagents (${{ work: formatCompactDuration(timeBreakdown.activeWallMs + timeBreakdown.subagentWorkMs) }} total agent work)`}
              />
            ) : null}
            <span
              className={cn(
                "inline-flex items-center gap-1 text-3xs font-medium",
                summary.isActive ? "text-info" : "text-muted-foreground",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "size-1.5 rounded-full",
                  summary.isActive ? "bg-info" : "bg-muted-foreground/40",
                )}
              />
              {summary.isActive ? <T>Live</T> : <T>Settled</T>}
            </span>
          </div>
        </div>

        <div
          aria-label={gt`Wall time breakdown`}
          className="flex h-2 w-full overflow-hidden rounded-full bg-muted/80"
          role="img"
        >
          {totalWall > 0 && visibleSegments.length > 0 ? (
            visibleSegments.map((segment, index) => (
              <SharedTooltipTrigger
                key={segment.key}
                render={
                  <span
                    className={cn(
                      "h-full",
                      segment.barClass,
                      index > 0 && "border-l border-background/80",
                    )}
                    style={{
                      width: `${Math.max(1.5, (segment.ms / totalWall) * 100)}%`,
                    }}
                  />
                }
                label={gt`${{ label: segment.label }}: ${{ duration: formatCompactDuration(segment.ms) }} (${{ pct: segment.pct }}%)`}
              />
            ))
          ) : (
            <span className="h-full w-full bg-muted-foreground/15" />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-3xs text-muted-foreground tabular-nums">
          {segments.map((segment) => (
            <span
              key={segment.key}
              className={cn("inline-flex items-center gap-1", segment.ms === 0 && "opacity-45")}
            >
              <span
                aria-hidden
                className={cn("size-1.5 shrink-0 rounded-full", segment.dotClass)}
              />
              <span>{segment.label}</span>
              <span className="font-medium text-foreground/90">
                {formatCompactDuration(segment.ms)}
              </span>
              {totalWall > 0 && segment.ms > 0 ? (
                <span className="text-muted-foreground/75">{segment.pct}%</span>
              ) : null}
            </span>
          ))}
        </div>
      </div>

      {/* Compact metric tiles */}
      <div className="grid grid-cols-2 gap-1.5 @[380px]:grid-cols-4">
        <div className="flex flex-col rounded-md border border-border/60 bg-muted/25 px-2 py-1.5">
          <span className="text-3xs text-muted-foreground">
            <T>Tool calls</T>
          </span>
          <span className="text-sm font-semibold text-foreground tabular-nums">
            {counts.totalTools}
          </span>
          <span className="truncate text-3xs text-muted-foreground tabular-nums">
            {gt`${{ reads: counts.reads }}R · ${{ edits: counts.edits }}E · ${{ commands: counts.commands }}C · ${{ searches: counts.searches }}S`}
          </span>
        </div>

        <div className="flex flex-col rounded-md border border-border/60 bg-muted/25 px-2 py-1.5">
          <span className="text-3xs text-muted-foreground">
            <T>Agents</T>
          </span>
          <span className="text-sm font-semibold text-foreground tabular-nums">
            {allAgentCount}
          </span>
          <span className="truncate text-3xs text-muted-foreground tabular-nums">
            {activeAgentCount > 0
              ? gt`${plural({ count: activeAgentCount }, { one: part`${{ count: activeAgentCount }} active`, other: part`${{ count: activeAgentCount }} active` })}`
              : failedAgentCount > 0
                ? gt`${plural({ count: failedAgentCount }, { one: part`${{ count: failedAgentCount }} failed`, other: part`${{ count: failedAgentCount }} failed` })}`
                : counts.subagents > 0
                  ? gt`${plural({ count: counts.subagents }, { one: part`${{ count: counts.subagents }} subagent`, other: part`${{ count: counts.subagents }} subagents` })}`
                  : gt`Main only`}
          </span>
        </div>

        <div className="flex flex-col rounded-md border border-border/60 bg-muted/25 px-2 py-1.5">
          <span className="text-3xs text-muted-foreground">
            <T>Tokens</T>
          </span>
          <span className="text-sm font-semibold text-foreground tabular-nums">
            {tokens.totalTokens > 0 ? formatTokens(tokens.totalTokens) : "0"}
          </span>
          <span className="truncate text-3xs text-muted-foreground tabular-nums">
            {tokens.inputTokens > 0 || tokens.outputTokens > 0
              ? gt`${{ input: formatTokens(tokens.inputTokens) }} in · ${{ output: formatTokens(tokens.outputTokens) }} out`
              : contextPercent !== null
                ? gt`${{ pct: contextPercent }}% context`
                : gt`Not reported`}
          </span>
        </div>

        <div className="flex flex-col rounded-md border border-border/60 bg-muted/25 px-2 py-1.5">
          <span className="text-3xs text-muted-foreground">
            <T>Failures</T>
          </span>
          <span
            className={cn(
              "text-sm font-semibold tabular-nums",
              counts.failures > 0 ? "text-destructive" : "text-foreground",
            )}
          >
            {counts.failures}
          </span>
          <span className="truncate text-3xs text-muted-foreground tabular-nums">
            {counts.searchNoMatches > 0
              ? gt`${plural({ count: counts.searchNoMatches }, { one: part`${{ count: counts.searchNoMatches }} no-match`, other: part`${{ count: counts.searchNoMatches }} no-matches` })}`
              : counts.compactions > 0
                ? gt`${plural({ count: counts.compactions }, { one: part`${{ count: counts.compactions }} compaction`, other: part`${{ count: counts.compactions }} compactions` })}`
                : counts.skills > 0
                  ? gt`${plural({ count: counts.skills }, { one: part`${{ count: counts.skills }} skill`, other: part`${{ count: counts.skills }} skills` })}`
                  : gt`Clean run`}
          </span>
        </div>
      </div>
    </div>
  );
}
