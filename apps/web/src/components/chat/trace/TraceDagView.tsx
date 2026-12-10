import {
  computeTraceDagLayout,
  formatCompactDuration,
  type ThreadTraceSummary,
  type TraceAgentRow,
  type TraceDagDirection,
  type TraceDagLayoutEdge,
  type TraceDagLayoutNode,
  type TraceLaneMark,
  type TraceTaskItem,
} from "@t3tools/client-runtime/state/thread-trace";
import type { ThreadId } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowRightLeftIcon,
  ArrowUpRightIcon,
  BotIcon,
  CpuIcon,
  GlobeIcon,
  Maximize2Icon,
  MinusIcon,
  PlusIcon,
  RouteIcon,
  WorkflowIcon,
} from "lucide-react";
import {
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { TraceAgentInspector } from "./TraceAgentInspector";
import {
  TRACE_ACTION_VISUALS,
  TRACE_LIVENESS_DOT_CLASS,
  TRACE_LIVENESS_LABELS,
  formatCompactModelName,
} from "./tracePresentation";

const MIN_ZOOM = 0.45;
const MAX_ZOOM = 1.6;

function DagKindIcon(props: { readonly kind: TraceAgentRow["kind"]; readonly className?: string }) {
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

export function TraceDagView(props: {
  readonly summary: ThreadTraceSummary;
  readonly selectedAgentId: string | null;
  readonly onSelectAgentId: (agentId: string | null) => void;
  readonly onClickMark: (mark: TraceLaneMark) => void;
  readonly onClickTaskItem: (item: TraceTaskItem) => void;
  readonly onOpenSubagentThread: (threadId: ThreadId, inMainView: boolean) => void;
}) {
  const { summary, selectedAgentId, onSelectAgentId } = props;
  const gt = useGT();
  const messages = useMessages();

  const [direction, setDirection] = useState<TraceDagDirection>("TB");
  const [highlightCriticalPath, setHighlightCriticalPath] = useState(false);
  const [showFileHandoffs, setShowFileHandoffs] = useState(false);
  const [viewportSize, setViewportSize] = useState({ width: 420, height: 340 });
  const [zoomOverride, setZoomOverride] = useState<number | null>(null);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState<{
    readonly startClientX: number;
    readonly startClientY: number;
    readonly originX: number;
    readonly originY: number;
  } | null>(null);

  const viewportRef = useStableCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const update = (w: number, h: number) => {
      const nextW = Math.max(200, Math.round(w));
      const nextH = Math.max(180, Math.round(h));
      setViewportSize((prev) =>
        prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
      );
    };
    update(node.clientWidth, node.clientHeight);
    return observeResize(node, ([entry]) => {
      if (entry) update(entry.contentRect.width, entry.contentRect.height);
    });
  });

  const layout = computeTraceDagLayout(summary.dag, {
    direction,
    showFileHandoffs,
  });

  const fitScale =
    layout.width > 0 && layout.height > 0
      ? Math.min(
          1,
          Math.max(
            MIN_ZOOM,
            Math.min(
              (viewportSize.width - 16) / layout.width,
              (viewportSize.height - 16) / layout.height,
            ),
          ),
        )
      : 1;
  const zoom = zoomOverride ?? fitScale;
  const effectivePan =
    zoomOverride === null && pan.x === 0 && pan.y === 0
      ? {
          x: Math.max(8, (viewportSize.width - layout.width * zoom) / 2),
          y: Math.max(8, (viewportSize.height - layout.height * zoom) / 2),
        }
      : pan;

  const resetView = () => {
    setZoomOverride(null);
    setPan({ x: 0, y: 0 });
  };

  const adjustZoom = (delta: number) => {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round((zoom + delta) * 20) / 20));
    setZoomOverride(next);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-dag-node]") || target?.closest("button")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging({
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: effectivePan.x,
      originY: effectivePan.y,
    });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setPan({
      x: dragging.originX + (event.clientX - dragging.startClientX),
      y: dragging.originY + (event.clientY - dragging.startClientY),
    });
  };

  const handlePointerUp = () => {
    setDragging(null);
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      adjustZoom(event.deltaY > 0 ? -0.1 : 0.1);
      return;
    }
    setPan({
      x: effectivePan.x - event.deltaX,
      y: effectivePan.y - event.deltaY,
    });
  };

  const selectedAgent =
    selectedAgentId !== null
      ? (summary.allAgents.find((agent) => agent.id === selectedAgentId) ?? null)
      : null;

  const renderEdge = (placed: TraceDagLayoutEdge) => {
    const { edge, pathD, labelX, labelY } = placed;
    const isFileEdge = edge.kind === "file_handoff";
    const isPhaseEdge = edge.kind === "phase";
    const dimmed = highlightCriticalPath && !edge.isOnCriticalPath && !isFileEdge;
    const emphasized =
      (highlightCriticalPath && edge.isOnCriticalPath) ||
      (selectedAgentId !== null &&
        (edge.sourceId === selectedAgentId || edge.targetId === selectedAgentId));

    const strokeClass = isFileEdge
      ? "stroke-warning-foreground/80"
      : emphasized
        ? edge.isOnCriticalPath && highlightCriticalPath
          ? "stroke-primary"
          : "stroke-foreground/70"
        : isPhaseEdge
          ? "stroke-trace-subagent-foreground/70"
          : edge.isActive
            ? "stroke-info"
            : "stroke-border";

    const markerEnd = isFileEdge
      ? "url(#dag-arrow-file)"
      : emphasized && edge.isOnCriticalPath && highlightCriticalPath
        ? "url(#dag-arrow-critical)"
        : isPhaseEdge
          ? "url(#dag-arrow-phase)"
          : edge.isActive
            ? "url(#dag-arrow-active)"
            : "url(#dag-arrow-default)";

    return (
      <g key={edge.id} className={cn("transition-opacity duration-150", dimmed && "opacity-25")}>
        <path
          d={pathD}
          fill="none"
          className={strokeClass}
          strokeWidth={emphasized ? 2 : isFileEdge ? 1.5 : 1.5}
          strokeDasharray={isFileEdge ? "4 3" : edge.isActive ? "5 3" : undefined}
          markerEnd={markerEnd}
        />
        {edge.label ? (
          <g transform={`translate(${labelX}, ${labelY})`}>
            <rect
              x={-Math.min(54, Math.max(20, edge.label.length * 3.4 + 8))}
              y={-8}
              width={Math.min(108, Math.max(40, edge.label.length * 6.8 + 16))}
              height={16}
              rx={4}
              strokeWidth={0.75}
              className={cn(
                isFileEdge
                  ? "fill-background stroke-warning/50"
                  : isPhaseEdge
                    ? "fill-background stroke-trace-subagent/45"
                    : "fill-background stroke-border/80",
              )}
            />
            <text
              textAnchor="middle"
              dominantBaseline="central"
              className={cn(
                "pointer-events-none font-mono text-4xs tabular-nums",
                isFileEdge
                  ? "fill-warning-foreground"
                  : isPhaseEdge
                    ? "fill-trace-subagent-foreground"
                    : "fill-muted-foreground",
              )}
            >
              {edge.label.length > 16 ? `${edge.label.slice(0, 15)}…` : edge.label}
            </text>
          </g>
        ) : null}
      </g>
    );
  };

  const renderNodeCard = (placed: TraceDagLayoutNode) => {
    const { node, x, y, width, height } = placed;
    const isSelected = selectedAgentId === node.id;
    const dimmed = highlightCriticalPath && !node.isOnCriticalPath;
    const compactModel = formatCompactModelName(node.model);
    const canOpenChild = node.kind !== "root" && node.threadId !== null;
    const totalActionCount = node.actionBreakdown.reduce((sum, item) => sum + item.count, 0);

    const statusBorderClass = isSelected
      ? "border-primary ring-2 ring-primary/25 shadow-md"
      : highlightCriticalPath && node.isOnCriticalPath
        ? "border-primary/70 ring-1 ring-primary/20 shadow-sm"
        : node.liveness === "failed" || node.liveness === "stalled"
          ? "border-destructive/45 hover:border-destructive/70"
          : node.isActive
            ? "border-info/55 hover:border-info/80"
            : "border-border/80 hover:border-foreground/25";

    const subtitleActivity = node.dataPending
      ? gt`Loading subagent steps…`
      : (node.latestActivityTitle ??
        node.progress ??
        (node.reportedToolCalls > 0
          ? gt`${plural({ count: node.reportedToolCalls }, { one: part`${{ count: node.reportedToolCalls }} tool call`, other: part`${{ count: node.reportedToolCalls }} tool calls` })}`
          : node.counts.totalItems > 0
            ? gt`Direct response`
            : gt`Idle`));

    return (
      <div
        key={node.id}
        data-dag-node={node.id}
        style={{
          left: x,
          top: y,
          width,
          height,
        }}
        className={cn(
          "group/dag-node absolute flex flex-col justify-between rounded-lg border bg-card px-2.5 py-2 text-left shadow-xs transition-[border-color,box-shadow,opacity] duration-150",
          statusBorderClass,
          dimmed && "opacity-50 hover:opacity-90",
        )}
      >
        {/* Main clickable card surface (selects agent for inspector) */}
        <button
          type="button"
          aria-pressed={isSelected}
          aria-label={gt`Inspect ${{ title: node.title }}`}
          onClick={() => onSelectAgentId(isSelected ? null : node.id)}
          className="flex min-h-0 flex-1 cursor-pointer flex-col justify-between gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          {/* Node title row */}
          <div className="flex items-start justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <SharedTooltipTrigger
                render={
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      TRACE_LIVENESS_DOT_CLASS[node.liveness],
                      node.isActive && "motion-safe:animate-pulse",
                    )}
                  />
                }
                label={messages(TRACE_LIVENESS_LABELS[node.liveness])}
              />
              <DagKindIcon kind={node.kind} className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                {node.title}
              </span>
            </div>
            {canOpenChild ? <span className="w-5 shrink-0" aria-hidden /> : null}
          </div>

          {/* Model + Phase + Telemetry */}
          <div className="flex items-center justify-between gap-1.5 text-3xs tabular-nums">
            <div className="flex min-w-0 items-center gap-1">
              {node.phaseTitle ? (
                <span className="truncate rounded-sm bg-trace-subagent/12 px-1 py-px text-4xs font-medium text-trace-subagent-foreground">
                  {node.phaseTitle}
                </span>
              ) : null}
              {compactModel ? (
                <span className="truncate rounded-sm bg-muted px-1 py-px font-mono text-4xs text-muted-foreground">
                  {compactModel}
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1.5 font-mono text-muted-foreground">
              <span className="font-medium text-foreground">
                {formatCompactDuration(node.durationMs)}
              </span>
              {node.counts.totalTools > 0 ? <span>{node.counts.totalTools}t</span> : null}
              {node.tokens.totalTokens > 0 ? (
                <span>{formatTokens(node.tokens.totalTokens)}</span>
              ) : null}
              {node.counts.failures > 0 ? (
                <span className="inline-flex items-center gap-0.5 font-semibold text-destructive">
                  <AlertCircleIcon aria-hidden className="size-2.5" />
                  {node.counts.failures}
                </span>
              ) : null}
            </div>
          </div>

          {/* Action signature bar: visual fingerprint of what this agent did */}
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted/80">
            {totalActionCount > 0 ? (
              node.actionBreakdown.map((share, idx) => {
                const visual = TRACE_ACTION_VISUALS[share.action];
                return (
                  <span
                    key={share.action}
                    className={cn(
                      "h-full",
                      share.failures > 0 && share.failures === share.count
                        ? "bg-destructive/85"
                        : visual.barClass,
                      idx > 0 && "border-l border-card",
                    )}
                    style={{
                      width: `${Math.max(4, (share.count / totalActionCount) * 100)}%`,
                    }}
                  />
                );
              })
            ) : node.dataPending ? (
              <span className="h-full w-1/2 rounded-full bg-info/35 motion-safe:animate-pulse" />
            ) : (
              <span className="h-full w-full bg-muted-foreground/20" />
            )}
          </div>

          {/* Latest activity / progress line */}
          <p className="truncate text-3xs text-muted-foreground">{subtitleActivity}</p>
        </button>

        {/* Quick open-thread button positioned cleanly in top-right */}
        {canOpenChild && node.threadId !== null ? (
          <div className="absolute top-1.5 right-1.5 opacity-60 transition-opacity group-hover/dag-node:opacity-100 group-focus-within/dag-node:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={gt`Open subagent ${{ title: node.title }}`}
                  size="icon-tiny"
                  variant="ghost-muted"
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onOpenSubagentThread(node.threadId!, event.metaKey || event.ctrlKey);
                  }}
                >
                  <ArrowUpRightIcon aria-hidden />
                </Button>
              }
              label={gt`Open child thread`}
            />
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* DAG Controls toolbar */}
      <div
        role="toolbar"
        aria-label={gt`Execution graph controls`}
        className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/60 px-3 py-1.5"
      >
        <div className="flex flex-wrap items-center gap-1">
          <SharedTooltipTrigger
            render={
              <Button
                aria-label={
                  direction === "TB"
                    ? gt`Switch to left-to-right layout`
                    : gt`Switch to top-down layout`
                }
                size="micro"
                variant="ghost-muted"
                onClick={() => {
                  setDirection((d) => (d === "TB" ? "LR" : "TB"));
                  resetView();
                }}
              >
                {direction === "TB" ? (
                  <>
                    <ArrowDownIcon aria-hidden />
                    <T>Top-down</T>
                  </>
                ) : (
                  <>
                    <ArrowRightIcon aria-hidden />
                    <T>Left-right</T>
                  </>
                )}
              </Button>
            }
            label={gt`Toggle DAG layout orientation`}
          />

          {summary.dag.nodes.length > 1 ? (
            <SharedTooltipTrigger
              render={
                <Button
                  aria-pressed={highlightCriticalPath}
                  size="micro"
                  variant={highlightCriticalPath ? "secondary" : "ghost-muted"}
                  onClick={() => setHighlightCriticalPath((current) => !current)}
                >
                  <RouteIcon aria-hidden />
                  <T>Critical path</T>
                  {highlightCriticalPath ? (
                    <span className="font-mono text-4xs text-muted-foreground tabular-nums">
                      {formatCompactDuration(summary.dag.criticalPathMs)}
                    </span>
                  ) : null}
                </Button>
              }
              label={gt`Highlight the longest execution chain dominating wall time`}
            />
          ) : null}

          {summary.dag.fileHandoffCount > 0 ? (
            <SharedTooltipTrigger
              render={
                <Button
                  aria-pressed={showFileHandoffs}
                  size="micro"
                  variant={showFileHandoffs ? "secondary" : "ghost-muted"}
                  onClick={() => setShowFileHandoffs((current) => !current)}
                >
                  <ArrowRightLeftIcon aria-hidden />
                  <T>
                    File flow (<Var>{summary.dag.fileHandoffCount}</Var>)
                  </T>
                </Button>
              }
              label={gt`Show files edited by one agent and subsequently read or edited by another`}
            />
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            aria-label={gt`Zoom out`}
            size="icon-micro"
            variant="ghost-muted"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => adjustZoom(-0.15)}
          >
            <MinusIcon aria-hidden />
          </Button>
          <span className="min-w-9 text-center font-mono text-3xs text-muted-foreground tabular-nums">
            {Math.round(zoom * 100)}%
          </span>
          <Button
            aria-label={gt`Zoom in`}
            size="icon-micro"
            variant="ghost-muted"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => adjustZoom(0.15)}
          >
            <PlusIcon aria-hidden />
          </Button>
          <SharedTooltipTrigger
            render={
              <Button
                aria-label={gt`Fit graph to view`}
                size="icon-micro"
                variant="ghost-muted"
                onClick={resetView}
              >
                <Maximize2Icon aria-hidden />
              </Button>
            }
            label={gt`Fit graph to view`}
          />
        </div>
      </div>

      {/* Interactive Pan/Zoom DAG Canvas */}
      <div
        ref={viewportRef}
        data-testid="trace-dag-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={(event) => {
          const target = event.target as HTMLElement | null;
          if (target?.closest("[data-dag-node]") || target?.closest("button")) return;
          resetView();
        }}
        onWheel={handleWheel}
        style={{
          backgroundImage:
            "radial-gradient(color-mix(in srgb, var(--border) 70%, transparent) 1px, transparent 1px)",
          backgroundSize: "18px 18px",
        }}
        className={cn(
          "relative min-h-0 flex-1 overflow-hidden select-none",
          dragging ? "cursor-grabbing" : "cursor-grab",
        )}
      >
        <div
          style={{
            width: Math.max(1, layout.width),
            height: Math.max(1, layout.height),
            transform: `translate3d(${effectivePan.x}px, ${effectivePan.y}px, 0) scale(${zoom})`,
            transformOrigin: "0 0",
          }}
          className="relative"
        >
          {/* Vector Edge Layer */}
          <svg
            aria-hidden
            width={Math.max(1, layout.width)}
            height={Math.max(1, layout.height)}
            viewBox={`0 0 ${Math.max(1, layout.width)} ${Math.max(1, layout.height)}`}
            className="pointer-events-none absolute inset-0 overflow-visible"
          >
            <defs>
              <marker
                id="dag-arrow-default"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 7 4 L 0 7 z" className="fill-border" />
              </marker>
              <marker
                id="dag-arrow-active"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 7 4 L 0 7 z" className="fill-info" />
              </marker>
              <marker
                id="dag-arrow-critical"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 7 4 L 0 7 z" className="fill-primary" />
              </marker>
              <marker
                id="dag-arrow-phase"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 7 4 L 0 7 z" className="fill-trace-subagent-foreground/75" />
              </marker>
              <marker
                id="dag-arrow-file"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 7 4 L 0 7 z" className="fill-warning-foreground/85" />
              </marker>
            </defs>
            {layout.edges.map(renderEdge)}
          </svg>

          {/* Interactive HTML Node Layer */}
          {layout.nodes.map(renderNodeCard)}
        </div>

        {/* Floating hint when only root exists */}
        {summary.dag.nodes.length === 1 ? (
          <div className="pointer-events-none absolute right-3 bottom-2.5 left-3 flex justify-center">
            <span className="rounded-md border border-border/60 bg-background/90 px-2.5 py-1 text-3xs text-muted-foreground shadow-xs">
              <T>Subagents and workflow phases spawned by this thread will branch out here.</T>
            </span>
          </div>
        ) : null}
      </div>

      {/* Shared Agent Detail Inspector */}
      {selectedAgent !== null ? (
        <TraceAgentInspector
          key={selectedAgent.id}
          agent={selectedAgent}
          onClose={() => onSelectAgentId(null)}
          onSelectItem={props.onClickTaskItem}
          onSelectMark={props.onClickMark}
          onOpenThread={props.onOpenSubagentThread}
        />
      ) : null}
    </div>
  );
}
