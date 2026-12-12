import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { Maximize2Icon, MaximizeIcon, MinusIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { type PointerEvent, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useForkBotsEnvironmentId, useForkBotsQuery } from "~/state/forkBots";
import { environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BotAsksBadge, BotTodosBadge, ForkBotIcon } from "../Sidebar.forkBots";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Spinner } from "../ui/spinner";
import {
  type FleetViewTransform,
  fitFleetLayout,
  fleetCanvasHeight,
  zoomFleetView,
} from "./environmentsMap.logic";
import {
  type BotsMapCluster,
  type BotsMapEdge,
  type BotsMapNode,
  botsMapDepartmentNeighbors,
  botsMapEdgeMidpoint,
  botsMapEdgePath,
  botsMapLeadEdgePath,
  botsMapNeighbors,
  buildBotsMap,
  layoutBotsMap,
} from "./ForkBotsMap.logic";

const CANVAS_HEIGHT = { min: 260, max: 720 };
const BUNDLED_EDGE_THRESHOLD = 40;

/** fork: bots. The fleet as department clusters with lead hierarchy and parsed handoff lanes. */
export function ForkBotsMap(props: {
  readonly environmentId: EnvironmentId | null;
  readonly fullHeight?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const fullHeight = props.fullHeight === true;
  const resolvedEnvironmentId = useForkBotsEnvironmentId(props.environmentId);
  const { pending, data: list } = useForkBotsQuery(resolvedEnvironmentId);
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [held, setHeld] = useState<{ key: string; view: FleetViewTransform } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [department, setDepartment] = useState<string | null>(null);
  const [edgeModeOverride, setEdgeModeOverride] = useState<"bundled" | "all" | null>(null);
  const [showHubs, setShowHubs] = useState(false);
  const [query, setQuery] = useState("");
  const drag = useRef<{ id: number; x: number; y: number; origin: FleetViewTransform } | null>(
    null,
  );
  const markerId = useId();
  const outboundMarkerId = `${markerId}-out`;
  const inboundMarkerId = `${markerId}-in`;

  const bots = list?.bots ?? [];
  // The minute tick is a UTC time with its `Z` cut off.
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const map = buildBotsMap(
    bots,
    shells.filter((thread) => thread.environmentId === resolvedEnvironmentId && thread.botId),
    nowMs,
  );
  const width = measured?.width ?? null;
  const layout = layoutBotsMap(map.clusters, width ?? 720);
  const size =
    measured === null
      ? null
      : fullHeight
        ? measured.height > 0
          ? measured
          : null
        : {
            width: measured.width,
            height: fleetCanvasHeight(layout, measured.width, CANVAS_HEIGHT),
          };
  const layoutKey = `${Math.round(size?.width ?? 0)}x${Math.round(size?.height ?? 0)}:${layout.width}x${layout.height}`;
  const fitted = size === null ? null : fitFleetLayout(layout, size);
  const view = held?.key === layoutKey ? held.view : fitted;

  const zoom = (factor: number, anchor?: { x: number; y: number }) => {
    if (view === null || size === null || fitted === null) return;
    setHeld({
      key: layoutKey,
      view: zoomFleetView(
        view,
        factor,
        anchor ?? { x: size.width / 2, y: size.height / 2 },
        fitted.scale,
      ),
    });
  };

  const onWheel = useEffectEvent((event: WheelEvent) => {
    // Plain scrolling stays the page's; a pinch or Ctrl/Cmd + wheel zooms the map.
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    zoom(Math.exp(-event.deltaY * 0.01), {
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
    });
  });

  const attachCanvas = (element: HTMLDivElement | null) => {
    setCanvas(element);
    if (element !== null) {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0) {
        setMeasured({ width: rect.width, height: rect.height });
      }
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the canvas, and React's wheel listener is passive so it cannot stop the page zooming
  useEffect(() => {
    if (canvas === null) return;
    const stop = observeResize(canvas, ([entry]) => {
      if (entry && entry.contentRect.width > 0) {
        setMeasured({ width: entry.contentRect.width, height: entry.contentRect.height });
      }
    });
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stop();
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [canvas]);

  const frameClass = fullHeight
    ? "flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    : "overflow-clip rounded-xl border border-border/60";

  if (pending && bots.length === 0) {
    return (
      <div
        data-testid="bots-map-loading"
        className={cn(frameClass, "items-center justify-center p-8 text-sm text-muted-foreground")}
      >
        <div className="flex items-center gap-2">
          <Spinner size="xs" />
          <span>{gt`Loading bots map…`}</span>
        </div>
      </div>
    );
  }

  if (list === null || list.directory === null) {
    return (
      <div
        data-testid="bots-map-empty"
        className={cn(
          frameClass,
          "items-center justify-center gap-3 p-8 text-center text-sm text-muted-foreground",
        )}
      >
        <p>{gt`No bots directory is configured on the connected machines yet.`}</p>
        {fullHeight ? (
          <Button size="xs" variant="outline" render={<Link to="/settings/bots" />}>
            {gt`Open bot settings`}
          </Button>
        ) : null}
      </div>
    );
  }

  if (bots.length === 0) {
    return (
      <div
        data-testid="bots-map-empty"
        className={cn(
          frameClass,
          "items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground",
        )}
      >
        <p>{gt`No bot Markdown files were found in ${{ directory: list.directory }}.`}</p>
      </div>
    );
  }

  const activeSelected = selected !== null && map.nodes.has(selected) ? selected : null;
  const activeDepartment =
    department !== null && map.clusters.some((cluster) => cluster.id === department)
      ? department
      : null;
  const edgeMode =
    edgeModeOverride ?? (map.edges.length > BUNDLED_EDGE_THRESHOLD ? "bundled" : "all");
  const isOverview = activeSelected === null && activeDepartment === null;
  const showBundledOverview = isOverview && edgeMode === "bundled" && map.clusterEdges.length > 0;

  const hubNames = map.hubIds.map((id) => map.nodes.get(id)?.bot.name ?? id).join(", ");
  const hubEdgeCount = map.edges.filter((edge) => edge.hub).length;
  const visibleEdges = map.edges.filter((edge) => showHubs || !edge.hub);
  const lit =
    activeSelected !== null
      ? botsMapNeighbors(map.edges, activeSelected)
      : activeDepartment !== null
        ? botsMapDepartmentNeighbors(visibleEdges, map.clusters, activeDepartment)
        : null;

  const needle = query.trim().toLowerCase();
  const matches =
    needle === ""
      ? null
      : new Set(
          [...map.nodes.values()]
            .filter(
              (node) =>
                node.bot.name.toLowerCase().includes(needle) ||
                node.id.toLowerCase().includes(needle) ||
                (node.bot.group?.toLowerCase().includes(needle) ?? false),
            )
            .map((node) => node.id),
        );

  const dimmed = (id: string) =>
    (lit !== null && !lit.nodes.has(id)) || (matches !== null && !matches.has(id));

  const ungroupedLabel = gt({ context: "bots with no group" })`Ungrouped`;
  const clusterPillLabel = (cluster: BotsMapCluster) => {
    const leadName = cluster.leadId === null ? undefined : map.nodes.get(cluster.leadId)?.bot.name;
    return leadName ?? cluster.name ?? ungroupedLabel;
  };
  const clusterHeaderLabel = (cluster: BotsMapCluster) => cluster.name ?? ungroupedLabel;
  const clusterByBotId = new Map<string, string>();
  for (const cluster of map.clusters) {
    for (const memberId of cluster.memberIds) clusterByBotId.set(memberId, cluster.id);
  }

  const focus = activeSelected === null ? undefined : map.nodes.get(activeSelected);
  const focusCluster =
    focus === undefined
      ? undefined
      : map.clusters.find((cluster) => cluster.memberIds.includes(focus.id));
  const focusedDepartmentCluster =
    activeDepartment === null
      ? undefined
      : map.clusters.find((cluster) => cluster.id === activeDepartment);
  const outgoingEdges: ReadonlyArray<BotsMapEdge> =
    focus === undefined ? [] : map.edges.filter((edge) => edge.from === focus.id);
  const incomingEdges: ReadonlyArray<BotsMapEdge> =
    focus === undefined ? [] : map.edges.filter((edge) => edge.to === focus.id);

  const openThread = (node: BotsMapNode<EnvironmentThreadShell>) => {
    if (node.thread === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(node.thread.environmentId, node.thread.id)),
    });
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || view === null || drag.current !== null) return;
    if ((event.target as Element).closest("[data-bots-map-node]")) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: view };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || current.id !== event.pointerId) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (Math.hypot(dx, dy) < 4) return;
    setHeld({
      key: layoutKey,
      view: { ...current.origin, x: current.origin.x + dx, y: current.origin.y + dy },
    });
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || current.id !== event.pointerId) return;
    drag.current = null;
    if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 4) {
      setSelected(null);
      setDepartment(null);
    }
  };

  const edgesToDraw =
    activeSelected !== null
      ? map.edges.filter((edge) => edge.from === activeSelected || edge.to === activeSelected)
      : activeDepartment !== null
        ? visibleEdges.filter((edge) => lit?.edges.has(edge.id) ?? false)
        : showBundledOverview
          ? []
          : visibleEdges;

  const fleetSummary = gt`${plural(
    { bots: bots.length },
    { one: part`${{ bots: bots.length }} bot`, other: part`${{ bots: bots.length }} bots` },
  )} · ${plural(
    { groups: map.clusters.length },
    {
      one: part`${{ groups: map.clusters.length }} group`,
      other: part`${{ groups: map.clusters.length }} groups`,
    },
  )} · ${plural(
    { handoffs: map.edges.length },
    {
      one: part`${{ handoffs: map.edges.length }} handoff`,
      other: part`${{ handoffs: map.edges.length }} handoffs`,
    },
  )}`;

  const leadBadgeLabel = gt({ context: "department lead bot badge" })`Lead`;

  return (
    <div className={frameClass}>
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border/60 bg-background/50 px-3 py-2">
        <div className="w-44 shrink-0">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              size="sm"
              type="text"
              role="searchbox"
              value={query}
              aria-label={gt`Find a bot on the map`}
              placeholder={gt`Find a bot`}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter" && matches !== null) {
                  event.preventDefault();
                  const [first] = matches;
                  if (first !== undefined) setSelected(first);
                } else if (event.key === "Escape" && query !== "") {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                }
              }}
            />
          </InputGroup>
        </div>

        {map.clusters.length > 1 ? (
          <div
            role="group"
            aria-label={gt`Filter by department`}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
          >
            <Button
              size="xs"
              variant={activeDepartment === null && activeSelected === null ? "default" : "outline"}
              aria-pressed={activeDepartment === null && activeSelected === null}
              onClick={() => {
                setDepartment(null);
                setSelected(null);
              }}
            >
              {gt({ context: "department filter, all departments" })`All`}
              <span
                className={cn(
                  "tabular-nums",
                  activeDepartment === null && activeSelected === null
                    ? "opacity-80"
                    : "text-muted-foreground",
                )}
              >
                {bots.length}
              </span>
            </Button>
            {map.clusters.map((cluster) => {
              const active = activeDepartment === cluster.id;
              const leadNode = cluster.leadId === null ? undefined : map.nodes.get(cluster.leadId);
              return (
                <Button
                  key={cluster.id}
                  size="xs"
                  variant={active ? "default" : "outline"}
                  aria-pressed={active}
                  onClick={() => {
                    setSelected(null);
                    setDepartment(active ? null : cluster.id);
                  }}
                >
                  {leadNode === undefined ? null : (
                    <ForkBotIcon
                      bot={leadNode.bot}
                      className={cn("size-3", active && "text-primary-foreground")}
                    />
                  )}
                  <span>{clusterPillLabel(cluster)}</span>
                  <span
                    className={cn("tabular-nums", active ? "opacity-80" : "text-muted-foreground")}
                  >
                    {cluster.memberIds.length}
                  </span>
                </Button>
              );
            })}
          </div>
        ) : null}

        <div className="ms-auto flex shrink-0 flex-wrap items-center gap-1.5">
          {isOverview && map.clusterEdges.length > 0 && map.edges.length > 0 ? (
            <Button
              size="xs"
              variant="outline"
              aria-pressed={edgeMode === "all"}
              onClick={() => setEdgeModeOverride(edgeMode === "bundled" ? "all" : "bundled")}
            >
              {edgeMode === "bundled"
                ? gt({ context: "map edge view toggle" })`Department flows`
                : gt({ context: "map edge view toggle" })`All bot links`}
            </Button>
          ) : null}
          {hubEdgeCount === 0 || (showBundledOverview && isOverview) ? null : (
            <Button
              size="xs"
              variant={showHubs ? "secondary" : "outline"}
              aria-pressed={showHubs}
              onClick={() => setShowHubs((value) => !value)}
            >
              {gt({
                context: "toggle: draws the links most bots have to a shared bot such as Scheduler",
              })`Links to ${{ hubs: hubNames }} (${{ count: hubEdgeCount }})`}
            </Button>
          )}
          {fullHeight ? null : (
            <Button size="xs" variant="outline" render={<Link to="/bots/map" />}>
              <Maximize2Icon aria-hidden />
              {gt`Open full map`}
            </Button>
          )}
        </div>
      </div>

      <div
        ref={attachCanvas}
        data-testid="bots-map"
        className={cn(
          "relative cursor-grab touch-none overflow-clip bg-background/50 select-none active:cursor-grabbing",
          fullHeight && "min-h-0 flex-1",
        )}
        style={
          fullHeight
            ? view === null
              ? undefined
              : {
                  backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
                  backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`,
                  backgroundPosition: `${view.x}px ${view.y}px`,
                }
            : view === null || size === null
              ? { height: CANVAS_HEIGHT.min }
              : {
                  height: size.height,
                  backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
                  backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`,
                  backgroundPosition: `${view.x}px ${view.y}px`,
                }
        }
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onKeyDown={(event) => {
          if (event.key === "+" || event.key === "=") zoom(1.25);
          else if (event.key === "-") zoom(0.8);
          else if (event.key === "0") setHeld(null);
          else if (
            event.key === "Escape" &&
            (activeSelected !== null || activeDepartment !== null)
          ) {
            if (activeSelected !== null) setSelected(null);
            else setDepartment(null);
          } else return;
          event.preventDefault();
        }}
      >
        {view === null ? null : (
          <div
            className="absolute top-0 left-0 origin-top-left"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            }}
          >
            {map.clusters.map((cluster) => {
              const rect = layout.clusters.get(cluster.id);
              if (rect === undefined) return null;
              const clusterFocused =
                activeDepartment === cluster.id ||
                (activeSelected !== null && cluster.memberIds.includes(activeSelected));
              const clusterDimmed =
                lit !== null && !cluster.memberIds.some((memberId) => lit.nodes.has(memberId));
              return (
                <div
                  key={cluster.id}
                  style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
                  className={cn(
                    "absolute rounded-xl border bg-foreground/3 px-3 pt-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase transition-opacity duration-150",
                    clusterFocused ? "border-primary/45 bg-primary/4" : "border-border/70",
                    clusterDimmed && "opacity-35",
                  )}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <span>{clusterHeaderLabel(cluster)}</span>
                    <span className="font-normal opacity-70 tabular-nums">
                      · {cluster.memberIds.length}
                    </span>
                  </span>
                </div>
              );
            })}

            <svg
              aria-hidden
              width={layout.width}
              height={layout.height}
              className="pointer-events-none absolute top-0 left-0 overflow-visible text-muted-foreground"
            >
              <defs>
                <marker
                  id={markerId}
                  viewBox="0 0 6 6"
                  refX="5"
                  refY="3"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto"
                >
                  <path d="M0 0L6 3L0 6Z" fill="currentColor" />
                </marker>
                <marker
                  id={outboundMarkerId}
                  viewBox="0 0 6 6"
                  refX="5"
                  refY="3"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto"
                  className="text-primary"
                >
                  <path d="M0 0L6 3L0 6Z" fill="currentColor" />
                </marker>
                <marker
                  id={inboundMarkerId}
                  viewBox="0 0 6 6"
                  refX="5"
                  refY="3"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto"
                  className="text-success-foreground"
                >
                  <path d="M0 0L6 3L0 6Z" fill="currentColor" />
                </marker>
              </defs>

              {map.clusters.flatMap((cluster) => {
                if (cluster.leadId === null) return [];
                const leadRect = layout.nodes.get(cluster.leadId);
                if (leadRect === undefined) return [];
                const emphasized =
                  activeDepartment === cluster.id || activeSelected === cluster.leadId;
                return cluster.memberIds
                  .filter((memberId) => memberId !== cluster.leadId)
                  .map((memberId) => {
                    const memberRect = layout.nodes.get(memberId);
                    if (memberRect === undefined) return null;
                    return (
                      <path
                        key={`lead:${cluster.leadId}>${memberId}`}
                        d={botsMapLeadEdgePath(leadRect, memberRect)}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={1.1}
                        className={cn(
                          "transition-opacity duration-150",
                          emphasized ? "opacity-45" : lit !== null ? "opacity-10" : "opacity-20",
                        )}
                      />
                    );
                  });
              })}

              {showBundledOverview
                ? map.clusterEdges.map((edge) => {
                    const fromBox = layout.clusters.get(edge.fromClusterId);
                    const toBox = layout.clusters.get(edge.toClusterId);
                    if (fromBox === undefined || toBox === undefined) return null;
                    return (
                      <path
                        key={edge.id}
                        d={botsMapEdgePath(fromBox, toBox)}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={Math.min(3, 1 + Math.log2(edge.count))}
                        markerEnd={`url(#${markerId})`}
                        className="opacity-25 transition-opacity duration-150"
                      />
                    );
                  })
                : edgesToDraw.map((edge) => {
                    const from = layout.nodes.get(edge.from);
                    const to = layout.nodes.get(edge.to);
                    if (from === undefined || to === undefined) return null;
                    if (activeSelected !== null) {
                      const isOutgoing = edge.from === activeSelected;
                      return (
                        <path
                          key={edge.id}
                          d={botsMapEdgePath(from, to)}
                          fill="none"
                          stroke="currentColor"
                          markerEnd={`url(#${isOutgoing ? outboundMarkerId : inboundMarkerId})`}
                          strokeDasharray={edge.hub ? "2 3" : undefined}
                          className={cn(
                            "opacity-90 transition-opacity duration-150 [stroke-width:1.75]",
                            isOutgoing ? "text-primary" : "text-success-foreground",
                          )}
                        />
                      );
                    }
                    if (activeDepartment !== null) {
                      const crossDepartment =
                        clusterByBotId.get(edge.from) !== clusterByBotId.get(edge.to);
                      return (
                        <path
                          key={edge.id}
                          d={botsMapEdgePath(from, to)}
                          fill="none"
                          stroke="currentColor"
                          markerEnd={`url(#${markerId})`}
                          strokeDasharray={edge.hub ? "2 3" : undefined}
                          className={cn(
                            "transition-opacity duration-150",
                            crossDepartment
                              ? "text-foreground opacity-75 [stroke-width:1.5]"
                              : "opacity-35 [stroke-width:1.2]",
                          )}
                        />
                      );
                    }
                    return (
                      <path
                        key={edge.id}
                        d={botsMapEdgePath(from, to)}
                        fill="none"
                        stroke="currentColor"
                        markerEnd={`url(#${markerId})`}
                        strokeDasharray={edge.hub ? "2 3" : undefined}
                        className={cn(
                          "transition-opacity duration-150",
                          edge.hub ? "opacity-20" : "opacity-35",
                        )}
                      />
                    );
                  })}
            </svg>

            {showBundledOverview
              ? map.clusterEdges.map((edge) => {
                  const fromBox = layout.clusters.get(edge.fromClusterId);
                  const toBox = layout.clusters.get(edge.toClusterId);
                  if (fromBox === undefined || toBox === undefined) return null;
                  const mid = botsMapEdgeMidpoint(fromBox, toBox);
                  return (
                    <span
                      key={`pill:${edge.id}`}
                      aria-hidden
                      style={{ left: mid.x, top: mid.y }}
                      className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border border-border/70 bg-card/90 px-1.5 py-px text-2xs font-medium text-muted-foreground tabular-nums shadow-xs/5"
                    >
                      {edge.count}
                    </span>
                  );
                })
              : null}

            {[...map.nodes.values()].map((node) => {
              const rect = layout.nodes.get(node.id);
              if (rect === undefined) return null;
              const lead = map.clusters.some((cluster) => cluster.leadId === node.id);
              return (
                <button
                  key={node.id}
                  type="button"
                  data-bots-map-node={node.id}
                  aria-pressed={activeSelected === node.id}
                  aria-label={node.bot.name}
                  style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
                  onClick={() => setSelected(activeSelected === node.id ? null : node.id)}
                  onDoubleClick={() => openThread(node)}
                  className={cn(
                    "absolute flex cursor-pointer items-center gap-2 rounded-lg border bg-card px-2.5 text-left outline-none transition-opacity duration-150 hover:border-foreground/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-inset",
                    lead ? "border-foreground/45" : "border-foreground/20",
                    dimmed(node.id) && "opacity-25",
                  )}
                >
                  <ForkBotIcon bot={node.bot} className="size-4" />
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1">
                      <span
                        className={cn(
                          "min-w-0 truncate text-xs leading-4 text-foreground",
                          lead ? "font-semibold" : "font-medium",
                        )}
                      >
                        {node.bot.name}
                      </span>
                      {lead ? (
                        <span className="shrink-0 rounded bg-foreground/8 px-1 py-px text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                          {leadBadgeLabel}
                        </span>
                      ) : null}
                    </span>
                    <span className="flex items-center gap-1 truncate text-2xs leading-4 text-muted-foreground">
                      {node.running ? (
                        <>
                          <Spinner size="xs" tone="muted" />
                          {gt({ context: "a bot's run is in progress" })`Running`}
                        </>
                      ) : node.status !== null ? (
                        <span className="truncate">{node.status}</span>
                      ) : node.lastRunAt !== null ? (
                        <RelativeTimeLabel timestamp={node.lastRunAt} />
                      ) : node.thread === null ? (
                        gt({ context: "a bot file no thread is using" })`No thread`
                      ) : (
                        gt`No runs yet`
                      )}
                    </span>
                  </span>
                  <BotAsksBadge count={node.count} due={node.due} />
                  <BotTodosBadge count={node.owed} asks={node.count} due={node.due} />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t border-border/60 bg-background/50 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
            role="status"
          >
            {focus !== undefined ? (
              <>
                <ForkBotIcon bot={focus.bot} className="size-4" />
                <span className="font-medium text-foreground">{focus.bot.name}</span>
                {focusCluster?.name ? (
                  <span className="rounded bg-foreground/8 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    {focusCluster.leadId === focus.id
                      ? gt`${{ group: focusCluster.name }} lead`
                      : focusCluster.name}
                  </span>
                ) : null}
                {focus.status === null ? null : (
                  <span className="truncate text-foreground/80">· {focus.status}</span>
                )}
              </>
            ) : focusedDepartmentCluster !== undefined ? (
              <>
                <span className="font-medium text-foreground">
                  {clusterPillLabel(focusedDepartmentCluster)}
                </span>
                <span>
                  {gt`· ${plural(
                    { bots: focusedDepartmentCluster.memberIds.length },
                    {
                      one: part`${{ bots: focusedDepartmentCluster.memberIds.length }} bot`,
                      other: part`${{ bots: focusedDepartmentCluster.memberIds.length }} bots`,
                    },
                  )} · ${plural(
                    { handoffs: edgesToDraw.length },
                    {
                      one: part`${{ handoffs: edgesToDraw.length }} handoff`,
                      other: part`${{ handoffs: edgesToDraw.length }} handoffs`,
                    },
                  )}`}
                </span>
              </>
            ) : (
              <>
                <span className="font-medium text-foreground tabular-nums">{fleetSummary}</span>
                <span>· {gt`Select a bot or department to inspect its handoffs`}</span>
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {focus?.thread ? (
              <Button size="xs" variant="outline" onClick={() => openThread(focus)}>
                {gt`Open thread`}
              </Button>
            ) : null}
            {focus !== undefined || focusedDepartmentCluster !== undefined ? (
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => {
                  setSelected(null);
                  setDepartment(null);
                }}
              >
                <XIcon aria-hidden />
                {gt({ context: "clear map selection" })`Clear`}
              </Button>
            ) : null}
            <div className="flex items-center gap-1 rounded-lg border border-border/60 bg-popover/90 p-0.5 shadow-xs/5">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Zoom out`}
                onClick={() => zoom(0.8)}
              >
                <MinusIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Zoom in`}
                onClick={() => zoom(1.25)}
              >
                <PlusIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Fit the map to view`}
                disabled={held === null}
                onClick={() => setHeld(null)}
              >
                <MaximizeIcon />
              </Button>
            </div>
          </div>
        </div>

        {focus === undefined ? null : (
          <div className="flex max-h-36 flex-col gap-1.5 overflow-y-auto border-t border-border/50 pt-2">
            <LaneChipRow
              tone="outbound"
              label={gt`Hands work to (${{ count: outgoingEdges.length }})`}
              emptyLabel={gt`None declared`}
              edges={outgoingEdges}
              pickBotId={(edge) => edge.to}
              nodes={map.nodes}
              onSelect={setSelected}
            />
            <LaneChipRow
              tone="inbound"
              label={gt`Gets work from (${{ count: incomingEdges.length }})`}
              emptyLabel={gt`None declared`}
              edges={incomingEdges}
              pickBotId={(edge) => edge.from}
              nodes={map.nodes}
              onSelect={setSelected}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function LaneChipRow(props: {
  readonly tone: "outbound" | "inbound";
  readonly label: string;
  readonly emptyLabel: string;
  readonly edges: ReadonlyArray<BotsMapEdge>;
  readonly pickBotId: (edge: BotsMapEdge) => string;
  readonly nodes: ReadonlyMap<string, BotsMapNode<EnvironmentThreadShell>>;
  readonly onSelect: (botId: string) => void;
}) {
  return (
    <div className="flex items-start gap-2 text-xs">
      <span className="flex shrink-0 items-center gap-1.5 pt-1 text-muted-foreground">
        <span
          aria-hidden
          className={cn(
            "size-2 shrink-0 rounded-full",
            props.tone === "outbound" ? "bg-primary" : "bg-success",
          )}
        />
        <span className="font-medium tabular-nums">{props.label}</span>
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {props.edges.length === 0 ? (
          <span className="pt-1 text-muted-foreground">{props.emptyLabel}</span>
        ) : (
          props.edges.map((edge) => {
            const partnerId = props.pickBotId(edge);
            const partner = props.nodes.get(partnerId);
            const partnerName = partner?.bot.name ?? partnerId;
            return (
              <Button
                key={edge.id}
                size="xs"
                variant="outline"
                title={edge.topic ? `${partnerName}: ${edge.topic}` : partnerName}
                onClick={() => props.onSelect(partnerId)}
              >
                <ForkBotIcon bot={partner?.bot ?? null} className="size-3.5" />
                <span>{partnerName}</span>
                {edge.topic ? (
                  <span className="max-w-44 truncate font-normal text-muted-foreground">
                    · {edge.topic}
                  </span>
                ) : null}
              </Button>
            );
          })
        )}
      </div>
    </div>
  );
}
