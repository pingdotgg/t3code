import type { OrchestrationV2PlanStep } from "@t3tools/contracts";
import { CheckIcon, ChevronDownIcon, CircleDotIcon, CircleIcon } from "lucide-react";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { type TaskListPlan } from "../../session-logic";
import { Button } from "../ui/button";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const STATUS_LABEL = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
} satisfies Record<OrchestrationV2PlanStep["status"], string | Msg>;

/** The agent's latest task list; collapsed, or in a short card, it keeps only the current step. */
export function ThreadDetailsTasks({
  plan,
  compact,
  activeChildren,
  openTodos,
}: {
  readonly plan: Pick<TaskListPlan, "steps"> | null;
  readonly activeChildren: boolean;
  readonly openTodos: (() => void) | undefined;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const groupAction = openTodos ? (
    <Button
      type="button"
      variant="ghost-muted"
      size="micro"
      onClick={openTodos}
      aria-label={gt`Show todos`}
    >
      {activeChildren ? gt`Subagents working` : gt`Show todos`}
    </Button>
  ) : null;
  if (!plan)
    return (
      <ThreadDetailsSection
        title={gt`Tasks`}
        headingId="thread-details-tasks-heading"
        showHeading={false}
      >
        <div className="flex items-center justify-between gap-2 px-2.5 py-1 text-xs">
          {gt`Tasks`}
          {groupAction}
        </div>
      </ThreadDetailsSection>
    );
  const title = openTodos ? gt`Lead tasks` : gt`Tasks`;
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
    return (
      <ThreadDetailsSection
        headingId="thread-details-tasks-heading"
        title={title}
        showHeading={false}
        data-thread-details-compact-rows
      >
        <div className="flex h-6 min-w-0 items-center gap-2 px-2.5 text-xs">
          <span className="shrink-0 text-muted-foreground">{title}</span>
          <span className="min-w-0 flex-1 truncate text-foreground/80">
            {current?.text ?? (openTodos ? null : gt`All done`)}
          </span>
          {count}
          {groupAction}
        </div>
      </ThreadDetailsSection>
    );
  }

  return (
    <ThreadDetailsSection
      headingId="thread-details-tasks-heading"
      title={title}
      actions={
        <>
          {groupAction}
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
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
            />
          </Button>
        </>
      }
    >
      <ul data-thread-details-task-list className="flex max-h-48 flex-col overflow-y-auto text-xs">
        {!expanded && !current && !openTodos ? (
          <li className="px-2.5 py-1 text-muted-foreground/60">{gt`All done`}</li>
        ) : null}
        {(expanded ? plan.steps : current ? [current] : []).map((step) => (
          <li key={step.id} className="flex min-w-0 items-start gap-2 px-2.5 py-1">
            <span
              aria-hidden
              className={cn(
                "flex h-4 shrink-0 items-center [&>svg]:size-3.5",
                step.status === "completed"
                  ? "text-success"
                  : step.status === "running"
                    ? "text-primary"
                    : "text-muted-foreground/40",
              )}
            >
              {step.status === "completed" ? (
                <CheckIcon />
              ) : step.status === "running" ? (
                <CircleDotIcon />
              ) : (
                <CircleIcon />
              )}
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 wrap-anywhere",
                step.status === "completed"
                  ? "text-muted-foreground/60"
                  : step.status === "running"
                    ? "text-foreground/90"
                    : "text-muted-foreground",
              )}
            >
              <span className="sr-only">{m(STATUS_LABEL[step.status])}: </span>
              {step.text}
            </span>
            {step.durationMs !== undefined ? (
              <span className="shrink-0 text-3xs/4 text-muted-foreground/50 tabular-nums">
                {formatDuration(step.durationMs, m)}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}
