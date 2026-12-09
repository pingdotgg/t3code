import {
  formatCompactDuration,
  type ThreadTraceSummary,
  type TraceAgentRow,
  type TraceLaneMark,
  type TraceTaskEntry,
  type TraceTaskItem,
} from "@t3tools/client-runtime/state/thread-trace";
import type { OrchestrationV2TraceItemAction, ThreadId } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ListTreeIcon,
  XIcon,
} from "lucide-react";
import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import {
  PRIMARY_LEGEND_ACTIONS,
  TRACE_ACTION_VISUALS,
  TRACE_LIVENESS_DOT_CLASS,
  TRACE_LIVENESS_LABELS,
  computeVirtualWindow,
} from "./tracePresentation";

const AGENT_ROW_HEIGHT = 40;
const LANE_PADDING_X = 6;
const MIN_MARK_WIDTH_PX = 4;

interface HoveredMarkState {
  readonly mark: TraceLaneMark;
  readonly rowIndex: number;
  readonly centerRatio: number;
}

function lanePixelBounds(
  startRatio: number,
  endRatio: number,
  laneWidth: number,
): { readonly x: number; readonly width: number; readonly centerX: number } {
  const usable = Math.max(1, laneWidth - LANE_PADDING_X * 2);
  const rawX = LANE_PADDING_X + startRatio * usable;
  const rawEnd = LANE_PADDING_X + endRatio * usable;
  const width = Math.max(MIN_MARK_WIDTH_PX, rawEnd - rawX);
  const clampedX = Math.min(
    Math.max(LANE_PADDING_X, rawX),
    Math.max(LANE_PADDING_X, laneWidth - LANE_PADDING_X - width),
  );
  return { x: clampedX, width, centerX: clampedX + width / 2 };
}

function TaskTraceDrawer(props: {
  readonly agent: TraceAgentRow;
  readonly onClose: () => void;
  readonly onSelectItem: (item: TraceTaskItem) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [expandedBursts, setExpandedBursts] = useState<ReadonlySet<string>>(() => new Set());

  const toggleBurst = (id: string) => {
    setExpandedBursts((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderTaskItemRow = (item: TraceTaskItem, nested: boolean) => {
    const visual = TRACE_ACTION_VISUALS[item.action];
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => props.onSelectItem(item)}
        className={cn(
          "flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-2xs transition-colors hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          nested && "pl-6",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "flex size-3 shrink-0 items-center justify-center rounded-xs text-3xs font-bold",
            item.isFailure
              ? "text-destructive"
              : item.isNoMatch
                ? "border border-trace-search/70 bg-trace-search/10"
                : visual.swatchClass,
          )}
        >
          {item.isFailure ? "×" : null}
        </span>
        <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
        {item.isNoMatch ? (
          <span className="shrink-0 rounded-sm bg-trace-search/12 px-1 text-3xs text-trace-search-foreground">
            <T>no match</T>
          </span>
        ) : item.exitCode !== undefined && item.exitCode !== 0 ? (
          <span className="shrink-0 font-mono text-3xs text-destructive">
            {gt`exit ${{ code: item.exitCode }}`}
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
          <span className="font-mono tabular-nums">
            ┊ {entry.label} <T>idle</T> ┊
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
          <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", visual.swatchClass)} />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {messages(visual.label)} ×{entry.count}
          </span>
          <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
            {formatCompactDuration(entry.durationMs)}
          </span>
        </button>
        {expanded ? (
          <div className="flex flex-col">
            {entry.items.map((item) => renderTaskItemRow(item, true))}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex max-h-56 shrink-0 flex-col border-t border-border/70 bg-muted/15">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-2xs">
          <ListTreeIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">{props.agent.title}</span>
          <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
            {gt`${plural({ count: props.agent.counts.totalItems }, { one: part`${{ count: props.agent.counts.totalItems }} step`, other: part`${{ count: props.agent.counts.totalItems }} steps` })}`}
          </span>
        </div>
        <Button
          aria-label={gt`Close task trace`}
          size="icon-micro"
          variant="ghost-muted"
          onClick={props.onClose}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <ScrollArea scrollFade className="min-h-0 flex-1">
        <div className="flex flex-col p-1.5">
          {props.agent.taskEntries.length === 0 ? (
            <p className="px-2 py-3 text-center text-2xs text-muted-foreground">
              <T>No recorded tool steps for this agent.</T>
            </p>
          ) : (
            props.agent.taskEntries.map(renderEntry)
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

export function TraceSwimlaneView(props: {
  readonly summary: ThreadTraceSummary;
  readonly actionFilter: OrchestrationV2TraceItemAction | "failure" | null;
  readonly onActionFilterChange: (next: OrchestrationV2TraceItemAction | "failure" | null) => void;
  readonly onToggleCollapse: (agentId: string) => void;
  readonly onClickMark: (mark: TraceLaneMark) => void;
  readonly onClickTaskItem: (item: TraceTaskItem) => void;
  readonly onOpenSubagentThread: (threadId: ThreadId, inMainView: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [laneWidth, setLaneWidth] = useState(260);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(320);
  const [hovered, setHovered] = useState<HoveredMarkState | null>(null);
  const [focusedMarkByAgent, setFocusedMarkByAgent] = useState<Readonly<Record<string, number>>>(
    () => ({}),
  );
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);

  const laneHeaderRef = (node: HTMLDivElement | null) => {
    if (!node) return;
    setLaneWidth(Math.max(120, Math.round(node.clientWidth)));
    return observeResize(node, ([entry]) => {
      if (entry) setLaneWidth(Math.max(120, Math.round(entry.contentRect.width)));
    });
  };

  const scrollContainerRef = (node: HTMLDivElement | null) => {
    if (!node) return;
    setViewportHeight(node.clientHeight);
    return observeResize(node, ([entry]) => {
      if (entry) setViewportHeight(entry.contentRect.height);
    });
  };

  const { summary, actionFilter } = props;
  const { axis, agents, counts } = summary;
  const selectedAgent =
    selectedAgentId !== null
      ? (agents.find((agent) => agent.id === selectedAgentId) ?? null)
      : null;

  const windowSlice = computeVirtualWindow({
    scrollTop,
    viewportHeight,
    totalCount: agents.length,
    rowHeight: AGENT_ROW_HEIGHT,
  });
  const visibleAgents = agents.slice(windowSlice.startIndex, windowSlice.endIndex);

  const actionCountOf = (action: OrchestrationV2TraceItemAction): number => {
    switch (action) {
      case "read":
        return counts.reads;
      case "edit":
        return counts.edits;
      case "command":
        return counts.commands;
      case "search":
        return counts.searches;
      case "web":
        return counts.web;
      case "mcp":
        return counts.mcp;
      case "skill":
        return counts.skills;
      case "subagent":
        return counts.subagents;
      default:
        return 0;
    }
  };

  const handleLaneKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    agent: TraceAgentRow,
    rowIndex: number,
  ) => {
    if (agent.marks.length === 0) return;
    const currentIndex = Math.min(focusedMarkByAgent[agent.id] ?? 0, agent.marks.length - 1);
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const nextIndex = Math.min(agent.marks.length - 1, currentIndex + 1);
      const nextMark = agent.marks[nextIndex]!;
      setFocusedMarkByAgent((prev) => ({ ...prev, [agent.id]: nextIndex }));
      setHovered({
        mark: nextMark,
        rowIndex,
        centerRatio: (nextMark.startRatio + nextMark.endRatio) / 2,
      });
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      const nextIndex = Math.max(0, currentIndex - 1);
      const nextMark = agent.marks[nextIndex]!;
      setFocusedMarkByAgent((prev) => ({ ...prev, [agent.id]: nextIndex }));
      setHovered({
        mark: nextMark,
        rowIndex,
        centerRatio: (nextMark.startRatio + nextMark.endRatio) / 2,
      });
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const mark = agent.marks[currentIndex];
      if (mark) props.onClickMark(mark);
      return;
    }
    if (event.key === "Escape") {
      setHovered(null);
    }
  };

  const tooltipMark = hovered?.mark ?? null;
  const tooltipVisual = tooltipMark ? TRACE_ACTION_VISUALS[tooltipMark.action] : null;
  const tooltipPlaceAbove =
    hovered !== null && hovered.rowIndex * AGENT_ROW_HEIGHT - scrollTop > viewportHeight * 0.55;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Interactive filter / legend strip */}
      <div
        role="toolbar"
        aria-label={gt`Filter trace marks by kind`}
        className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-3 py-1.5"
      >
        {PRIMARY_LEGEND_ACTIONS.map((action) => {
          const count = actionCountOf(action);
          if (count === 0 && actionFilter !== action) return null;
          const visual = TRACE_ACTION_VISUALS[action];
          const pressed = actionFilter === action;
          return (
            <button
              key={action}
              type="button"
              aria-pressed={pressed}
              onClick={() => props.onActionFilterChange(pressed ? null : action)}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1 rounded-sm border px-1.5 py-0.5 text-3xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                pressed
                  ? "border-foreground/30 bg-accent text-foreground"
                  : "border-transparent bg-muted/45 text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <span
                aria-hidden
                className={cn("size-1.5 shrink-0 rounded-full", visual.swatchClass)}
              />
              <span>{messages(visual.shortLabel)}</span>
              <span className="opacity-75">{count}</span>
            </button>
          );
        })}

        {counts.failures > 0 || actionFilter === "failure" ? (
          <button
            type="button"
            aria-pressed={actionFilter === "failure"}
            onClick={() =>
              props.onActionFilterChange(actionFilter === "failure" ? null : "failure")
            }
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-sm border px-1.5 py-0.5 text-3xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              actionFilter === "failure"
                ? "border-destructive/40 bg-destructive/15 text-destructive"
                : "border-transparent bg-destructive/10 text-destructive hover:bg-destructive/15",
            )}
          >
            <span aria-hidden className="font-bold">
              ×
            </span>
            <span>
              <T>Failed</T>
            </span>
            <span>{counts.failures}</span>
          </button>
        ) : null}

        {actionFilter !== null ? (
          <button
            type="button"
            onClick={() => props.onActionFilterChange(null)}
            className="ml-auto cursor-pointer text-3xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            <T>Clear filter</T>
          </button>
        ) : null}
      </div>

      {/* Shared real-time axis header */}
      <div className="flex h-7 shrink-0 items-center border-b border-border/60 bg-muted/20 px-2">
        <div className="flex w-40 shrink-0 items-center justify-between pr-2 text-3xs font-medium tracking-wide text-muted-foreground uppercase @[520px]:w-48">
          <span>
            <T>Agent</T>
          </span>
          <span className="tabular-nums">{summary.allAgentCount}</span>
        </div>
        <div
          ref={laneHeaderRef}
          className="relative h-full min-w-0 flex-1 overflow-hidden border-l border-border/50"
        >
          {axis.ticks.map((tick) => {
            const x = LANE_PADDING_X + tick.ratio * Math.max(1, laneWidth - LANE_PADDING_X * 2);
            const nearRight = tick.ratio > 0.85;
            return (
              <span
                key={`${tick.ratio}:${tick.label}`}
                style={{ left: x }}
                className={cn(
                  "pointer-events-none absolute top-1/2 -translate-y-1/2 font-mono text-3xs text-muted-foreground/85 tabular-nums whitespace-nowrap",
                  nearRight ? "-translate-x-full" : tick.ratio > 0.08 ? "-translate-x-1/2" : "",
                )}
              >
                {tick.label}
              </span>
            );
          })}
          {axis.gaps.map((gap) => {
            const centerRatio = (gap.startRatio + gap.endRatio) / 2;
            const x = LANE_PADDING_X + centerRatio * Math.max(1, laneWidth - LANE_PADDING_X * 2);
            return (
              <SharedTooltipTrigger
                key={gap.id}
                render={
                  <span
                    style={{ left: x }}
                    className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-sm border border-dashed border-border bg-background/95 px-1 font-mono text-3xs text-muted-foreground tabular-nums whitespace-nowrap"
                  >
                    ┊{gap.label}┊
                  </span>
                }
                label={gt`Folded idle gap (${{ duration: gap.label }})`}
              />
            );
          })}
        </div>
      </div>

      {/* Virtualized agent tree + swimlane chart */}
      <div
        ref={scrollContainerRef}
        onScroll={(event) => {
          setScrollTop(event.currentTarget.scrollTop);
          setHovered(null);
        }}
        onMouseLeave={() => setHovered(null)}
        className="relative min-h-0 flex-1 overflow-y-auto px-2 py-1"
      >
        <div role="tree" aria-label={gt`Agent execution trace`} className="relative">
          {windowSlice.topSpacerPx > 0 ? (
            <div aria-hidden style={{ height: windowSlice.topSpacerPx }} />
          ) : null}

          {visibleAgents.map((agent, offset) => {
            const rowIndex = windowSlice.startIndex + offset;
            const indentPx = Math.min(agent.depth, 4) * 12;
            const isSelected = selectedAgent?.id === agent.id;
            const canOpenChild = agent.kind !== "root" && agent.threadId !== null;
            const focusedIndex = focusedMarkByAgent[agent.id];

            const regularMarks = agent.marks.filter((mark) => !mark.isFailure);
            const failureMarks = agent.marks.filter((mark) => mark.isFailure);

            const lifeSegments =
              agent.startMs !== null && agent.endMs !== null
                ? axis.segments.flatMap((seg) => {
                    const segStart = Math.max(agent.startMs!, seg.startMs);
                    const segEnd = Math.min(agent.endMs!, seg.endMs);
                    if (segEnd <= segStart) return [];
                    return [
                      lanePixelBounds(
                        axis.mapTimeToRatio(segStart),
                        axis.mapTimeToRatio(segEnd),
                        laneWidth,
                      ),
                    ];
                  })
                : [];

            return (
              <div
                key={agent.id}
                role="treeitem"
                aria-level={agent.depth + 1}
                aria-expanded={agent.hasChildren ? !agent.collapsed : undefined}
                aria-selected={isSelected}
                style={{ height: AGENT_ROW_HEIGHT }}
                className={cn(
                  "group/lane-row flex items-center rounded-md border border-transparent transition-colors",
                  isSelected ? "border-border/70 bg-accent/45" : "hover:bg-accent/30",
                )}
              >
                {/* Left cell: agent tree node */}
                <div
                  className="relative flex h-full w-40 shrink-0 items-center gap-1 pr-1.5 @[520px]:w-48"
                  style={{ paddingLeft: `${indentPx + 4}px` }}
                >
                  {agent.depth > 0 ? (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute top-0 h-1/2 w-2 rounded-bl-sm border-b border-l border-border/70"
                      style={{ left: `${indentPx - 2}px` }}
                    />
                  ) : null}
                  {agent.hasChildren ? (
                    <button
                      type="button"
                      aria-label={
                        agent.collapsed
                          ? gt`Expand ${{ title: agent.title }}`
                          : gt`Collapse ${{ title: agent.title }}`
                      }
                      onClick={() => props.onToggleCollapse(agent.id)}
                      className="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                    >
                      {agent.collapsed ? (
                        <ChevronRightIcon aria-hidden className="size-3" />
                      ) : (
                        <ChevronDownIcon aria-hidden className="size-3" />
                      )}
                    </button>
                  ) : (
                    <span aria-hidden className="w-4 shrink-0" />
                  )}

                  <SharedTooltipTrigger
                    render={
                      <span
                        aria-label={messages(TRACE_LIVENESS_LABELS[agent.liveness])}
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          TRACE_LIVENESS_DOT_CLASS[agent.liveness],
                        )}
                      />
                    }
                    label={messages(TRACE_LIVENESS_LABELS[agent.liveness])}
                  />

                  <button
                    type="button"
                    onClick={(event) => {
                      if (canOpenChild && agent.threadId !== null) {
                        props.onOpenSubagentThread(agent.threadId, event.metaKey || event.ctrlKey);
                      } else {
                        setSelectedAgentId((current) => (current === agent.id ? null : agent.id));
                      }
                    }}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="min-w-0 truncate text-2xs font-medium text-foreground">
                        {agent.title}
                      </span>
                      {agent.liveness === "quiet" ? (
                        <span className="shrink-0 rounded-sm bg-warning/15 px-1 text-4xs font-medium text-warning-foreground">
                          <T>quiet</T>
                        </span>
                      ) : agent.liveness === "stalled" ? (
                        <span className="shrink-0 rounded-sm bg-destructive/15 px-1 text-4xs font-medium text-destructive">
                          <T>stalled</T>
                        </span>
                      ) : null}
                    </span>
                    <span className="flex min-w-0 items-center gap-1 truncate text-3xs text-muted-foreground tabular-nums">
                      <span>{formatCompactDuration(agent.durationMs)}</span>
                      {agent.counts.totalTools > 0 ? (
                        <span>· {agent.counts.totalTools}</span>
                      ) : null}
                      {agent.tokens.totalTokens > 0 ? (
                        <span>· {formatTokens(agent.tokens.totalTokens)}</span>
                      ) : null}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/lane-row:opacity-100 group-focus-within/lane-row:opacity-100 pointer-coarse:opacity-100">
                    <SharedTooltipTrigger
                      render={
                        <Button
                          aria-label={gt`Inspect task trace for ${{ title: agent.title }}`}
                          size="icon-tiny"
                          variant={isSelected ? "secondary" : "ghost-muted"}
                          onClick={(event) => {
                            event.stopPropagation();
                            setSelectedAgentId((current) =>
                              current === agent.id ? null : agent.id,
                            );
                          }}
                        >
                          <ListTreeIcon aria-hidden />
                        </Button>
                      }
                      label={gt`Task trace`}
                    />
                    {canOpenChild && agent.threadId !== null ? (
                      <SharedTooltipTrigger
                        render={
                          <Button
                            aria-label={gt`Open subagent ${{ title: agent.title }}`}
                            size="icon-tiny"
                            variant="ghost-muted"
                            onClick={(event) => {
                              event.stopPropagation();
                              props.onOpenSubagentThread(
                                agent.threadId!,
                                event.metaKey || event.ctrlKey,
                              );
                            }}
                          >
                            <ArrowUpRightIcon aria-hidden />
                          </Button>
                        }
                        label={gt`Open child thread`}
                      />
                    ) : null}
                  </div>
                </div>

                {/* Right cell: SVG activity lane on the shared real time axis */}
                <div
                  tabIndex={agent.marks.length > 0 ? 0 : -1}
                  role="group"
                  aria-label={gt`${{ title: agent.title }} activity lane, ${{ count: agent.marks.length }} marks`}
                  onKeyDown={(event) => handleLaneKeyDown(event, agent, rowIndex)}
                  onFocus={() => {
                    if (agent.marks.length === 0) return;
                    const idx = Math.min(focusedMarkByAgent[agent.id] ?? 0, agent.marks.length - 1);
                    const mark = agent.marks[idx]!;
                    setHovered({
                      mark,
                      rowIndex,
                      centerRatio: (mark.startRatio + mark.endRatio) / 2,
                    });
                  }}
                  onBlur={() => setHovered(null)}
                  className="relative h-full min-w-0 flex-1 border-l border-border/50 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                >
                  <svg
                    width={laneWidth}
                    height={AGENT_ROW_HEIGHT}
                    viewBox={`0 0 ${laneWidth} ${AGENT_ROW_HEIGHT}`}
                    className="block h-full w-full overflow-visible"
                  >
                    {/* Subtle horizontal track */}
                    <line
                      x1={LANE_PADDING_X}
                      y1={AGENT_ROW_HEIGHT / 2}
                      x2={Math.max(LANE_PADDING_X, laneWidth - LANE_PADDING_X)}
                      y2={AGENT_ROW_HEIGHT / 2}
                      className="stroke-border/40"
                      strokeWidth={1}
                    />

                    {/* Folded idle-gap columns */}
                    {axis.gaps.map((gap) => {
                      const bounds = lanePixelBounds(gap.startRatio, gap.endRatio, laneWidth);
                      return (
                        <g key={gap.id} aria-hidden>
                          <rect
                            x={bounds.x}
                            y={0}
                            width={bounds.width}
                            height={AGENT_ROW_HEIGHT}
                            className="fill-muted/40"
                          />
                          <line
                            x1={bounds.centerX}
                            y1={0}
                            x2={bounds.centerX}
                            y2={AGENT_ROW_HEIGHT}
                            className="stroke-border/80"
                            strokeDasharray="2 2"
                            strokeWidth={1}
                          />
                        </g>
                      );
                    })}

                    {/* Agent active lifetime segments (paused across folded idle gaps) */}
                    {lifeSegments.map((bounds) => (
                      <rect
                        key={`${bounds.x}:${bounds.width}`}
                        x={bounds.x}
                        y={AGENT_ROW_HEIGHT / 2 - 4}
                        width={bounds.width}
                        height={8}
                        rx={3}
                        className="fill-muted-foreground/12"
                      />
                    ))}

                    {/* Regular & burst marks */}
                    {regularMarks.map((mark) => {
                      const bounds = lanePixelBounds(mark.startRatio, mark.endRatio, laneWidth);
                      const visual = TRACE_ACTION_VISUALS[mark.action];
                      const isBurst = mark.count > 1;
                      const height = isBurst ? 18 : 14;
                      const y = (AGENT_ROW_HEIGHT - height) / 2;
                      const isHovered = hovered?.mark.id === mark.id;
                      const isFocused =
                        focusedIndex !== undefined && agent.marks[focusedIndex]?.id === mark.id;
                      return (
                        <g
                          key={mark.id}
                          className="cursor-pointer"
                          onMouseEnter={() =>
                            setHovered({
                              mark,
                              rowIndex,
                              centerRatio: (mark.startRatio + mark.endRatio) / 2,
                            })
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            props.onClickMark(mark);
                          }}
                        >
                          {/* Invisible expanded vertical hit target for thin marks */}
                          <rect
                            x={bounds.x - 2}
                            y={4}
                            width={bounds.width + 4}
                            height={AGENT_ROW_HEIGHT - 8}
                            fill="transparent"
                          />
                          <rect
                            x={bounds.x}
                            y={y}
                            width={bounds.width}
                            height={height}
                            rx={isBurst ? 4 : 2.5}
                            className={cn(
                              mark.isNoMatch
                                ? "fill-trace-search/15 stroke-trace-search-foreground"
                                : visual.svgFillClass,
                              (isBurst || mark.isActive || isHovered || isFocused) &&
                                visual.svgStrokeClass,
                            )}
                            strokeWidth={
                              isHovered || isFocused
                                ? 1.75
                                : mark.isNoMatch || mark.isActive
                                  ? 1.25
                                  : isBurst
                                    ? 0.9
                                    : 0
                            }
                          />
                          {isBurst && bounds.width >= 20 ? (
                            <text
                              x={bounds.centerX}
                              y={AGENT_ROW_HEIGHT / 2 + 3.5}
                              textAnchor="middle"
                              className="pointer-events-none fill-background text-4xs font-semibold tabular-nums"
                            >
                              {mark.count}
                            </text>
                          ) : null}
                        </g>
                      );
                    })}

                    {/* Failure marks (×) always rendered on top */}
                    {failureMarks.map((mark) => {
                      const bounds = lanePixelBounds(mark.startRatio, mark.endRatio, laneWidth);
                      const cx = bounds.centerX;
                      const cy = AGENT_ROW_HEIGHT / 2;
                      const isHovered = hovered?.mark.id === mark.id;
                      const isFocused =
                        focusedIndex !== undefined && agent.marks[focusedIndex]?.id === mark.id;
                      return (
                        <g
                          key={mark.id}
                          className="cursor-pointer"
                          onMouseEnter={() =>
                            setHovered({
                              mark,
                              rowIndex,
                              centerRatio: (mark.startRatio + mark.endRatio) / 2,
                            })
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            props.onClickMark(mark);
                          }}
                        >
                          <rect
                            x={bounds.x - 4}
                            y={4}
                            width={Math.max(bounds.width + 8, 16)}
                            height={AGENT_ROW_HEIGHT - 8}
                            rx={3}
                            className={cn(
                              isHovered || isFocused
                                ? "fill-destructive/25"
                                : "fill-destructive/12",
                            )}
                          />
                          <line
                            x1={cx - 4}
                            y1={cy - 4}
                            x2={cx + 4}
                            y2={cy + 4}
                            className="stroke-destructive"
                            strokeWidth={2}
                            strokeLinecap="round"
                          />
                          <line
                            x1={cx + 4}
                            y1={cy - 4}
                            x2={cx - 4}
                            y2={cy + 4}
                            className="stroke-destructive"
                            strokeWidth={2}
                            strokeLinecap="round"
                          />
                        </g>
                      );
                    })}
                  </svg>
                </div>
              </div>
            );
          })}

          {windowSlice.bottomSpacerPx > 0 ? (
            <div aria-hidden style={{ height: windowSlice.bottomSpacerPx }} />
          ) : null}
        </div>

        {/* Precision floating tooltip for hovered / keyboard-focused mark */}
        {hovered !== null && tooltipMark !== null && tooltipVisual !== null ? (
          <div
            role="tooltip"
            style={{
              top: tooltipPlaceAbove
                ? Math.max(4, hovered.rowIndex * AGENT_ROW_HEIGHT - 8)
                : (hovered.rowIndex + 1) * AGENT_ROW_HEIGHT + 4,
              right: hovered.centerRatio > 0.55 ? 12 : undefined,
              left: hovered.centerRatio <= 0.55 ? 176 : undefined,
            }}
            className={cn(
              "pointer-events-none absolute z-30 w-64 rounded-lg border border-border bg-popover p-2.5 text-popover-foreground shadow-lg",
              tooltipPlaceAbove && "-translate-y-full",
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-3xs font-medium",
                  tooltipMark.isFailure
                    ? "bg-destructive/15 text-destructive"
                    : tooltipVisual.badgeClass,
                )}
              >
                {tooltipMark.isFailure ? "× " : ""}
                {messages(tooltipVisual.label)}
                {tooltipMark.count > 1 ? ` ×${tooltipMark.count}` : ""}
              </span>
              <span className="font-mono text-3xs text-muted-foreground tabular-nums">
                {formatCompactDuration(tooltipMark.durationMs)}
              </span>
            </div>

            <p className="mt-1 line-clamp-2 text-xs font-medium text-foreground">
              {tooltipMark.title}
            </p>

            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-3xs text-muted-foreground">
              <span className="truncate">{tooltipMark.agentTitle}</span>
              {tooltipMark.isNoMatch ? (
                <span className="text-trace-search-foreground">
                  <T>exit 1 · no matches</T>
                </span>
              ) : tooltipMark.exitCode !== undefined ? (
                <span
                  className={cn(
                    "font-mono",
                    tooltipMark.exitCode !== 0 && "font-medium text-destructive",
                  )}
                >
                  {gt`exit ${{ code: tooltipMark.exitCode }}`}
                </span>
              ) : null}
              {tooltipMark.skillName ? (
                <span>
                  <T>
                    Skill: <Var>{tooltipMark.skillName}</Var>
                  </T>
                </span>
              ) : null}
            </div>

            {tooltipMark.filePaths.length > 0 ? (
              <div className="mt-1.5 flex flex-col gap-0.5 border-t border-border/50 pt-1 font-mono text-3xs text-muted-foreground">
                {tooltipMark.filePaths.slice(0, 3).map((filePath) => (
                  <span key={filePath} className="truncate">
                    {filePath}
                  </span>
                ))}
                {tooltipMark.filePaths.length > 3 ? (
                  <span>
                    <T>
                      +<Var>{tooltipMark.filePaths.length - 3}</Var> more
                    </T>
                  </span>
                ) : null}
              </div>
            ) : null}

            <p className="mt-1.5 text-3xs text-muted-foreground/80">
              {tooltipMark.childThreadId !== undefined ? (
                <T>Click to open child thread</T>
              ) : (
                <T>Click to jump in chat</T>
              )}
            </p>
          </div>
        ) : null}
      </div>

      {/* Collapsible Task Trace drawer for selected agent */}
      {selectedAgent !== null ? (
        <TaskTraceDrawer
          agent={selectedAgent}
          onClose={() => setSelectedAgentId(null)}
          onSelectItem={props.onClickTaskItem}
        />
      ) : null}
    </div>
  );
}
