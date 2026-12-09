import { useGT } from "gt-react";

import { cn } from "~/lib/utils";

import { sprintDayProgress } from "./sprintHealth.logic";

const dayLabel = (at: number, weekday: boolean) =>
  new Date(at).toLocaleDateString("en-GB", {
    ...(weekday ? { weekday: "short" } : {}),
    day: "numeric",
    month: "short",
  });

/**
 * A sprint's working days as a row of small segments, past ones filled and today's
 * highlighted, with "Day d/N", "Not started · starts Mon 8 Dec" or "Ended 4 Dec" beside it.
 * Nothing without the sprint's dates.
 */
export function SprintDayBar(props: {
  readonly sprint: {
    readonly startDate?: string | undefined;
    readonly finishDate?: string | undefined;
  };
  readonly now: number;
  readonly className?: string;
}) {
  const gt = useGT();
  const progress = sprintDayProgress(props.sprint, props.now);
  if (progress === null) return null;
  const total = progress.days.length;
  const text =
    progress.phase === "upcoming"
      ? gt`Not started · starts ${{ day: dayLabel(progress.startsOn, true) }}`
      : progress.phase === "ended"
        ? gt`Ended ${{ day: dayLabel(progress.endsOn, false) }}`
        : gt`Day ${{ day: progress.day }}/${{ total }}`;
  return (
    <span data-sprint-day-bar="" className={cn("inline-flex items-center gap-2", props.className)}>
      <span
        role="progressbar"
        aria-label={gt`Sprint working days`}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={progress.day}
        aria-valuetext={text}
        className="flex h-1.5 w-28 gap-px"
      >
        {progress.days.map(({ at, state }) => (
          <span
            key={at}
            data-day-state={state}
            className={cn(
              "flex-1 rounded-xs",
              state === "past" && "bg-primary/55",
              state === "today" &&
                "bg-primary ring-1 ring-primary/40 ring-offset-1 ring-offset-background",
              state === "future" && "bg-muted-foreground/20",
            )}
          />
        ))}
      </span>
      <span className="tabular-nums text-muted-foreground">{text}</span>
    </span>
  );
}
