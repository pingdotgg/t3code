import { TaskSteps } from "./TaskSteps";
import { TraceIndicator, TraceBranch } from "../ui/trace";
import { useGT } from "gt-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";
import { cn } from "../../lib/utils";
import { type TaskListPlan } from "../../session-logic";
import { Button } from "../ui/button";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

/** The agent's latest task list; collapsed, or in a short card, it keeps only the current step. */
export function ThreadDetailsTasks({
  plan,
  compact,
}: {
  readonly plan: TaskListPlan;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const done = plan.steps.filter((step) => step.status === "completed").length;
  const current =
    plan.steps.find((step) => step.status === "running") ??
    plan.steps.find((step) => step.status === "pending");
  const count = (
    <span
      className={cn(
        "text-2xs font-medium tabular-nums",
        done === plan.steps.length ? "text-success-foreground" : "text-muted-foreground",
      )}
    >
      {done}/{plan.steps.length}
    </span>
  );

  if (compact) {
    const label = current?.text ?? gt`All done`;
    return (
      <ThreadDetailsSection
        headingId="thread-details-tasks-heading"
        title={gt`Tasks`}
        showHeading={false}
        data-thread-details-compact-rows
      >
        <div className="flex h-6 min-w-0 items-center gap-2 px-2.5 text-xs">
          <span className="shrink-0 text-muted-foreground">{gt`Tasks`}</span>
          <span
            className="min-w-0 flex-1 truncate text-left text-foreground/80"
            dir={textDirection(label)}
          >
            {label}
          </span>
          {count}
        </div>
      </ThreadDetailsSection>
    );
  }

  return (
    <ThreadDetailsSection
      headingId="thread-details-tasks-heading"
      title={gt`Tasks`}
      actions={
        <Button
          variant="ghost-muted"
          size="micro"
          aria-expanded={expanded}
          aria-label={
            expanded
              ? gt`Collapse tasks, ${{ done }} of ${{ total: plan.steps.length }} completed`
              : gt`Expand tasks, ${{ done }} of ${{ total: plan.steps.length }} completed`
          }
          onClick={() => setExpanded((value) => !value)}
        >
          {count}
          <TraceIndicator expanded={expanded} />
        </Button>
      }
    >
      <div data-thread-details-task-list className="max-h-48 overflow-y-auto px-2.5 text-xs">
        {expanded ? (
          <TraceBranch>
            <TaskSteps steps={plan.steps} />
          </TraceBranch>
        ) : current ? (
          <TaskSteps steps={[current]} />
        ) : (
          <p className="py-1 text-muted-foreground">{gt`All done`}</p>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
