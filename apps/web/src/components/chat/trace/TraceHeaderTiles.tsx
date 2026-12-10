import {
  formatCompactDuration,
  formatCompactGap,
  type ThreadTraceSummary,
} from "@t3tools/client-runtime/state/thread-trace";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { part, plural, T, useGT } from "gt-react";
import { AlertCircleIcon } from "lucide-react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

export type TraceTelemetryTarget = "timeline" | "dag" | "files" | "tools";

function sharePercent(partMs: number, totalMs: number): number {
  if (totalMs <= 0 || partMs <= 0) return 0;
  return Math.round((partMs / totalMs) * 100);
}

export function TraceHeaderTiles(props: {
  readonly summary: ThreadTraceSummary;
  readonly activeTab?: TraceTelemetryTarget;
  readonly onNavigateTab?: (tab: TraceTelemetryTarget) => void;
  readonly onInspectFailures?: () => void;
}) {
  const { summary, activeTab, onNavigateTab, onInspectFailures } = props;
  const gt = useGT();
  const {
    timeBreakdown,
    counts,
    tokens,
    allAgentCount,
    activeAgentCount,
    failedAgentCount,
    files,
  } = summary;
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
      barClass: "bg-trace-subagent/85",
      dotClass: "bg-trace-subagent",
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

  const totalAdditions = files.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const editedFilesCount = files.filter((file) => file.writes > 0).length;

  return (
    <div className="flex shrink-0 flex-col border-b border-border/60 bg-background">
      {/* Primary wall-time rail */}
      <div className="flex flex-col gap-1.5 px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="text-sm font-semibold tracking-tight text-foreground tabular-nums">
              {formatCompactDuration(totalWall)}
            </span>
            <span className="text-2xs text-muted-foreground">
              <T>active wall</T>
            </span>
            {timeBreakdown.idleGapMs > 0 ? (
              <span className="truncate rounded-sm bg-muted px-1 py-px font-mono text-3xs text-muted-foreground tabular-nums">
                +{formatCompactGap(timeBreakdown.idleGapMs)} <T>idle</T>
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {counts.failures > 0 ? (
              <button
                type="button"
                onClick={onInspectFailures}
                className="inline-flex cursor-pointer items-center gap-1 rounded-sm bg-destructive/12 px-1.5 py-0.5 text-3xs font-medium text-destructive tabular-nums transition-colors hover:bg-destructive/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              >
                <AlertCircleIcon aria-hidden className="size-3 shrink-0" />
                <span>
                  {gt`${plural({ count: counts.failures }, { one: part`${{ count: counts.failures }} failure`, other: part`${{ count: counts.failures }} failures` })}`}
                </span>
              </button>
            ) : null}
            {timeBreakdown.parallelismRatio >= 1.2 ? (
              <SharedTooltipTrigger
                render={
                  <span className="rounded-sm bg-trace-subagent/12 px-1.5 py-0.5 font-mono text-3xs font-medium text-trace-subagent-foreground tabular-nums">
                    {timeBreakdown.parallelismRatio.toFixed(1)}×
                  </span>
                }
                label={gt`Effective parallelism across root and subagents (${{ work: formatCompactDuration(timeBreakdown.activeWallMs + timeBreakdown.subagentWorkMs) }} total agent work)`}
              />
            ) : null}
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-1.5 py-0.5 text-3xs font-medium",
                summary.isActive ? "bg-info/12 text-info-foreground" : "text-muted-foreground",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "size-1.5 rounded-full",
                  summary.isActive ? "bg-info motion-safe:animate-pulse" : "bg-muted-foreground/45",
                )}
              />
              {summary.isActive ? <T>Live</T> : <T>Settled</T>}
            </span>
          </div>
        </div>

        {/* Segmented proportion track */}
        <div
          aria-label={gt`Wall time breakdown`}
          className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted/80"
          role="img"
        >
          {totalWall > 0 && visibleSegments.length > 0 ? (
            visibleSegments.map((segment, index) => (
              <SharedTooltipTrigger
                key={segment.key}
                render={
                  <span
                    className={cn(
                      "h-full transition-[width] duration-200",
                      segment.barClass,
                      index > 0 && "border-l border-background",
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

        {/* Compact inline bucket readout (shows active buckets to stay crisp on one line) */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-3xs text-muted-foreground tabular-nums">
          {(visibleSegments.length > 0 ? visibleSegments : segments).map((segment) => (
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

      {/* Hairline-divided precision telemetry strip (interactive cross-navigation) */}
      <div className="grid grid-cols-2 divide-x divide-y divide-border/50 border-t border-border/50 bg-muted/15 @[460px]:grid-cols-4 @[460px]:divide-y-0">
        <button
          type="button"
          onClick={() => onNavigateTab?.("tools")}
          className={cn(
            "flex cursor-pointer flex-col gap-0.5 px-2.5 py-1.5 text-left transition-colors hover:bg-accent/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            activeTab === "tools" && "bg-accent/35",
          )}
        >
          <span className="text-3xs text-muted-foreground">
            <T>Tool calls</T>
          </span>
          <span className="flex items-baseline gap-1.5">
            <span className="text-xs font-semibold text-foreground tabular-nums">
              {counts.totalTools}
            </span>
            <span className="truncate text-3xs text-muted-foreground tabular-nums">
              {gt`${{ reads: counts.reads }}R · ${{ edits: counts.edits }}E · ${{ commands: counts.commands }}C`}
            </span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => onNavigateTab?.("dag")}
          className={cn(
            "flex cursor-pointer flex-col gap-0.5 px-2.5 py-1.5 text-left transition-colors hover:bg-accent/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            activeTab === "dag" && "bg-accent/35",
          )}
        >
          <span className="text-3xs text-muted-foreground">
            <T>Agents</T>
          </span>
          <span className="flex items-baseline gap-1.5">
            <span className="text-xs font-semibold text-foreground tabular-nums">
              {allAgentCount}
            </span>
            <span
              className={cn(
                "truncate text-3xs tabular-nums",
                activeAgentCount > 0
                  ? "text-info-foreground"
                  : failedAgentCount > 0
                    ? "text-destructive"
                    : "text-muted-foreground",
              )}
            >
              {activeAgentCount > 0
                ? gt`${plural({ count: activeAgentCount }, { one: part`${{ count: activeAgentCount }} active`, other: part`${{ count: activeAgentCount }} active` })}`
                : failedAgentCount > 0
                  ? gt`${plural({ count: failedAgentCount }, { one: part`${{ count: failedAgentCount }} failed`, other: part`${{ count: failedAgentCount }} failed` })}`
                  : counts.subagents > 0
                    ? gt`${plural({ count: counts.subagents }, { one: part`${{ count: counts.subagents }} subagent`, other: part`${{ count: counts.subagents }} subagents` })}`
                    : gt`Main only`}
            </span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => onNavigateTab?.("files")}
          className={cn(
            "flex cursor-pointer flex-col gap-0.5 px-2.5 py-1.5 text-left transition-colors hover:bg-accent/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            activeTab === "files" && "bg-accent/35",
          )}
        >
          <span className="text-3xs text-muted-foreground">
            <T>Files</T>
          </span>
          <span className="flex items-baseline gap-1.5">
            <span className="text-xs font-semibold text-foreground tabular-nums">
              {files.length}
            </span>
            <span className="flex min-w-0 items-center gap-1 truncate font-mono text-3xs text-muted-foreground tabular-nums">
              {totalAdditions > 0 || totalDeletions > 0 ? (
                <>
                  {totalAdditions > 0 ? (
                    <span className="text-diff-addition-foreground">+{totalAdditions}</span>
                  ) : null}
                  {totalDeletions > 0 ? (
                    <span className="text-diff-deletion-foreground">-{totalDeletions}</span>
                  ) : null}
                </>
              ) : editedFilesCount > 0 ? (
                <span className="font-sans">
                  {gt`${plural({ count: editedFilesCount }, { one: part`${{ count: editedFilesCount }} edited`, other: part`${{ count: editedFilesCount }} edited` })}`}
                </span>
              ) : (
                <span className="font-sans">
                  <T>Read only</T>
                </span>
              )}
            </span>
          </span>
        </button>

        <div className="flex flex-col gap-0.5 px-2.5 py-1.5">
          <span className="flex items-center justify-between gap-1 text-3xs text-muted-foreground">
            <span>
              <T>Tokens</T>
            </span>
            {contextPercent !== null ? (
              <span className="font-mono text-4xs tabular-nums">{contextPercent}%</span>
            ) : null}
          </span>
          <span className="flex items-baseline gap-1.5">
            <span className="text-xs font-semibold text-foreground tabular-nums">
              {tokens.totalTokens > 0 ? formatTokens(tokens.totalTokens) : "0"}
            </span>
            <span className="truncate text-3xs text-muted-foreground tabular-nums">
              {tokens.inputTokens > 0 || tokens.outputTokens > 0
                ? gt`${{ input: formatTokens(tokens.inputTokens) }} in · ${{ output: formatTokens(tokens.outputTokens) }} out`
                : contextPercent !== null
                  ? gt`${{ pct: contextPercent }}% context`
                  : gt`Not reported`}
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}
