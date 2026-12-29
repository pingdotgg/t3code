// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import {
  activeInfinityDesktop,
  addInfinityThreadPane,
  deleteInfinityDesktop,
  fitAllInfinityCamera,
  INFINITY_STORAGE_KEY,
  infinityCellVisibleShare,
  infinityCellWorldRect,
  infinityEdgeIndicators,
  infinityMetrics,
  infinityThreads,
  loadInfinityLayout,
  moveInfinityPane,
  removeInfinityPane,
  saveDesktopName,
  selectInfinityLivePaneIds,
  setActiveInfinityDesktop,
  setInfinityDesktopCamera,
  setInfinityFocusedPane,
  snapInfinityCell,
  zoomInfinityCameraAt,
  zoomToInfinityPaneCamera,
  type InfinityCamera,
  type InfinityLayoutState,
  type InfinityPane,
} from "@t3tools/client-runtime/infinityStore";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ArrowRightIcon,
  FocusIcon,
  GripHorizontalIcon,
  InfinityIcon,
  Maximize2Icon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type PointerEvent } from "react";
import { observeResize } from "../../lib/observeResize";
import { isElectron } from "../../env";
import { ensureLocalApi } from "../../localApi";
import { useEnvironments } from "../../state/environments";
import { useVisibleThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset, SidebarTrigger } from "../ui/sidebar";
import WorkflowThreadPane from "../workflows/WorkflowThreadPane";
import { InfinityDockContext } from "./InfinityDock";
import { InfinityMinimap } from "./InfinityMinimap";

function persist(state: InfinityLayoutState) {
  try {
    localStorage.setItem(INFINITY_STORAGE_KEY, JSON.stringify(state));
  } catch {}
}
function readLayout(name: string) {
  try {
    return loadInfinityLayout(localStorage.getItem(INFINITY_STORAGE_KEY), name);
  } catch {
    return loadInfinityLayout(null, name);
  }
}

type Drag = {
  pointer: number;
  startX: number;
  startY: number;
  camera: InfinityCamera;
  pane: InfinityPane | null;
};

export function InfinityCanvas() {
  const gt = useGT();
  const m = useMessages();
  const [state, setState] = useState(() => readLayout(gt`Desktop 1`));
  const desktop = activeInfinityDesktop(state);
  const id = desktop.id;
  const [dialog, setDialog] = useState<"rename" | "create" | "add" | null>(null);
  const [text, setText] = useState("");
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  const [metrics, setMetrics] = useState(() => infinityMetrics(0, 0));
  const drag = useRef<Drag | null>(null);
  const [offset, setOffset] = useState<{ id: string; x: number; y: number } | null>(null);
  const camera = desktop.camera ?? fitAllInfinityCamera(desktop.panes, metrics);
  const { presentationById } = useEnvironments();
  const threads = infinityThreads(useVisibleThreadShells(), presentationById);
  const byId = new Map(threads.map((t) => [t.id, t]));
  const waiting = new Set(threads.filter((t) => t.waiting).map((t) => t.id));
  const live = selectInfinityLivePaneIds({
    panes: desktop.panes.filter((p) => byId.has(p.id)),
    focusedPaneId: desktop.focusedPaneId,
    camera,
    metrics,
  });
  const selected =
    desktop.focusedPaneId && live.has(desktop.focusedPaneId)
      ? byId.get(desktop.focusedPaneId)
      : null;
  const indicators = infinityEdgeIndicators({
    camera,
    metrics,
    panes: desktop.panes.filter((p) => waiting.has(p.id)),
    area: {
      left: 24,
      top: 68,
      width: Math.max(0, metrics.width - 48),
      height: Math.max(0, metrics.height - 224),
    },
    mergeDistance: 44,
  });
  const setCamera = (next: InfinityCamera) =>
    setState((current) => setInfinityDesktopCamera(current, id, next));
  const zoom = (factor: number, x?: number, y?: number) =>
    setCamera(
      zoomInfinityCameraAt(
        camera,
        x ?? metrics.width / 2,
        y ?? metrics.height / 2,
        camera.zoom * factor,
      ),
    );
  const reveal = (pane: InfinityPane) =>
    setState((current) =>
      setInfinityDesktopCamera(
        setInfinityFocusedPane(current, id, pane.id),
        id,
        zoomToInfinityPaneCamera(pane, metrics),
      ),
    );
  const add = (key: string) => {
    const next = addInfinityThreadPane(state, id, key).state;
    setState(
      setInfinityDesktopCamera(
        next,
        id,
        fitAllInfinityCamera(activeInfinityDesktop(next).panes, metrics),
      ),
    );
    setDialog(null);
  };
  const open = (mode: "rename" | "create" | "add") => {
    setText(mode === "rename" ? desktop.name : "");
    setDialog(mode);
  };
  const remove = async () => {
    if (
      await ensureLocalApi().dialogs.confirm(
        gt`Delete ${{ name: desktop.name }}? Your threads will be kept.`,
        { variant: "destructive" },
      )
    )
      setState((current) => deleteInfinityDesktop(current, id));
  };
  const save = useEffectEvent(() => persist(state));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- coalesce camera writes while panning and flush the last layout on navigation
  useEffect(() => {
    const timer = window.setTimeout(() => persist(state), 250);
    return () => window.clearTimeout(timer);
  }, [state]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persist before leaving the canvas or closing this tab
  useEffect(() => {
    const flush = () => save();
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);
  const wheel = useEffectEvent((event: WheelEvent) => {
    const overPane =
      event.target instanceof Element && event.target.closest("[data-infinity-pane]");
    if (overPane && !event.ctrlKey && !event.metaKey && camera.zoom >= 0.6) return;
    event.preventDefault();
    const rect = viewport?.getBoundingClientRect();
    if (!rect) return;
    if (event.ctrlKey || event.metaKey || event.deltaMode !== 0 || Math.abs(event.deltaY) >= 80) {
      zoom(
        Math.exp(-event.deltaY * (event.deltaMode === 0 ? 0.002 : 0.05)),
        event.clientX - rect.left,
        event.clientY - rect.top,
      );
    } else setCamera({ ...camera, x: camera.x - event.deltaX, y: camera.y - event.deltaY });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observe canvas bounds and consume trackpad pinches before the browser zooms the page
  useEffect(() => {
    if (!viewport) return;
    const stop = observeResize(viewport, ([entry]) => {
      if (entry) setMetrics(infinityMetrics(entry.contentRect.width, entry.contentRect.height));
    });

    const handle = (event: WheelEvent) => wheel(event);
    viewport.addEventListener("wheel", handle, { passive: false });
    return () => {
      stop();
      viewport.removeEventListener("wheel", handle);
    };
  }, [viewport]);
  const begin = (event: PointerEvent<HTMLElement>, pane: InfinityPane | null) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointer: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      camera,
      pane,
    };
  };
  const move = (event: PointerEvent) => {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    const dx = event.clientX - current.startX,
      dy = event.clientY - current.startY;
    if (current.pane)
      setOffset({ id: current.pane.id, x: dx / current.camera.zoom, y: dy / current.camera.zoom });
    else setCamera({ ...current.camera, x: current.camera.x + dx, y: current.camera.y + dy });
  };
  const end = (event: PointerEvent) => {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    drag.current = null;
    setOffset(null);
    const pane = current.pane;
    if (!pane || event.type === "pointercancel") return;
    const rect = infinityCellWorldRect(pane);
    const target = snapInfinityCell(
      rect.left + (event.clientX - current.startX) / current.camera.zoom,
      rect.top + (event.clientY - current.startY) / current.camera.zoom,
    );
    setState((previous) => moveInfinityPane(previous, id, pane.id, target));
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <SidebarTrigger />
        <h1 className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
          <InfinityIcon className="size-5 shrink-0" />
          <span className="truncate">{gt`AK Code Infinity`}</span>
        </h1>
        <div className="[-webkit-app-region:no-drag] flex min-w-0 items-center gap-1">
          <Select
            value={id}
            onValueChange={(next) => {
              if (next) setState(setActiveInfinityDesktop(state, next));
            }}
          >
            <SelectTrigger aria-label={gt`Desktop`} size="sm">
              <SelectValue>{desktop.name}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {state.desktops.map((d) => (
                <SelectItem key={d.id} value={d.id}>
                  {d.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`New desktop`}
            onClick={() => open("create")}
          >
            <PlusIcon />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Rename desktop`}
            onClick={() => open("rename")}
          >
            <PencilIcon />
          </Button>
          {state.desktops.length > 1 && (
            <Button
              size="icon-sm"
              variant="ghost-destructive"
              aria-label={gt`Delete desktop`}
              onClick={() => void remove()}
            >
              <Trash2Icon />
            </Button>
          )}
          <Button size="sm" onClick={() => open("add")}>
            <PlusIcon />
            {gt`Add pane`}
          </Button>
        </div>
      </WorkspacePageHeader>
      <div className="relative min-h-0 flex-1 overflow-hidden" data-broadcast-private>
        <div
          ref={setViewport}
          className="absolute inset-0 touch-none cursor-grab overflow-hidden bg-muted/30 active:cursor-grabbing"
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) begin(e, null);
          }}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          style={{
            backgroundImage: "radial-gradient(var(--border) 1px, transparent 1px)",
            backgroundSize: `${Math.max(12, 24 * camera.zoom)}px ${Math.max(12, 24 * camera.zoom)}px`,
            backgroundPosition: `${camera.x}px ${camera.y}px`,
          }}
        >
          <div
            className="absolute left-0 top-0 origin-top-left"
            style={{ transform: `translate(${camera.x}px,${camera.y}px) scale(${camera.zoom})` }}
          >
            {desktop.panes.map((pane) => {
              const shift = offset?.id === pane.id ? offset : null;
              if (!shift && !infinityCellVisibleShare(camera, metrics, pane)) return null;
              const thread = byId.get(pane.id);
              const focused = pane.id === desktop.focusedPaneId;
              const title = thread ? thread.title || gt`Untitled thread` : gt`Unavailable thread`;
              return (
                <section
                  key={pane.id}
                  data-infinity-pane=""
                  aria-label={title}
                  className="absolute flex cursor-auto flex-col overflow-hidden rounded-xl border bg-background shadow-sm data-[focused=true]:border-primary data-[focused=true]:ring-1 data-[focused=true]:ring-primary"
                  data-focused={focused}
                  style={{
                    ...infinityCellWorldRect(pane),
                    ...(shift
                      ? { transform: `translate(${shift.x}px,${shift.y}px)`, zIndex: 1 }
                      : {}),
                  }}
                  onPointerDownCapture={() => {
                    if (!focused)
                      setState((previous) => setInfinityFocusedPane(previous, id, pane.id));
                  }}
                >
                  <div className="flex shrink-0 items-center gap-1 border-b bg-muted/50 p-2 text-xs">
                    <div
                      className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-2 select-none active:cursor-grabbing"
                      onPointerDown={(event) => begin(event, pane)}
                      onDoubleClick={() => reveal(pane)}
                    >
                      <GripHorizontalIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="flex-1 truncate font-medium">
                        {thread?.host && (
                          <>
                            <bdi>{thread.host}</bdi> ·{" "}
                          </>
                        )}
                        {title}
                      </span>
                      {thread && (
                        <span
                          className={
                            thread.waiting ? "text-warning-foreground" : "text-muted-foreground"
                          }
                        >
                          {m(thread.status)}
                        </span>
                      )}
                    </div>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`Zoom to pane`}
                      onClick={() => reveal(pane)}
                    >
                      <FocusIcon />
                    </Button>
                    {thread && (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={gt`Open thread`}
                        render={
                          <Link
                            to="/$environmentId/$threadId"
                            params={buildThreadRouteParams(thread.ref)}
                          />
                        }
                      >
                        <Maximize2Icon />
                      </Button>
                    )}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`Remove pane`}
                      onClick={() =>
                        setState((current) => removeInfinityPane(current, id, pane.id))
                      }
                    >
                      <XIcon />
                    </Button>
                  </div>
                  {thread && live.has(pane.id) ? (
                    <InfinityDockContext value={focused ? dock : null}>
                      <WorkflowThreadPane
                        viaEnvironmentId={thread.ref.environmentId}
                        threadRef={thread.ref}
                      />
                    </InfinityDockContext>
                  ) : (
                    <button
                      type="button"
                      className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xl"
                      onClick={() => reveal(pane)}
                    >
                      <span className="line-clamp-3">{title}</span>
                      {thread && <span className="text-muted-foreground">{m(thread.status)}</span>}
                    </button>
                  )}
                </section>
              );
            })}
          </div>
        </div>
        {!desktop.panes.length && (
          <div className="pointer-events-none absolute inset-0 grid place-content-center justify-items-center gap-3 px-6 text-center">
            <InfinityIcon className="size-12 text-primary" />
            <h2 className="text-lg font-medium">{gt`Spatial Canvas`}</h2>
            <p className="max-w-sm text-sm text-muted-foreground">{gt`Add threads to work side by side. Drag the background to pan, or drag a pane by its title to move it.`}</p>
            <div className="pointer-events-auto">
              <Button onClick={() => open("add")}>{gt`Add a thread`}</Button>
            </div>
          </div>
        )}
        <div className="absolute top-3 left-3 flex items-center gap-1 rounded-lg border bg-background/95 p-1 shadow-sm">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Zoom out`}
            onClick={() => zoom(0.8)}
          >
            <MinusIcon />
          </Button>
          <Button size="compact" variant="ghost" onClick={() => zoom(1 / camera.zoom)}>
            {Math.round(camera.zoom * 100)}%
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Zoom in`}
            onClick={() => zoom(1.25)}
          >
            <PlusIcon />
          </Button>
          <Button
            size="compact"
            variant="ghost"
            onClick={() => setCamera(fitAllInfinityCamera(desktop.panes, metrics))}
          >{gt`Fit all`}</Button>
        </div>
        <InfinityMinimap
          desktop={desktop}
          camera={camera}
          metrics={metrics}
          waiting={waiting}
          reveal={reveal}
        />
        <div
          data-side-chat-pane
          ref={setDock}
          className="absolute inset-x-3 bottom-0 mx-auto max-w-xl"
        />
        {indicators.map((indicator) => {
          const pane = desktop.panes.find((p) => p.id === indicator.paneIds[0]);
          return (
            pane && (
              <div
                key={pane.id}
                className="absolute -translate-x-1/2 -translate-y-1/2"
                style={{ left: indicator.x, top: indicator.y }}
              >
                <Button
                  size="sm"
                  aria-label={gt`Needs you: ${{ title: byId.get(pane.id)?.title ?? "" }}`}
                  onClick={() => reveal(pane)}
                >
                  <ArrowRightIcon style={{ transform: `rotate(${indicator.angle}rad)` }} />
                  {indicator.paneIds.length}
                </Button>
              </div>
            )
          );
        })}
        {selected && (
          <div className="pointer-events-none absolute inset-x-0 top-3 mx-auto hidden w-fit max-w-xs truncate rounded-full border bg-background px-3 py-1.5 text-xs shadow-sm lg:block">{gt`Reply to ${{ title: selected.title }}`}</div>
        )}
      </div>
      <Dialog
        open={dialog !== null}
        onOpenChange={(value) => {
          if (!value) setDialog(null);
        }}
      >
        <DialogPopup data-broadcast-private>
          <DialogHeader>
            <DialogTitle>
              {dialog === "add"
                ? gt`Add a thread`
                : dialog === "rename"
                  ? gt`Rename desktop`
                  : gt`New desktop`}
            </DialogTitle>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (dialog !== "add" && text.trim()) {
                setState(saveDesktopName(state, text, dialog === "rename"));
                setDialog(null);
              }
            }}
          >
            <Input
              autoFocus
              value={text}
              aria-label={dialog === "add" ? gt`Search threads` : gt`Desktop name`}
              placeholder={dialog === "add" ? gt`Search threads` : gt`Desktop name`}
              onChange={(event) => setText(event.target.value)}
            />
            {dialog === "add" ? (
              <div className="max-h-80 overflow-auto">
                {threads
                  .filter((t) => t.title.toLowerCase().includes(text.trim().toLowerCase()))
                  .slice(0, 50)
                  .map((thread) => (
                    <button
                      key={thread.id}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md p-2 text-left text-sm hover:bg-muted"
                      onClick={() => {
                        const pane = desktop.panes.find((p) => p.id === thread.id);
                        if (pane) {
                          reveal(pane);
                          setDialog(null);
                        } else add(thread.id);
                      }}
                    >
                      <span className="flex-1 truncate">
                        {thread.host && (
                          <>
                            <bdi>{thread.host}</bdi> ·{" "}
                          </>
                        )}
                        {thread.title || gt`Untitled thread`}
                      </span>
                      <span className="text-xs text-muted-foreground">{m(thread.status)}</span>
                    </button>
                  ))}
              </div>
            ) : (
              <Button type="submit" disabled={!text.trim()}>{gt`Save`}</Button>
            )}
          </form>
        </DialogPopup>
      </Dialog>
    </SidebarInset>
  );
}
