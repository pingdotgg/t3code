import type { OrchestrationV2TaskProgress } from "@t3tools/contracts";

import { cn } from "../../lib/utils";

/** How far the agent is through its task list. Decorative: callers state the count in text. */
export function TaskProgressBar({
  progress,
  className,
}: {
  readonly progress: OrchestrationV2TaskProgress;
  readonly className?: string;
}) {
  const done = progress.completed >= progress.total;
  return (
    <div
      aria-hidden
      data-task-progress={`${progress.completed}/${progress.total}`}
      className={cn("h-0.5 overflow-hidden rounded-full bg-foreground/10", className)}
    >
      <div
        className={cn(
          "h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none",
          done ? "bg-success" : "bg-primary",
        )}
        style={{ width: `${Math.min(100, (progress.completed / progress.total) * 100)}%` }}
      />
    </div>
  );
}
