import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { MaximizeIcon, MinusIcon, PlusIcon, SearchIcon } from "lucide-react";
import { type PointerEvent, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useForkBots } from "~/state/forkBots";
import { environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BotAsksBadge, BotOwedCount, ForkBotIcon } from "../Sidebar.forkBots";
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
  type BotsMapNode,
  botsMapEdgePath,
  botsMapNeighbors,
  buildBotsMap,
  layoutBotsMap,
} from "./ForkBotsMap.logic";

const CANVAS_HEIGHT = { min: 220, max: 720 };

/** fork: bots. The fleet as clusters by group, with arrows for the links between briefs. */
export function ForkBotsMap(props: { readonly environmentId: EnvironmentId | null }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId } = props;
  const list = useForkBots(environmentId);
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const [held, setHeld] = useState<{ key: string; view: FleetViewTransform } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [showHubs, setShowHubs] = useState(false);
  const [query, setQuery] = useState("");
  const drag = useRef<{ id: number; x: number; y: number; origin: FleetViewTransform } | null>(
    null,
  );
  const markerId = useId();

  const bots = list?.bots ?? [];
  const map = buildBotsMap(
    bots,
    shells.filter((thread) => thread.environmentId === environmentId && thread.botId),
  );
  const layout = layoutBotsMap(map.clusters, width ?? 720);
  const layoutKey = `${width ?? 0}:${layout.width}x${layout.height}`;
  const size =
    width === null ? null : { width, height: fleetCanvasHeight(layout, width, CANVAS_HEIGHT) };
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the canvas, and React's wheel listener is passive so it cannot stop the page zooming
  useEffect(() => {
    if (canvas === null) return;
    const stop = observeResize(canvas, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stop();
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [canvas]);

  if (bots.length === 0) return null;

  const hubNames = map.hubIds.map((id) => map.nodes.get(id)?.bot.name ?? id).join(", ");
  const hubEdgeCount = map.edges.filter((edge) => edge.hub).length;
  const edges = map.edges.filter((edge) => showHubs || !edge.hub);
  const lit = selected === null ? null : botsMapNeighbors(edges, selected);
  const needle = query.trim().toLowerCase();
  const matches =
    needle === ""
      ? null
      : new Set(
          [...map.nodes.values()]
            .filter((node) => node.bot.name.toLowerCase().includes(needle))
            .map((node) => node.id),
        );
  const dimmed = (id: string) =>
    (lit !== null && !lit.nodes.has(id)) || (matches !== null && !matches.has(id));
  const name = (id: string) => map.nodes.get(id)?.bot.name ?? id;
  const focus = selected === null ? undefined : map.nodes.get(selected);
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
    if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 4) setSelected(null);
  };

  return (
    <div className="overflow-clip rounded-xl border border-border/60">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border/60 bg-background/50 px-3 py-1.5">
        <div className="w-44">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              size="sm"
              type="text"
              role="searchbox"
              value={query}
              aria-label={gt("Find a bot on the map")}
              placeholder={gt("Find a bot")}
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
        {hubEdgeCount === 0 ? null : (
          <Button
            size="xs"
            variant={showHubs ? "secondary" : "outline"}
            aria-pressed={showHubs}
            className="ml-auto"
            onClick={() => setShowHubs((value) => !value)}
          >
            {gt("Links to {hubs} ({count})", {
              hubs: hubNames,
              count: hubEdgeCount,
              $context: "toggle: draws the links most bots have to a shared bot such as Scheduler",
            })}
          </Button>
        )}
      </div>
      <div
        ref={setCanvas}
        data-testid="bots-map"
        className="relative cursor-grab touch-none overflow-clip bg-background/50 select-none active:cursor-grabbing"
        style={
          view === null || size === null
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
          else if (event.key === "Escape" && selected !== null) setSelected(null);
          else return;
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
              return (
                <div
                  key={cluster.id}
                  style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
                  className="absolute rounded-xl border border-border/70 bg-foreground/3 px-3 pt-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase"
                >
                  {cluster.name ?? gt("Ungrouped", { $context: "bots with no group" })}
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
              </defs>
              {edges.map((edge) => {
                const from = layout.nodes.get(edge.from);
                const to = layout.nodes.get(edge.to);
                if (from === undefined || to === undefined) return null;
                const on = lit?.edges.has(edge.id) ?? false;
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
                      on
                        ? "text-foreground opacity-90 [stroke-width:1.6]"
                        : lit !== null
                          ? "opacity-5"
                          : edge.hub
                            ? "opacity-20"
                            : "opacity-40",
                    )}
                  />
                );
              })}
            </svg>
            {[...map.nodes.values()].map((node) => {
              const rect = layout.nodes.get(node.id);
              if (rect === undefined) return null;
              const lead = map.clusters.some((cluster) => cluster.leadId === node.id);
              return (
                <button
                  key={node.id}
                  type="button"
                  data-bots-map-node={node.id}
                  aria-pressed={selected === node.id}
                  aria-label={node.bot.name}
                  style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
                  onClick={() => setSelected(selected === node.id ? null : node.id)}
                  onDoubleClick={() => openThread(node)}
                  className={cn(
                    "absolute flex cursor-pointer items-center gap-2 rounded-lg border bg-card px-2.5 text-left outline-none transition-opacity duration-150 hover:border-foreground/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-inset",
                    lead ? "border-foreground/45" : "border-foreground/20",
                    dimmed(node.id) && "opacity-25",
                  )}
                >
                  <ForkBotIcon bot={node.bot} className="size-4" />
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "block truncate text-xs leading-4 text-foreground",
                        lead ? "font-semibold" : "font-medium",
                      )}
                    >
                      {node.bot.name}
                    </span>
                    <span className="flex items-center gap-1 truncate text-2xs leading-4 text-muted-foreground">
                      {node.running ? (
                        <>
                          <Spinner size="xs" tone="muted" />
                          {gt("Running", { $context: "a bot's run is in progress" })}
                        </>
                      ) : node.status !== null ? (
                        <span className="truncate">{node.status}</span>
                      ) : node.lastRunAt !== null ? (
                        <RelativeTimeLabel timestamp={node.lastRunAt} />
                      ) : node.thread === null ? (
                        gt("No thread", { $context: "a bot file no thread is using" })
                      ) : (
                        gt("No runs yet")
                      )}
                    </span>
                  </span>
                  <BotAsksBadge count={node.count} due={node.due} />
                  <BotOwedCount count={node.owed} asks={node.count} due={node.due} />
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 bg-background/50 px-3 py-1.5">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground" role="status">
          {focus === undefined ? (
            gt("Select a bot to see which bots its brief hands work to, and which hand work to it.")
          ) : (
            <>
              <span className="font-medium text-foreground">{focus.bot.name}</span>
              {focus.status === null ? null : (
                <span className="text-foreground"> · {focus.status}</span>
              )}
              {" · "}
              {gt("Hands work to: {targets}", {
                targets:
                  edges
                    .filter((edge) => edge.from === focus.id)
                    .map((edge) => name(edge.to))
                    .join(", ") || gt("nobody"),
              })}
              {" · "}
              {gt("Gets work from: {sources}", {
                sources:
                  edges
                    .filter((edge) => edge.to === focus.id)
                    .map((edge) => name(edge.from))
                    .join(", ") || gt("nobody"),
              })}
            </>
          )}
        </p>
        <div className="flex shrink-0 items-center gap-1">
          {focus?.thread ? (
            <Button size="xs" variant="outline" onClick={() => openThread(focus)}>
              {gt("Open thread")}
            </Button>
          ) : null}
          <div className="flex items-center gap-1 rounded-lg border border-border/60 bg-popover/90 p-0.5 shadow-xs/5">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Zoom out")}
              onClick={() => zoom(0.8)}
            >
              <MinusIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Zoom in")}
              onClick={() => zoom(1.25)}
            >
              <PlusIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Fit the map to view")}
              disabled={held === null}
              onClick={() => setHeld(null)}
            >
              <MaximizeIcon />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
