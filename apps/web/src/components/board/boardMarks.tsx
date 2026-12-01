import type { BoardTaskStep } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  BotIcon,
  ClipboardCheckIcon,
  PlayIcon,
  ReplyIcon,
  StepForwardIcon,
  TriangleAlertIcon,
  UserRoundIcon,
} from "lucide-react";

import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { daysUntil } from "./board.logic";
import type { RequirementProgress, TodayAction } from "./boardTasks.logic";

/**
 * The board's marks, one look everywhere: a due date as a chip (red with a warning sign once late,
 * amber today and tomorrow), who does a task as an icon, and an agent's steps as dots.
 */
export function DueChip({
  dueDate,
  today,
  className,
}: {
  readonly dueDate: string;
  readonly today: string;
  readonly className?: string;
}) {
  const gt = useGT();
  const days = daysUntil(dueDate, today);
  const [, month, day] = dueDate.split("-");
  const label =
    days < 0
      ? gt("{count} days overdue", { count: -days })
      : days === 0
        ? gt("Today", { $context: "due date label" })
        : days === 1
          ? gt("Tomorrow", { $context: "due date label" })
          : gt("{month}/{day}", { month: Number(month), day: Number(day) });
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 text-2xs leading-4.5 whitespace-nowrap tabular-nums",
        days < 0
          ? "bg-destructive/12 text-destructive-foreground"
          : days <= 1
            ? "bg-warning/16 text-warning-foreground"
            : "bg-secondary text-muted-foreground",
        className,
      )}
    >
      {days < 0 ? <TriangleAlertIcon aria-hidden className="size-3" /> : null}
      {label}
    </span>
  );
}

/** Who does a task: an agent or the user. The user's own work is tinted, since it waits on them. */
export function ExecutorIcon({
  executor,
  className,
}: {
  readonly executor: "agent" | "human";
  readonly className?: string;
}) {
  const gt = useGT();
  const Icon = executor === "human" ? UserRoundIcon : BotIcon;
  return (
    <Icon
      role="img"
      aria-label={
        executor === "human"
          ? gt("You", { $context: "a task the user does themselves" })
          : gt("AI", { $context: "a task an agent does" })
      }
      className={cn(
        "size-3.5 shrink-0",
        executor === "human" ? "text-warning-foreground" : "text-muted-foreground",
        className,
      )}
    />
  );
}

/** Most steps drawn one dot each; a longer list reads better as a bar. */
const MAX_STEP_DOTS = 8;

/** An agent's steps at a glance: done, the one under way, and what is left. */
export function StepDots({ steps }: { readonly steps: ReadonlyArray<BoardTaskStep> }) {
  const gt = useGT();
  const done = steps.filter((step) => step.status === "done").length;
  const label = gt("{done}/{total} steps", { done, total: steps.length });
  if (steps.length === 0) return null;
  return (
    <span role="img" aria-label={label} className="flex shrink-0 items-center gap-1.5">
      {steps.length <= MAX_STEP_DOTS ? (
        <span aria-hidden className="flex items-center gap-0.75">
          {steps.map((step) => (
            <span
              key={step.text}
              className={cn(
                "size-1.75 rounded-full",
                step.status === "done"
                  ? "bg-success"
                  : step.status === "running"
                    ? "bg-info ring-2 ring-info/25"
                    : "border border-muted-foreground/60",
              )}
            />
          ))}
        </span>
      ) : (
        <span aria-hidden className="flex h-1.5 w-12 overflow-hidden rounded-full bg-secondary">
          <span className="bg-success" style={{ width: `${(done / steps.length) * 100}%` }} />
        </span>
      )}
      <span aria-hidden className="text-2xs text-muted-foreground tabular-nums">
        {done}/{steps.length}
      </span>
    </span>
  );
}

/** The icon for what today's list asks of a card. */
export const ACTION_ICON: Record<TodayAction, typeof PlayIcon> = {
  review: ClipboardCheckIcon,
  answer: ReplyIcon,
  do: UserRoundIcon,
  start: PlayIcon,
  continue: StepForwardIcon,
};

/** The tint behind an action's icon: what waits on the user stands out, agent work stays calm. */
export const ACTION_TINT: Record<TodayAction, string> = {
  review: "bg-warning/16 text-warning-foreground",
  answer: "bg-info/14 text-info-foreground",
  do: "bg-warning/16 text-warning-foreground",
  start: "bg-secondary text-muted-foreground",
  continue: "bg-secondary text-muted-foreground",
};

/** Tasks waiting on others: an outline only, the same dashed mark everywhere. */
export const WAITING_SWATCH = "border border-dashed border-muted-foreground/60";

/** A requirement's tasks as one thin bar: done, doing, ready, then waiting. */
export function ProgressBar({
  progress,
  className,
}: {
  readonly progress: RequirementProgress;
  readonly className?: string;
}) {
  const gt = useGT();
  const parts = [
    {
      key: "done",
      count: progress.done,
      className: "bg-success",
      label: gt("{count} done", { count: progress.done }),
    },
    {
      key: "doing",
      count: progress.doing,
      className: "bg-info",
      label: gt("{count} in progress", { count: progress.doing }),
    },
    {
      key: "ready",
      count: progress.ready,
      className: "bg-info/40",
      label: gt("{count} ready to start", { count: progress.ready }),
    },
    {
      key: "waiting",
      count: progress.waiting,
      className: WAITING_SWATCH,
      label: gt("{count} waiting on others", { count: progress.waiting }),
    },
  ];
  const shown = parts.filter((part) => part.count > 0);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={shown.map((part) => part.label).join(", ")}
            className={cn("flex h-1.5 min-w-0 flex-1 gap-0.5", className)}
          />
        }
      >
        {shown.map((part) => (
          <span
            key={part.key}
            className={cn("h-full rounded-full", part.className)}
            style={{ flexGrow: part.count, flexBasis: 0 }}
          />
        ))}
      </TooltipTrigger>
      <TooltipPopup side="top">{shown.map((part) => part.label).join(" · ")}</TooltipPopup>
    </Tooltip>
  );
}
