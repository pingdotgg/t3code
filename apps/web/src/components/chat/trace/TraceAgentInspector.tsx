import {
  formatCompactDuration,
  type TraceAgentRow,
  type TraceLaneMark,
  type TraceTaskEntry,
  type TraceTaskItem,
} from "@t3tools/client-runtime/state/thread-trace";
import type { ThreadId } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CpuIcon,
  GlobeIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";
import {
  TRACE_ACTION_VISUALS,
  TRACE_LIVENESS_BADGE_CLASS,
  TRACE_LIVENESS_DOT_CLASS,
  TRACE_LIVENESS_LABELS,
  formatCompactModelName,
} from "./tracePresentation";

type StepMode = "tools" | "all";

function AgentKindIcon(props: {
  readonly kind: TraceAgentRow["kind"];
  readonly className?: string;
}) {
  switch (props.kind) {
    case "root":
      return <CpuIcon aria-hidden className={props.className} />;
    case "workflow":
      return <WorkflowIcon aria-hidden className={props.className} />;
    case "remote":
      return <GlobeIcon aria-hidden className={props.className} />;
    case "workflow_agent":
    case "subagent":
    default:
      return <BotIcon aria-hidden className={props.className} />;
  }
}

export function TraceAgentInspector(props: {
  readonly agent: TraceAgentRow;
  readonly onClose: () => void;
  readonly onSelectItem: (item: TraceTaskItem) => void;
  readonly onSelectMark: (mark: TraceLaneMark) => void;
  readonly onOpenThread?: ((threadId: ThreadId, inMainView: boolean) => void) | undefined;
}) {
  const { agent } = props;
  const gt = useGT();
  const messages = useMessages();
  const [expandedBursts, setExpandedBursts] = useState<ReadonlySet<string>>(() => new Set());
  const [stepModeOverride, setStepModeOverride] = useState<StepMode | null>(null);

  // Automatically default to "all" steps when an agent has only reasoning/reply activity (e.g. direct LLM subagents).
  const hasToolEntries = agent.taskEntries.length > 0;
  const effectiveMode: StepMode =
    stepModeOverride ??
    (hasToolEntries ? "tools" : agent.allTaskEntries.length > 0 ? "all" : "tools");
  const visibleEntries = effectiveMode === "all" ? agent.allTaskEntries : agent.taskEntries;

  const toggleBurst = (id: string) => {
    setExpandedBursts((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const compactModel = formatCompactModelName(agent.model);
  const canOpenThread =
    agent.kind !== "root" && agent.threadId !== null && props.onOpenThread !== undefined;

  const renderTaskItemRow = (item: TraceTaskItem, nested: boolean) => {
    const visual = TRACE_ACTION_VISUALS[item.action];
    const ActionIcon = item.isFailure ? AlertCircleIcon : visual.icon;
    const primaryPath = item.filePaths[0];
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => props.onSelectItem(item)}
        className={cn(
          "group/step flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-2xs transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          nested && "pl-6",
          item.isFailure && "bg-destructive/5 hover:bg-destructive/10",
        )}
      >
        <ActionIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0",
            item.isFailure
              ? "text-destructive"
              : item.isNoMatch
                ? "text-trace-search-foreground"
                : visual.textClass,
          )}
        />
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className="min-w-0 truncate text-foreground">{item.title}</span>
          {primaryPath && !item.title.includes(primaryPath) ? (
            <span className="hidden min-w-0 shrink truncate font-mono text-3xs text-muted-foreground/75 @[440px]:inline">
              {primaryPath}
            </span>
          ) : null}
        </span>
        {item.isNoMatch ? (
          <span className="shrink-0 rounded-sm bg-trace-search/12 px-1 py-px text-3xs text-trace-search-foreground">
            <T>no match</T>
          </span>
        ) : item.exitCode !== undefined && item.exitCode !== 0 ? (
          <span className="shrink-0 font-mono text-3xs font-medium text-destructive">
            {gt`exit ${{ code: item.exitCode }}`}
          </span>
        ) : item.isActive ? (
          <span className="shrink-0 rounded-sm bg-info/12 px-1 py-px text-3xs font-medium text-info-foreground">
            <T>live</T>
          </span>
        ) : null}
        <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
          {formatCompactDuration(item.durationMs)}
        </span>
      </button>
    );
  };

  const renderEntry = (entry: TraceTaskEntry) => {
    if (entry.kind === "gap") {
      return (
        <div
          key={entry.id}
          className="my-1 flex items-center gap-2 px-2 text-3xs text-muted-foreground"
        >
          <span aria-hidden className="h-px flex-1 border-t border-dashed border-border/80" />
          <span className="inline-flex items-center gap-1 font-mono tabular-nums">
            <ClockIcon aria-hidden className="size-2.5" />
            {entry.label} <T>idle</T>
          </span>
          <span aria-hidden className="h-px flex-1 border-t border-dashed border-border/80" />
        </div>
      );
    }
    if (entry.kind === "item") {
      return renderTaskItemRow(entry.item, false);
    }
    const expanded = expandedBursts.has(entry.id);
    const visual = TRACE_ACTION_VISUALS[entry.action];
    const ActionIcon = visual.icon;
    return (
      <div key={entry.id} className="flex flex-col">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => toggleBurst(entry.id)}
          className="flex w-full cursor-pointer items-center gap-1.5 rounded-sm px-2 py-1 text-left text-2xs transition-colors hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          {expanded ? (
            <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          )}
          <ActionIcon aria-hidden className={cn("size-3 shrink-0", visual.textClass)} />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {messages(visual.label)} ×{entry.count}
          </span>
          <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
            {formatCompactDuration(entry.durationMs)}
          </span>
        </button>
        {expanded ? (
          <div className="flex flex-col border-l border-border/50 ml-3.5 pl-0.5">
            {entry.items.map((item) => renderTaskItemRow(item, false))}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <section
      aria-label={gt`Agent inspector for ${{ title: agent.title }}`}
      data-testid="trace-agent-inspector"
      className="flex max-h-68 shrink-0 flex-col border-t border-border bg-card/85 shadow-sm"
    >
      {/* Inspector Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              TRACE_LIVENESS_DOT_CLASS[agent.liveness],
              agent.isActive && "motion-safe:animate-pulse",
            )}
          />
          <AgentKindIcon kind={agent.kind} className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-xs font-semibold text-foreground">
            {agent.title}
          </span>
          <span
            className={cn(
              "shrink-0 rounded-sm px-1 py-px text-4xs font-medium",
              TRACE_LIVENESS_BADGE_CLASS[agent.liveness],
            )}
          >
            {messages(TRACE_LIVENESS_LABELS[agent.liveness])}
          </span>
          {compactModel ? (
            <SharedTooltipTrigger
              render={
                <span className="hidden shrink-0 rounded-sm bg-muted px-1 py-px font-mono text-4xs text-muted-foreground @[440px]:inline">
                  {compactModel}
                </span>
              }
              label={agent.model ?? compactModel}
            />
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <span className="hidden font-mono text-3xs text-muted-foreground tabular-nums @[380px]:inline">
            {formatCompactDuration(agent.durationMs)}
            {agent.tokens.totalTokens > 0 ? ` · ${formatTokens(agent.tokens.totalTokens)}` : ""}
          </span>
          {canOpenThread ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="micro"
                  variant="ghost-muted"
                  onClick={(event) =>
                    props.onOpenThread?.(agent.threadId!, event.metaKey || event.ctrlKey)
                  }
                >
                  <ArrowUpRightIcon aria-hidden />
                  <T>Open thread</T>
                </Button>
              }
              label={gt`Open child thread in side panel (Cmd/Ctrl-click for main view)`}
            />
          ) : null}
          <Button
            aria-label={gt`Close agent inspector`}
            size="icon-micro"
            variant="ghost-muted"
            onClick={props.onClose}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
      </div>

      {/* Live / Progress line when reported by subagent */}
      {agent.progress ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border/50 bg-muted/25 px-3 py-1 text-3xs text-muted-foreground">
          <span className="shrink-0 font-medium text-foreground/80">
            <T>Status:</T>
          </span>
          <span className="min-w-0 truncate">{agent.progress}</span>
        </div>
      ) : null}

      {/* Zoomed 0–100% local mini-timeline for THIS agent */}
      {agent.localMarks.length > 0 ? (
        <div className="flex shrink-0 flex-col gap-1 border-b border-border/50 px-3 py-1.5">
          <div className="flex items-center justify-between gap-2 text-4xs text-muted-foreground tabular-nums">
            <span>
              <T>Agent timeline (zoomed)</T>
            </span>
            <span className="font-mono">0s → {formatCompactDuration(agent.durationMs)}</span>
          </div>
          <div
            aria-label={gt`Zoomed timeline for ${{ title: agent.title }}`}
            className="relative h-4 w-full overflow-hidden rounded-sm bg-muted/60"
          >
            {agent.localMarks.map((mark) => {
              const visual = TRACE_ACTION_VISUALS[mark.action];
              const leftPct = Math.max(0, Math.min(98, mark.startRatio * 100));
              const widthPct = Math.max(1.8, (mark.endRatio - mark.startRatio) * 100);
              return (
                <SharedTooltipTrigger
                  key={mark.id}
                  render={
                    <button
                      type="button"
                      aria-label={`${mark.title} (${formatCompactDuration(mark.durationMs)})`}
                      onClick={() => props.onSelectMark(mark)}
                      style={{
                        left: `${leftPct}%`,
                        width: `${Math.min(100 - leftPct, widthPct)}%`,
                      }}
                      className={cn(
                        "absolute top-0.5 bottom-0.5 cursor-pointer rounded-xs transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                        mark.isFailure
                          ? "z-10 bg-destructive"
                          : mark.isNoMatch
                            ? "border border-trace-search-foreground bg-trace-search/25"
                            : visual.barClass,
                      )}
                    />
                  }
                  label={`${mark.title} · ${formatCompactDuration(mark.durationMs)}`}
                />
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Step mode + action summary bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/50 px-3 py-1">
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-pressed={effectiveMode === "tools"}
            onClick={() => setStepModeOverride("tools")}
            className={cn(
              "cursor-pointer rounded-sm px-1.5 py-0.5 text-3xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              effectiveMode === "tools"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>
              Tools (<Var>{agent.counts.totalTools}</Var>)
            </T>
          </button>
          <button
            type="button"
            aria-pressed={effectiveMode === "all"}
            onClick={() => setStepModeOverride("all")}
            className={cn(
              "cursor-pointer rounded-sm px-1.5 py-0.5 text-3xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              effectiveMode === "all"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>
              All steps (<Var>{agent.counts.totalItems}</Var>)
            </T>
          </button>
        </div>

        {agent.actionBreakdown.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 text-4xs text-muted-foreground tabular-nums">
            {agent.actionBreakdown.slice(0, 4).map((share) => {
              const visual = TRACE_ACTION_VISUALS[share.action];
              return (
                <span key={share.action} className="inline-flex items-center gap-1">
                  <span aria-hidden className={cn("size-1.5 rounded-full", visual.swatchClass)} />
                  <span>
                    {share.count} {messages(visual.shortLabel)}
                  </span>
                </span>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Step list */}
      <ScrollArea scrollFade className="min-h-0 flex-1">
        <div className="flex flex-col p-1.5">
          {agent.dataPending && visibleEntries.length === 0 ? (
            <div className="flex flex-col gap-1.5 px-2 py-2">
              <div className="flex items-center gap-2">
                <Skeleton className="size-3" />
                <Skeleton className="h-3 w-44" />
                <Skeleton className="ml-auto h-3 w-10" />
              </div>
              <div className="flex items-center gap-2">
                <Skeleton className="size-3" />
                <Skeleton className="h-3 w-36" />
                <Skeleton className="ml-auto h-3 w-8" />
              </div>
              <p className="pt-0.5 text-3xs text-muted-foreground">
                <T>Loading subagent activity…</T>
              </p>
            </div>
          ) : visibleEntries.length === 0 ? (
            <div className="px-2 py-3 text-center text-2xs text-muted-foreground">
              {agent.reportedToolCalls > 0 ? (
                <p>
                  {gt`${plural(
                    { count: agent.reportedToolCalls },
                    {
                      one: part`${{ count: agent.reportedToolCalls }} tool call reported by runtime (step transcript unavailable).`,
                      other: part`${{ count: agent.reportedToolCalls }} tool calls reported by runtime (step transcript unavailable).`,
                    },
                  )}`}
                </p>
              ) : effectiveMode === "tools" && agent.allTaskEntries.length > 0 ? (
                <p>
                  <T>No tool calls. Switch to All steps to view reasoning and replies.</T>
                </p>
              ) : (
                <p>
                  <T>No recorded activity for this agent yet.</T>
                </p>
              )}
            </div>
          ) : (
            visibleEntries.map(renderEntry)
          )}
        </div>
      </ScrollArea>
    </section>
  );
}
