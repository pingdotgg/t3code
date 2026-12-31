/**
 * The Board: every open to-do across projects, placed by "nearer the middle is sooner, and
 * bigger" on a pan-and-zoom canvas, or as a plain mobile-first list. The canvas zooms through
 * three levels of detail (boxes, captions, dots) and keeps project regions outlined and named.
 */

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ALL_TOGETHER,
  CAPTION_ZOOM,
  FAR_ZOOM,
  MAX_ZOOM,
  MIN_ZOOM,
  type Camera,
  type DetailLevel,
  type PlacedBox,
  boardCounts,
  bounds,
  detailLevel,
  doneTodos,
  fitBoard,
  homeCamera,
  isLivePhase,
  layoutBoard,
  mapCamera,
  orderTodos,
  regionCamera,
  regionCounts,
  regionOutline,
  restingIds,
} from "@t3tools/society/layout";
import {
  PROJECT_HUES,
  projectHues,
  type FeedEntry,
  type SocietyAgent,
  type SocietyProject,
  type SocietyStateSnapshot,
  type Todo,
  type TodoInput,
  type TodoPatch,
  type TodoStart,
} from "@t3tools/society/protocol";
import { useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  LayoutGridIcon,
  ListIcon,
  Maximize2Icon,
  PlusIcon,
  Undo2Icon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useNowMinute } from "~/hooks/useNowMinute";
import { observeResize } from "~/lib/observeResize";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { fetchTodoFeed } from "./api";
import { BoardList, type PrLink } from "./BoardList";
import { DoneDrawer } from "./DoneDrawer";
import { PlanWindow } from "./PlanWindow";
import { TodoBox } from "./TodoBox";
import { TodoForm, type TodoFormValues } from "./TodoForm";
import { societyActions, useSocietyRefreshOnMount, useSocietyStore } from "./store";
import {
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Spinner,
  cn,
} from "./ui";

const UNDO_MS = 6000;
const FEED_POLL_MS = 4000;

type ViewMode = "canvas" | "list";

type FormState =
  | { readonly mode: "new"; readonly project: string; readonly key: number }
  | { readonly mode: "edit"; readonly id: string; readonly key: number };

interface UndoState {
  readonly id: string;
  readonly title: string;
  readonly token: number;
}

interface PanState {
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
  moved: boolean;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hueMapOf(projects: readonly SocietyProject[]): ReadonlyMap<string, string> {
  const hues = projectHues(projects.map((project) => project.slug));
  const out = new Map<string, string>();
  for (const project of projects) {
    const index = hues[project.slug] ?? 0;
    const hue = PROJECT_HUES[index % PROJECT_HUES.length] ?? PROJECT_HUES[0] ?? "#3f6fd8";
    out.set(project.t3_project_id, hue);
  }
  return out;
}

function todoPr(
  todo: Todo,
  agentById: ReadonlyMap<string, SocietyAgent>,
  prStates: SocietyStateSnapshot["prStates"],
): PrLink | null {
  const agentId = todo.agent_id;
  if (!agentId) return null;
  const agent = agentById.get(agentId);
  if (!agent) return null;
  const pr = prStates[agent.id] ?? prStates[agent.t3_thread_id];
  if (!pr) return null;
  const number = /\/pull\/(\d+)/.exec(pr.url)?.[1];
  return { url: pr.url, short: number ? `#${number} ${pr.state}` : pr.state };
}

function projectChoiceOf(todo: Todo): string {
  if (todo.t3_project_id !== null) return todo.t3_project_id;
  return todo.no_project ? "none" : "";
}

function editInitial(todo: Todo | undefined): Partial<TodoFormValues> | undefined {
  if (!todo) return undefined;
  return { title: todo.title, body: todo.body, project: projectChoiceOf(todo) };
}

export function BoardView() {
  const gt = useGT();
  const router = useRouter();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const store = useSocietyStore();
  useSocietyRefreshOnMount();
  const snapshot = store.snapshot;
  const mobile = useMediaQuery("(width < 48rem)");
  const nowMinute = useNowMinute();
  const parsedNow = Date.parse(`${nowMinute}:00.000Z`);
  const nowMs = Number.isNaN(parsedNow) ? 0 : parsedNow;

  const [viewChoice, setViewChoice] = useState<ViewMode | null>(null);
  const view: ViewMode = viewChoice ?? (mobile ? "list" : "canvas");
  const [projectFilter, setProjectFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [planTodoId, setPlanTodoId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [doneOpen, setDoneOpen] = useState(false);
  const [feeds, setFeeds] = useState<Readonly<Record<string, FeedEntry[]>>>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [cameraState, setCameraState] = useState<Camera | null>(null);
  const [viewport, setViewport] = useState({ w: 0, h: 0 });
  const [panning, setPanning] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<PanState | null>(null);
  const formCounterRef = useRef(0);
  const undoCounterRef = useRef(0);

  const todos = snapshot?.todos ?? [];
  const projects = snapshot?.projects ?? [];
  const agents = snapshot?.agents ?? [];
  const todoRecord: Record<string, Todo> = Object.fromEntries(todos.map((t) => [t.id, t]));
  const agentRecord: Record<string, SocietyAgent> = Object.fromEntries(
    agents.map((agent) => [agent.id, agent]),
  );
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const projectNameById = new Map(projects.map((project) => [project.t3_project_id, project.name]));
  const hues = hueMapOf(projects);
  const hueOf = (projectId: string | null): string | undefined =>
    projectId ? hues.get(projectId) : undefined;

  const filterLower = query.trim().toLowerCase();
  const visibleTodos = todos.filter((todo) => {
    if (todo.state === "done" || todo.deleted_at) return false;
    if (projectFilter === "none") {
      if (todo.t3_project_id !== null) return false;
    } else if (projectFilter !== "all" && todo.t3_project_id !== projectFilter) {
      return false;
    }
    if (filterLower.length === 0) return true;
    const projectName = todo.t3_project_id ? (projectNameById.get(todo.t3_project_id) ?? "") : "";
    return (
      todo.title.toLowerCase().includes(filterLower) ||
      projectName.toLowerCase().includes(filterLower)
    );
  });
  const visibleRecord: Record<string, Todo> = Object.fromEntries(
    visibleTodos.map((todo) => [todo.id, todo]),
  );

  const pendingRequestThreadIds = snapshot?.pendingRequestThreadIds ?? [];
  const prStates = snapshot?.prStates ?? {};
  const lastTurnStatuses = snapshot?.lastTurnStatuses ?? {};
  const orderedOpen = orderTodos(visibleRecord, {
    agents: agentRecord,
    pendingRequestThreadIds,
    prStates,
    lastTurnStatuses,
  });
  const resting = restingIds(orderedOpen, agentRecord, nowMs);
  const layout = layoutBoard({
    todos: visibleRecord,
    agents: agentRecord,
    pendingRequestThreadIds,
    prStates,
    lastTurnStatuses,
    projectOrder: projects.map((project) => project.t3_project_id),
    expanded,
    resting,
    regions: true,
    now: nowMs,
  });
  const ordered = layout.ordered;
  const phaseById = new Map(ordered.map((item) => [item.todo.id, item.phase]));
  const counts = boardCounts(ordered);
  const done = doneTodos(todoRecord);
  const doneTotal = snapshot?.doneTotal ?? done.length;

  const liveIds = ordered
    .filter((item) => isLivePhase(item.phase) && item.todo.agent_id !== null)
    .map((item) => item.todo.id);
  const liveKey = liveIds.join(",");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the live feed endpoint while live to-dos are on the board
  useEffect(() => {
    if (liveKey.length === 0) return;
    const ids = liveKey.split(",");
    let alive = true;
    const load = () => {
      fetchTodoFeed(ids, 8)
        .then((result) => {
          if (alive) setFeeds(result.feeds);
        })
        .catch(() => {
          // Keep the last lines on a failed poll; the next tick tries again.
        });
    };
    load();
    const timer = setInterval(load, FEED_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [liveKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expires the undo banner after its six-second window
  useEffect(() => {
    if (undo === null) return;
    const token = undo.token;
    const timer = setTimeout(() => {
      setUndo((current) => (current?.token === token ? null : current));
    }, UNDO_MS);
    return () => clearTimeout(timer);
  }, [undo]);

  const stageReady = !(snapshot === null && store.loading) && view === "canvas";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the canvas viewport in step with the stage's size
  useEffect(() => {
    if (!stageReady) return;
    const stage = stageRef.current;
    if (!stage) return;
    return observeResize(stage, (entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setViewport((prev) =>
        prev.w === width && prev.h === height ? prev : { w: width, h: height },
      );
    });
  }, [stageReady]);

  const fitZoom =
    layout.regions.length > 0 && viewport.w > 0 && viewport.h > 0
      ? mapCamera(layout.regions, viewport).zoom
      : null;
  const camera: Camera =
    cameraState ??
    (viewport.w === 0 || viewport.h === 0
      ? { cx: 0, cy: 0, zoom: 1 }
      : layout.regions.length > 0
        ? mapCamera(layout.regions, viewport)
        : homeCamera(layout.boxes, viewport));
  const level: DetailLevel = detailLevel(camera.zoom, fitZoom);
  const far = camera.zoom < FAR_ZOOM;

  const zoomAt = (factor: number, sx: number, sy: number) => {
    setCameraState((previous) => {
      const current = previous ?? camera;
      const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current.zoom * factor));
      const dx = sx - viewport.w / 2;
      const dy = sy - viewport.h / 2;
      const worldX = current.cx + dx / current.zoom;
      const worldY = current.cy + dy / current.zoom;
      return {
        cx: worldX - dx / nextZoom,
        cy: worldY - dy / nextZoom,
        zoom: nextZoom,
      };
    });
  };

  const fitView = () => {
    if (viewport.w === 0 || viewport.h === 0) return;
    const b = layout.regions.length > 0 ? bounds(layout.regions) : bounds(layout.boxes);
    setCameraState(b ? fitBoard(b, viewport, { margin: 36 }) : { cx: 0, cy: 0, zoom: 1 });
  };

  const onWheel = useEffectEvent((event: WheelEvent) => {
    const stage = stageRef.current;
    if (!stage) return;
    const target = event.target as Element | null;
    if (target?.closest?.("[data-todo-box], [data-plan-window], dialog, [role=dialog]")) return;
    const feed = target?.closest<HTMLElement>("[data-todo-feed]");
    if (feed && !event.ctrlKey && !event.metaKey) {
      const remaining = feed.scrollHeight - feed.clientHeight - feed.scrollTop;
      if ((event.deltaY < 0 && feed.scrollTop > 1) || (event.deltaY > 0 && remaining > 1)) return;
    }
    event.preventDefault();
    const rect = stage.getBoundingClientRect();
    if (event.ctrlKey || event.metaKey) {
      zoomAt(Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top);
    } else {
      setCameraState({
        cx: camera.cx + event.deltaX / camera.zoom,
        cy: camera.cy + event.deltaY / camera.zoom,
        zoom: camera.zoom,
      });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds a non-passive wheel listener so the canvas can zoom and pan
  useEffect(() => {
    if (!stageReady) return;
    const stage = stageRef.current;
    if (!stage) return;
    const handler = (event: WheelEvent) => onWheel(event);
    stage.addEventListener("wheel", handler, { passive: false });
    return () => stage.removeEventListener("wheel", handler);
  }, [stageReady]);

  const openThread = (threadId: string) => {
    if (primaryEnvironmentId === null) return;
    const threadRef = scopeThreadRef(primaryEnvironmentId, threadId as ThreadId);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const setTodoError = (id: string, message: string | null) => {
    setErrors((previous) => {
      if (message === null) {
        if (!(id in previous)) return previous;
        const next = { ...previous };
        delete next[id];
        return next;
      }
      return { ...previous, [id]: message };
    });
  };

  const openTodo = (id: string) => {
    setSelectedId(id);
    const todo = todoRecord[id];
    if (!todo) return;
    const phase = phaseById.get(id) ?? "open";
    const agentId = todo.agent_id ?? todo.handed_to;
    const agent = agentId ? agentById.get(agentId) : undefined;
    if ((isLivePhase(phase) || phase === "handed") && agent) {
      openThread(agent.t3_thread_id);
      return;
    }
    if (phase === "open") {
      setPlanTodoId(id);
      return;
    }
    setFormError(null);
    formCounterRef.current += 1;
    setForm({ mode: "edit", id, key: formCounterRef.current });
  };

  const openChat = (id: string) => {
    const todo = todoRecord[id];
    const agentId = todo?.agent_id ?? todo?.handed_to;
    const agent = agentId ? agentById.get(agentId) : undefined;
    if (agent) openThread(agent.t3_thread_id);
  };

  const startTodo = (id: string, via?: "owner" | "direct") => {
    setTodoError(id, null);
    const input: TodoStart | undefined = via ? { via } : undefined;
    societyActions.startTodo(id, input).catch((error: unknown) => {
      setTodoError(id, reason(error));
    });
  };

  const markDone = (id: string) => {
    const todo = todoRecord[id];
    if (!todo) return;
    setTodoError(id, null);
    if (planTodoId === id) setPlanTodoId(null);
    undoCounterRef.current += 1;
    const token = undoCounterRef.current;
    setUndo({ id, title: todo.title, token });
    societyActions.updateTodo(id, { state: "done" }).catch((error: unknown) => {
      setUndo((current) => (current?.token === token ? null : current));
      setTodoError(id, reason(error));
    });
  };

  const undoDone = () => {
    if (undo === null) return;
    const id = undo.id;
    setUndo(null);
    societyActions.updateTodo(id, { undo_done: true }).catch((error: unknown) => {
      setTodoError(id, reason(error));
    });
  };

  const reopen = (id: string) => {
    setTodoError(id, null);
    societyActions.updateTodo(id, { state: "open" }).catch((error: unknown) => {
      setTodoError(id, reason(error));
    });
  };

  const openNewForm = (project: string) => {
    setFormError(null);
    formCounterRef.current += 1;
    setForm({ mode: "new", project, key: formCounterRef.current });
  };

  const openEdit = (id: string) => {
    setFormError(null);
    formCounterRef.current += 1;
    setForm({ mode: "edit", id, key: formCounterRef.current });
  };

  const submitForm = (state: FormState, values: TodoFormValues) => {
    setFormBusy(true);
    setFormError(null);
    if (state.mode === "new") {
      const input: TodoInput = {
        title: values.title,
        ...(values.body.length > 0 ? { body: values.body } : {}),
        ...(values.project === "none"
          ? { project: null }
          : values.project.length > 0
            ? { project: values.project }
            : {}),
      };
      societyActions
        .addTodo(input)
        .then(() => {
          setFormBusy(false);
          setForm(null);
        })
        .catch((error: unknown) => {
          setFormBusy(false);
          setFormError(reason(error));
        });
      return;
    }
    const patch: TodoPatch =
      values.project === ""
        ? { title: values.title, body: values.body, undo_assign: true }
        : {
            title: values.title,
            body: values.body,
            project: values.project === "none" ? null : values.project,
          };
    societyActions
      .updateTodo(state.id, patch)
      .then(() => {
        setFormBusy(false);
        setForm(null);
      })
      .catch((error: unknown) => {
        setFormBusy(false);
        setFormError(reason(error));
      });
  };

  const openFromMore = (key: string) => {
    setExpanded((previous) =>
      previous.includes(key) ? previous.filter((entry) => entry !== key) : [...previous, key],
    );
  };

  const focusBox = (box: PlacedBox) => {
    setCameraState({
      cx: box.x,
      cy: box.y,
      zoom: Math.min(MAX_ZOOM, Math.max(camera.zoom * 1.8, CAPTION_ZOOM + 0.12)),
    });
  };

  const openBox = (id: string) => {
    if (level !== "boxes") {
      const box = layout.boxes.find((candidate) => candidate.id === id);
      if (box) {
        focusBox(box);
        return;
      }
    }
    openTodo(id);
  };

  const whoOf = (todo: Todo): string | null => {
    const agentId = todo.agent_id ?? todo.handed_to;
    const agent = agentId ? agentById.get(agentId) : undefined;
    return agent?.address ?? null;
  };

  const prOfTodo = (todo: Todo): PrLink | null => todoPr(todo, agentById, prStates);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as Element | null;
    if (
      target?.closest?.(
        "[data-todo-box], [data-board-overlay], button, a, input, textarea, select, label",
      )
    ) {
      return;
    }
    panRef.current = {
      x: event.clientX,
      y: event.clientY,
      cx: camera.cx,
      cy: camera.cy,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setPanning(true);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (!pan) return;
    if (event.buttons === 0) {
      panRef.current = null;
      setPanning(false);
      return;
    }
    const dx = event.clientX - pan.x;
    const dy = event.clientY - pan.y;
    if (!pan.moved && Math.hypot(dx, dy) < 4) return;
    pan.moved = true;
    setCameraState({
      cx: pan.cx - dx / camera.zoom,
      cy: pan.cy - dy / camera.zoom,
      zoom: camera.zoom,
    });
  };

  const onPointerUp = () => {
    const pan = panRef.current;
    panRef.current = null;
    setPanning(false);
    if (pan && !pan.moved) setSelectedId(null);
  };

  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as Element | null;
    if (
      target?.closest?.(
        "[data-todo-box], [data-board-overlay], button, a, input, textarea, select, label",
      )
    ) {
      return;
    }
    openNewForm("");
  };

  const planTodo = planTodoId ? (todoRecord[planTodoId] ?? null) : null;
  const planAgent = planTodo?.plan_agent_id
    ? (agentById.get(planTodo.plan_agent_id) ?? null)
    : null;
  const planWorker = planTodo
    ? (() => {
        const agentId = planTodo.agent_id ?? planTodo.handed_to;
        return agentId ? (agentById.get(agentId) ?? null) : null;
      })()
    : null;

  const renderBox = (box: PlacedBox, detail: DetailLevel) => {
    if (box.form === "more") {
      return (
        <TodoBox
          form="more"
          detail={detail}
          more={box.more}
          onToggleMore={() => openFromMore(box.more?.key ?? ALL_TOGETHER.key)}
        />
      );
    }
    const item = ordered.find((candidate) => candidate.todo.id === box.id) ?? box.item;
    if (!item) return null;
    const { todo, phase } = item;
    const agent = todo.agent_id ? agentById.get(todo.agent_id) : undefined;
    const handed = todo.handed_to ? agentById.get(todo.handed_to) : undefined;
    const pr = todoPr(todo, agentById, prStates);
    return (
      <TodoBox
        form={box.form}
        detail={detail}
        todo={todo}
        phase={phase}
        projectName={todo.t3_project_id ? (projectNameById.get(todo.t3_project_id) ?? null) : null}
        projectHue={hueOf(todo.t3_project_id)}
        who={
          isLivePhase(phase)
            ? (agent?.address ?? null)
            : phase === "handed"
              ? (handed?.address ?? null)
              : null
        }
        prUrl={pr?.url ?? null}
        prLabel={pr?.short ?? null}
        feed={feeds[todo.id]}
        error={errors[todo.id] ?? null}
        centre={box.centre}
        selected={selectedId === box.id}
        far={far}
        onOpen={openBox}
        onStart={(id) => startTodo(id)}
        onDone={markDone}
        onPlan={(id) => setPlanTodoId(id)}
        onOpenChat={openChat}
      />
    );
  };

  const renderCanvas = () => (
    <div
      ref={stageRef}
      className={cn(
        "relative min-h-0 flex-1 overflow-hidden bg-background",
        panning ? "cursor-grabbing" : "cursor-grab",
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onDoubleClick}
    >
      {layout.regions.map((region) => {
        const hue = hueOf(region.projectId);
        const sx = viewport.w / 2 + (region.x - camera.cx) * camera.zoom;
        const sy = viewport.h / 2 + (region.y - camera.cy) * camera.zoom;
        const w = region.w * camera.zoom;
        const h = region.h * camera.zoom;
        return (
          <div
            key={region.id}
            aria-hidden
            className="pointer-events-none absolute border-2"
            style={{
              left: sx - w / 2,
              top: sy - h / 2,
              width: w,
              height: h,
              borderRadius: regionOutline(region.key),
              borderColor: hue ? `color-mix(in srgb, ${hue} 45%, transparent)` : "var(--border)",
              backgroundColor: hue
                ? `color-mix(in srgb, ${hue} 7%, transparent)`
                : "color-mix(in srgb, var(--muted) 50%, transparent)",
            }}
          />
        );
      })}
      {layout.regions.map((region) => {
        const sx = viewport.w / 2 + (region.label.x - camera.cx) * camera.zoom;
        const sy = viewport.h / 2 + (region.label.y - camera.cy) * camera.zoom;
        const name = region.projectId ? (projectNameById.get(region.projectId) ?? null) : null;
        const hue = hueOf(region.projectId);
        const counted = regionCounts(region);
        return (
          <div
            key={region.id}
            data-board-overlay=""
            className="absolute flex items-center gap-1.5"
            style={{ left: sx, top: sy }}
          >
            <button
              type="button"
              onClick={() => setCameraState(regionCamera(region, viewport))}
              className="flex items-center gap-1.5 rounded-md bg-card/80 px-1.5 py-0.5 text-xs font-semibold text-foreground backdrop-blur-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full"
                style={{ background: hue ?? "var(--muted-foreground)" }}
              />
              <span className="truncate">{name ?? <T>Unassigned</T>}</span>
            </button>
            {counted.length > 0 ? (
              <span className="rounded-sm bg-card/80 px-1 text-3xs text-muted-foreground">
                {counted}
              </span>
            ) : null}
            {region.needs > 0 ? (
              <Badge variant="warning" size="sm">
                {region.needs === 1 ? gt`1 needs you` : gt`${{ count: region.needs }} need you`}
              </Badge>
            ) : null}
            {region.failed > 0 ? (
              <Badge variant="error" size="sm">
                {gt`${{ count: region.failed }} failed`}
              </Badge>
            ) : null}
          </div>
        );
      })}
      {level === "boxes"
        ? layout.boxes.map((box) => {
            const left =
              viewport.w / 2 + (box.x - camera.cx) * camera.zoom - (box.w * camera.zoom) / 2;
            const top =
              viewport.h / 2 + (box.y - camera.cy) * camera.zoom - (box.h * camera.zoom) / 2;
            return (
              <div
                key={box.id}
                data-todo-box=""
                className="absolute"
                style={{
                  left,
                  top,
                  width: box.w * camera.zoom,
                  height: box.h * camera.zoom,
                }}
              >
                <div
                  style={{
                    width: box.w,
                    height: box.h,
                    transform: `scale(${camera.zoom})`,
                    transformOrigin: "top left",
                  }}
                >
                  {renderBox(box, "boxes")}
                </div>
              </div>
            );
          })
        : layout.boxes.map((box) => {
            if (box.form === "more") return null;
            const sx = viewport.w / 2 + (box.x - camera.cx) * camera.zoom;
            const sy = viewport.h / 2 + (box.y - camera.cy) * camera.zoom;
            return (
              <div
                key={box.id}
                data-todo-box=""
                className="absolute"
                style={{ left: sx, top: sy, transform: "translate(-50%, -50%)" }}
              >
                {renderBox(box, level)}
              </div>
            );
          })}
      {ordered.length === 0 && layout.boxes.length === 0 ? (
        <div
          data-board-overlay=""
          className="absolute inset-0 flex items-center justify-center p-6"
        >
          <Empty size="compact">
            <EmptyHeader>
              <EmptyTitle>
                <T>Nothing to do yet</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  A to-do waits here until you start it, then an agent works on it and you can
                  follow along from its box.
                </T>
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="default" size="sm" onClick={() => openNewForm("")}>
                <PlusIcon aria-hidden />
                <T>New to-do</T>
              </Button>
            </EmptyContent>
          </Empty>
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <h1 className="shrink-0 text-sm font-semibold text-foreground">
          <T>Board</T>
        </h1>
        <div className="hidden items-center gap-1 md:flex">
          {counts.needs > 0 ? (
            <Badge variant="warning" size="sm">
              {counts.needs === 1 ? gt`1 needs you` : gt`${{ count: counts.needs }} need you`}
            </Badge>
          ) : null}
          {counts.failed > 0 ? (
            <Badge variant="error" size="sm">
              {gt`${{ count: counts.failed }} failed`}
            </Badge>
          ) : null}
          {counts.working > 0 ? (
            <Badge variant="info" size="sm">
              {gt`${{ count: counts.working }} working`}
            </Badge>
          ) : null}
          {counts.review > 0 ? (
            <Badge variant="info" size="sm">
              {gt`${{ count: counts.review }} in review`}
            </Badge>
          ) : null}
          {counts.toStart > 0 ? (
            <Badge variant="secondary" size="sm">
              {gt`${{ count: counts.toStart }} to start`}
            </Badge>
          ) : null}
        </div>
        <span className="min-w-0 flex-1" />
        <select
          aria-label={gt`Filter by project`}
          value={projectFilter}
          onChange={(event) => setProjectFilter(event.target.value)}
          className="hidden h-7 max-w-40 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:block"
        >
          <option value="all">{gt`All projects`}</option>
          {projects.map((project) => (
            <option key={project.t3_project_id} value={project.t3_project_id}>
              {project.name}
            </option>
          ))}
          <option value="none">{gt`Unassigned`}</option>
        </select>
        <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
          <Button
            size="xs"
            variant={view === "canvas" ? "secondary" : "ghost-muted"}
            aria-pressed={view === "canvas"}
            onClick={() => setViewChoice("canvas")}
          >
            <LayoutGridIcon aria-hidden />
            <T>Canvas</T>
          </Button>
          <Button
            size="xs"
            variant={view === "list" ? "secondary" : "ghost-muted"}
            aria-pressed={view === "list"}
            onClick={() => setViewChoice("list")}
          >
            <ListIcon aria-hidden />
            <T>List</T>
          </Button>
        </div>
        {view === "canvas" ? (
          <div className="hidden items-center gap-0.5 sm:flex">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Fit view`}
              onClick={fitView}
            >
              <Maximize2Icon aria-hidden />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Zoom out`}
              onClick={() => zoomAt(0.8, viewport.w / 2, viewport.h / 2)}
            >
              <ZoomOutIcon aria-hidden />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Zoom in`}
              onClick={() => zoomAt(1.25, viewport.w / 2, viewport.h / 2)}
            >
              <ZoomInIcon aria-hidden />
            </Button>
          </div>
        ) : null}
        <Button size="sm" variant="default" onClick={() => openNewForm("")}>
          <PlusIcon aria-hidden />
          <T>New to-do</T>
        </Button>
        <Button
          size="sm"
          variant={doneOpen ? "secondary" : "outline"}
          aria-pressed={doneOpen}
          onClick={() => setDoneOpen((open) => !open)}
        >
          <CheckIcon aria-hidden />
          <span>{gt`Done (${{ count: doneTotal }})`}</span>
        </Button>
      </header>
      {store.error ? (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-3xs text-destructive"
        >
          <span className="min-w-0 flex-1 truncate">{store.error}</span>
          <Button size="micro" variant="outline" onClick={() => void societyActions.refresh()}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      {snapshot === null && store.loading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <Spinner size="lg" tone="muted" />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {view === "canvas" ? (
              renderCanvas()
            ) : (
              <BoardList
                items={ordered}
                projects={projects}
                projectNameById={projectNameById}
                hueOf={hueOf}
                whoOf={whoOf}
                prOf={prOfTodo}
                feeds={feeds}
                errors={errors}
                query={query}
                onQueryChange={setQuery}
                projectFilter={projectFilter}
                onProjectFilterChange={setProjectFilter}
                onAddTodo={() => openNewForm("")}
                onOpenTodo={openTodo}
                onStart={(id) => startTodo(id)}
                onPlan={(id) => setPlanTodoId(id)}
                onDone={markDone}
                onOpenChat={openChat}
                onEdit={openEdit}
                done={done}
                doneTotal={doneTotal}
                doneOpen={doneOpen}
                onDoneOpenChange={setDoneOpen}
                onReopen={reopen}
              />
            )}
          </div>
          {view === "canvas" && doneOpen ? (
            <DoneDrawer
              open
              onOpenChange={setDoneOpen}
              todos={done}
              doneTotal={doneTotal}
              projects={projects}
              onReopen={reopen}
            />
          ) : null}
          {planTodo ? (
            <PlanWindow
              key={planTodo.id}
              todo={planTodo}
              projects={projects}
              planAgent={planAgent}
              workerAgent={planWorker}
              projectHue={hueOf(planTodo.t3_project_id)}
              onClose={() => setPlanTodoId(null)}
              onOpenThread={openThread}
            />
          ) : null}
        </div>
      )}
      {undo ? (
        <div
          role="status"
          className="pointer-events-none absolute inset-x-0 bottom-4 z-50 flex justify-center px-4"
        >
          <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg">
            <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
            <span className="min-w-0 max-w-64 truncate">{gt`Done: ${{ title: undo.title }}`}</span>
            <Button size="xs" variant="outline" onClick={undoDone}>
              <Undo2Icon aria-hidden />
              <T>Undo</T>
            </Button>
            <Button
              size="icon-tiny"
              variant="ghost-muted"
              aria-label={gt`Dismiss`}
              onClick={() => setUndo(null)}
            >
              <XIcon aria-hidden />
            </Button>
          </div>
        </div>
      ) : null}
      {form ? (
        <TodoForm
          key={form.key}
          open
          mode={form.mode}
          projects={projects}
          initial={
            form.mode === "new" ? { project: form.project } : editInitial(todoRecord[form.id])
          }
          saving={formBusy}
          error={formError}
          onSubmit={(values) => submitForm(form, values)}
          onClose={() => {
            setForm(null);
            setFormError(null);
          }}
        />
      ) : null}
    </div>
  );
}
