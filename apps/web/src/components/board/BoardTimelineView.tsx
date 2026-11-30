import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as Schema from "effect/Schema";
import { useGT, useLocale } from "gt-react";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import {
  type EnvironmentBoardCard,
  type EnvironmentBoardModule,
  mutateBoard,
} from "../../state/board";
import { Button } from "../ui/button";
import { ProjectDot } from "./BoardCardItem";
import { requirementProgress, taskState, tasksOf } from "./boardTasks.logic";
import {
  TIMELINE_SCALES,
  type TimelineScale,
  actualSpan,
  addDays,
  daysBetween,
  draggedSpan,
  placeSpan,
  planSpan,
  timelineWindow,
} from "./boardTimeline.logic";
import { cardKeyString } from "./boardUiStore";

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
 * filled as its tasks get done. Opened up, a requirement shows when each task really ran. Drag a
 * bar to move its dates, an end to move one date; click an empty row to plan an undated card.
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

  const save = (card: EnvironmentBoardCard, span: { start: string; end: string }) =>
    void mutateBoard(
      card.environmentId,
      { type: "card.update", cardId: card.id, startDate: span.start, dueDate: span.end },
      failure,
    );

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
  const endDrag = (card: EnvironmentBoardCard, span: { start: string; end: string }) => {
    if (drag === null) return;
    const moved = drag.days;
    setDrag(null);
    // A press that did not move is a click: it opens the card.
    if (moved === 0) onOpenCard(card);
    else save(card, draggedSpan(span, drag.mode, moved));
  };

  const todayColumn = daysBetween(range.start, today);
  const dayLabels = Array.from({ length: range.days }, (_, index) => addDays(range.start, index));
  const label = (day: string, options: Intl.DateTimeFormatOptions) =>
    new Date(`${day}T12:00:00`).toLocaleDateString(locale, options);

  const planBar = (card: EnvironmentBoardCard) => {
    const saved = planSpan(card);
    if (saved === null) {
      return (
        <button
          type="button"
          aria-label={gt("Plan “{title}” from this day", { title: card.title })}
          className="absolute inset-0 cursor-copy outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const column = Math.floor((event.clientX - rect.left) / dayWidth);
            const start = addDays(range.start, Math.max(0, column));
            save(card, { start, end: addDays(start, scale === "week" ? 4 : 13) });
          }}
        />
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
    return (
      <div
        className={cn(
          "absolute top-1.5 bottom-1.5 flex touch-none items-stretch overflow-hidden rounded-md border select-none",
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
                top: "calc(50% - 7px)",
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
          onPointerUp={() => endDrag(card, saved)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onOpenCard(card);
            const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (step !== 0) {
              event.preventDefault();
              save(card, draggedSpan(saved, event.shiftKey ? "end" : "move", step));
            }
          }}
        >
          {single || placed.length * dayWidth < 48 ? null : card.title}
        </button>
        {single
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
                onPointerUp={() => endDrag(card, saved)}
              />
            ))}
      </div>
    );
  };

  const taskRow = (task: EnvironmentBoardCard, board: ReadonlyArray<EnvironmentBoardCard>) => {
    const byId = new Map(board.map((entry) => [entry.id, entry]));
    const state = taskState(task, byId);
    const span = actualSpan(task, today);
    const placed = span === null ? null : placeSpan(span, range);
    const waitingOn = task.blockedBy
      .map((id) => byId.get(id))
      .filter((entry) => entry !== undefined && entry.column !== "done")
      .map((entry) => entry?.title ?? "");
    return (
      <div key={keyOf(task)} className="contents">
        <button
          type="button"
          onClick={() => onOpenCard(task)}
          className="flex min-w-0 items-center gap-1.5 py-1 pr-2 pl-7 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline"
        >
          <span className="truncate">{task.title}</span>
        </button>
        <div className="relative h-6" style={{ width: trackWidth }}>
          {placed !== null ? (
            task.executor === "human" && task.column === "done" ? (
              <span
                className="absolute top-1/2 size-2.5 -translate-y-1/2 rotate-45 bg-success"
                style={{ left: (placed.from + placed.length - 1) * dayWidth + dayWidth / 2 - 5 }}
              />
            ) : (
              <span
                className={cn(
                  "absolute top-2 h-2 rounded-full",
                  state === "done" ? "bg-success/60" : "bg-info/60",
                )}
                // A task often runs for minutes; it stays visible at any scale.
                style={{
                  left: placed.from * dayWidth,
                  width: Math.max(6, placed.length * dayWidth),
                }}
              />
            )
          ) : (
            <span
              className="absolute top-1/2 -translate-y-1/2 truncate text-2xs text-muted-foreground"
              style={{ left: Math.max(0, todayColumn) * dayWidth + 4 }}
            >
              {state === "ready"
                ? task.executor === "human"
                  ? gt("Ready for you")
                  : gt("Ready to start")
                : gt("Waits on {titles}", { titles: waitingOn.join(", ") })}
            </span>
          )}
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
        <span className="text-xs text-muted-foreground tabular-nums">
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
                      <button
                        type="button"
                        onClick={() => onOpenCard(card)}
                        className={cn(
                          "min-w-0 flex-1 truncate py-1.5 text-left text-xs outline-none hover:underline focus-visible:underline",
                          card.column === "done" && "text-muted-foreground line-through",
                        )}
                      >
                        {card.title}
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
                    {expanded ? tasks.map((task) => taskRow(task, board)) : null}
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
    </div>
  );
}
