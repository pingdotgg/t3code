import { blockerHolds, blockersOf } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as Schema from "effect/Schema";
import { useGT, useLocale } from "gt-react";
import {
  CalendarPlusIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type PointerEvent as ReactPointerEvent, type ReactNode, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import {
  type EnvironmentBoardCard,
  type EnvironmentBoardModule,
  mutateBoard,
} from "../../state/board";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { dayKey } from "./board.logic";
import { ProjectDot, TaskStateMark } from "./BoardCardItem";
import { ExecutorIcon, WAITING_SWATCH } from "./boardMarks";
import { requirementProgress, stepProgress, taskState, tasksOf } from "./boardTasks.logic";
import {
  TIMELINE_SCALES,
  type TimelineScale,
  actualSpan,
  addDays,
  daysBetween,
  draggedDates,
  draggedSpan,
  outsidePlan,
  placeSpan,
  planSpan,
  timelineWindow,
} from "./boardTimeline.logic";
import { cardKeyString, useBoardUiStore } from "./boardUiStore";

const ScaleSchema = Schema.Literals(["week", "month"]);
const LABEL_WIDTH = "14rem";

type DragMode = "move" | "start" | "end";

interface Drag {
  readonly key: string;
  readonly mode: DragMode;
  readonly x: number;
  readonly days: number;
}

/**
 * When things happen: one row per requirement or card, its planned span from start to due date,
 * filled as its tasks get done. Opened up, a requirement shows each task's own plan and, under it,
 * when the task really ran. Drag a bar to move its dates, an end to move one date; click an empty
 * row to plan an undated card. Moving a requirement leaves its tasks' dates alone.
 */
export function BoardTimelineView({
  modules,
  cards,
  projects,
  today,
  onOpenCard,
}: {
  readonly modules: ReadonlyArray<EnvironmentBoardModule>;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly today: string;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
}) {
  const gt = useGT();
  const setExpandedTask = useBoardUiStore((state) => state.setExpandedTask);
  const locale = useLocale();
  const [scale, setScale] = useLocalStorage<TimelineScale, TimelineScale>(
    "t3code:board:timeline-scale",
    "week",
    ScaleSchema,
  );
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [drag, setDrag] = useState<Drag | null>(null);
  const range = timelineWindow(scale, today, offset);
  const { dayWidth } = TIMELINE_SCALES[scale];
  const trackWidth = range.days * dayWidth;
  const keyOf = (card: EnvironmentBoardCard) =>
    cardKeyString({ environmentId: card.environmentId, cardId: card.id });
  const failure = gt("Could not move the card's dates");

  const live = cards.filter((card) => card.archivedAt === null);
  const sameBoard = (card: EnvironmentBoardCard) =>
    live.filter((entry) => entry.environmentId === card.environmentId);
  const projectOf = (card: EnvironmentBoardCard) =>
    projects.find(
      (project) => project.environmentId === card.environmentId && project.id === card.projectId,
    ) ?? null;
  const top = live
    .filter((card) => card.parentCardId === null)
    .toSorted(
      (a, b) =>
        (planSpan(a)?.start ?? "9999").localeCompare(planSpan(b)?.start ?? "9999") ||
        a.createdAt.localeCompare(b.createdAt),
    );
  const groups = new Map<string, { name: string | null; cards: Array<EnvironmentBoardCard> }>();
  // Rows group by module, else by project.
  for (const card of top) {
    const module = modules.find(
      (entry) => entry.environmentId === card.environmentId && entry.id === card.moduleId,
    );
    const project = projectOf(card);
    const key =
      module !== undefined
        ? `module:${module.environmentId}:${module.id}`
        : project === null
          ? ""
          : `${project.environmentId}:${project.id}`;
    const group = groups.get(key) ?? { name: module?.name ?? project?.title ?? null, cards: [] };
    group.cards.push(card);
    groups.set(key, group);
  }

  const save = (card: EnvironmentBoardCard, dates: { startDate?: string; dueDate?: string }) =>
    void mutateBoard(
      card.environmentId,
      { type: "card.update", cardId: card.id, ...dates },
      failure,
    );
  const saveDrag = (card: EnvironmentBoardCard, mode: DragMode, days: number) => {
    const dates = draggedDates(card, mode, days);
    if (dates !== null) save(card, dates);
  };

  const beginDrag = (event: ReactPointerEvent, card: EnvironmentBoardCard, mode: DragMode) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ key: keyOf(card), mode, x: event.clientX, days: 0 });
  };
  const moveDrag = (event: ReactPointerEvent) => {
    if (drag === null) return;
    const days = Math.round((event.clientX - drag.x) / dayWidth);
    if (days !== drag.days) setDrag({ ...drag, days });
  };
  const endDrag = (card: EnvironmentBoardCard, open: () => void) => {
    if (drag === null) return;
    const moved = drag.days;
    setDrag(null);
    // A press that did not move is a click: it opens the card.
    if (moved === 0) open();
    else saveDrag(card, drag.mode, moved);
  };

  /** A task opens inside its requirement, expanded there. */
  const openTask = (task: EnvironmentBoardCard) => {
    const requirement = sameBoard(task).find((entry) => entry.id === task.parentCardId);
    if (requirement === undefined) return onOpenCard(task);
    setExpandedTask(keyOf(requirement), task.id);
    onOpenCard(requirement);
  };

  /** When a task really ran, as times and how long it took, for the hover on its mark. */
  const workedLabel = (task: EnvironmentBoardCard) => {
    if (task.startedAt === null) return "";
    const from = new Date(task.startedAt);
    const to =
      task.column === "done" && task.completedAt !== null ? new Date(task.completedAt) : null;
    const end = to ?? new Date();
    const time = (date: Date) =>
      date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
    const dateTime = (date: Date) =>
      date.toLocaleString(locale, {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    const sameDay = dayKey(from) === dayKey(end);
    const minutes = Math.max(1, Math.round((end.getTime() - from.getTime()) / 60_000));
    const [value, unit] =
      minutes < 60
        ? [minutes, "minute"]
        : minutes < 48 * 60
          ? [Math.round(minutes / 60), "hour"]
          : [Math.round(minutes / 1440), "day"];
    const length = new Intl.NumberFormat(locale, {
      style: "unit",
      unit,
      unitDisplay: "long",
    }).format(value);
    return `${dateTime(from)} – ${
      to === null
        ? gt("now", { $context: "a task still being worked on" })
        : sameDay
          ? time(to)
          : dateTime(to)
    } · ${length}`;
  };

  const todayColumn = daysBetween(range.start, today);
  const dayLabels = Array.from({ length: range.days }, (_, index) => addDays(range.start, index));
  const label = (day: string, options: Intl.DateTimeFormatOptions) =>
    new Date(`${day}T12:00:00`).toLocaleDateString(locale, options);

  /**
   * A card's planned span. A requirement's bar carries its title and fills as its tasks get done;
   * a task's is a slimmer bar above the line of when it really ran. With no dates, the row is a
   * target: click a day to plan it from there.
   */
  const planBar = (card: EnvironmentBoardCard, hint?: ReactNode) => {
    const isTask = card.parentCardId !== null;
    const saved = planSpan(card);
    if (saved === null) {
      if (card.column === "done") return null;
      return (
        <button
          type="button"
          aria-label={gt("Plan “{title}” from this day", { title: card.title })}
          className="absolute inset-0 cursor-copy outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={(event) => {
            // A key press has no pointer: it plans from today, or the window's first day.
            const rect = event.currentTarget.getBoundingClientRect();
            const column =
              event.detail === 0
                ? Math.min(range.days - 1, todayColumn)
                : Math.floor((event.clientX - rect.left) / dayWidth);
            const start = addDays(range.start, Math.max(0, column));
            const days = isTask ? (scale === "week" ? 1 : 6) : scale === "week" ? 4 : 13;
            save(card, { startDate: start, dueDate: addDays(start, days) });
          }}
        >
          {hint}
        </button>
      );
    }
    const key = keyOf(card);
    const span =
      drag !== null && drag.key === key ? draggedSpan(saved, drag.mode, drag.days) : saved;
    const placed = placeSpan(span, range);
    if (placed === null) return null;
    const tasks = tasksOf(sameBoard(card), card.id);
    const byId = new Map(sameBoard(card).map((entry) => [entry.id, entry]));
    const progress = tasks.length > 0 ? requirementProgress(tasks, byId) : null;
    const share =
      progress === null
        ? card.column === "done"
          ? 1
          : 0
        : progress.done / Math.max(1, tasks.length);
    const done = card.column === "done";
    const overdue = !done && card.dueDate !== null && card.dueDate < today;
    const single = span.start === span.end && card.startDate === null;
    const open = () => (isTask ? openTask(card) : onOpenCard(card));
    return (
      <div
        className={cn(
          "absolute flex touch-none items-stretch overflow-hidden rounded-md border select-none",
          isTask ? "top-0.75 h-3.5" : "top-1.5 bottom-1.5",
          done
            ? "border-border bg-muted"
            : overdue
              ? "border-destructive/60 bg-destructive/12"
              : "border-primary/50 bg-primary/12",
          single && "rotate-45 rounded-xs",
          drag?.key === key && "ring-2 ring-ring ring-inset",
        )}
        style={
          single
            ? {
                left: placed.from * dayWidth + dayWidth / 2 - 7,
                width: 14,
                top: isTask ? 3 : "calc(50% - 7px)",
                bottom: "auto",
                height: 14,
              }
            : { left: placed.from * dayWidth, width: placed.length * dayWidth }
        }
      >
        {single ? null : (
          <span
            aria-hidden
            className={cn(
              "absolute inset-y-0 left-0",
              done ? "bg-muted-foreground/25" : overdue ? "bg-destructive/40" : "bg-primary/45",
            )}
            style={{ width: `${share * 100}%` }}
          />
        )}
        <button
          type="button"
          aria-label={gt("“{title}”, {start} to {end}. Drag to move", {
            title: card.title,
            start: span.start,
            end: span.end,
          })}
          className="relative min-w-0 flex-1 cursor-grab truncate px-1.5 text-left text-2xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing"
          onPointerDown={(event) => beginDrag(event, card, "move")}
          onPointerMove={moveDrag}
          onPointerUp={() => endDrag(card, open)}
          onKeyDown={(event) => {
            if (event.key === "Enter") open();
            const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (step !== 0) {
              event.preventDefault();
              saveDrag(card, event.shiftKey && !single ? "end" : "move", step);
            }
          }}
        >
          {/* A task's name is in its row's label already. */}
          {single || isTask || placed.length * dayWidth < 48 ? null : card.title}
        </button>
        {/* A bar too short for edges and a middle only moves; its dates change in the card. */}
        {single || placed.length * dayWidth < 24
          ? null
          : (["start", "end"] as const).map((mode) => (
              <span
                key={mode}
                aria-hidden
                className={cn(
                  "absolute inset-y-0 w-1.5 cursor-ew-resize hover:bg-primary/40",
                  mode === "start" ? "left-0" : "right-0",
                )}
                onPointerDown={(event) => beginDrag(event, card, mode)}
                onPointerMove={moveDrag}
                onPointerUp={() => endDrag(card, open)}
              />
            ))}
      </div>
    );
  };

  const taskRow = (
    task: EnvironmentBoardCard,
    requirement: EnvironmentBoardCard,
    board: ReadonlyArray<EnvironmentBoardCard>,
  ) => {
    const byId = new Map(board.map((entry) => [entry.id, entry]));
    const state = taskState(task, byId);
    const planned = planSpan(task) !== null;
    const span = actualSpan(task, today);
    const placed = span === null ? null : placeSpan(span, range);
    const steps = state === "done" ? null : stepProgress(task.steps);
    const outside = state !== "done" && outsidePlan(task, requirement);
    const waitingOn = blockersOf(task, byId)
      .map((id) => byId.get(id))
      .filter((entry) => blockerHolds(entry, board))
      .map((entry) => entry?.title ?? "");
    // What an unplanned task is waiting for, next to the mark that says it has no dates; after
    // today's column once work began, so the line of that work stays clear.
    const hint = (
      <span
        className="pointer-events-none absolute top-1/2 flex -translate-y-1/2 items-center gap-1.5 text-2xs whitespace-nowrap text-muted-foreground"
        style={{ left: (Math.max(0, todayColumn) + (span === null ? 0 : 1)) * dayWidth + 4 }}
      >
        <span className="flex items-center gap-1 rounded-full border border-dashed border-border px-1.5">
          <CalendarPlusIcon className="size-3" />
          {gt("Not scheduled", { $context: "a task with no planned dates" })}
        </span>
        {state === "ready"
          ? task.executor === "human"
            ? gt("Ready for you")
            : gt("Ready to start")
          : state === "waiting"
            ? gt("Waits on {titles}", { titles: waitingOn.join(", ") })
            : null}
      </span>
    );
    return (
      <div key={keyOf(task)} className="contents">
        <button
          type="button"
          onClick={() => openTask(task)}
          className="sticky left-0 z-10 flex min-w-0 items-center gap-1.5 bg-card py-1 pr-2 pl-7 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline"
        >
          <TaskStateMark state={state} />
          <span className="min-w-0 flex-1 truncate">{task.title}</span>
          {outside ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    role="img"
                    aria-label={gt("Outside the requirement's plan")}
                    className="shrink-0 text-warning-foreground"
                  />
                }
              >
                <TriangleAlertIcon aria-hidden className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">{gt("Outside the requirement's plan")}</TooltipPopup>
            </Tooltip>
          ) : null}
          {steps !== null ? (
            <span className="shrink-0 text-2xs tabular-nums">
              {gt("{done}/{total} steps", { done: steps.done, total: steps.total })}
            </span>
          ) : null}
          <ExecutorIcon executor={task.executor} />
        </button>
        <div className="relative h-7" style={{ width: trackWidth }}>
          {planBar(task, hint)}
          {placed !== null && span !== null ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    role="img"
                    aria-label={workedLabel(task)}
                    className={cn(
                      "absolute rounded-full",
                      state === "done" ? "bg-success/70" : "bg-info/70",
                      planned ? "top-5 h-1" : "top-1/2 h-1.5 -translate-y-1/2",
                      // Work that began and ended on one day is a point in time, not a day's span.
                      span.start === span.end && "size-2",
                      span.start === span.end && planned && "top-4.5",
                    )}
                    style={
                      span.start === span.end
                        ? { left: placed.from * dayWidth + dayWidth / 2 - 4 }
                        : { left: placed.from * dayWidth, width: placed.length * dayWidth }
                    }
                  />
                }
              />
              <TooltipPopup side="top">{workedLabel(task)}</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt("Earlier")}
          onClick={() => setOffset(offset - 1)}
        >
          <ChevronLeftIcon />
        </Button>
        <Button size="xs" variant="outline" onClick={() => setOffset(0)} disabled={offset === 0}>
          {gt("Today", { $context: "timeline button that scrolls back to today" })}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt("Later")}
          onClick={() => setOffset(offset + 1)}
        >
          <ChevronRightIcon />
        </Button>
        <span className="text-sm font-medium tabular-nums">
          {label(range.start, { month: "short", day: "numeric" })} –{" "}
          {label(addDays(range.start, range.days - 1), { month: "short", day: "numeric" })}
        </span>
        <span className="flex-1" />
        <div className="flex rounded-lg bg-secondary p-0.5" role="tablist">
          {(["week", "month"] as const).map((entry) => (
            <button
              key={entry}
              type="button"
              role="tab"
              aria-selected={scale === entry}
              onClick={() => {
                setScale(entry);
                setOffset(0);
              }}
              className={cn(
                "cursor-pointer rounded-md px-3 py-0.5 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                scale === entry && "bg-background font-medium text-foreground shadow-xs",
              )}
            >
              {entry === "week" ? gt("Weeks") : gt("Months")}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-card">
        <div
          className="relative grid"
          style={{ gridTemplateColumns: `${LABEL_WIDTH} ${trackWidth}px`, width: "max-content" }}
        >
          <div className="sticky top-0 left-0 z-20 border-b border-border bg-card" />
          <div className="sticky top-0 z-10 flex border-b border-border bg-card">
            {dayLabels.map((day) => {
              const first = day.endsWith("-01");
              const monday = new Date(`${day}T12:00:00`).getDay() === 1;
              const show = scale === "week" ? true : first;
              return (
                <span
                  key={day}
                  className={cn(
                    "shrink-0 border-l py-1 text-center text-2xs text-muted-foreground tabular-nums",
                    monday || first ? "border-border" : "border-transparent",
                    day === today && "font-semibold text-foreground",
                  )}
                  style={{ width: dayWidth }}
                >
                  {/* Bare numbers: a localized "17日" does not fit a day's column. The month shows
                      only where it changes; the range above names the first day's. */}
                  {show
                    ? scale === "week"
                      ? first
                        ? `${Number(day.slice(5, 7))}/${Number(day.slice(8))}`
                        : Number(day.slice(8))
                      : label(day, { month: "short" })
                    : null}
                </span>
              );
            })}
          </div>

          {groups.size === 0 ? (
            <p className="col-span-2 px-3 py-6 text-sm text-muted-foreground">
              {gt("No cards yet.")}
            </p>
          ) : null}
          {[...groups.values()].map((group) => (
            <div key={group.name ?? ""} className="contents">
              <div className="sticky left-0 z-10 col-span-1 flex items-center gap-1.5 border-b border-border bg-secondary/60 px-2 py-1 text-xs font-medium">
                <ProjectDot name={group.name} />
                <span className="truncate">{group.name ?? gt("No project")}</span>
              </div>
              <div className="border-b border-border bg-secondary/60" />
              {group.cards.map((card) => {
                const key = keyOf(card);
                const board = sameBoard(card);
                const tasks = tasksOf(board, card.id);
                const expanded = open.has(key);
                const done = tasks.filter((task) => task.column === "done").length;
                const whole =
                  card.partOfCardId === null
                    ? undefined
                    : board.find((entry) => entry.id === card.partOfCardId);
                return (
                  <div key={key} className="contents">
                    <div className="sticky left-0 z-10 flex min-w-0 items-center gap-1 border-b border-border/60 bg-card px-2">
                      {tasks.length > 0 ? (
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-label={expanded ? gt("Hide tasks") : gt("Show tasks")}
                          onClick={() => {
                            const next = new Set(open);
                            if (expanded) next.delete(key);
                            else next.add(key);
                            setOpen(next);
                          }}
                          className="cursor-pointer rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                        >
                          <ChevronDownIcon
                            className={cn(
                              "size-3.5 transition-transform",
                              !expanded && "-rotate-90",
                            )}
                          />
                        </button>
                      ) : (
                        <span className="w-3.5 shrink-0" />
                      )}
                      {card.column !== "done" && card.dueDate !== null && card.dueDate < today ? (
                        <TriangleAlertIcon
                          role="img"
                          aria-label={gt("Overdue")}
                          className="size-3 shrink-0 text-destructive-foreground"
                        />
                      ) : null}
                      <button
                        type="button"
                        onClick={() => onOpenCard(card)}
                        className={cn(
                          "min-w-0 flex-1 truncate py-1.5 text-left text-xs outline-none hover:underline focus-visible:underline",
                          card.column === "done" && "text-muted-foreground line-through",
                        )}
                      >
                        {card.title}
                        {whole === undefined ? null : (
                          <span className="text-muted-foreground">
                            {" · "}
                            {gt("part of {title}", { title: whole.title })}
                          </span>
                        )}
                      </button>
                      {tasks.length > 0 ? (
                        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                          {done}/{tasks.length}
                        </span>
                      ) : null}
                    </div>
                    <div
                      className="relative border-b border-border/60"
                      style={{ width: trackWidth }}
                    >
                      {planBar(card)}
                    </div>
                    {expanded ? tasks.map((task) => taskRow(task, card, board)) : null}
                  </div>
                );
              })}
            </div>
          ))}
          {todayColumn >= 0 && todayColumn < range.days ? (
            <span
              aria-hidden
              className="pointer-events-none absolute top-0 bottom-0 z-0 w-px bg-destructive/70"
              style={{
                left: `calc(${LABEL_WIDTH} + ${todayColumn * dayWidth + dayWidth / 2}px)`,
              }}
            />
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-0.5 text-2xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span
            aria-hidden
            className="h-2.5 w-5 rounded-sm border border-primary/50 bg-primary/12"
          />
          {gt("Planned", { $context: "timeline legend: a requirement's planned span" })}
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-1.5 w-5 rounded-full bg-info/60" />
          {gt("Worked on", { $context: "timeline legend: when a task was actually worked on" })}
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="size-2 rotate-45 border border-primary/50 bg-primary/12" />
          {gt("Due date only", { $context: "timeline legend" })}
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className={cn("size-2 rounded-full", WAITING_SWATCH)} />
          {gt("Not started", { $context: "timeline legend" })}
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-3 w-px bg-destructive/70" />
          {gt("Today", { $context: "timeline legend: the line marking today" })}
        </span>
      </div>
    </div>
  );
}
