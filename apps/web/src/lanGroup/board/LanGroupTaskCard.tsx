import type { LanGroupMember, LanGroupMemberId, LanGroupTask } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  CheckIcon,
  ClipboardCheckIcon,
  CornerDownRightIcon,
  ListTodoIcon,
  Undo2Icon,
} from "lucide-react";

import { cn } from "../../lib/utils";
import {
  firstLine,
  isAiWork,
  myTaskAction,
  type TaskById,
  waitTitles,
} from "./lanGroupBoard.logic";
import { AssigneeLabel, ChecksMark, PullRequestLink, StageChip } from "./LanGroupTaskMarks";

/**
 * A group task's face, in the personal board's card look: its number and requirement, title,
 * who it is for, what it waits on, a sent-back round, and an AI's progress.
 */
export function LanGroupTaskCard({
  task,
  number,
  byId,
  members,
  me,
  showRequirement,
  selected,
  onOpen,
}: {
  readonly task: LanGroupTask;
  readonly number: number;
  /** Off when the board's heading already names the one requirement. */
  readonly showRequirement: boolean;
  readonly byId: TaskById;
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly me: LanGroupMemberId;
  readonly selected: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const done = task.column === "done";
  const summary = firstLine(task.details);
  const waits = waitTitles(task, byId);
  const action = myTaskAction(task, me, byId);
  const progress = isAiWork(task) && task.progress?.round === task.round ? task.progress : null;
  const KindIcon = task.kind === "review" ? ClipboardCheckIcon : ListTodoIcon;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-current={selected ? "true" : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className={cn(
        "flex cursor-pointer flex-col gap-1 rounded-lg border border-border bg-card px-2.5 py-2 text-left outline-none transition-shadow hover:border-ring/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected && "border-ring/60 shadow-sm",
        done && "opacity-60",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
        <span className="shrink-0 tabular-nums">
          {gt("Task {number}", { number, $context: "a group board task's number" })}
        </span>
        {showRequirement && task.requirement !== null ? (
          <span className="min-w-0 truncate">{task.requirement}</span>
        ) : null}
        <span className="flex-1" />
        <KindIcon
          role="img"
          aria-label={
            task.kind === "review"
              ? gt("Review task", { $context: "a task where a person checks others' work" })
              : gt("Work task", { $context: "a task where someone does the work" })
          }
          className="size-3.5 shrink-0"
        />
      </div>
      <span
        className={cn(
          "text-sm leading-5 font-medium break-words text-foreground",
          done && "font-normal text-muted-foreground line-through decoration-1",
        )}
      >
        {task.title}
      </span>
      {summary !== null ? (
        <span className="truncate text-xs text-muted-foreground">{summary}</span>
      ) : null}
      <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
        <AssigneeLabel task={task} members={members} me={me} />
        <span className="flex min-w-0 items-center gap-1">
          {waits.length === 0 ? (
            <CheckIcon aria-hidden className="size-3.5 shrink-0" />
          ) : (
            <CornerDownRightIcon aria-hidden className="size-3.5 shrink-0" />
          )}
          <span className="truncate">
            {waits.length === 0
              ? gt("No earlier tasks", { $context: "a group task that waits on nothing" })
              : waits.length === 1
                ? gt("Waits for “{title}” to finish", { title: waits[0] })
                : gt("Waits for “{title}” and {count} more to finish", {
                    title: waits[0],
                    count: waits.length - 1,
                  })}
          </span>
        </span>
      </div>
      {task.returnReason !== null && task.round > 0 && !done ? (
        <span className="inline-flex items-center gap-1 self-start rounded-full bg-warning/16 px-1.5 text-2xs leading-4.5 text-warning-foreground">
          <Undo2Icon aria-hidden className="size-3" />
          {gt("Sent back, round {round}", { round: task.round + 1 })}
        </span>
      ) : null}
      {progress !== null && !done ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-2xs">
          <StageChip stage={progress.stage} />
          {progress.prUrl !== null ? (
            <PullRequestLink url={progress.prUrl} title={null} className="text-2xs" />
          ) : null}
          <ChecksMark checks={progress.checks} />
        </div>
      ) : null}
      {action === "review" ? (
        <span className="flex items-center gap-1 text-xs text-primary">
          {gt("Open the review")}
          <ArrowRightIcon aria-hidden className="size-3.5" />
        </span>
      ) : action === "complete" ? (
        <span className="flex items-center gap-1 text-xs text-warning-foreground">
          {gt("Waiting for you", { $context: "a group task the user does themselves" })}
        </span>
      ) : null}
    </div>
  );
}
