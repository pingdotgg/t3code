import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { cn } from "../../lib/utils";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import type { EnvironmentBoardCard } from "../../state/board";
import { useQuietThreadShells } from "../../state/entities";
import { TaskStateMark } from "./BoardCardItem";
import { ProgressBar } from "./boardMarks";
import {
  elapsedClock,
  type RequirementProgress,
  type TaskRun,
  taskRunOf,
  type TaskState,
} from "./boardTasks.logic";

/** How each task under way is going, read from its newest thread. */
export function useTaskRuns(): (task: EnvironmentBoardCard) => TaskRun {
  const shells = useQuietThreadShells();
  const byKey = new Map(shells.map((shell) => [`${shell.environmentId}|${shell.id}`, shell]));
  return (task) => taskRunOf(task, (threadId) => byKey.get(`${task.environmentId}|${threadId}`));
}

/**
 * A task's mark, alive while its thread is: a turning ring while an agent works, an amber "!"
 * while the thread waits on the user, else the usual mark. With reduced motion the ring holds
 * still.
 */
export function TaskRunMark({
  state,
  run,
}: {
  readonly state: TaskState;
  readonly run: TaskRun["kind"];
}) {
  const gt = useGT();
  if (run === "working") {
    return (
      <span
        role="img"
        aria-label={gt("AI working")}
        ref={observeVisibleAnimation}
        className="size-3 shrink-0 rounded-full border-2 border-info/25 border-t-info motion-safe:visible-animate-spin"
      />
    );
  }
  if (run === "waiting") {
    // The words beside it say what it waits for.
    return (
      <span
        aria-hidden
        className="grid size-3 shrink-0 place-items-center rounded-full bg-warning text-3xs leading-none font-bold text-background"
      >
        !
      </span>
    );
  }
  return <TaskStateMark state={state} />;
}

/** How long the agent has been at it, as a clock that ticks each second while it shows. */
export function RunningFor({
  environmentId,
  since,
}: {
  readonly environmentId: EnvironmentId;
  readonly since: string;
}) {
  const gt = useGT();
  const nowMs = useNowSecond();
  return (
    <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
      {gt("Running for {time}", {
        time: elapsedClock(toServerClock(environmentId, nowMs) - Date.parse(since)),
      })}
    </span>
  );
}

/**
 * The light that sweeps the in-progress part, on the tool rows' shine keyframes. It runs only
 * while on screen and without reduced motion (see observeVisibleAnimation); held, it sits out of
 * sight.
 */
const SWEEP_STYLE = {
  backgroundImage:
    "linear-gradient(90deg, transparent, color-mix(in oklab, white 55%, transparent), transparent)",
  backgroundSize: "4.5rem 100%",
  backgroundRepeat: "no-repeat",
  backgroundPosition: "-4.5rem 0",
  animation: "live-tool-shine 1.8s steps(30) infinite var(--visible-animation-state, paused)",
};

/** A requirement's bar; while an agent works on one of its tasks, a light sweeps its in-progress part. */
export function RequirementProgressBar({
  progress,
  working,
  className,
}: {
  readonly progress: RequirementProgress;
  readonly working: boolean;
  readonly className?: string;
}) {
  // Laid out like the bar's own parts, so the light lands on the in-progress one.
  const parts = (["done", "doing", "ready", "waiting"] as const).filter((key) => progress[key] > 0);
  return (
    <span className={cn("relative flex h-1.5 min-w-0 flex-1", className)}>
      <ProgressBar progress={progress} />
      {working ? (
        <span aria-hidden className="pointer-events-none absolute inset-0 flex gap-0.5">
          {parts.map((key) => (
            <span
              key={key}
              ref={key === "doing" ? observeVisibleAnimation : undefined}
              className="h-full rounded-full"
              style={{
                flexGrow: progress[key],
                flexBasis: 0,
                ...(key === "doing" ? SWEEP_STYLE : {}),
              }}
            />
          ))}
        </span>
      ) : null}
    </span>
  );
}
