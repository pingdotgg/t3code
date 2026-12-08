import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import {
  dependencyNeighborhood,
  resolveIssueWorkflowStage,
  unresolvedOpenQuestions,
  wouldCreateDependencyCycle,
  type IssueDependencyGraph,
  type IssueGraphEdge,
  type IssueGraphNode,
} from "@t3tools/shared/issuePlanning";
import {
  ArrowUpRightIcon,
  CircleHelpIcon,
  Link2OffIcon,
  ListChecksIcon,
  LockIcon,
  Maximize2Icon,
  MinusIcon,
  PlusIcon,
  RouteIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { T, part, plural, useGT, useMessages } from "gt-react";
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { cn } from "~/lib/utils";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { boardEntryId } from "./IssueBoardView";
import type { IssueRowTarget } from "./IssueRow";
import { issueReadinessPresentation, issueStagePresentation } from "./issueWorkflowPresentation";

const NODE_W = 244;
const NODE_H = 104;
const COL_GAP = 84;
const ROW_GAP = 20;
const PAD_X = 36;
const PAD_Y = 48;
const STANDALONE_COLS = 3;
const STANDALONE_GAP_Y = 56;

interface NodePosition {
  readonly x: number;
  readonly y: number;
}

interface ComputedLayout {
  readonly positions: ReadonlyMap<string, NodePosition>;
  readonly waveHeaders: ReadonlyArray<{ readonly layer: number; readonly x: number }>;
  readonly standaloneHeaderY: number | null;
  readonly width: number;
  readonly height: number;
}

function computeDagLayout(
  entries: ReadonlyArray<EnvironmentIssueEntry>,
  graph: IssueDependencyGraph,
): ComputedLayout {
  const connected = new Set<string>();
  for (const edge of graph.edges) {
    connected.add(edge.from);
    connected.add(edge.to);
  }

  const entryById = new Map(entries.map((entry) => [boardEntryId(entry), entry] as const));
  const sortNodes = (a: IssueGraphNode, b: IssueGraphNode) => {
    if (a.critical !== b.critical) return a.critical ? -1 : 1;
    if (a.unlocks !== b.unlocks) return b.unlocks - a.unlocks;
    const aDone = a.readiness === "done" ? 1 : 0;
    const bDone = b.readiness === "done" ? 1 : 0;
    if (aDone !== bDone) return aDone - bDone;
    const aKey = entryById.get(a.id)?.displayKey ?? a.id;
    const bKey = entryById.get(b.id)?.displayKey ?? b.id;
    return aKey.localeCompare(bKey, undefined, { numeric: true });
  };

  const positions = new Map<string, NodePosition>();
  const linked = graph.nodes.filter((node) => connected.has(node.id));
  const standalone = graph.nodes.filter((node) => !connected.has(node.id)).toSorted(sortNodes);

  const byLayer = new Map<number, Array<IssueGraphNode>>();
  for (const node of linked) {
    const bucket = byLayer.get(node.layer);
    if (bucket) bucket.push(node);
    else byLayer.set(node.layer, [node]);
  }
  const layers = [...byLayer.keys()].toSorted((a, b) => a - b);
  const waveHeaders: Array<{ readonly layer: number; readonly x: number }> = [];

  const predsByTo = new Map<string, Array<string>>();
  for (const edge of graph.edges) {
    const list = predsByTo.get(edge.to);
    if (list) list.push(edge.from);
    else predsByTo.set(edge.to, [edge.from]);
  }

  let linkedBottom = PAD_Y;
  let maxX = PAD_X + NODE_W;
  const rowIndexById = new Map<string, number>();

  layers.forEach((layerNumber, colIdx) => {
    const rawNodes = byLayer.get(layerNumber) ?? [];
    const colNodes =
      colIdx === 0
        ? rawNodes.toSorted(sortNodes)
        : rawNodes.toSorted((a, b) => {
            if (a.critical !== b.critical) return a.critical ? -1 : 1;
            const centerOf = (id: string) => {
              const preds = (predsByTo.get(id) ?? [])
                .map((predId) => rowIndexById.get(predId))
                .filter((row): row is number => row !== undefined);
              if (preds.length === 0) return Number.POSITIVE_INFINITY;
              return preds.reduce((sum, row) => sum + row, 0) / preds.length;
            };
            const diff = centerOf(a.id) - centerOf(b.id);
            if (Math.abs(diff) > 0.001) return diff;
            return sortNodes(a, b);
          });
    const x = PAD_X + colIdx * (NODE_W + COL_GAP);
    waveHeaders.push({ layer: colIdx + 1, x });
    colNodes.forEach((node, rowIdx) => {
      rowIndexById.set(node.id, rowIdx);
      const y = PAD_Y + rowIdx * (NODE_H + ROW_GAP);
      positions.set(node.id, { x, y });
      linkedBottom = Math.max(linkedBottom, y + NODE_H);
      maxX = Math.max(maxX, x + NODE_W);
    });
  });

  let standaloneHeaderY: number | null = null;
  let totalHeight = linkedBottom + PAD_Y;

  if (standalone.length > 0) {
    const startY = linked.length > 0 ? linkedBottom + STANDALONE_GAP_Y : PAD_Y;
    standaloneHeaderY = linked.length > 0 ? startY - 26 : null;
    const cols = Math.max(STANDALONE_COLS, Math.min(4, layers.length || STANDALONE_COLS));
    standalone.forEach((node, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      const x = PAD_X + col * (NODE_W + 28);
      const y = startY + row * (NODE_H + ROW_GAP);
      positions.set(node.id, { x, y });
      maxX = Math.max(maxX, x + NODE_W);
      totalHeight = Math.max(totalHeight, y + NODE_H + PAD_Y);
    });
  }

  return {
    positions,
    waveHeaders,
    standaloneHeaderY,
    width: Math.max(760, maxX + PAD_X),
    height: Math.max(380, totalHeight),
  };
}

function shortScopeName(scope: string): string {
  const tail = scope.split("/").at(-1);
  return tail && tail.length > 0 ? tail : scope;
}

function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(44, Math.abs(x2 - x1) * 0.45);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function edgeKey(edge: Pick<IssueGraphEdge, "from" | "to">): string {
  return `${edge.from}->${edge.to}`;
}

export function IssueGraphView({
  entries,
  graph,
  selectedId,
  showScope,
  busyDependency,
  onSelect,
  onIntent,
  onAddDependency,
  onRemoveDependency,
}: {
  entries: ReadonlyArray<EnvironmentIssueEntry>;
  graph: IssueDependencyGraph;
  selectedId: string | null;
  showScope: boolean;
  busyDependency: boolean;
  onSelect: (entry: IssueRowTarget) => void;
  onIntent?: (entry: IssueRowTarget | null) => void;
  onAddDependency: (blocker: EnvironmentIssueEntry, blocked: EnvironmentIssueEntry) => void;
  onRemoveDependency: (blocker: EnvironmentIssueEntry, blocked: EnvironmentIssueEntry) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const viewportRef = useRef<HTMLDivElement>(null);

  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [panDrag, setPanDrag] = useState<{
    readonly startX: number;
    readonly startY: number;
    readonly originX: number;
    readonly originY: number;
  } | null>(null);
  const [connecting, setConnecting] = useState<{
    readonly fromId: string;
    readonly cursorX: number;
    readonly cursorY: number;
    readonly overId: string | null;
  } | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null);

  const entryById = new Map(entries.map((entry) => [boardEntryId(entry), entry] as const));
  const layout = computeDagLayout(entries, graph);

  const hoveredHood = hoveredId ? dependencyNeighborhood(graph, hoveredId) : null;
  const focusOf = (id: string): "none" | "self" | "up" | "down" | "dim" => {
    if (!hoveredId || !hoveredHood) return "none";
    if (id === hoveredId) return "self";
    if (hoveredHood.up.has(id)) return "up";
    if (hoveredHood.down.has(id)) return "down";
    return "dim";
  };

  const toCanvasPoint = (clientX: number, clientY: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left - pan.x) / zoom,
      y: (clientY - rect.top - pan.y) / zoom,
    };
  };

  const canConnect = (fromId: string, toId: string): boolean => {
    if (fromId === toId) return false;
    if (graph.edges.some((edge) => edge.from === fromId && edge.to === toId)) return false;
    return !wouldCreateDependencyCycle(graph, fromId, toId);
  };

  const handleViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("[data-graph-interactive]")) return;
    setSelectedEdgeKey(null);
    event.currentTarget.setPointerCapture(event.pointerId);
    setPanDrag({
      startX: event.clientX,
      startY: event.clientY,
      originX: pan.x,
      originY: pan.y,
    });
  };

  const handleViewportPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (connecting) {
      const point = toCanvasPoint(event.clientX, event.clientY);
      setConnecting((prev) => (prev ? { ...prev, cursorX: point.x, cursorY: point.y } : null));
      return;
    }
    if (!panDrag) return;
    setPan({
      x: panDrag.originX + (event.clientX - panDrag.startX),
      y: panDrag.originY + (event.clientY - panDrag.startY),
    });
  };

  const handleViewportPointerUp = () => {
    if (connecting) {
      if (connecting.overId && canConnect(connecting.fromId, connecting.overId)) {
        const blocker = entryById.get(connecting.fromId);
        const blocked = entryById.get(connecting.overId);
        if (blocker && blocked) onAddDependency(blocker, blocked);
      }
      setConnecting(null);
    }
    setPanDrag(null);
  };

  const startConnect = (event: ReactPointerEvent<HTMLButtonElement>, fromId: string) => {
    if (busyDependency) return;
    event.stopPropagation();
    event.preventDefault();
    const point = toCanvasPoint(event.clientX, event.clientY);
    setSelectedEdgeKey(null);
    setConnecting({ fromId, cursorX: point.x, cursorY: point.y, overId: null });
  };

  const selectedEdge =
    selectedEdgeKey === null
      ? null
      : (graph.edges.find((edge) => edgeKey(edge) === selectedEdgeKey) ?? null);
  const selectedEdgeFrom = selectedEdge ? entryById.get(selectedEdge.from) : undefined;
  const selectedEdgeTo = selectedEdge ? entryById.get(selectedEdge.to) : undefined;
  const selectedEdgeFromPos = selectedEdge ? layout.positions.get(selectedEdge.from) : undefined;
  const selectedEdgeToPos = selectedEdge ? layout.positions.get(selectedEdge.to) : undefined;
  const selectedEdgeMid =
    selectedEdgeFromPos && selectedEdgeToPos
      ? {
          x: (selectedEdgeFromPos.x + NODE_W + selectedEdgeToPos.x) / 2,
          y: (selectedEdgeFromPos.y + NODE_H / 2 + selectedEdgeToPos.y + NODE_H / 2) / 2,
        }
      : null;

  const connectingFromPos = connecting ? layout.positions.get(connecting.fromId) : undefined;
  const connectingPreview =
    connecting && connectingFromPos
      ? {
          path: bezierPath(
            connectingFromPos.x + NODE_W,
            connectingFromPos.y + NODE_H / 2,
            connecting.cursorX,
            connecting.cursorY,
          ),
          valid:
            connecting.overId === null ? true : canConnect(connecting.fromId, connecting.overId),
        }
      : null;

  const adjustZoom = (delta: number) => {
    setZoom((prev) => Math.min(1.5, Math.max(0.55, Number((prev + delta).toFixed(2)))));
  };

  const resetView = () => {
    setPan({ x: 0, y: 0 });
    setZoom(1);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-success" />
            <T context="issue readiness">Ready</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-primary" />
            <T context="issue readiness">Active</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-destructive" />
            <T context="issue readiness">Blocked</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <RouteIcon aria-hidden className="size-3.5 text-warning" />
            <T>Critical path</T>
          </span>
          {graph.cycles.length > 0 ? (
            <Badge variant="error" size="sm">
              <TriangleAlertIcon aria-hidden className="size-3" />
              <T>Cycle detected</T>
            </Badge>
          ) : null}
        </div>
        <span>
          <T>Drag a card's right dot onto another card to add a dependency.</T>
        </span>
      </div>

      <div className="relative flex min-h-0 flex-1 overflow-hidden rounded-xl border border-border/70 bg-muted/15">
        <div
          ref={viewportRef}
          data-graph-viewport
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onPointerCancel={handleViewportPointerUp}
          onWheel={(event) => {
            if (event.ctrlKey || event.metaKey) {
              event.preventDefault();
              adjustZoom(event.deltaY < 0 ? 0.1 : -0.1);
            }
          }}
          className={cn(
            "relative min-h-0 flex-1 overflow-auto select-none",
            panDrag ? "cursor-grabbing" : "cursor-grab",
          )}
        >
          <div
            className="relative origin-top-left"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            }}
          >
            {layout.waveHeaders.map((wave) => (
              <div
                key={wave.layer}
                className="pointer-events-none absolute top-3 text-2xs font-medium tracking-wide text-muted-foreground uppercase"
                style={{ left: wave.x }}
              >
                {gt`Wave ${{ n: wave.layer }}`}
              </div>
            ))}

            {layout.standaloneHeaderY !== null ? (
              <div
                className="pointer-events-none absolute text-2xs font-medium tracking-wide text-muted-foreground uppercase"
                style={{ left: PAD_X, top: layout.standaloneHeaderY }}
              >
                <T>Unlinked ideas and tasks</T>
              </div>
            ) : null}

            <svg
              width={layout.width}
              height={layout.height}
              className="pointer-events-none absolute inset-0 overflow-visible"
              aria-hidden
            >
              <defs>
                <marker
                  id="t3-dep-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="fill-foreground/55" />
                </marker>
                <marker
                  id="t3-dep-arrow-muted"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="fill-muted-foreground/45" />
                </marker>
                <marker
                  id="t3-dep-arrow-critical"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="fill-warning" />
                </marker>
                <marker
                  id="t3-dep-arrow-selected"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="fill-destructive" />
                </marker>
              </defs>

              {graph.edges.map((edge) => {
                const fromPos = layout.positions.get(edge.from);
                const toPos = layout.positions.get(edge.to);
                if (!fromPos || !toPos) return null;
                const x1 = fromPos.x + NODE_W;
                const y1 = fromPos.y + NODE_H / 2;
                const x2 = toPos.x;
                const y2 = toPos.y + NODE_H / 2;
                const path = bezierPath(x1, y1, x2, y2);
                const key = edgeKey(edge);
                const isSelected = selectedEdgeKey === key;
                const isHighlighted =
                  hoveredId !== null &&
                  (edge.from === hoveredId ||
                    edge.to === hoveredId ||
                    (hoveredHood?.up.has(edge.from) &&
                      (edge.to === hoveredId || hoveredHood.up.has(edge.to))) ||
                    (hoveredHood?.down.has(edge.to) &&
                      (edge.from === hoveredId || hoveredHood.down.has(edge.from))));
                const isDimmed = hoveredId !== null && !isHighlighted && !isSelected;
                const markerId = isSelected
                  ? "t3-dep-arrow-selected"
                  : edge.critical
                    ? "t3-dep-arrow-critical"
                    : edge.active
                      ? "t3-dep-arrow"
                      : "t3-dep-arrow-muted";

                return (
                  <g
                    key={key}
                    data-graph-interactive
                    className={cn(
                      "pointer-events-auto cursor-pointer transition-opacity",
                      isSelected
                        ? "text-destructive"
                        : edge.critical
                          ? "text-warning"
                          : edge.active
                            ? "text-foreground/55"
                            : "text-muted-foreground/45",
                      isDimmed && "opacity-20",
                    )}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedEdgeKey((current) => (current === key ? null : key));
                    }}
                  >
                    <path d={path} fill="none" stroke="transparent" strokeWidth={14} />
                    <path
                      d={path}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={isSelected || edge.critical || isHighlighted ? 2.25 : 1.5}
                      strokeDasharray={edge.active ? undefined : "5 4"}
                      markerEnd={`url(#${markerId})`}
                    />
                  </g>
                );
              })}

              {connectingPreview ? (
                <path
                  d={connectingPreview.path}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  className={connectingPreview.valid ? "text-primary" : "text-destructive"}
                />
              ) : null}
            </svg>

            {selectedEdge && selectedEdgeFrom && selectedEdgeTo && selectedEdgeMid ? (
              <div
                data-graph-interactive
                className="absolute z-20 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2 rounded-lg border border-border bg-popover px-2.5 py-1.5 text-xs shadow-md"
                style={{ left: selectedEdgeMid.x, top: selectedEdgeMid.y }}
              >
                <span className="font-mono text-foreground">
                  {selectedEdgeFrom.displayKey} → {selectedEdgeTo.displayKey}
                </span>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={busyDependency}
                  onClick={() => {
                    setSelectedEdgeKey(null);
                    onRemoveDependency(selectedEdgeFrom, selectedEdgeTo);
                  }}
                >
                  <Link2OffIcon aria-hidden className="size-3" />
                  <T>Remove</T>
                </Button>
              </div>
            ) : null}

            {graph.nodes.map((node) => {
              const entry = entryById.get(node.id);
              const pos = layout.positions.get(node.id);
              if (!entry || !pos) return null;
              const stage = resolveIssueWorkflowStage(entry);
              const stageMeta = issueStagePresentation(stage, resolve);
              const readiness = issueReadinessPresentation(node.readiness, resolve);
              const openQuestions = unresolvedOpenQuestions(entry.plan);
              const tasksTotal = entry.plan?.tasksTotal ?? 0;
              const tasksDone = entry.plan?.tasksDone ?? 0;
              const focus = focusOf(node.id);
              const selected = selectedId === node.id;
              const connectState =
                connecting === null
                  ? null
                  : connecting.fromId === node.id
                    ? "from"
                    : canConnect(connecting.fromId, node.id)
                      ? connecting.overId === node.id
                        ? "valid-hover"
                        : "valid"
                      : connecting.overId === node.id
                        ? "invalid-hover"
                        : "invalid";

              return (
                <div
                  key={node.id}
                  data-graph-interactive
                  data-graph-node={entry.displayKey}
                  style={{ left: pos.x, top: pos.y, width: NODE_W, height: NODE_H }}
                  onPointerEnter={() => {
                    if (connecting && connecting.fromId !== node.id) {
                      setConnecting((prev) => (prev ? { ...prev, overId: node.id } : null));
                    } else {
                      setHoveredId(node.id);
                      onIntent?.(entry);
                    }
                  }}
                  onPointerLeave={() => {
                    if (connecting && connecting.overId === node.id) {
                      setConnecting((prev) => (prev ? { ...prev, overId: null } : null));
                    }
                    setHoveredId((cur) => (cur === node.id ? null : cur));
                    onIntent?.(null);
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!connecting) onSelect(entry);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(entry);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  className={cn(
                    "group absolute flex cursor-pointer flex-col justify-between rounded-lg border bg-card p-2.5 text-left shadow-xs transition-all outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    selected
                      ? "border-primary/70 ring-1 ring-inset ring-primary/30"
                      : connectState === "valid-hover"
                        ? "border-success ring-2 ring-inset ring-success/35"
                        : connectState === "invalid-hover"
                          ? "border-destructive ring-2 ring-inset ring-destructive/35"
                          : node.critical
                            ? "border-warning/65"
                            : "border-border/80 hover:border-border",
                    (focus === "dim" || connectState === "invalid") && "opacity-40",
                    node.readiness === "done" && "opacity-70",
                  )}
                >
                  <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                    <SharedTooltipTrigger
                      render={
                        <span
                          aria-label={readiness.label}
                          className={cn("size-2 shrink-0 rounded-full", readiness.dotClassName)}
                        />
                      }
                      label={readiness.label}
                    />
                    <span className="shrink-0 font-mono font-medium text-foreground">
                      {entry.displayKey}
                    </span>
                    <stageMeta.Icon
                      aria-hidden
                      className={cn("size-3 shrink-0", stageMeta.toneClassName)}
                    />
                    <span className="shrink-0 font-medium text-muted-foreground">
                      {stageMeta.label}
                    </span>
                    <span className="flex-1" />
                    {node.critical ? (
                      <RouteIcon aria-hidden className="size-3 shrink-0 text-warning" />
                    ) : null}
                    {node.unlocks > 0 ? (
                      <span className="inline-flex shrink-0 items-center gap-0.5 font-medium tabular-nums">
                        <ArrowUpRightIcon aria-hidden className="size-3" />
                        {node.unlocks}
                      </span>
                    ) : null}
                  </div>

                  <div className="line-clamp-2 text-xs font-medium leading-snug text-foreground">
                    {entry.title}
                  </div>

                  <div className="flex items-center gap-1.5 text-2xs">
                    {openQuestions > 0 ? (
                      <Badge variant="warning" size="sm">
                        <CircleHelpIcon aria-hidden className="size-2.5" />
                        <span>
                          {gt`${plural(
                            { count: openQuestions },
                            {
                              one: part`${{ count: openQuestions }} question`,
                              other: part`${{ count: openQuestions }} questions`,
                            },
                          )}`}
                        </span>
                      </Badge>
                    ) : null}
                    {tasksTotal > 0 ? (
                      <Badge variant={tasksDone === tasksTotal ? "success" : "secondary"} size="sm">
                        <ListChecksIcon aria-hidden className="size-2.5" />
                        <span className="tabular-nums">
                          {tasksDone}/{tasksTotal}
                        </span>
                      </Badge>
                    ) : null}
                    {node.openBlockerIds.length > 0 ? (
                      <Badge variant="error" size="sm">
                        <LockIcon aria-hidden className="size-2.5" />
                        <span className="tabular-nums">{node.openBlockerIds.length}</span>
                      </Badge>
                    ) : null}
                    {showScope ? (
                      <span className="ml-auto min-w-0 truncate text-muted-foreground/70">
                        {shortScopeName(entry.scope)}
                      </span>
                    ) : null}
                  </div>

                  <SharedTooltipTrigger
                    render={
                      <button
                        type="button"
                        data-connect-handle
                        aria-label={gt`Drag from ${{ key: entry.displayKey }} to add a dependency`}
                        onPointerDown={(event) => startConnect(event, node.id)}
                        onClick={(event) => event.stopPropagation()}
                        className={cn(
                          "absolute -right-2 top-1/2 flex size-4 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-xs transition-opacity hover:border-primary hover:bg-primary hover:text-primary-foreground",
                          connecting?.fromId === node.id
                            ? "border-primary bg-primary text-primary-foreground opacity-100"
                            : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                        )}
                      >
                        <PlusIcon aria-hidden className="size-2.5" />
                      </button>
                    }
                    label={gt`Drag onto another issue to mark it blocked by ${{ key: entry.displayKey }}`}
                  />
                </div>
              );
            })}
          </div>
        </div>

        <div
          data-graph-interactive
          className="absolute right-3 bottom-3 z-20 inline-flex items-center gap-1 rounded-lg border border-border/80 bg-popover/95 p-1 shadow-sm backdrop-blur-xs"
        >
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Zoom out`}
            onClick={() => adjustZoom(-0.15)}
          >
            <MinusIcon aria-hidden className="size-3.5" />
          </Button>
          <span className="min-w-10 text-center text-xs font-medium text-muted-foreground tabular-nums">
            {Math.round(zoom * 100)}%
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Zoom in`}
            onClick={() => adjustZoom(0.15)}
          >
            <PlusIcon aria-hidden className="size-3.5" />
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label={gt`Reset view`} onClick={resetView}>
            <Maximize2Icon aria-hidden className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}
