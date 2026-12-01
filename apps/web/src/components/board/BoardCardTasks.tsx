import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type BoardCardId,
  type BoardCardSummary,
  type BoardColumn,
  type BoardModuleTemplate,
  type BoardSummaryInput,
  type BoardTaskStep,
  blockerHolds,
  blockersOf,
  MAX_TASK_STEPS,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  ClipboardListIcon,
  ClockIcon,
  FileDiffIcon,
  FlagIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  ListIcon,
  ListOrderedIcon,
  ListPlusIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  Undo2Icon,
  UserIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import {
  deleteCardWithUndo,
  type EnvironmentBoardCard,
  mutateBoard,
  newBoardCardId,
} from "../../state/board";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuSeparator,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Textarea } from "../ui/textarea";
import { TaskStateMark } from "./BoardCardItem";
import { BoardTaskGraph } from "./BoardTaskGraph";
import {
  isSubRequirement,
  openTasksOf,
  parseDecisionLines,
  parseStepLines,
  planIdsOf,
  planRowsOf,
  requirementProgress,
  stepLine,
  stepProgress,
  type TaskRun,
  taskState,
  tasksOf,
  toggleOpen,
} from "./boardTasks.logic";
import { ExecutorIcon, ProgressBar, StepDots } from "./boardMarks";
import { RequirementProgressBar, RunningFor, TaskRunMark, useTaskRuns } from "./boardTaskRun";
import { cardKeyString, useBoardUiStore } from "./boardUiStore";
import { applyTemplate, useTemplateLabels, useTemplateSteps } from "./boardTemplates";
import { useBoardColumnLabels } from "./useBoardColumnLabels";

const sameBoard = (cards: ReadonlyArray<EnvironmentBoardCard>, card: EnvironmentBoardCard) =>
  cards.filter((entry) => entry.environmentId === card.environmentId);

/** A requirement's tasks, in plan order, with a line to add one. */
export function RequirementTasks({
  card,
  cards,
  drafts = [],
  template = "general",
  onOpenCard,
  onOpenThread,
}: {
  readonly card: EnvironmentBoardCard;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  /** Tasks an agent planned that wait for the user, shown with the plan's confirm. */
  readonly drafts?: ReadonlyArray<EnvironmentBoardCard>;
  /** The card's module's usual split, offered while it has no tasks. */
  readonly template?: BoardModuleTemplate;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const ui = useBoardUiStore();
  const requirementKey = cardKeyString({ environmentId: card.environmentId, cardId: card.id });
  const templateLabels = useTemplateLabels();
  const templateSteps = useTemplateSteps();
  const [applying, setApplying] = useState(false);
  const [title, setTitle] = useState("");
  const [executor, setExecutor] = useState<"agent" | "human">("agent");
  const board = sameBoard(cards, card);
  const tasks = tasksOf(board, card.id);
  // Its tasks and its sub-requirements, in plan order; the plan waiting for the user likewise.
  const rows = planRowsOf(board, card.id);
  const planBoard = sameBoard(drafts, card);
  const planRows = planRowsOf(planBoard, card.id);
  const byId = new Map(board.map((entry) => [entry.id, entry]));
  const progress = tasks.length > 0 ? requirementProgress(tasks, byId) : null;
  const openIds = openTasksOf(tasks, ui.expandedTasks[requirementKey]);
  const runOf = useTaskRuns();
  const columnLabels = useBoardColumnLabels();
  // The task whose send-back note is being written, opened in place.
  const [sendingBack, setSendingBack] = useState<string | null>(null);
  // The graph needs something to draw; without tasks the empty state shows either way.
  const canGraph = rows.length > 0 || planRows.length > 0;
  const graph = canGraph && ui.taskViews[requirementKey] === "graph";
  const subTasksOf = (sub: EnvironmentBoardCard) => tasksOf(sub.draft ? planBoard : board, sub.id);
  // What still holds a row back, what its requirement waits on included.
  const holding = (row: EnvironmentBoardCard) =>
    blockersOf(row, byId).flatMap((id) => {
      const blocker = byId.get(id);
      return blocker !== undefined && blockerHolds(blocker, board) ? [blocker] : [];
    });
  const toggle = (id: string) => {
    if (openIds.has(id)) setSendingBack(null);
    ui.setOpenTasks(requirementKey, toggleOpen(openIds, id));
  };

  const add = async () => {
    const next = title.trim().slice(0, 200);
    if (next.length === 0) return;
    setTitle("");
    await mutateBoard(
      card.environmentId,
      {
        type: "card.create",
        cardId: newBoardCardId(),
        title: next,
        parentCardId: card.id,
        executor,
      },
      gt("Could not add the task"),
    );
  };

  return (
    <section className="mt-5" aria-labelledby="board-card-tasks-heading">
      <div className="mb-1.5 flex items-center gap-2">
        <h3 id="board-card-tasks-heading" className="text-xs font-medium text-muted-foreground">
          {gt("Tasks")}
        </h3>
        {progress !== null && !graph ? (
          <>
            <RequirementProgressBar
              progress={progress}
              working={tasks.some((task) => runOf(task).kind === "working")}
              className="max-w-32"
            />
            <span className="text-2xs text-muted-foreground tabular-nums">
              {progress.done}/{progress.total}
            </span>
          </>
        ) : null}
        {canGraph ? (
          <div
            role="group"
            aria-label={gt("Show tasks as")}
            className="ml-auto flex shrink-0 rounded-md border border-border p-px"
          >
            {[
              {
                view: "list" as const,
                icon: ListIcon,
                label: gt("List", { $context: "show tasks as a list" }),
              },
              {
                view: "graph" as const,
                icon: WorkflowIcon,
                label: gt("Graph", { $context: "show tasks as a graph of what waits on what" }),
              },
            ].map((option) => {
              const on = (option.view === "graph") === graph;
              return (
                <button
                  key={option.view}
                  type="button"
                  aria-pressed={on}
                  onClick={() => ui.setTaskView(requirementKey, option.view)}
                  className={cn(
                    "flex cursor-pointer items-center gap-1 rounded-sm px-1.5 py-0.5 text-2xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    on
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <option.icon aria-hidden className="size-3" />
                  {option.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
      {graph ? (
        <BoardTaskGraph
          requirement={card}
          tasks={rows}
          drafts={planRows}
          cards={board}
          subTasksOf={subTasksOf}
          onOpenCard={onOpenCard}
          onOpenThread={onOpenThread}
        />
      ) : rows.length === 0 && planRows.length === 0 ? (
        <div className="mb-2 flex flex-col items-start gap-1.5">
          <p className="text-xs text-muted-foreground">
            {gt(
              "Split it into tasks when it is more than one sitting. The card then moves with its tasks.",
            )}
          </p>
          {templateSteps[template].length > 0 ? (
            <Button
              size="xs"
              variant="outline"
              disabled={applying}
              onClick={() => {
                setApplying(true);
                void applyTemplate(
                  card,
                  templateSteps[template],
                  gt("Could not add the task"),
                ).then(() => setApplying(false));
              }}
            >
              <ListPlusIcon />
              {gt("Split by the {template} template", { template: templateLabels[template] })}
            </Button>
          ) : null}
        </div>
      ) : rows.length === 0 ? null : (
        <div className="mb-2 flex flex-col rounded-md border border-border py-0.5">
          {rows.map((row) => {
            const open = openIds.has(row.id);
            if (isSubRequirement(row)) {
              const own = subTasksOf(row);
              const ownProgress = own.length > 0 ? requirementProgress(own, byId) : null;
              // Its tasks all done, the work this requirement waits on is in.
              const state =
                ownProgress !== null && ownProgress.done === ownProgress.total
                  ? "done"
                  : taskState(row, byId);
              const waitingOn = state === "waiting" ? holding(row) : [];
              return (
                <div
                  key={row.id}
                  className="flex min-w-0 flex-col border-l-2 border-l-primary bg-primary/6"
                >
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => toggle(row.id)}
                    className="flex min-w-0 cursor-pointer items-center gap-2 px-2 py-1.5 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <ChevronRightIcon
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground/60 transition-transform",
                        open && "rotate-90",
                      )}
                      aria-hidden
                    />
                    <TaskStateMark state={state} />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            "truncate font-medium",
                            state === "done" && "text-muted-foreground line-through",
                          )}
                        >
                          {row.title}
                        </span>
                        <SubRequirementTag />
                      </span>
                      {waitingOn.length > 0 ? (
                        <span className="block truncate text-2xs text-muted-foreground">
                          {gt("Waits on {titles}", {
                            titles: waitingOn
                              .map((blocker) => waitLabel(blocker, board, gt, card.id))
                              .join(", "),
                          })}
                        </span>
                      ) : null}
                    </span>
                    {ownProgress !== null ? (
                      <>
                        <ProgressBar progress={ownProgress} className="w-12 flex-none" />
                        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                          {ownProgress.done}/{ownProgress.total}
                        </span>
                      </>
                    ) : null}
                    <WhereChip where="new" />
                  </button>
                  {open ? (
                    <SubRequirementInPlace
                      sub={row}
                      tasks={own}
                      byId={byId}
                      onOpenCard={onOpenCard}
                    />
                  ) : null}
                </div>
              );
            }
            const task = row;
            const state = taskState(task, byId);
            const waitingOn = holding(task);
            // An agent's addition can be taken back until someone starts it.
            const undoable =
              task.addedByAgent && task.column === "todo" && task.threadIds.length === 0;
            const steps = stepProgress(task.steps);
            const run = runOf(task);
            // A requirement's thread moves on to its next task; the done one keeps a note of it.
            const thread = task.threadIds.at(-1) ?? task.pastThreadIds.at(-1);
            const canSendBack =
              (task.column === "review" || task.column === "done") && thread !== undefined;
            return (
              <div key={task.id} className="flex min-w-0 flex-col">
                <div className="flex min-w-0 items-center hover:bg-accent/50">
                  {/* The row opens in place; the task's full card is one click further, from it. */}
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => toggle(task.id)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <ChevronRightIcon
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground/60 transition-transform",
                        open && "rotate-90",
                      )}
                      aria-hidden
                    />
                    <TaskRunMark state={state} run={run.kind} />
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          "block truncate",
                          state === "done" && "text-muted-foreground line-through",
                        )}
                      >
                        {task.title}
                      </span>
                      {state === "done" && task.summaryHeadline !== null ? (
                        <span className="block truncate text-2xs text-muted-foreground">
                          “{task.summaryHeadline}”
                        </span>
                      ) : run.kind === "waiting" ? (
                        <span className="block truncate text-2xs text-warning-foreground">
                          {gt("Waiting for your reply")}
                        </span>
                      ) : !open && state === "doing" && steps?.current != null ? (
                        <span className="block truncate text-2xs text-info-foreground">
                          {gt("Now: {step}", { step: steps.current })}
                        </span>
                      ) : waitingOn.length > 0 ? (
                        <span className="block truncate text-2xs text-muted-foreground">
                          {gt("Waits on {titles}", {
                            titles: waitingOn
                              .map((blocker) => waitLabel(blocker, board, gt, card.id))
                              .join(", "),
                          })}
                        </span>
                      ) : null}
                    </span>
                    {run.kind === "working" && run.since !== null ? (
                      <RunningFor environmentId={task.environmentId} since={run.since} />
                    ) : null}
                    {/* Open, the steps below say it all; closed, the dots stand in for them. */}
                    {!open && state !== "done" ? <StepDots steps={task.steps} /> : null}
                    {/* The user's own task waits on them; an agent's is done in the requirement thread. */}
                    {task.executor === "human" ? (
                      <ExecutorIcon executor="human" />
                    ) : (
                      <WhereChip where="home" />
                    )}
                    {task.addedByAgent ? (
                      <span className="rounded bg-info/14 px-1 text-2xs text-info-foreground">
                        {gt("Added by AI")}
                      </span>
                    ) : null}
                  </button>
                  {run.kind === "waiting" && thread !== undefined ? (
                    <Button
                      size="xs"
                      variant="outline"
                      className="mr-1"
                      onClick={() => onOpenThread(scopeThreadRef(task.environmentId, thread))}
                    >
                      <MessageSquareIcon />
                      {gt("Open thread")}
                    </Button>
                  ) : null}
                  {undoable ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="mr-1"
                      aria-label={gt("Take back “{title}”", { title: task.title })}
                      onClick={() =>
                        void mutateBoard(
                          task.environmentId,
                          { type: "card.undoAdd", cardId: task.id },
                          gt("Could not take the task back"),
                        )
                      }
                    >
                      <Undo2Icon />
                    </Button>
                  ) : null}
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          className="mr-1"
                          aria-label={gt("More actions for “{title}”", { title: task.title })}
                        />
                      }
                    >
                      <MoreHorizontalIcon />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuItem onClick={() => onOpenCard(task)}>
                        <PencilIcon />
                        {gt("Edit task")}
                      </MenuItem>
                      <MenuSub>
                        <MenuSubTrigger>
                          <ArrowRightIcon />
                          {gt("Move to…", { $context: "move a task to another column" })}
                        </MenuSubTrigger>
                        <MenuSubPopup>
                          <MenuRadioGroup
                            value={task.column}
                            onValueChange={(next) =>
                              void mutateBoard(
                                task.environmentId,
                                { type: "card.move", cardId: task.id, column: next as BoardColumn },
                                gt("Could not move the task"),
                              )
                            }
                          >
                            {(["todo", "doing", "review"] as const).map((column) => (
                              <MenuRadioItem key={column} value={column}>
                                {columnLabels[column]}
                              </MenuRadioItem>
                            ))}
                          </MenuRadioGroup>
                        </MenuSubPopup>
                      </MenuSub>
                      {canSendBack ? (
                        <MenuItem
                          onClick={() => {
                            setSendingBack(task.id);
                            if (!open)
                              ui.setOpenTasks(requirementKey, toggleOpen(openIds, task.id));
                          }}
                        >
                          <Undo2Icon />
                          {gt("Send back…")}
                        </MenuItem>
                      ) : null}
                      <MenuSeparator />
                      <MenuItem variant="destructive" onClick={() => void deleteCardWithUndo(task)}>
                        <Trash2Icon />
                        {gt("Delete task")}
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                </div>
                {open ? (
                  <TaskInPlace
                    task={task}
                    run={run.kind}
                    sendBack={sendingBack === task.id}
                    onOpenCard={onOpenCard}
                    onOpenThread={onOpenThread}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      {planRows.length > 0 ? (
        <PlannedTasks
          requirement={card}
          rows={planRows}
          planBoard={planBoard}
          // The graph draws the planned rows; only the plan's decision stays below it.
          barOnly={graph}
          onOpenCard={onOpenCard}
          onOpenThread={onOpenThread}
        />
      ) : null}
      {/* While a plan waits, tasks change through it; one added here would skip the confirm. */}
      {planRows.length > 0 || card.draft ? null : (
        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <PlusIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <Input
            size="sm"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={gt("Add a task… (Enter)")}
            aria-label={gt("New task title")}
          />
          <Button
            type="button"
            size="xs"
            variant={executor === "human" ? "secondary" : "ghost"}
            aria-pressed={executor === "human"}
            title={gt("Done by you rather than an agent")}
            onClick={() => setExecutor(executor === "human" ? "agent" : "human")}
          >
            <UserIcon />
            {gt("Me", { $context: "toggle: the new task is the user's own" })}
          </Button>
        </form>
      )}
    </section>
  );
}

/** Marks a row of a requirement's plan as a sub-requirement: a requirement of its own. */
export function SubRequirementTag() {
  const gt = useGT();
  return (
    <span className="shrink-0 rounded-full bg-primary px-1.5 text-2xs leading-4 font-normal text-primary-foreground">
      {gt("Sub-requirement", { $context: "tag on a requirement that is part of another" })}
    </span>
  );
}

/**
 * Where a row's work happens: an agent task in the requirement thread, one after another, or a
 * sub-requirement in a new thread of its own.
 */
function WhereChip({ where }: { readonly where: "home" | "new" }) {
  const gt = useGT();
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 text-2xs leading-4.5 whitespace-nowrap",
        where === "home"
          ? "bg-secondary text-secondary-foreground"
          : "bg-primary text-primary-foreground",
      )}
    >
      {where === "home" ? (
        <MessageSquareIcon aria-hidden className="size-3" />
      ) : (
        <MessageSquarePlusIcon aria-hidden className="size-3" />
      )}
      {where === "home"
        ? gt("Requirement thread", { $context: "where a task is done" })
        : gt("New thread", { $context: "where a sub-requirement is done" })}
    </span>
  );
}

/** A sub-requirement opened in its requirement's list: its tasks to read, and the way in. */
function SubRequirementInPlace({
  sub,
  tasks,
  byId,
  onOpenCard,
}: {
  readonly sub: EnvironmentBoardCard;
  readonly tasks: ReadonlyArray<EnvironmentBoardCard>;
  /** The board, for what its tasks wait on. */
  readonly byId: ReadonlyMap<BoardCardId, EnvironmentBoardCard>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
}) {
  const gt = useGT();
  return (
    <div className="mx-2 mb-1.5 ml-7 flex flex-col gap-1 rounded-md bg-background/70 px-3 py-2 text-xs">
      {tasks.length === 0 ? (
        <p className="text-muted-foreground">{gt("No tasks yet.")}</p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {tasks.map((task) => {
            const state = taskState(task, byId);
            return (
              <li key={task.id} className="flex min-w-0 items-center gap-2">
                <TaskStateMark state={state} />
                <span
                  className={cn(
                    "min-w-0 truncate",
                    state === "done" && "text-muted-foreground line-through",
                  )}
                >
                  {task.title}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <button
        type="button"
        onClick={() => onOpenCard(sub)}
        className="cursor-pointer self-start text-primary outline-none hover:underline focus-visible:underline"
      >
        {gt("Open sub-requirement →")}
      </button>
    </div>
  );
}

/** An agent's steps for a task, the one it is on picked out. */
export function TaskSteps({
  steps,
  finished,
  run = "idle",
}: {
  readonly steps: ReadonlyArray<BoardTaskStep>;
  /** The task is done: no step is under way any more, whatever the agent last said. */
  readonly finished: boolean;
  /** The step under way pulses while the agent works, and turns amber while it waits on the user. */
  readonly run?: TaskRun["kind"] | undefined;
}) {
  const gt = useGT();
  return (
    <ol className="flex flex-col" aria-label={gt("Steps")}>
      {steps.map((entry, index) => {
        const step =
          finished && entry.status === "running" ? { ...entry, status: "pending" as const } : entry;
        return (
          <li key={step.text} className="relative flex min-w-0 items-start gap-2 pb-1.5 text-xs">
            {index < steps.length - 1 ? (
              <span aria-hidden className="absolute top-4 bottom-0 left-[5.5px] w-px bg-border" />
            ) : null}
            <span className="relative mt-0.5">
              {step.status === "running" && run === "working" ? (
                <span
                  aria-hidden
                  className="absolute inset-0 rounded-full bg-info/40 motion-safe:animate-status-ping"
                />
              ) : null}
              {step.status === "running" && run === "waiting" ? (
                <span className="grid size-3 shrink-0 place-items-center rounded-full border border-warning after:size-1 after:rounded-full after:bg-warning" />
              ) : (
                <TaskStateMark
                  state={
                    step.status === "done"
                      ? "done"
                      : step.status === "running"
                        ? "doing"
                        : "waiting"
                  }
                />
              )}
            </span>
            <span className="flex min-w-0 flex-col">
              <span
                className={cn(
                  "min-w-0",
                  step.status === "done" && "text-muted-foreground line-through",
                  step.status === "running" &&
                    (run === "waiting"
                      ? "font-medium text-warning-foreground"
                      : "font-medium text-info-foreground"),
                )}
              >
                {/* The mark and the strike-through say this only to the eye. */}
                {step.status === "running" ? null : (
                  <span className="sr-only">
                    {step.status === "done"
                      ? gt("Done:", { $context: "before a finished step's text" })
                      : gt("To do:", { $context: "before a step not started yet" })}{" "}
                  </span>
                )}
                {step.status === "running" ? gt("Now: {step}", { step: step.text }) : step.text}
              </span>
              {/* What shows the step done; once it is, with what came of it. */}
              {step.doneWhen !== undefined ||
              (step.status === "done" && step.result !== undefined) ? (
                <span className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
                  {step.status === "done" ? (
                    <CheckIcon aria-hidden className="size-3 shrink-0 text-success" />
                  ) : (
                    <FlagIcon aria-hidden className="size-3 shrink-0" />
                  )}
                  <span className="sr-only">
                    {gt("Done when:", { $context: "before what shows a step is done" })}{" "}
                  </span>
                  <span className="min-w-0 truncate">
                    {[step.doneWhen, step.status === "done" ? step.result : undefined]
                      .filter((part) => part !== undefined)
                      .join(" · ")}
                  </span>
                </span>
              ) : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** A task opened in its requirement's list: how far it is, what done means, and what to do next. */
export function TaskInPlace({
  task,
  run,
  sendBack = false,
  onOpenCard,
  onOpenThread,
  className,
}: {
  readonly task: EnvironmentBoardCard;
  /** How its thread is doing, for the step under way. */
  readonly run?: TaskRun["kind"];
  /** Opens with the send-back note to write, as picked from the row's menu. */
  readonly sendBack?: boolean;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const thread = task.threadIds.at(-1) ?? task.pastThreadIds.at(-1);
  const [editing, setEditing] = useState(false);
  const [fullCriteria, setFullCriteria] = useState(false);
  // Steps are the user's to change until a thread takes the task.
  const editable = task.draft || (task.column === "todo" && task.threadIds.length === 0);
  const acceptance = task.acceptance.trim();
  const longCriteria = acceptance.length > 80 || acceptance.includes("\n");
  return (
    <div
      className={cn(
        "mx-2 mb-1.5 ml-7 flex flex-col gap-2 rounded-md bg-secondary/60 px-3 py-2",
        className,
      )}
    >
      {editing ? (
        <StepsEditor task={task} onClose={() => setEditing(false)} />
      ) : task.steps.length > 0 ? (
        <TaskSteps steps={task.steps} finished={task.column === "done"} run={run} />
      ) : thread !== undefined && task.column !== "done" ? (
        <p className="text-xs text-muted-foreground">
          {gt("The agent has not listed its steps yet.")}
        </p>
      ) : null}
      {acceptance.length > 0 ? (
        <div className="flex flex-col gap-0.5 border-t border-dashed border-border pt-1.5">
          <span className="text-2xs font-medium text-muted-foreground">{gt("Done when")}</span>
          <div
            className={cn("text-xs", longCriteria && !fullCriteria && "max-h-10 overflow-hidden")}
          >
            <ChatMarkdown text={task.acceptance} cwd={undefined} lineBreaks />
          </div>
          {longCriteria ? (
            <button
              type="button"
              aria-expanded={fullCriteria}
              onClick={() => setFullCriteria(!fullCriteria)}
              className="cursor-pointer self-start text-2xs text-primary outline-none hover:underline focus-visible:underline"
            >
              {fullCriteria
                ? gt("Show less", { $context: "what done means for a task" })
                : gt("Show all", { $context: "what done means for a task" })}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        {editable && !editing ? (
          <Button size="xs" variant="outline" onClick={() => setEditing(true)}>
            <ListOrderedIcon />
            {gt("Edit steps")}
          </Button>
        ) : null}
        {thread !== undefined ? (
          <Button
            size="xs"
            onClick={() => onOpenThread(scopeThreadRef(task.environmentId, thread))}
          >
            <MessageSquareIcon />
            {gt("Open thread")}
          </Button>
        ) : null}
        {(task.column === "review" || task.column === "done") &&
        task.archivedAt === null &&
        thread !== undefined ? (
          <SendBackCard card={task} defaultOpen={sendBack} />
        ) : null}
        <Button size="xs" variant="ghost" onClick={() => onOpenCard(task)}>
          <PencilIcon />
          {gt("Edit task")}
        </Button>
      </div>
    </div>
  );
}

/**
 * A plan an agent proposed for the requirement, shown as its tasks and sub-requirements will be,
 * to take whole.
 */
function PlannedTasks({
  requirement,
  rows,
  planBoard,
  barOnly = false,
  onOpenCard,
  onOpenThread,
}: {
  readonly requirement: EnvironmentBoardCard;
  /** Its planned tasks and sub-requirements, in plan order. */
  readonly rows: ReadonlyArray<EnvironmentBoardCard>;
  /** Every planned card of the board, for the sub-requirements' own tasks. */
  readonly planBoard: ReadonlyArray<EnvironmentBoardCard>;
  readonly barOnly?: boolean;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [openIds, setOpenIds] = useState<ReadonlyArray<string>>([]);
  const titleOf = new Map(planBoard.map((task) => [task.id, task.title]));
  // The plan is taken or turned down whole: every task, sub-requirement and its tasks.
  const ids = planIdsOf(planBoard, requirement.id);
  const subCount = rows.filter(isSubRequirement).length;
  const remove = (card: EnvironmentBoardCard) =>
    void mutateBoard(
      card.environmentId,
      { type: "card.delete", cardId: card.id },
      gt("Could not remove the task"),
    );
  const waitsLine = (card: EnvironmentBoardCard) => {
    const waits = card.blockedBy.flatMap((id) => titleOf.get(id) ?? []);
    return waits.length === 0 ? null : (
      <span className="block truncate text-2xs text-muted-foreground">
        {gt("Waits on {titles}", { titles: waits.map((title) => `“${title}”`).join(", ") })}
      </span>
    );
  };
  return (
    <div className="mb-2 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-warning/60 bg-warning-surface px-2.5 py-1.5 text-xs">
        <ClipboardListIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
        {/* Wide enough to read as a line; the buttons wrap below it in a narrow panel. */}
        <span className="min-w-48 flex-1">
          {gt(
            "A plan from the AI, not in effect yet. Change or remove tasks first, then take it whole.",
          )}
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={() =>
            void mutateBoard(
              requirement.environmentId,
              { type: "plan.reject", cardId: requirement.id, taskIds: ids },
              gt("Could not turn the plan down"),
            )
          }
        >
          <XIcon />
          {gt("Not this")}
        </Button>
        <Button
          size="xs"
          onClick={() =>
            void mutateBoard(
              requirement.environmentId,
              { type: "plan.confirm", cardId: requirement.id, taskIds: ids },
              gt("Could not take the plan"),
            )
          }
        >
          <CheckIcon />
          {subCount === 0
            ? gt("Take {count} tasks", { count: ids.length })
            : gt("Take {count} tasks and {subs} sub-requirements", {
                count: ids.length - subCount,
                subs: subCount,
              })}
        </Button>
      </div>
      {barOnly ? null : (
        <div
          className="flex flex-col rounded-md border border-dashed border-border py-0.5"
          aria-label={gt("Planned tasks")}
        >
          {rows.map((row) => {
            // The last one stays: a plan goes whole, with "Not this".
            const removable = rows.length > 1;
            if (isSubRequirement(row)) {
              const own = tasksOf(planBoard, row.id);
              return (
                <div
                  key={row.id}
                  className="flex min-w-0 flex-col border-l-2 border-l-primary bg-primary/6"
                >
                  <div className="flex min-w-0 items-center gap-2 py-1.5 pr-1 pl-7.5 text-sm">
                    <TaskStateMark state="waiting" />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-medium">{row.title}</span>
                        <SubRequirementTag />
                      </span>
                      {waitsLine(row)}
                    </span>
                    <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                      {gt("{count} tasks", { count: own.length })}
                    </span>
                    <WhereChip where="new" />
                    {removable ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt("Remove “{title}” from the plan", { title: row.title })}
                        onClick={() => remove(row)}
                      >
                        <XIcon />
                      </Button>
                    ) : null}
                  </div>
                  {own.map((task) => (
                    <div
                      key={task.id}
                      className="flex min-w-0 items-center gap-2 py-1 pr-1 pl-12 text-xs"
                    >
                      <TaskStateMark state="waiting" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{task.title}</span>
                        {waitsLine(task)}
                      </span>
                      <ExecutorIcon executor={task.executor} />
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt("Remove “{title}” from the plan", { title: task.title })}
                        onClick={() => remove(task)}
                      >
                        <XIcon />
                      </Button>
                    </div>
                  ))}
                </div>
              );
            }
            const task = row;
            const open = openIds.includes(task.id);
            return (
              <div key={task.id} className="flex min-w-0 flex-col">
                <div className="flex min-w-0 items-center hover:bg-accent/50">
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpenIds(toggleOpen(openIds, task.id))}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <ChevronRightIcon
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground/60 transition-transform",
                        open && "rotate-90",
                      )}
                      aria-hidden
                    />
                    <TaskStateMark state="waiting" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{task.title}</span>
                      {waitsLine(task)}
                    </span>
                    {task.steps.length > 0 ? (
                      <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                        {gt("{count} steps", { count: task.steps.length })}
                      </span>
                    ) : null}
                    <ExecutorIcon executor={task.executor} />
                  </button>
                  {removable ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="mr-1"
                      aria-label={gt("Remove “{title}” from the plan", { title: task.title })}
                      onClick={() => remove(task)}
                    >
                      <XIcon />
                    </Button>
                  ) : null}
                </div>
                {open ? (
                  <TaskInPlace task={task} onOpenCard={onOpenCard} onOpenThread={onOpenThread} />
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** A task's steps as lines to edit: what to do, then what shows it done after a bar. */
function StepsEditor({
  task,
  onClose,
}: {
  readonly task: EnvironmentBoardCard;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState(() => task.steps.map(stepLine).join("\n"));
  const lines = value.split("\n").filter((line) => line.trim().length > 0).length;
  const tooMany = lines > MAX_TASK_STEPS;
  const save = async () => {
    const saved = await mutateBoard(
      task.environmentId,
      { type: "card.update", cardId: task.id, steps: parseStepLines(value, task.steps) },
      gt("Could not save the steps"),
    );
    if (saved) onClose();
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Textarea
        value={value}
        rows={Math.min(10, Math.max(3, value.split("\n").length + 1))}
        onChange={(event) => setValue(event.target.value)}
        aria-label={gt("Steps")}
      />
      <span
        className={cn(
          "text-2xs",
          tooMany ? "text-destructive-foreground" : "text-muted-foreground",
        )}
      >
        {tooMany
          ? gt("A task holds at most {max} steps; this has {count}.", {
              max: MAX_TASK_STEPS,
              count: lines,
            })
          : gt("One step per line. What shows it is done goes after a |.")}
      </span>
      <div className="flex gap-1.5">
        <Button size="xs" disabled={tooMany} onClick={() => void save()}>
          {gt("Save")}
        </Button>
        <Button size="xs" variant="ghost" onClick={onClose}>
          {gt("Cancel")}
        </Button>
      </div>
    </div>
  );
}

/** A task's own fields: whose it is, what it waits on, and what done means. */
export function TaskFields({
  card,
  cards,
  onOpenCard,
}: {
  readonly card: EnvironmentBoardCard;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
}) {
  const gt = useGT();
  const board = sameBoard(cards, card);
  const requirement = board.find((entry) => entry.id === card.parentCardId) ?? null;
  // A task waits on tasks of its own requirement, or on another top-level card (such as a
  // requirement whose work must be done first); a plain card on other plain cards.
  const candidates = board.filter(
    (entry) =>
      entry.id !== card.id && entry.archivedAt === null && entry.parentCardId === card.parentCardId,
  );
  const elsewhere =
    card.parentCardId === null
      ? []
      : board.filter(
          (entry) =>
            entry.parentCardId === null &&
            entry.id !== card.parentCardId &&
            entry.archivedAt === null &&
            !entry.draft,
        );
  const failure = gt("Could not update the card");
  const setBlockedBy = (blockedBy: ReadonlyArray<BoardCardId>) =>
    mutateBoard(card.environmentId, { type: "card.setDeps", cardId: card.id, blockedBy }, failure);
  const waitingOn = card.blockedBy
    .map((id) => board.find((entry) => entry.id === id))
    .filter((entry): entry is EnvironmentBoardCard => entry !== undefined);

  return (
    <>
      {requirement !== null ? (
        <>
          <span className="text-muted-foreground">{gt("Part of")}</span>
          <button
            type="button"
            onClick={() => onOpenCard(requirement)}
            className="min-w-0 cursor-pointer justify-self-start truncate text-left text-primary outline-none hover:underline focus-visible:underline"
          >
            {requirement.title}
          </button>
        </>
      ) : null}
      <span className="text-muted-foreground">{gt("Done by")}</span>
      <Menu>
        <MenuTrigger render={<Button size="xs" variant="outline" className="justify-self-start" />}>
          {card.executor === "human"
            ? gt("You", { $context: "who does the task" })
            : gt("An agent", { $context: "who does the task" })}
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={card.executor}
            onValueChange={(next) =>
              void mutateBoard(
                card.environmentId,
                { type: "card.update", cardId: card.id, executor: next as "agent" | "human" },
                failure,
              )
            }
          >
            <MenuRadioItem value="agent">
              {gt("An agent", { $context: "who does the task" })}
            </MenuRadioItem>
            <MenuRadioItem value="human">
              {gt("You", { $context: "who does the task" })}
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
      <span className="text-muted-foreground">{gt("Waits on")}</span>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              className="min-w-0 justify-self-start"
              disabled={candidates.length === 0 && elsewhere.length === 0 && waitingOn.length === 0}
            />
          }
        >
          <span className="truncate">
            {waitingOn.length === 0
              ? gt("Nothing", { $context: "a card that waits on no other card" })
              : waitingOn.map((entry) => waitLabel(entry, board, gt, card.parentCardId)).join(", ")}
          </span>
        </MenuTrigger>
        <MenuPopup align="start" className="max-w-80">
          {elsewhere.length > 0 && candidates.length > 0 ? (
            <MenuGroupLabel>{gt("This requirement")}</MenuGroupLabel>
          ) : null}
          {candidates.map((entry) => (
            <MenuCheckboxItem
              key={entry.id}
              checked={card.blockedBy.includes(entry.id)}
              onCheckedChange={(checked) =>
                void setBlockedBy(
                  checked
                    ? [...card.blockedBy, entry.id]
                    : card.blockedBy.filter((id) => id !== entry.id),
                )
              }
            >
              <span className="truncate">{entry.title}</span>
            </MenuCheckboxItem>
          ))}
          {elsewhere.length > 0 ? (
            <>
              {candidates.length > 0 ? <MenuSeparator /> : null}
              <MenuGroupLabel>{gt("Other requirements and cards")}</MenuGroupLabel>
              {elsewhere.map((entry) => (
                <MenuCheckboxItem
                  key={entry.id}
                  checked={card.blockedBy.includes(entry.id)}
                  onCheckedChange={(checked) =>
                    void setBlockedBy(
                      checked
                        ? [...card.blockedBy, entry.id]
                        : card.blockedBy.filter((id) => id !== entry.id),
                    )
                  }
                >
                  <span className="truncate">{entry.title}</span>
                </MenuCheckboxItem>
              ))}
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </>
  );
}

/**
 * What a card waits on, by name. Another requirement says so and how far its tasks are, since
 * the wait ends when they are all done; a sub-requirement of the waiting task's own requirement
 * is called one.
 */
function waitLabel(
  blocker: EnvironmentBoardCard,
  board: ReadonlyArray<EnvironmentBoardCard>,
  gt: ReturnType<typeof useGT>,
  requirementId: BoardCardId | null,
): string {
  const parts = tasksOf(board, blocker.id);
  if (blocker.parentCardId !== null || parts.length === 0) return `“${blocker.title}”`;
  const progress = {
    title: blocker.title,
    done: parts.filter((part) => part.column === "done").length,
    total: parts.length,
  };
  return requirementId !== null && blocker.partOfCardId === requirementId
    ? gt("“{title}” (sub-requirement, {done}/{total})", progress)
    : gt("“{title}” (another requirement, {done}/{total})", progress);
}

/** What "done" means for the card; the agent that starts it reads this too. */
export function AcceptanceSection({ card }: { readonly card: EnvironmentBoardCard }) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft === null) return;
    const next = draft.slice(0, 10_000);
    setDraft(null);
    if (next !== card.acceptance) {
      void mutateBoard(
        card.environmentId,
        { type: "card.update", cardId: card.id, acceptance: next },
        gt("Could not update the card"),
      );
    }
  };
  return (
    <section className="mt-4" aria-labelledby="board-card-acceptance-heading">
      <h3
        id="board-card-acceptance-heading"
        className="mb-1 text-xs font-medium text-muted-foreground"
      >
        {gt("Done when")}
      </h3>
      {draft !== null ? (
        <Textarea
          autoFocus
          rows={3}
          aria-label={gt("Done when")}
          value={draft}
          placeholder={gt("What has to be true for this to count as done?")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Escape") setDraft(null);
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save();
          }}
        />
      ) : card.acceptance.trim().length === 0 ? (
        <button
          type="button"
          onClick={() => setDraft("")}
          className="w-full cursor-pointer rounded-md border border-dashed border-border px-3 py-2 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {gt("Say what done means…")}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setDraft(card.acceptance)}
          className="w-full cursor-pointer text-left text-sm outline-none"
        >
          <ChatMarkdown text={card.acceptance} cwd={undefined} lineBreaks />
        </button>
      )}
    </section>
  );
}

/**
 * Finishing a card: the summary the user writes, or for a requirement, none at all, in which case
 * the server gathers one from its tasks.
 */
export function CompleteCard({
  card,
  isRequirement,
  onDone,
}: {
  readonly card: EnvironmentBoardCard;
  readonly isRequirement: boolean;
  readonly onDone?: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [headline, setHeadline] = useState("");
  const [did, setDid] = useState("");
  const [decisions, setDecisions] = useState("");
  const [openItems, setOpenItems] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async (withSummary: boolean) => {
    const line = headline.trim().slice(0, 200);
    const summary: BoardSummaryInput | undefined =
      withSummary && line.length > 0
        ? {
            headline: line as BoardSummaryInput["headline"],
            did: did.slice(0, 20_000),
            decisions: parseDecisionLines(decisions),
            openItems: openItems.slice(0, 10_000),
          }
        : undefined;
    setSaving(true);
    const landed = await mutateBoard(
      card.environmentId,
      { type: "card.complete", cardId: card.id, ...(summary === undefined ? {} : { summary }) },
      gt("Could not complete the card"),
    );
    setSaving(false);
    if (landed) {
      setOpen(false);
      onDone?.();
    }
  };

  if (!open) {
    return (
      <Button size="xs" onClick={() => setOpen(true)}>
        <CheckIcon />
        {isRequirement ? gt("Accept…") : gt("Complete…")}
      </Button>
    );
  }
  return (
    <div className="flex w-full flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
      <p className="text-xs text-muted-foreground">
        {isRequirement
          ? gt("Leave it empty and the summary is gathered from the tasks'.")
          : gt("A line about how it went, so it can be found again later.")}
      </p>
      <Input
        size="sm"
        autoFocus
        value={headline}
        onChange={(event) => setHeadline(event.target.value)}
        placeholder={gt("In one line, what came of it")}
        aria-label={gt("Summary headline")}
      />
      <Textarea
        rows={3}
        value={did}
        onChange={(event) => setDid(event.target.value)}
        placeholder={gt("What was done")}
        aria-label={gt("What was done")}
      />
      <Textarea
        rows={2}
        value={decisions}
        onChange={(event) => setDecisions(event.target.value)}
        placeholder={gt(
          "Decisions, one per line. Add the reason after a dash: Hosted form - keeps card data off our servers",
        )}
        aria-label={gt("Decisions")}
      />
      <Textarea
        rows={2}
        value={openItems}
        onChange={(event) => setOpenItems(event.target.value)}
        placeholder={gt("Left open")}
        aria-label={gt("Left open")}
      />
      <div className="flex items-center gap-1.5">
        <Button
          size="xs"
          disabled={saving || (!isRequirement && headline.trim().length === 0)}
          onClick={() => void submit(true)}
        >
          {isRequirement && headline.trim().length === 0 ? gt("Accept") : gt("Complete")}
        </Button>
        {!isRequirement ? (
          <Button size="xs" variant="ghost" disabled={saving} onClick={() => void submit(false)}>
            {gt("Complete without a summary")}
          </Button>
        ) : null}
        <span className="flex-1" />
        <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
          {gt("Cancel")}
        </Button>
      </div>
    </div>
  );
}

/** The card's summaries, newest first; a requirement's include its tasks' newest ones. */
export function SummariesSection({
  card,
  cards,
  onOpenCard,
}: {
  readonly card: EnvironmentBoardCard;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
}) {
  const gt = useGT();
  // Each summary is a line until opened; with many tasks the full text would bury the card.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState(false);
  const query = useEnvironmentQuery(
    serverEnvironment.boardCardSummaries({
      environmentId: card.environmentId,
      input: { cardId: card.id },
    }),
  );
  const summaries = query.data?.summaries ?? [];
  if (summaries.length === 0) return null;
  const board = sameBoard(cards, card);
  // What the board saw when the card was finished, in one line.
  const factPieces = (facts: NonNullable<BoardCardSummary["facts"]>) => {
    const minutes = facts.durationMs === null ? null : Math.round(facts.durationMs / 60_000);
    return [
      facts.branch === null
        ? null
        : {
            key: "branch",
            icon: GitBranchIcon,
            text: facts.branch,
            label: gt("Branch {branch}", { branch: facts.branch }),
          },
      facts.commits.length === 0
        ? null
        : {
            key: "commits",
            icon: GitCommitHorizontalIcon,
            text: gt("{count} commits", { count: facts.commits.length }),
          },
      facts.diffStat === null
        ? null
        : {
            key: "diff",
            icon: FileDiffIcon,
            text: gt("{files} files +{added} −{removed}", {
              files: facts.diffStat.files,
              added: facts.diffStat.added,
              removed: facts.diffStat.removed,
            }),
          },
      ...facts.pullRequests.map((pr) => ({
        key: `pr-${pr.number}`,
        icon: PullRequestGlyph.pullRequest,
        text: gt("PR #{number}", { number: pr.number }),
      })),
      minutes === null
        ? null
        : { key: "time", icon: ClockIcon, text: gt("{count} min", { count: minutes }) },
    ].filter((piece) => piece !== null);
  };
  const authorLabel = (author: "agent" | "user" | "system") =>
    author === "agent"
      ? gt("by the agent")
      : author === "system"
        ? gt("gathered from the tasks")
        : gt("by you");
  return (
    <section className="mt-5" aria-labelledby="board-card-summaries-heading">
      <h3 id="board-card-summaries-heading" className="mb-1.5 text-xs font-medium">
        <button
          type="button"
          aria-expanded={shown}
          onClick={() => setShown(!shown)}
          className="flex cursor-pointer items-center gap-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", shown && "rotate-90")}
          />
          {gt("Summaries ({count})", { count: summaries.length })}
        </button>
      </h3>
      {shown ? (
        <div className="flex flex-col gap-2">
          {summaries.map((summary) => {
            const own = summary.cardId === card.id;
            const source = own ? null : board.find((entry) => entry.id === summary.cardId);
            const expanded = open.has(summary.summaryId);
            return (
              <article
                key={summary.summaryId}
                className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2"
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => {
                    const next = new Set(open);
                    if (expanded) next.delete(summary.summaryId);
                    else next.add(summary.summaryId);
                    setOpen(next);
                  }}
                  className="flex min-w-0 cursor-pointer items-baseline gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <ChevronRightIcon
                    aria-hidden
                    className={cn(
                      "size-3.5 shrink-0 self-center text-muted-foreground/60 transition-transform",
                      expanded && "rotate-90",
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className={cn("block text-sm font-medium", !expanded && "truncate")}>
                      {summary.headline}
                    </span>
                    {source && !expanded ? (
                      <span className="block truncate text-2xs text-muted-foreground">
                        {source.title}
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {new Date(summary.createdAt).toLocaleDateString()}
                  </span>
                </button>
                {expanded ? (
                  <>
                    <span className="text-2xs text-muted-foreground">
                      {source ? (
                        <button
                          type="button"
                          onClick={() => onOpenCard(source)}
                          className="cursor-pointer text-primary outline-none hover:underline focus-visible:underline"
                        >
                          {source.title}
                        </button>
                      ) : null}
                      {source ? " · " : null}
                      {authorLabel(summary.author)}
                    </span>
                    {summary.did.trim().length > 0 ? (
                      <div className="text-sm">
                        <ChatMarkdown text={summary.did} cwd={undefined} lineBreaks />
                      </div>
                    ) : null}
                    {summary.decisions.length > 0 ? (
                      <div className="flex flex-col gap-0.5">
                        <span className="text-2xs font-medium text-muted-foreground">
                          {gt("Decisions")}
                        </span>
                        <ul className="flex flex-col gap-0.5 text-sm">
                          {summary.decisions.map((entry) => (
                            <li key={`${entry.decision}\u0000${entry.reason}`}>
                              {entry.decision}
                              {entry.reason.length > 0 ? (
                                <span className="block text-xs text-muted-foreground">
                                  {entry.reason}
                                </span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {summary.outputs.length > 0 ? (
                      <div className="flex flex-col gap-0.5">
                        <span className="text-2xs font-medium text-muted-foreground">
                          {gt("Outputs")}
                        </span>
                        <ul className="flex flex-col gap-0.5 text-xs">
                          {summary.outputs.map((output) => (
                            <li key={output.path} className="flex min-w-0 items-baseline gap-1.5">
                              <span className="shrink-0">{output.title}</span>
                              <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                                {output.path}
                              </span>
                              {output.exists ? null : (
                                <span className="shrink-0 text-2xs text-destructive-foreground">
                                  {gt("not found")}
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {summary.facts !== null ? (
                      <ul className="flex flex-wrap gap-1.5">
                        {factPieces(summary.facts).map((piece) => (
                          <li
                            key={piece.key}
                            aria-label={"label" in piece ? piece.label : undefined}
                            className="flex max-w-full min-w-0 items-center gap-1 rounded-md bg-secondary px-1.5 py-0.5 text-2xs text-muted-foreground tabular-nums"
                          >
                            <piece.icon aria-hidden className="size-3 shrink-0" />
                            <span className="truncate">{piece.text}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {summary.openItems.trim().length > 0 ? (
                      <div className="flex flex-col gap-0.5">
                        <span className="text-2xs font-medium text-muted-foreground">
                          {gt("Left open")}
                        </span>
                        <div className="text-sm">
                          <ChatMarkdown text={summary.openItems} cwd={undefined} lineBreaks />
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

/** Not done yet: the card goes back to doing and the note goes to its thread, which carries on. */
export function SendBackCard({
  card,
  defaultOpen = false,
}: {
  readonly card: EnvironmentBoardCard;
  readonly defaultOpen?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(defaultOpen);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  if (!open) {
    return (
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        <Undo2Icon />
        {gt("Send back…")}
      </Button>
    );
  }
  const submit = async () => {
    setSaving(true);
    const landed = await mutateBoard(
      card.environmentId,
      { type: "card.sendBack", cardId: card.id, note: note.slice(0, 10_000) },
      gt("Could not send the card back"),
    );
    setSaving(false);
    if (landed) {
      setOpen(false);
      setNote("");
    }
  };
  return (
    <div className="flex w-full flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
      <p className="text-xs text-muted-foreground">
        {gt("What is still missing? It goes to the card's thread, which carries on.")}
      </p>
      <Textarea
        autoFocus
        value={note}
        onChange={(event) => setNote(event.target.value)}
        aria-label={gt("What is still missing")}
      />
      <div className="flex justify-end gap-1.5">
        <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
          {gt("Cancel")}
        </Button>
        {/* Without a note the thread hears nothing, and the card would sit in doing. */}
        <Button
          size="xs"
          disabled={saving || note.trim().length === 0}
          onClick={() => void submit()}
        >
          <Undo2Icon />
          {gt("Send back")}
        </Button>
      </div>
    </div>
  );
}
