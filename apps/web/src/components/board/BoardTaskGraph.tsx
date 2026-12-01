import {
  type BoardCardId,
  blockerHolds,
  blockersOf,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BotIcon, UserRoundIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import type { EnvironmentBoardCard } from "../../state/board";
import { Button } from "../ui/button";
import { TaskStateMark } from "./BoardCardItem";
import { SubRequirementTag, TaskInPlace } from "./BoardCardTasks";
import { ProgressBar, StepDots } from "./boardMarks";
import { type GraphEdge, taskGraph } from "./boardTaskGraph.logic";
import { RequirementProgressBar, RunningFor, TaskRunMark, useTaskRuns } from "./boardTaskRun";
import {
  isSubRequirement,
  requirementProgress,
  stepProgress,
  type TaskState,
  taskState,
  tasksOf,
} from "./boardTasks.logic";

/**
 * A requirement's tasks as a flow, top to bottom: what a task waits on sits above it, and tasks
 * side by side can run at the same time. A sub-requirement is a card of its own among them, opened
 * with a click. Picking a task opens it beside the graph, or below it when there is no room.
 */
export function BoardTaskGraph({
  requirement,
  tasks,
  drafts,
  cards,
  subTasksOf,
  onOpenCard,
  onOpenThread,
}: {
  readonly requirement: EnvironmentBoardCard;
  /** Its live tasks and sub-requirements, in plan order. */
  readonly tasks: ReadonlyArray<EnvironmentBoardCard>;
  /** Tasks and sub-requirements of a plan not taken yet, in plan order. */
  readonly drafts: ReadonlyArray<EnvironmentBoardCard>;
  /** The rest of the same board, to name the cards outside the requirement a task waits on. */
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  /** A sub-requirement's own tasks, planned ones for a planned sub-requirement. */
  readonly subTasksOf: (sub: EnvironmentBoardCard) => ReadonlyArray<EnvironmentBoardCard>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const runOf = useTaskRuns();
  const [selectedId, setSelectedId] = useState<BoardCardId | null>(null);
  const byId = new Map([...cards, ...drafts].map((card) => [card.id, card]));
  const graph = taskGraph(tasks, drafts, (id) => byId.get(id)?.archivedAt === null);
  const ownTasks = tasks.filter((task) => !isSubRequirement(task));
  const progress = ownTasks.length > 0 ? requirementProgress(ownTasks, byId) : null;
  const selected = [...tasks, ...drafts].find((task) => task.id === selectedId) ?? null;
  const touches = (edge: GraphEdge) => edge.from === selected?.id || edge.to === selected?.id;
  // The picked task's arrows are drawn last, so the others never cross over them.
  const edges = graph.edges.toSorted((a, b) => Number(touches(a)) - Number(touches(b)));

  const stateLabel = (task: EnvironmentBoardCard, state: TaskState) => {
    const run = runOf(task).kind;
    if (run === "waiting") return gt("Waiting for your reply");
    if (run === "working") return gt("AI working");
    if (task.column === "review") return gt("Waiting for review");
    if (state === "done") return gt("Done", { $context: "a task's state" });
    if (state === "doing") return gt("In progress", { $context: "a task's state" });
    if (state === "waiting") return gt("Waiting on other tasks");
    return task.executor === "human"
      ? gt("Ready for you")
      : gt("Ready to start", { $context: "a task's state" });
  };

  // One line on where the task stands. A task in review shows no step: no agent is at work on it.
  const subLine = (task: EnvironmentBoardCard, state: TaskState) => {
    if (state === "done" && task.summaryHeadline !== null) {
      return <span className="truncate">“{task.summaryHeadline}”</span>;
    }
    const current = stepProgress(task.steps)?.current ?? null;
    if (runOf(task).kind === "waiting") {
      return (
        <>
          <span className="min-w-0 flex-1 truncate text-warning-foreground">
            {stateLabel(task, state)}
          </span>
          <StepDots steps={task.steps} />
        </>
      );
    }
    if (task.column === "doing") {
      return (
        <>
          <span
            className={cn("min-w-0 flex-1 truncate", current !== null && "text-info-foreground")}
          >
            {current !== null ? gt("Now: {step}", { step: current }) : stateLabel(task, state)}
          </span>
          <StepDots steps={task.steps} />
        </>
      );
    }
    if (state === "waiting") {
      const waitingOn = blockersOf(task, byId)
        .map((id) => byId.get(id))
        .filter((blocker) => blocker !== undefined)
        .filter((blocker) => blockerHolds(blocker, byId.values()));
      return (
        <span className="truncate">
          {gt("Waits on {titles}", {
            titles: waitingOn.map((blocker) => `“${blocker.title}”`).join(", "),
          })}
        </span>
      );
    }
    return <span className="truncate">{stateLabel(task, state)}</span>;
  };

  return (
    <div className="@container mb-2 flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-sm font-medium">{requirement.title}</span>
          {progress !== null ? (
            <>
              <RequirementProgressBar
                progress={progress}
                working={ownTasks.some((task) => runOf(task).kind === "working")}
                className="max-w-32"
              />
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                {progress.done}/{progress.total}
              </span>
            </>
          ) : null}
        </div>
        <p className="text-2xs text-muted-foreground">
          {gt(
            "A task waits for the ones above it that point to it. Tasks side by side can run at the same time.",
          )}
        </p>
      </div>
      <div className="flex flex-col gap-2 @[40rem]:flex-row @[40rem]:items-start">
        {/* The dots scroll with the cards, so a wide graph still reads as one sheet. */}
        <div
          role="group"
          aria-label={gt("Task graph")}
          className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-local"
          style={{
            backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
            backgroundSize: "16px 16px",
          }}
        >
          <div className="relative mx-auto" style={{ width: graph.width, height: graph.height }}>
            <svg
              aria-hidden
              width={graph.width}
              height={graph.height}
              className="pointer-events-none absolute inset-0"
            >
              {edges.map((edge) => {
                const strong = selected !== null && touches(edge);
                const tone =
                  selected === null
                    ? "stroke-muted-foreground/50 fill-muted-foreground/50"
                    : strong
                      ? "stroke-foreground fill-foreground"
                      : "stroke-muted-foreground/20 fill-muted-foreground/20";
                const { x, y } = edge.tip;
                return (
                  <g key={`${edge.from}>${edge.to}`} className={tone}>
                    <path
                      d={edge.path}
                      fill="none"
                      strokeWidth={strong ? 2 : 1.5}
                      strokeDasharray={edge.draft || edge.external ? "4 3" : undefined}
                    />
                    <path
                      d={`M ${x - 4} ${y - 6} L ${x + 4} ${y - 6} L ${x} ${y} Z`}
                      stroke="none"
                    />
                  </g>
                );
              })}
            </svg>
            {graph.nodes.map((node) => {
              const place = { left: node.x, top: node.y, width: node.width, height: node.height };
              if (node.kind === "external") {
                const card = byId.get(node.cardId);
                if (card === undefined) return null;
                const own = tasksOf(cards, card.id);
                const ownProgress = own.length > 0 ? requirementProgress(own, byId) : null;
                return (
                  <button
                    key={node.cardId}
                    type="button"
                    onClick={() => onOpenCard(card)}
                    style={place}
                    className="absolute flex cursor-pointer flex-col justify-center gap-1 rounded-lg border border-dashed border-muted-foreground/50 bg-card px-2.5 text-left outline-none hover:border-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-xs">
                      <TaskStateMark state={taskState(card, byId)} />
                      <span className="min-w-0 truncate">{card.title}</span>
                    </span>
                    {ownProgress !== null ? (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ProgressBar progress={ownProgress} />
                        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                          {ownProgress.done}/{ownProgress.total}
                        </span>
                      </span>
                    ) : null}
                  </button>
                );
              }
              const { task } = node;
              if (node.sub) {
                const own = subTasksOf(task);
                const ownProgress = own.length > 0 ? requirementProgress(own, byId) : null;
                return (
                  <button
                    key={task.id}
                    type="button"
                    onClick={() => onOpenCard(task)}
                    style={place}
                    className={cn(
                      "absolute flex cursor-pointer flex-col justify-center gap-0.5 rounded-lg border-2 bg-card px-2.5 text-left outline-none hover:border-primary/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      node.draft ? "border-dashed border-primary/60" : "border-primary",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
                      <SubRequirementTag />
                      <span className="flex-1" />
                      {node.draft ? <PlannedTag /> : null}
                    </span>
                    <span className="truncate text-sm font-medium">{task.title}</span>
                    <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
                      {ownProgress !== null ? (
                        <>
                          <ProgressBar progress={ownProgress} />
                          <span className="shrink-0 tabular-nums">
                            {ownProgress.done}/{ownProgress.total}
                          </span>
                        </>
                      ) : (
                        <span className="truncate">{gt("No tasks yet.")}</span>
                      )}
                    </span>
                  </button>
                );
              }
              const state = taskState(task, byId);
              const run = runOf(task);
              const isSelected = task.id === selected?.id;
              return (
                <button
                  key={task.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setSelectedId(isSelected ? null : task.id)}
                  style={place}
                  className={cn(
                    "absolute flex cursor-pointer flex-col justify-center gap-0.5 rounded-lg border bg-card px-2.5 text-left outline-none hover:border-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    node.draft
                      ? "border-dashed border-muted-foreground/50"
                      : run.kind === "working"
                        ? "border-info/60 ring-3 ring-info/14"
                        : run.kind === "waiting"
                          ? "border-warning"
                          : "border-border",
                    isSelected &&
                      "border-foreground ring-1 ring-foreground hover:border-foreground",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
                    <ExecutorPill executor={task.executor} />
                    <span className="shrink-0 tabular-nums">
                      {gt("Task {number}", { number: node.number })}
                    </span>
                    <span className="flex-1" />
                    {node.draft ? <PlannedTag /> : null}
                    {task.addedByAgent ? <AddedByAiTag /> : null}
                    {run.kind === "working" && run.since !== null ? (
                      <RunningFor environmentId={task.environmentId} since={run.since} />
                    ) : null}
                    <TaskRunMark state={state} run={run.kind} />
                  </span>
                  <span
                    className={cn(
                      "truncate text-sm",
                      state === "done" && "text-muted-foreground line-through",
                    )}
                  >
                    {task.title}
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
                    {subLine(task, state)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        {selected !== null ? (
          <section
            aria-label={selected.title}
            className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-2.5 @[40rem]:w-72 @[40rem]:shrink-0"
          >
            <div className="flex min-w-0 items-start gap-2">
              <span className="min-w-0 flex-1 text-sm font-medium">{selected.title}</span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Close", { $context: "the picked task beside the task graph" })}
                onClick={() => setSelectedId(null)}
              >
                <XIcon />
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
              <ExecutorPill executor={selected.executor} />
              <TaskRunMark state={taskState(selected, byId)} run={runOf(selected).kind} />
              <span>{stateLabel(selected, taskState(selected, byId))}</span>
              {selected.draft ? <PlannedTag /> : null}
              {selected.addedByAgent ? <AddedByAiTag /> : null}
            </div>
            <TaskInPlace
              // A new pick starts fresh, so an open step editor never saves into another task.
              key={selected.id}
              task={selected}
              run={runOf(selected).kind}
              onOpenCard={onOpenCard}
              onOpenThread={onOpenThread}
              className="m-0"
            />
          </section>
        ) : null}
      </div>
    </div>
  );
}

/** Who does the task, in a word: the user's own work is tinted, since it waits on them. */
function ExecutorPill({ executor }: { readonly executor: "agent" | "human" }) {
  const gt = useGT();
  const Icon = executor === "human" ? UserRoundIcon : BotIcon;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded px-1 leading-4",
        executor === "human"
          ? "bg-warning/16 text-warning-foreground"
          : "bg-secondary text-muted-foreground",
      )}
    >
      <Icon aria-hidden className="size-3" />
      {executor === "human"
        ? gt("You", { $context: "a task the user does themselves" })
        : gt("AI", { $context: "a task an agent does" })}
    </span>
  );
}

function PlannedTag() {
  const gt = useGT();
  return (
    <span className="shrink-0 rounded border border-dashed border-warning/60 px-1 leading-4 text-warning-foreground">
      {gt("Planned", { $context: "a task in a plan not taken yet" })}
    </span>
  );
}

/** Where the task came from, apart from who does it: an agent added it while working. */
function AddedByAiTag() {
  const gt = useGT();
  return (
    <span className="shrink-0 rounded bg-info/14 px-1 leading-4 text-info-foreground">
      {gt("Added by AI")}
    </span>
  );
}
