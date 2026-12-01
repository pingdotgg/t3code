import type { ScopedThreadRef } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { AlignLeftIcon, CheckIcon, PinIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { projectIconColorClassName } from "../../projectIconColors";
import { deriveProjectIdentity } from "../../projectIdentity";
import type { EnvironmentBoardCard } from "../../state/board";
import { checklistProgress } from "./board.logic";
import { DueChip, ExecutorIcon, ProgressBar, StepDots } from "./boardMarks";
import { requirementProgress, type TaskState, taskState } from "./boardTasks.logic";
import { BoardThreadRow } from "./BoardThreadRow";

/** A task's state as a small mark: a tick, a filled ring, an open ring, or a dashed one. */
export function TaskStateMark({ state }: { readonly state: TaskState }) {
  if (state === "done") {
    return (
      <span className="grid size-3 shrink-0 place-items-center rounded-full bg-success text-background">
        <CheckIcon className="size-2" strokeWidth={3.5} />
      </span>
    );
  }
  return (
    <span
      className={cn(
        "grid size-3 shrink-0 place-items-center rounded-full",
        state === "doing" && "border border-info after:size-1 after:rounded-full after:bg-info",
        state === "ready" && "border border-info",
        state === "waiting" && "border border-dashed border-muted-foreground/70",
      )}
    />
  );
}

/** Most tasks a card face lists; the rest are in the card. */
const MAX_TASK_ROWS = 2;

export function ProjectDot({ name, className }: { name: string | null; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full bg-current",
        name === null
          ? "text-muted-foreground/60"
          : projectIconColorClassName(deriveProjectIdentity(name).color),
        className,
      )}
    />
  );
}

/** A card's face: title, then the facts it has, then its threads. Details stay behind a click. */
export function BoardCardItem({
  card,
  tasks = [],
  board = [],
  projectName,
  today,
  dragging,
  onOpen,
  onOpenTask,
  onOpenThread,
}: {
  readonly card: EnvironmentBoardCard;
  /** A requirement's tasks, listed on its face under a progress bar. */
  readonly tasks?: ReadonlyArray<EnvironmentBoardCard>;
  /** The card's board, for what its tasks wait on outside it. */
  readonly board?: ReadonlyArray<EnvironmentBoardCard>;
  readonly onOpenTask?: ((task: EnvironmentBoardCard) => void) | undefined;
  readonly projectName: string | null;
  readonly today: string;
  readonly dragging?: boolean | undefined;
  readonly onOpen: () => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const progress = checklistProgress(card.details);
  const hasDetails = card.details.trim().length > 0;
  const done = card.column === "done";
  const taskById = new Map(
    [...board, ...tasks]
      .filter((entry) => entry.environmentId === card.environmentId)
      .map((entry) => [entry.id, entry]),
  );
  const taskProgress = tasks.length > 0 ? requirementProgress(tasks, taskById) : null;
  // The face shows what matters now: work under way and the user's own ready tasks first, then
  // what can start, then what waits. Finished tasks are in the bar.
  const rank = { doing: 0, ready: 1, waiting: 2, done: 3 } as const;
  const shownTasks = tasks
    .filter((task) => taskState(task, taskById) !== "done")
    .toSorted(
      (a, b) =>
        rank[taskState(a, taskById)] - rank[taskState(b, taskById)] ||
        Number(b.executor === "human") - Number(a.executor === "human"),
    )
    .slice(0, MAX_TASK_ROWS);
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className={cn(
        "flex cursor-pointer flex-col gap-1 rounded-lg border border-border bg-card px-2.5 py-2 text-left outline-none transition-shadow hover:border-ring/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        dragging && "shadow-lg",
        done && "opacity-60",
      )}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <span
          className={cn(
            "min-w-0 flex-1 text-sm leading-5 font-medium break-words text-foreground",
            done && "font-normal text-muted-foreground line-through decoration-1",
          )}
        >
          {card.title}
        </span>
        {hasDetails ? (
          <AlignLeftIcon
            aria-label={gt("Has details")}
            className="mt-1 size-3 shrink-0 text-muted-foreground/60"
          />
        ) : null}
        {card.pinned ? (
          <PinIcon aria-label={gt("Pinned")} className="mt-1 size-3 shrink-0 text-primary" />
        ) : null}
      </div>
      {card.dueDate !== null || projectName !== null || progress !== null ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
          {card.dueDate === null ? null : done ? (
            <span className="rounded bg-secondary px-1.5 tabular-nums">
              {card.dueDate.slice(5).replace("-", "/")}
            </span>
          ) : (
            <DueChip dueDate={card.dueDate} today={today} />
          )}
          {projectName !== null ? (
            <span className="flex min-w-0 items-center gap-1">
              <ProjectDot name={projectName} />
              <span className="truncate">{projectName}</span>
            </span>
          ) : null}
          {progress !== null && taskProgress === null ? (
            <span className="ml-auto tabular-nums">
              {progress.done}/{progress.total}
            </span>
          ) : null}
          {taskProgress !== null ? (
            <span className="ml-auto tabular-nums">
              {taskProgress.done}/{taskProgress.total}
            </span>
          ) : null}
        </div>
      ) : null}
      {taskProgress !== null ? (
        <div className="flex flex-col gap-1">
          <span className="flex items-center">
            <ProgressBar progress={taskProgress} />
          </span>
          {done ? null : (
            <div className="flex flex-col">
              {shownTasks.map((task) => {
                const state = taskState(task, taskById);
                return (
                  <button
                    key={task.id}
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (onOpenTask) onOpenTask(task);
                      else onOpen();
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                    className={cn(
                      "flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm py-0.5 text-left text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      state === "done" || state === "waiting"
                        ? "text-muted-foreground"
                        : "text-foreground",
                    )}
                  >
                    <TaskStateMark state={state} />
                    <span
                      className={cn("min-w-0 flex-1 truncate", state === "done" && "line-through")}
                    >
                      {task.title}
                    </span>
                    {state === "doing" ? <StepDots steps={task.steps} /> : null}
                    <ExecutorIcon executor={task.executor} />
                  </button>
                );
              })}
              {shownTasks.length > 0 && tasks.length > shownTasks.length ? (
                <span className="pl-4.5 text-2xs text-muted-foreground">
                  {gt("All {count} tasks", { count: tasks.length })}
                </span>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
      {card.threadIds.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          {card.threadIds.map((threadId) => (
            <BoardThreadRow
              key={threadId}
              environmentId={card.environmentId}
              threadId={threadId}
              onOpen={() => onOpenThread(scopeThreadRef(card.environmentId, threadId))}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
